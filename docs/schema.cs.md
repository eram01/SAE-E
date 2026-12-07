# Databázová schémata

Tento dokument uvádí příkazy, kterými se zakládají všechny databázové objekty
použité v benchmarku, a dotaz, který každá databáze provádí pro hlavní případ
užití. Výsledky jsou v [`analysis.cs.md`](analysis.cs.md), architektonická
rozhodnutí v [`architecture.md`](architecture.md).

Příkazy jsou převzaté přímo z kódu, který je spouští: z inicializačních skriptů
v `docker/<databáze>/init/` a z funkcí `init()` a `importDataset()` adaptérů
v `api/src/adapters/`. Nic se nezakládá ručně.

## 1. Co se ukládá

Hlavní otázka zní **„které dokumenty smí tento člověk číst?“**. Odpověď se vrací
po stránkách o 100 dokumentech, seřazená podle ID dokumentu (`DID`).

Každá databáze načítá stejných pět datových sad z generátoru
([`script/README.md`](../script/README.md)):

| Datová sada | Příklad záznamu | Běh 1 M / 10 M |
| --- | --- | ---: |
| documents | `{"DID":"1","XNAZEVDOKUMENTU":"Document 1 …","XTYPDOKUMENTU":"invoice", …}`, 63 sloupců `DOCMETA` | 1 M / 10 M |
| acl (oprávnění) | `{"document_id":"1","principal_type":"group","principal_id":"g00000002","permission":"read"}` | 3 M / 30 M |
| memberships (členství) | `{"user_id":"u00000001","group_id":"g00000002"}` | 30 k / 150 k |
| users (uživatelé) | `{"user_id":"u00000001","upn":"user1@example.test","profile":"heavy"}` | 10 k / 50 k |
| groups (skupiny) | `{"group_id":"g00000001","name":"Group 1","scope":"org-wide"}` | 1 k / 5 k |

Uživatel smí číst dokument, pokud ho oprávnění jmenuje přímo, nebo jmenuje
skupinu, do které uživatel patří. Právě oprávnění a skupiny dělají dotaz
obtížným:

- jedna skupina (`g00000001`) obsahuje všechny uživatele;
- oblíbené skupiny mají oprávnění na stovky tisíc dokumentů;
- „náročný“ uživatel je ve 31 skupinách.

Všechny čtyři adaptéry proto vedle metadat ukládají **invertovaný index**
`principál → ID dokumentů` a skupiny uživatele rozlišují až v době dotazu
(fan-out při čtení). **Klíč principála** označuje uživatele nebo skupinu
jedním řetězcem: `user:u00000001`, `group:g00000002`.

| | Invertovaný index | Metadata dokumentu | Členství |
| --- | --- | --- | --- |
| PostgreSQL | `acl` (primární klíč `principal_key, did`) | `documents.doc` (`jsonb`) | `memberships` |
| ClickHouse | `acl_by_principal` (`ORDER BY principal_type, principal_id, did`) | `documents`, jeden sloupec na každé pole `DOCMETA` | `memberships` |
| Elasticsearch | pole `principals` každého dokumentu | `_source` téhož dokumentu | index `_memberships` |
| Cassandra | `documents_by_principal` (partition `principal_key, bucket`) | `documents_by_id.metadata` (JSON jako text) | `groups_by_user` |

Každá databáze má dva jmenné prostory: `sare_bench` pro benchmarky
a `sare_test` pro kontraktové testy, které data přepisují.

## 2. PostgreSQL

Poznámky vlastníka: [`docker/postgres/README.md`](../docker/postgres/README.md).

### Databáze (jednou, při vytvoření svazku kontejneru)

`docker/postgres/init/01-databases.sql`; samotnou `sare_bench` zakládá
nastavení kontejneru `POSTGRES_DB`:

```sql
CREATE DATABASE sare_test;

\connect sare_bench
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

\connect sare_test
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
```

### Tabulky, varianta 1 `postgres` (fan-out při čtení)

`api/src/adapters/postgres.mjs`. Každá varianta má vlastní schéma: výchozí je
`public`, v benchmarku `bench_read`. Připojení na něj nastaví `search_path`.

```sql
CREATE SCHEMA IF NOT EXISTS bench_read;

-- Celý záznam DOCMETA jako jsonb; klíčem je DID typu bigint.
CREATE TABLE documents (did bigint NOT NULL, doc jsonb NOT NULL);

-- Invertovaný index: jeden řádek na oprávnění, hashově rozdělený podle principála.
CREATE TABLE acl (principal_key text NOT NULL, did bigint NOT NULL)
  PARTITION BY HASH (principal_key);
CREATE TABLE acl_p0  PARTITION OF acl FOR VALUES WITH (MODULUS 16, REMAINDER 0);
CREATE TABLE acl_p1  PARTITION OF acl FOR VALUES WITH (MODULUS 16, REMAINDER 1);
-- ... acl_p2 až acl_p14 stejným způsobem ...
CREATE TABLE acl_p15 PARTITION OF acl FOR VALUES WITH (MODULUS 16, REMAINDER 15);

CREATE TABLE memberships (user_id text NOT NULL, group_id text NOT NULL);

-- Zakládá se až po hromadném načtení (COPY), což je rychlejší než udržovat indexy po řádcích.
ALTER TABLE documents   ADD CONSTRAINT documents_pkey   PRIMARY KEY (did);
ALTER TABLE acl         ADD CONSTRAINT acl_pkey         PRIMARY KEY (principal_key, did);
CREATE UNIQUE INDEX acl_did ON acl (did, principal_key);   -- ACL jednoho dokumentu
ALTER TABLE memberships ADD CONSTRAINT memberships_pkey PRIMARY KEY (user_id, group_id);

-- Nastaví visibility map, takže vyhledávání jsou index-only scany.
VACUUM (ANALYZE) documents, acl, memberships;
```

