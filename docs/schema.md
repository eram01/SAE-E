# Database schemas

This document lists the statements that create every database object used in
the benchmark, and the query each database runs for the main use case. The
results are in [`analysis.md`](analysis.md); the design decisions are in
[`architecture.md`](architecture.md).

The statements are copied from the code that runs them: the init scripts in
`docker/<database>/init/` and the `init()` / `importDataset()` functions of the
adapters in `api/src/adapters/`. Nothing is created by hand.

## 1. What is being stored

The main question is **"which documents can this person read?"**, answered
one page of 100 documents at a time, ordered by document ID (`DID`).

Every database loads the same five datasets from the generator
([`script/README.md`](../script/README.md)):

| Dataset | Example record | 1 M / 10 M run |
| --- | --- | ---: |
| documents | `{"DID":"1","XNAZEVDOKUMENTU":"Document 1 …","XTYPDOKUMENTU":"invoice", …}`, 63 `DOCMETA` columns | 1 M / 10 M |
| acl (grants) | `{"document_id":"1","principal_type":"group","principal_id":"g00000002","permission":"read"}` | 3 M / 30 M |
| memberships | `{"user_id":"u00000001","group_id":"g00000002"}` | 30 k / 150 k |
| users | `{"user_id":"u00000001","upn":"user1@example.test","profile":"heavy"}` | 10 k / 50 k |
| groups | `{"group_id":"g00000001","name":"Group 1","scope":"org-wide"}` | 1 k / 5 k |

A user can read a document if a grant names the user directly, or names a
group the user belongs to. Grants and groups are what make the query hard:

- one group (`g00000001`) contains every user;
- popular groups are granted on hundreds of thousands of documents;
- "heavy" users belong to 31 groups.

All four adapters therefore store an **inverted index** `principal → document
IDs` next to the metadata, and resolve a user's groups at query time (fan-out
on read). A **principal key** names a user or a group in one string:
`user:u00000001`, `group:g00000002`.

| | Inverted index | Document metadata | Memberships |
| --- | --- | --- | --- |
| PostgreSQL | `acl` (primary key `principal_key, did`) | `documents.doc` (`jsonb`) | `memberships` |
| ClickHouse | `acl_by_principal` (`ORDER BY principal_type, principal_id, did`) | `documents`, one column per `DOCMETA` field | `memberships` |
| Elasticsearch | `principals` field of each document | `_source` of the same document | `_memberships` index |
| Cassandra | `documents_by_principal` (partition `principal_key, bucket`) | `documents_by_id.metadata` (JSON text) | `groups_by_user` |

Each database has two namespaces: `sare_bench` for benchmarks and
`sare_test` for the contract tests, which rewrite data.

## 2. PostgreSQL

Owner notes: [`docker/postgres/README.md`](../docker/postgres/README.md).

### Database (once, when the container volume is created)

`docker/postgres/init/01-databases.sql`; `sare_bench` itself is created by the
container's `POSTGRES_DB` setting:

```sql
CREATE DATABASE sare_test;

\connect sare_bench
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

\connect sare_test
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
```

### Tables, variant 1 `postgres` (fan-out on read)

`api/src/adapters/postgres.mjs`. Each variant has its own schema: `public` by
default, `bench_read` in the benchmark. The connection sets
`search_path` to it.

```sql
CREATE SCHEMA IF NOT EXISTS bench_read;

-- Whole DOCMETA record as jsonb; DID is the bigint key.
CREATE TABLE documents (did bigint NOT NULL, doc jsonb NOT NULL);

-- The inverted index: one row per grant, hash-partitioned by principal.
CREATE TABLE acl (principal_key text NOT NULL, did bigint NOT NULL)
  PARTITION BY HASH (principal_key);
CREATE TABLE acl_p0  PARTITION OF acl FOR VALUES WITH (MODULUS 16, REMAINDER 0);
CREATE TABLE acl_p1  PARTITION OF acl FOR VALUES WITH (MODULUS 16, REMAINDER 1);
-- ... acl_p2 to acl_p14 in the same way ...
CREATE TABLE acl_p15 PARTITION OF acl FOR VALUES WITH (MODULUS 16, REMAINDER 15);

CREATE TABLE memberships (user_id text NOT NULL, group_id text NOT NULL);

-- Created after the bulk load (COPY), which is faster than maintaining them row by row.
ALTER TABLE documents   ADD CONSTRAINT documents_pkey   PRIMARY KEY (did);
ALTER TABLE acl         ADD CONSTRAINT acl_pkey         PRIMARY KEY (principal_key, did);
CREATE UNIQUE INDEX acl_did ON acl (did, principal_key);   -- a document's ACL
ALTER TABLE memberships ADD CONSTRAINT memberships_pkey PRIMARY KEY (user_id, group_id);

-- Sets the visibility map, so searches are index-only scans.
VACUUM (ANALYZE) documents, acl, memberships;
```

