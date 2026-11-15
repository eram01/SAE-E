// Contract tests: every adapter must return the same answers as a brute-force
// evaluation of the generated dataset. ADAPTER selects the adapter (default
// memory); point database adapters at an EMPTY test database, because the
// test imports a small dataset and then modifies ACLs and memberships.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdapter } from '../src/adapters/index.mjs';
import { readDataset, readManifest } from '../src/dataset.mjs';
import { compareIds } from '../src/ids.mjs';
import { createApiServer } from '../src/server.mjs';

const generator = resolve(dirname(fileURLToPath(import.meta.url)), '../../script/generator.mjs');
let directory, manifest, adapter, server, base;
const expected = { groupsByUser: new Map(), documentsByPrincipal: new Map() };

const api = async (method, path, body) => {
  const response = await fetch(base + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};

async function allDocumentIds(path) {
  const ids = [];
  let after = null;
  do {
    const { status, body } = await api('GET', `${path}?limit=37${after ? `&after=${after}` : ''}`);
    assert.equal(status, 200);
    ids.push(...body.items.map(item => item.DID));
    after = body.next_after;
  } while (after);
  return ids;
}

function expectedForUser(user) {
  const ids = new Set(expected.documentsByPrincipal.get(`user:${user}`));
  for (const group of expected.groupsByUser.get(user) ?? []) {
    for (const did of expected.documentsByPrincipal.get(`group:${group}`) ?? []) ids.add(did);
  }
  return [...ids].sort(compareIds);
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'sae-e-test-'));
  execFileSync(process.execPath, [generator,
    '--documents', '2000', '--users', '200', '--groups', '40', '--heavy-users', '2',
    '--heavy-groups-per-user', '15', '--org-wide-grant-rate', '0.1', '--seed', '7', '--out', directory]);
  manifest = await readManifest(directory);
  for await (const { user_id, group_id } of readDataset(directory, 'memberships')) {
    if (!expected.groupsByUser.has(user_id)) expected.groupsByUser.set(user_id, []);
    expected.groupsByUser.get(user_id).push(group_id);
  }
  for await (const grant of readDataset(directory, 'acl')) {
    const key = `${grant.principal_type}:${grant.principal_id}`;
    if (!expected.documentsByPrincipal.has(key)) expected.documentsByPrincipal.set(key, []);
    expected.documentsByPrincipal.get(key).push(grant.document_id);
  }
  adapter = await createAdapter(process.env.ADAPTER ?? 'memory');
  await adapter.importDataset(directory);
  server = createApiServer(adapter).listen(0);
  base = `http://localhost:${server.address().port}`;
});

after(async () => {
  await new Promise(done => server?.close(done));
  await adapter?.close();
  await rm(directory, { recursive: true, force: true });
});

test('health reports the adapter', async () => {
  const { status, body } = await api('GET', '/health');
  assert.equal(status, 200);
  assert.equal(body.adapter, adapter.name);
});

test('user search matches brute force for each benchmark profile', async () => {
  const { heavy_user, typical_user, empty_user } = manifest.benchmark_principals;
  for (const user of [heavy_user, typical_user, empty_user]) {
    assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), expectedForUser(user), user);
  }
  assert.equal(expectedForUser(empty_user).length, 0);
  assert.ok(expectedForUser(heavy_user).length > expectedForUser(typical_user).length);
});

test('group search matches brute force', async () => {
  const { org_wide_group, largest_regular_group } = manifest.benchmark_principals;
  for (const group of [org_wide_group, largest_regular_group]) {
    const want = [...expected.documentsByPrincipal.get(`group:${group}`)].sort(compareIds);
    assert.deepEqual(await allDocumentIds(`/groups/${group}/documents`), want, group);
  }
});

test('search returns summary fields by default and honours ?fields=', async () => {
  const user = manifest.benchmark_principals.heavy_user;
  const summary = (await api('GET', `/users/${user}/documents?limit=1`)).body.items[0];
  assert.deepEqual(Object.keys(summary), ['DID', 'XNAZEVDOKUMENTU', 'XTYPDOKUMENTU', 'XDATUMVYTVORENI']);
  const custom = (await api('GET', `/users/${user}/documents?limit=1&fields=XHASH`)).body.items[0];
  assert.deepEqual(Object.keys(custom), ['DID', 'XHASH']);
});

