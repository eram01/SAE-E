/**
 * PostgreSQL adapters: relational baseline in two variants.
 *   postgres               fan-out on read: group grants are resolved at query time
 *   postgres-fanout-write  hybrid fan-out on write: direct grants and grants of small
 *                          groups are precomputed per user, large groups stay on read
 * Driver: pg, pg-copy-streams (loaded lazily, so other adapters run without them).
 * Config: PG_URL (default: database sare_bench of the Compose service, built from
 *         PG_USER, PG_PASSWORD, PG_PORT as in .env; see docker/postgres/README.md),
 *         PG_SCHEMA (default public / fanout_write, so both variants fit one database),
 *         PG_POOL_SIZE (default 20), PG_PARTITIONS (hash partitions of acl and
 *         user_documents, default 16, 0 = none), PG_FANOUT_MAX_MEMBERS (largest group
 *         that is precomputed, default 50), PG_RESET=1 lets importDataset replace
 *         existing data (contract tests only).
 *
 * Schema:
 *   documents(did bigint primary key, doc jsonb)        -- whole DOCMETA record
 *   acl(principal_key text, did bigint)                  -- 'user:u..' / 'group:g..'
 *     primary key (principal_key, did)                   -- the inverted index, hash-partitioned
 *     unique (did, principal_key)                        -- a document's ACL
 *   memberships(user_id text, group_id text, primary key (user_id, group_id))
 * fanout-write adds:
 *   fanout_groups(group_id text primary key)             -- groups precomputed into user_documents
 *   user_documents(user_id text, did bigint)             -- direct + fanout-group access,
 *     primary key (user_id, did)                         -- hash-partitioned by user_id
 *
 * User search reads at most `limit` DIDs from each source (each principal key,
 * or user_documents plus each non-fanout group) and merges them, so a page
 * costs O(sources x limit) index entries even for a group granted on millions
 * of documents. The page's DIDs are then joined to documents.
 */
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { batches, readDataset } from '../dataset.mjs';
import { badRequest, conflict } from '../errors.mjs';
import { principalKey, project } from '../ids.mjs';

const maxBigint = 9223372036854775807n;

// DIDs above the bigint range cannot exist in the table.
const storable = did => BigInt(did) <= maxBigint;

function tablesSql(partitions, fanoutWrite) {
  const partitioned = column => partitions > 0 ? ` PARTITION BY HASH (${column})` : '';
  const statements = [
    'CREATE TABLE IF NOT EXISTS documents (did bigint NOT NULL, doc jsonb NOT NULL)',
    `CREATE TABLE IF NOT EXISTS acl (principal_key text NOT NULL, did bigint NOT NULL)${partitioned('principal_key')}`,
    'CREATE TABLE IF NOT EXISTS memberships (user_id text NOT NULL, group_id text NOT NULL)',
  ];
  const partitionedTables = ['acl'];
  if (fanoutWrite) {
    statements.push(
      'CREATE TABLE IF NOT EXISTS fanout_groups (group_id text NOT NULL)',
      `CREATE TABLE IF NOT EXISTS user_documents (user_id text NOT NULL, did bigint NOT NULL)${partitioned('user_id')}`);
    partitionedTables.push('user_documents');
  }
  for (const table of partitionedTables) {
    for (let i = 0; i < partitions; i++) {
      statements.push(`CREATE TABLE IF NOT EXISTS ${table}_p${i} PARTITION OF ${table} FOR VALUES WITH (MODULUS ${partitions}, REMAINDER ${i})`);
    }
  }
  return statements;
}

// Created after bulk loading, which is much faster than maintaining them row by row.
const baseIndexesSql = [
  'ALTER TABLE documents ADD CONSTRAINT documents_pkey PRIMARY KEY (did)',
  'ALTER TABLE acl ADD CONSTRAINT acl_pkey PRIMARY KEY (principal_key, did)',
  'CREATE UNIQUE INDEX acl_did ON acl (did, principal_key)',
  'ALTER TABLE memberships ADD CONSTRAINT memberships_pkey PRIMARY KEY (user_id, group_id)',
];
// fanout_groups is filled with plain INSERTs, so its key also comes after the load.
const fanoutIndexesSql = [
  'ALTER TABLE fanout_groups ADD CONSTRAINT fanout_groups_pkey PRIMARY KEY (group_id)',
  'ALTER TABLE user_documents ADD CONSTRAINT user_documents_pkey PRIMARY KEY (user_id, did)',
];

// candidates: DIDs > $2 in ascending order, at most $3 from each source.
const pageSql = candidates => `
  WITH page AS (
    SELECT DISTINCT did FROM (${candidates}) candidates
    ORDER BY did LIMIT $3
  )
  SELECT d.doc FROM page JOIN documents d USING (did) ORDER BY page.did`;

