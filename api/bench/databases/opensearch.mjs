// Benchmark hooks for the OpenSearch variant of the Elasticsearch adapter.
// Same API, indices and statistics; only the Compose service differs.
import { info as elasticsearchInfo } from './elasticsearch.mjs';

export { namespace, env, storage, importInApi } from './elasticsearch.mjs';

export const adapters = ['opensearch'];

export const service = 'opensearch';

export function info() {
  return elasticsearchInfo('OpenSearch');
}
