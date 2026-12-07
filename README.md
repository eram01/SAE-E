# SAE-E: Efficient Access Solutions for Big Data

Evaluation of databases for storing over a billion document metadata records
with ACLs, optimised for "find the documents a specific person can access".

| Path | Content |
| --- | --- |
| [`docs/analysis.md`](docs/analysis.md), [`docs/analysis.cs.md`](docs/analysis.cs.md) | **Results**: comparison of the databases, findings, recommendation (English, Czech) |
| [`docs/schema.md`](docs/schema.md), [`docs/schema.cs.md`](docs/schema.cs.md) | **Schemas**: statements that create every database object, and the main query of each database (English, Czech) |
| [`docs/architecture.md`](docs/architecture.md) | Architecture: views, quality requirements, decisions (ADRs) |
| [`docs/PLAN.md`](docs/PLAN.md) | Original work plan, roles, benchmark methodology |
| [`results/`](results/README.md) | Benchmark results; which runs are final |
| [`script/`](script/README.md) | Synthetic dataset generator (shared input for all databases) |
| [`api/`](api/README.md) | Node.js REST API with one adapter per database, contract tests |
| [`compose.yaml`](compose.yaml), [`docker/`](docker/README.md) | Docker setup: one Compose profile per database, shared limits and config; per-database notes in `docker/<db>/README.md` |
| [`docs/CASSANDRA_ANALYSIS.md`](docs/CASSANDRA_ANALYSIS.md) | Cassandra notes |
| [`docs/archive/`](docs/archive/) | Superseded documents (initial analysis, early notes) |
| `data/` | Generated datasets (not committed) |

## Quick start

Requires Node.js 20 or newer.

```sh
node script/generator.mjs --documents 1000000 --users 10000 --groups 1000 --seed 42 --out data/benchmark-1m
cd api
npm test
DATASET=../data/benchmark-1m npm start
curl "localhost:3000/users/u00000001/documents?limit=10"
```

To benchmark every database on one machine (Docker required), see
[`api/bench/README.md`](api/bench/README.md):

```sh
cd api
npm install
npm run bench:all -- --reset
```

Generated JSONL is an interchange format: each adapter imports the same base
facts (documents, users, groups, memberships, ACL grants) and transforms them
into its own representation. See [`script/README.md`](script/README.md) for the
shared dataset commands and the access-skew model.
