# Docker setup

For the colleague running 10M and larger datasets, use the
[benchmark handoff](BENCHMARK.md) and root `.env.benchmark.example` preset
(8 CPUs / 16 GiB per database). The defaults below remain for development.

All databases run from one [`compose.yaml`](../compose.yaml) in the
repository root, one Compose profile per database. Everyone uses the same
pinned images, the same server configuration from this folder and the same
CPU/RAM limits, so results from different laptops and the benchmark machine
are comparable. Requires Docker Desktop (Windows/macOS) or Docker Engine with
Compose v2.

## Layout

```text
compose.yaml                     all services, profiles, limits, volumes
.env.example                     copy to .env to override limits, ports, passwords
docker/
  api/Dockerfile                 REST API image (profile "api")
  postgres/postgresql.conf       server settings
  postgres/init/                 creates sare_bench + sare_test (first start only)
  cassandra/init/                keyspaces, applied by cassandra-init / scylla-init
  elasticsearch/elasticsearch.yml
  opensearch/opensearch.yml
  clickhouse/config.d/sare.xml   server overrides
  clickhouse/init/               creates sare_bench + sare_test (first start only)
```

## Usage

```sh
cp .env.example .env                       # optional
docker compose --profile postgres up -d    # start one database
docker compose ps                          # wait for "healthy"
docker compose --profile postgres down     # stop, keep data
docker compose --profile postgres down -v  # stop and delete data volumes
```

| Profile | Service | Host port | Connection (from the host) |
| --- | --- | --- | --- |
| `postgres` | PostgreSQL 17.5 | 5432 | `PG_URL=postgres://sare:sare@localhost:5432/sare_test` |
| `cassandra` | Cassandra 5.0.4 | 9042 | `CASSANDRA_CONTACT_POINTS=localhost CASSANDRA_DATACENTER=dc1 CASSANDRA_KEYSPACE=sare_test` |
| `scylla` | ScyllaDB 6.2.3 | 9042 | same as Cassandra (datacenter is `datacenter1` by default) |
| `elasticsearch` | Elasticsearch 8.17.4 | 9200 | `ES_URL=http://localhost:9200 ES_INDEX=sare_test` |
| `opensearch` | OpenSearch 2.19.1 | 9200 | same as Elasticsearch |
| `clickhouse` | ClickHouse 25.3 | 8123, 9000 | `CLICKHOUSE_URL=http://sare:sare@localhost:8123/sare_test` |
| `api` | REST API | 3000 | `curl localhost:3000/health` |

Cassandra/Scylla and Elasticsearch/OpenSearch share a port, so run only one
of each pair. Each database holds two namespaces: **`sare_test`** for
`npm test` (it rewrites data) and **`sare_bench`** for imported benchmark
datasets. Never run the contract tests against `sare_bench`.

Running the API on the host is the usual development loop:

```sh
docker compose --profile postgres up -d
cd api
ADAPTER=postgres PG_URL=postgres://sare:sare@localhost:5432/sare_test npm test
```

PowerShell: `$env:ADAPTER='postgres'; $env:PG_URL='postgres://sare:sare@localhost:5432/sare_test'; npm test`.

The containerised API (`--profile api`) mounts `./data` read-only at `/data`
and reaches databases by service name; set `ADAPTER`, `DB_NAME` and, for the
alternatives, `CASSANDRA_HOST=scylla` / `ES_HOST=opensearch` in `.env`.
Import inside it with
`docker compose run --rm api node src/import.mjs /data/benchmark-1m`.

## Rules for benchmarks

- **Limits:** `DB_CPUS` / `DB_MEMORY` (default 4 CPUs, 8 GB) apply to every
  database. JVM heaps (`CASSANDRA_HEAP`, `ES_HEAP`) and `SCYLLA_MEMORY` must
  fit inside `DB_MEMORY`. Record the values and the hardware with the results.
- **Versions:** images are pinned. Bump them only in a pull request and before
  benchmark runs start, never in the middle of a comparison.
- **Cold cache:** `docker compose restart <service>` restarts the database
  process; for a fully cold OS page cache, restart Docker Desktop (or the VM /
  machine) as well. Warm cache: repeat the run without restarting.
- **Storage size:** `docker system df -v` shows volume sizes; also record the
  database's own figure (e.g. `pg_total_relation_size`, `nodetool tablestats`,
  `_cat/indices`, `system.parts`).
- **Windows:** keep `data/` and the Docker volumes on an SSD; WSL 2 backend
  needs enough memory in `.wslconfig` for `DB_MEMORY` + API + OS.

## Owner TODOs (stubs)

Each database owner fills in their part when implementing the adapter:

- **PostgreSQL:** done, see [`postgres/README.md`](postgres/README.md)
  (`npm run test:postgres` resets `sare_test` itself). If the
  `pg_roaringbitmap` variant is measured, add `docker/postgres/Dockerfile`
  that installs the extension and switch the service from `image:` to `build:`.
- **Cassandra / Scylla:** decide whether `cassandra.yaml` needs overrides
  (e.g. `batch_size_fail_threshold`, compaction); if so, mount a full file
  into `/etc/cassandra/`. Note Scylla's default datacenter name.
- **Elasticsearch / OpenSearch:** node settings in the `.yml` files; index
  mappings, shard count and `refresh_interval` belong in the adapter.
- **ClickHouse:** server overrides in `config.d/`; per-user settings can go
  into a new `users.d/` mounted at `/etc/clickhouse-server/users.d/`.

Tables, indexes and mappings are created by each adapter's `init()`, not by
these init scripts, so the contract tests can start from an empty namespace.
