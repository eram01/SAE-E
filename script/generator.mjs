#!/usr/bin/env node
/**
 * Database-neutral synthetic dataset. Requires Node.js 20+, no dependencies.
 * Run: node script/generator.mjs --documents 10000 --users 1000 --groups 100 --seed 42
 *
 * Output: UTF-8 JSONL (one object per line), split into numbered parts:
 *   data/documents/part-000001.jsonl
 *   data/users/part-000001.jsonl
 *   data/groups/part-000001.jsonl
 *   data/memberships/part-000001.jsonl
 *   data/acl/part-000001.jsonl
 *   data/manifest.json
 *
 * Record formats (examples):
 * documents:   {"DID":"1","XNAZEVDOKUMENTU":"Document 1", ...}
 * users:       {"user_id":"u00000001","upn":"user1@example.test","profile":"heavy"}
 * groups:      {"group_id":"g00000001","name":"Group 1","scope":"org-wide"}
 * memberships: {"user_id":"u00000001","group_id":"g00000001"}
 * acl:         {"document_id":"1","principal_type":"group",
 *               "principal_id":"g00000001","permission":"read"}
 *
 * Documents use the supplied DOCMETA column names. Unmodelled fields are
 * omitted by default (--nulls keep writes them as null); timestamps are UTC
 * ISO 8601 strings and identifiers are strings. DID values are decimal strings
 * so importers can choose the database's integer/decimal type without losing
 * precision in JSON tooling.
 *
 * ACL semantics: allow-only read grants; direct user grants OR any membership
 * in a granted group permits access. Groups are flat; no deny or inheritance.
 *
 * Access skew (synthetic assumptions, not measured client data):
 * - The first --org-wide-groups groups contain every non-empty user, and each
 *   document grants one of them with probability --org-wide-grant-rate.
 * - Remaining ("regular") groups and directly granted users are chosen with a
 *   Zipf distribution: low IDs are popular. --zipf-exponent 0 is uniform.
 * - The first --heavy-users users belong to --heavy-groups-per-user regular
 *   groups instead of --groups-per-user.
 * - The last --empty-users users have no memberships and no direct grants.
 * manifest.json lists representative principals for benchmark scenarios.
 *
 * Each database importer transforms these same base facts into its own schema
 * or precomputed ACL representation. No effective user access is stored here.
 * Generation streams to disk and retains at most one output chunk in buffers,
 * regardless of document count. The seed and options reproduce the contents.
 * Existing output records are never overwritten; use a new output directory.
 */

import { createWriteStream } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultOutput = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const optionSpecs = {
  documents: { default: 10000, type: 'integer', min: 1 },
  users: { default: 1000, type: 'integer', min: 1 },
  groups: { default: 100, type: 'integer', min: 1 },
  'acl-per-document': { default: 3, type: 'integer', min: 1 },
  'groups-per-user': { default: 2, type: 'integer', min: 1 },
  'heavy-users': { default: 10, type: 'integer', min: 0 },
  'heavy-groups-per-user': { default: 30, type: 'integer', min: 1 },
  'empty-users': { default: 1, type: 'integer', min: 0 },
  'org-wide-groups': { default: 1, type: 'integer', min: 0 },
  'org-wide-grant-rate': { default: 0.02, type: 'number', min: 0, max: 1 },
  'group-grant-rate': { default: 0.8, type: 'number', min: 0, max: 1 },
  'zipf-exponent': { default: 1, type: 'number', min: 0, max: 10 },
  nulls: { default: 'omit', type: 'enum', values: ['omit', 'keep'] },
  'chunk-size': { default: 100000, type: 'integer', min: 1 },
  seed: { default: 42, type: 'integer', min: 0, max: 0xffffffff },
  out: { default: defaultOutput, type: 'path' },
};

