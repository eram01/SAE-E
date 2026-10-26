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

## Shared dataset: one million documents

Everyone should run this exact command with the same revision of the generator:

```sh
node script/generator.mjs --documents 1000000 --users 10000 --groups 1000 --acl-per-document 3 --groups-per-user 2 --chunk-size 100000 --seed 42 --out data/benchmark-1m
```

This creates:

| Dataset | Records | Part files |
| --- | ---: | ---: |
| Documents | 1,000,000 | 10 |
| Users | 10,000 | 1 |
| Groups | 1,000 | 1 |
| Memberships | 20,000 | 1 |
| ACL grants | 3,000,000 | 30 |

Allow roughly 2 GB of free disk space for the generated JSONL files. This is an
estimate extrapolated from the existing 10,000-document sample (about 18.8 MB),
not a measured one-million-document run. Database storage, indexes, and temporary
import files require additional space.

The script streams records to disk, so it does not hold the million documents
in memory. This command writes synthetic metadata and permissions; it does not
create PDF files or import records into a database.

## Output layout and formats

```text
data/benchmark-1m/
  documents/part-000001.jsonl
  documents/part-000002.jsonl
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

Document records retain the original Oracle `DOCMETA` column names. `DID` and
identity fields are strings; timestamps use UTC ISO 8601 strings. Many metadata
fields are null. Format examples are included at the top of
[`generator.mjs`](generator.mjs).

An ACL grants read access to either a user or a group. A user can read a document
if they have a direct grant or belong to a group with a grant. Memberships are
flat; deny rules and group nesting are not modelled. A document's associated
user in its metadata does not automatically receive access.

Each database importer can transform these base records into its chosen
representation. For example, an importer can preserve group grants or expand
them into user-to-document access. These JSONL files need conversion to the
specific database's import format or API.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--documents` | `10000` | Document count |
| `--users` | `1000` | User count |
| `--groups` | `100` | Group count |
| `--acl-per-document` | `3` | Distinct ACL grants per document |
| `--groups-per-user` | `2` | Distinct group memberships per user |
| `--chunk-size` | `100000` | Maximum records per output part |
| `--seed` | `42` | Integer seed between 0 and 4294967295 |
| `--out` | Repository's `data/` | Output directory |

Relative `--out` paths are resolved from the current working directory. Counts
must be positive integers. `--groups-per-user` cannot exceed `--groups`, and
`--acl-per-document` cannot exceed the combined user and group count.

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
configuration, generator/schema versions, and record/part counts. It is written
only after every dataset has been generated successfully.

For the team benchmark, use the exact one-million-document command above,
record the same generator commit, and keep the generated manifest with results.

## What to commit

Commit the generator, this README with the shared command, and the `.gitignore`
rules. Everyone can then regenerate the same base dataset locally. Generated
contents of `data/` are already excluded from Git, except `.gitkeep`.

Avoid committing the million-document JSONL output to ordinary Git history:
it duplicates reproducible data and makes cloning and maintaining the repository
more expensive. If a fixed dataset must be distributed, keep an archive in
shared storage and record its checksum and generator configuration alongside
the benchmark results.

## Interrupted runs and existing output

The generator refuses to overwrite an existing dataset. Use a fresh output
directory for another run:

```sh
node script/generator.mjs --documents 1000000 --users 10000 --groups 1000 --acl-per-document 3 --groups-per-user 2 --chunk-size 100000 --seed 42 --out data/benchmark-1m-copy
```

An interrupted or failed run can leave partial files. Check for a successful
exit and `manifest.json` before importing. There is no resume mode; rerun into
a new directory.

## Benchmark scope

One million documents is a useful first shared dataset. The current generator
uses simplified metadata and approximately uniform access distributions, so
this dataset does not establish performance at 1.4 billion records. Later
datasets should model realistic field sizes, popular groups, overlapping access,
and the client's actual query patterns.
