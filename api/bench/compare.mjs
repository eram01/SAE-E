#!/usr/bin/env node
// Prints a Markdown comparison of benchmark results, e.g. for the report.
// Usage: npm run bench:compare -- [results.json | run directory | results root ...]
// A directory picks the newest complete run below it; default ../results.
// Warns when the runs used different data, runner versions or machines.
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Newest complete schema-2 run per database and dataset below `directory`.
async function findRuns(directory) {
  const found = [];
  async function walk(path) {
    const file = join(path, 'results.json');
    if (existsSync(file)) {
      const result = JSON.parse(await readFile(file, 'utf8'));
      if (result.schema_version === 2 && result.complete) found.push({ file, result });
      return;
    }
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(path, entry.name));
    }
  }
  await walk(directory);
  const newest = new Map();
  for (const run of found) {
    const key = `${run.result.database}/${run.result.dataset.name}`;
    if (!newest.has(key) || newest.get(key).result.generated_at < run.result.generated_at) newest.set(key, run);
  }
  return [...newest.values()];
}

async function load(paths) {
  const runs = [];
  for (const path of paths.length ? paths.map(p => resolve(p)) : [join(repoDir, 'results')]) {
    if (path.endsWith('.json')) runs.push({ file: path, result: JSON.parse(await readFile(path, 'utf8')) });
    else runs.push(...await findRuns(path));
  }
  return runs;
}

const ms = value => value === null || value === undefined ? '–' : value < 10 ? value.toFixed(2) : value < 100 ? value.toFixed(1) : Math.round(value).toString();
const pair = stats => stats ? `${ms(stats.p50_ms)} / ${ms(stats.p95_ms)}` : '–';
const bytes = value => value === null || value === undefined ? '–' : `${(value / 1e9).toFixed(2)} GB`;

function warnings(runs) {
  const differs = (label, pick) => {
    const values = new Set(runs.map(run => JSON.stringify(pick(run.result))));
    return values.size > 1 ? [`${label} differ between runs`] : [];
  };
  return [
    ...differs('Datasets (generator source or configuration)', r => [r.dataset.generator_sha256, r.dataset.configuration]),
    ...differs('Runner versions', r => r.runner.runner_sha256),
    ...differs('Machines', r => [r.environment.cpu_model, r.environment.logical_cpus, r.environment.host_memory_bytes]),
    ...differs('Container limits', r => [r.environment.container?.cpus, r.environment.container?.memory_bytes]),
    ...differs('Benchmark options', r => r.options),
    ...runs.filter(run => run.result.runner.working_tree_dirty).map(run => `${run.result.database}: run from a working tree with uncommitted changes`),
  ];
}

function table(header, rows) {
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map((_, i) => i ? '---:' : '---').join(' | ')} |`,
    ...rows.map(row => `| ${row.join(' | ')} |`),
  ].join('\n');
}

function report(runs) {
  const columns = runs.flatMap(run => run.result.adapters.map(adapter => ({ run: run.result, adapter })));
  const header = ['', ...columns.map(column => `\`${column.adapter.adapter}\``)];
  const row = (label, pick) => [label, ...columns.map(column => pick(column.adapter, column.run))];
  const scenarioIds = [...new Set(columns.flatMap(column => column.adapter.warm_reads.map(read => read.id)))];
  const levels = columns[0]?.adapter.concurrency.levels ?? [];

  const lines = [
    `# Benchmark comparison`,
    '',
    `Datasets: ${[...new Set(runs.map(run => run.result.dataset.name))].join(', ')}. Times in ms as p50 / p95 of the API's Server-Timing unless noted.`,
    '',
  ];
  const warned = warnings(runs);
  if (warned.length) lines.push('**Not directly comparable:**', '', ...warned.map(text => `- ${text}`), '');

  lines.push('## Import and storage', '', table(header, [
    row('Import', a => a.import.seconds === null ? '–' : `${a.import.seconds.toFixed(1)} s`),
    row('Storage', a => bytes(a.storage.total_bytes)),
    row('Storage method', a => a.storage.method),
  ]), '');

  lines.push('## Searches, warm cache (p50 / p95)', '', table(header, scenarioIds.map(id => row(
    `${id} ${columns.find(c => c.adapter.warm_reads.some(r => r.id === id)).adapter.warm_reads.find(r => r.id === id).scenario}`,
    a => pair(a.warm_reads.find(read => read.id === id)?.combined?.server_timing_ms),
  ))), '');

  if (columns.some(column => column.adapter.cold_reads?.length)) {
    lines.push('## Searches after a database restart (first request, Server-Timing)', '', table(header, scenarioIds.map(id => row(id, a => {
      const values = (a.cold_reads ?? []).map(run => run.scenarios.find(s => s.id === id)?.app_ms).filter(v => v !== undefined);
      return values.length ? values.map(ms).join(', ') : '–';
    }))), '');
  }

  lines.push('## Changes (p50 / p95)', '', table(header, [
    row('S7 add grant', a => pair(a.grant_changes.add.server_timing_ms)),
    row('S7 remove grant', a => pair(a.grant_changes.remove.server_timing_ms)),
    row('S7 visible in search after (add / remove, p50)', a => `${ms(a.grant_changes.add_visible_ms.p50_ms)} / ${ms(a.grant_changes.remove_visible_ms.p50_ms)}`),
    row('S8 add 3 memberships', a => pair(a.membership_changes.add.server_timing_ms)),
    row('S8 remove 3 memberships', a => pair(a.membership_changes.remove.server_timing_ms)),
    row('S8 visible in search after (add / remove, p50)', a => `${ms(a.membership_changes.add_visible_ms.p50_ms)} / ${ms(a.membership_changes.remove_visible_ms.p50_ms)}`),
    row('S11 read metadata', a => pair(a.metadata.read.server_timing_ms)),
    row('S11 update metadata', a => pair(a.metadata.update.server_timing_ms)),
  ]), '');

  lines.push('## Load (throughput; p95 client wall time; errors)', '', table(header, [
    row('S9 ingest, 1 writer', a => `${a.ingest.throughput_rps}/s; ${ms(a.ingest.latency?.client_wall_ms.p95_ms)} ms; ${a.ingest.errors}`),
    ...levels.map((level, i) => row(`S10 ${level.clients} clients${level.with_ingest ? ' + ingest' : ''}`, a => {
      const searches = a.concurrency.levels[i]?.searches;
      return searches ? `${searches.throughput_rps}/s; ${ms(searches.latency?.client_wall_ms.p95_ms)} ms; ${searches.errors}` : '–';
    })),
  ]), '');

  lines.push('## Runs', '', ...runs.map(run => {
    const env = run.result.environment;
    const limits = env.container ? `, container ${env.container.image}, ${env.container.cpus ?? '?'} CPU, ${bytes(env.container.memory_bytes)} RAM` : '';
    return `- \`${run.result.database}\` ${run.result.generated_at} at ${run.result.runner.git_commit?.slice(0, 7) ?? '?'}: ${env.cpu_model}, ${env.logical_cpus} threads${limits}`;
  }));
  return lines.join('\n');
}

const runs = await load(process.argv.slice(2));
if (!runs.length) {
  console.error('No complete schema-2 results found.');
  process.exit(1);
}
console.log(report(runs));
