#!/usr/bin/env node
// Full benchmark: every database with a hooks file, one after another on this
// machine. For each one it starts its Docker Compose profile (all other
// databases stopped), runs bench/run.mjs for all of its adapters and stops it
// again; at the end it writes the comparison of exactly these runs.
// Usage: npm run bench:all -- [--databases postgres,clickhouse] [--allow-dirty] [run.mjs options]
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const benchDir = dirname(fileURLToPath(import.meta.url));
const apiDir = resolve(benchDir, '..');
const repoDir = resolve(apiDir, '..');

const usage = `Usage: npm run bench:all -- [options]

  --databases a,b    only these hooks files (default: every database with a Compose service)
  --allow-dirty      run from a working tree with uncommitted changes (results are marked)
  --dry-run          only print what would run
  Any other option goes to every bench/run.mjs call, e.g. --reset, --skip-import, --dataset ../data/benchmark-10m`;

function optionsFrom(args) {
  const options = { databases: null, allowDirty: false, dryRun: false, passthrough: [] };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--databases') options.databases = args[++i]?.split(',').filter(Boolean);
    else if (args[i] === '--allow-dirty') options.allowDirty = true;
    else if (args[i] === '--dry-run') options.dryRun = true;
    else if (args[i] === '--adapter') throw new Error('--adapter is chosen per database; use --databases');
    else options.passthrough.push(args[i]);
  }
  const value = name => {
    const index = options.passthrough.indexOf(name);
    return index >= 0 ? options.passthrough[index + 1] : undefined;
  };
  options.dataset = resolve(apiDir, value('--dataset') ?? '../data/benchmark-1m');
  options.out = resolve(apiDir, value('--out') ?? '../results');
  return options;
}

function run(args, { cwd = repoDir, inherit = false } = {}) {
  return spawnSync(args[0], args.slice(1), { cwd, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe', maxBuffer: 10 * 1024 * 1024 });
}

function compose(...args) {
  const result = run(['docker', 'compose', ...args]);
  if (result.status !== 0) throw new Error(`docker compose ${args.join(' ')} failed:\n${result.stderr}`);
  return result.stdout;
}

async function loadDatabases(selected) {
  const directory = join(benchDir, 'databases');
  const databases = [];
  for (const file of (await readdir(directory)).filter(name => name.endsWith('.mjs')).sort()) {
    const hooks = await import(pathToFileURL(join(directory, file)));
    databases.push({ name: basename(file, '.mjs'), hooks, profile: hooks.profile ?? hooks.service });
  }
  if (selected) {
    const unknown = selected.filter(name => !databases.some(database => database.name === name));
    if (unknown.length) throw new Error(`No bench/databases/<name>.mjs for: ${unknown.join(', ')}`);
    return databases.filter(database => selected.includes(database.name));
  }
  // Without a container there is nothing to compare fairly (e.g. the memory adapter).
  return databases.filter(database => database.hooks.service);
}

// Waits until the database is healthy and one-shot init containers (keyspaces etc.) have finished.
async function waitReady(database, timeoutMs = 600000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const states = compose('--profile', database.profile, 'ps', '-a', '--format', '{{.Service}}\t{{.State}}\t{{.Health}}\t{{.ExitCode}}')
      .trim().split('\n').filter(Boolean).map(line => {
        const [service, state, health, exitCode] = line.split('\t');
        return { service, state, health, exitCode };
      });
    const main = states.find(state => state.service === database.hooks.service);
    const others = states.filter(state => state.service !== database.hooks.service);
    const failedInit = others.find(state => state.state === 'exited' && state.exitCode !== '0');
    if (failedInit) throw new Error(`${failedInit.service} exited with code ${failedInit.exitCode}`);
    const mainReady = main && main.state === 'running' && (!main.health || main.health === 'healthy');
    if (mainReady && others.every(state => state.state === 'exited')) return;
    await delay(2000);
  }
  throw new Error(`${database.profile} did not become ready within ${timeoutMs / 1000} s`);
}

// The newest complete run of `database` that started after `since`.
async function newestRun(options, database, since) {
  const directory = join(options.out, database, basename(options.dataset));
  if (!existsSync(directory)) return null;
  for (const name of (await readdir(directory)).filter(entry => entry.startsWith('run-')).sort().reverse()) {
    const file = join(directory, name, 'results.json');
    if (!existsSync(file)) continue;
    const result = JSON.parse(await readFile(file, 'utf8'));
    if (result.complete && result.generated_at >= since) return file;
  }
  return null;
}

async function main() {
  if (process.argv.includes('--help')) return console.log(usage);
  const options = optionsFrom(process.argv.slice(2));
  const databases = await loadDatabases(options.databases);
  if (!databases.length) throw new Error('No databases with a Compose service found in bench/databases/');
  const missingService = databases.filter(database => !database.profile);
  if (missingService.length) throw new Error(`No Compose service for: ${missingService.map(d => d.name).join(', ')}`);

  const dirty = run(['git', 'status', '--porcelain']).stdout.trim();
  if (dirty && !options.allowDirty) {
    throw new Error(`The working tree has uncommitted changes; commit them first so the results can be traced:\n${dirty}\n(--allow-dirty runs anyway and marks the results)`);
  }
  const profiles = [...new Set(databases.map(database => database.profile))];
  console.log(`Databases: ${databases.map(d => `${d.name} (${d.hooks.adapters.join(', ')})`).join('; ')}`);
  console.log(`Dataset: ${options.dataset}`);
  if (options.dryRun) return;

  // Only the database being measured may use the machine.
  const allProfiles = compose('config', '--profiles').trim().split('\n').filter(Boolean);
  const stopAll = () => compose(...allProfiles.flatMap(profile => ['--profile', profile]), 'stop');
  const since = new Date().toISOString();
  const results = [];
  const failures = [];
  try {
    for (const database of databases) {
      console.log(`\n##### ${database.name}: starting profile ${database.profile}`);
      stopAll();
      compose('--profile', database.profile, 'up', '-d');
      await waitReady(database);
      const started = Date.now();
      const bench = run([process.execPath, 'bench/run.mjs', '--adapter', database.hooks.adapters.join(','), ...options.passthrough], { cwd: apiDir, inherit: true });
      const file = bench.status === 0 ? await newestRun(options, database.name, since) : null;
      if (file) {
        results.push(file);
        console.log(`##### ${database.name}: done in ${((Date.now() - started) / 60000).toFixed(1)} min`);
      } else {
        failures.push(database.name);
        console.log(`##### ${database.name}: FAILED, continuing with the next database`);
      }
    }
  } finally {
    stopAll();
  }

  if (results.length) {
    const comparison = run([process.execPath, 'bench/compare.mjs', ...results], { cwd: apiDir });
    if (comparison.status !== 0) throw new Error(`bench/compare.mjs failed:\n${comparison.stderr}`);
    const directory = join(options.out, 'comparison');
    await mkdir(directory, { recursive: true });
    const file = join(directory, `${basename(options.dataset)}-${since.replaceAll(':', '-').replaceAll('.', '-')}.md`);
    await writeFile(file, comparison.stdout);
    console.log(`\n${comparison.stdout}\nComparison: ${file}`);
  }
  if (failures.length) {
    console.error(`Failed: ${failures.join(', ')}`);
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(`Full benchmark failed: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
