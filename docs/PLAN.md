> **Status 2026-11-16:** this is the original plan. Deliverables 1–2 are done
> for four databases; deliverable 3 is done for 1 M documents
> ([`analysis.md`](analysis.md)); 10 M and 100 M and the final report are open.
> The architecture is in [`architecture.md`](architecture.md).

## Goal and deliverables

Recommend a storage solution for 1.4+ billion append-mostly document records
with ACLs, backed by measurements. Deliverables:

1. Data model designs for 3-4 database approaches (see [`architecture.md`](architecture.md); initial analysis in [`archive/initial-analysis.md`](archive/initial-analysis.md)).
2. Working implementations behind one REST API ([`api/`](../api/README.md)).
3. Benchmark results on identical datasets of 1M, 10M and 100M documents,
   with extrapolation to 1.4 billion.
4. Final report and presentation with a recommendation.

## Approaches to compare

| # | Approach | Why it is in the comparison |
| --- | --- | --- |
| A | **PostgreSQL**, partitioned `principal_documents` inverted index | Relational baseline: how far a conventional DB goes with the right schema |
| B | **Cassandra / ScyllaDB**, partitioned by `(principal, bucket)` | Distributed, append-friendly, direct principal lookups |
| C | **Elasticsearch / OpenSearch**, `principals` field per document | ACL filter combined with metadata search and sorting |
| D | **ClickHouse** or **Roaring bitmaps** (optional, 4th person) | Append-only columnar store; bitmap union over a user's groups |

Within each database, try at least two variants where relevant:
fan-out on read (group grants resolved at query time) vs. fan-out on write
(precomputed user access).

## Roles

Each person owns one database **and** one shared area. Fill in names.

| Person | Database | Shared responsibility |
| --- | --- | --- |
| 1: ___ | PostgreSQL | Data generator, dataset calibration with client figures |
| 2: ___ | Cassandra / ScyllaDB | Benchmark harness and result collection |
| 3: ___ | Elasticsearch / OpenSearch | Infrastructure: Docker Compose, benchmark machine |
| 4: ___ | ClickHouse / bitmaps | Report and presentation coordination, mentor contact |


## Adapter definition of done

- Implements every method in [`api/src/adapters/index.mjs`](../api/src/adapters/index.mjs).
- `ADAPTER=<name> npm test` passes against an empty test database.
- Imports the shared datasets with `npm run import`; import time and on-disk
  size (data + indexes) are recorded.
- A short design note: schema, partitioning/bucketing, indexes, chosen variant
  and why, known limits (e.g. hot partitions, revocation cost).
- A Docker Compose service with pinned image version and resource limits.

## Benchmark methodology

All databases use the shared runner in [`api/bench/`](../api/bench/README.md),
which implements the rules and scenarios below.

- Same machine and the same CPU/RAM limits for every database; record hardware.
- Same datasets: the commands in [`script/README.md`](../script/README.md) at a
  fixed generator commit; keep `manifest.json` with results.
- Principals from `manifest.json` `benchmark_principals`, so every database
  gets the same users and groups.
- Report p50 / p95 / p99 latency, throughput, import time and storage size;
  cold cache (after restart) and warm cache separately; at least 3 runs.
- Proposed target until the client confirms: first page of 100 results with
  p95 < 2 s at 1.4 billion documents.

### Scenarios

| ID | Scenario |
| --- | --- |
| S1 | First page for a typical user |
| S2 | First page for a heavy user (30+ groups) |
| S3 | First page for a user whose access is dominated by the org-wide group |
| S4 | Empty user (no access) |
| S5 | Deep paging: page 100 via the `after` cursor |
| S6 | Group search for the largest group |
| S7 | Add and remove a grant; time until the change is visible in search |
| S8 | Change a user's memberships; time until visible |
| S9 | Insert new documents with ACLs (sustained ingest rate) |
| S10 | Concurrent searches (e.g. 10, 50, 100 clients), with and without S9 running |
| S11 | Read and update metadata by DID |

## Questions for the mentor (M0)

1. Academic deadlines: interim reviews, submission, presentation; required report format.
2. Real ACL figures: grants per document, groups per user, largest groups, nested groups?
3. Metadata is append-only, but do ACLs and memberships change? How fast must revocation apply?
4. Does "within seconds" mean the first page, all IDs, or full metadata? Which filters and sorting are needed after the ACL check?
5. What hardware or cloud budget is available for the 100M benchmark?
6. Must Oracle itself be one of the compared approaches?

## Working agreements

- Branch per adapter (`adapter/postgres`, ...), pull requests into `development`,
  `main` only for reviewed milestones.
- Don't commit generated data; commit benchmark results as CSV/JSON under
  `results/<adapter>/<dataset>/` together with the manifest.
