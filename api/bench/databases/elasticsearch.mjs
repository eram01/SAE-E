// Benchmark hooks for the Elasticsearch adapter. Benchmark data goes to the
// sare_bench_documents and sare_bench_memberships indices, separate from the
// sare_test_* indices the contract tests use. Statistics are read over plain
// HTTP, so no driver is needed here. opensearch.mjs reuses these hooks.

export const adapters = ['elasticsearch'];

export const service = 'elasticsearch';

export const importInApi = false;

export function namespace() {
  return 'sare_bench';
}

function baseUrl() {
  return (process.env.ES_URL ?? `http://localhost:${process.env.ES_PORT ?? 9200}`).replace(/\/$/, '');
}

// ES_INDEX is always the benchmark prefix, so an ES_INDEX left at sare_test
// cannot redirect the run. ES_RESET only follows --reset.
export function env(adapter, { namespace: prefix, reset }) {
  return { ES_URL: baseUrl(), ES_INDEX: prefix, ES_RESET: reset ? '1' : undefined };
}

async function get(path) {
  const response = await fetch(`${baseUrl()}${path}`);
  if (!response.ok) throw new Error(`GET ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

// Primary store size per index (one copy, no replicas), read after the import
// has refreshed and force-merged the documents index.
export async function storage(adapter, prefix) {
  const stats = await get(`/${prefix}_*/_stats/store,docs`);
  const tables = Object.entries(stats.indices ?? {})
    .map(([index, value]) => ({
      table: index,
      bytes: value.primaries.store.size_in_bytes,
      rows: value.primaries.docs.count,
    }))
    .sort((a, b) => a.table.localeCompare(b.table));
  return {
    method: '_stats store.size_in_bytes of primaries (exact, Lucene segments incl. doc values and inverted index)',
    total_bytes: tables.reduce((sum, table) => sum + table.bytes, 0),
    tables,
  };
}

export async function info(engine = 'Elasticsearch') {
  const root = await get('/');
  const nodes = await get('/_nodes/jvm,settings');
  const node = Object.values(nodes.nodes ?? {})[0];
  return {
    engine,
    version: root.version?.number,
    distribution: root.version?.distribution ?? 'elasticsearch',
    heap_max_bytes: node?.jvm?.mem?.heap_max_in_bytes ?? null,
    refresh: process.env.ES_REFRESH ?? 'wait_for',
  };
}
