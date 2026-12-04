# Benchmark analysis

**Status: draft for team review, updated with the 10 M run (2026-11-20).**

Each database owner should check their section, correct anything wrong and add
what is missing before the review meeting. The numbers come from one run per
database and dataset size, so the conclusions are preliminary; section 7 lists
what is still missing for a final recommendation.

The full comparison tables are in
[`results/comparison/benchmark-10m-20026-11-20.md`](../results/comparison/benchmark-10m-20026-11-20.md)
(10 M) and
[`results/comparison/benchmark-1m-2026-11-15.md`](../results/comparison/benchmark-1m-2026-11-15.md)
(1 M). The architecture this measures is in [`architecture.md`](architecture.md);
how the benchmark works is in [`api/bench/README.md`](../api/bench/README.md).

## 1. Setup

| | 1 M run | 10 M run |
| --- | --- | --- |
| Machine | Intel i9-13900KF (32 threads), 34 GB RAM, Windows 11, Docker Desktop | same |
| Database containers | 4 CPU / 8 GB each | **8 CPU / 16 GB each** |
| Database settings that follow the container | PG `shared_buffers` 2 GB, ES heap 4 GB, CH `max_threads` 4 | PG 4 GB, ES 8 GB, CH 8 |
| Dataset | `benchmark-1m`: 1 M documents, 3 M grants, 10 k users, 1 k groups | `benchmark-10m`: 10 M documents, 30 M grants, 50 k users, 5 k groups |
| Largest regular group (S6b) | 289 k documents | 2.4 M documents |
| Org-wide group (S6a) | 2 % of documents (20 k) | 2 % of documents (200 k) |
| Runner commit | `3a83e03` | `2f5bb86` |
| Date | 2026-11-15, all four runs within 35 minutes | 2026-11-20, all four runs between 12:18 and 13:04 |

Common to both: generator v2, seed 42; PostgreSQL 17.5, ClickHouse 25.3,
Elasticsearch 8.17.4, Cassandra 5.0.4; one database running at a time; default
runner options (warm searches 3 × 30 requests after 5 warmup, 20 samples per
write, 1 cold run, S10 with 10/50/100 clients for 10 s); 4 API processes and 4
load-generating threads.

**The 10 M run changed two things at once:** ten times the data and twice the
CPU and memory per database (the PO asked for more processing power). A
difference between the runs can therefore come from either. Where a result
stayed flat or got worse despite the extra resources, the data size is the
likely cause; where it got better, the extra resources are. Section 6 lists what
would separate the two.

In the 10 M run, PostgreSQL ran from a clean working tree; ClickHouse,
Elasticsearch and Cassandra are marked as made from a working tree with
uncommitted changes (in the 1 M run all four were). Only the PostgreSQL read
variant (`postgres`) was run; the hybrid variant was measured only on a laptop
(section 3.1).

All times are measured inside the API (`Server-Timing`: adapter + database) unless
the table says "client", which also includes HTTP.

## 2. Results at 10 M

### Import and storage

| | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| Import, 10 M documents | 130 s | **108 s** | 228 s | 1 390 s (23 min) |
| Storage | 12.42 GB | **2.38 GB** | 3.23 GB | 4.57 GB |

Storage is each database's own figure: exact sizes for PostgreSQL
(`pg_total_relation_size`), ClickHouse (`system.parts`) and Elasticsearch (`_stats`,
primaries, after force-merge to one segment), and `nodetool tablestats` for
Cassandra.

### Searches, first page of 100 (p50 / p95, ms)

| Scenario | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S1 typical user | **1.97 / 3.00** | 7.88 / 9.84 | 6.43 / 9.35 | 76.2 / 121 |
| S2 heavy user (31 groups) | **1.85 / 3.10** | 26.9 / 30.0 | 4.78 / 6.78 | 176 / 206 |
| S3 only the org-wide group | **1.28 / 2.22** | 7.41 / 9.95 | 4.56 / 5.73 | 63.1 / 96.9 |
| S4 empty user | **0.43 / 0.76** | 5.17 / 6.07 | 2.32 / 3.24 | 49.5 / 92.2 |
| S5 heavy user, deep page | **2.54 / 3.17** | 28.9 / 33.4 | 39.4 / 42.2 | 158 / 185 |
| S6a org-wide group | **0.89 / 2.20** | 3.94 / 5.13 | 3.13 / 4.51 | 61.3 / 81.4 |
| S6b largest regular group | **0.94 / 1.42** | 3.46 / 4.93 | 2.98 / 4.44 | 61.4 / 84.5 |
| S1 / S2 / S5 after a restart (one request) | 7.6 / 4.1 / 3.7 | 21.1 / 38.0 / 29.1 | 118 / 28.3 / 236 | 270 / 659 / 201 |

