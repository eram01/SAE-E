# REST API and storage adapters

One Node.js REST API in front of interchangeable database adapters. Every
database is accessed through the same endpoints, so the contract tests and
benchmarks are identical for all of them. Node.js 20+; the core has no
dependencies, each adapter adds its own database driver.

## Run

```sh
cd api
npm test                                             # contract tests (memory adapter)
DATASET=../data/benchmark-1m npm start               # memory adapter, loads a dataset
ADAPTER=postgres PG_URL=postgres://... npm start     # a database adapter
ADAPTER=postgres npm run import -- ../data/benchmark-1m
```

On Windows PowerShell set variables first, e.g. `$env:ADAPTER = 'postgres'`.
`PORT` defaults to 3000.

Benchmarks: `npm run bench -- --adapter <name>` runs the shared scenarios
S1–S11 for any adapter, see [`bench/README.md`](bench/README.md).

## Environment

CASSANDRA_RESET - (Cassandra adapter only). Set to 1 to drop and recreate table data on adapter initialization. DANGER: Use only for data import (`src/import.mjs`) or tests. Do not use when starting the API server, as it will truncate all data.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness and active adapter |
| `POST` | `/documents` | Create `{ document: {DID, ...}, acl: [grant] }` |
| `GET` | `/documents/:did` | Read metadata |
| `PATCH` | `/documents/:did` | Change metadata fields |
| `GET` | `/documents/:did/acl` | Read a document's grants |
| `POST` | `/documents/:did/acl` | Add `{ principal_type, principal_id }` |
| `DELETE` | `/documents/:did/acl/:type/:principal` | Remove a grant |
| `GET` | `/users/:id/groups` | Read memberships |
| `PUT` | `/users/:id/groups` | Replace memberships `{ group_ids: [] }` |
| `GET` | `/users/:id/documents` | **Main query:** documents the user can read |
| `GET` | `/groups/:id/documents` | Documents granted to a group |

Search parameters: `limit` (1-1000, default 100), `after` (DID cursor from
the previous page's `next_after`), `fields` (comma list or `*`; default
`DID,XNAZEVDOKUMENTU,XTYPDOKUMENTU,XDATUMVYTVORENI`). Results are ordered by
numeric DID. Every response has a `Server-Timing: app;dur=<ms>` header for
measuring server-side latency.

```sh
curl "localhost:3000/users/u00000001/documents?limit=100"
curl "localhost:3000/users/u00000001/documents?limit=100&after=4711"
```

## Adapters

| File | Database | Status                                                                                |
| --- | --- |---------------------------------------------------------------------------------------|
| `src/adapters/memory.mjs` | In-memory reference | Done; defines correct results                                                         |
| `src/adapters/postgres.mjs` | PostgreSQL: `postgres` (fan-out on read), `postgres-fanout-write` (hybrid) | Done (`npm run test:postgres`), see [`docker/postgres`](../docker/postgres/README.md) |
| `src/adapters/cassandra.mjs` | Cassandra / ScyllaDB | Done, see [`docs/CASSANDRA_ANALYSIS.md`](../docs/CASSANDRA_ANALYSIS.md) |
| `src/adapters/elasticsearch.mjs` | Elasticsearch / OpenSearch: `elasticsearch`, `opensearch` | Done, see [`docker/elasticsearch`](../docker/elasticsearch/README.md) |
| `src/adapters/clickhouse.mjs` | ClickHouse | Done: fan-out on read (`CLICKHOUSE_URL`, `CLICKHOUSE_RESET=1` for tests)              |

The contract is documented in [`src/adapters/index.mjs`](src/adapters/index.mjs);
each stub's header suggests a starting schema. To implement one:

1. `npm install <driver>` in `api/` and import it inside `init()` (`await import(...)`),
   so the other adapters and the memory tests still run without that driver.
2. Replace `createStubAdapter(...)` with an object implementing every method
   (or pass the finished methods as the second argument of `createStubAdapter`
   to keep the rest returning 501 while you work).
3. Use `readDataset()` and `batches()` from `src/dataset.mjs` for bulk import.
4. Start the database ([`docker/`](../docker/README.md)) with an empty test schema (and run
   `CASSANDRA_RESET=1 ADAPTER=<name> npm test` for cassandra). The test imports a small generated dataset,
   compares every search with a brute-force answer, and modifies ACLs, so never
   point it at the benchmark database.

An adapter may store access however it likes (fan-out on read, fan-out on
write, bitmaps...) as long as the contract tests pass. Different variants of
one database can be separate adapters, e.g. `postgres-fanout-write`.
