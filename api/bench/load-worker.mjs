// Worker thread for S10: runs its share of search clients until the deadline,
// so generating load does not saturate the runner's own CPU core.
import { parentPort, workerData } from 'node:worker_threads';
import { request } from './http.mjs';

const { base, paths, clients, offset, deadline } = workerData;
const api = { base };
const samples = [];
const errors = [];
await Promise.all(Array.from({ length: clients }, async (_, client) => {
  for (let i = 0; Date.now() < deadline; i++) {
    try {
      const { app_ms, wall_ms } = await request(api, paths[(offset + client + i) % paths.length]);
      samples.push({ app_ms, wall_ms });
    } catch (error) {
      errors.push(error.message);
    }
  }
}));
parentPort.postMessage({ samples, errors });
