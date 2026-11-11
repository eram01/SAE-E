/**
 * ClickHouse adapter: columnar, append-only store, fan-out on read (group
 * grants are resolved at query time).
 * Driver: @clickhouse/client (loaded lazily, so other adapters run without it),
 *         used for the schema and the bulk import. Per-request queries go over
 *         plain keep-alive HTTP instead (see `createHttpQueries`): the driver
 *         starts every request with `await sleep(0)`, a setTimeout that waits for
 *         the next timer tick, which is 15.6 ms on Windows and ~1 ms on Linux.
 * Config: CLICKHOUSE_URL (default: database sare_bench of the Compose service,
 *         built from CLICKHOUSE_USER, CLICKHOUSE_PASSWORD, CLICKHOUSE_HTTP_PORT as
 *         in .env; use .../sare_test for contract tests), CLICKHOUSE_MAX_CONNECTIONS
 *         (default 20), CLICKHOUSE_RESET=1 lets importDataset replace existing
 *         data (contract tests only).
 *
 * Schema:
 *   documents(DID UInt64, <DOCMETA columns>, version)     ORDER BY DID
 *   acl_by_principal(principal_type, principal_id, did, version, is_deleted)
 *     ORDER BY (principal_type, principal_id, did)          -- the inverted index
 *   acl_by_document(same columns)                          -- a document's ACL,
 *     ORDER BY (did, principal_type, principal_id)          -- filled by acl_mv
 *   memberships(user_id, group_id, version, is_deleted)    ORDER BY (user_id, group_id)
 *
 * Why these shapes:
 * - DID is a UInt64, so numeric order is the API order and `did > after` is a
 *   primary-key range. JSON output quotes 64-bit integers, so DIDs come back as
 *   strings without conversion.
 * - ClickHouse 25.3 has no in-place UPDATE, so every mutable table is a
 *   ReplacingMergeTree. A change or a new grant is an INSERT of a newer row; a
 *   revocation inserts a row with is_deleted = 1. Background merges drop old
 *   versions eventually; until then reads use FINAL, so a revocation is visible
 *   to the next search. The cost of FINAL is one thing to benchmark;
 *   importDataset ends with OPTIMIZE ... FINAL so runs start merged.
 * - Versions of changed rows are max(now64(9), newest version of the key + 1 ns),
 *   computed by the server in the same INSERT. The clock alone is not enough: if
 *   it steps back (it can under Docker Desktop / WSL 2), a re-added grant would
 *   get an older version than its tombstone and stay hidden. Equal versions
 *   resolve to the last inserted row. Two writers changing the same key at the
 *   same moment can still compute the same version; the later insert then wins.
 * - acl_by_document is a second sort order of the same grants. A projection
 *   cannot replace it, because FINAL queries ignore projections. The
 *   materialized view copies every block inserted into acl_by_principal, so the
 *   adapter writes grants to one table only.
 * - Columns are typed where the generated values are not plain strings, or
 *   repeat a lot (LowCardinality); the rest are Nullable(String). NULLs are
 *   omitted on output, matching the generator's `nulls: omit`.
 * - No PARTITION BY yet. At 1.4 B rows, partitioning by intDiv(did, 100000000)
 *   would bound part and merge sizes; measure at 100 M.
 *
 * User search, two round trips: the user's groups, then one query with a
 * UNION ALL branch per principal (the user and each group). Each branch reads
 * at most `limit` DIDs in key order, so a page costs O(principals x limit)
 * index entries even for a group granted on millions of documents. The
 * branches are merged, deduplicated and cut to one page, and only that page's
 * metadata is read. A single `principal_id IN (...) ORDER BY did LIMIT n` would
 * read every grant of every principal instead, because the result is not in key
 * order across principals.
 *
 * Variant to try later: AggregatingMergeTree with groupBitmapState(did) per
 * principal; a page is bitmapSubsetLimit(bitmapOr(...), after + 1, limit).
 * Revocation is the hard part there, because bitmaps only grow on merge.
 */
import http from 'node:http';
import { Readable } from 'node:stream';
import { readDataset } from '../dataset.mjs';
import { badRequest, conflict } from '../errors.mjs';

const maxUInt64 = 18446744073709551615n;

