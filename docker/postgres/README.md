# PostgreSQL (approach A)

Design note for the two PostgreSQL adapters in
[`api/src/adapters/postgres.mjs`](../../api/src/adapters/postgres.mjs):

| Adapter | Variant | Schema |
| --- | --- | --- |
| `postgres` | fan-out on read: group grants are resolved at query time | `public` |
| `postgres-fanout-write` | hybrid fan-out on write: direct grants and small groups precomputed per user | `fanout_write` |

Each variant has its own schema, so both can be imported into `sare_bench`
and `sare_test` side by side.
The container itself is the `postgres` profile of the root
[`compose.yaml`](../../compose.yaml), see [`docker/README.md`](../README.md);
server settings are in [`postgresql.conf`](postgresql.conf).

## Run

From the repository root:

```sh
docker compose --profile postgres up -d
cd api
npm install

# contract tests for both variants: always database sare_test, data replaced each run
npm run test:postgres
npm run test:postgres -- postgres-fanout-write   # one variant only

# benchmark database sare_bench (the adapters' default)
ADAPTER=postgres npm run import -- ../data/benchmark-1m
ADAPTER=postgres-fanout-write npm run import -- ../data/benchmark-1m
ADAPTER=postgres npm start
```

PowerShell: `$env:ADAPTER = 'postgres'` before `npm run import` / `npm start`.

- `test:postgres` reads `PG_USER`, `PG_PASSWORD`, `PG_PORT` from the root
  `.env` and ignores `PG_URL`, so it cannot reset `sare_bench` by accident.
- `npm start` / `npm run import` do not read `.env`. If you changed `PG_PORT`
  (e.g. to 5433 because a local PostgreSQL already uses 5432), set it or
  `PG_URL` in the shell as well.
- The importer refuses to load into non-empty tables. To reload a variant in
  `sare_bench`, drop its schema (`public` for `postgres`):

  ```sh
  docker compose exec postgres psql -U sare -d sare_bench -c "DROP SCHEMA fanout_write CASCADE"
  ```

| Variable | Default | Meaning |
| --- | --- | --- |
| `PG_URL` | `postgres://sare:sare@localhost:5432/sare_bench` | Adapter connection; the default is built from `PG_USER`, `PG_PASSWORD`, `PG_PORT` |
| `PG_SCHEMA` | `public` / `fanout_write` | Schema of the variant |
| `PG_PARTITIONS` | `16` | Hash partitions of `acl` (and `user_documents`); `0` = unpartitioned. Applies when the tables are created |
| `PG_FANOUT_MAX_MEMBERS` | `50` | `postgres-fanout-write`: largest group (by members at import) that is precomputed |
| `PG_POOL_SIZE` | `20` | Adapter connection pool size |
| `PG_RESET` | unset | `1` lets `importDataset` replace existing data (set by `test:postgres`) |
| `PG_TEST_URL` | `.../sare_test` | Database used by `test:postgres` |

## Schema (variant: fan-out on read)

```sql
documents   (did bigint PRIMARY KEY, doc jsonb)            -- whole DOCMETA record
acl         (principal_key text, did bigint,               -- 'user:u00000001', 'group:g00000002'
             PRIMARY KEY (principal_key, did))             -- inverted index, PARTITION BY HASH (principal_key)
             + UNIQUE INDEX (did, principal_key)           -- a document's ACL
memberships (user_id text, group_id text, PRIMARY KEY (user_id, group_id))
```

- One `acl` table serves both directions; the primary key is the inverted
  index `principal → DIDs`, the second index answers `GET /documents/:did/acl`.
  Both are index-only scans.
- Metadata is one `jsonb` column: the API reads and writes whole records and
  no query filters on metadata yet. Typed columns become worth it once
  filters or sorting on metadata are required (mentor question 4).

## Main query

```sql
WITH keys(key) AS (
  SELECT 'user:' || $1 UNION ALL
  SELECT 'group:' || group_id FROM memberships WHERE user_id = $1),
page AS (
  SELECT DISTINCT a.did FROM keys CROSS JOIN LATERAL (
    SELECT did FROM acl WHERE principal_key = keys.key AND did > $after
    ORDER BY did LIMIT $limit) a
  ORDER BY a.did LIMIT $limit)
SELECT d.doc FROM page JOIN documents d USING (did) ORDER BY page.did;
```

