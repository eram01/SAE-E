# Architecture proposal: document access service

**Status: draft for team discussion.** Nothing here is agreed yet, and the
professor has not yet confirmed that this approach meets the assignment.
Diagrams use Mermaid and render on GitHub.

## 1. Purpose and fit with the assignment

The assignment asks for one of these (our reading of it, to be confirmed):

1. analysis of an existing complex system (visualization, UML models,
   evaluation of architecture quality), or
2. refactoring part of a system, or **architecture design for a designed
   system, including a proof of concept**.

We know too little about the client's current system for option 1: one wide
Oracle table, `DOCMETA`. This document therefore proposes option 2. The system
being designed is a service that answers "which documents can this person
read?" over 1.4+ billion documents. The database comparison the client cares
about becomes the evidence for the architecture decisions, not a separate piece
of work.

| Assignment item | Where it is covered |
| --- | --- |
| Architecture design | Sections 3–5 |
| UML models and visualization | Section 4 |
| Evaluation of architecture quality | Sections 3 and 6 |
| Proof of concept | `api/` (REST API, adapters, contract tests), `api/bench/` (shared benchmark), `script/` (generator), `compose.yaml` |

## 2. What we know and what we assume

| Topic | Status | Statement |
| --- | --- | --- |
| Volume | Known | About 1.4 billion documents, still growing |
| Current storage | Known | Oracle, metadata in one wide table (`DOCMETA`, about 60 columns) |
| Change pattern | Known | Metadata is append-mostly |
| Priority | Known | Read speed matters more than strict consistency or normalization |
| Main use case | Known | Find the documents a person can access, "within seconds" |
| Oracle stays the system of record | **Assumption** | The new service may be a read side next to it, or may replace it |
| Group source | **Assumption** | Groups come from Active Directory; only AD user columns are visible in `DOCMETA` |
| ACL model | **Assumption** | Allow-only read grants to users or flat groups |
| Result ordering | **Assumption** | Results may be ordered by DID; no sorting or filtering by metadata |
| Data skew | **Assumption** | Generator parameters, not client figures |
| Revocation deadline | **Unknown** | How quickly a removed permission must stop working |
| Connected systems | **Unknown** | Who writes to and reads from the current system |

## 3. Quality requirements

The targets are proposals until the client confirms them. The evidence comes
from the final run of all four databases on one machine with 1 M documents
(2026-11-15, [`analysis.md`](analysis.md)). It shows direction, not whether a
target is met at full scale.

All databases are measured with the shared benchmark in
[`api/bench/`](../api/bench/README.md). It runs scenarios S1–S11 from
[`PLAN.md`](PLAN.md) through the REST API and writes one result format, so the
quality scenarios below can be compared across databases with
`npm run bench:compare`.

| ID | Quality | Scenario | Proposed target | Evidence so far |
| --- | --- | --- | --- | --- |
| Q1 | Performance | A user requests the first page of 100 results | p50 < 1 s, p95 < 2 s, p99 < 5 s at 1.4 B documents | At 1 M, S1 p95 for one client: PostgreSQL 1.8 ms, Elasticsearch 8.3 ms, ClickHouse 9.4 ms, Cassandra 129 ms. At 100 clients: PostgreSQL 2 512 searches/s (client p95 96 ms), Elasticsearch 1 552/s (99 ms), ClickHouse 103/s (2.3 s), Cassandra 42/s (4.1 s). No data at 10 M or above on the shared machine |
| Q2 | Performance under skew | A user in many groups, or behind an org-wide group | Same as Q1 | Heavy user (S2) p95: PostgreSQL 3.0 ms, Elasticsearch 6.9 ms, ClickHouse 31.6 ms, Cassandra 157 ms. A large group does not make a page slower in any database |
| Q3 | Security | A permission is removed | Deadline to be set by the client | Removed grant gone from search (S7, p50, incl. API round trips): PostgreSQL 3.5 ms, ClickHouse 10 ms, Cassandra 53 ms, Elasticsearch 961 ms (refresh `wait_for`) |
| Q4 | Scalability | Data grows to 1.4 B and beyond | Latency stays within Q1; growth path known | Not measured |
| Q5 | Ingest | New documents with ACLs arrive during searches | Rate to be set by the client | One sequential writer through the API (S9): Cassandra 304, PostgreSQL 240, ClickHouse 118, Elasticsearch 1.1 documents/s. Searches kept their throughput during ingest (S10). Bulk import of 1 M: 11–17 s, Cassandra 142 s |
| Q6 | Modifiability | A storage technology is replaced | No API or test changes | Supported: six adapters for five databases (two PostgreSQL variants, ClickHouse, Elasticsearch, OpenSearch, Cassandra) plus the in-memory reference were added without changing the REST API (`server.mjs`); each needed only its adapter file and one registration line. The contract tests gained one test during the project, and the benchmark needs one hooks file per database |
| Q7 | Testability | A new implementation must return correct results | Automatic check | Done: contract tests compare results with a brute-force answer |
| Q8 | Cost | Storage for one approach | Fits the client's budget (unknown) | At 1 M: ClickHouse 0.23 GB, Cassandra 0.40 GB, Elasticsearch 0.63 GB, PostgreSQL 1.24 GB (hybrid 3.41 GB) |

