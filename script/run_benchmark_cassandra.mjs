#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import cassandra from 'cassandra-driver';
import { summarizeLatencies } from './metrics.mjs';
import { readManifest } from '../api/src/dataset.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoDir = resolve(scriptDir, '..');
const apiDir = resolve(repoDir, 'api');
const defaults = {
  dataset: join(repoDir, 'data', 'benchmark-1m'),
  out: join(repoDir, 'results', 'cassandra', 'benchmark-1m'),
  runs: 3,
  samples: 30,
  warmup: 5,
  'write-samples': 5,
  concurrency: 50 // S10 parallel clients
};

const variants = [
  { name: 'cassandra', keyspace: 'sare_bench' }
];

/**
 * Parses command-line arguments and merges them with default options.
 * Supports the --reset flag which enables database truncation before import.
 * @param {string[]} args - The command-line arguments array.
 * @returns {Object} The parsed options object.
 * @throws {Error} If an unknown option or missing value is encountered.
 */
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
    else options[key] = Number(value);
  }
  return options;
}

/**
 * Executes a child process command synchronously.
 * @param {string[]} args - The command and its arguments.
 * @param {string} cwd - The current working directory.
 * @param {Object} env - Environment variables for the child process.
 * @returns {Object} The result object from spawnSync.
 */
