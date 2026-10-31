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
import { principalKey } from '../ids.mjs';
import { createStubAdapter } from './stub.mjs';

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

export function createElasticsearchAdapter(config = {}) {
  const url = config.ES_URL ?? 'http://localhost:9200';
  const prefix = config.ES_INDEX ?? 'sare_bench';        // sare_test for npm test
  const documentsIndex = `${prefix}_documents`;
  const membershipsIndex = `${prefix}_memberships`;
  const reset = ['1', 'true'].includes(config.ES_RESET);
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

  // Methods not listed here still answer 501 (from the stub).
  return createStubAdapter('elasticsearch', {
    async init() {
      // Imported here so the other adapters run without this package.
      const { Client } = await import('@elastic/elasticsearch');
      client = new Client({ node: url });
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
  });
}