const keyCandidates = key => `
  SELECT did FROM acl WHERE principal_key = ${key} AND did > $2 ORDER BY did LIMIT $3`;

const userPageSql = pageSql(`
  SELECT a.did FROM (
    SELECT 'user:' || $1::text AS key
    UNION ALL
    SELECT 'group:' || group_id FROM memberships WHERE user_id = $1
  ) keys CROSS JOIN LATERAL (${keyCandidates('keys.key')}) a`);

const fanoutUserPageSql = pageSql(`
  (SELECT did FROM user_documents WHERE user_id = $1 AND did > $2 ORDER BY did LIMIT $3)
  UNION ALL
  SELECT a.did FROM memberships m CROSS JOIN LATERAL (${keyCandidates("'group:' || m.group_id")}) a
  WHERE m.user_id = $1 AND NOT EXISTS (SELECT 1 FROM fanout_groups f WHERE f.group_id = m.group_id)`);

const groupPageSql = pageSql(keyCandidates("'group:' || $1::text"));

// user_documents rows that grants of document(s) `did` imply ($1 is a DID array).
const fanoutRowsSql = `
  SELECT substr(principal_key, 6) AS user_id, did FROM acl
  WHERE did = ANY($1::bigint[]) AND principal_key LIKE 'user:%'
  UNION
  SELECT m.user_id, a.did FROM acl a
  JOIN fanout_groups f ON a.principal_key = 'group:' || f.group_id
  JOIN memberships m ON m.group_id = f.group_id
  WHERE a.did = ANY($1::bigint[])`;

// True while `user` may still read `did` through a precomputed path.
const hasFanoutPath = (user, did) => `(
  EXISTS (SELECT 1 FROM acl WHERE did = ${did} AND principal_key = 'user:' || ${user})
  OR EXISTS (SELECT 1 FROM memberships m JOIN fanout_groups f USING (group_id)
             JOIN acl a ON a.did = ${did} AND a.principal_key = 'group:' || m.group_id
             WHERE m.user_id = ${user}))`;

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

function nonNegativeInteger(config, name, fallback) {
  const value = Number(config[name] ?? fallback);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}

