# Benchmark analysis

**Status: draft for team review.**

Each database owner should check their section, correct anything wrong and add
what is missing before the review meeting. The numbers come from one run per
database, so the conclusions are preliminary; section 7 lists what is still
missing for a final recommendation.

The full comparison tables are in
[`results/comparison/benchmark-1m-2026-11-15.md`](../results/comparison/benchmark-1m-2026-11-15.md).
The architecture this measures is in [`architecture.md`](architecture.md);
how the benchmark works is in [`api/bench/README.md`](../api/bench/README.md).

## 1. Setup

| | |
| --- | --- |
| Machine | Intel i9-13900KF (32 threads), 34 GB RAM, Windows 11, Docker Desktop |
| Database containers | 4 CPU / 8 GB each, one database running at a time |
| Images | PostgreSQL 17.5, ClickHouse 25.3, Elasticsearch 8.17.4, Cassandra 5.0.4 |
| Dataset | `benchmark-1m`: 1 M documents, 3 M grants, 10 k users, 1 k groups (generator v2, seed 42) |
| Runner | shared runner, commit `3a83e03`, default options: warm searches 3 × 30 requests after 5 warmup, 20 samples per write, 1 cold run, S10 with 10/50/100 clients for 10 s |
| API | 4 API processes and 4 load-generating threads |
| Date | 2026-11-15, all four runs within 35 minutes |

The runs used the same runner, generator, dataset and options, so `bench:compare`
finds them comparable. All four are marked as made from a working tree with
uncommitted changes: the Elasticsearch hooks and the results were committed
afterwards (`c217de3`). Only the PostgreSQL read variant (`postgres`) was run; the
hybrid variant was measured only on a laptop (section 3.1).

All times are measured inside the API (`Server-Timing`: adapter + database) unless
the table says "client", which also includes HTTP.

## 2. Results

### Import and storage

| | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| Import, 1 M documents | 11.4 s | 10.7 s | 16.8 s | 141.8 s |
| Storage | 1.24 GB | **0.23 GB** | 0.63 GB | 0.40 GB |

Storage is each database's own figure: exact sizes for PostgreSQL
(`pg_total_relation_size`), ClickHouse (`system.parts`) and Elasticsearch (`_stats`),
and `nodetool tablestats` for Cassandra.

### Searches, first page of 100 (p50 / p95, ms)

| Scenario | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S1 typical user | **1.11 / 1.80** | 7.48 / 9.39 | 6.98 / 8.25 | 75.2 / 129 |
| S2 heavy user (31 groups) | **2.32 / 3.03** | 26.8 / 31.6 | 4.89 / 6.92 | 137 / 157 |
| S3 only the org-wide group | **1.10 / 2.01** | 6.27 / 8.35 | 5.36 / 8.37 | 61.4 / 116 |
| S4 empty user | **0.45 / 0.78** | 4.26 / 5.64 | 2.74 / 4.03 | 49.4 / 112 |
| S5 heavy user, deep page | **2.40 / 3.19** | 26.3 / 29.1 | 9.53 / 11.2 | 132 / 145 |
| S6a org-wide group | **0.93 / 1.48** | 4.09 / 4.79 | 3.28 / 4.28 | 60.7 / 107 |
| S6b largest regular group | **0.84 / 1.57** | 3.36 / 4.51 | 2.83 / 6.31 | 60.0 / 116 |
| S1 / S2 after a restart (one request) | 7.0 / 3.9 | 23.5 / 33.2 | 86.6 / 23.9 | 233 / 972 |

### Changes (p50, ms)

| Scenario | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S7 add / remove a grant | 2.5 / 2.6 | 6.1 / 6.5 | 939 / 956 | 2.6 / 2.8 |
| S7 removed grant gone from search after | **3.5** | 10.0 | 961 | 53.4 |
| S8 add / remove 3 memberships | 3.7 / 3.7 | 7.7 / 6.9 | 10.0 / 9.9 | 3.1 / 3.4 |
| S8 removed memberships gone from search after | **4.6** | 11.9 | 13.4 | 55.4 |
| S11 read / update metadata | 0.4 / 2.4 | 8.5 / 14.6 | 1.1 / 1.4 | 0.6 / 4.4 |

The "gone from search after" times include the API round trips of the change
and of the search that confirms it.

### Load