The obvious `WHERE principal_key = ANY($keys) ORDER BY did LIMIT n` must read
**every** grant of every key before sorting. For the org-wide group that is
~28 M rows at 1.4 B documents. The `LATERAL ... LIMIT` form reads at most
`limit` index entries per key, so a page costs `O(keys × limit)` regardless
of group size: about 3,200 entries for a heavy user with 32 keys (31 groups + the user). Deep paging
(S5) has the same cost because `after` is a key-range condition. Each lateral
probe touches exactly one partition (runtime pruning).

Hot queries are named prepared statements, so after a few executions
PostgreSQL reuses a generic plan. Without them, planning took ~2 ms per
search with 16 partitions, more than the execution itself.

## Import

`importDataset` recreates the (empty) tables without indexes, streams the
three datasets in parallel with `COPY ... FROM STDIN`, then builds the
indexes in parallel and runs `VACUUM (ANALYZE)`. The VACUUM sets the
visibility map, so searches are index-only scans without heap fetches.

## Benchmark

PostgreSQL uses the shared runner ([`api/bench/`](../../api/bench/README.md)),
like every other database. Its hooks are in
[`api/bench/databases/postgres.mjs`](../../api/bench/databases/postgres.mjs).
Generate the shared dataset once from the repository root, then from `api/`:

```sh
node script/generator.mjs --documents 1000000 --users 10000 --groups 1000 --seed 42 --out data/benchmark-1m
cd api
npm run bench:postgres                 # both variants, default options
npm run bench:postgres -- --reset      # replace data from an earlier run
npm run bench:postgres -- --skip-import  # reuse the imported data
```

`bench:postgres` is `npm run bench -- --adapter postgres,postgres-fanout-write`.
Each variant is imported into its own schema in `sare_bench` (`bench_read`,
`bench_fanout_write`). `public` and `sare_test` are never touched, and
`--reset` only replaces those two schemas. The cold runs restart the
`postgres` container. Results go to `results/postgres/<dataset>/`.

The run of 2026-11-02 below was made with the earlier PostgreSQL-only runner
(`api/bench/postgres.mjs`, result schema 1), which the shared runner replaces.

## First measurements (benchmark-1m)

Laptop, Windows 11 + Docker Desktop, PostgreSQL 17.5 with the committed
`postgresql.conf`, limits 4 CPU / 8 GB, warm cache. Not yet a benchmark run:
30 sequential requests per row. "API" is the `Server-Timing` header (adapter
plus driver plus the Docker Desktop network hop); "DB" is the mean execution
time in `pg_stat_statements`.

| | Value |
| --- | --- |
| Import (1 M documents, 3 M grants, ~30 k memberships) | 87 s (58 s in an earlier run on the same laptop) |
| Storage: documents / acl / whole database | 798 MB / 386 MB / 1.2 GB |

| Scenario | Request | API p50 | API min |
| --- | --- | ---: | ---: |
| S1 | typical user `u00005005`, first 100 | 5.6 ms | 2.5 ms |
| S2 | heavy user `u00000001` (32 keys), first 100 | 8.3 ms | 4.0 ms |
| S4 | empty user `u00010000` | 4.5 ms | 2.1 ms |
| S5 | heavy user, `after=900000` | 8.4 ms | 4.3 ms |
| S6 | org-wide group `g00000001` | 6.6 ms | 2.7 ms |
| S6 | largest regular group `g00000002` | 6.4 ms | 2.3 ms |

The database executes the user searches in 0.5–1.6 ms on average and the
group search in 1.0 ms, with zero planning time (means over all users in the
run; the heavy user alone takes about 2.2 ms, see the comparison below). The
rest of the API time is spent outside query execution: driver, JSON parsing
and the Docker Desktop network hop. That split was not measured separately.
Run the real benchmark on Linux or on the benchmark machine, and report
percentiles.

## Variant 2: hybrid fan-out on write (`postgres-fanout-write`)

Same tables as above, plus:

```sql
fanout_groups  (group_id text PRIMARY KEY)                  -- groups precomputed at import
user_documents (user_id text, did bigint,                   -- PARTITION BY HASH (user_id)
                PRIMARY KEY (user_id, did))                 -- direct grants + fanout-group grants
```

