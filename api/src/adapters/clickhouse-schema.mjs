/**
 * ClickHouse schema for the SAR-E adapter (fan-out on read).
 *
 * Tables
 *   documents           DID -> metadata record, one row per version
 *   acl_by_principal    (principal, DID) grants, sorted for "documents of a principal"
 *   acl_by_document     same grants sorted by DID, for getAcl/removeGrant; filled by acl_mv
 *   memberships         (user, group), sorted by user
 *
 * Why these shapes
 * - DID is stored as UInt64. Numeric order is the API order, `did > after` is a
 *   primary-key range, and JSON output quotes 64-bit integers, so DIDs come
 *   back as strings without conversion.
 * - ClickHouse has no in-place UPDATE in 25.3 (the Compose image), so every
 *   mutable table is a ReplacingMergeTree(version, is_deleted). A change or a
 *   revocation is an INSERT of a newer row (is_deleted = 1 for a revocation).
 *   Background merges eventually drop old versions; until then, reads use
 *   FINAL, so a revocation is visible to the next search. The cost of FINAL is
 *   one of the things to benchmark (after import we OPTIMIZE ... FINAL, so the
 *   benchmark starts from one part per partition and FINAL is cheap).
 * - version defaults to now64(9) on the server, so writers need no clock.
 *   Equal versions resolve to the last inserted row.
 * - acl_by_document is a second sort order for the same data. A projection
 *   cannot be used: FINAL queries ignore projections. The materialized view
 *   copies every block inserted into acl_by_principal, so the adapter only
 *   writes one table.
 * - No PARTITION BY yet. At 1.4 B rows, partitioning documents and ACLs by
 *   intDiv(did, 100000000) would bound part and merge sizes; measure at 100 M.
 *
 * Main query (findDocumentsForUser), two round trips:
 *   1. SELECT group_id FROM memberships FINAL WHERE user_id = {user:String}
 *   2. One UNION ALL branch per principal, each reading at most one page in
 *      key order (read-in-order optimisation on the (type, id, did) prefix),
 *      then merge, deduplicate and fetch metadata for the page only:
 *
 *      SELECT <fields> FROM documents FINAL
 *      WHERE DID IN (
 *        SELECT DISTINCT did FROM (
 *          (SELECT did FROM acl_by_principal FINAL
 *           WHERE principal_type = 'user' AND principal_id = {p0:String} AND did > {after:UInt64}
 *           ORDER BY did LIMIT {limit:UInt32})
 *          UNION ALL
 *          (SELECT did FROM acl_by_principal FINAL
 *           WHERE principal_type = 'group' AND principal_id = {p1:String} AND did > {after:UInt64}
 *           ORDER BY did LIMIT {limit:UInt32})
 *          -- ... one branch per group
 *        ) ORDER BY did LIMIT {limit:UInt32})
 *      ORDER BY DID
 *
 *   A single `principal_id IN (...) ORDER BY did LIMIT n` is simpler but reads
 *   every grant of every principal (28 M rows for an org-wide group at 1.4 B),
 *   because the result is not in key order across principals.
 *
 * Checked with ClickHouse 25.8 (chDB) on the contract-test dataset (2,000
 * documents, seed 7): import, document round-trip, paging for all 200 users
 * against brute force, grant/revoke/re-grant and document update.
 *
 * Variant to try later: AggregatingMergeTree with groupBitmapState(did) per
 * principal; a page is bitmapSubsetLimit(bitmapOr(...), after + 1, limit).
 * Revocation is the hard part there, because bitmaps only grow on merge.
 */

