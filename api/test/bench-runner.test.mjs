// Runs the shared benchmark end to end against the memory adapter with a tiny
// dataset and short durations, so changes to the runner are caught by npm test.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const apiDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let directory, dataset, out, runDir;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'sae-e-bench-'));
  dataset = join(directory, 'tiny');
  out = join(directory, 'results');
  execFileSync(process.execPath, [join(apiDir, '../script/generator.mjs'),
    '--documents', '2000', '--users', '200', '--groups', '40', '--heavy-users', '2',
    '--heavy-groups-per-user', '15', '--seed', '7', '--out', dataset]);
  execFileSync(process.execPath, [join(apiDir, 'bench/run.mjs'), '--adapter', 'memory', '--dataset', dataset, '--out', out,
    '--runs', '1', '--samples', '3', '--warmup', '1', '--write-samples', '2',
    '--concurrency', '2', '--duration', '1', '--ingest-seconds', '1'], { cwd: apiDir, stdio: 'pipe' });
  const runs = await readdir(join(out, 'memory', 'tiny'));
  runDir = join(out, 'memory', 'tiny', runs[0]);
});

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

test('runner writes a complete result with every scenario', async () => {
  const result = JSON.parse(await readFile(join(runDir, 'results.json'), 'utf8'));
  assert.equal(result.schema_version, 2);
  assert.equal(result.complete, true);
  assert.equal(result.database, 'memory');
  const [memory] = result.adapters;
  assert.deepEqual(memory.warm_reads.map(read => read.id), ['S1', 'S2', 'S3', 'S4', 'S5', 'S6a', 'S6b']);
  assert.ok(memory.warm_reads.every(read => read.combined.requests === 3));
  for (const change of [memory.grant_changes, memory.membership_changes]) {
    assert.equal(change.add.requests, 2);
    assert.ok(change.remove_visible_ms.p50_ms >= 0);
  }
  assert.equal(memory.metadata.update.requests, 2);
  assert.ok(memory.ingest.successful > 0);
  assert.equal(memory.ingest.errors, 0);
  assert.deepEqual(memory.concurrency.levels.map(level => [level.clients, level.with_ingest]), [[2, false], [2, true]]);
  assert.equal(memory.cold_reads, null);
  assert.match(await readFile(join(runDir, 'summary.csv'), 'utf8'), /^adapter,scenario,operation/);
});

test('compare prints a table for the run', () => {
  const output = execFileSync(process.execPath, [join(apiDir, 'bench/compare.mjs'), out], { encoding: 'utf8' });
  assert.match(output, /\| `memory` \|/);
  assert.match(output, /S2 heavy user, first page/);
  assert.match(output, /S10 2 clients \+ ingest/);
});