Data se načítají příkazem `COPY ... FROM STDIN`: `documents (did, doc)`,
`acl (principal_key, did)` a `memberships (user_id, group_id)`.

### Další tabulky, varianta 2 `postgres-fanout-write` (hybrid)

Schéma `bench_fanout_write`; stejné tabulky jako varianta 1 a navíc:

```sql
-- Skupiny, které měly při importu nejvýše PG_FANOUT_MAX_MEMBERS (50) členů.
CREATE TABLE fanout_groups (group_id text NOT NULL);

-- Předpočítaný přístup: přímá oprávnění a oprávnění skupin výše.
CREATE TABLE user_documents (user_id text NOT NULL, did bigint NOT NULL)
  PARTITION BY HASH (user_id);
CREATE TABLE user_documents_p0 PARTITION OF user_documents FOR VALUES WITH (MODULUS 16, REMAINDER 0);
-- ... user_documents_p1 až user_documents_p15 ...

-- Plní se po načtení základních tabulek:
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

### Hlavní dotaz (varianta 1)

Jeden příkaz. Pro uživatele a každou jeho skupinu načte nejvýše 100 položek
indexu za kurzorem, sloučí je a metadata připojí jen pro výslednou stránku.
`$1` je uživatel, `$2` kurzor `after` (`-1` pro první stránku), `$3` velikost
stránky:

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

Poznámky vlastníka: v hlavičce souboru
[`api/src/adapters/clickhouse.mjs`](../api/src/adapters/clickhouse.mjs).

### Databáze (jednou)

`docker/clickhouse/init/01-databases.sql`:

```sql
CREATE DATABASE IF NOT EXISTS sare_bench;
CREATE DATABASE IF NOT EXISTS sare_test;
```

### Tabulky

`api/src/adapters/clickhouse.mjs`. ClickHouse neumí upravit řádek na místě,
takže každá tabulka, která se může měnit, je `ReplacingMergeTree`. Změna vloží
novější řádek (`version`) a odebrání vloží řádek s `is_deleted = 1`. Čtení
používá `FINAL`, aby vidělo jen nejnovější verzi každého klíče.

```sql
CREATE TABLE documents (
  DID UInt64,
  XCOMMENTS Nullable(String),
  -- ... jeden sloupec Nullable(String) na každé pole DOCMETA, kromě těchto typovaných:
  XROCNIK Nullable(UInt16),
  XDATUMVYTVORENI Nullable(DateTime64(3, 'UTC')),
  XTYPDOKUMENTU LowCardinality(Nullable(String)),
  XFILE_MIME_TYPE LowCardinality(Nullable(String)),
  XKATEGORIEDOKUMENTU LowCardinality(Nullable(String)),
  XIDORGANIZACE LowCardinality(Nullable(String)),
  XSPISOVYZNAK LowCardinality(Nullable(String)),
  -- ... (celkem 63 sloupců DOCMETA v pořadí generátoru)
  version DateTime64(9) DEFAULT now64(9)
) ENGINE = ReplacingMergeTree(version)
ORDER BY DID
SETTINGS index_granularity = 1024;

-- Invertovaný index.
CREATE TABLE acl_by_principal (
  principal_type Enum8('user' = 1, 'group' = 2),
  principal_id String,
  did UInt64,
  version DateTime64(9) DEFAULT now64(9),
  is_deleted UInt8 DEFAULT 0
) ENGINE = ReplacingMergeTree(version, is_deleted)
ORDER BY (principal_type, principal_id, did)
SETTINGS index_granularity = 1024;

-- Stejná oprávnění v pořadí dokumentů (ACL jednoho dokumentu).
CREATE TABLE acl_by_document (
  did UInt64,
  principal_type Enum8('user' = 1, 'group' = 2),
  principal_id String,
  version DateTime64(9),
  is_deleted UInt8
) ENGINE = ReplacingMergeTree(version, is_deleted)
ORDER BY (did, principal_type, principal_id)
SETTINGS index_granularity = 1024;

-- Kopíruje každý blok vložený do acl_by_principal, takže oprávnění se zapisují jen jednou.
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

