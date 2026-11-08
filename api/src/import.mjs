// Bulk-loads a generator dataset into the database behind ADAPTER.
// Usage: ADAPTER=postgres node src/import.mjs ../data/benchmark-1m
import { createAdapter } from './adapters/index.mjs';
import { readManifest } from './dataset.mjs';

const directory = process.argv[2];
if (!directory) {
  console.error('Usage: ADAPTER=<name> node src/import.mjs <dataset-directory>');
  process.exit(1);
}

const manifest = await readManifest(directory);
const adapter = await createAdapter(process.env.ADAPTER ?? 'memory');
console.log(`adapter: ${adapter.name}`)
const started = performance.now();
try {
  await adapter.importDataset(directory);
} finally {
  await adapter.close();
}
const seconds = (performance.now() - started) / 1000;
const documents = manifest.datasets.documents.records;
console.log(`Imported ${documents.toLocaleString()} documents into ${adapter.name} in ${seconds.toFixed(1)} s`);