Security is listed separately from performance on purpose. A stale permission
in a search result exposes data, so faster reads cannot simply be traded against it.

## 4. Architecture views

### 4.1 Context

Only the access service exists today. Everything around it is assumed and must
be confirmed with the client.

```mermaid
flowchart LR
    user["Person or client application"]
    service["Document access service<br/>(designed system)"]
    oracle["Current document system<br/>Oracle DOCMETA (assumed source)"]
    ad["Active Directory<br/>users and groups (assumed)"]

    user -->|"Which documents can I read?"| service
    oracle -->|"Documents and ACL changes"| service
    ad -->|"Group membership changes"| service
```

### 4.2 Containers

```mermaid
flowchart TB
    client["Client applications"]

    subgraph service["Document access service"]
        api["Access API<br/>Node.js REST"]
        index[("Access index<br/>principal to document IDs")]
        metadata[("Document metadata<br/>DID to record")]
        memberships[("Memberships<br/>user to groups")]
        sync["Synchronization<br/>(design only)"]
    end

    oracle["Current document system"]
    ad["Active Directory"]

    client -->|"REST"| api
    api --> memberships
    api --> index
    api --> metadata
    oracle -->|"changes"| sync
    ad -->|"changes"| sync
    sync --> index
    sync --> metadata
    sync --> memberships
```

The three data stores are logical. In the PostgreSQL proof of concept they are
tables in one database; another deployment could split them.

### 4.3 Components of the Access API

This is implemented. `server.mjs` knows only the adapter contract, and
`createAdapter` selects the implementation from the `ADAPTER` variable.

```mermaid
classDiagram
    class ApiServer {
        +routes()
        +parsePage()
        +Server-Timing header
    }
    class StorageAdapter {
        <<interface>>
        +init()
        +close()
        +importDataset(directory)
        +getDocument(did)
        +createDocument(document, grants)
        +updateDocument(did, changes)
        +getAcl(did)
        +addGrant(did, grant)
        +removeGrant(did, type, principalId)
        +getMemberships(userId)
        +setMemberships(userId, groupIds)
        +findDocumentsForUser(userId, page)
        +findDocumentsForGroup(groupId, page)
    }
    class ContractTests
    ApiServer --> StorageAdapter : uses
    ContractTests --> ApiServer : verifies through REST
    StorageAdapter <|.. MemoryAdapter
    StorageAdapter <|.. PostgresAdapter
    StorageAdapter <|.. CassandraAdapter
    StorageAdapter <|.. ElasticsearchAdapter
    StorageAdapter <|.. ClickhouseAdapter
```

### 4.4 Main query

This is the flow for fan-out on read. Each source returns at most one page, so
a page does not get more expensive because a group is large.

```mermaid
sequenceDiagram
    actor User
    participant API as Access API
    participant Adapter as Storage adapter
    participant Store as Database

    User->>API: GET /users/{id}/documents?limit=100&after={DID}
    API->>Adapter: findDocumentsForUser(id, page)
    Adapter->>Store: Resolve the user's groups
    Store-->>Adapter: Groups
    loop Direct grants and each group
        Adapter->>Store: Up to 100 DIDs greater than after, in order
        Store-->>Adapter: DIDs
    end
    Adapter->>Adapter: Merge, deduplicate, keep the first 100
    Adapter->>Store: Metadata for that page
    Store-->>Adapter: Records
    Adapter-->>API: Page of documents
    API-->>User: items and next_after
```

