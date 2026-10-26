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
 * users:       {"user_id":"u00000001","upn":"user1@example.test"}
 * groups:      {"group_id":"g00000001","name":"Group 1"}
 * memberships: {"user_id":"u00000001","group_id":"g00000001"}
 * acl:         {"document_id":"1","principal_type":"group",
 *               "principal_id":"g00000001","permission":"read"}
 *
 * Documents retain all supplied DOCMETA column names. Unmodelled fields are
 * null; timestamps are UTC ISO 8601 strings and identifiers are strings.
 * DID values are decimal strings so importers can choose the database's
 * integer/decimal type without losing precision in JSON tooling.
 *
 * ACL semantics: allow-only read grants; direct user grants OR any membership
 * in a granted group permits access. Groups are flat; no deny or inheritance.
 * Users have one guaranteed group and optionally additional distinct groups.
 * Grants choose groups approximately 80% of the time; duplicates per document
 * are excluded. These are synthetic assumptions, not measured client data.
 * This baseline uses uniform choices, not realistic production access skew.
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
const defaults = {
  documents: 10000,
  users: 1000,
  groups: 100,
  'acl-per-document': 3,
  'groups-per-user': 2,
  'chunk-size': 100000,
  seed: 42,
  out: defaultOutput,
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

function parseOptions(args) {
  const options = { ...defaults };
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].replace(/^--/, '');
    if (!args[i].startsWith('--') || !Object.hasOwn(defaults, key)) {
      throw new Error(`Unknown option: ${args[i]}`);
    }
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for --${key}`);
    }
    if (key === 'out') options.out = resolve(value);
    else {
      if (!/^\d+$/.test(value)) throw new Error(`--${key} must be an integer`);
      options[key] = Number(value);
      const minimum = key === 'seed' ? 0 : 1;
      if (!Number.isSafeInteger(options[key]) || options[key] < minimum) {
        throw new Error(`--${key} must be a safe integer >= ${minimum}`);
      }
    }
  }
  if (options.seed > 0xffffffff) throw new Error('--seed must be <= 4294967295');
  if (options['groups-per-user'] > options.groups) {
    throw new Error('--groups-per-user cannot exceed --groups');
  }
  if (options['acl-per-document'] > options.users + options.groups) {
    throw new Error('--acl-per-document cannot exceed users + groups');
  }
  for (const count of [
    options.documents * options['acl-per-document'],
    options.users * options['groups-per-user'],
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

// Walk a range from a random start to find distinct values without repeated
// random retries when almost all possible values have already been selected.
function takeUnused(random, size, selected) {
  let candidate = integer(random, size);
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

function* users(options) {
  for (let i = 1; i <= options.users; i++) {
    yield { user_id: userId(i), upn: `user${i}@example.test` };
  }
}

function* groups(options) {
  for (let i = 1; i <= options.groups; i++) {
    yield { group_id: groupId(i), name: `Group ${i}` };
  }
}

function* memberships(options) {
  const random = randomSource(options.seed ^ 0x12345678);
  for (let i = 1; i <= options.users; i++) {
    const selected = new Set([(i - 1) % options.groups + 1]);
    yield { user_id: userId(i), group_id: groupId([...selected][0]) };
    for (let j = 1; j < options['groups-per-user']; j++) {
      const group = takeUnused(random, options.groups, selected);
      yield { user_id: userId(i), group_id: groupId(group) };
    }
  }
}

function* documents(options) {
  const random = randomSource(options.seed ^ 0x87654321);
  const start = Date.UTC(2015, 0, 1);
  const end = Date.UTC(2026, 0, 1);
  for (let i = 1; i <= options.documents; i++) {
    const document = Object.fromEntries(metadataColumns.map(column => [column, null]));
    const owner = integer(random, options.users);
    const created = new Date(start + Math.floor(random() * (end - start))).toISOString();
    Object.assign(document, {
      DID: String(i),
      XNAZEVDOKUMENTU: `Document ${i}`,
      XNAZEVSOUBORU: `document-${i}.pdf`,
      XFILE_NAME: `document-${i}.pdf`,
      XFILE_MIME_TYPE: 'application/pdf',
      XTYPDOKUMENTU: ['contract', 'invoice', 'decision'][integer(random, 3) - 1],
      XDATUMVYTVORENI: created,
      XROCNIK: Number(created.slice(0, 4)),
      XIDORGANIZACE: String(integer(random, 20)),
      XKATEGORIEDOKUMENTU: `category-${integer(random, 10)}`,
      XUSER_AD_GUID: userId(owner),
      XUSER_AD_UPN: `user${owner}@example.test`,
    });
    // The associated user is metadata only; access comes exclusively from ACLs.
    yield document;
  }
}

function* acl(options) {
  const random = randomSource(options.seed ^ 0xabcdef01);
  for (let i = 1; i <= options.documents; i++) {
    const selectedUsers = new Set();
    const selectedGroups = new Set();
    for (let j = 0; j < options['acl-per-document']; j++) {
      let useGroup = random() < 0.8;
      if (selectedGroups.size === options.groups) useGroup = false;
      if (selectedUsers.size === options.users) useGroup = true;
      const principal = useGroup
        ? groupId(takeUnused(random, options.groups, selectedGroups))
        : userId(takeUnused(random, options.users, selectedUsers));
      yield {
        document_id: String(i),
        principal_type: useGroup ? 'group' : 'user',
        principal_id: principal,
        permission: 'read',
      };
    }
  }
}

async function main() {
  if (process.argv.includes('--help')) {
    console.log('Usage: node script/generator.mjs [--option value]');
    for (const [key, value] of Object.entries(defaults)) console.log(`  --${key} (default: ${value})`);
    return;
  }
  const options = parseOptions(process.argv.slice(2));
  await mkdir(options.out, { recursive: true });
  const entries = await readdir(options.out);
  if (entries.some(entry => entry !== '.gitkeep')) {
    throw new Error(`Output directory must be empty: ${options.out}. Use --out with a new directory.`);
  }
  const datasets = {};
  for (const [name, generate] of Object.entries({ users, groups, memberships, documents, acl })) {
    datasets[name] = await writeDataset(options.out, name, generate(options), options['chunk-size']);
  }
  const { out, ...configuration } = options;
  await writeFile(join(out, 'manifest.json'), `${JSON.stringify({
    schema_version: 1,
    generator_version: 1,
    format: 'jsonl',
    encoding: 'utf-8',
    configuration,
    acl_semantics: 'allow-only read; direct user OR flat group membership',
    datasets,
  }, null, 2)}\n`, { flag: 'wx' });
  console.log(`Dataset written to ${options.out}`);
}

main().catch(error => {
  console.error(`Generation failed: ${error.message}`);
  process.exitCode = 1;
});