**Why hybrid.** Fully precomputing access is not feasible with this skew. In
benchmark-1m, the org-wide group has 9,999 members and the largest regular
group (`g00000002`) has 1,368 members and 289 k grants. Expanding every group
would create **896 M rows for 1 M documents**, about 1.25 trillion at 1.4 B.
Rows per maximum group size (`PG_FANOUT_MAX_MEMBERS`):

| Max members | Precomputed groups | Groups on read | `user_documents` rows |
| ---: | ---: | ---: | ---: |
| 10 | 94 | 906 | 0.4 M + 0.6 M direct |
| 25 | 908 | 92 | 12.5 M + direct |
| **50 (default)** | 964 | 36 | **23.3 M** in total |
| 100 | 982 | 18 | 38.8 M + direct |
| 1,000 | 998 | 2 | 301 M + direct |
| all | 1,000 | 0 | 896 M + direct |

**Search** reads at most `limit` DIDs from `user_documents` (one range scan)
plus `limit` from each large group of the user, and merges them as in
variant 1. The heavy user `u00000001` drops from 32 sources to 16 (15 large
groups). The typical user `u00005005` stays at 4 sources: all 3 of its groups
are large, so `user_documents` only replaces the direct-grant lookup.

**Writes** keep `user_documents` exact without reference counts:

- A grant added to a document, or a document created, inserts the rows its
  grants imply (`ON CONFLICT DO NOTHING`).
- Removing a grant deletes rows only for the grantee, or for the members of a
  precomputed group, and only where no other precomputed path to the
  document is left.
- A membership change applies only the difference: the documents of added
  precomputed groups are inserted, those of removed groups are deleted unless
  another path remains.
- Which groups are precomputed is decided at import and then kept. A
  precomputed group that grows stays precomputed; a group first seen later is
  resolved on read. Results stay correct either way; only the cost moves.

The contract test `access through several paths survives removing one of
them` covers these rules. All tests pass with `PG_FANOUT_MAX_MEMBERS` 0,
50 and 100000, and with `PG_PARTITIONS=0`.

### Comparison on benchmark-1m

Same laptop and setup as above. Search times are the median database
execution time over 9 runs (`EXPLAIN ANALYZE`, first page of 100). Write
times are the API's `Server-Timing` over 5 runs.

| | Fan-out on read | Hybrid fan-out on write |
| --- | ---: | ---: |
| Import | 87 s | 142 s |
| Storage (schema) | 1.2 GB | 3.25 GB (`user_documents` 2.1 GB) |
| S1 typical user | 0.74 ms | 0.63 ms |
| S2 heavy user | 2.22 ms | 1.13 ms |
| S4 empty user | 0.07 ms | 0.08 ms |
| S5 heavy user, `after=900000` | 2.60 ms | 1.07 ms |
| S7 add / remove a small-group grant | 4–8 / 3–5 ms | 12–37 / 12–20 ms |
| S8 add 3 small groups to a user | 12–24 ms | 25–32 ms |
| S8 remove those 3 groups | 9–21 ms | 68–97 ms |

Precomputing halves the heavy-user search but costs 2.7× the storage, 1.6×
the import time and roughly 2–7× slower writes in the cases above. The S1
difference is probably noise, because that user has 4 sources in both
variants. Both variants are already in the low milliseconds at 1 M documents.
Whether the difference matters depends on how they scale at 10 M and 100 M,
and on how often ACLs and memberships change (mentor question 3).

### Project benchmark run (2026-11-02, plugged in)

This is the project team's run from the repeatable benchmark script, recorded
separately from the earlier manual measurements above. It used generator v2,
seed 42, three warm-cache runs, 30 measured requests per read scenario per run,
five warmup requests, and five write samples per operation. The laptop was
connected to power. Full measurements and the exact dataset manifest are in
[`results.json`](../../results/postgres/benchmark-1m/run-2026-11-02T10-44-49-552Z/results.json)
and the adjacent `manifest.json`.