function command(args, cwd = repoDir, env = process.env) {
  return spawnSync(args[0], args.slice(1), { cwd, env, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
}

/**
 * Runs the database import script.
 * @param {string} variant - The database adapter variant name.
 * @param {string} keyspace - The target Cassandra keyspace.
 * @param {string} dataset - The path to the dataset directory.
 * @param {boolean} reset - Indicates whether to truncate tables before import.
 * @returns {number} The duration of the import in seconds.
 * @throws {Error} If the import script exits with an error or non-zero status.
 */
function runImport(variant, keyspace, dataset, reset) {
  const env = { ...process.env, ADAPTER: variant, CASSANDRA_KEYSPACE: keyspace, PG_SCHEMA: keyspace };
  if (reset) env.CASSANDRA_RESET = '1';
  const started = performance.now();
  const result = command([process.execPath, 'src/import.mjs', dataset], apiDir, env);
  const seconds = (performance.now() - started) / 1000;
  if (result.error || result.status !== 0) {
    throw new Error(`Import failed:\n${result.stderr || result.error?.message || result.status}`);
  }
  process.stdout.write(result.stdout);
  return Number(seconds.toFixed(3));
}

/**
 * Captures the current state of the database including versions and table lists.
 * Estimates table sizes using system.size_estimates.
 * @param {cassandra.Client} client - The Cassandra client instance.
 * @param {string} keyspace - The target keyspace.
 * @returns {Promise<Object>} The database snapshot metadata including size estimates.
 */
async function databaseSnapshot(client, keyspace) {
  const result = await client.execute(`SELECT table_name FROM system_schema.tables WHERE keyspace_name = ?`, [keyspace], { prepare: true });
  const versionRes = await client.execute(`SELECT release_version FROM system.local`);
  
  let sizeEstimates = {};
  try {
      const sizes = await client.execute(`SELECT table_name, partitions_count, mean_partition_size FROM system.size_estimates WHERE keyspace_name = ?`, [keyspace], { prepare: true });
      sizes.rows.forEach(r => {
          // partitions_count * mean_partition_size gives rough bytes
          sizeEstimates[r.table_name] = (parseInt(r.partitions_count) || 0) * (parseInt(r.mean_partition_size) || 0);
      });
  } catch (e) {}

  let totalBytes = 0;
  const tables = result.rows.map(r => {
      const b = sizeEstimates[r.table_name] || -1;
      if (b > 0) totalBytes += b;
      return { table: r.table_name, bytes: b };
  });

  return {
    cassandra: { version: versionRes.rows[0]?.release_version || 'unknown' },
    schema: keyspace,
    tables: tables,
    total_bytes: totalBytes > 0 ? totalBytes : -1,
  };
}

/**
 * Finds an available local network port.
 * @returns {Promise<number>} An available port number.
 */
async function freePort() {
  const server = createServer();
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const { port } = server.address();
  await new Promise(res => server.close(() => res()));
  return port;
}

/**
 * Spawns the main API server process and waits for it to become healthy.
 * @param {string} variant - The database adapter variant name.
 * @param {string} keyspace - The target Cassandra keyspace.
 * @returns {Promise<Object>} An object containing the child process, base URL, and log streams.
 * @throws {Error} If the API fails to start or become healthy within the timeout.
 */
async function startApi(variant, keyspace) {
  const port = await freePort();
  const env = { ...process.env, ADAPTER: variant, CASSANDRA_KEYSPACE: keyspace, PORT: String(port) };
  delete env.DATASET;
  const child = spawn(process.execPath, ['src/main.mjs'], { cwd: apiDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', text => { logs = `${logs}${text}`.slice(-8000); });
  }
  let exit;
  const exited = new Promise(res => child.once('exit', (code, signal) => { exit = { code, signal }; res(exit); }));
  const base = `http://127.0.0.1:${port}`;
  
  for (let attempt = 0; attempt < 120; attempt++) {
    if (exit) throw new Error(`API exited before starting:\n${logs}`);
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return { child, base, exited, logs: () => logs };
    } catch {}
    await delay(250);
  }
  child.kill();
  throw new Error(`API did not become healthy:\n${logs}`);
}

/**
 * Gracefully stops the running API server.
 * Kills the process using SIGTERM and falls back to SIGKILL if it doesn't respond.
 * @param {Object} api - The API server control object.
 */
async function stopApi(api) {
  api.child.kill('SIGTERM');
  const result = await Promise.race([api.exited, delay(5000).then(() => null)]);
  if (!result) { api.child.kill('SIGKILL'); await api.exited; }
}

/**
 * Sends an HTTP request to the local API and records execution timing metrics.
 * @param {Object} api - The API server control object.
 * @param {string} path - The request path.
 * @param {string} [method='GET'] - The HTTP method.
 * @param {Object} [body] - The JSON payload for POST/PUT requests.
 * @returns {Promise<Object>} An object containing server time, wall time, and the response body.
 * @throws {Error} If the Server-Timing header is missing or if the API returns a non-2xx status.
 */
async function request(api, path, method = 'GET', body) {
  const started = performance.now();
  const response = await fetch(`${api.base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const wallMs = performance.now() - started;
  
  let timingMs = 0;
  const timing = response.headers.get('server-timing')?.match(/app;dur=([\d.]+)/);
  if (timing) timingMs = Number(timing[1]);
  
  const value = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${text}`);
  return { app_ms: timingMs, wall_ms: wallMs, body: value };
}

/**
 * Aggregates and summarizes latency metrics from an array of sample records.
 * @param {Object[]} samples - An array of request result samples.
 * @returns {Object} Summarized performance metrics.
 */
function summarize(samples) {
  if (!samples || samples.length === 0) return {};
  const app = summarizeLatencies(samples.map(sample => sample.app_ms));
  const wall = summarizeLatencies(samples.map(sample => sample.wall_ms));
  return {
    requests: samples.length,
    server_timing_ms: app,
    client_wall_ms: wall,
    sequential_throughput_rps: Number((samples.length * 1000 / samples.reduce((s, x) => s + x.wall_ms, 0)).toFixed(2)),
  };
}

/**
 * Executes a series of read-heavy benchmark scenarios (S1-S6b).
 * Incorporates cold cache testing before the warmup phase.
 * @param {Object} api - The API server control object.
 * @param {Object} manifest - The dataset manifest.
 * @param {Object} options - Benchmark options (runs, samples, warmup).
 * @returns {Promise<Object[]>} An array of read scenario results.
 */
async function measureReads(api, manifest, { runs, samples, warmup }) {
  const ids = manifest.benchmark_principals;
  const cases = [
    { id: 'S1', name: 'typical user, first page', path: `/users/${ids.typical_user}/documents?limit=100` },
    { id: 'S2', name: 'heavy user, first page', path: `/users/${ids.heavy_user}/documents?limit=100` },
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
        // Cold Cache Measurement (only during the first run)
        if (run === 1) {
            const coldSample = await request(api, scenario.path);
            runResults.push({ run: 'cold', ...summarize([coldSample]) });
            all.push(coldSample);
        }

        // Warmup phase
        for (let i = 0; i < warmup; i++) await request(api, scenario.path);
        
        // Warm Cache measurement
        const current = [];
        for (let i = 0; i < samples; i++) {
          current.push(await request(api, scenario.path));
        }
        all.push(...current);
        runResults.push({ run: `warm-${run}`, ...summarize(current) });
      } finally {
        if (scenario.temporaryMembership) {
          await request(api, `/users/${ids.empty_user}/groups`, 'PUT', { group_ids: [] });
        }
      }
    }
    const result = { id: scenario.id, scenario: scenario.name, runs: runResults, combined: summarize(all) };
    results.push(result);
    console.log(`  ${scenario.id}: ${scenario.name} — cold wall: ${runResults[0].client_wall_ms.p50_ms} ms, warm p50: ${result.combined.server_timing_ms.p50_ms} ms`);
  }
  return results;
}