const metadataColumns = [
  'DID', 'XCOMMENTS', 'XEXTERNALDATASET', 'XIDCPROFILE', 'XPARTITIONID',
  'XWEBFLAG', 'XSTORAGERULE', 'XHASH', 'XPARENT_DOCUMENT_ID',
  'XALGORITHM_OF_TIMESTAMP', 'XDATE_OF_TIMESTAMP', 'XHASH_FOR_TIMESTAMP',
  'XNAZEVDOKUMENTU', 'XPORADOVECISLOVESPISU', 'XTYPDOKUMENTU', 'XDATUMPM',
  'XDATUMVYDANI', 'XDATUMVYKONATELNOSTI', 'XDATUMDORUCENI',
  'XDATUMPOTVRZENIDORUCENI', 'XDS_MESSAGE_ID', 'XBCVEC',
  'XDATUMODEVZDANIDOSPISOVNY', 'XDRUHVEC', 'XPREDMETRIZENI', 'XROCNIK',
  'XSKARTACNIZNAK', 'XNADRIZENYDOKUMENTID', 'XSUBMISSION_CONTENT_ID',
  'XPRIZNAKANPRILOHA', 'XDATUMSKARTACE', 'XNAZEVSOUBORU', 'XGUIDPODANI',
  'XIDRESITELSKEHOTYMU', 'XFILE_MIME_TYPE', 'XFILE_NAME', 'XSUBMISSION_TYPE',
  'XUSER_AD_GUID', 'XUSER_AD_UPN', 'XRECIPIENT_IDENT', 'XRECIPIENT_REF_NUMBER',
  'XSENDER_IDENT', 'XSENDER_REF_NUMBER', 'XANNOTATION', 'XKATEGORIEDOKUMENTU',
  'XDATUMZMYLNENIDOKUMENTU', 'XSTUPENBEZPECOPRAVNENI',
  'XPLNEURCENYSPISOVYZNAK', 'XSPISOVYZNAK', 'XDATUMVYTVORENI',
  'XTYPENTITY', 'XDRUHENTITY', 'XCISLOSENATU', 'XDRUHPODPISU',
  'XPLATNOSTCASOVEHORAZITKAOD', 'XPLATNOSTCASOVEHORAZITKADO',
  'XMETODANORMALIZACEDOKUMENTU', 'XDIGESTALGORITMUS', 'XIDORGANIZACE',
  'XLIBRARYGUID', 'XUCM10_DID', 'XUCM10_DDOCNAME', 'XUCM10_DCOLLECTIONID',
];

const words = [
  'rizeni', 'spis', 'podani', 'rozhodnuti', 'priloha', 'smlouva', 'faktura',
  'odvolani', 'usneseni', 'vyzva', 'protokol', 'zaznam', 'oznameni', 'navrh',
];

