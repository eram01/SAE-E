// Benchmark hooks for the ClickHouse adapter. Benchmark data goes to the
// sare_bench database (created by docker/clickhouse/init), separate from
// sare_test, which the contract tests use.
import { connectionOptions } from '../../src/adapters/clickhouse.mjs';

export const adapters = ['clickhouse'];

export const service = 'clickhouse';

export const importInApi = false;

export function namespace() {
  return 'sare_bench';
}

// Host and credentials come from CLICKHOUSE_URL or the .env variables, but the
// database is always the benchmark namespace, so a CLICKHOUSE_URL left pointing
// at sare_test cannot redirect the run. CLICKHOUSE_RESET only follows --reset.
function benchmarkUrl(database) {
  const { url, username, password } = connectionOptions(process.env);
  const target = new URL(url);
  target.username = encodeURIComponent(username);
  target.password = encodeURIComponent(password);
  target.pathname = `/${database}`;
  return target.href;
}

export function env(adapter, { namespace: database, reset }) {
  return { CLICKHOUSE_URL: benchmarkUrl(database), CLICKHOUSE_RESET: reset ? '1' : undefined };
}

// The driver is loaded lazily: the runner imports every hooks file, so other
// databases' runs must not need @clickhouse/client.
async function withClient(database, work) {
  const { createClient } = await import('@clickhouse/client');
  const client = createClient({ ...connectionOptions({ ...process.env, CLICKHOUSE_URL: benchmarkUrl(database) }) });
  const select = async (query, params = {}) =>
    (await client.query({ query, query_params: params, format: 'JSONEachRow' })).json();
  try {
    return await work(select);
  } finally {
    await client.close();
  }
}

// Exact compressed size of the active parts. The runner calls this right after
// the import, which ends with OPTIMIZE ... FINAL, so old row versions are gone.
// acl_by_document is the second sort order of the grants (filled by acl_mv) and
// is counted, as indexes are for the other databases.
export async function storage(adapter, database) {
  return withClient(database, async select => {
    const rows = await select(`SELECT table, sum(bytes_on_disk) AS bytes, sum(data_uncompressed_bytes) AS uncompressed_bytes,
        sum(rows) AS rows, count() AS parts
      FROM system.parts WHERE active AND database = {database:String}
      GROUP BY table ORDER BY table`, { database });
    const tables = rows.map(row => ({
      table: row.table,
      bytes: Number(row.bytes),
      uncompressed_bytes: Number(row.uncompressed_bytes),
      rows: Number(row.rows),
      parts: Number(row.parts),
    }));
    return {
      method: 'system.parts bytes_on_disk (exact, compressed active parts incl. primary index and marks)',
      total_bytes: tables.reduce((sum, table) => sum + table.bytes, 0),
      tables,
    };
  });
}

export async function info() {
  return withClient(namespace(), async select => {
    const [server] = await select(`SELECT version() AS version,
      (SELECT value FROM system.server_settings WHERE name = 'max_server_memory_usage') AS max_server_memory_usage,
      (SELECT value FROM system.server_settings WHERE name = 'max_server_memory_usage_to_ram_ratio') AS max_server_memory_usage_to_ram_ratio,
      (SELECT value FROM system.server_settings WHERE name = 'mark_cache_size') AS mark_cache_size,
      (SELECT value FROM system.server_settings WHERE name = 'uncompressed_cache_size') AS uncompressed_cache_size,
      getSetting('max_threads') AS max_threads,
      getSetting('use_query_cache') AS use_query_cache`);
    return {
      engine: 'ClickHouse',
      ...server,
      max_open_connections: Number(process.env.CLICKHOUSE_MAX_CONNECTIONS ?? 20),
    };
  });
}
