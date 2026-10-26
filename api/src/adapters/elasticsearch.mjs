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

export function createElasticsearchAdapter() {
  return createStubAdapter('elasticsearch');
}
