// Starts the REST API as a child process and times requests against it.
// Every measurement goes through the API, so all adapters are measured the same way.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { summarizeLatencies } from './metrics.mjs';

async function freePort() {
  const server = createServer();
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const { port } = server.address();
  await new Promise((resolvePromise, reject) => server.close(error => error ? reject(error) : resolvePromise()));
  return port;
}

// Resolves once /health answers; startup time includes loading data for the memory adapter.
export async function startApi(apiDir, env, timeoutMs = 600000) {
  const port = await freePort();
  const child = spawn(process.execPath, ['src/main.mjs'], {
    cwd: apiDir,
    env: { ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', text => { logs = `${logs}${text}`.slice(-8000); });
  }
  let exit;
  const exited = new Promise(resolvePromise => child.once('exit', (code, signal) => {
    exit = { code, signal };
    resolvePromise(exit);
  }));
  const base = `http://127.0.0.1:${port}`;
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    if (exit) throw new Error(`API exited before starting (${JSON.stringify(exit)}):\n${logs}`);
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return { child, base, exited, startup_seconds: (performance.now() - started) / 1000 };
    } catch {}
    await delay(250);
  }
  child.kill();
  throw new Error(`API did not become healthy:\n${logs}`);
}

// On Windows a signal ends only the primary process, so the worker tree is killed explicitly.
export async function stopApi(api) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(api.child.pid), '/T', '/F'], { stdio: 'ignore' });
  else api.child.kill('SIGTERM');
  const result = await Promise.race([api.exited, delay(5000).then(() => null)]);
  if (!result) {
    api.child.kill('SIGKILL');
    await api.exited;
  }
}

// Throws on non-2xx responses; callers that tolerate failures (load tests) catch it.
export async function request(api, path, method = 'GET', body) {
  const started = performance.now();
  const response = await fetch(`${api.base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const wallMs = performance.now() - started;
  if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${text.slice(0, 500)}`);
  const timing = response.headers.get('server-timing')?.match(/app;dur=([\d.]+)/);
  if (!timing) throw new Error(`Missing Server-Timing header from ${method} ${path}`);
  return { app_ms: Number(timing[1]), wall_ms: wallMs, body: text ? JSON.parse(text) : null };
}

// Latency summary of successful samples; null when there are none.
export function summarize(samples) {
  if (!samples.length) return null;
  const wallTotal = samples.reduce((sum, sample) => sum + sample.wall_ms, 0);
  return {
    requests: samples.length,
    server_timing_ms: summarizeLatencies(samples.map(sample => sample.app_ms)),
    client_wall_ms: summarizeLatencies(samples.map(sample => sample.wall_ms)),
    sequential_throughput_rps: Number((samples.length * 1000 / wallTotal).toFixed(2)),
  };
}
