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

## Results (final run, 2026-11-15)

Shared benchmark on the team's benchmark machine: i9-13900KF, Windows 11 +
Docker Desktop, container limited to 4 CPU / 8 GB, `benchmark-1m`, default
options. Only variant 1 (`postgres`) was part of this run. The comparison with
the other databases is in [`docs/analysis.md`](../../docs/analysis.md), and the
raw data is in
[`results/postgres/benchmark-1m/run-2026-11-15T21-30-32-256Z`](../../results/postgres/benchmark-1m/run-2026-11-15T21-30-32-256Z/results.json).

| Scenario | Result (API Server-Timing, p50 / p95) |
| --- | ---: |
| Import, 1 M documents | 11.4 s |
| Storage | 1.24 GB |
| S1 typical user | 1.11 / 1.80 ms |
| S2 heavy user (32 sources) | 2.32 / 3.03 ms |
| S3 only the org-wide group | 1.10 / 2.01 ms |
| S4 empty user | 0.45 / 0.78 ms |
| S5 heavy user, deep page | 2.40 / 3.19 ms |
| S6 org-wide / largest regular group | 0.93 / 0.84 ms (p50) |
| First request after a restart, S1 / S2 | 7.0 / 3.9 ms |
| S7 add / remove a grant | 2.53 / 2.62 ms (p50) |
| S7 removed grant gone from search after | 3.5 ms (p50) |
| S8 add / remove 3 memberships | 3.70 / 3.67 ms (p50) |
| S11 read / update metadata | 0.43 / 2.43 ms (p50) |
| S9 ingest, one sequential writer | 240 documents/s |
| S10 10 / 50 / 100 clients | 3 964 / 3 345 / 2 512 searches/s, client p95 4 / 42 / 96 ms |
| S10 100 clients with ingest | 2 388 searches/s, client p95 97 ms |

PostgreSQL was the fastest of the four databases in every search scenario and
in revocation, and had the highest concurrency. Throughput falls from 10 to 100
clients; whether PostgreSQL's 4 CPUs or the 4 API processes were the limit was
not measured on this machine.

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

### Variant comparison (laptop, 2026-11-09)

The hybrid was not part of the final run, so the two variants are compared
from a shared-runner run on a laptop: i5-12450H, Windows 11 + Docker Desktop,
4 CPU / 8 GB, clean working tree, default options
([results](../../results/postgres/benchmark-1m/run-2026-11-09T22-06-26-988Z/results.json)).
Absolute times are about 2–5× higher than on the benchmark machine; the ratios
between the variants are what matters here.

| Metric (API Server-Timing, p50 / p95) | Fan-out on read | Hybrid fan-out on write |
| --- | ---: | ---: |
| Import | 56 s | 115 s |
| Storage | 1.24 GB | 3.41 GB |
| S1 typical user | 3.57 / 8.11 ms | 3.52 / 10.9 ms |
| S2 heavy user | 5.05 / 15.1 ms | 3.68 / 10.2 ms |
| S3 org-wide-only user | 3.13 / 7.94 ms | 2.93 / 7.88 ms |
| S5 heavy user, deep page | 4.86 / 15.8 ms | 3.19 / 11.7 ms |
| First request after restart, S1 / S2 | 13.1 / 5.4 ms | 56.0 / 18.6 ms |
| S7 grant add / remove, p50 | 4.29 / 3.64 ms | 9.61 / 10.2 ms |
| S7 removed grant gone from search, p50 | 9.5 ms | 13.1 ms |
| S8 three memberships add / remove, p50 | 8.49 / 7.88 ms | 12.6 / 35.9 ms |
| S9 ingest, one writer | 79 documents/s | 101 documents/s |
| S10 10 / 100 clients | 539 / 698 searches/s | 619 / 677 searches/s |

How the variants compare:

- The hybrid makes the heavy user about 30 % faster and the S8 removal about
  4.5× slower.
- It needs 2.75× the storage and 2× the import time.
- Its first search after a restart is slower, because the extra
  `user_documents` table must be read from disk first.
- On the laptop, S10 was limited by the laptop, not PostgreSQL (PostgreSQL used
  about 1.3 of its 4 CPUs), and p95 values vary by several milliseconds between
  runs.

### Earlier measurements