The data is loaded with `COPY ... FROM STDIN`: `documents (did, doc)`,
`acl (principal_key, did)` and `memberships (user_id, group_id)`.

### Additional tables, variant 2 `postgres-fanout-write` (hybrid)

Schema `bench_fanout_write`; same tables as variant 1, plus:

```sql
-- Groups with at most PG_FANOUT_MAX_MEMBERS (50) members at import.
CREATE TABLE fanout_groups (group_id text NOT NULL);

-- Precomputed access: direct grants and grants of the groups above.
CREATE TABLE user_documents (user_id text NOT NULL, did bigint NOT NULL)
  PARTITION BY HASH (user_id);
CREATE TABLE user_documents_p0 PARTITION OF user_documents FOR VALUES WITH (MODULUS 16, REMAINDER 0);
-- ... user_documents_p1 to user_documents_p15 ...

-- Filled after the base tables are loaded:
INSERT INTO fanout_groups
  SELECT group_id FROM memberships GROUP BY group_id HAVING count(*) <= 50;
INSERT INTO user_documents (user_id, did)
  SELECT substr(principal_key, 6), did FROM acl WHERE principal_key LIKE 'user:%'
  UNION
  SELECT m.user_id, a.did FROM fanout_groups f
  JOIN memberships m USING (group_id)
  JOIN acl a ON a.principal_key = 'group:' || f.group_id;

ALTER TABLE fanout_groups  ADD CONSTRAINT fanout_groups_pkey  PRIMARY KEY (group_id);
ALTER TABLE user_documents ADD CONSTRAINT user_documents_pkey PRIMARY KEY (user_id, did);
```

### Main query (variant 1)

One statement. For the user and each of their groups it reads at most 100
index entries after the cursor, merges them, and joins metadata only for the
final page. `$1` is the user, `$2` the `after` cursor (`-1` for the first
page), `$3` the page size:

```sql
WITH page AS (
  SELECT DISTINCT did FROM (
    SELECT a.did FROM (
      SELECT 'user:' || $1::text AS key
      UNION ALL
      SELECT 'group:' || group_id FROM memberships WHERE user_id = $1
    ) keys CROSS JOIN LATERAL (
      SELECT did FROM acl WHERE principal_key = keys.key AND did > $2
      ORDER BY did LIMIT $3
    ) a
  ) candidates
  ORDER BY did LIMIT $3
)
SELECT d.doc FROM page JOIN documents d USING (did) ORDER BY page.did;
```

## 3. ClickHouse

Owner notes: in the header of
[`api/src/adapters/clickhouse.mjs`](../api/src/adapters/clickhouse.mjs).

### Databases (once)

`docker/clickhouse/init/01-databases.sql`:

```sql
CREATE DATABASE IF NOT EXISTS sare_bench;
CREATE DATABASE IF NOT EXISTS sare_test;
```

### Tables

`api/src/adapters/clickhouse.mjs`. ClickHouse has no in-place update, so
every table that can change is a `ReplacingMergeTree`. A change inserts a
newer row (`version`), and a revocation inserts a row with `is_deleted = 1`.
Reads use `FINAL` to see only the newest version of each key.

