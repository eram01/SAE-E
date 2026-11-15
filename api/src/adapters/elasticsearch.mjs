/**
 * Elasticsearch / OpenSearch adapter: search index. Owner: TBD.
 * Driver: `npm install @elastic/elasticsearch` (or @opensearch-project/opensearch).
 * Config: ES_URL, ES_INDEX.
 *
 * Suggested starting mapping: one document per DID with metadata plus a
 * `principals` keyword array such as ["user:u00000001", "group:g00000002"].
 * Memberships live in a small separate index.
 *
 * User search: resolve groups, then a `terms` filter on `principals`,
 * sorted by DID with `search_after` for paging (no scoring needed).
 * ACL changes rewrite the document's `principals` array; measure the
 * update cost and refresh interval impact. Bulk import: the _bulk API.
 */
import { readDataset } from '../dataset.mjs';
import { principalKey, project } from '../ids.mjs';
import { createStubAdapter } from './stub.mjs';
import { conflict } from '../errors.mjs';

// documents/ and acl/ are both written in DID order, and the grants of one
// document are consecutive. Reading both streams side by side attaches each
// document's grants without holding the ACL in memory.
async function* documentsWithPrincipals(directory) {
  const grants = readDataset(directory, 'acl');
  let next = await grants.next();
  for await (const document of readDataset(directory, 'documents')) {
    const principals = [];
    while (!next.done && next.value.document_id === document.DID) {
      principals.push(principalKey(next.value.principal_type, next.value.principal_id));
      next = await grants.next();
    }
    yield { ...document, principals };
  }
  if (!next.done) {
    throw new Error(`ACL grant for unknown or out-of-order document ${next.value.document_id}`);
  }
}

// Moves the listed top-level keys into `body`, the request shape the
// OpenSearch client expects ({ index, body: { query, ... } }).
function moveToBody(params = {}, keys) {
  const rest = { ...params };
  const body = {};
  for (const key of keys) {
    if (key in rest) {
      body[key] = rest[key];
      delete rest[key];
    }
  }
  return Object.keys(body).length ? { ...rest, body } : rest;
}

// Wraps the OpenSearch client so it accepts the same calls as the
// Elasticsearch 8 client and returns the response body directly.
// Only the methods this adapter uses are mapped.
function openSearchCompat(client) {
  const call = (method, toRequest = params => params) =>
    async (params, options) => (await method(toRequest(params), options)).body;

  return {
    ping: call(client.ping.bind(client)),
    get: call(client.get.bind(client)),
    count: call(client.count.bind(client)),
    search: call(client.search.bind(client),
      params => moveToBody(params, ['query', 'sort', 'search_after', '_source', 'track_total_hits', 'size'])),
    create: call(client.create.bind(client), ({ document, ...rest }) => ({ ...rest, body: document })),
    index: call(client.index.bind(client), ({ document, ...rest }) => ({ ...rest, body: document })),
    update: call(client.update.bind(client), params => moveToBody(params, ['doc', 'script', '_source'])),
    indices: {
      exists: call(client.indices.exists.bind(client.indices)),
      create: call(client.indices.create.bind(client.indices), params => moveToBody(params, ['settings', 'mappings'])),
      delete: call(client.indices.delete.bind(client.indices)),
      putSettings: call(client.indices.putSettings.bind(client.indices),
        ({ settings, ...rest }) => ({ ...rest, body: settings })),
      refresh: call(client.indices.refresh.bind(client.indices)),
      forcemerge: call(client.indices.forcemerge.bind(client.indices)),
    },
    helpers: client.helpers,
    close: () => client.close(),
  };
}