These were superseded by the runs above and are kept for traceability only:

- Manual measurements and `EXPLAIN ANALYZE` timings from 2026-10-30: query
  plans, the cost of planning without prepared statements, and database-only
  execution of 0.5–2.6 ms. They are recorded in the git history of this file.
- The run of 2026-11-02 with the earlier PostgreSQL-only runner (result
  schema 1):
  [results](../../results/postgres/benchmark-1m/run-2026-11-02T10-44-49-552Z/results.json).

## Pros and cons

Numbers for variant 1 come from the final run. The comparison between the
variants comes from the laptop run, as a ratio.

### PostgreSQL in general

| Pros | Cons |
| --- | --- |
| Transactions: a grant or membership change is visible to the next search; a removed grant was gone after 3.5 ms (S7), the fastest of the four databases | One server: hash partitions organise data on that server but do not spread it across machines, so 1.4 B documents must fit on one node or need an extra sharding layer (not tested) |
| One conventional database: SQL, mature tooling, no extra service in the tested setup | Fast pages depend on one access pattern, ordering by DID; sorting or filtering by metadata needs a different plan and more indexes (not implemented) |
| Bulk load is simple: `COPY`, then indexes, then `VACUUM (ANALYZE)` (1 M documents in 11 s on the benchmark machine) | Needs tuning that is easy to miss: without prepared statements ~2 ms went to planning across 16 partitions; without `VACUUM`, index-only scans did heap fetches |
| `jsonb` keeps all 63 `DOCMETA` columns without schema work and makes partial updates one statement | `jsonb` stores the field names in every row: `documents` takes 798 MB per 1 M documents, including its primary key. A typed table was not measured for comparison |

### Variant 1: fan-out on read (`postgres`)

| Pros | Cons |
| --- | --- |
| Simplest model: one row per grant, no derived data to keep in sync | Search work grows with the number of a user's groups: 32 sources for the heavy user, which is the slower search here (2.3 ms vs 1.1 ms p50) |
| Fastest search of all four databases in every scenario, and the highest concurrency (about 4 000 searches/s at 10 clients) | |
| Smaller storage (1.24 GB) and faster import than the hybrid | |
| Fastest writes: a membership change only touches `memberships`, however many documents the groups grant | |
| Group size does not affect page cost, thanks to the per-source `LIMIT`: the org-wide group needs at most `limit` index entries | |

### Variant 2: hybrid fan-out on write (`postgres-fanout-write`)

| Pros | Cons |
| --- | --- |
| About 30 % faster search for the heavy user (S2, S5), who has half as many sources | No clear gain for the typical user, whose groups are all large in this dataset |
| `PG_FANOUT_MAX_MEMBERS` trades storage against search work without changing the code | 2.75× the storage (3.41 GB) and 2× the import time |
| Large groups stay on read, which avoids the row explosion of a full fan-out (896 M rows at 1 M documents) | Slower writes; removing 3 memberships is the worst case measured (about 4.5× slower) |
| | More code and more ways to be wrong: removals must check for other access paths, so it needed its own contract test |
| | The list of precomputed groups is fixed at import and can go stale as groups grow; results stay correct, but cost can drift |

### Preliminary view

Variant 1 is the better default. It is simpler and smaller, and on the
benchmark machine it answers every search in about 1–2 ms at 1 M documents,
while variant 2 helps mainly the heavy user. Across databases, PostgreSQL with
variant 1 is the current lead candidate (see
[`docs/analysis.md`](../../docs/analysis.md)). Variant 2 becomes more attractive if the client's data has many
users in many small groups and ACLs rarely change. This is not a final
recommendation; it depends on the open items below.

Rough linear scaling of the storage measured at 1 M documents gives about
1.7 TB for variant 1 and 4.8 TB for variant 2 at 1.4 B documents. This is only
an estimate: index depth, user counts and the threshold's effect will change
it, so the 10 M and 100 M runs must replace it.

### Not measured yet

- Imports and searches on 10 M and 100 M documents, so no scaling claim is
  backed by data yet.
- The hybrid variant on the benchmark machine.
- Whether PostgreSQL or the API limits S10 at 100 clients on the benchmark machine.
- A cold OS page cache: the cold runs restart only the database process.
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
