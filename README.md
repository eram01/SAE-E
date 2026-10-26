# SAE-E

## Test data generator

See [`script/README.md`](script/README.md) for usage, the shared one-million-document
command, reproducibility, and guidance on storing generated data outside Git.

Requires Node.js 20 or newer. No dependencies need to be installed.

```sh
node script/generator.mjs
```

The default dataset contains 10,000 documents, 1,000 users, 100 groups,
two group memberships per user, and three ACL grants per document.

```sh
node script/generator.mjs --documents 1000000 --users 10000 --groups 1000 --seed 42
```

Generated base data is stored separately under `data/`:

```text
data/
  documents/       # DOCMETA records, retaining the original column names
  users/           # User identities
  groups/          # Group identities
  memberships/     # User-to-group relationships
  acl/             # Document-to-user or document-to-group read grants
  manifest.json    # Configuration, schema version, and record/part counts
script/
  generator.mjs
```

Each dataset contains numbered `part-000001.jsonl` files with one JSON object
per line. Parts contain at most 100,000 records by default. Format examples
and generation assumptions are documented at the top of the script.

Each teammate imports these same base facts into their database, transforming
them into the chosen ACL representation. JSONL is an interchange format;
database-specific import scripts may convert it to CSV, bulk requests, or
prepared inserts. JSONL files are not themselves database-specific bulk requests.

Identifiers are strings; timestamps are UTC ISO 8601 strings; unused metadata
fields are null. Access is granted by a direct user ACL or a group ACL combined
with membership. The metadata's associated user does not automatically get access.
The baseline uses uniform synthetic choices, fixed-length names, and many null
metadata fields. It is useful for development; production performance claims
require representative field sizes, ACL distributions, and query workloads.

Available options:

| Option | Default | Meaning |
| --- | --- | --- |
| `--documents` | `10000` | Number of document records |
| `--users` | `1000` | Number of users |
| `--groups` | `100` | Number of groups |
| `--acl-per-document` | `3` | Distinct read grants per document |
| `--groups-per-user` | `2` | Distinct memberships per user |
| `--chunk-size` | `100000` | Maximum records per JSONL part |
| `--seed` | `42` | Integer seed from 0 to 4294967295 |
| `--out` | Repository's `data/` | Output directory; relative paths use the current directory |

Counts must be positive integers. Membership count cannot exceed group count;
grant count cannot exceed the combined user and group count.

Using the same options, seed, and generator version reproduces the same records.
Generation streams to disk without holding the full dataset in memory. Output
directories must be empty (a `.gitkeep` is allowed), preventing accidental
replacement of an existing dataset. To generate another size, use another path:

```sh
node script/generator.mjs --documents 100000 --out data/sample-100k
```

If generation is interrupted, the output may be incomplete; only a successful
run writes `manifest.json`. Retry into a fresh directory. Generated contents of
`data/` are excluded from Git.
