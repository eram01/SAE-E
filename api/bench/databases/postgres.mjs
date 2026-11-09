// Benchmark hooks for both PostgreSQL variants. Each variant is imported into
// its own schema in sare_bench, separate from `public` and from sare_test.
import { connectionUrl } from '../../src/adapters/postgres.mjs';

export const adapters = ['postgres', 'postgres-fanout-write'];

export const service = 'postgres';

export const importInApi = false;

const schemas = { postgres: 'bench_read', 'postgres-fanout-write': 'bench_fanout_write' };

export function namespace(adapter) {
  return schemas[adapter];
}

// PG_RESET only affects the variant's own schema.
export function env(adapter, { namespace: schema, reset }) {
  return { PG_SCHEMA: schema, PG_RESET: reset ? '1' : undefined };
}

async function withPool(work) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: process.env.PG_URL ?? connectionUrl(process.env, 'sare_bench') });
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

// Exact on-disk size per table including indexes and TOAST; partitions are
// summed into their parent table.
export async function storage(adapter, schema) {
  return withPool(async pool => {
    const { rows } = await pool.query(`SELECT COALESCE(parent.relname, c.relname) AS table,
      sum(pg_total_relation_size(c.oid))::text AS bytes
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_inherits i ON i.inhrelid = c.oid
      LEFT JOIN pg_class parent ON parent.oid = i.inhparent
      WHERE n.nspname = $1 AND c.relkind = 'r'
      GROUP BY COALESCE(parent.relname, c.relname)
      ORDER BY 1`, [schema]);
    const tables = rows.map(row => ({ table: row.table, bytes: Number(row.bytes) }));
    return {
      method: 'pg_total_relation_size (exact, tables + indexes + TOAST)',
      total_bytes: tables.reduce((sum, table) => sum + table.bytes, 0),
      tables,
    };
  });
}

export async function info() {
  return withPool(async pool => {
    const { rows } = await pool.query(`SELECT
      current_setting('server_version') AS version,
      current_setting('shared_buffers') AS shared_buffers,
      current_setting('effective_cache_size') AS effective_cache_size,
      current_setting('work_mem') AS work_mem,
      current_setting('max_connections') AS max_connections`);
    return { engine: 'PostgreSQL', ...rows[0], pool_size: Number(process.env.PG_POOL_SIZE ?? 20) };
  });
}