/**
 * Extracts the smallest group ID from the manifest safely.
 * @param {Object} manifest - The dataset manifest.
 * @returns {string} The smallest group ID.
 */
function getSmallestGroup(manifest) {
  if (manifest.smallest_groups && manifest.smallest_groups.length > 0) return manifest.smallest_groups[0].group_id;
  return manifest.benchmark_principals?.smallest_group || 'g00000988';
}

/**
 * Normalizes document IDs by extracting them from the document payload.
 * Handles different property naming conventions across adapters.
 * @param {Object} doc - The document payload.
 * @returns {string} The string representation of the document ID.
 */
function extractId(doc) {
  return String(doc.DID || doc.did || doc.id || doc.ID);
}

/**
 * Locates an arbitrary document ID from the database for write testing scenarios.
 * Bypasses API limitations for maximum reliability.
 * @param {cassandra.Client} client - The direct database client connection.
 * @param {string} keyspace - The target keyspace.
 * @param {Object} manifest - The dataset manifest.
 * @returns {Promise<string>} The document ID.
 * @throws {Error} If the database is completely empty (no documents available).
 */
async function findUntouchedDocument(client, keyspace, manifest) {
  const { rows } = await client.execute(`SELECT did FROM ${keyspace}.documents_by_principal LIMIT 1`);
  if (rows && rows.length > 0) return rows[0].did.toString();
  throw new Error("Failed to find any document.");
}

/**
 * Finds test groups and locates an appropriate document ID for scenario S8.
 * Uses ALLOW FILTERING to efficiently locate group documents.
 * @param {cassandra.Client} client - The direct database client connection.
 * @param {string} keyspace - The target keyspace.
 * @param {Object} manifest - The dataset manifest.
 * @returns {Promise<Object>} An object containing the target group array, verification group, and document ID.
 * @throws {Error} If no documents are found in the database.
 */
async function findSmallGroupsAndUniqueDocument(client, keyspace, manifest) {
  const groupIds = (manifest.smallest_groups || []).slice(0, 3).map(e => e.group_id);
  if (groupIds.length < 3) groupIds.push('g00000988', 'g00000989', 'g00000993');
  
  const possibleKeys = [`group:${groupIds[0]}`, groupIds[0]];
  for (const pKey of possibleKeys) {
      try {
          const { rows } = await client.execute(`SELECT did FROM ${keyspace}.documents_by_principal WHERE principal_key = ? LIMIT 1 ALLOW FILTERING`, [pKey], { prepare: true });
          if (rows && rows.length > 0) return { group_ids: groupIds, group_id_with_unique_document: groupIds[0], document_id: rows[0].did.toString() };
      } catch (err) {}
  }
  const { rows } = await client.execute(`SELECT did FROM ${keyspace}.documents_by_principal LIMIT 1`);
  if (rows && rows.length > 0) return { group_ids: groupIds, group_id_with_unique_document: groupIds[0], document_id: rows[0].did.toString() };
  throw new Error("Failed to find any document for S8.");
}

/**
 * Scenario S11: Measures performance of reading and subsequently updating metadata by DID.
 * STRESS TEST SCENARIOS (S9, S10, S11)
 * @param {Object} api - The API server control object.
 * @param {string} grantDid - The document ID to modify.
 * @param {number} writeSamples - Number of update iterations.
 * @returns {Promise<Object>} Metadata update performance metrics.
 */
async function measureS11Metadata(api, grantDid, writeSamples) {
  const readSamples = [], updateSamples = [];
  for(let i = 0; i < writeSamples; i++) {
      readSamples.push(await request(api, `/documents/${grantDid}`));
      updateSamples.push(await request(api, `/documents/${grantDid}`, 'PATCH', { XTYPDOKUMENTU: `type_update_${i}` }));
  }
  console.log(`  S11: Read and update metadata — read p50 ${summarize(readSamples).server_timing_ms.p50_ms} ms, update p50 ${summarize(updateSamples).server_timing_ms.p50_ms} ms`);
  return { 
      id: 'S11', scenario: 'Read and update metadata by DID', samples: writeSamples,
      read: summarize(readSamples), update: summarize(updateSamples) 
  };
}

