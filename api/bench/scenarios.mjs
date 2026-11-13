// Benchmark scenarios S1-S11 from docs/PLAN.md. They use only the REST API and
// the dataset manifest, so they run unchanged against every adapter. Write
// scenarios undo their changes; ingested documents are granted only to a
// principal that does not exist in the dataset, so later reads are unaffected.
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { request, summarize } from './http.mjs';
import { summarizeLatencies } from './metrics.mjs';

const ingestPrincipal = { principal_type: 'user', principal_id: 'bench-ingest' };

export function readScenarios(manifest) {
  const ids = manifest.benchmark_principals;
  return [
    { id: 'S1', name: 'typical user, first page', path: `/users/${ids.typical_user}/documents?limit=100` },
    { id: 'S2', name: 'heavy user, first page', path: `/users/${ids.heavy_user}/documents?limit=100` },
    // The generated empty user is temporarily placed only in the org-wide group.
    { id: 'S3', name: 'user whose access is the org-wide group', path: `/users/${ids.empty_user}/documents?limit=100`, temporaryGroups: [ids.org_wide_group] },
    { id: 'S4', name: 'empty user, no access', path: `/users/${ids.empty_user}/documents?limit=100` },
    { id: 'S5', name: 'heavy user, deep page (after=90 % of DIDs)', path: `/users/${ids.heavy_user}/documents?limit=100&after=${Math.floor(manifest.datasets.documents.records * 0.9)}` },
    { id: 'S6a', name: 'org-wide group', path: `/groups/${ids.org_wide_group}/documents?limit=100` },
    { id: 'S6b', name: 'largest regular group', path: `/groups/${ids.largest_regular_group}/documents?limit=100` },
  ];
}

async function withTemporaryGroups(api, user, groups, work) {
  if (!groups) return work();
  const { body } = await request(api, `/users/${user}/groups`);
  await request(api, `/users/${user}/groups`, 'PUT', { group_ids: groups });
  try {
    return await work();
  } finally {
    await request(api, `/users/${user}/groups`, 'PUT', { group_ids: body.group_ids });
  }
}

async function searchRequest(api, scenario) {
  const result = await request(api, scenario.path);
  if (!Array.isArray(result.body?.items)) throw new Error(`${scenario.id} did not return an items array`);
  return result;
}

// Warm cache: warmup requests first, then measured ones; warmup is never counted.
export async function measureReads(api, manifest, { runs, samples, warmup }) {
  const user = manifest.benchmark_principals.empty_user;
  const results = [];
  for (const scenario of readScenarios(manifest)) {
    const all = [];
    const perRun = [];
    for (let run = 1; run <= runs; run++) {
      await withTemporaryGroups(api, user, scenario.temporaryGroups, async () => {
        for (let i = 0; i < warmup; i++) await searchRequest(api, scenario);
        const current = [];
        for (let i = 0; i < samples; i++) current.push(await searchRequest(api, scenario));
        all.push(...current);
        perRun.push({ run, ...summarize(current) });
      });
    }
    const result = { id: scenario.id, scenario: scenario.name, path: scenario.path, runs: perRun, combined: summarize(all) };
    results.push(result);
    console.log(`  ${scenario.id} ${scenario.name}: p50 ${result.combined.server_timing_ms.p50_ms} ms, p95 ${result.combined.server_timing_ms.p95_ms} ms`);
  }
  return results;
}

// One request per scenario right after the database and the API were restarted.
// Later scenarios may hit pages an earlier one loaded, so this is "cold-ish".
export async function measureColdReads(api, manifest) {
  const user = manifest.benchmark_principals.empty_user;
  const results = [];
  for (const scenario of readScenarios(manifest)) {
    const sample = await withTemporaryGroups(api, user, scenario.temporaryGroups, () => searchRequest(api, scenario));
    results.push({ id: scenario.id, app_ms: sample.app_ms, wall_ms: Number(sample.wall_ms.toFixed(3)) });
  }
  return results;
}

async function contains(api, path, did) {
  const { body } = await request(api, path);
  return body.items.some(item => item.DID === did);
}