function parseOptions(args) {
  const options = Object.fromEntries(Object.entries(optionSpecs).map(([k, s]) => [k, s.default]));
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].replace(/^--/, '');
    const spec = optionSpecs[key];
    if (!args[i].startsWith('--') || !spec) throw new Error(`Unknown option: ${args[i]}`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for --${key}`);
    }
    if (spec.type === 'path') options[key] = resolve(value);
    else if (spec.type === 'enum') {
      if (!spec.values.includes(value)) throw new Error(`--${key} must be one of: ${spec.values.join(', ')}`);
      options[key] = value;
    } else {
      const pattern = spec.type === 'integer' ? /^\d+$/ : /^\d+(\.\d+)?$/;
      if (!pattern.test(value)) throw new Error(`--${key} must be a non-negative ${spec.type}`);
      options[key] = Number(value);
      if (spec.type === 'integer' && !Number.isSafeInteger(options[key])) {
        throw new Error(`--${key} must be a safe integer`);
      }
      if (options[key] < spec.min || options[key] > (spec.max ?? Infinity)) {
        throw new Error(`--${key} must be between ${spec.min} and ${spec.max ?? 'unlimited'}`);
      }
    }
  }
  const regularGroups = options.groups - options['org-wide-groups'];
  const activeUsers = options.users - options['empty-users'];
  if (regularGroups < 1) throw new Error('--org-wide-groups must be lower than --groups');
  if (activeUsers < 1) throw new Error('--empty-users must be lower than --users');
  if (options['heavy-users'] > activeUsers) {
    throw new Error('--heavy-users cannot exceed --users minus --empty-users');
  }
  if (options['groups-per-user'] > regularGroups) {
    throw new Error('--groups-per-user cannot exceed --groups minus --org-wide-groups');
  }
  if (options['heavy-users'] > 0 && options['heavy-groups-per-user'] > regularGroups) {
    throw new Error('--heavy-groups-per-user cannot exceed --groups minus --org-wide-groups');
  }
  if (options['acl-per-document'] > activeUsers + regularGroups + Math.min(1, options['org-wide-groups'])) {
    throw new Error('--acl-per-document cannot exceed the number of grantable principals');
  }
  for (const count of [
    options.documents * options['acl-per-document'],
    options.users * (options['heavy-groups-per-user'] + options['org-wide-groups']),
  ]) {
    if (!Number.isSafeInteger(count)) throw new Error('Resulting record count exceeds safe integer range');
  }
  return options;
}

// Deterministic PRNG, independent of Node's Math.random implementation.
function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const userId = n => `u${String(n).padStart(8, '0')}`;
const groupId = n => `g${String(n).padStart(8, '0')}`;
const integer = (random, maximum) => Math.floor(random() * maximum) + 1;
const text = (random, minWords, maxWords) => Array.from(
  { length: minWords + integer(random, maxWords - minWords + 1) - 1 },
  () => words[integer(random, words.length) - 1],
).join(' ');
const hex = (random, length) => Array.from({ length }, () => integer(random, 16) - 1)
  .map(digit => digit.toString(16)).join('');

// Returns a sampler of 1..size where value k has weight 1 / k^exponent.
// The cumulative table costs 8 bytes per value; exponent 0 needs no table.
function zipfSampler(random, size, exponent) {
  if (exponent === 0) return () => integer(random, size);
  const cumulative = new Float64Array(size);
  let total = 0;
  for (let k = 1; k <= size; k++) cumulative[k - 1] = total += 1 / k ** exponent;
  return () => {
    const target = random() * total;
    let low = 0;
    let high = size - 1;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (cumulative[middle] < target) low = middle + 1;
      else high = middle;
    }
    return low + 1;
  };
}

// Samples distinct values. Skewed samplers repeat popular values often, so
// after a few collisions walk the range instead of retrying indefinitely.
function takeUnused(sample, size, selected) {
  let candidate = sample();
  for (let attempt = 0; attempt < 16 && selected.has(candidate); attempt++) candidate = sample();
  while (selected.has(candidate)) candidate = candidate % size + 1;
  selected.add(candidate);
  return candidate;
}

async function writeDataset(output, name, records, chunkSize) {
  const directory = join(output, name);
  await mkdir(directory, { recursive: true });
  let stream;
  let completion;
  let count = 0;
  let parts = 0;
  try {
    for (const record of records) {
      if (count % chunkSize === 0) {
        if (stream) {
          stream.end();
          await completion;
        }
        parts++;
        const path = join(directory, `part-${String(parts).padStart(6, '0')}.jsonl`);
        stream = createWriteStream(path, { flags: 'wx', encoding: 'utf8' });
        completion = finished(stream);
        // Keep asynchronous disk errors handled even before the final await.
        completion.catch(() => {});
      }
      if (!stream.write(`${JSON.stringify(record)}\n`)) await once(stream, 'drain');
      count++;
      if (count % 100000 === 0) console.log(`${name}: ${count.toLocaleString()} records`);
    }
    if (stream) {
      stream.end();
      await completion;
    }
  } catch (error) {
    stream?.destroy();
    throw error;
  }
  console.log(`${name}: ${count.toLocaleString()} records in ${parts} part(s)`);
  return { records: count, parts, path: `${name}/part-*.jsonl` };
}

function layout(options) {
  const orgWide = options['org-wide-groups'];
  const activeUsers = options.users - options['empty-users'];
  return {
    orgWide,
    regularGroups: options.groups - orgWide,
    activeUsers,
    profile: i => i > activeUsers ? 'empty' : i <= options['heavy-users'] ? 'heavy' : 'regular',
  };
}

function* users(options) {
  const { profile } = layout(options);
  for (let i = 1; i <= options.users; i++) {
    yield { user_id: userId(i), upn: `user${i}@example.test`, profile: profile(i) };
  }
}

function* groups(options) {
  const { orgWide } = layout(options);
  for (let i = 1; i <= options.groups; i++) {
    yield { group_id: groupId(i), name: `Group ${i}`, scope: i <= orgWide ? 'org-wide' : 'regular' };
  }
}

function* memberships(options, stats) {
  const { orgWide, regularGroups, profile } = layout(options);
  const random = randomSource(options.seed ^ 0x12345678);
  const sample = zipfSampler(random, regularGroups, options['zipf-exponent']);
  for (let i = 1; i <= options.users; i++) {
    const kind = profile(i);
    if (kind === 'empty') continue;
    for (let g = 1; g <= orgWide; g++) {
      stats.groupMembers[g]++;
      yield { user_id: userId(i), group_id: groupId(g) };
    }
    // Round-robin first group keeps every regular group populated.
    const selected = new Set([(i - 1) % regularGroups + 1]);
    const count = kind === 'heavy' ? options['heavy-groups-per-user'] : options['groups-per-user'];
    while (selected.size < count) takeUnused(sample, regularGroups, selected);
    for (const group of selected) {
      stats.groupMembers[orgWide + group]++;
      yield { user_id: userId(i), group_id: groupId(orgWide + group) };
    }
  }
}

function* documents(options) {
  const random = randomSource(options.seed ^ 0x87654321);
  const start = Date.UTC(2015, 0, 1);
  const end = Date.UTC(2026, 0, 1);
  for (let i = 1; i <= options.documents; i++) {
    const owner = integer(random, options.users);
    const created = new Date(start + Math.floor(random() * (end - start))).toISOString();
    const fields = {
      DID: String(i),
      XNAZEVDOKUMENTU: `Document ${i} ${text(random, 1, 6)}`,
      XNAZEVSOUBORU: `document-${i}.pdf`,
      XFILE_NAME: `document-${i}.pdf`,
      XFILE_MIME_TYPE: 'application/pdf',
      XTYPDOKUMENTU: ['contract', 'invoice', 'decision'][integer(random, 3) - 1],
      XDATUMVYTVORENI: created,
      XROCNIK: Number(created.slice(0, 4)),
      XIDORGANIZACE: String(integer(random, 20)),
      XKATEGORIEDOKUMENTU: `category-${integer(random, 10)}`,
      XHASH: hex(random, 30),
      XSPISOVYZNAK: `S${integer(random, 50)}.${integer(random, 20)}`,
      XUSER_AD_GUID: userId(owner),
      XUSER_AD_UPN: `user${owner}@example.test`,
    };
    // Optional long fields approximate the width of real rows.
    if (random() < 0.5) fields.XPREDMETRIZENI = text(random, 3, 25);
    if (random() < 0.2) fields.XANNOTATION = text(random, 10, 250);
    if (random() < 0.1) fields.XCOMMENTS = text(random, 5, 150);
    // The associated user is metadata only; access comes exclusively from ACLs.
    yield options.nulls === 'keep'
      ? Object.fromEntries(metadataColumns.map(column => [column, fields[column] ?? null]))
      : fields;
  }
}

function* acl(options, stats) {
  const { orgWide, regularGroups, activeUsers } = layout(options);
  const random = randomSource(options.seed ^ 0xabcdef01);
  const sampleGroup = zipfSampler(random, regularGroups, options['zipf-exponent']);
  const sampleUser = zipfSampler(random, activeUsers, options['zipf-exponent']);
  const grant = (documentId, type, principal) => ({
    document_id: documentId,
    principal_type: type,
    principal_id: principal,
    permission: 'read',
  });
  for (let i = 1; i <= options.documents; i++) {
    const documentId = String(i);
    const selectedUsers = new Set();
    const selectedGroups = new Set();
    let remaining = options['acl-per-document'];
    if (orgWide > 0 && random() < options['org-wide-grant-rate']) {
      const group = integer(random, orgWide);
      stats.groupDocuments[group]++;
      remaining--;
      yield grant(documentId, 'group', groupId(group));
    }
    for (; remaining > 0; remaining--) {
      let useGroup = random() < options['group-grant-rate'];
      if (selectedGroups.size === regularGroups) useGroup = false;
      if (selectedUsers.size === activeUsers) useGroup = true;
      if (useGroup) {
        const group = orgWide + takeUnused(sampleGroup, regularGroups, selectedGroups);
        stats.groupDocuments[group]++;
        yield grant(documentId, 'group', groupId(group));
      } else {
        const user = takeUnused(sampleUser, activeUsers, selectedUsers);
        stats.userDocuments[user]++;
        yield grant(documentId, 'user', userId(user));
      }
    }
  }
}

function summarizeStats(options, stats) {
  const { orgWide, activeUsers } = layout(options);
  const groupsBySize = Array.from({ length: options.groups }, (_, i) => i + 1)
    .sort((a, b) => stats.groupDocuments[b] - stats.groupDocuments[a]);
  const describeGroup = g => ({
    group_id: groupId(g),
    direct_documents: stats.groupDocuments[g],
    members: stats.groupMembers[g],
  });
  const heavy = options['heavy-users'];
  // The middle of the non-heavy active range sits in the Zipf tail.
  const typical = heavy + Math.max(1, Math.ceil((activeUsers - heavy) / 2));
  return {
    benchmark_principals: {
      heavy_user: heavy > 0 ? userId(1) : null,
      typical_user: typical <= activeUsers ? userId(typical) : null,
      empty_user: options['empty-users'] > 0 ? userId(options.users) : null,
      org_wide_group: orgWide > 0 ? groupId(1) : null,
      largest_regular_group: groupId(orgWide + 1),
      smallest_group: groupId(groupsBySize.at(-1)),
    },
    largest_groups: groupsBySize.slice(0, 5).map(describeGroup),
    smallest_groups: groupsBySize.slice(-3).map(describeGroup),
    top_direct_user_grants: Array.from(stats.userDocuments.slice(1, 4), (count, i) => ({
      user_id: userId(i + 1),
      direct_documents: count,
    })),
  };
}

async function main() {
  if (process.argv.includes('--help')) {
    console.log('Usage: node script/generator.mjs [--option value]');
    for (const [key, spec] of Object.entries(optionSpecs)) console.log(`  --${key} (default: ${spec.default})`);
    return;
  }
  const options = parseOptions(process.argv.slice(2));
  await mkdir(options.out, { recursive: true });
  const entries = await readdir(options.out);
  if (entries.some(entry => entry !== '.gitkeep')) {
    throw new Error(`Output directory must be empty: ${options.out}. Use --out with a new directory.`);
  }
  const stats = {
    groupMembers: new Uint32Array(options.groups + 1),
    groupDocuments: new Uint32Array(options.groups + 1),
    userDocuments: new Uint32Array(options.users + 1),
  };
  const datasets = {};
  for (const [name, generate] of Object.entries({ users, groups, memberships, documents, acl })) {
    datasets[name] = await writeDataset(options.out, name, generate(options, stats), options['chunk-size']);
  }
  const { out, ...configuration } = options;
  await writeFile(join(out, 'manifest.json'), `${JSON.stringify({
    schema_version: 2,
    generator_version: 2,
    format: 'jsonl',
    encoding: 'utf-8',
    configuration,
    acl_semantics: 'allow-only read; direct user OR flat group membership',
    datasets,
    ...summarizeStats(options, stats),
  }, null, 2)}\n`, { flag: 'wx' });
  console.log(`Dataset written to ${options.out}`);
}

main().catch(error => {
  console.error(`Generation failed: ${error.message}`);
  process.exitCode = 1;
});
