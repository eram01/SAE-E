// Starts the REST API. Environment:
//   ADAPTER  memory | postgres | postgres-fanout-write | cassandra | elasticsearch | clickhouse (default memory)
//   PORT     HTTP port (default 3000)
//   DATASET  generator output to load on start (memory adapter only)
//   API_WORKERS  processes sharing the port (default 1). One Node.js process
//            tops out at one CPU core, which caps throughput under load. Each
//            worker has its own adapter, so the memory adapter needs 1.
import cluster from 'node:cluster';
import { createAdapter } from './adapters/index.mjs';
import { readManifest } from './dataset.mjs';
import { createApiServer } from './server.mjs';

const workers = Number(process.env.API_WORKERS ?? 1);
if (!Number.isInteger(workers) || workers < 1) throw new Error('API_WORKERS must be a positive integer');

if (workers > 1 && cluster.isPrimary) {
  if ((process.env.ADAPTER ?? 'memory') === 'memory') throw new Error('The memory adapter keeps data per process; use API_WORKERS=1');
  let stopping = false;
  for (let i = 0; i < workers; i++) cluster.fork();
  cluster.on('exit', (worker, code, signal) => {
    if (stopping) return;
    console.error(`API worker ${worker.process.pid} exited (${signal ?? code}); stopping`);
    stopping = true;
    for (const other of Object.values(cluster.workers)) other.kill();
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      stopping = true;
      for (const worker of Object.values(cluster.workers)) worker.kill(signal);
    });
  }
} else {
  await serve();
}

async function serve() {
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
}
