# PostgreSQL (approach A)

Design note for the `postgres` adapter
([`api/src/adapters/postgres.mjs`](../../api/src/adapters/postgres.mjs)).
The container itself is the `postgres` profile of the root
[`compose.yaml`](../../compose.yaml), see [`docker/README.md`](../README.md);
server settings are in [`postgresql.conf`](postgresql.conf).

## Run

From the repository root:

```sh
docker compose --profile postgres up -d
cd api
npm install

# contract tests: always database sare_test, its data is replaced on every run
npm run test:postgres

# benchmark database sare_bench (the adapter's default)
ADAPTER=postgres npm run import -- ../data/benchmark-1m
ADAPTER=postgres npm start
```

PowerShell: `$env:ADAPTER = 'postgres'` before `npm run import` / `npm start`.

- `test:postgres` reads `PG_USER`, `PG_PASSWORD`, `PG_PORT` from the root
  `.env` and ignores `PG_URL`, so it cannot reset `sare_bench` by accident.
- `npm start` / `npm run import` do not read `.env`. If you changed `PG_PORT`
  (e.g. to 5433 because a local PostgreSQL already uses 5432), set it or
  `PG_URL` in the shell as well.
- The importer refuses to load into non-empty tables. To reload `sare_bench`:

  ```sh
  docker compose exec postgres psql -U sare -d sare_bench -c "DROP TABLE documents, acl, memberships"
  ```

| Variable | Default | Meaning |
| --- | --- | --- |
| `PG_URL` | `postgres://sare:sare@localhost:5432/sare_bench` | Adapter connection; the default is built from `PG_USER`, `PG_PASSWORD`, `PG_PORT` |
| `PG_PARTITIONS` | `16` | Hash partitions of `acl`; `0` = unpartitioned. Applies when the tables are created |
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
of group size: about 3,100 entries for a heavy user with 31 keys. Deep paging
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
| S2 | heavy user `u00000001` (31 keys), first 100 | 8.3 ms | 4.0 ms |
| S4 | empty user `u00010000` | 4.5 ms | 2.1 ms |
| S5 | heavy user, `after=900000` | 8.4 ms | 4.3 ms |
| S6 | org-wide group `g00000001` | 6.6 ms | 2.7 ms |
| S6 | largest regular group `g00000002` | 6.4 ms | 2.3 ms |

The database executes the user searches in 0.5–1.6 ms on average and the
group search in 1.0 ms, with zero planning time. Most of the API time and
almost all of the variance come from outside PostgreSQL. Run the real
benchmark on Linux or on the benchmark machine, and report percentiles.

## Known limits and next variants

- Revocation and membership changes are immediate (S7, S8): a grant is one
  row, and memberships are resolved on every query.
- A user with very many groups multiplies the per-key probes. Fan-out on write
  (`user_documents` precomputed per user) would make S2 one index range scan,
  but a membership change then rewrites up to millions of rows.
- `pg_roaringbitmap` per principal is the third candidate variant; it needs a
  custom image (`docker/postgres/Dockerfile`, see [`docker/README.md`](../README.md)).
- Sorting or filtering by metadata (not by DID) breaks the per-key `LIMIT`
  trick and needs a different plan.
- `COPY` still writes WAL because the tables are created in a separate
  transaction; creating and loading them in one transaction would let
  `wal_level = minimal` skip it and probably speed up the import.