In PostgreSQL these steps are one SQL statement; other adapters may split them
differently.

### 4.5 Revoking access

This flow shows the main trade-off. It depends on where the index lives (ADR-4).

```mermaid
sequenceDiagram
    actor Admin
    participant Source as Source of truth
    participant Sync as Synchronization
    participant Index as Access index
    actor User

    Admin->>Source: Remove a permission
    alt Index in the same transaction (PostgreSQL proof of concept)
        Source->>Index: Removed in the same commit
        User->>Index: Search
        Index-->>User: Document no longer returned
    else Separate index fed by synchronization
        User->>Index: Search during the delay
        Index-->>User: Document still returned
        Source->>Sync: Change event
        Sync->>Index: Remove the entry
        User->>Index: Search after the delay
        Index-->>User: Document no longer returned
    end
```

## 5. Architecture decisions

| ID | Decision | Status |
| --- | --- | --- |
| ADR-1 | Search through an inverted access index | Implemented in the proof of concept |
| ADR-2 | Ports and adapters around storage | Implemented in the proof of concept |
| ADR-3 | Where group permissions are expanded | Measured for PostgreSQL only; per-database |
| ADR-4 | Where the index lives relative to the source of truth | **Open**, needs client input |
| ADR-5 | Keyset pagination ordered by DID | Implemented, assumption to confirm |
| ADR-6 | Which database to recommend | Preliminary: PostgreSQL, alternative Elasticsearch |

### ADR-1: Search through an inverted access index

- **Context:** checking permissions while scanning 1.4 B metadata rows is the
  wrong shape for the main query.
- **Decision:** keep a `principal → document IDs` index, separate logically
  from metadata, and fetch metadata only for the requested page.
- **Consequences:** reads no longer depend on the size of the metadata table,
  but ACL data is stored in both directions. This resembles CQRS: a read model
  optimized for one query, kept separate from the data it derives from.

### ADR-2: Ports and adapters around storage

- **Context:** we must compare several databases fairly, and the choice may
  change later.
- **Decision:** one REST API and one adapter contract, with contract tests that
  run through the API against any adapter.
- **Consequences:** benchmarks and correctness checks are identical for every
  database, and adding one should not change the API. The shared benchmark
  relies on this: it measures every database through the same API, and a
  database adds only a small hooks file (import namespace, storage size,
  version). The contract limits database-specific features, and a generic
  layer adds some latency.

### ADR-3: Where group permissions are expanded

- **Context:** a person's access comes from direct grants and from groups.
- **Options:**
  - Fan-out on read: resolve groups at query time.
  - Full fan-out on write: rejected. With our generated data it would create
    896 M rows for 1 M documents.
  - Hybrid: precompute direct grants and small groups, resolve large groups on read.
- **Evidence (PostgreSQL, 1 M documents, shared benchmark run of 2026-11-09
  on one laptop, `results/postgres/benchmark-1m/`; the hybrid was not part of
  the final run):**

  | Metric | Fan-out on read | Hybrid |
  | --- | ---: | ---: |
  | Import | 56 s | 115 s |
  | Storage | 1.24 GB | 3.41 GB |
  | Heavy user, API p50 / p95 | 5.05 / 15.1 ms | 3.68 / 10.2 ms |
  | Typical user, API p50 / p95 | 3.57 / 8.11 ms | 3.52 / 10.9 ms |
  | Change 3 memberships, add / remove, API p50 | 8.49 / 7.88 ms | 12.6 / 35.9 ms |
  | 100 concurrent clients | 698 searches/s | 677 searches/s |

  An earlier run on another laptop (2026-11-02, PostgreSQL-only runner) showed
  the same pattern with a slower import (123 s / 412 s). p95 values vary by
  several milliseconds between runs on a laptop.

- **Current view:** fan-out on read is the better PostgreSQL default so far. The
  hybrid only helps users with many small groups, and it costs storage, import
  time and write speed. This could change with 10 M and 100 M results or real
  client figures.
