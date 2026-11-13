# SAE-E: Efficient Access Solutions for Big Data

Evaluation of databases for storing over a billion document metadata records
with ACLs, optimised for "find the documents a specific person can access".

| Path | Content |
| --- | --- |
| [`analyzation.md`](analyzation.md) | Problem analysis, data model options, open questions |
| [`docs/PLAN.md`](docs/PLAN.md) | Work plan, roles, milestones, benchmark methodology |
| [`docs/architecture.md`](docs/architecture.md) | Architecture proposal (draft for team discussion) |
| [`script/`](script/README.md) | Synthetic dataset generator (shared input for all databases) |
| [`api/`](api/README.md) | Node.js REST API with one adapter per database, contract tests |
| `data/` | Generated datasets (not committed) |
| [`compose.yaml`](compose.yaml), [`docker/`](docker/README.md) | Docker setup: one Compose profile per database, shared limits and config |

## Quick start

Requires Node.js 20 or newer.

```sh
node script/generator.mjs --documents 1000000 --users 10000 --groups 1000 --seed 42 --out data/benchmark-1m
cd api
npm test
DATASET=../data/benchmark-1m npm start
curl "localhost:3000/users/u00000001/documents?limit=10"
```

Generated JSONL is an interchange format: each adapter imports the same base
facts (documents, users, groups, memberships, ACL grants) and transforms them
into its own representation. See [`script/README.md`](script/README.md) for the
shared dataset commands and the access-skew model.
