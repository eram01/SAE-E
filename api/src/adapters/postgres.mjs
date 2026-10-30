/**
 * PostgreSQL adapter: relational baseline, fan-out on read.
 * Driver: pg, pg-copy-streams (loaded lazily, so other adapters run without them).
 * Config: PG_URL (default: database sare_bench of the Compose service, built from
 *         PG_USER, PG_PASSWORD, PG_PORT as in .env; see docker/postgres/README.md),
 *         PG_POOL_SIZE (default 20), PG_PARTITIONS (hash partitions of acl, default 16, 0 = none),
 *         PG_RESET=1 lets importDataset replace existing data (contract tests only).
 *
 * Schema:
 *   documents(did bigint primary key, doc jsonb)        -- whole DOCMETA record
 *   acl(principal_key text, did bigint)                  -- 'user:u..' / 'group:g..'
 *     primary key (principal_key, did)                   -- the inverted index, hash-partitioned
 *     unique (did, principal_key)                        -- a document's ACL
 *   memberships(user_id text, group_id text, primary key (user_id, group_id))
 *
 * User search resolves the user's principal keys and reads at most `limit`
 * DIDs per key from the (principal_key, did) index, so a page costs
 * O(keys x limit) index entries even for a group granted on millions of
 * documents. The page's DIDs are then joined to documents.
 */
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { batches, readDataset } from '../dataset.mjs';
import { badRequest, conflict } from '../errors.mjs';
import { principalKey, project } from '../ids.mjs';

const maxBigint = 9223372036854775807n;

// DIDs above the bigint range cannot exist in the table.
const storable = did => BigInt(did) <= maxBigint;

function tablesSql(partitions) {
  const partitioned = partitions > 0 ? ' PARTITION BY HASH (principal_key)' : '';
  const statements = [
    'CREATE TABLE IF NOT EXISTS documents (did bigint NOT NULL, doc jsonb NOT NULL)',
    `CREATE TABLE IF NOT EXISTS acl (principal_key text NOT NULL, did bigint NOT NULL)${partitioned}`,
    'CREATE TABLE IF NOT EXISTS memberships (user_id text NOT NULL, group_id text NOT NULL)',
  ];
  for (let i = 0; i < partitions; i++) {
    statements.push(`CREATE TABLE IF NOT EXISTS acl_p${i} PARTITION OF acl FOR VALUES WITH (MODULUS ${partitions}, REMAINDER ${i})`);
  }
  return statements;
}

// Created after bulk loading, which is much faster than maintaining them row by row.
const indexesSql = [
  'ALTER TABLE documents ADD CONSTRAINT documents_pkey PRIMARY KEY (did)',
  'ALTER TABLE acl ADD CONSTRAINT acl_pkey PRIMARY KEY (principal_key, did)',
  'CREATE UNIQUE INDEX acl_did ON acl (did, principal_key)',
  'ALTER TABLE memberships ADD CONSTRAINT memberships_pkey PRIMARY KEY (user_id, group_id)',
];

// keys: the principal keys to search. Each one contributes at most $3 DIDs.
const pageSql = keys => `
  WITH keys(key) AS (${keys}),
  page AS (
    SELECT DISTINCT a.did
    FROM keys CROSS JOIN LATERAL (
      SELECT did FROM acl WHERE principal_key = keys.key AND did > $2 ORDER BY did LIMIT $3
    ) a
    ORDER BY a.did LIMIT $3
  )
  SELECT d.doc FROM page JOIN documents d USING (did) ORDER BY page.did`;

const userPageSql = pageSql(`
  SELECT 'user:' || $1::text
  UNION ALL
  SELECT 'group:' || group_id FROM memberships WHERE user_id = $1`);
const groupPageSql = pageSql(`SELECT 'group:' || $1::text`);

// COPY text format: backslash is the escape character. JSON.stringify never
// emits raw tabs or newlines, and IDs contain neither.
const copyField = value => value.replaceAll('\\', '\\\\');

// Same variables and defaults as compose.yaml / .env.example.
export function connectionUrl(config, database) {
  const { PG_USER = 'sare', PG_PASSWORD = 'sare', PG_PORT = '5432' } = config;
  return `postgres://${PG_USER}:${PG_PASSWORD}@localhost:${PG_PORT}/${database}`;
}

function grantFromKey(key) {
  const separator = key.indexOf(':');
  return { principal_type: key.slice(0, separator), principal_id: key.slice(separator + 1), permission: 'read' };
}

