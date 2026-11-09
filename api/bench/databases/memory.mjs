// Benchmark hooks for the in-memory reference adapter. It loads the dataset
// when the API starts, so it has no import step, no storage and no container.
// Copy this file as the starting point for a database (see api/bench/README.md).

// Adapter names (ADAPTER values) these hooks cover.
export const adapters = ['memory'];

// Docker Compose service restarted for cold-cache runs; null skips them.
export const service = null;

// true: the API loads the dataset itself and its startup time counts as import.
export const importInApi = true;

// Namespace (schema, keyspace, index prefix) the benchmark data goes to.
export function namespace() {
  return null;
}

// Extra environment for `npm run import` and the API process.
export function env(adapter, { dataset }) {
  return { DATASET: dataset };
}

// Size of the imported data; total_bytes null when it cannot be measured.
export async function storage() {
  return { method: 'not applicable (in-memory)', total_bytes: null, tables: [] };
}

// Database version and settings worth recording with the results.
export async function info() {
  return { engine: 'in-memory reference adapter' };
}