| Metric | Fan-out on read | Hybrid fan-out on write |
| --- | ---: | ---: |
| Import | 122.6 s | 412.1 s |
| Storage | 1.24 GB | 3.41 GB |
| S1 typical user, first page (p50 / p95) | 3.09 / 4.08 ms | 3.09 / 4.26 ms |
| S2 heavy user, first page (p50 / p95) | 4.63 / 5.33 ms | 3.34 / 3.94 ms |
| S3 org-wide-only user (p50 / p95) | 2.88 / 3.53 ms | 2.79 / 3.54 ms |
| S4 empty user (p50 / p95) | 1.85 / 2.34 ms | 1.90 / 2.33 ms |
| S5 heavy user, `after=900000` (p50 / p95) | 4.53 / 5.34 ms | 3.36 / 3.90 ms |
| S6 org-wide group (p50 / p95) | 2.71 / 3.26 ms | 2.55 / 3.16 ms |
| S6 largest regular group (p50 / p95) | 2.60 / 3.25 ms | 2.67 / 3.05 ms |
| S7 grant add / remove (p50) | 3.61 / 3.09 ms | 10.86 / 10.94 ms |
| S8 three memberships add / remove (p50) | 7.05 / 6.54 ms | 21.32 / 52.11 ms |

In this run, hybrid fan-out reduced heavy-user search p50 by about 28%, while
storage was 2.75× larger and import 3.36× slower. Membership changes were also
slower with hybrid fan-out because they update the derived per-user index.
Treat these as directional results from a single-client, warm-cache run on a
Windows laptop and one PostgreSQL container; they do not establish performance
at 1.4 B documents or under concurrent load. The separate earlier notebook/manual
measurements above are not combined with this run.

### Shared benchmark run (2026-11-09)

This is the first run with the shared runner (`npm run bench:postgres -- --reset`,
default options), from a clean working tree. It ran on a laptop with an
i5-12450H (12 threads), Windows 11 and Docker Desktop, with the container
limited to 4 CPU / 8 GB. Full data:
[`results.json`](../../results/postgres/benchmark-1m/run-2026-11-09T22-06-26-988Z/results.json),
[`summary.csv`](../../results/postgres/benchmark-1m/run-2026-11-09T22-06-26-988Z/summary.csv);
`npm run bench:compare -- ../results/postgres` prints all tables.

| Metric (API Server-Timing, p50 / p95) | Fan-out on read | Hybrid fan-out on write |
| --- | ---: | ---: |
| Import | 56 s | 115 s |
| Storage | 1.24 GB | 3.41 GB |
| S1 typical user | 3.57 / 8.11 ms | 3.52 / 10.9 ms |
| S2 heavy user | 5.05 / 15.1 ms | 3.68 / 10.2 ms |
| S3 org-wide-only user | 3.13 / 7.94 ms | 2.93 / 7.88 ms |
| S5 heavy user, deep page | 4.86 / 15.8 ms | 3.19 / 11.7 ms |
| S6 org-wide / largest group, p50 | 3.12 / 3.04 ms | 3.19 / 3.61 ms |
| First request after restart, S1 / S2 | 13.1 / 5.4 ms | 56.0 / 18.6 ms |
| S7 grant add / remove, p50 | 4.29 / 3.64 ms | 9.61 / 10.2 ms |
| S7 removed grant gone from search, p50 | 9.5 ms | 13.1 ms |
| S8 three memberships add / remove, p50 | 8.49 / 7.88 ms | 12.6 / 35.9 ms |
| S9 ingest, one writer | 79 documents/s | 101 documents/s |
| S10 10 / 100 clients | 539 / 698 searches/s | 619 / 677 searches/s |
| S10 100 clients, client p95 | 210 ms | 230 ms |

The picture matches the earlier runs:

- The hybrid makes the heavy user faster and the S8 removal slower.
- The hybrid needs 2.75× the storage and 2× the import time.
- The first search after a restart is slower for the hybrid, because its
  extra `user_documents` table must be read from disk first.

Limits of this run:

- **S10 does not measure PostgreSQL's capacity.** PostgreSQL used only about
  1.3 of its 4 CPUs at 100 clients. With a single API process, the API was at
  99 % of one core; the runner now uses 4 API processes and 4 load threads.
  The remaining limit is most likely the laptop or the Docker Desktop network
  layer (not verified). Compare S10 between databases only on the benchmark
  machine.
- **Throughput with ingest:** S10 with ingest came out slightly higher than
  without, so the differences between those rows are noise.
- **p95 values** vary by several milliseconds between runs on this laptop.

## Pros and cons

Measured means the laptop runs on benchmark-1m described above. These are
single-client runs, not the final benchmark, so they show direction rather
than final values.