### Changes (p50, ms)

| Scenario | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S7 add / remove a grant | 3.7 / 3.7 | 6.2 / 6.4 | 936 / 935 | 2.4 / 2.8 |
| S7 removed grant gone from search after | **4.6** | 10.0 | 938 | 53.1 |
| S8 add / remove 3 memberships | 5.0 / 4.9 | 7.4 / 7.1 | 12.6 / 12.9 | 3.2 / 3.3 |
| S8 removed memberships gone from search after | **5.8** | 12.9 | 16.3 | 54.6 |
| S11 read / update metadata | 0.7 / 3.8 | 8.8 / 15.3 | 1.1 / 1.3 | 0.6 / 4.4 |

The "gone from search after" times include the API round trips of the change
and of the search that confirms it.

### Load

| Scenario | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S9 ingest, one sequential writer | 182 docs/s | 118 docs/s | 1.2 docs/s | **386 docs/s** |
| S10 10 clients: searches/s, client p95 | **4 047/s, 4 ms** | 452/s, 55 ms | 730/s, 61 ms | 43/s, 484 ms |
| S10 100 clients: searches/s, client p95 | **5 009/s, 31 ms** | 214/s, 1.1 s | 654/s, 294 ms | 51/s, 3.6 s |
| S10 100 clients with ingest running | **4 997/s, 30 ms** | 205/s, 1.1 s | 600/s, 311 ms | 49/s, 3.4 s |

No request failed in any scenario.

### 2.1 From 1 M to 10 M

Ratio 10 M ÷ 1 M (data ×10, resources ×2). Below 1 means faster or smaller at
10 M.

| | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| Import time | 11.4× | 10.0× | **13.6×** | 9.8× |
| Storage | 10.0× | 10.2× | **5.1×** | 11.5× |
| S1 typical user, p50 | 1.8× (1.1 → 2.0 ms) | 1.05× | 0.92× | 1.01× |
| S2 heavy user, p50 | 0.80× | 1.00× | 0.98× | 1.28× |
| S5 deep page, p50 | 1.06× | 1.10× | **4.1×** (9.5 → 39 ms) | 1.20× |
| S7 revocation visible | 1.3× (3.5 → 4.6 ms) | 1.00× | 0.98× | 0.99× |
| S9 ingest throughput | 0.76× | 1.00× | 1.1× | 1.27× |
| S10 throughput, 10 clients | 1.02× | 2.2× | 0.87× | 1.05× |
| S10 throughput, 100 clients | **2.0×** | 2.1× | **0.42×** | 1.21× |

What this shows:

- **Single-request search latency did not grow with the data** in PostgreSQL,
  ClickHouse and Elasticsearch, and grew by at most 30 % in Cassandra. The one
  exception is Elasticsearch's deep page (S5), which became 4× slower. Pages are
  still cut off early, so a page does not cost more because a user can see more
  documents. PostgreSQL's typical user (S1) is slower probably because that user now
  sees about twice as many documents (10× documents, 5× users), but it is still 2 ms.
- **Import time and storage grow linearly** (about 10×) for PostgreSQL,
  ClickHouse and Cassandra. Elasticsearch is the outlier both ways: import grew
  faster than the data (13.6×, the single-segment force-merge at the end is the
  likely cost) and storage grew only 5×. The storage figure is unexplained and
  should be checked by the Elasticsearch owner before it is projected.
- **The extra CPU paid off in concurrency for PostgreSQL and ClickHouse**, which
  both doubled their throughput at 100 clients. **Elasticsearch lost more than
  half its throughput at 100 clients despite twice the CPU and heap**, and the
  slowdown is inside the API's `Server-Timing` (p50 at 50 clients 21 → 70 ms), so
  it is the database, not the HTTP layer. Cassandra barely moved, which fits a
  bottleneck in the API's Node.js merge rather than in the database.