Po hromadném načtení import spustí `OPTIMIZE TABLE ... FINAL`, takže benchmark
začíná se sloučenými částmi. `index_granularity = 1024` (výchozí je 8192)
znamená, že stránka čte menší bloky.

### Hlavní dotaz

Jedna větev na principála, každá načte nejvýše 100 DID za kurzorem, a pak
metadata pro sloučenou stránku. Příklad pro uživatele ve dvou skupinách:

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

Skupiny uživatele se načtou předem dotazem
`SELECT group_id FROM memberships FINAL WHERE user_id = {user:String}`.

## 4. Elasticsearch / OpenSearch

Poznámky vlastníka: [`docker/elasticsearch/README.md`](../docker/elasticsearch/README.md).
Oba enginy používají stejný adaptér a stejné definice indexů.

### Indexy

`api/src/adapters/elasticsearch.mjs`. Elasticsearch nemá databáze; jmenné
prostory odděluje prefix `sare_bench` / `sare_test` (`ES_INDEX`). Odpovídající
volání REST:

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

- Jeden dokument na DID (`_id` = DID). Obsahuje všechna metadata v `_source`,
  ale indexované jsou jen `DID` a `principals` (`dynamic: false`):
  `{"DID": 1, "XNAZEVDOKUMENTU": "…", …, "principals": ["user:u00000042", "group:g00000002"]}`.
- Jeden dokument členství na uživatele (`_id` = ID uživatele): `{"groups": ["g00000002", …]}`.
- Řazení indexu podle `DID` ukládá dokumenty v pořadí výsledků, takže
  vyhledávání může skončit po jedné stránce.
- Během importu je `refresh_interval` nastavený na `-1`. Potom se vrátí na
  výchozí hodnotu, index se obnoví a sloučí (force-merge) do jednoho segmentu.

### Hlavní dotaz

Skupiny uživatele se načtou jedním voláním `GET /sare_bench_memberships/_doc/<uživatel>`;
pak jediné vyhledávání pokryje uživatele i všechny jeho skupiny:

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

Změny oprávnění jsou skriptované úpravy pole `principals` s
`refresh=wait_for` (nastavení `ES_REFRESH`), takže změna je vyhledatelná,
jakmile požadavek skončí.

## 5. Cassandra

Poznámky vlastníka: [`docs/CASSANDRA_ANALYSIS.md`](CASSANDRA_ANALYSIS.md).

### Keyspaces (jednou)

`docker/cassandra/init/01-keyspaces.cql`, spouští ho kontejner
`cassandra-init`. Jde o jediný uzel, proto faktor replikace 1:

```sql
CREATE KEYSPACE IF NOT EXISTS sare_bench
  WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};

CREATE KEYSPACE IF NOT EXISTS sare_test
  WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};
```

### Tabulky

`api/src/adapters/cassandra.mjs`. Jedna tabulka na dotaz, protože Cassandra
neumí spojovat tabulky:

```sql
-- Metadata podle DID (celý záznam DOCMETA jako JSON v textu).
CREATE TABLE documents_by_id (
  did text PRIMARY KEY,
  metadata text
);

-- ACL jednoho dokumentu.
CREATE TABLE acl_by_document (
  did text,
  principal_type text,
  principal_id text,
  permission text,
  PRIMARY KEY (did, principal_type, principal_id)
);

-- Invertovaný index. Partition = principál + bucket (DID / 1 000 000),
-- takže jedna partition obsahuje nejvýše milion dokumentů jednoho principála.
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

### Hlavní dotaz

Pro uživatele a každou jeho skupinu, bucket po bucketu od bucketu kurzoru:

```sql
SELECT group_id FROM groups_by_user WHERE user_id = ?;

-- jednou pro každého principála a bucket, souběžně:
SELECT did, metadata FROM documents_by_principal WHERE principal_key = ? AND bucket = ?;
```

Cassandra neumí řadit ani slučovat napříč partitions, takže adaptér řádky
sloučí v API, převede DID na čísla, seřadí je a ponechá prvních 100. Dotaz
nemá podmínku `did > ?` ani limit: `did` je `text`, takže jeho řazení
v clusteringu je abecední (`"10"` před `"9"`), ne číselné. Proto každé
vyhledávání **přečte všechny řádky každé partition, které se dotkne**: všechna
oprávnění uživatele a každé jeho skupiny v daném bucketu, a další buckety,
pokud stránka ještě není plná. Při `BUCKET_SIZE` = 1 000 000 je dataset 1 M
jediný bucket, takže vyhledávání přečte všechna oprávnění každé skupiny
(289 k řádků pro největší skupinu). Při 10 M čte první stránka bucket 0,
zhruba desetinu každé skupiny (asi 240 k řádků pro největší skupinu). To
vysvětluje, proč vyhledávání v Cassandře trvá 50–180 ms a neškáluje s počtem
klientů (viz [`analysis.cs.md`](analysis.cs.md), sekce 3.4). Číselné `did`
(`bigint`) s rozsahovou podmínkou a `LIMIT` by každé partition umožnilo
skončit po jedné stránce.