export function createElasticsearchAdapter(config = {}, engine = 'elasticsearch') {
  const url = config.ES_URL ?? 'http://localhost:9200';
  const prefix = config.ES_INDEX ?? 'sare_bench';        // sare_test for npm test
  const documentsIndex = `${prefix}_documents`;
  const membershipsIndex = `${prefix}_memberships`;
  const reset = ['1', 'true'].includes(config.ES_RESET);
  const refresh = config.ES_REFRESH ?? 'wait_for'
  let client;

  const indexDefinitions = {
    [documentsIndex]: {
      settings: {
        number_of_shards: 1,
        number_of_replicas: 0,
        'index.sort.field': 'DID',
        'index.sort.order': 'asc',
      },
      mappings: {
        dynamic: false,
        properties: {
          DID: { type: 'long' },
          principals: { type: 'keyword' },
        },
      },
    },
    [membershipsIndex]: {
      settings: { number_of_shards: 1, number_of_replicas: 0 },
      mappings: {
        dynamic: false,
        properties: { groups: { type: 'keyword' } },
      },
    },
  };

  async function createIndexIfMissing(index, body) {
    if (await client.indices.exists({ index })) return;
    await client.indices.create({ index, ...body });
  }

  async function createIndices() {
    for (const [index, body] of Object.entries(indexDefinitions)) {
      await createIndexIfMissing(index, body);
    }
  }

    async function groupsOf(userId) {
    const response = await client.get({ index: membershipsIndex, id: userId }, { ignore: [404] });
    return response.found ? response._source.groups : [];
  }

  // One page of documents granted to any of `principals`, ordered by DID.
  async function findPage(principals, { limit, after, fields }) {
    const response = await client.search({
      index: documentsIndex,
      size: limit,
      query: { bool: { filter: { terms: { principals } } } },
      sort: [{ DID: 'asc' }],
      ...(after !== null && { search_after: [Number(after)] }),
      _source: fields === '*' ? { excludes: ['principals'] } : fields,
      track_total_hits: false,
    });
    const documents = response.hits.hits.map(hit => hit._source);
    return fields === '*' ? documents : documents.map(document => project(document, fields));
  }

  // The stored record of one document, or null when it does not exist.
  async function getSource(did, options = {}) {
    const response = await client.get({ index: documentsIndex, id: did, ...options }, { ignore: [404] });
    return response.found ? response._source : null;
  }

  // "group:g00000002" -> { principal_type: 'group', principal_id: 'g00000002', permission: 'read' }
  function grantFromKey(key) {
    const separator = key.indexOf(':');
    return { principal_type: key.slice(0, separator), principal_id: key.slice(separator + 1), permission: 'read' };
  }

  // Methods not listed here still answer 501 (from the stub).
  return createStubAdapter(engine, {
    async init() {
      // Imported here so the other adapters run without this package.
      if (engine === 'opensearch') {
        const { Client } = await import('@opensearch-project/opensearch');
        client = openSearchCompat(new Client({ node: url }));
      } else {
        const { Client } = await import('@elastic/elasticsearch');
        client = new Client({ node: url });
      }
      await client.ping();
      await createIndices();
    },

    async close() {
      await client?.close();
    },

    async importDataset(directory) {
      const { count } = await client.count({ index: documentsIndex });
      if (count > 0 && !reset) {
        throw new Error('importDataset needs an empty index (ES_RESET=1 replaces the data)');
      }
      await client.indices.delete({ index: [documentsIndex, membershipsIndex], ignore_unavailable: true });
      await createIndices();

      // 1. Memberships: small enough to group in memory, one record per user.
      const groupsByUser = new Map();
      for await (const { user_id, group_id } of readDataset(directory, 'memberships')) {
        if (!groupsByUser.has(user_id)) groupsByUser.set(user_id, []);
        groupsByUser.get(user_id).push(group_id);
      }

      // 2. No refreshes during the load: new segments are only made searchable at the end.
      const indices = [documentsIndex, membershipsIndex];
      await client.indices.putSettings({ index: indices, settings: { refresh_interval: '-1' } });

      const failures = [];
      const bulk = (datasource, idOf, index) => client.helpers.bulk({
        datasource,
        onDocument: record => ({ index: { _index: index, _id: idOf(record) } }),
        onDrop: failure => failures.push(failure),
        flushBytes: 5_000_000,
        concurrency: 4,
      });

      await bulk(
        [...groupsByUser].map(([user_id, groups]) => ({ user_id, groups })),
        record => record.user_id,
        membershipsIndex,
      );
      await bulk(documentsWithPrincipals(directory), document => document.DID, documentsIndex);

      if (failures.length) {
        throw new Error(`${failures.length} records failed to import, first: ${JSON.stringify(failures[0].error)}`);
      }

      // 3. Back to the default refresh interval, make everything searchable,
      //    and merge segments so searches start from a compact index.
      await client.indices.putSettings({ index: indices, settings: { refresh_interval: null } });
      await client.indices.refresh({ index: indices });
      await client.indices.forcemerge({ index: documentsIndex, max_num_segments: 1 });
    },

    async getMemberships(userId) {
      return [...await groupsOf(userId)].sort();
    },

    async findDocumentsForUser(userId, page) {
      const groups = await groupsOf(userId);
      const principals = [principalKey('user', userId), ...groups.map(group => principalKey('group', group))];
      return findPage(principals, page);
    },

    async findDocumentsForGroup(groupId, page) {
      return findPage([principalKey('group', groupId)], page);
    },

        async getDocument(did) {
      return getSource(did, { _source_excludes: ['principals'] });
    },

    async createDocument(document, grants) {
      const principals = [...new Set(grants.map(grant => principalKey(grant.principal_type, grant.principal_id)))];
      try {
        await client.create({ index: documentsIndex, id: document.DID, document: { ...document, principals }, refresh });
      } catch (error) {
        if (error.meta?.statusCode === 409) throw conflict(`Document ${document.DID} already exists`);
        throw error;
      }
      return document;
    },

    async updateDocument(did, changes) {
      const { principals, ...fields } = changes;   // the ACL is changed only through addGrant / removeGrant
      try {
        const response = await client.update({
          index: documentsIndex,
          id: did,
          doc: { ...fields, DID: did },
          _source: { excludes: ['principals'] },
          retry_on_conflict: 3,
          refresh,
        });
        return response.get._source;
      } catch (error) {
        if (error.meta?.statusCode === 404) return null;
        throw error;
      }
    },

        async getAcl(did) {
      const source = await getSource(did, { _source: ['principals'] });
      return source ? source.principals.map(grantFromKey) : null;
    },

    async addGrant(did, grant) {
      try {
        await client.update({
          index: documentsIndex,
          id: did,
          script: {
            source: `if (ctx._source.principals.contains(params.key)) { ctx.op = 'noop' }
                     else { ctx._source.principals.add(params.key) }`,
            params: { key: principalKey(grant.principal_type, grant.principal_id) },
          },
          retry_on_conflict: 3,
          refresh,
        });
        return true;
      } catch (error) {
        if (error.meta?.statusCode === 404) return false;
        throw error;
      }
    },

    async removeGrant(did, type, principalId) {
      try {
        const response = await client.update({
          index: documentsIndex,
          id: did,
          script: {
            source: `int i = ctx._source.principals.indexOf(params.key);
                     if (i < 0) { ctx.op = 'noop' } else { ctx._source.principals.remove(i) }`,
            params: { key: principalKey(type, principalId) },
          },
          retry_on_conflict: 3,
          refresh,
        });
        return response.result === 'updated';
      } catch (error) {
        if (error.meta?.statusCode === 404) return false;
        throw error;
      }
    },

    async setMemberships(userId, groupIds) {
      await client.index({ index: membershipsIndex, id: userId, document: { groups: groupIds } });
    },
  });
}