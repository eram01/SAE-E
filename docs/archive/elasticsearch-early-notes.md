> **Archived.** An early copy of the Elasticsearch notes. The current version is
> [`docker/elasticsearch/README.md`](../../docker/elasticsearch/README.md).

# Elasticsearch (approach C)

Design note for the Elasticsearch adapter in
[`api/src/adapters/elasticsearch.mjs`](../../api/src/adapters/elasticsearch.mjs).

| Adapter | Variant | Indices |
| --- | --- | --- |
| `elasticsearch` | fan-out on read: group grants are resolved at query time | `<ES_INDEX>_documents`, `<ES_INDEX>_memberships` |

The container is the `elasticsearch` profile of the root
[`compose.yaml`](../../compose.yaml), see [`docker/README.md`](../../docker/README.md);
node settings are in [`elasticsearch.yml`](../../docker/elasticsearch/elasticsearch.yml). The `kibana`
profile adds a web console (Dev Tools) at http://localhost:5601; it is a
development helper and must be stopped during measurements.

## Run

From the repository root:

```sh
docker compose --profile elasticsearch up -d
docker compose --profile kibana up -d              # optional console
cd api
npm install

# contract tests: always ES_INDEX=sare_test, data replaced each run
ES_RESET=1 ES_INDEX=sare_test ADAPTER=elasticsearch npm test

# benchmark indices sare_bench_* (the adapter's default)
ES_RESET=1 ADAPTER=elasticsearch npm run import -- ../data/benchmark-1m
ADAPTER=elasticsearch npm start
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `ES_URL` | `http://localhost:9200` | Cluster address |
| `ES_INDEX` | `sare_bench` | Index prefix; `sare_test` for the contract tests |
| `ES_RESET` | unset | `1` lets `importDataset` delete and recreate non-empty indices |
| `ES_REFRESH` | `wait_for` | `refresh` of ACL and document writes: `wait_for`, `true` or `false` |

## Index design

```text
<prefix>_documents     _id = DID
  DID          long     (index.sort.field, ascending)
  principals   keyword  ["user:u00000001", "group:g00000002", ...]
  all DOCMETA columns   stored in _source, not indexed (dynamic: false)

<prefix>_memberships   _id = user_id
  groups       keyword  ["g00000002", ...]
```

- One shard, no replicas (single node). Shard count must be revisited for
  10 M and 100 M documents.
- **Index sorting by `DID`** stores documents in the order the contract
  returns them, so a search can stop after `limit` hits.
- **`dynamic: false`**: the ~60 metadata columns are returned but not indexed.
  Only `DID` and `principals` have index structures. Filtering or sorting on
  a metadata field later requires adding it to the mapping and reindexing.
- Memberships are one record per user and are read with a real-time `get`,
  so a membership change is visible immediately without a refresh.

## Main query

```json
{
  "size": 100,
  "track_total_hits": false,
  "query": { "bool": { "filter": { "terms": { "principals": ["user:u…", "group:g…", "…"] } } } },
  "sort": [{ "DID": "asc" }],
  "search_after": [<after>],
  "_source": ["DID", "XNAZEVDOKUMENTU", "XTYPDOKUMENTU", "XDATUMVYTVORENI"]
}
```

- The user's groups are fetched first (one `get`), then **one** search covers
  the user and all their groups: a heavy user with 31 keys is still one query.
- `filter` context: no scoring, cacheable. Deduplication is implicit: a
  document granted through several paths is one hit.
- `track_total_hits: false` together with the DID index sort lets Lucene
  terminate early, so the cost of the first page does not depend on the size
  of the group (the org-wide group is as fast as a small one).
- `search_after` on DID implements the `after` cursor at any depth (`from`
  is capped at 10,000 and gets slower with depth).

## Writes

| Operation | Implementation |
| --- | --- |
| `createDocument` | `create` (fails with 409 if the `_id` exists) |
| `updateDocument` | partial `update` with `doc`; `principals` is stripped from the changes so the metadata endpoint cannot alter the ACL |
| `addGrant` / `removeGrant` | scripted `update` (Painless) that adds/removes the key atomically inside Elasticsearch; `noop` when nothing changes |
| `setMemberships` | `index` replaces the user's record |

Grant and document writes use `refresh: wait_for` (configurable with
`ES_REFRESH`), so a change is visible to search when the request returns.

## Import

`importDataset` deletes and recreates both indices, then:

1. Groups memberships in memory (one record per user) and bulk-loads them.
2. Streams `documents/` and `acl/` side by side. Both are written in DID
   order with each document's grants consecutive, so a merge join attaches
   `principals` without holding the ACL in memory. Out-of-order or orphan
   grants abort the import.
3. Loads documents with `client.helpers.bulk` (~5 MB requests, 4 in
   parallel, automatic retry on HTTP 429), with `refresh_interval: -1`.
4. Restores the refresh interval, refreshes, and force-merges the documents
   index to one segment.

## First measurements (benchmark-1m)

MacBook Air M3, macOS + Docker Desktop, Elasticsearch 8.17.4, limits 4 CPU /
8 GB, heap 4 GB, warm cache. Not yet a benchmark run: 30 sequential requests
per row, server-side time from the `Server-Timing` header.

| | Value |
| --- | --- |
| Import (1 M documents, 3 M grants, 9,999 membership records), incl. force-merge | 19.4 s |
| Storage: documents / memberships | 303.3 MB / 0.4 MB |

| Scenario | Request | p50 | p95 | min |
| --- | --- | ---: | ---: | ---: |
| S1 | typical user `u00005005`, first 100 | 5.49 ms | 8.73 ms | 4.43 ms |
| S2 | heavy user `u00000001` (31 keys), first 100 | 5.78 ms | 9.95 ms | 5.11 ms |
| S4 | empty user `u00010000` | 3.79 ms | 5.67 ms | 2.81 ms |
| S5 | heavy user, `after=900000` | 9.82 ms | 16.26 ms | 8.85 ms |
| S5 | org-wide group `g00000001`, `after=900000` | 4.04 ms | 7.20 ms | 3.62 ms |
| S6 | org-wide group `g00000001` | 4.74 ms | 8.29 ms | 4.12 ms |
| S6 | largest regular group `g00000002` | 4.91 ms | 7.83 ms | 4.08 ms |

Compared with the PostgreSQL note (different laptop, so only indicative):
storage is about 4x smaller (303 MB vs 1.2 GB) because metadata is not
indexed and `_source` is compressed; the heavy user costs almost nothing
extra because all keys are one query.

## Known limits and next steps

- **Deep paging with many keys (S5)** is the only scenario about 2x slower.
  Deep paging alone is not the cause (the org-wide group at `after=900000`
  is 4 ms); it is the combination with the heavy user's 31 terms. A `range`
  filter `DID > after` was tried on the single-group query and did not help.
  Re-measure at 10 M and 100 M before optimising.
- **ACL changes rewrite the whole document** (Lucene segments are
  immutable): an `addGrant` reindexes the document's full metadata. Measure
  S7 cost and visibility time with `ES_REFRESH=wait_for` vs `true`.
- **Very large `terms` lists**: users in hundreds of groups would produce
  large queries (default limit 65,536 terms).
- **Scale-out**: shard count, replicas and heap for 100 M documents.
- **Variants still to measure**: OpenSearch with the same adapter; fan-out on
  write (effective user keys in `principals`, expensive on membership
  changes).