// Polls until the change shows up in search (or disappears). Search indexes
// with a refresh interval are not immediate, so the delay is part of the result.
async function untilVisible(api, path, did, expected, started, timeoutMs = 30000) {
  while (await contains(api, path, did) !== expected) {
    if (performance.now() - started > timeoutMs) {
      throw new Error(`${path}: DID ${did} still ${expected ? 'missing' : 'visible'} after ${timeoutMs} ms`);
    }
    await delay(20);
  }
  return performance.now() - started;
}

const pageFrom = did => `limit=100&fields=DID&after=${BigInt(did) - 1n}`;

// A document the group is not granted on, searched from the highest DIDs down.
async function documentWithoutGrant(api, manifest, group) {
  const highest = manifest.datasets.documents.records;
  for (let did = highest; did > Math.max(0, highest - 1000); did--) {
    const { body } = await request(api, `/documents/${did}/acl`);
    if (!body.acl.some(grant => grant.principal_type === 'group' && grant.principal_id === group)) return String(did);
  }
  throw new Error(`No document without a grant for ${group} among the last 1000 DIDs`);
}

export async function measureGrantChanges(api, manifest, samples) {
  const group = manifest.benchmark_principals.smallest_group;
  const did = await documentWithoutGrant(api, manifest, group);
  const page = `/groups/${group}/documents?${pageFrom(did)}`;
  const add = [], remove = [], addVisible = [], removeVisible = [];
  for (let i = 0; i < samples; i++) {
    let started = performance.now();
    add.push(await request(api, `/documents/${did}/acl`, 'POST', { principal_type: 'group', principal_id: group }));
    addVisible.push(await untilVisible(api, page, did, true, started));
    started = performance.now();
    remove.push(await request(api, `/documents/${did}/acl/group/${group}`, 'DELETE'));
    removeVisible.push(await untilVisible(api, page, did, false, started));
  }
  const result = {
    id: 'S7', scenario: 'add and remove a grant for a small group', document: did, group,
    add: summarize(add), remove: summarize(remove),
    add_visible_ms: summarizeLatencies(addVisible), remove_visible_ms: summarizeLatencies(removeVisible),
  };
  console.log(`  S7 grant add/remove: p50 ${result.add.server_timing_ms.p50_ms} / ${result.remove.server_timing_ms.p50_ms} ms, visible after p50 ${result.add_visible_ms.p50_ms} / ${result.remove_visible_ms.p50_ms} ms`);
  return result;
}

export async function measureMembershipChanges(api, manifest, samples) {
  const user = manifest.benchmark_principals.empty_user;
  const groups = manifest.smallest_groups.slice(0, 3).map(entry => entry.group_id);
  const { body: groupPage } = await request(api, `/groups/${groups[0]}/documents?limit=1&fields=DID`);
  if (!groupPage.items.length) throw new Error(`Group ${groups[0]} has no documents for S8`);
  const did = groupPage.items[0].DID;
  const page = `/users/${user}/documents?${pageFrom(did)}`;
  const { body: original } = await request(api, `/users/${user}/groups`);
  const add = [], remove = [], addVisible = [], removeVisible = [];
  try {
    for (let i = 0; i < samples; i++) {
      let started = performance.now();
      add.push(await request(api, `/users/${user}/groups`, 'PUT', { group_ids: [...original.group_ids, ...groups] }));
      addVisible.push(await untilVisible(api, page, did, true, started));
      started = performance.now();
      remove.push(await request(api, `/users/${user}/groups`, 'PUT', { group_ids: original.group_ids }));
      removeVisible.push(await untilVisible(api, page, did, false, started));
    }
  } finally {
    await request(api, `/users/${user}/groups`, 'PUT', { group_ids: original.group_ids });
  }
  const result = {
    id: 'S8', scenario: 'add and remove three small-group memberships', user, groups, document: did,
    add: summarize(add), remove: summarize(remove),
    add_visible_ms: summarizeLatencies(addVisible), remove_visible_ms: summarizeLatencies(removeVisible),
  };
  console.log(`  S8 memberships add/remove: p50 ${result.add.server_timing_ms.p50_ms} / ${result.remove.server_timing_ms.p50_ms} ms, visible after p50 ${result.add_visible_ms.p50_ms} / ${result.remove_visible_ms.p50_ms} ms`);
  return result;
}