### PostgreSQL in general

| Pros | Cons |
| --- | --- |
| Transactions: a grant or membership change is visible to the next search (checked by the contract tests in both variants; the delay was not timed as S7/S8) | One server: hash partitions organise data on that server but do not spread it across machines, so 1.4 B documents must fit on one node or need an extra sharding layer (not tested) |
| One conventional database: SQL, mature tooling, no extra service in the tested setup | Fast pages depend on one access pattern, ordering by DID; sorting or filtering by metadata needs a different plan and more indexes (not implemented) |
| Bulk load is simple: `COPY`, then indexes, then `VACUUM (ANALYZE)` (1 M documents in 58–87 s) | Needs tuning that is easy to miss: without prepared statements ~2 ms went to planning across 16 partitions; without `VACUUM`, index-only scans did heap fetches |
| `jsonb` keeps all 63 `DOCMETA` columns without schema work and makes partial updates one statement | `jsonb` stores the field names in every row: `documents` takes 798 MB per 1 M documents, including its primary key. A typed table was not measured for comparison |

### Variant 1: fan-out on read (`postgres`)

| Pros | Cons |
| --- | --- |
| Simplest model: one row per grant, no derived data to keep in sync | Search work grows with the number of a user's groups: 32 sources for the heavy user, which is the slower search here (2.2 ms vs 1.1 ms) |
| Smallest storage (1.2 GB) and fastest import (87 s) | |
| Fastest writes: a membership change only touches `memberships`, however many documents the groups grant | |
| Group size does not affect page cost, thanks to the per-source `LIMIT`: the org-wide group needs at most `limit` index entries | |

### Variant 2: hybrid fan-out on write (`postgres-fanout-write`)

| Pros | Cons |
| --- | --- |
| About 2× faster search for the heavy user (S2 and S5), who has half as many sources | No clear gain for the typical user, whose groups are all large in this dataset |
| `PG_FANOUT_MAX_MEMBERS` trades storage against search work without changing the code | 2.7× the storage (3.25 GB) and 1.6× the import time (142 s) |
| Large groups stay on read, which avoids the row explosion of a full fan-out (896 M rows at 1 M documents) | Slower writes; removing 3 small groups from a user is the worst case measured (68–97 ms vs 9–21 ms) |
| | More code and more ways to be wrong: removals must check for other access paths, so it needed its own contract test |
| | The list of precomputed groups is fixed at import and can go stale as groups grow; results stay correct, but cost can drift |

### Preliminary view

Variant 1 is the better default so far. It is simpler and smaller, and it is
already in the low milliseconds at 1 M documents, while variant 2 helps mainly
the heavy user. Variant 2 becomes more attractive if the client's data has many
users in many small groups and ACLs rarely change. This is not a final
recommendation; it depends on the open items below.

Rough linear scaling of the storage measured at 1 M documents gives about
1.7 TB for variant 1 and 4.6 TB for variant 2 at 1.4 B documents. This is only
an estimate: index depth, user counts and the threshold's effect will change
it, so the 10 M and 100 M runs must replace it.

### Not measured yet

- Imports and searches on 10 M and 100 M documents, so no scaling claim is
  backed by data yet.
- Concurrent searches (S10), sustained ingest (S9) and metadata read/update (S11).
- Cold-cache runs and database-only query time.
- More write samples; the current five samples make write p95 equal the maximum.
- Real client figures: the skew comes from generator assumptions, and the
  hybrid variant's benefit depends directly on them.

## Known limits and next variants

- Revocation and membership changes are immediate in both variants (S7, S8):
  variant 1 resolves grants and memberships on every query, and variant 2
  updates `user_documents` in the same transaction as the change.
- A user with very many groups multiplies the per-key probes. The hybrid
  variant removes the small groups from that count, but not the large ones.
- `pg_roaringbitmap` per principal is the third candidate variant; it needs a
  custom image (`docker/postgres/Dockerfile`, see [`docker/README.md`](../README.md)).
- Sorting or filtering by metadata (not by DID) breaks the per-key `LIMIT`
  trick and needs a different plan.
- `COPY` still writes WAL because the tables are created in a separate
  transaction; creating and loading them in one transaction would let
  `wal_level = minimal` skip it and probably speed up the import.