test('adding and removing a grant changes access', async () => {
  const user = manifest.benchmark_principals.empty_user;
  const grant = { principal_type: 'user', principal_id: user };
  assert.equal((await api('POST', '/documents/5/acl', grant)).status, 201);
  assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), ['5']);
  const acl = (await api('GET', '/documents/5/acl')).body.acl;
  assert.ok(acl.some(entry => entry.principal_id === user));
  assert.equal((await api('DELETE', `/documents/5/acl/user/${user}`)).status, 204);
  assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), []);
  assert.equal((await api('DELETE', `/documents/5/acl/user/${user}`)).status, 404);
});

test('changing memberships changes access', async () => {
  const user = manifest.benchmark_principals.empty_user;
  const group = manifest.benchmark_principals.smallest_group;
  const { body } = await api('PUT', `/users/${user}/groups`, { group_ids: [group] });
  assert.deepEqual(body.group_ids, [group]);
  const want = [...expected.documentsByPrincipal.get(`group:${group}`)].sort(compareIds);
  assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), want);
  await api('PUT', `/users/${user}/groups`, { group_ids: [] });
  assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), []);
});

test('access through several paths survives removing one of them', async () => {
  const user = manifest.benchmark_principals.empty_user;
  const group = manifest.benchmark_principals.smallest_group;
  const groupDocuments = [...expected.documentsByPrincipal.get(`group:${group}`)].sort(compareIds);
  const did = groupDocuments[0];
  await api('PUT', `/users/${user}/groups`, { group_ids: [group] });
  assert.equal((await api('POST', `/documents/${did}/acl`, { principal_type: 'user', principal_id: user })).status, 201);
  assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), groupDocuments);
  // Direct grant gone, the group still grants the document.
  assert.equal((await api('DELETE', `/documents/${did}/acl/user/${user}`)).status, 204);
  assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), groupDocuments);
  // Membership gone, the direct grant still grants the document.
  await api('POST', `/documents/${did}/acl`, { principal_type: 'user', principal_id: user });
  await api('PUT', `/users/${user}/groups`, { group_ids: [] });
  assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), [did]);
  // A new grant to the group reaches its members; removing it takes access away.
  await api('PUT', `/users/${user}/groups`, { group_ids: [group] });
  const extra = '6';
  if (!groupDocuments.includes(extra)) {
    assert.equal((await api('POST', `/documents/${extra}/acl`, { principal_type: 'group', principal_id: group })).status, 201);
    assert.ok((await allDocumentIds(`/users/${user}/documents`)).includes(extra));
    assert.equal((await api('DELETE', `/documents/${extra}/acl/group/${group}`)).status, 204);
  }
  assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), groupDocuments);
  await api('DELETE', `/documents/${did}/acl/user/${user}`);
  await api('PUT', `/users/${user}/groups`, { group_ids: [] });
  assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), []);
});

test('documents can be created, read and updated', async () => {
  const user = manifest.benchmark_principals.empty_user;
  const document = { DID: '999999', XNAZEVDOKUMENTU: 'New document', XTYPDOKUMENTU: 'invoice' };
  const created = await api('POST', '/documents', { document, acl: [{ principal_type: 'user', principal_id: user }] });
  assert.equal(created.status, 201);
  assert.equal((await api('POST', '/documents', { document })).status, 409);
  assert.equal((await api('PATCH', '/documents/999999', { XTYPDOKUMENTU: 'decision' })).body.XTYPDOKUMENTU, 'decision');
  assert.equal((await api('GET', '/documents/999999')).body.XNAZEVDOKUMENTU, 'New document');
  assert.deepEqual(await allDocumentIds(`/users/${user}/documents`), ['999999']);
});

test('invalid requests are rejected', async () => {
  assert.equal((await api('GET', '/documents/abc')).status, 400);
  assert.equal((await api('GET', '/documents/123456789')).status, 404);
  assert.equal((await api('GET', '/users/u1/documents?limit=0')).status, 400);
  assert.equal((await api('POST', '/documents/1/acl', { principal_type: 'role', principal_id: 'x' })).status, 400);
  assert.equal((await api('DELETE', '/documents')).status, 405);
  assert.equal((await api('GET', '/nope')).status, 404);
});