export function createPostgresAdapter(config = {}) {
  const url = config.PG_URL ?? connectionUrl(config, 'sare_bench');
  const partitions = Number(config.PG_PARTITIONS ?? 16);
  if (!Number.isInteger(partitions) || partitions < 0) throw new Error('PG_PARTITIONS must be a non-negative integer');
  const reset = ['1', 'true'].includes(config.PG_RESET);
  let pool, copyFrom;

  // Named statements are prepared once per connection, so repeated requests
  // skip parsing and, after a few runs, planning (~2 ms with 16 partitions).
  const query = (name, text, values) => pool.query({ name, text, values });

  async function transaction(work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function copy(table, columns, lines) {
    const client = await pool.connect();
    try {
      const stream = client.query(copyFrom(`COPY ${table} (${columns}) FROM STDIN`));
      await pipeline(Readable.from(lines), stream);
    } finally {
      client.release();
    }
  }

  async function* copyLines(directory, name, line) {
    for await (const batch of batches(readDataset(directory, name), 10000)) {
      yield batch.map(line).join('');
    }
  }

  async function findPage(name, sql, id, { limit, after, fields }) {
    if (after !== null && !storable(after)) return [];
    const { rows } = await query(name, sql, [id, after ?? '-1', limit]);
    return rows.map(({ doc }) => project(doc, fields));
  }

  return {
    name: 'postgres',

    async init() {
      const { default: pg } = await import('pg');
      ({ from: copyFrom } = await import('pg-copy-streams'));
      pool = new pg.Pool({ connectionString: url, max: Number(config.PG_POOL_SIZE ?? 20) });
      const { rows } = await pool.query("SELECT to_regclass('documents') IS NOT NULL AS exists");
      if (!rows[0].exists) {
        await transaction(async client => {
          for (const sql of [...tablesSql(partitions), ...indexesSql]) await client.query(sql);
        });
      }
    },

    async close() {
      await pool?.end();
    },

    async importDataset(directory) {
      const { rows } = await pool.query(`SELECT
        EXISTS (SELECT 1 FROM documents) OR EXISTS (SELECT 1 FROM acl) OR EXISTS (SELECT 1 FROM memberships) AS used`);
      if (rows[0].used && !reset) throw new Error('importDataset needs an empty database (PG_RESET=1 replaces the data)');
      // The tables are empty (or PG_RESET allows discarding them), so recreating
      // them without indexes loses nothing.
      await transaction(async client => {
        await client.query('DROP TABLE documents, acl, memberships');
        for (const sql of tablesSql(partitions)) await client.query(sql);
      });
      await Promise.all([
        copy('documents', 'did, doc', copyLines(directory, 'documents',
          document => `${document.DID}\t${copyField(JSON.stringify(document))}\n`)),
        copy('acl', 'principal_key, did', copyLines(directory, 'acl',
          grant => `${copyField(principalKey(grant.principal_type, grant.principal_id))}\t${grant.document_id}\n`)),
        copy('memberships', 'user_id, group_id', copyLines(directory, 'memberships',
          ({ user_id, group_id }) => `${copyField(user_id)}\t${copyField(group_id)}\n`)),
      ]);
      // Each index build runs on its own connection; PostgreSQL parallelises them further.
      await Promise.all(indexesSql.map(sql => pool.query(sql)));
      // VACUUM also sets the visibility map, so searches are index-only scans without heap fetches.
      await pool.query('VACUUM (ANALYZE) documents, acl, memberships');
    },

    async getDocument(did) {
      if (!storable(did)) return null;
      const { rows } = await query('get-document', 'SELECT doc FROM documents WHERE did = $1', [did]);
      return rows[0]?.doc ?? null;
    },

    async createDocument(document, grants) {
      if (!storable(document.DID)) throw badRequest('DID is out of range');
      return transaction(async client => {
        const inserted = await client.query(
          'INSERT INTO documents (did, doc) VALUES ($1, $2) ON CONFLICT DO NOTHING', [document.DID, document]);
        if (!inserted.rowCount) throw conflict(`Document ${document.DID} already exists`);
        await client.query(
          'INSERT INTO acl (principal_key, did) SELECT DISTINCT unnest($2::text[]), $1::bigint ON CONFLICT DO NOTHING',
          [document.DID, grants.map(grant => principalKey(grant.principal_type, grant.principal_id))]);
        return document;
      });
    },

    async updateDocument(did, changes) {
      if (!storable(did)) return null;
      const { rows } = await query('update-document',
        `UPDATE documents SET doc = doc || $2::jsonb || jsonb_build_object('DID', $1::text)
         WHERE did = $1 RETURNING doc`, [did, changes]);
      return rows[0]?.doc ?? null;
    },

    async getAcl(did) {
      if (!storable(did)) return null;
      const { rows } = await query('get-acl',
        `SELECT array(SELECT principal_key FROM acl WHERE did = $1 ORDER BY principal_key) AS keys
         FROM documents WHERE did = $1`, [did]);
      return rows[0]?.keys.map(grantFromKey) ?? null;
    },

    async addGrant(did, grant) {
      if (!storable(did)) return false;
      const { rows } = await query('add-grant',
        `WITH document AS (SELECT did FROM documents WHERE did = $1),
         inserted AS (INSERT INTO acl (principal_key, did) SELECT $2, did FROM document ON CONFLICT DO NOTHING)
         SELECT count(*)::int AS found FROM document`,
        [did, principalKey(grant.principal_type, grant.principal_id)]);
      return rows[0].found > 0;
    },

    async removeGrant(did, type, principalId) {
      if (!storable(did)) return false;
      const { rowCount } = await query('remove-grant',
        'DELETE FROM acl WHERE principal_key = $1 AND did = $2', [principalKey(type, principalId), did]);
      return rowCount > 0;
    },

    async getMemberships(userId) {
      const { rows } = await query('get-memberships',
        'SELECT group_id FROM memberships WHERE user_id = $1 ORDER BY group_id', [userId]);
      return rows.map(row => row.group_id);
    },

    async setMemberships(userId, groupIds) {
      await transaction(async client => {
        await client.query('DELETE FROM memberships WHERE user_id = $1', [userId]);
        await client.query(
          'INSERT INTO memberships (user_id, group_id) SELECT $1, unnest($2::text[])', [userId, groupIds]);
      });
    },

    async findDocumentsForUser(userId, page) {
      return findPage('user-page', userPageSql, userId, page);
    },

    async findDocumentsForGroup(groupId, page) {
      return findPage('group-page', groupPageSql, groupId, page);
    },
  };
}
