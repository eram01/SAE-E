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
import { createStubAdapter } from './stub.mjs';

export function createElasticsearchAdapter(config = {}) {
  const url = config.ES_URL ?? 'http://localhost:9200';
  const prefix = config.ES_INDEX ?? 'sare_bench';        // sare_test for npm test
  const documentsIndex = `${prefix}_documents`;
  const membershipsIndex = `${prefix}_memberships`;
  let client;

  async function createIndexIfMissing(index, body) {
    if (await client.indices.exists({ index })) return;
    await client.indices.create({ index, ...body });
  }

  // Methods not listed here still answer 501 (from the stub).
  return createStubAdapter('elasticsearch', {
    async init() {
      // Imported here so the other adapters run without this package.
      const { Client } = await import('@elastic/elasticsearch');
      client = new Client({ node: url });
      await client.ping();

      await createIndexIfMissing(documentsIndex, {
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
      });

      await createIndexIfMissing(membershipsIndex, {
        settings: { number_of_shards: 1, number_of_replicas: 0 },
        mappings: {
          dynamic: false,
          properties: { groups: { type: 'keyword' } },
        },
      });
    },

    async close() {
      await client?.close();
    },
  });
}