```sql
CREATE TABLE documents (
  DID UInt64,
  XCOMMENTS Nullable(String),
  -- ... one Nullable(String) column per DOCMETA field, except these typed ones:
  XROCNIK Nullable(UInt16),
  XDATUMVYTVORENI Nullable(DateTime64(3, 'UTC')),
  XTYPDOKUMENTU LowCardinality(Nullable(String)),
  XFILE_MIME_TYPE LowCardinality(Nullable(String)),
  XKATEGORIEDOKUMENTU LowCardinality(Nullable(String)),
  XIDORGANIZACE LowCardinality(Nullable(String)),
  XSPISOVYZNAK LowCardinality(Nullable(String)),
  -- ... (63 DOCMETA columns in total, in the generator's order)
  version DateTime64(9) DEFAULT now64(9)
) ENGINE = ReplacingMergeTree(version)
ORDER BY DID
SETTINGS index_granularity = 1024;

-- The inverted index.
CREATE TABLE acl_by_principal (
  principal_type Enum8('user' = 1, 'group' = 2),
  principal_id String,
  did UInt64,
  version DateTime64(9) DEFAULT now64(9),
  is_deleted UInt8 DEFAULT 0
) ENGINE = ReplacingMergeTree(version, is_deleted)
ORDER BY (principal_type, principal_id, did)
SETTINGS index_granularity = 1024;

-- The same grants in document order (a document's ACL).
CREATE TABLE acl_by_document (
  did UInt64,
  principal_type Enum8('user' = 1, 'group' = 2),
  principal_id String,
  version DateTime64(9),
  is_deleted UInt8
) ENGINE = ReplacingMergeTree(version, is_deleted)
ORDER BY (did, principal_type, principal_id)
SETTINGS index_granularity = 1024;

-- Copies every block inserted into acl_by_principal, so grants are written once.
CREATE MATERIALIZED VIEW acl_mv TO acl_by_document AS
  SELECT did, principal_type, principal_id, version, is_deleted FROM acl_by_principal;

CREATE TABLE memberships (
  user_id String,
  group_id String,
  version DateTime64(9) DEFAULT now64(9),
  is_deleted UInt8 DEFAULT 0
) ENGINE = ReplacingMergeTree(version, is_deleted)
ORDER BY (user_id, group_id)
SETTINGS index_granularity = 1024;
```

After the bulk load the import runs `OPTIMIZE TABLE ... FINAL`, so the
benchmark starts with merged parts. `index_granularity = 1024` (default 8192)
makes a page read smaller blocks.

### Main query

One branch per principal, each reading at most 100 DIDs after the cursor,
then metadata for the merged page. Example for a user in two groups:

```sql
SELECT DID, XNAZEVDOKUMENTU, XTYPDOKUMENTU, XDATUMVYTVORENI FROM documents FINAL
WHERE DID IN (
  SELECT DISTINCT did FROM (
    (SELECT did FROM acl_by_principal FINAL
     WHERE principal_type = 'user'  AND principal_id = {p0:String} AND did > {after:UInt64}
     ORDER BY did LIMIT {limit:UInt32})
    UNION ALL
    (SELECT did FROM acl_by_principal FINAL
     WHERE principal_type = 'group' AND principal_id = {p1:String} AND did > {after:UInt64}
     ORDER BY did LIMIT {limit:UInt32})
    UNION ALL
    (SELECT did FROM acl_by_principal FINAL
     WHERE principal_type = 'group' AND principal_id = {p2:String} AND did > {after:UInt64}
     ORDER BY did LIMIT {limit:UInt32})
  )
  ORDER BY did LIMIT {limit:UInt32})
ORDER BY DID;
```

The user's groups are read first with
`SELECT group_id FROM memberships FINAL WHERE user_id = {user:String}`.

## 4. Elasticsearch / OpenSearch

Owner notes: [`docker/elasticsearch/README.md`](../docker/elasticsearch/README.md).
Both engines use the same adapter and the same index definitions.

### Indices

`api/src/adapters/elasticsearch.mjs`. Elasticsearch has no databases; the
prefix `sare_bench` / `sare_test` (`ES_INDEX`) separates the namespaces.
The equivalent REST calls:

```http
PUT /sare_bench_documents
{
  "settings": {
    "number_of_shards": 1,
    "number_of_replicas": 0,
    "index.sort.field": "DID",
    "index.sort.order": "asc"
  },
  "mappings": {
    "dynamic": false,
    "properties": {
      "DID":        { "type": "long" },
      "principals": { "type": "keyword" }
    }
  }
}

PUT /sare_bench_memberships
{
  "settings": { "number_of_shards": 1, "number_of_replicas": 0 },
  "mappings": {
    "dynamic": false,
    "properties": { "groups": { "type": "keyword" } }
  }
}
```