// DIDs above the UInt64 range cannot exist in the table.
const storable = did => BigInt(did) <= maxUInt64;

// DOCMETA columns, in the generator's order (script/generator.mjs metadataColumns).
const metadataColumns = [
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
const knownColumns = new Set(metadataColumns);

const columnTypes = {
  DID: 'UInt64',
  XROCNIK: 'Nullable(UInt16)',
  // Round-trips as 2023-10-13T01:21:02.252Z with the settings below.
  XDATUMVYTVORENI: "Nullable(DateTime64(3, 'UTC'))",
  XTYPDOKUMENTU: 'LowCardinality(Nullable(String))',
  XFILE_MIME_TYPE: 'LowCardinality(Nullable(String))',
  XKATEGORIEDOKUMENTU: 'LowCardinality(Nullable(String))',
  XIDORGANIZACE: 'LowCardinality(Nullable(String))',
  XSPISOVYZNAK: 'LowCardinality(Nullable(String))',
};

const tables = ['documents', 'acl_by_principal', 'acl_by_document', 'memberships'];

const schemaSql = [
  `CREATE TABLE IF NOT EXISTS documents (
    ${metadataColumns.map(column => `${column} ${columnTypes[column] ?? 'Nullable(String)'}`).join(',\n    ')},
    version DateTime64(9) DEFAULT now64(9)
  ) ENGINE = ReplacingMergeTree(version)
  ORDER BY DID
  -- A page reads about \`limit\` scattered DIDs; smaller granules read less per
  -- lookup than the default 8192. Benchmark both.
  SETTINGS index_granularity = 1024`,

  `CREATE TABLE IF NOT EXISTS acl_by_principal (
    principal_type Enum8('user' = 1, 'group' = 2),
    principal_id String,
    did UInt64,
    version DateTime64(9) DEFAULT now64(9),
    is_deleted UInt8 DEFAULT 0
  ) ENGINE = ReplacingMergeTree(version, is_deleted)
  ORDER BY (principal_type, principal_id, did)
  -- A page reads ~limit grants per principal; ClickHouse reads whole granules,
  -- so 1024 instead of 8192 halves the rows a heavy-user search reads
  -- (-23 % time at 1 M documents) at no measurable storage cost.
  SETTINGS index_granularity = 1024`,

  `CREATE TABLE IF NOT EXISTS acl_by_document (
    did UInt64,
    principal_type Enum8('user' = 1, 'group' = 2),
    principal_id String,
    version DateTime64(9),
    is_deleted UInt8
  ) ENGINE = ReplacingMergeTree(version, is_deleted)
  ORDER BY (did, principal_type, principal_id)
  SETTINGS index_granularity = 1024`,

  `CREATE MATERIALIZED VIEW IF NOT EXISTS acl_mv TO acl_by_document AS
  SELECT did, principal_type, principal_id, version, is_deleted FROM acl_by_principal`,

  `CREATE TABLE IF NOT EXISTS memberships (
    user_id String,
    group_id String,
    version DateTime64(9) DEFAULT now64(9),
    is_deleted UInt8 DEFAULT 0
  ) ENGINE = ReplacingMergeTree(version, is_deleted)
  ORDER BY (user_id, group_id)
  SETTINGS index_granularity = 1024`,
];

// Sent with every request.
const clickhouseSettings = {
  date_time_input_format: 'best_effort',
  date_time_output_format: 'iso',
  output_format_json_quote_64bit_integers: 1,
  // Keeps long imports and OPTIMIZE from looking idle to the HTTP connection.
  send_progress_in_http_headers: 1,
  http_headers_progress_interval_ms: '110000',
};

// Server errors caused by a value that does not fit its column.
const invalidValue = /CANNOT_PARSE|CANNOT_READ|INCORRECT_DATA|TYPE_MISMATCH|CANNOT_CONVERT|VALUE_IS_OUT_OF_RANGE/;

// Same variables and defaults as compose.yaml / .env.example.
export function connectionOptions(config) {
  const { CLICKHOUSE_USER = 'sare', CLICKHOUSE_PASSWORD = 'sare', CLICKHOUSE_HTTP_PORT = '8123' } = config;
  const url = new URL(config.CLICKHOUSE_URL ?? `http://localhost:${CLICKHOUSE_HTTP_PORT}/sare_bench`);
  return {
    url: url.origin,
    username: decodeURIComponent(url.username) || CLICKHOUSE_USER,
    password: decodeURIComponent(url.password) || CLICKHOUSE_PASSWORD,
    database: url.pathname.slice(1) || 'sare_bench',
  };
}

// Columns to select for page.fields; DID always comes first.
function selectList(fields) {
  const columns = fields === '*' ? metadataColumns : ['DID', ...fields.filter(field => knownColumns.has(field))];
  return [...new Set(columns)].map(column => `\`${column}\``).join(', ');
}

const allColumns = selectList('*');

function omitNulls(row) {
  for (const key of Object.keys(row)) if (row[key] === null) delete row[key];
  return row;
}

function checkColumns(document) {
  const unknown = Object.keys(document).filter(key => !knownColumns.has(key));
  if (unknown.length) throw badRequest(`Unknown document field(s): ${unknown.join(', ')}`);
}

// Version for a new row of a key: later than every existing row of that key,
// even if the server clock went back. max() of no rows is 1970-01-01.
const nextVersion = (table, condition) =>
  `greatest(now64(9), (SELECT max(version) FROM ${table} WHERE ${condition}) + toIntervalNanosecond(1))`;

const insertGrantSql = `INSERT INTO acl_by_principal (principal_type, principal_id, did, version, is_deleted)
  SELECT {type:String}, {id:String}, {did:UInt64},
    ${nextVersion('acl_by_principal', 'principal_type = {type:String} AND principal_id = {id:String} AND did = {did:UInt64}')},
    {deleted:UInt8}`;

const insertMembershipsSql = `INSERT INTO memberships (user_id, group_id, version, is_deleted)
  SELECT {user:String}, change.1, ${nextVersion('memberships', 'user_id = {user:String}')}, change.2
  FROM (SELECT arrayJoin(arrayZip({groups:Array(String)}, {deleted:Array(UInt8)})) AS change)`;

// Returned as UTC text, which JSONEachRow parses back exactly (nanoseconds included).
const documentVersionSql = `SELECT concat(replaceOne(toString(v, 'UTC'), ' ', 'T'), 'Z') AS version
  FROM (SELECT ${nextVersion('documents', 'DID = {did:UInt64}')} AS v)`;

// Value of a {name:Type} query parameter, escaped as @clickhouse/client does.
function formatParam(value, quoted = false) {
  if (Array.isArray(value)) return `[${value.map(item => formatParam(item, true)).join(',')}]`;
  if (typeof value !== 'string') return String(value);
  const escaped = value.replace(/[\t\n\r'\\]/g, char => ({ '\t': '\\t', '\n': '\\n', '\r': '\\r', "'": "\\'", '\\': '\\\\' })[char]);
  return quoted ? `'${escaped}'` : escaped;
}

// Queries and small inserts over keep-alive HTTP, one write per request and no
// timers on the request path. Errors are parsed like the driver's, so error.type
// (e.g. CANNOT_PARSE_INPUT_ASSERTION_FAILED) stays available.
function createHttpQueries({ url, username, password, database }, maxConnections, parseError) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: maxConnections, noDelay: true });
  const target = new URL(url);
  const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  // wait_end_of_query: the server buffers the (small) response, so an error is
  // always reported with an error status instead of inside a 200 response.
  // max_threads / max_block_size: these queries read about `limit` rows per
  // principal. With the defaults (one thread per core, 65,536-row blocks)
  // ClickHouse reads ahead in big blocks on every thread before LIMIT stops it:
  // 237 k rows for the first 100 grants of the largest group, 5 k with these
  // values (12.4 -> 2.3 ms). One thread per query also suits many concurrent
  // small queries better than every query claiming every core.
  const settings = { ...clickhouseSettings, wait_end_of_query: 1, max_threads: 1, max_block_size: 1024 };
  delete settings.send_progress_in_http_headers;
  delete settings.http_headers_progress_interval_ms;

  function send(sql, params = {}, body = sql) {
    const search = new URLSearchParams({ database, ...settings });
    if (body !== sql) search.set('query', sql);
    for (const [name, value] of Object.entries(params)) search.set(`param_${name}`, formatParam(value));
    return new Promise((resolve, reject) => {
      const request = http.request({
        host: target.hostname, port: target.port || 80, method: 'POST', path: `/?${search}`, agent,
        headers: { Authorization: authorization, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body) },
      }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (response.statusCode === 200) resolve(text);
          else reject(parseError(text) ?? new Error(`ClickHouse HTTP ${response.statusCode}: ${text}`));
        });
        response.on('error', reject);
      });
      request.setTimeout(60000, () => request.destroy(new Error('ClickHouse request timed out after 60 s')));
      request.on('error', reject);
      request.end(body);
    });
  }

  return {
    async select(sql, params) {
      const text = await send(`${sql}\nFORMAT JSONEachRow`, params);
      return text ? text.trimEnd().split('\n').map(line => JSON.parse(line)) : [];
    },
    async command(sql, params) {
      await send(sql, params);
    },
    async insert(table, rows) {
      await send(`INSERT INTO ${table} FORMAT JSONEachRow`, {}, rows.map(row => JSON.stringify(row)).join('\n'));
    },
    close: () => agent.destroy(),
  };
}

