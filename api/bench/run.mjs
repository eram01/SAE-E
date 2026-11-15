#!/usr/bin/env node
// Shared benchmark runner: the same scenarios, metrics and result format for
// every database. Database specifics (import namespace, storage size, version)
// live in bench/databases/<database>.mjs. Usage: see api/bench/README.md.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { readManifest } from '../src/dataset.mjs';
import { startApi, stopApi } from './http.mjs';
import {
  measureColdReads, measureConcurrency, measureGrantChanges, measureIngest,
  measureMembershipChanges, measureMetadata, measureReads,
} from './scenarios.mjs';

const benchDir = dirname(fileURLToPath(import.meta.url));
const apiDir = resolve(benchDir, '..');
const repoDir = resolve(apiDir, '..');

const defaults = {
  adapter: null,
  dataset: join(repoDir, 'data', 'benchmark-1m'),
  out: join(repoDir, 'results'),
  runs: 3,
  samples: 30,
  warmup: 5,
  'write-samples': 20,
  'cold-runs': 1,
  concurrency: '10,50,100',
  duration: 10,
  'ingest-seconds': 10,
  'api-workers': 4,
  'client-threads': 4,
};
const flags = ['reset', 'skip-import'];

const usage = `Usage: npm run bench -- --adapter <name>[,<name>...] [options]

  --dataset <dir>        generator output (default ../data/benchmark-1m)
  --out <dir>            results root (default ../results)
  --reset                let the import replace data in the benchmark namespace
  --skip-import          reuse data imported by an earlier run (import time not measured)
  --runs 3 --samples 30 --warmup 5     warm read scenarios S1-S6
  --write-samples 20     samples per operation in S7, S8, S11
  --cold-runs 1          restarts of the database container for cold reads (0 = off)
  --concurrency 10,50,100 --duration 10   S10 client counts and seconds per level
  --ingest-seconds 10    S9 duration
  --api-workers 4        API processes (one Node.js process saturates at one core)
  --client-threads 4     threads generating the S10 search load`;

