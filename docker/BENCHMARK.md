# Larger dataset benchmark handoff

Use the integrated development code plus this setup change. Requirements:
Node.js 22 or newer, Docker with Compose v2+, SSD storage, and a machine with
at least 32 GiB RAM. The preset gives one database 8 logical CPUs and 16 GiB
RAM; leave capacity for the host, API workers and load generator. Configure
Docker Desktop/WSL to make that capacity available before starting. Run on
power with other workloads closed. This is a single-node benchmark.

## Prepare once

From the repository root, copy `.env.benchmark.example` to `.env` (PowerShell:
`Copy-Item .env.benchmark.example .env`). Preserve any existing credentials or
port overrides before replacing an existing `.env`. The root `.env` is read
by Compose and the shared benchmark runner.

The preset applies 8 CPUs / 16 GiB equally to all databases. Cassandra and
Elasticsearch/OpenSearch get 8 GiB heaps, Scylla gets 14 GiB, and PostgreSQL
gets 4 GiB shared buffers, a 12 GiB planner cache estimate and 8 worker slots.
The cache estimate is not an allocation. PostgreSQL maintenance memory stays
at 1 GiB per operation because the importer builds indexes concurrently.
ClickHouse retains its existing memory-ratio setting. Actual CPU use depends
on each engine and workload; these settings are ceilings, not reservations.

```sh
docker compose --profile postgres --profile cassandra --profile clickhouse --profile elasticsearch config --quiet
node script/generator.mjs --documents 10000000 --users 50000 --groups 5000 --seed 42 --out data/benchmark-10m
cd api
npm ci
npm test
npm run bench:all -- --databases postgres,clickhouse,elasticsearch,cassandra --dataset ../data/benchmark-10m --dry-run
```

On PowerShell, use `npm.cmd` if execution policy blocks `npm.ps1`.
The generator writes to disk; generated JSONL is ignored by Git. Allow roughly
11 GB for the 10M source dataset based on the earlier 1M sample, plus database
volumes, indexes, WAL and import/compaction temporary space. This is a planning
estimate, not an upper bound. Both PostgreSQL variants are loaded separately
and retained. Check available SSD space before generating and before imports.

## Run 10M

From `api/`, on a clean committed checkout:

```sh
npm run bench:all -- --databases postgres,clickhouse,elasticsearch,cassandra --dataset ../data/benchmark-10m --reset
```

The runner stops other database containers and starts each selected database
in turn, applying the Compose configuration. It measures import, reads,
writes, ingestion and concurrent searches, then writes a comparison. The
PostgreSQL hooks include both variants. `--reset` replaces existing benchmark
data in the selected adapters' benchmark namespaces. Use a dedicated benchmark
installation; inspect `--dry-run` first. Do not delete volumes to apply limits.

Keep the same dataset, resource limits and runner options for every database.
Results include container limits, versions and host information. Record SSD
model, host RAM, Docker/WSL allocation and power mode alongside the report.
Results and comparisons are saved under `results/`; retain the JSON, CSV and
manifest. Record failures as well as successful runs. Imports can take hours:
earlier Cassandra 10M imports took 66–84 minutes on another machine.

## Increase beyond 10M

If disk capacity and run time permit, generate 100M from the repository root:

```sh
node script/generator.mjs --documents 100000000 --users 200000 --groups 20000 --seed 42 --out data/benchmark-100m
cd api
npm run bench:all -- --databases postgres,clickhouse,elasticsearch,cassandra --dataset ../data/benchmark-100m --reset
```

Plan about ten times the source space of 10M and substantial additional space
for each retained database volume. User/group counts also change in these
profiles; describe the comparison as workload growth rather than document
count alone. Do not regenerate different data for different databases.

## Check whether storage is exercised

10M documents may still fit in memory, especially with compression. Compare
each database's measured storage size with its memory budget. A small page
query can stay cached even when the entire database exceeds RAM.

The runner's `cold` measurements restart the database process; the OS page
cache can remain warm. Label them as reads after a database restart. They do
not prove physical SSD reads. During an additional diagnostic run, observe
container block I/O (`docker stats`) and engine I/O counters before and after
queries; PostgreSQL exposes read counters and timing in `pg_stat_database`
and `pg_stat_io`. Record the deltas and cache conditions. Use a broader query
working set or a larger dataset if the measured access stays cached. Report
warm-cache and storage-sensitive observations separately.