async function* mapRecords(records, map) {
  for await (const record of records) yield map(record);
}

export function createClickhouseAdapter(config = {}) {
  const options = connectionOptions(config);
  const maxConnections = Number(config.CLICKHOUSE_MAX_CONNECTIONS ?? 20);
  const reset = ['1', 'true'].includes(config.CLICKHOUSE_RESET);
  let client; // driver: schema and bulk import
  let queries; // keep-alive HTTP: everything per request

  const select = (sql, params) => queries.select(sql, params);
  const insert = (table, rows) => queries.insert(table, rows);

  async function documentExists(did) {
    const rows = await select('SELECT 1 FROM documents FINAL WHERE DID = {did:UInt64} LIMIT 1', { did });
    return rows.length > 0;
  }

  async function insertDocument(document) {
    try {
      await insert('documents', [document]);
    } catch (error) {
      if (invalidValue.test(error.type ?? '')) throw badRequest(`Invalid document: ${error.message}`);
      throw error;
    }
  }

  // Rows for bulk loads of new documents, where no earlier version can exist.
  const grantRow = (did, type, principalId) => ({ principal_type: type, principal_id: principalId, did });

  // Grant changes on existing documents get a version after any earlier row.
  const writeGrant = (did, type, principalId, deleted) =>
    queries.command(insertGrantSql, { did, type, id: principalId, deleted });

  async function findPage(principals, { limit, after, fields }) {
    if (after !== null && !storable(after)) return [];
    const params = { limit, ...(after !== null && { after }) };
    const range = after === null ? '' : ' AND did > {after:UInt64}';
    const branches = principals.map(([type, id], i) => {
      params[`p${i}`] = id;
      return `(SELECT did FROM acl_by_principal FINAL
        WHERE principal_type = '${type}' AND principal_id = {p${i}:String}${range}
        ORDER BY did LIMIT {limit:UInt32})`;
    });
    const rows = await select(`
      SELECT ${selectList(fields)} FROM documents FINAL
      WHERE DID IN (
        SELECT DISTINCT did FROM (${branches.join('\n        UNION ALL\n        ')})
        ORDER BY did LIMIT {limit:UInt32})
      ORDER BY DID`, params);
    return rows.map(omitNulls);
  }

  return {
    name: 'clickhouse',

    async init() {
      const { createClient, parseError } = await import('@clickhouse/client');
      queries = createHttpQueries(options, maxConnections, parseError);
      client = createClient({
        ...options,
        max_open_connections: maxConnections,
        // Bulk import and OPTIMIZE can run for a long time.
        request_timeout: 60 * 60 * 1000,
        clickhouse_settings: clickhouseSettings,
      });
      for (const query of schemaSql) await client.command({ query });
    },

    async close() {
      queries?.close();
      await client?.close();
    },

    async importDataset(directory) {
      const [{ used }] = await select(`SELECT sum(total_rows) > 0 AS used FROM system.tables
        WHERE database = currentDatabase() AND name IN ('documents', 'acl_by_principal', 'memberships')`);
      if (used && !reset) throw new Error('importDataset needs an empty database (CLICKHOUSE_RESET=1 replaces the data)');
      // Recreated rather than truncated, so a reset also applies schema changes.
      if (reset) {
        for (const table of ['acl_mv', ...tables]) await client.command({ query: `DROP TABLE IF EXISTS ${table} SYNC` });
        for (const query of schemaSql) await client.command({ query });
      }

      // One streaming INSERT per table through the driver; the server forms large blocks itself.
      const stream = (name, map) => Readable.from(mapRecords(readDataset(directory, name), map));
      const bulkInsert = (table, values) => client.insert({ table, values, format: 'JSONEachRow' });
      await Promise.all([
        bulkInsert('documents', stream('documents', document => document)),
        bulkInsert('acl_by_principal', stream('acl', grant => grantRow(grant.document_id, grant.principal_type, grant.principal_id))),
        bulkInsert('memberships', stream('memberships', ({ user_id, group_id }) => ({ user_id, group_id }))),
      ]);
      // Benchmarks start from merged parts, where FINAL is cheapest.
      for (const table of tables) await client.command({ query: `OPTIMIZE TABLE ${table} FINAL` });
    },

    async getDocument(did) {
      if (!storable(did)) return null;
      const [row] = await select(`SELECT ${allColumns} FROM documents FINAL WHERE DID = {did:UInt64}`, { did });
      return row ? omitNulls(row) : null;
    },

    // Not atomic: two concurrent creates of one DID can both pass the check, and
    // the later row then replaces the earlier one. ClickHouse has no unique keys.
    async createDocument(document, grants) {
      if (!storable(document.DID)) throw badRequest('DID is out of range');
      checkColumns(document);
      if (await documentExists(document.DID)) throw conflict(`Document ${document.DID} already exists`);
      await insertDocument(document);
      if (grants.length) {
        await insert('acl_by_principal', grants.map(grant => grantRow(document.DID, grant.principal_type, grant.principal_id)));
      }
      return document;
    },

    // Writes a new version of the whole row; FINAL returns the newest one.
    async updateDocument(did, changes) {
      checkColumns(changes);
      const current = await this.getDocument(did);
      if (!current) return null;
      const document = { ...current, ...changes, DID: did };
      const [{ version }] = await select(documentVersionSql, { did });
      await insertDocument({ ...document, version });
      return omitNulls(document);
    },

    async getAcl(did) {
      if (!storable(did)) return null;
      const [exists, rows] = await Promise.all([
        documentExists(did),
        select(`SELECT principal_type, principal_id FROM acl_by_document FINAL
          WHERE did = {did:UInt64} ORDER BY principal_type, principal_id`, { did }),
      ]);
      return exists ? rows.map(row => ({ ...row, permission: 'read' })) : null;
    },

    async addGrant(did, grant) {
      if (!storable(did) || !await documentExists(did)) return false;
      await writeGrant(did, grant.principal_type, grant.principal_id, 0);
      return true;
    },

    async removeGrant(did, type, principalId) {
      if (!storable(did)) return false;
      const rows = await select(`SELECT 1 FROM acl_by_document FINAL
        WHERE did = {did:UInt64} AND principal_type = {type:String} AND principal_id = {id:String} LIMIT 1`,
      { did, type, id: principalId });
      if (!rows.length) return false;
      await writeGrant(did, type, principalId, 1);
      return true;
    },

    async getMemberships(userId) {
      const rows = await select(
        'SELECT group_id FROM memberships FINAL WHERE user_id = {user:String} ORDER BY group_id', { user: userId });
      return rows.map(row => row.group_id);
    },

    // Inserts only the difference: tombstones for removed groups, rows for added ones.
    async setMemberships(userId, groupIds) {
      const before = new Set(await this.getMemberships(userId));
      const after = new Set(groupIds);
      const removed = [...before].filter(group => !after.has(group));
      const added = [...after].filter(group => !before.has(group));
      if (!removed.length && !added.length) return;
      await queries.command(insertMembershipsSql, {
        user: userId,
        groups: [...removed, ...added],
        deleted: [...removed.map(() => 1), ...added.map(() => 0)],
      });
    },

    async findDocumentsForUser(userId, page) {
      const groups = await this.getMemberships(userId);
      return findPage([['user', userId], ...groups.map(group => ['group', group])], page);
    },

    async findDocumentsForGroup(groupId, page) {
      return findPage([['group', groupId]], page);
    },
  };
}