// Reads a document and writes back an unchanged field, so the data stays as generated.
export async function measureMetadata(api, manifest, samples) {
  const did = String(Math.ceil(manifest.datasets.documents.records / 2));
  const read = [], update = [];
  for (let i = 0; i < samples; i++) {
    const current = await request(api, `/documents/${did}`);
    read.push(current);
    update.push(await request(api, `/documents/${did}`, 'PATCH', { XTYPDOKUMENTU: current.body.XTYPDOKUMENTU ?? null }));
  }
  const result = { id: 'S11', scenario: 'read and update metadata by DID', document: did, read: summarize(read), update: summarize(update) };
  console.log(`  S11 metadata read/update: p50 ${result.read.server_timing_ms.p50_ms} / ${result.update.server_timing_ms.p50_ms} ms`);
  return result;
}

// Time-based DIDs above the dataset, unique across runs against the same database.
function didSource() {
  let next = BigInt(Date.now()) * 1000n;
  return () => String(next++);
}

// Runs `workers` loops until the deadline; failures are counted, not hidden.
async function load(workers, durationMs, operation) {
  const deadline = performance.now() + durationMs;
  const samples = [];
  const errors = [];
  await Promise.all(Array.from({ length: workers }, async (_, worker) => {
    for (let i = 0; performance.now() < deadline; i++) {
      try {
        samples.push(await operation(worker, i));
      } catch (error) {
        errors.push(error.message);
      }
    }
  }));
  return {
    successful: samples.length,
    errors: errors.length,
    first_error: errors[0] ?? null,
    throughput_rps: Number((samples.length * 1000 / durationMs).toFixed(2)),
    latency: summarize(samples),
  };
}

function ingestOperation(api) {
  const nextDid = didSource();
  return () => {
    const DID = nextDid();
    return request(api, '/documents', 'POST', {
      document: { DID, XNAZEVDOKUMENTU: `Benchmark ingest ${DID}`, XTYPDOKUMENTU: 'benchmark' },
      acl: [ingestPrincipal],
    });
  };
}

export async function measureIngest(api, seconds) {
  const result = { id: 'S9', scenario: 'sustained ingest, one sequential writer', duration_s: seconds, ...await load(1, seconds * 1000, ingestOperation(api)) };
  console.log(`  S9 ingest: ${result.throughput_rps} documents/s, ${result.errors} errors`);
  return result;
}

// Search clients spread over worker threads; same result shape as load().
async function threadedSearchLoad(api, paths, clients, durationMs, threads) {
  const count = Math.min(threads, clients);
  const deadline = Date.now() + durationMs;
  const parts = await Promise.all(Array.from({ length: count }, (_, thread) => new Promise((resolvePromise, reject) => {
    const share = Math.floor(clients / count) + (thread < clients % count ? 1 : 0);
    const worker = new Worker(new URL('./load-worker.mjs', import.meta.url), {
      workerData: { base: api.base, paths, clients: share, offset: thread, deadline },
    });
    worker.once('message', resolvePromise);
    worker.once('error', reject);
  })));
  const samples = parts.flatMap(part => part.samples);
  const errors = parts.flatMap(part => part.errors);
  return {
    successful: samples.length,
    errors: errors.length,
    first_error: errors[0] ?? null,
    throughput_rps: Number((samples.length * 1000 / durationMs).toFixed(2)),
    latency: summarize(samples),
  };
}

// Clients cycle through the read scenarios that need no setup.
export async function measureConcurrency(api, manifest, levels, seconds, threads = 4) {
  const paths = readScenarios(manifest).filter(scenario => !scenario.temporaryGroups).map(scenario => scenario.path);
  const results = [];
  for (const withIngest of [false, true]) {
    for (const clients of levels) {
      const ingest = withIngest ? load(1, seconds * 1000, ingestOperation(api)) : null;
      const searches = await threadedSearchLoad(api, paths, clients, seconds * 1000, threads);
      const result = {
        clients, with_ingest: withIngest, duration_s: seconds, searches,
        ingest: ingest ? await ingest : null,
      };
      results.push(result);
      const p95 = searches.latency?.client_wall_ms.p95_ms ?? 'n/a';
      console.log(`  S10 ${clients} clients${withIngest ? ' + ingest' : ''}: ${searches.throughput_rps} searches/s, wall p95 ${p95} ms, ${searches.errors} errors`);
    }
  }
  return { id: 'S10', scenario: 'concurrent searches, with and without ingest (S9)', levels: results };
}