## 3. Findings per database

All four adapters store an inverted index from principal to document IDs and
resolve the user's groups at query time (fan-out on read, ADR-1 and ADR-3).
They differ mainly in **how a page is assembled**, and that explains most of
the results.

### 3.1 PostgreSQL

Owner notes: [`docker/postgres/README.md`](../docker/postgres/README.md).

- **Fastest search in every scenario at both sizes**, also for the heavy user,
  the deep page and the org-wide group (0.4–2.5 ms at 10 M). One SQL statement
  reads at most `limit` index entries per group (`LATERAL ... LIMIT`) and merges
  them in the database, so a page does not get slower with group size or data
  size: the largest group is now 2.4 M documents and still takes under 1 ms.
- **Fastest revocation** (4.6 ms until search no longer shows the document,
  3.5 ms at 1 M): the index lives in the same transaction as the grant.
- **Highest concurrency, and it scales with CPU:** about 4 000 searches/s at 10
  clients and 5 000/s at 50–100 clients, with client p95 31 ms at 100 clients.
  At 1 M with 4 CPUs, throughput fell to 2 500/s at 100 clients; doubling the CPU
  doubled it, so the database's CPU was the limit then. Throughput is now flat
  between 50 and 100 clients; whether the 4 API processes are the new limit was
  not measured.
- **Writes got somewhat slower with size:** grant changes 2.5 → 3.7 ms, metadata
  update 2.4 → 3.8 ms, ingest 240 → 182 documents/s. The indexes are ten times
  larger, so each insert maintains a deeper B-tree.
- **Largest storage** (12.4 GB, 5× ClickHouse): metadata is uncompressed `jsonb`
  (the documents table alone is 8.4 GB of the 12.4 GB), and the ACL has two indexes, one per direction.
  At 10 M the data still almost fits in the container's 16 GB of memory; at
  100 M (about 124 GB) it will not, which is the next real test.
- **Hybrid variant** (`postgres-fanout-write`, measured on a laptop at 1 M only):
  about 30 % faster for the heavy user, but 2.75× the storage, 2× the import time
  and slower membership removal. Not worth it with this data.
- **Main risk:** it is a single server. A linear projection gives about 1.7 TB
  for 1.4 B documents, which must fit on one node or needs an extra sharding
  layer, which was not tested.

### 3.2 ClickHouse

Owner notes: in the adapter header,
[`api/src/adapters/clickhouse.mjs`](../api/src/adapters/clickhouse.mjs).

- **Smallest storage** (2.38 GB, 5× less than PostgreSQL) and the **fastest
  import** (108 s), thanks to columnar compression. Both grow linearly.
- **Search latency is flat with data size** (S1 7.5 → 7.9 ms, S2 26.8 → 26.9 ms),
  but still 4–15× slower than PostgreSQL, and the heavy user is the slowest case
  (27 ms). Part of the flatness may come from `max_threads` going from 4 to 8,
  which lets one query use more cores. There is no in-place update, so grants and
  memberships are `ReplacingMergeTree` rows read with `FINAL` to hide replaced and
  deleted rows. That merge happens on every search and is probably the main
  cost; this was not profiled.
- **Concurrency doubled with the CPU but is still poor:** 450 searches/s at 10
  clients, and about 200/s with client p95 over 1 s at 50–100 clients.
  Throughput falls as clients are added, because ClickHouse is built for few
  large analytical queries, not many small ones.
- **Writes** are inserts of newer row versions and are visible to the next
  search (10 ms), unchanged from 1 M.
- **Fits** a workload with huge volumes and few readers, such as audits or
  reports, rather than interactive per-user search.

### 3.3 Elasticsearch

Owner notes: [`docker/elasticsearch/README.md`](../docker/elasticsearch/README.md).

- **Second-fastest single-request search** and the **least sensitive to the
  number of groups**: the whole user is one `terms` query, and index sorting by
  DID lets Lucene stop after one page. The heavy user (4.8 ms) is faster than the
  typical one (6.4 ms), and first-page times did not change from 1 M.
- **The deep page got 4× slower** (S5 9.5 → 39 ms, and 236 ms right after a
  restart). Reaching a page at 90 % of the DIDs means skipping more of each
  posting list, and those lists are ten times longer. This is the first search
  scenario in any database that clearly grows with data size; it needs a look
  before 100 M.