| Scenario | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S9 ingest, one sequential writer | 240 docs/s | 118 docs/s | 1.1 docs/s | **304 docs/s** |
| S10 10 clients: searches/s, client p95 | **3 964/s, 4 ms** | 204/s, 148 ms | 838/s, 55 ms | 41/s, 458 ms |
| S10 100 clients: searches/s, client p95 | **2 512/s, 96 ms** | 103/s, 2.3 s | 1 552/s, 99 ms | 42/s, 4.1 s |
| S10 100 clients with ingest running | **2 388/s, 97 ms** | 93/s, 2.5 s | 1 590/s, 94 ms | 42/s, 4.3 s |

No request failed in any scenario.

## 3. Findings per database

All four adapters store an inverted index from principal to document IDs and
resolve the user's groups at query time (fan-out on read, ADR-1 and ADR-3).
They differ mainly in **how a page is assembled**, and that explains most of
the results.

### 3.1 PostgreSQL

Owner notes: [`docker/postgres/README.md`](../docker/postgres/README.md).

- **Fastest search in every scenario**, also for the heavy user, the deep page
  and the org-wide group. One SQL statement reads at most `limit` index entries
  per group (`LATERAL ... LIMIT`) and merges them in the database, so a page does
  not get slower with group size.
- **Fastest revocation** (3.5 ms until search no longer shows the document):
  the index lives in the same transaction as the grant.
- **Highest concurrency:** about 4 000 searches/s at 10 clients. Throughput falls
  at 100 clients (2 500/s); whether PostgreSQL's 4 CPUs or the API processes
  were the limit was not measured on this machine.
- **Largest storage** (1.24 GB): metadata is uncompressed `jsonb`, and the ACL has
  two indexes, one per direction.
- **Hybrid variant** (`postgres-fanout-write`, measured on a laptop only):
  about 30 % faster for the heavy user, but 2.75× the storage, 2× the import time
  and slower membership removal. Not worth it with this data.
- **Main risk:** it is a single server. 1.4 B documents must fit on one node or
  need an extra sharding layer, which was not tested.

### 3.2 ClickHouse

Owner notes: in the adapter header,
[`api/src/adapters/clickhouse.mjs`](../api/src/adapters/clickhouse.mjs).

- **Smallest storage** (0.23 GB, 5× less than PostgreSQL) and the **fastest
  import**, thanks to columnar compression.
- **Searches are 4–12× slower than PostgreSQL**, and the heavy user is the slowest
  case (27 ms). There is no in-place update, so grants and memberships are
  `ReplacingMergeTree` rows read with `FINAL` to hide replaced and deleted rows.
  That merge happens on every search and is probably the main cost; this was not
  profiled.
- **Poor concurrency:** about 100–200 searches/s, with client p95 above 2 s at
  100 clients. ClickHouse is built for few large analytical queries, not many
  small ones.
- **Writes** are inserts of newer row versions and are visible to the next
  search (10 ms).
- **Fits** a workload with huge volumes and few readers, such as audits or
  reports, rather than interactive per-user search.

### 3.3 Elasticsearch

Owner notes: [`docker/elasticsearch/README.md`](../docker/elasticsearch/README.md).

- **Second-fastest search** and the **least sensitive to the number of groups**:
  the whole user is one `terms` query, and index sorting by DID lets Lucene stop
  after one page. The heavy user (4.9 ms) is faster than the typical one (7.0 ms).
- **Scales with clients:** 840 searches/s at 10 clients, 1 550/s at 100, with
  client p95 under 100 ms.
- **Writes take about 1 s (S7) and ingest manages about 1 document/s (S9).** This
  is a setting, not a hard limit. The adapter writes with `refresh=wait_for`
  (`ES_REFRESH`, recorded in the results), so every write waits for the next index
  refresh, which happens once per second by default. It buys "visible to search
  when the request returns". The alternative (`ES_REFRESH=false`) would make
  writes fast, but a revoked permission would stay searchable for up to the
  refresh interval. That is the ADR-4 trade-off in one setting; a run with
  `ES_REFRESH=false` would quantify it.
- **Storage** 0.63 GB: metadata is stored but not indexed (`dynamic: false`).
  Filtering on metadata would need mapping changes and more storage.
- **OpenSearch** uses the same adapter and was about equal to Elasticsearch on a
  laptop. It has a hooks file but no result from this run.

### 3.4 Cassandra

Owner notes: [`docs/CASSANDRA_ANALYSIS.md`](CASSANDRA_ANALYSIS.md).