export function createPostgresAdapter(config = {}, variant = 'fanout-read') {
  const fanoutWrite = variant === 'fanout-write';
  const url = config.PG_URL ?? connectionUrl(config, 'sare_bench');
  const schema = config.PG_SCHEMA ?? (fanoutWrite ? 'fanout_write' : 'public');
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('PG_SCHEMA must be a lower-case SQL identifier');
  const partitions = nonNegativeInteger(config, 'PG_PARTITIONS', 16);
  const maxMembers = nonNegativeInteger(config, 'PG_FANOUT_MAX_MEMBERS', 50);
  const reset = ['1', 'true'].includes(config.PG_RESET);
  const tables = fanoutWrite
    ? 'documents, acl, memberships, fanout_groups, user_documents'
    : 'documents, acl, memberships';
  let pool, copyFrom;

  // Named statements are prepared once per connection, so repeated requests
  // skip parsing and, after a few runs, planning (~2 ms with 16 partitions).
  const query = (name, text, values, client = pool) => client.query({ name, text, values });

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

  // Adds the user_documents rows implied by the current grants of `did`.
  async function fanOutDocument(client, did) {
    if (!fanoutWrite) return;
    await query('fanout-document',
      `INSERT INTO user_documents (user_id, did) ${fanoutRowsSql} ON CONFLICT DO NOTHING`, [[did]], client);
  }

  return {
    name: fanoutWrite ? 'postgres-fanout-write' : 'postgres',

    async init() {
      const { default: pg } = await import('pg');
      ({ from: copyFrom } = await import('pg-copy-streams'));
      pool = new pg.Pool({
        connectionString: url,
        max: Number(config.PG_POOL_SIZE ?? 20),
        options: `-c search_path=${schema}`,
      });
      await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
      const { rows } = await pool.query("SELECT to_regclass('documents') IS NOT NULL AS exists");
      if (!rows[0].exists) {
        await transaction(async client => {
          const indexes = fanoutWrite ? [...baseIndexesSql, ...fanoutIndexesSql] : baseIndexesSql;
          for (const sql of [...tablesSql(partitions, fanoutWrite), ...indexes]) await client.query(sql);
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
        await client.query(`DROP TABLE IF EXISTS ${tables}`);
        for (const sql of tablesSql(partitions, fanoutWrite)) await client.query(sql);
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
      await Promise.all(baseIndexesSql.map(sql => pool.query(sql)));
      if (fanoutWrite) {
        // Groups up to maxMembers are precomputed. Large groups would multiply
        // their grants by thousands of members (the org-wide group alone by
        // every user), so they stay fan-out on read. The choice is made here
        // and kept; groups first seen later are resolved on read.
        await pool.query(`INSERT INTO fanout_groups
          SELECT group_id FROM memberships GROUP BY group_id HAVING count(*) <= $1`, [maxMembers]);
        await pool.query(`INSERT INTO user_documents (user_id, did)
          SELECT substr(principal_key, 6), did FROM acl WHERE principal_key LIKE 'user:%'
          UNION
          SELECT m.user_id, a.did FROM fanout_groups f
          JOIN memberships m USING (group_id)
          JOIN acl a ON a.principal_key = 'group:' || f.group_id`);
        await Promise.all(fanoutIndexesSql.map(sql => pool.query(sql)));
      }
      // VACUUM also sets the visibility map, so searches are index-only scans without heap fetches.
      await pool.query(`VACUUM (ANALYZE) ${tables}`);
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
        await fanOutDocument(client, document.DID);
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
      const key = principalKey(grant.principal_type, grant.principal_id);
      const sql = `WITH document AS (SELECT did FROM documents WHERE did = $1),
        inserted AS (INSERT INTO acl (principal_key, did) SELECT $2, did FROM document ON CONFLICT DO NOTHING)
        SELECT count(*)::int AS found FROM document`;
      if (!fanoutWrite) return (await query('add-grant', sql, [did, key])).rows[0].found > 0;
      return transaction(async client => {
        const { rows } = await query('add-grant', sql, [did, key], client);
        if (rows[0].found) await fanOutDocument(client, did);
        return rows[0].found > 0;
      });
    },

    async removeGrant(did, type, principalId) {
      if (!storable(did)) return false;
      const key = principalKey(type, principalId);
      const sql = 'DELETE FROM acl WHERE principal_key = $1 AND did = $2';
      if (!fanoutWrite) return (await query('remove-grant', sql, [key, did])).rowCount > 0;
      return transaction(async client => {
        if (!(await query('remove-grant', sql, [key, did], client)).rowCount) return false;
        // Only the grantee (or the members of a precomputed group) can lose
        // access, and only if no other precomputed path to the document is left.
        await query('unfan-grant',
          `DELETE FROM user_documents ud
           WHERE ud.did = $1 AND ud.user_id IN (
             SELECT $2::text WHERE $3::text = 'user'
             UNION ALL
             SELECT m.user_id FROM memberships m JOIN fanout_groups f USING (group_id)
             WHERE $3::text = 'group' AND m.group_id = $2)
           AND NOT ${hasFanoutPath('ud.user_id', '$1')}`, [did, principalId, type], client);
        return true;
      });
    },

    async getMemberships(userId) {
      const { rows } = await query('get-memberships',
        'SELECT group_id FROM memberships WHERE user_id = $1 ORDER BY group_id', [userId]);
      return rows.map(row => row.group_id);
    },

    async setMemberships(userId, groupIds) {
      await transaction(async client => {
        const { rows: previous } = await client.query(
          'DELETE FROM memberships WHERE user_id = $1 RETURNING group_id', [userId]);
        await client.query(
          'INSERT INTO memberships (user_id, group_id) SELECT $1, unnest($2::text[])', [userId, groupIds]);
        if (!fanoutWrite) return;
        // Only the difference touches user_documents; non-fanout groups are read-time anyway.
        const before = new Set(previous.map(row => row.group_id));
        const after = new Set(groupIds);
        const added = groupIds.filter(group => !before.has(group));
        const removed = [...before].filter(group => !after.has(group));
        await client.query(
          `INSERT INTO user_documents (user_id, did)
           SELECT $1, a.did FROM fanout_groups f JOIN acl a ON a.principal_key = 'group:' || f.group_id
           WHERE f.group_id = ANY($2::text[])
           ON CONFLICT DO NOTHING`, [userId, added]);
        await client.query(
          `DELETE FROM user_documents ud
           WHERE ud.user_id = $1 AND ud.did IN (
             SELECT a.did FROM fanout_groups f JOIN acl a ON a.principal_key = 'group:' || f.group_id
             WHERE f.group_id = ANY($2::text[]))
           AND NOT ${hasFanoutPath('$1', 'ud.did')}`, [userId, removed]);
      });
    },

    async findDocumentsForUser(userId, page) {
      return fanoutWrite
        ? findPage('fanout-user-page', fanoutUserPageSql, userId, page)
        : findPage('user-page', userPageSql, userId, page);
    },

    async findDocumentsForGroup(groupId, page) {
      return findPage('group-page', groupPageSql, groupId, page);
    },
  };
}
