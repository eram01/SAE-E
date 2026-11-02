#!/usr/bin/env node
// Repeatable PostgreSQL comparison for the scenarios documented in
// docker/postgres/README.md. Run from api/ with `npm run bench:postgres`.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { summarizeLatencies } from './metrics.mjs';
import { connectionUrl } from '../src/adapters/postgres.mjs';
import { readManifest } from '../src/dataset.mjs';

const apiDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = resolve(apiDir, '..');
const defaults = {
  dataset: join(repoDir, 'data', 'benchmark-1m'),
  out: join(repoDir, 'results', 'postgres', 'benchmark-1m'),
  runs: 3,
  samples: 30,
  warmup: 5,
  'write-samples': 5,
};
const variants = [
  { name: 'postgres', schema: 'bench_read' },
  { name: 'postgres-fanout-write', schema: 'bench_fanout_write' },
];

function optionsFrom(args) {
  const options = { ...defaults, reset: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--reset') {
      options.reset = true;
      continue;
    }
    const key = arg.replace(/^--/, '');
    if (!arg.startsWith('--') || !Object.hasOwn(defaults, key)) throw new Error(`Unknown option: ${arg}`);
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (key === 'dataset' || key === 'out') options[key] = resolve(value);
    else {
      if (!/^\d+$/.test(value)) throw new Error(`${arg} must be a non-negative integer`);
      options[key] = Number(value);
      const minimum = key === 'warmup' ? 0 : 1;
      if (!Number.isSafeInteger(options[key]) || options[key] < minimum) {
        throw new Error(`${arg} must be a safe integer >= ${minimum}`);
      }
    }
  }
  return options;
}

function command(args, cwd = repoDir, env = process.env) {
  const result = spawnSync(args[0], args.slice(1), {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return result;
}

function runImport(variant, schema, dataset, reset) {
  const env = { ...process.env, ADAPTER: variant, PG_SCHEMA: schema };
  if (reset) env.PG_RESET = '1';
  else delete env.PG_RESET;
  const started = performance.now();
  const result = command([process.execPath, 'src/import.mjs', dataset], apiDir, env);
  const seconds = (performance.now() - started) / 1000;
  if (result.error || result.status !== 0) {
    throw new Error(`Import failed for ${variant}/${schema}:\n${result.stderr || result.error?.message || result.status}`);
  }
  process.stdout.write(result.stdout);
  return Number(seconds.toFixed(3));
}

async function databaseSnapshot(schema) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: process.env.PG_URL ?? connectionUrl(process.env, 'sare_bench') });
  try {
    const { rows: settings } = await pool.query(`SELECT
      current_setting('server_version') AS version,
      current_setting('shared_buffers') AS shared_buffers,
      current_setting('work_mem') AS work_mem,
      current_setting('effective_cache_size') AS effective_cache_size,
      current_setting('max_connections') AS max_connections`);
    const { rows: tables } = await pool.query(`SELECT COALESCE(parent.relname, c.relname) AS table,
      sum(pg_total_relation_size(c.oid))::text AS bytes
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_inherits i ON i.inhrelid = c.oid
      LEFT JOIN pg_class parent ON parent.oid = i.inhparent
      WHERE n.nspname = $1 AND c.relkind = 'r'
      GROUP BY COALESCE(parent.relname, c.relname)
      ORDER BY 1`, [schema]);
    const parsedTables = tables.map(table => ({ table: table.table, bytes: Number(table.bytes) }));
    return {
      postgres: settings[0],
      schema,
      tables: parsedTables,
      total_bytes: parsedTables.reduce((sum, table) => sum + table.bytes, 0),
    };
  } finally {
    await pool.end();
  }
}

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

