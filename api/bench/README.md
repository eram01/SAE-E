# Shared benchmark

One runner for every database. It uses the same scenarios, the same
measurements and the same result format, so results can be compared and
merged into the report. Everything is measured through the REST API, the same
way for every adapter. Database specifics are limited to one small hooks file
per database.

```text
bench/run.mjs                 runner (scenarios S1-S11, cold/warm, results)
bench/scenarios.mjs           the scenarios, using only the REST API and the manifest
bench/http.mjs                API process, request timing, summaries
bench/load-worker.mjs         worker thread generating S10 search load
bench/metrics.mjs             percentiles
bench/compare.mjs             Markdown comparison of results
bench/all.mjs                 full benchmark: every database in turn, then the comparison
bench/databases/<db>.mjs      hooks: namespace, import env, storage, version
```

## Run

From `api/`, with the database running (`docker compose --profile <db> up -d`)
and the shared dataset generated (see [`script/README.md`](../../script/README.md)):

```sh
npm run bench -- --adapter postgres,postgres-fanout-write
npm run bench -- --adapter memory --dataset ../data/benchmark-1m
npm run bench:compare                      # newest run of every database
npm run bench:compare -- ../results/postgres ../results/cassandra
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--adapter` | required | One or more adapters of **one** database, comma-separated |
| `--dataset` | `../data/benchmark-1m` | Generator output |
| `--out` | `../results` | Results root |
| `--reset` | off | Let the import replace data already in the benchmark namespace |
| `--skip-import` | off | Reuse data from an earlier run; import time is then not measured |
| `--runs`, `--samples`, `--warmup` | 3, 30, 5 | Warm search scenarios S1–S6: runs × measured requests, plus unmeasured warmup per run |
| `--write-samples` | 20 | Samples per operation in S7, S8, S11 |
| `--cold-runs` | 1 | Database container restarts for cold searches; 0 turns them off |
| `--concurrency`, `--duration` | `10,50,100`, 10 | S10 client counts and seconds per level |
| `--ingest-seconds` | 10 | S9 duration |
| `--api-workers` | 4 | API processes (`API_WORKERS`); the memory adapter always uses 1 |
| `--client-threads` | 4 | Threads generating the S10 search load |

The root `.env` is loaded, so `PG_PORT` and similar settings apply. A full
run of one adapter takes roughly 2–3 minutes plus the import.

## Full benchmark

For the final comparison, all databases must be measured on one machine with
the same options:

```sh
cd api
npm run bench:all                              # every database with a hooks file
npm run bench:all -- --databases postgres,clickhouse
npm run bench:all -- --dataset ../data/benchmark-10m --reset
```

It works through the databases one after another:

1. Stops every database container, so only one database uses the machine.
2. Starts the profile and waits until it is healthy and init containers
   (keyspaces) have finished.
3. Runs `bench/run.mjs` for all adapters in the hooks file.
4. Stops the profile again.

At the end it writes the comparison of exactly these runs to
`results/comparison/<dataset>-<time>.md`. A failing database is reported and
the next one still runs. It refuses to start from a working tree with
uncommitted changes unless `--allow-dirty` is given. Other options
(`--reset`, `--skip-import`, `--dataset`, ...) are passed to every run, and
`--dry-run` lists what would run. Elasticsearch and OpenSearch, and Cassandra
and Scylla, share ports, which is fine because only one profile runs at a time.

## Scenarios

| ID | What is measured |
| --- | --- |
| S1–S6 | First page of 100 for: typical user, heavy user, user with only the org-wide group (S3), empty user, heavy user deep page (`after` = 90 % of DIDs), org-wide group, largest regular group |
| cold | One request per S1–S6 scenario right after `docker compose restart <service>` and a new API process |
| S7 | Add and remove a small-group grant; operation time and time until search shows the change |
| S8 | Add and remove three small-group memberships of the empty user; same measurements |
| S9 | Sustained ingest: one writer creating documents with an ACL for the given time |
| S10 | 1, …, N clients searching S1/S2/S4–S6 in a loop, without and with S9 running |
| S11 | Read a document and update one metadata field by DID |

One Node.js process handles at most one CPU core. In a first PostgreSQL run
with a single process, S10 reached about 430 searches/s at any client count.
The API process was at 99 % of a core and PostgreSQL at about 50 % of one of
its 4, so that run measured Node.js, not the database. The runner therefore
starts the API with `--api-workers` processes (default 4). It also generates
the S10 load from `--client-threads` threads (default 4), because a single
runner process saturated next. Use the same numbers for every database, and
check whether the API, the runner or the database is the bottleneck before
drawing conclusions from S10.

The **visible after** times poll search until it reflects the change, so a
search index with a refresh interval shows its real delay, not an error.

Writes clean up after themselves: grants and memberships are removed again,
and S11 writes back the value it read. Documents created by S9/S10 get a DID
above the dataset and a grant only for `bench-ingest`, a user that does not
exist in the data, so later searches return the same results.
Failed requests in S9/S10 are counted in `errors` and are never hidden.

## Results

Each run writes `results/<database>/<dataset>/run-<timestamp>/`:

- `results.json`: everything, schema version 2.
  - **Inputs:** the git commit and whether the working tree had changes, hashes
    of the runner, the hooks and the generator, and the dataset configuration.
  - **Environment:** the machine, and the container image and limits read
    from Docker.
  - **Measurements:** all of them, in milliseconds.
  - The file is saved after each adapter, so `complete: false` marks an
    interrupted run.
- `summary.csv`: one row per scenario and operation, for spreadsheets.
- `manifest.json`: copy of the dataset manifest.

Two time measures are recorded:
- `server_timing_ms`: inside the API, adapter plus database. This is the main
  number for comparing databases.
- `client_wall_ms`: the full round trip, which includes HTTP.

`bench:compare` warns when runs differ in dataset, runner version, machine,
container limits or options. The hashes ignore line endings, so Windows and
Linux checkouts of the same commit match. Runs made before 2026-11-11 hashed
the raw files, so a Windows checkout with CRLF line endings shows up as a
different dataset and runner. Commit the results: `results/` is versioned.

### Rules for comparable results

- Same machine, same `DB_CPUS` / `DB_MEMORY`, same dataset, same runner
  commit, default options.
- Commit your changes before the run; `working_tree_dirty` is recorded.
- Close heavy programs and keep the laptop plugged in.

## Adding a database

Copy [`databases/memory.mjs`](databases/memory.mjs) to
`databases/<database>.mjs` and fill in:

| Export | Purpose |
| --- | --- |
| `adapters` | `ADAPTER` names this file covers, e.g. `['cassandra']` |
| `service` | Docker Compose service restarted for cold runs (`null` disables them) |
| `profile` | Optional: Compose profile started by `bench:all`, if it differs from `service` |
| `importInApi` | `false` for databases: data is loaded with `npm run import` |
| `namespace(adapter)` | Where benchmark data goes (schema, keyspace, index prefix), separate from tests |
| `env(adapter, { namespace, reset, dataset })` | Environment variables for the import and the API |
| `storage(adapter, namespace)` | `{ method, total_bytes, tables: [{ table, bytes }] }` from the database's own statistics |
| `info()` | Version and important settings |

The runner finds the file automatically, so nothing else needs to change.
[`databases/postgres.mjs`](databases/postgres.mjs) (branch `adapter/postgres`)
is a complete example with a real database. Report what `storage` measures in
`method`, because estimates and exact sizes cannot be compared directly.