- **Other databases:** all of them use fan-out on read. They differ in how a
  page is assembled:
  - Elasticsearch: one `terms` query with early termination;
  - ClickHouse: `FINAL` over versioned rows;
  - Cassandra: bucketed partitions merged and sorted in the API.

  See [`analysis.md`](analysis.md), section 3.

### ADR-4: Where the index lives relative to the source of truth (open)

| Option | Revocation | Effect on the current system | Scaling |
| --- | --- | --- | --- |
| A. Index in the source database (same transaction) | Immediate | Larger change: schema in Oracle, or a migration | Limited by that database |
| B. Separate index fed by change events | Delayed; the delay must be measured and accepted | Current system mostly stays as it is | Index can scale independently |
| C. Separate index, plus an authoritative ACL check when a document is opened | Search may show stale metadata for a moment, but the document cannot be opened | Requires a check against the source | Index can scale independently |

The choice depends on the revocation deadline and on whether Oracle must remain.
C looks like a reasonable fallback if B's delay is too long, but metadata itself
may be sensitive, so the client must judge it. The proof of concept does not
implement or measure synchronization.

### ADR-5: Keyset pagination ordered by DID

- **Decision:** the client sends the last DID as `after`, and results are always
  ordered by DID.
- **Consequences:** deep pages cost about the same as the first page (PostgreSQL
  at 1 M: S5 matches S2), and no total count is needed. This does not support
  sorting by date or filtering by metadata, which would require a different
  design. That makes it the assumption most worth confirming with the client.

### ADR-6: Which database to recommend (preliminary)

- **Context:** the final run measured all four databases on one machine with
  identical data and options (1 M documents). The full analysis is in
  [`analysis.md`](analysis.md).
- **Preliminary decision:** **PostgreSQL with fan-out on read.** It was the
  fastest in every search scenario, the fastest at revocation (3.5 ms) and had
  the highest concurrency. It is also the simplest to operate.
- **Alternative:** **Elasticsearch**, if the client needs metadata search or
  horizontal scaling and accepts a refresh delay (about 1 s) before a permission
  change shows up in search.
- **Not recommended for this query:**
  - ClickHouse: slow per-user search and poor concurrency; good for storage
    and analytics.
  - Cassandra: merging in the API makes search 50–110× slower than PostgreSQL;
    usable only behind a separate search index.
- **What could change it:**
  - 10 M and 100 M results showing PostgreSQL degrading;
  - 1.4 B not fitting on one server;
  - a requirement to sort or filter by metadata (ADR-5);
  - the client's real ACL figures.

## 6. Quality evaluation

This is a simplified ATAM-style view: each decision is linked to the qualities
it helps or harms. `+` helps, `−` harms, `?` depends on measurements that do
not exist yet.

| Decision | Perf. | Security | Scale | Modifiability | Cost |
| --- | --- | --- | --- | --- | --- |
| ADR-1 Inverted index | + | ? (one more place holding permissions) | + | | − (extra storage) |
| ADR-2 Adapters | − (small) | | | + | |
| ADR-3 Fan-out on read | ? with many groups | + | ? | + | + |
| ADR-3 Hybrid | + for heavy users | − (more derived state to keep correct) | ? | − | − |
| ADR-4 Separate index | ? | − (delay) | + | | − (extra system) |
| ADR-5 DID paging | + | | + | − (sorting and filtering need a redesign) | |

**Sensitivity points:** result ordering, revocation deadline, number of groups
per user, largest group size.

**Main trade-off:** ADR-4, read scalability against revocation delay.

**Risks:**

| Risk | Why it matters | Mitigation |
| --- | --- | --- |
| Client needs sorting or filtering by metadata | Invalidates ADR-5 and the per-source `LIMIT` approach | Ask the client early |
| Real data skew differs from the generator | Changes ADR-3 and ADR-6 | Calibrate the generator with client figures |
| Laptop results do not extrapolate | Q1 and Q4 are unproven | Run 10 M and 100 M on the benchmark machine |
| Benchmark conditions differ between databases | Comparison becomes unfair | Same machine, limits, dataset and scenarios |
| Single-node limits of the relational option | May rule it out at 1.4 B | Record it as a limit; size it from the 100 M run |
| Identity is taken from the URL in the proof of concept | Not acceptable in production | Take identity from an authenticated token in a real deployment |