- **Concurrency got worse with size, even with twice the resources:** 1 550
  searches/s at 100 clients at 1 M, 650/s at 10 M, with client p95 rising from
  99 to 294 ms. The index is a single shard, so each query runs on one thread
  over a ten-times-larger index; more shards may help, but that was not tested.
  At 1 M Elasticsearch was close to PostgreSQL at 100 clients (1 550 vs
  2 500/s); at 10 M PostgreSQL handles 7.7× more.
- **Writes take about 1 s (S7) and ingest manages about 1 document/s (S9),** as
  at 1 M. This is a setting, not a hard limit. The adapter writes with
  `refresh=wait_for` (`ES_REFRESH`, recorded in the results), so every write
  waits for the next index refresh, which happens once per second by default. It
  buys "visible to search when the request returns". The alternative
  (`ES_REFRESH=false`) would make writes fast, but a revoked permission would stay
  searchable for up to the refresh interval. That is the ADR-4 trade-off in one
  setting; a run with `ES_REFRESH=false` would quantify it.
- **Storage** 3.23 GB, only 5× the 1 M figure for 10× the data (see section
  2.1). Metadata is stored but not indexed (`dynamic: false`). Filtering on
  metadata would need mapping changes and more storage.
- **Import** grew faster than the data (17 s → 228 s).
- **OpenSearch** uses the same adapter and was about equal to Elasticsearch on a
  laptop at 1 M. It has a hooks file but no result on the shared machine.

### 3.4 Cassandra

Owner notes: [`docs/CASSANDRA_ANALYSIS.md`](CASSANDRA_ANALYSIS.md).

- **Fastest writes and ingest** (386 documents/s, grant changes 2.4–2.8 ms), and
  ingest improved with the extra CPU.
- **Searches are 40–115× slower than PostgreSQL** (50–176 ms), and concurrency
  stays at 40–50 searches/s however many clients and CPUs there are. Cassandra
  cannot sort or join across partitions, so the adapter reads the user's
  partitions, then merges and sorts them in Node.js. That work happens for every
  search in the API, not in the database, so more database CPU does not help.
  The heavy user got 28 % slower with the data (137 → 176 ms), because the merge
  handles more rows.
- **Revocation** shows up in search after about 53 ms, unchanged.
- **Slowest import:** 23 minutes for 10 M on the shared machine (the earlier
  10 M run on a laptop took 66–84 min). Linear, so 1.4 B would take about two
  days with one loader.
- **Fits** this query only together with a separate search index; this agrees
  with the owner's conclusion.

## 4. Cross-cutting conclusions

1. **The access model matters more than the database.** All four store
   `principal → documents`. The winners are the two that let the database merge
   and cut off a page itself: PostgreSQL with `LATERAL ... LIMIT`, Elasticsearch
   with index sorting and early termination. The losers merge in the application
   (Cassandra) or have to deduplicate row versions on every read (ClickHouse
   `FINAL`). The 10 M run confirms this: page cut-off is why search latency
   stayed flat with ten times the data.
2. **Revocation speed differs by two orders of magnitude** and does not depend
   on data size: PostgreSQL 4.6 ms, ClickHouse 10 ms, Cassandra 53 ms,
   Elasticsearch ~1 s. For permissions this is a security property, so the
   client's revocation deadline (an open question) can rule a database out.
3. **Concurrency, not single-request latency, is where size starts to show.**
   With twice the CPU, PostgreSQL and ClickHouse doubled their throughput at 100
   clients, while Elasticsearch more than halved. Single requests hide this: at
   10 M Elasticsearch's first page is as fast as at 1 M.
4. **Storage favours the compressing stores**: ClickHouse 2.38 GB, Elasticsearch
   3.23 GB, Cassandra 4.57 GB, PostgreSQL 12.42 GB at 10 M. A linear projection to
   1.4 B documents (×140) gives roughly:

   | | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
   | --- | ---: | ---: | ---: | ---: |
   | Storage (from 10 M) | 1.7 TB | 0.33 TB | 0.45 TB | 0.64 TB |
   | Storage (from 1 M, previous estimate) | 1.7 TB | 0.33 TB | 0.88 TB | 0.56 TB |
   | Import with one loader (from 10 M) | 5 h | 4 h | 9 h or more | 54 h |

   PostgreSQL and ClickHouse give the same projection from both sizes, which
   makes it more trustworthy for them. Elasticsearch's halved estimate depends on
   the unexplained storage figure (section 2.1), and its import grows faster
   than linearly. Single-node figures without replicas.