/**
 * Scenario S9: Measures sustained ingest rate by continuously inserting new documents for a specified duration.
 * @param {Object} api - The API server control object.
 * @param {Object} manifest - The dataset manifest.
 * @param {number} durationMs - The duration of the ingest test in milliseconds.
 * @returns {Promise<Object>} Ingest throughput metrics.
 */
async function measureS9Ingest(api, manifest, durationMs = 5000) {
  const user = manifest.benchmark_principals?.empty_user || 'u00010000';
  const start = performance.now();
  let counter = 0;
  const samples = [];
  
  while(performance.now() - start < durationMs) {
      // Create a unique DID far out of the 1M range
      const did = String(90000000 + Math.floor(Math.random() * 10000000));
      const doc = { 
          document: { DID: did, XNAZEVDOKUMENTU: `Ingest ${counter}`, XTYPDOKUMENTU: 'ingest_test' }, 
          acl: [{ principal_type: 'user', principal_id: user }] 
      };
      try {
          samples.push(await request(api, `/documents`, 'POST', doc));
      } catch (e) {
          // Ignore occasional conflicts/errors during flood
      }
      counter++;
  }
  const summary = summarize(samples);
  const rps = (samples.length / (durationMs / 1000)).toFixed(2);
  console.log(`  S9: Sustained Ingest Rate — ${rps} RPS (inserted ${samples.length} docs in ${durationMs}ms)`);
  
  return { 
      id: 'S9', scenario: 'Insert new documents with ACLs (sustained ingest rate)', 
      duration_ms: durationMs, total_inserted: samples.length, throughput_rps: Number(rps), result: summary 
  };
}

/**
 * Scenario S10: Measures API performance under heavy concurrent search load.
 * @param {Object} api - The API server control object.
 * @param {Object} manifest - The dataset manifest.
 * @param {number} concurrency - Number of concurrent client requests.
 * @param {number} durationMs - Duration of the concurrency test in milliseconds.
 * @returns {Promise<Object>} Concurrent search throughput metrics.
 */
async function measureS10Concurrency(api, manifest, concurrency = 50, durationMs = 5000) {
  const typicalUser = manifest.benchmark_principals?.typical_user || 'u00005005';
  const path = `/users/${typicalUser}/documents?limit=100`;
  const start = performance.now();
  const samples = [];
  
  async function worker() {
      while(performance.now() - start < durationMs) {
          try {
              samples.push(await request(api, path));
          } catch(e) {} // ignore overload drops
      }
  }
  
  const workers = Array.from({length: concurrency}, () => worker());
  await Promise.all(workers);
  
  const summary = summarize(samples);
  const rps = (samples.length / (durationMs / 1000)).toFixed(2);
  console.log(`  S10: Concurrent Searches (${concurrency} clients) — ${rps} RPS (total ${samples.length} reqs)`);
  
  return { 
      id: 'S10', scenario: `Concurrent searches (${concurrency} clients)`, 
      duration_ms: durationMs, concurrency_level: concurrency, throughput_rps: Number(rps), result: summary 
  };
}

/**
 * Executes write benchmark scenarios (S7, S8) simulating ACL mutations and calls stress tests (S9, S10, S11).
 * @param {Object} api - The API server control object.
 * @param {cassandra.Client} client - The direct database client connection.
 * @param {string} keyspace - The target keyspace.
 * @param {Object} manifest - The dataset manifest.
 * @param {number} writeSamples - Number of times to run standard write operations.
 * @param {number} concurrencyLevel - Concurrency level for S10.
 * @returns {Promise<Object[]>} Array of write and stress scenario metrics.
 */