function optionsFrom(args) {
  const options = { ...defaults, reset: false, 'skip-import': false };
  for (let i = 0; i < args.length; i++) {
    const key = args[i].replace(/^--/, '');
    if (flags.includes(key)) {
      options[key] = true;
      continue;
    }
    if (!args[i].startsWith('--') || !Object.hasOwn(defaults, key)) throw new Error(`Unknown option: ${args[i]}\n\n${usage}`);
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${args[i - 1]}`);
    if (['dataset', 'out'].includes(key)) options[key] = resolve(value);
    else if (['adapter', 'concurrency'].includes(key)) options[key] = value;
    else {
      if (!/^\d+$/.test(value)) throw new Error(`--${key} must be a non-negative integer`);
      options[key] = Number(value);
    }
  }
  if (!options.adapter) throw new Error(`--adapter is required\n\n${usage}`);
  options.adapters = options.adapter.split(',').filter(Boolean);
  options.levels = options.concurrency.split(',').map(Number);
  if (options.levels.some(level => !Number.isInteger(level) || level < 1)) throw new Error('--concurrency must list positive integers');
  for (const key of ['runs', 'samples', 'write-samples', 'api-workers', 'client-threads']) {
    if (options[key] < 1) throw new Error(`--${key} must be at least 1`);
  }
  return options;
}

// Every bench/databases/*.mjs file declares which adapters it covers.
async function loadHooks(adapterNames) {
  const directory = join(benchDir, 'databases');
  const modules = [];
  for (const file of (await readdir(directory)).filter(name => name.endsWith('.mjs')).sort()) {
    modules.push({ database: basename(file, '.mjs'), file: join(directory, file), hooks: await import(pathToFileURL(join(directory, file))) });
  }
  const matched = adapterNames.map(adapter => {
    const module = modules.find(candidate => candidate.hooks.adapters.includes(adapter));
    if (!module) throw new Error(`No bench/databases/*.mjs declares adapter "${adapter}"`);
    return module;
  });
  if (new Set(matched.map(module => module.database)).size > 1) {
    throw new Error('One run benchmarks one database; run the others separately and compare with npm run bench:compare');
  }
  return matched[0];
}

function run(args, cwd = repoDir, env = process.env) {
  return spawnSync(args[0], args.slice(1), { cwd, env, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
}

// The memory adapter keeps its data inside one process, so it always gets one.
const apiWorkers = (hooks, options) => hooks.importInApi ? 1 : options['api-workers'];

function baseEnv(adapter, hooks, options) {
  const env = {
    ...process.env,
    ADAPTER: adapter,
    API_WORKERS: String(apiWorkers(hooks, options)),
    ...hooks.env(adapter, { namespace: hooks.namespace(adapter), reset: options.reset, dataset: options.dataset }),
  };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return env;
}

function runImport(env, dataset) {
  const started = performance.now();
  const result = spawnSync(process.execPath, ['src/import.mjs', dataset], { cwd: apiDir, env, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error('Import failed. If the namespace already holds data, rerun with --reset (replace it) or --skip-import (reuse it).');
  }
  return Number(((performance.now() - started) / 1000).toFixed(3));
}

// Limits and image of the running container, read from Docker rather than assumed.
function container(service) {
  if (!service) return null;
  const id = run(['docker', 'compose', 'ps', '-q', service]).stdout?.trim();
  if (!id) throw new Error(`Docker Compose service "${service}" is not running (docker compose --profile ${service} up -d)`);
  const inspect = run(['docker', 'inspect', id]);
  const [details] = JSON.parse(inspect.stdout);
  return {
    id,
    service,
    image: details.Config.Image,
    cpus: details.HostConfig.NanoCpus ? details.HostConfig.NanoCpus / 1e9 : null,
    memory_bytes: details.HostConfig.Memory || null,
  };
}

async function restartDatabase(service) {
  const restarted = run(['docker', 'compose', 'restart', service]);
  if (restarted.status !== 0) throw new Error(`docker compose restart ${service} failed:\n${restarted.stderr}`);
  const { id } = container(service);
  for (let attempt = 0; attempt < 360; attempt++) {
    const status = run(['docker', 'inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', id]).stdout.trim();
    if (status === 'healthy' || status === 'running') return;
    await delay(500);
  }
  throw new Error(`${service} did not become healthy after restart`);
}

async function benchmarkAdapter(adapter, hooks, manifest, options) {
  const ns = hooks.namespace(adapter);
  console.log(`\n=== ${adapter}${ns ? ` (${ns})` : ''} ===`);
  const env = baseEnv(adapter, hooks, options);
  let importSeconds = null;
  if (!hooks.importInApi && !options['skip-import']) importSeconds = runImport(env, options.dataset);
  const storage = await hooks.storage(adapter, ns);

  const cold = [];
  if (hooks.service) {
    for (let i = 0; i < options['cold-runs']; i++) {
      console.log(`  cold run ${i + 1}: restarting ${hooks.service}`);
      await restartDatabase(hooks.service);
      const api = await startApi(apiDir, env);
      try {
        cold.push({ run: i + 1, scenarios: await measureColdReads(api, manifest) });
      } finally {
        await stopApi(api);
      }
    }
  }

  const api = await startApi(apiDir, env);
  if (hooks.importInApi) importSeconds = Number(api.startup_seconds.toFixed(3));
  try {
    return {
      adapter,
      namespace: ns,
      import: { seconds: importSeconds, method: hooks.importInApi ? 'loaded at API start' : options['skip-import'] ? 'skipped (--skip-import)' : 'npm run import' },
      storage,
      cold_reads: hooks.service ? cold : null,
      warm_reads: await measureReads(api, manifest, options),
      grant_changes: await measureGrantChanges(api, manifest, options['write-samples']),
      membership_changes: await measureMembershipChanges(api, manifest, options['write-samples']),
      metadata: await measureMetadata(api, manifest, options['write-samples']),
      ingest: await measureIngest(api, options['ingest-seconds']),
      concurrency: await measureConcurrency(api, manifest, options.levels, options.duration, options['client-threads']),
    };
  } finally {
    await stopApi(api);
  }
}

// Line endings are normalized, so a Windows checkout (CRLF) of the same commit
// gets the same hash as a Linux or macOS one (LF).
async function sha256(files) {
  const hash = createHash('sha256');
  for (const file of files) hash.update((await readFile(file, 'utf8')).replaceAll('\r\n', '\n'));
  return hash.digest('hex');
}

async function directoryBytes(directory) {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    bytes += entry.isDirectory() ? await directoryBytes(path) : (await stat(path)).size;
  }
  return bytes;
}

// One CSV row per scenario and operation, for spreadsheets and the report.
function csvRows(result) {
  const rows = [['adapter', 'scenario', 'operation', 'requests', 'p50_ms', 'p95_ms', 'p99_ms', 'mean_ms', 'max_ms', 'throughput_rps', 'errors']];
  const add = (adapter, scenario, operation, summary, metric = 'server_timing_ms', throughput = '', errors = '') => {
    const stats = summary?.[metric];
    rows.push([adapter, scenario, operation, summary?.requests ?? '', stats?.p50_ms ?? '', stats?.p95_ms ?? '', stats?.p99_ms ?? '', stats?.mean_ms ?? '', stats?.max_ms ?? '', throughput, errors]);
  };
  for (const a of result.adapters) {
    for (const read of a.warm_reads) add(a.adapter, read.id, 'warm search', read.combined);
    for (const change of [a.grant_changes, a.membership_changes]) {
      add(a.adapter, change.id, 'add', change.add);
      add(a.adapter, change.id, 'remove', change.remove);
    }
    add(a.adapter, 'S11', 'read', a.metadata.read);
    add(a.adapter, 'S11', 'update', a.metadata.update);
    add(a.adapter, 'S9', 'ingest', a.ingest.latency, 'client_wall_ms', a.ingest.throughput_rps, a.ingest.errors);
    for (const level of a.concurrency.levels) {
      add(a.adapter, 'S10', `${level.clients} clients${level.with_ingest ? ' + ingest' : ''} (wall)`, level.searches.latency, 'client_wall_ms', level.searches.throughput_rps, level.searches.errors);
    }
  }
  return rows.map(row => row.map(value => /[",\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : value).join(',')).join('\n') + '\n';
}

async function main() {
  if (process.argv.includes('--help')) return console.log(usage);
  const envFile = join(repoDir, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const options = optionsFrom(process.argv.slice(2));
  const { database, file, hooks } = await loadHooks(options.adapters);
  const manifest = await readManifest(options.dataset);
  for (const name of ['typical_user', 'heavy_user', 'empty_user', 'org_wide_group', 'largest_regular_group', 'smallest_group']) {
    if (!manifest.benchmark_principals?.[name]) throw new Error(`Dataset manifest is missing benchmark principal ${name}`);
  }
  if (!(manifest.smallest_groups?.length >= 3)) throw new Error('Dataset manifest must list at least three smallest_groups (generator v2)');

  const datasetName = basename(options.dataset);
  const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const runDir = join(options.out, database, datasetName, `run-${timestamp}`);
  const benchFiles = ['metrics.mjs', 'http.mjs', 'scenarios.mjs', 'load-worker.mjs', 'run.mjs'].map(name => join(benchDir, name));
  const git = run(['git', 'rev-parse', 'HEAD']);
  const dirty = run(['git', 'status', '--porcelain']);
  const result = {
    schema_version: 2,
    complete: false,
    generated_at: new Date().toISOString(),
    database,
    runner: {
      git_commit: git.status === 0 ? git.stdout.trim() : null,
      working_tree_dirty: dirty.status === 0 && Boolean(dirty.stdout.trim()),
      runner_sha256: await sha256(benchFiles),
      hooks_sha256: await sha256([file]),
    },
    dataset: {
      name: datasetName,
      bytes: await directoryBytes(options.dataset),
      generator_sha256: await sha256([join(repoDir, 'script', 'generator.mjs')]),
      generator_version: manifest.generator_version,
      configuration: manifest.configuration,
      records: Object.fromEntries(Object.entries(manifest.datasets).map(([name, entry]) => [name, entry.records])),
    },
    options: {
      runs: options.runs, samples: options.samples, warmup: options.warmup,
      write_samples: options['write-samples'], cold_runs: hooks.service ? options['cold-runs'] : 0,
      concurrency: options.levels, concurrency_seconds: options.duration, ingest_seconds: options['ingest-seconds'],
      api_workers: apiWorkers(hooks, options),
      client_threads: options['client-threads'],
      reset: options.reset, skip_import: options['skip-import'],
    },
    environment: {
      platform: `${os.platform()} ${os.release()}`,
      architecture: os.arch(),
      cpu_model: os.cpus()[0]?.model ?? null,
      logical_cpus: os.cpus().length,
      host_memory_bytes: os.totalmem(),
      node: process.version,
      container: container(hooks.service),
      database: await hooks.info(),
    },
    metrics: {
      server_timing_ms: 'Server-Timing app duration measured inside the API (adapter + database)',
      client_wall_ms: 'request round trip measured by the runner',
      visible_ms: 'from sending the change until search reflects it',
      cold_reads: 'first request per scenario after restarting the database container and the API',
    },
    adapters: [],
    not_measured: [
      'cold OS page cache (only the database process is restarted)',
      'database-only query time (all times include the API)',
      'separate API and database machines',
    ],
  };
  await mkdir(runDir, { recursive: true });
  await copyFile(join(options.dataset, 'manifest.json'), join(runDir, 'manifest.json'));
  const save = () => writeFile(join(runDir, 'results.json'), `${JSON.stringify(result, null, 2)}\n`);

  // Saved after every adapter, so a long run that fails later keeps its results.
  for (const adapter of options.adapters) {
    result.adapters.push(await benchmarkAdapter(adapter, hooks, manifest, options));
    await save();
  }
  result.complete = true;
  await save();
  await writeFile(join(runDir, 'summary.csv'), csvRows(result));
  console.log(`\nResults: ${runDir}`);
}

main().catch(error => {
  console.error(`Benchmark failed: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