- **Fastest writes and ingest** (304 documents/s, grant changes 2.6 ms).
- **Searches are 50–110× slower than PostgreSQL** (49–137 ms), and concurrency stays
  at about 40 searches/s however many clients there are. Cassandra cannot sort
  or join across partitions, so the adapter reads the user's partitions, then
  merges and sorts them in Node.js. That work happens for every search in the
  API, not in the database.
- **Revocation** shows up in search after about 55 ms.
- **Slowest import** (142 s for 1 M). A 10 M run exists, but on another laptop
  (AMD Ryzen 7 5825U, import 66–84 min), so it cannot be compared with the rest.
- **Fits** this query only together with a separate search index; this agrees
  with the owner's conclusion.

## 4. Cross-cutting conclusions

1. **The access model matters more than the database.** All four store
   `principal → documents`. The winners are the two that let the database merge
   and cut off a page itself: PostgreSQL with `LATERAL ... LIMIT`, Elasticsearch
   with index sorting and early termination. The losers merge in the application
   (Cassandra) or have to deduplicate row versions on every read (ClickHouse
   `FINAL`).
2. **Revocation speed differs by two orders of magnitude**: PostgreSQL 3.5 ms,
   ClickHouse 10 ms, Cassandra 55 ms, Elasticsearch ~1 s. For permissions this is
   a security property, so the client's revocation deadline (an open question)
   can rule a database out.
3. **Storage favours the compressing stores**: ClickHouse 0.23 GB, Cassandra
   0.40 GB, Elasticsearch 0.63 GB, PostgreSQL 1.24 GB. A naive linear projection to
   1.4 B documents gives roughly 0.3 / 0.6 / 0.9 / 1.7 TB. That is a rough guide
   only, because index depth and compression change with size.
4. **Large groups do not make a page slower.** The largest regular group (S6b,
   289 k documents) is as fast as the org-wide group (S6a, 20 k documents) in
   every database, because no adapter reads all of a group's grants for one
   page. The cost that does grow is the number of groups per user (S2), except
   in Elasticsearch, where the whole user is one query.

## 5. Preliminary recommendation

**PostgreSQL with fan-out on read** is the best candidate on everything measured:
search, revocation and concurrency, with the simplest operations.
**Elasticsearch** is the strongest alternative if the client needs metadata
search or horizontal scaling, and can accept a refresh delay on permission
changes.

What could still change this:

- **Scale:** PostgreSQL is one node. If 10 M and 100 M runs show it degrading, or
  1.4 B does not fit on one server, Elasticsearch's sharding becomes decisive.
- **Requirements:** sorting or filtering by metadata breaks the DID-ordered page
  in PostgreSQL (ADR-5) and favours Elasticsearch.
- **Real data:** different skew from the client (groups per user, group sizes)
  shifts the per-group costs.

ClickHouse fits archival and analytical use, not interactive search. Cassandra
fits only as the write store behind a separate search index.

## 6. Threats to validity

- **One dataset size (1 M) and one run per database.** Nothing here is measured
  at 10 M or above on the shared machine.
- **Synthetic data:** grant counts, group sizes and skew are generator
  assumptions, not client figures.
- **Windows and Docker Desktop:** the databases run in a VM with Docker's network
  layer between API and database. S10 in particular may be limited by that
  rather than the database; on a laptop, PostgreSQL used only 1.3 of its 4 CPUs
  at 100 clients.
- **Adapter quality differs:** each owner tuned their own adapter. A result
  reflects the database *and* how well the adapter uses it (see Elasticsearch's
  refresh setting and Cassandra's application-side sort).
- **Single node for every database.** Cassandra and Elasticsearch are designed
  for clusters, and their strengths, distribution and replication, were not
  exercised.
- **Uncommitted working tree** during the runs (section 1).

## 7. Open items before the final report

| Item | Who |
| --- | --- |
| Review and correct your database's section | each owner |
| Run the PostgreSQL hybrid on the same machine (`npm run bench -- --adapter postgres-fanout-write`, about 5 min) | whoever has the i9 machine |
| Run Elasticsearch with `ES_REFRESH=false` to show the write and visibility trade-off; run OpenSearch | Elasticsearch owner |
| Update `docs/CASSANDRA_ANALYSIS.md` with the new numbers and the 10 M run | Cassandra owner |
| ClickHouse notes (design, pros and cons), like the other databases have | ClickHouse owner |
| 10 M and 100 M on one machine, or a decision to report 1 M only plus the projection | team |
| Client answers: revocation deadline, sorting and filtering needs, real ACL figures | contact person |
| Fill in ADR-6 in `architecture.md` from the final version of this document | team |
