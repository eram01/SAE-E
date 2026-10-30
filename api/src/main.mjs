// Starts the REST API. Environment:
//   ADAPTER  memory | postgres | postgres-fanout-write | cassandra | elasticsearch | clickhouse (default memory)
//   PORT     HTTP port (default 3000)
//   DATASET  generator output to load on start (memory adapter only)
import { createAdapter } from './adapters/index.mjs';
import { readManifest } from './dataset.mjs';
import { createApiServer } from './server.mjs';

const adapter = await createAdapter(process.env.ADAPTER ?? 'memory');
if (adapter.name === 'memory' && process.env.DATASET) {
  await readManifest(process.env.DATASET);
  console.log(`Loading ${process.env.DATASET} into memory...`);
  await adapter.importDataset(process.env.DATASET);
}

const port = Number(process.env.PORT ?? 3000);
const server = createApiServer(adapter).listen(port, () => {
  console.log(`API (${adapter.name} adapter) listening on http://localhost:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(() => adapter.close()));
}
