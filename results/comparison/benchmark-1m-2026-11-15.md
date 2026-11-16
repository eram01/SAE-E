# Benchmark comparison

Datasets: benchmark-1m. Times in ms as p50 / p95 of the API's Server-Timing unless noted.

**Not directly comparable:**

- postgres: run from a working tree with uncommitted changes
- clickhouse: run from a working tree with uncommitted changes
- elasticsearch: run from a working tree with uncommitted changes
- cassandra: run from a working tree with uncommitted changes

## Import and storage

|  | `postgres` | `clickhouse` | `elasticsearch` | `cassandra` |
| --- | ---: | ---: | ---: | ---: |
| Import | 11.4 s | 10.7 s | 16.8 s | 141.8 s |
| Storage | 1.24 GB | 0.23 GB | 0.63 GB | 0.40 GB |
| Storage method | pg_total_relation_size (exact, tables + indexes + TOAST) | system.parts bytes_on_disk (exact, compressed active parts incl. primary index and marks) | _stats store.size_in_bytes of primaries (exact, Lucene segments incl. doc values and inverted index) | nodetool tablestats sare_bench |

## Searches, warm cache (p50 / p95)

|  | `postgres` | `clickhouse` | `elasticsearch` | `cassandra` |
| --- | ---: | ---: | ---: | ---: |
| S1 typical user, first page | 1.11 / 1.80 | 7.48 / 9.39 | 6.98 / 8.25 | 75.2 / 129 |
| S2 heavy user, first page | 2.32 / 3.03 | 26.8 / 31.6 | 4.89 / 6.92 | 137 / 157 |
| S3 user whose access is the org-wide group | 1.10 / 2.01 | 6.27 / 8.35 | 5.36 / 8.37 | 61.4 / 116 |
| S4 empty user, no access | 0.45 / 0.78 | 4.26 / 5.64 | 2.74 / 4.03 | 49.4 / 112 |
| S5 heavy user, deep page (after=90 % of DIDs) | 2.40 / 3.19 | 26.3 / 29.1 | 9.53 / 11.2 | 132 / 145 |
| S6a org-wide group | 0.93 / 1.48 | 4.09 / 4.79 | 3.28 / 4.28 | 60.7 / 107 |
| S6b largest regular group | 0.84 / 1.57 | 3.36 / 4.51 | 2.83 / 6.31 | 60.0 / 116 |

## Searches after a database restart (first request, Server-Timing)

|  | `postgres` | `clickhouse` | `elasticsearch` | `cassandra` |
| --- | ---: | ---: | ---: | ---: |
| S1 | 7.03 | 23.5 | 86.6 | 233 |
| S2 | 3.86 | 33.2 | 23.9 | 972 |
| S3 | 3.35 | 9.17 | 13.6 | 107 |
| S4 | 0.97 | 4.18 | 5.38 | 83.2 |
| S5 | 3.06 | 28.6 | 62.0 | 320 |
| S6a | 1.54 | 5.05 | 9.05 | 90.8 |
| S6b | 2.11 | 3.91 | 8.79 | 97.6 |

## Changes (p50 / p95)

|  | `postgres` | `clickhouse` | `elasticsearch` | `cassandra` |
| --- | ---: | ---: | ---: | ---: |
| S7 add grant | 2.53 / 3.03 | 6.12 / 6.95 | 939 / 1009 | 2.55 / 4.19 |
| S7 remove grant | 2.62 / 3.03 | 6.46 / 7.03 | 956 / 1008 | 2.81 / 6.05 |
| S7 visible in search after (add / remove, p50) | 3.39 / 3.45 | 9.80 / 10.0 | 942 / 961 | 54.6 / 53.4 |
| S8 add 3 memberships | 3.70 / 4.33 | 7.69 / 9.21 | 9.95 / 11.9 | 3.13 / 5.48 |
| S8 remove 3 memberships | 3.67 / 4.12 | 6.92 / 10.1 | 9.90 / 11.5 | 3.38 / 4.06 |
| S8 visible in search after (add / remove, p50) | 6.48 / 4.56 | 20.2 / 11.9 | 15.4 / 13.4 | 59.8 / 55.4 |
| S11 read metadata | 0.43 / 0.95 | 8.50 / 9.82 | 1.08 / 2.07 | 0.62 / 0.83 |
| S11 update metadata | 2.43 / 3.39 | 14.6 / 16.7 | 1.35 / 2.24 | 4.36 / 6.29 |

## Load (throughput; p95 client wall time; errors)

|  | `postgres` | `clickhouse` | `elasticsearch` | `cassandra` |
| --- | ---: | ---: | ---: | ---: |
| S9 ingest, 1 writer | 239.9/s; 6.40 ms; 0 | 118/s; 11.1 ms; 0 | 1.1/s; 1015 ms; 0 | 304.2/s; 5.58 ms; 0 |
| S10 10 clients | 3964.4/s; 4.18 ms; 0 | 203.8/s; 148 ms; 0 | 838.3/s; 54.6 ms; 0 | 40.5/s; 458 ms; 0 |
| S10 50 clients | 3344.8/s; 41.6 ms; 0 | 92.6/s; 1293 ms; 0 | 1236.2/s; 85.7 ms; 0 | 39.7/s; 1898 ms; 0 |
| S10 100 clients | 2512.4/s; 95.9 ms; 0 | 102.9/s; 2306 ms; 0 | 1552.2/s; 99.4 ms; 0 | 41.7/s; 4130 ms; 0 |
| S10 10 clients + ingest | 3958.5/s; 4.26 ms; 0 | 146/s; 185 ms; 0 | 1847.9/s; 14.6 ms; 0 | 41.6/s; 430 ms; 0 |
| S10 50 clients + ingest | 3468.8/s; 40.0 ms; 0 | 89.7/s; 1297 ms; 0 | 1454.7/s; 75.2 ms; 0 | 42.5/s; 1732 ms; 0 |
| S10 100 clients + ingest | 2387.7/s; 97.2 ms; 0 | 92.8/s; 2489 ms; 0 | 1589.6/s; 93.8 ms; 0 | 41.8/s; 4274 ms; 0 |

## Runs

- `postgres` 2026-11-15T21:30:32.299Z at 3a83e03: 13th Gen Intel(R) Core(TM) i9-13900KF, 32 threads, container postgres:17.5, 4 CPU, 8.59 GB RAM
- `clickhouse` 2026-11-15T21:27:02.444Z at 3a83e03: 13th Gen Intel(R) Core(TM) i9-13900KF, 32 threads, container clickhouse/clickhouse-server:25.3, 4 CPU, 8.59 GB RAM
- `elasticsearch` 2026-11-15T21:46:40.282Z at 3a83e03: 13th Gen Intel(R) Core(TM) i9-13900KF, 32 threads, container docker.elastic.co/elasticsearch/elasticsearch:8.17.4, 4 CPU, 8.59 GB RAM
- `cassandra` 2026-11-15T22:01:24.055Z at 3a83e03: 13th Gen Intel(R) Core(TM) i9-13900KF, 32 threads, container cassandra:5.0.4, 4 CPU, 8.59 GB RAM