- One document per DID (`_id` = DID). It holds all metadata in `_source`, but
  only `DID` and `principals` are indexed (`dynamic: false`):
  `{"DID": 1, "XNAZEVDOKUMENTU": "…", …, "principals": ["user:u00000042", "group:g00000002"]}`.
- One membership document per user (`_id` = user ID): `{"groups": ["g00000002", …]}`.
- Index sorting by `DID` stores documents in result order, so a search can
  stop after one page.
- During the import `refresh_interval` is `-1`. Afterwards it is reset, the
  index is refreshed and force-merged to one segment.

### Main query

The user's groups are fetched with one `GET /sare_bench_memberships/_doc/<user>`;
then a single search covers the user and all their groups:

```http
POST /sare_bench_documents/_search
{
  "size": 100,
  "track_total_hits": false,
  "query": { "bool": { "filter": {
    "terms": { "principals": ["user:u00000001", "group:g00000002", "group:g00000003"] }
  } } },
  "sort": [{ "DID": "asc" }],
  "search_after": [<after>],
  "_source": ["DID", "XNAZEVDOKUMENTU", "XTYPDOKUMENTU", "XDATUMVYTVORENI"]
}
```

Grant changes are scripted updates of the `principals` array, made with
`refresh=wait_for` (setting `ES_REFRESH`), so a change is searchable when the
request returns.

## 5. Cassandra

Owner notes: [`docs/CASSANDRA_ANALYSIS.md`](CASSANDRA_ANALYSIS.md).

### Keyspaces (once)

`docker/cassandra/init/01-keyspaces.cql`, run by the `cassandra-init`
container. It is a single node, so replication factor 1:

```sql
CREATE KEYSPACE IF NOT EXISTS sare_bench
  WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};

CREATE KEYSPACE IF NOT EXISTS sare_test
  WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};
```

### Tables

`api/src/adapters/cassandra.mjs`. One table per query, because Cassandra
cannot join tables:

```sql
-- Metadata by DID (whole DOCMETA record as JSON text).
CREATE TABLE documents_by_id (
  did text PRIMARY KEY,
  metadata text
);

-- A document's ACL.
CREATE TABLE acl_by_document (
  did text,
  principal_type text,
  principal_id text,
  permission text,
  PRIMARY KEY (did, principal_type, principal_id)
);

-- The inverted index. Partition = principal + bucket (DID / 1 000 000),
-- so one partition holds at most a million documents of one principal.
CREATE TABLE documents_by_principal (
  principal_key text,
  bucket int,
  did text,
  metadata text,
  PRIMARY KEY ((principal_key, bucket), did)
) WITH CLUSTERING ORDER BY (did ASC);

CREATE TABLE groups_by_user (
  user_id text,
  group_id text,
  PRIMARY KEY (user_id, group_id)
);
```

### Main query

For the user and each of their groups, bucket by bucket from the cursor's
bucket:

```sql
SELECT group_id FROM groups_by_user WHERE user_id = ?;

-- once per principal and bucket, in parallel:
SELECT did, metadata FROM documents_by_principal WHERE principal_key = ? AND bucket = ?;
```

Cassandra cannot sort or merge across partitions, so the adapter merges the
rows in the API, converts DIDs to numbers, sorts them, and keeps the first
100. The query has no `did > ?` condition and no limit: `did` is `text`, so its
clustering order is alphabetical (`"10"` before `"9"`), not numeric. As a
result, every search **reads every row of every partition it touches**: all
grants of the user and of each of their groups in that bucket, and more
buckets if the page is not full yet. With `BUCKET_SIZE` = 1 000 000, the 1 M
dataset is a single bucket, so a search reads all grants of each group (289 k
rows for the largest group). At 10 M, the first page reads bucket 0, about a
tenth of each group (about 240 k rows for the largest group). This explains
why Cassandra's searches take 50–180 ms and do not scale with clients (see
[`analysis.md`](analysis.md), section 3.4).
A numeric `did` (`bigint`) with a range condition and `LIMIT` would let each
partition stop after one page.