async function startApi(variant, schema) {
  const port = await freePort();
  const env = { ...process.env, ADAPTER: variant, PG_SCHEMA: schema, PORT: String(port) };
  delete env.DATASET;
  const child = spawn(process.execPath, ['src/main.mjs'], {
    cwd: apiDir,
    env,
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
  for (let attempt = 0; attempt < 120; attempt++) {
    if (exit) throw new Error(`API exited before starting (${JSON.stringify(exit)}):\n${logs}`);
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return { child, base, exited, logs: () => logs };
    } catch {}
    await delay(250);
  }
  child.kill();
  throw new Error(`API did not become healthy:\n${logs}`);
}

async function stopApi(api) {
  api.child.kill('SIGTERM');
  const result = await Promise.race([api.exited, delay(5000).then(() => null)]);
  if (!result) {
    api.child.kill('SIGKILL');
    await api.exited;
  }
}

async function request(api, path, method = 'GET', body) {
  const started = performance.now();
  const response = await fetch(`${api.base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const wallMs = performance.now() - started;
  const timing = response.headers.get('server-timing')?.match(/app;dur=([\d.]+)/);
  if (!timing) throw new Error(`Missing Server-Timing header from ${method} ${path}`);
  const value = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${text}`);
  return { app_ms: Number(timing[1]), wall_ms: wallMs, body: value };
}

function summarize(samples) {
  const app = summarizeLatencies(samples.map(sample => sample.app_ms));
  const wall = summarizeLatencies(samples.map(sample => sample.wall_ms));
  return {
    requests: samples.length,
    server_timing_ms: app,
    client_wall_ms: wall,
    sequential_throughput_rps: Number((samples.length * 1000 / samples.reduce((s, x) => s + x.wall_ms, 0)).toFixed(2)),
  };
}

async function measureReads(api, manifest, { runs, samples, warmup }) {
  const ids = manifest.benchmark_principals;
  const cases = [
    { id: 'S1', name: 'typical user, first page', path: `/users/${ids.typical_user}/documents?limit=100` },
    { id: 'S2', name: 'heavy user, first page', path: `/users/${ids.heavy_user}/documents?limit=100` },
    // A generated empty user is temporarily placed only in the org-wide group.
    { id: 'S3', name: 'user with access dominated by org-wide group', path: `/users/${ids.empty_user}/documents?limit=100`, temporaryMembership: [ids.org_wide_group] },
    { id: 'S4', name: 'empty user, no access', path: `/users/${ids.empty_user}/documents?limit=100` },
    { id: 'S5', name: 'heavy user, after=900000', path: `/users/${ids.heavy_user}/documents?limit=100&after=900000` },
    { id: 'S6a', name: 'org-wide group', path: `/groups/${ids.org_wide_group}/documents?limit=100` },
    { id: 'S6b', name: 'largest regular group', path: `/groups/${ids.largest_regular_group}/documents?limit=100` },
  ];
  const results = [];
  for (const scenario of cases) {
    const all = [];
    const runResults = [];
    for (let run = 1; run <= runs; run++) {
      if (scenario.temporaryMembership) {
        await request(api, `/users/${ids.empty_user}/groups`, 'PUT', { group_ids: scenario.temporaryMembership });
      }
      try {
        for (let i = 0; i < warmup; i++) await request(api, scenario.path);
        const current = [];
        for (let i = 0; i < samples; i++) {
          const result = await request(api, scenario.path);
          if (!Array.isArray(result.body?.items)) throw new Error(`${scenario.id} did not return an items array`);
          current.push(result);
        }
        all.push(...current);
        runResults.push({ run, ...summarize(current) });
      } finally {
        if (scenario.temporaryMembership) {
          await request(api, `/users/${ids.empty_user}/groups`, 'PUT', { group_ids: [] });
        }
      }
    }
    const result = { id: scenario.id, scenario: scenario.name, runs: runResults, combined: summarize(all) };
    results.push(result);
    console.log(`${scenario.id}: ${scenario.name} — p50 ${result.combined.server_timing_ms.p50_ms} ms, p95 ${result.combined.server_timing_ms.p95_ms} ms`);
  }
  return results;
}

async function findUntouchedDocument(pool, schema, principalKey) {
  const { rows } = await pool.query(`SELECT d.did::text AS did FROM "${schema}".documents d
    WHERE NOT EXISTS (SELECT 1 FROM "${schema}".acl a WHERE a.did = d.did AND a.principal_key = $1)
    ORDER BY d.did DESC LIMIT 1`, [principalKey]);
  if (!rows[0]) throw new Error(`No document without grant ${principalKey} found for S7`);
  return rows[0].did;
}

async function findSmallGroupsAndUniqueDocument(pool, schema, manifest) {
  const groupIds = manifest.smallest_groups.slice(0, 3).map(entry => entry.group_id);
  const keys = groupIds.map(id => `group:${id}`);
  for (const key of keys) {
    const { rows } = await pool.query(`SELECT a.did::text AS did
      FROM "${schema}".acl a
      WHERE a.principal_key = $1
        AND NOT EXISTS (SELECT 1 FROM "${schema}".acl other
                        WHERE other.did = a.did AND other.principal_key = ANY($2::text[]))
      ORDER BY a.did LIMIT 1`, [key, keys.filter(candidate => candidate !== key)]);
    if (rows[0]) {
      return {
        group_ids: groupIds,
        group_id_with_unique_document: key.slice('group:'.length),
        document_id: rows[0].did,
      };
    }
  }
  throw new Error('Could not find three small groups with a document unique to one group for S8');
}

async function searchContains(api, path, did) {
  const result = await request(api, path);
  return result.body.items.some(document => document.DID === did);
}

async function measureWrites(api, pool, schema, manifest, writeSamples) {
  const ids = manifest.benchmark_principals;
  const group = ids.smallest_group;
  const grantDid = await findUntouchedDocument(pool, schema, `group:${group}`);
  const pageAfter = (BigInt(grantDid) - 1n).toString();
  const groupPage = `/groups/${group}/documents?fields=DID&limit=100&after=${pageAfter}`;
  const addSamples = [];
  const removeSamples = [];
  const visibilitySamples = [];
  for (let i = 0; i < writeSamples; i++) {
    const started = performance.now();
    const added = await request(api, `/documents/${grantDid}/acl`, 'POST', { principal_type: 'group', principal_id: group });
    addSamples.push(added);
    if (!await searchContains(api, groupPage, grantDid)) throw new Error(`S7 grant was not visible in search (${schema})`);
    visibilitySamples.push(performance.now() - started);

    const removedStarted = performance.now();
    const removed = await request(api, `/documents/${grantDid}/acl/group/${group}`, 'DELETE');
    removeSamples.push(removed);
    if (await searchContains(api, groupPage, grantDid)) throw new Error(`S7 removed grant remained visible (${schema})`);
    visibilitySamples.push(performance.now() - removedStarted);
  }

  const membershipScenario = await findSmallGroupsAndUniqueDocument(pool, schema, manifest);
  const { group_ids: groupIds, group_id_with_unique_document: verificationGroup, document_id: membershipDid } = membershipScenario;
  const userPage = `/users/${ids.empty_user}/documents?fields=DID&limit=100&after=${BigInt(membershipDid) - 1n}`;
  const addMemberships = [];
  const removeMemberships = [];
  const membershipVisibility = [];
  for (let i = 0; i < writeSamples; i++) {
    const addedStarted = performance.now();
    const added = await request(api, `/users/${ids.empty_user}/groups`, 'PUT', { group_ids: groupIds });
    addMemberships.push(added);
    if (!groupIds.every(id => added.body.group_ids.includes(id))) throw new Error(`S8 memberships were not saved (${schema})`);
    if (!await searchContains(api, userPage, membershipDid)) throw new Error(`S8 added membership did not grant search access (${schema})`);
    membershipVisibility.push(performance.now() - addedStarted);

    const removedStarted = performance.now();
    removeMemberships.push(await request(api, `/users/${ids.empty_user}/groups`, 'PUT', { group_ids: [] }));
    if (await searchContains(api, userPage, membershipDid)) throw new Error(`S8 removed membership retained access (${schema})`);
    membershipVisibility.push(performance.now() - removedStarted);
  }
  return [
    {
      id: 'S7', scenario: 'add/remove a small-group grant', samples_per_operation: writeSamples,
      add: summarize(addSamples), remove: summarize(removeSamples),
      mutation_to_search_visibility_ms: summarizeLatencies(visibilitySamples),
    },
    {
      id: 'S8', scenario: 'add/remove three group memberships', samples_per_operation: writeSamples,
      test_groups: groupIds,
      visibility_document: membershipDid,
      visibility_via_group: verificationGroup,
      add: summarize(addMemberships), remove: summarize(removeMemberships),
      mutation_to_search_visibility_ms: summarizeLatencies(membershipVisibility),
    },
  ];
}

async function directoryBytes(directory) {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    bytes += entry.isDirectory() ? await directoryBytes(path) : (await stat(path)).size;
  }
  return bytes;
}