// DOCMETA columns, in the generator's order (script/generator.mjs metadataColumns).
export const metadataColumns = [
  'DID', 'XCOMMENTS', 'XEXTERNALDATASET', 'XIDCPROFILE', 'XPARTITIONID',
  'XWEBFLAG', 'XSTORAGERULE', 'XHASH', 'XPARENT_DOCUMENT_ID',
  'XALGORITHM_OF_TIMESTAMP', 'XDATE_OF_TIMESTAMP', 'XHASH_FOR_TIMESTAMP',
  'XNAZEVDOKUMENTU', 'XPORADOVECISLOVESPISU', 'XTYPDOKUMENTU', 'XDATUMPM',
  'XDATUMVYDANI', 'XDATUMVYKONATELNOSTI', 'XDATUMDORUCENI',
  'XDATUMPOTVRZENIDORUCENI', 'XDS_MESSAGE_ID', 'XBCVEC',
  'XDATUMODEVZDANIDOSPISOVNY', 'XDRUHVEC', 'XPREDMETRIZENI', 'XROCNIK',
  'XSKARTACNIZNAK', 'XNADRIZENYDOKUMENTID', 'XSUBMISSION_CONTENT_ID',
  'XPRIZNAKANPRILOHA', 'XDATUMSKARTACE', 'XNAZEVSOUBORU', 'XGUIDPODANI',
  'XIDRESITELSKEHOTYMU', 'XFILE_MIME_TYPE', 'XFILE_NAME', 'XSUBMISSION_TYPE',
  'XUSER_AD_GUID', 'XUSER_AD_UPN', 'XRECIPIENT_IDENT', 'XRECIPIENT_REF_NUMBER',
  'XSENDER_IDENT', 'XSENDER_REF_NUMBER', 'XANNOTATION', 'XKATEGORIEDOKUMENTU',
  'XDATUMZMYLNENIDOKUMENTU', 'XSTUPENBEZPECOPRAVNENI',
  'XPLNEURCENYSPISOVYZNAK', 'XSPISOVYZNAK', 'XDATUMVYTVORENI',
  'XTYPENTITY', 'XDRUHENTITY', 'XCISLOSENATU', 'XDRUHPODPISU',
  'XPLATNOSTCASOVEHORAZITKAOD', 'XPLATNOSTCASOVEHORAZITKADO',
  'XMETODANORMALIZACEDOKUMENTU', 'XDIGESTALGORITMUS', 'XIDORGANIZACE',
  'XLIBRARYGUID', 'XUCM10_DID', 'XUCM10_DDOCNAME', 'XUCM10_DCOLLECTIONID',
];

// Columns whose generated values are not plain strings, or repeat a lot.
// Everything else is Nullable(String): missing fields stay NULL and the adapter
// omits them on output, matching the generator's `nulls: omit`.
const columnTypes = {
  DID: 'UInt64',
  XROCNIK: 'Nullable(UInt16)',
  // Read and written with date_time_input_format = 'best_effort' and
  // date_time_output_format = 'iso', so values round-trip as 2023-10-13T01:21:02.252Z.
  XDATUMVYTVORENI: 'Nullable(DateTime64(3, \'UTC\'))',
  XTYPDOKUMENTU: 'LowCardinality(Nullable(String))',
  XFILE_MIME_TYPE: 'LowCardinality(Nullable(String))',
  XKATEGORIEDOKUMENTU: 'LowCardinality(Nullable(String))',
  XIDORGANIZACE: 'LowCardinality(Nullable(String))',
  XSPISOVYZNAK: 'LowCardinality(Nullable(String))',
};

export const columnType = column => columnTypes[column] ?? 'Nullable(String)';

// Column names are uppercase in DOCMETA; the table uses them verbatim so a
// JSONEachRow document maps 1:1 (the key is DID here, did in the ACL tables).
const documentColumns = metadataColumns
  .map(column => `  ${column} ${columnType(column)}`)
  .join(',\n');

export const schema = [
  `CREATE TABLE IF NOT EXISTS documents (
${documentColumns},
  version DateTime64(9) DEFAULT now64(9)
) ENGINE = ReplacingMergeTree(version)
ORDER BY DID
-- Pages fetch about 100 scattered DIDs; smaller granules read less per lookup.
-- 8192 is the default. Benchmark both.
SETTINGS index_granularity = 1024`,

  `CREATE TABLE IF NOT EXISTS acl_by_principal (
  principal_type Enum8('user' = 1, 'group' = 2),
  principal_id String,
  did UInt64,
  version DateTime64(9) DEFAULT now64(9),
  is_deleted UInt8 DEFAULT 0
) ENGINE = ReplacingMergeTree(version, is_deleted)
ORDER BY (principal_type, principal_id, did)`,

  `CREATE TABLE IF NOT EXISTS acl_by_document (
  did UInt64,
  principal_type Enum8('user' = 1, 'group' = 2),
  principal_id String,
  version DateTime64(9),
  is_deleted UInt8
) ENGINE = ReplacingMergeTree(version, is_deleted)
ORDER BY (did, principal_type, principal_id)`,

  `CREATE MATERIALIZED VIEW IF NOT EXISTS acl_mv TO acl_by_document AS
SELECT did, principal_type, principal_id, version, is_deleted FROM acl_by_principal`,

  `CREATE TABLE IF NOT EXISTS memberships (
  user_id String,
  group_id String,
  version DateTime64(9) DEFAULT now64(9),
  is_deleted UInt8 DEFAULT 0
) ENGINE = ReplacingMergeTree(version, is_deleted)
ORDER BY (user_id, group_id)`,
];

// Run after importDataset, so benchmarks start from merged parts.
export const optimizeStatements = ['documents', 'acl_by_principal', 'acl_by_document', 'memberships']
  .map(table => `OPTIMIZE TABLE ${table} FINAL`);

// Session settings the adapter passes on every request.
export const clickhouseSettings = {
  date_time_input_format: 'best_effort',
  date_time_output_format: 'iso',
  output_format_json_quote_64bit_integers: 1,
};