5. **Large groups do not make a page slower.** The largest regular group (S6b)
   grew from 289 k to 2.4 M documents and is still as fast as the org-wide group
   (S6a) in every database, because no adapter reads all of a group's grants for
   one page. The cost that does grow is the number of groups per user (S2),
   except in Elasticsearch, where the whole user is one query, and the depth of
   the page in Elasticsearch (S5).

## 5. Preliminary recommendation

**PostgreSQL with fan-out on read** remains the best candidate on everything
measured, and the 10 M run strengthens the case: search latency did not grow
with the data, revocation stays under 5 ms, and its lead in concurrency widened
(5 000 vs 650 searches/s for Elasticsearch at 100 clients). It also has the
simplest operations.
**Elasticsearch** is still the strongest alternative if the client needs
metadata search or horizontal scaling and can accept a refresh delay on
permission changes, but its concurrency and deep-page results at 10 M weaken it:
it would need more shards or nodes to keep up, which was not tested.

What could still change this:

- **Scale:** PostgreSQL is one node and at 10 M its data still almost fits in
  memory. If 100 M (about 124 GB, beyond the container's memory) shows it
  degrading, or 1.4 B (about 1.7 TB) does not fit on one server,
  Elasticsearch's sharding becomes decisive.
- **Requirements:** sorting or filtering by metadata breaks the DID-ordered page
  in PostgreSQL (ADR-5) and favours Elasticsearch.
- **Real data:** different skew from the client (groups per user, group sizes)
  shifts the per-group costs.

ClickHouse fits archival and analytical use, not interactive search. Cassandra
fits only as the write store behind a separate search index.

## 6. Threats to validity

- **Two variables changed between the runs.** The 10 M run had ten times the
  data and twice the CPU and memory per database. Improvements may come from the
  resources and hide a slowdown from the data; only results that stayed flat or
  got worse can be attributed to data size with some confidence. A 10 M run at
  4 CPU / 8 GB (or a 1 M run at 8 CPU / 16 GB) would separate them.
- **One run per database and size.** S10 in particular varies between runs
  (Elasticsearch's 10 clients with ingest was faster than without at both
  sizes).
- **Mostly in memory.** At 10 M every database's data fits, or almost fits, in
  its container's 16 GB, and the "after a restart" measurement restarts only the
  database process, not the OS page cache. Disk-bound behaviour is not measured
  yet.
- **Synthetic data:** grant counts, group sizes and skew are generator
  assumptions, not client figures.
- **Windows and Docker Desktop:** the databases run in a VM with Docker's network
  layer between API and database. S10 may be limited by that or by the 4 API
  processes rather than the database; PostgreSQL's plateau at 5 000/s may be
  such a limit.
- **Adapter quality differs:** each owner tuned their own adapter. A result
  reflects the database *and* how well the adapter uses it (see Elasticsearch's
  refresh setting and single shard, and Cassandra's application-side sort).
- **Single node for every database.** Cassandra and Elasticsearch are designed
  for clusters, and their strengths, distribution and replication, were not
  exercised.
- **Uncommitted working tree** for ClickHouse, Elasticsearch and Cassandra in the
  10 M run, and for all four in the 1 M run (section 1).

## 7. Still missing for a final recommendation

- **100 M runs**, at least for PostgreSQL and Elasticsearch. A PostgreSQL 100 M
  run was started on 2026-11-20 but left only a manifest, no results.
- **Separating data size from resources** (section 6).
- **Elasticsearch:** explanation of the 5× storage growth, a run with
  `ES_REFRESH=false`, and a run with more than one shard to see whether
  concurrency recovers.
- **Bottleneck checks:** whether PostgreSQL's 5 000/s is the API's limit, and a
  profile of ClickHouse's `FINAL`.
- **Repeat runs** from a clean, committed working tree.
- **The client's answers:** revocation deadline, metadata search or sorting, and
  real distribution of groups per user and group sizes.
