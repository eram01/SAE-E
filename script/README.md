# Test data generator usage

Run these commands from the repository root. Node.js 20 or newer is required;
there are no packages to install.

## Quick start

```sh
node script/generator.mjs --help
node script/generator.mjs
```

The second command creates 10,000 documents in `data/`, plus users, groups,
memberships, and ACL grants. It succeeds only if `data/` is empty or contains
only `.gitkeep`. If it already contains a dataset, choose another `--out` path.

## Shared datasets

Everyone should use these exact commands with the same revision of the
generator, so all databases are measured on identical data:

```sh
node script/generator.mjs --documents 1000000   --users 10000  --groups 1000  --seed 42 --out data/benchmark-1m
node script/generator.mjs --documents 10000000  --users 50000  --groups 5000  --seed 42 --out data/benchmark-10m
node script/generator.mjs --documents 100000000 --users 200000 --groups 20000 --seed 42 --out data/benchmark-100m
```

All other options use their defaults. The one-million-document dataset contains:

| Dataset | Records | Part files |
| --- | ---: | ---: |
| Documents | 1,000,000 | 10 |
| Users | 10,000 | 1 |
| Groups | 1,000 | 1 |
| Memberships | ~30,000 | 1 |
| ACL grants | 3,000,000 | 30 |

A 100,000-document run produced about 105 MB of JSONL, so plan roughly 1.1 GB
for 1M, 11 GB for 10M and 110 GB for 100M documents, plus database storage,
indexes, and temporary import files. Generation takes about 5 s per 100,000
documents on a laptop. Build the 100M dataset only on a machine that will run
the large benchmark.

The script streams records to disk, so it does not hold the documents in memory.
It writes synthetic metadata and permissions; it does not create PDF files or
import records into a database (see [`api/`](../api/README.md) for importers).

## Access model and skew

An ACL grants read access to either a user or a group. A user can read a document
if they have a direct grant or belong to a group with a grant. Memberships are
flat; deny rules and group nesting are not modelled. A document's associated
user in its metadata does not automatically receive access.

Uniform data would make every database look fast, so the generator models the
cases that matter for ACL search:

- **Org-wide groups** (`--org-wide-groups`, default 1): `g00000001` contains every
  non-empty user, and each document grants it with probability
  `--org-wide-grant-rate` (default 2 %). At 1.4 billion documents that is
  ~28 million documents behind one group.
- **Popular groups and users**: regular groups and directly granted users are
  chosen with a Zipf distribution (`--zipf-exponent`, default 1). Low IDs are
  popular, so `g00000002` is the largest regular group and `u00000001` has the
  most direct grants. `--zipf-exponent 0` gives the old uniform behaviour.
- **Heavy users** (`--heavy-users`, default 10): the first users belong to
  `--heavy-groups-per-user` regular groups (default 30) instead of
  `--groups-per-user` (default 2).
- **Empty users** (`--empty-users`, default 1): the last users have no memberships
  and no direct grants.
- Each document has `--acl-per-document` distinct grants (default 3); about
  `--group-grant-rate` (default 80 %) of the non-org-wide grants go to groups.

`users` records carry `profile` (`heavy`, `regular`, `empty`) and `groups`
records carry `scope` (`org-wide`, `regular`). `manifest.json` lists
`benchmark_principals` (heavy, typical and empty user, org-wide, largest and
smallest group) plus the sizes of the largest and smallest groups, so benchmark
scripts can pick the same principals for every database.

## Output layout and formats

```text
data/benchmark-1m/
  documents/part-000001.jsonl
  ...
  users/part-000001.jsonl
  groups/part-000001.jsonl
  memberships/part-000001.jsonl
  acl/part-000001.jsonl
  ...
  manifest.json
```

Each JSONL file uses UTF-8 and contains one JSON object per line. Read each
dataset's parts in filename order when importing. Each part contains at most
`--chunk-size` records, with numbering starting separately for each dataset.

Document records use the original Oracle `DOCMETA` column names. `DID` and
identity fields are strings; timestamps use UTC ISO 8601 strings. Columns
without a value are omitted to keep files small; `--nulls keep` writes all
63 columns with `null` instead. Some long text columns (`XPREDMETRIZENI`,
`XANNOTATION`, `XCOMMENTS`) are filled for part of the documents to approximate
real row widths. Format examples are included at the top of
[`generator.mjs`](generator.mjs).

Each database importer can transform these base records into its chosen
representation. For example, an importer can preserve group grants or expand
them into user-to-document access.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--documents` | `10000` | Document count |
| `--users` | `1000` | User count |
| `--groups` | `100` | Group count, including org-wide groups |
| `--acl-per-document` | `3` | Distinct ACL grants per document |
| `--groups-per-user` | `2` | Regular group memberships per user |
| `--heavy-users` | `10` | Users with many memberships (`u00000001`...) |
| `--heavy-groups-per-user` | `30` | Regular group memberships per heavy user |
| `--empty-users` | `1` | Users without any access (highest IDs) |
| `--org-wide-groups` | `1` | Groups containing every non-empty user |
| `--org-wide-grant-rate` | `0.02` | Share of documents granted to an org-wide group |
| `--group-grant-rate` | `0.8` | Share of other grants that go to groups |
| `--zipf-exponent` | `1` | Popularity skew of groups and users; `0` is uniform |
| `--nulls` | `omit` | `omit` or `keep` unused metadata columns |
| `--chunk-size` | `100000` | Maximum records per output part |
| `--seed` | `42` | Integer seed between 0 and 4294967295 |
| `--out` | Repository's `data/` | Output directory |

Relative `--out` paths are resolved from the current working directory. The
generator rejects impossible combinations, for example more memberships per
user than there are regular groups.

## Reproducing the same data

The generator uses a seeded pseudorandom sequence. The same generator source,
seed, and generation options produce the same record contents, order, and part
files. The output directory can differ. Changing only `--chunk-size` changes
file boundaries while preserving the records.

The seed alone is not enough: changing user counts, group counts, or other
generation options can change relationships. Code changes can also change the
dataset, so record the Git commit used for a benchmark:

```sh
git rev-parse HEAD
```

Run this after the generator and its configuration have been committed; a Git
commit ID does not capture uncommitted edits. `manifest.json` records the
configuration, generator/schema versions (currently 2), and record/part counts.
It is written only after every dataset has been generated successfully.

## What to commit

Commit the generator, this README, and the `.gitignore` rules. Generated
contents of `data/` are excluded from Git, except `.gitkeep`. If a fixed
dataset must be distributed, keep an archive in shared storage and record its
checksum and generator configuration alongside the benchmark results.

## Interrupted runs and existing output

The generator refuses to overwrite an existing dataset; use a fresh output
directory for another run. An interrupted or failed run can leave partial
files. Check for a successful exit and `manifest.json` before importing. There
is no resume mode; rerun into a new directory.

## Benchmark scope

The skew parameters are assumptions, not measured client data. Replace them
with the client's real figures (average ACL size, groups per user, size of the
largest groups) as soon as the mentor provides them. Results at 1M-100M
documents must still be extrapolated to 1.4 billion, so measure how latency
changes between the three dataset sizes.