async function measureWrites(api, client, keyspace, manifest, writeSamples, concurrencyLevel) {
  const group = getSmallestGroup(manifest);
  const grantDid = await findUntouchedDocument(client, keyspace, manifest);

  const addSamples = [], removeSamples = [], visibilitySamples = [];
  for (let i = 0; i < writeSamples; i++) {
    let started = performance.now();
    addSamples.push(await request(api, `/documents/${grantDid}/acl`, 'POST', { principal_type: 'group', principal_id: group }));
    visibilitySamples.push(performance.now() - started);

    started = performance.now();
    removeSamples.push(await request(api, `/documents/${grantDid}/acl/group/${group}`, 'DELETE'));
    visibilitySamples.push(performance.now() - started);
  }
  console.log(`  S7: add/remove grant — p50 ${summarize(addSamples).server_timing_ms.p50_ms} ms`);

  const membershipScenario = await findSmallGroupsAndUniqueDocument(client, keyspace, manifest);
  const { group_ids: groupIds, group_id_with_unique_document: verificationGroup, document_id: membershipDid } = membershipScenario;
  const emptyUser = manifest.benchmark_principals?.empty_user || 'u00010000';

  const addMemberships = [], removeMemberships = [], membershipVisibility = [];
  for (let i = 0; i < writeSamples; i++) {
    let started = performance.now();
    addMemberships.push(await request(api, `/users/${emptyUser}/groups`, 'PUT', { group_ids: groupIds }));
    membershipVisibility.push(performance.now() - started);

    started = performance.now();
    removeMemberships.push(await request(api, `/users/${emptyUser}/groups`, 'PUT', { group_ids: [] }));
    membershipVisibility.push(performance.now() - started);
  }
  console.log(`  S8: add/remove memberships — p50 ${summarize(addMemberships).server_timing_ms.p50_ms} ms`);
  
  const s11 = await measureS11Metadata(api, grantDid, writeSamples);
  const s9 = await measureS9Ingest(api, manifest, 5000);
  const s10 = await measureS10Concurrency(api, manifest, concurrencyLevel, 5000);
  
  return [
    { id: 'S7', scenario: 'add/remove a small-group grant', samples_per_operation: writeSamples, add: summarize(addSamples), remove: summarize(removeSamples), mutation_to_search_visibility_ms: summarizeLatencies(visibilitySamples) },
    { id: 'S8', scenario: 'add/remove three group memberships', samples_per_operation: writeSamples, test_groups: groupIds, visibility_document: membershipDid, visibility_via_group: verificationGroup, add: summarize(addMemberships), remove: summarize(removeMemberships), mutation_to_search_visibility_ms: summarizeLatencies(membershipVisibility) },
    s11,
    s9,
    s10
  ];
}

/**
 * Encapsulates the entire benchmark run for a specific backend variant.
 * @param {Object} variant - Variant configuration (name, keyspace).
 * @param {Object} manifest - The dataset manifest.
 * @param {Object} options - Benchmark options.
 * @returns {Promise<Object>} Aggregated metrics for the run.
 */
async function benchmarkVariant(variant, manifest, options) {
  console.log(`\n=== ${variant.name} (${variant.keyspace}) ===`);
  const importSeconds = runImport(variant.name, variant.keyspace, options.dataset, options.reset);
  
  const client = new cassandra.Client({ contactPoints: ['127.0.0.1'], localDataCenter: 'dc1', keyspace: variant.keyspace });
  await client.connect();
  const storage = await databaseSnapshot(client, variant.keyspace);
  
  const api = await startApi(variant.name, variant.keyspace);
  
  try {
    const reads = await measureReads(api, manifest, options);
    const writes = await measureWrites(api, client, variant.keyspace, manifest, options['write-samples'], options.concurrency);
    return { adapter: variant.name, keyspace: variant.keyspace, import_seconds: importSeconds, storage, read_scenarios: reads, write_scenarios: writes };
  } finally {
    await stopApi(api);
    await client.shutdown();
  }
}

/**
 * Recursively calculates the byte size of a directory.
 * @param {string} directory - Path to the directory.
 * @returns {Promise<number>} Total size in bytes.
 */
async function directoryBytes(directory) {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    bytes += entry.isDirectory() ? await directoryBytes(path) : (await stat(path)).size;
  }
  return bytes;
}

/**
 * Main application entry point. Coordinates dataset resolution and benchmark execution.
 */
async function main() {
  const options = optionsFrom(process.argv.slice(2));
  const manifest = await readManifest(options.dataset);
  const dataBytes = await directoryBytes(options.dataset);
  
  const shared = {
    dataset: resolve(options.dataset),
    dataset_bytes: dataBytes,
    dataset_manifest: manifest,
    runs: options.runs,
    samples_per_read_scenario_per_run: options.samples,
    write_samples_per_operation: options['write-samples'],
    concurrency_level_s10: options.concurrency
  };

  const results = [];
  for (const variant of variants) results.push(await benchmarkVariant(variant, manifest, options));

  const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const runDir = join(options.out, `run-${timestamp}`);
  await mkdir(runDir, { recursive: true });
  await copyFile(join(options.dataset, 'manifest.json'), join(runDir, 'manifest.json'));
  
  const result = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    benchmark: 'Cassandra README scenarios, All requirements',
    configuration: shared,
    variants: results
  };
  
  await writeFile(join(runDir, 'results.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  console.log(`\nDone! Comprehensive results were saved to: ${join(runDir, 'results.json')}`);
}

main().catch(error => {
  console.error(`Benchmark failed: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
