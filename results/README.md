# Benchmark results

Results of the shared benchmark ([`api/bench/`](../api/bench/README.md)), one
directory per run: `results/<database>/<dataset>/run-<time>/` with
`results.json`, `summary.csv` and the dataset `manifest.json`. The analysis is
in [`docs/analysis.md`](../docs/analysis.md).

## Final run

All four databases on one machine (i9-13900KF, Windows 11, Docker Desktop,
4 CPU / 8 GB per database), `benchmark-1m`, default options, 2026-11-15.
These are the only results that should be compared with each other:

| Database | Run |
| --- | --- |
| PostgreSQL (`postgres` only) | [`postgres/benchmark-1m/run-2026-11-15T21-30-32-256Z`](postgres/benchmark-1m/run-2026-11-15T21-30-32-256Z/results.json) |
| ClickHouse | [`clickhouse/benchmark-1m/run-2026-11-15T21-27-02-395Z`](clickhouse/benchmark-1m/run-2026-11-15T21-27-02-395Z/results.json) |
| Elasticsearch | [`elasticsearch/benchmark-1m/run-2026-11-15T21-46-40-236Z`](elasticsearch/benchmark-1m/run-2026-11-15T21-46-40-236Z/results.json) |
| Cassandra | [`cassandra/benchmark-1m/run-2026-11-15T22-01-24-009Z`](cassandra/benchmark-1m/run-2026-11-15T22-01-24-009Z/results.json) |

The comparison tables are in
[`comparison/benchmark-1m-2026-11-15.md`](comparison/benchmark-1m-2026-11-15.md).
To regenerate them from `api/`:

```sh
npm run bench:compare -- ../results/postgres/benchmark-1m/run-2026-11-15T21-30-32-256Z ../results/clickhouse/benchmark-1m/run-2026-11-15T21-27-02-395Z ../results/elasticsearch/benchmark-1m/run-2026-11-15T21-46-40-236Z ../results/cassandra/benchmark-1m/run-2026-11-15T22-01-24-009Z
```

Without arguments, `bench:compare` takes the newest run of every database
and dataset. That also includes the Cassandra 10 M run from another machine,
and the tool then warns that the runs are not comparable.

## Other runs

These were kept for traceability; they come from other machines, other
runner versions or earlier adapter versions.

| Run | Machine | Note |
| --- | --- | --- |
| `postgres/benchmark-1m/run-2026-11-02T10-44-49-552Z` | Ryzen 7 5800HS | Earlier PostgreSQL-only runner (schema 1), both variants |
| `postgres/benchmark-1m/run-2026-11-09T22-06-26-988Z` | i5-12450H | Both PostgreSQL variants; the source of the variant comparison in [`docker/postgres/README.md`](../docker/postgres/README.md) |
| `cassandra/benchmark-1m/run-2026-11-08T13-15-05-989Z` | not recorded | Earlier Cassandra-only runner (no schema version) |
| `cassandra/benchmark-1m/run-2026-11-10…`, `…-11-12…`, `…-11-14…` | Ryzen 7 5825U | Development runs of the Cassandra adapter |
| `cassandra/benchmark-10m/run-2026-11-10…`, `…-11-15T12…` | Ryzen 7 5825U | The only 10 M runs (import 66–84 min); not comparable with the final run |
| `clickhouse/benchmark-1m/run-2026-11-11T21-55-02-175Z` | i9-13900KF | Same adapter as the final run, from an earlier session; replaced so that all four final runs come from one session |
| `clickhouse/benchmark-1m/run-2026-11-15T20-36-56-737Z` | i9-13900KF | Earlier run on the final day, replaced by the 21-27 run |

All runs from 2026-11-10 on are marked `working_tree_dirty`, except the
ClickHouse run of 11-11. For the final runs, the hooks files and results were
committed afterwards (`c217de3`).