async function benchmarkVariant(variant, manifest, options) {
  console.log(`\n=== ${variant.name} (${variant.schema}) ===`);
  const importSeconds = runImport(variant.name, variant.schema, options.dataset, options.reset);
  const storage = await databaseSnapshot(variant.schema);
  const api = await startApi(variant.name, variant.schema);
  try {
    const reads = await measureReads(api, manifest, options);
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: process.env.PG_URL ?? connectionUrl(process.env, 'sare_bench') });
    let writes;
    try {
      writes = await measureWrites(api, pool, variant.schema, manifest, options['write-samples']);
    } finally {
      await pool.end();
    }
    return {
      adapter: variant.name,
      schema: variant.schema,
      import_seconds: importSeconds,
      storage,
      read_scenarios: reads,
      write_scenarios: writes,
    };
  } finally {
    await stopApi(api);
  }
}

async function main() {
  if (process.argv.includes('--help')) {
    console.log('Usage: npm run bench:postgres -- [--dataset path] [--out path] [--runs 3] [--samples 30] [--warmup 5] [--write-samples 5] [--reset]');
    console.log('--reset replaces tables only in bench_read and bench_fanout_write.');
    return;
  }
  const options = optionsFrom(process.argv.slice(2));
  let manifest;
  try {
    manifest = await readManifest(options.dataset);
  } catch (error) {
    throw new Error(`Could not read benchmark dataset at ${options.dataset}: ${error.message}`);
  }
  if (manifest.datasets?.documents?.records !== 1000000) {
    throw new Error('This benchmark profile expects exactly 1,000,000 documents.');
  }
  for (const name of ['typical_user', 'heavy_user', 'empty_user', 'org_wide_group', 'largest_regular_group', 'smallest_group']) {
    if (!manifest.benchmark_principals?.[name]) throw new Error(`Dataset manifest is missing benchmark principal ${name}`);
  }
  if (!Array.isArray(manifest.smallest_groups) || manifest.smallest_groups.length < 3) {
    throw new Error('Dataset manifest must include at least three smallest_groups for S8.');
  }

  const dataBytes = await directoryBytes(options.dataset);
  const generatorPath = join(repoDir, 'script', 'generator.mjs');
  const benchmarkPath = fileURLToPath(import.meta.url);
  const generatorHash = createHash('sha256').update(await readFile(generatorPath)).digest('hex');
  const benchmarkHash = createHash('sha256').update(await readFile(benchmarkPath)).digest('hex');
  const git = command(['git', 'rev-parse', 'HEAD']);
  const gitState = command(['git', 'status', '--porcelain']);
  const shared = {
    dataset: resolve(options.dataset),
    dataset_bytes: dataBytes,
    dataset_manifest: manifest,
    generator_sha256: generatorHash,
    benchmark_sha256: benchmarkHash,
    git_commit: git.status === 0 ? git.stdout.trim() : null,
    working_tree_dirty: gitState.status === 0 && Boolean(gitState.stdout?.trim()),
    runs: options.runs,
    samples_per_read_scenario_per_run: options.samples,
    warmup_requests_per_read_scenario_per_run: options.warmup,
    write_samples_per_operation: options['write-samples'],
    cache_mode: 'warm; each read scenario has warmup requests before measured requests',
    api_metric: 'Server-Timing app duration; client wall time also recorded',
  };

  const results = [];
  for (const variant of variants) results.push(await benchmarkVariant(variant, manifest, options));

  const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const runDir = join(options.out, `run-${timestamp}`);
  await mkdir(runDir, { recursive: true });
  await copyFile(join(options.dataset, 'manifest.json'), join(runDir, 'manifest.json'));
  const hardware = {
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.release()}`,
    architecture: os.arch(),
    cpu_model: os.cpus()[0]?.model ?? null,
    logical_cpus: os.cpus().length,
    host_memory_bytes: os.totalmem(),
    // Compose defaults; copy effective .env overrides into the report manually if used.
    compose_limits: { database_cpus_default: 4, database_memory_default: '8g', api_cpus_default: 2, api_memory_default: '2g' },
    node: process.version,
  };
  const result = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    benchmark: 'PostgreSQL README scenarios, 1M documents',
    configuration: shared,
    hardware,
    variants: results,
    not_measured: ['cold-cache runs', 'concurrent clients', 'sustained ingest', 'metadata read/update', 'database-only query time'],
  };
  await writeFile(join(runDir, 'results.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  console.log(`\nResults: ${join(runDir, 'results.json')}`);
  console.log(`Manifest: ${join(runDir, 'manifest.json')}`);
}

main().catch(error => {
  console.error(`Benchmark failed: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
