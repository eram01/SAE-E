/**
 * Storage adapter contract. Every database implements the same async methods,
 * so the REST API, contract tests, and benchmarks stay identical across them.
 *
 * Types:
 *   Document = DOCMETA record, { DID: string, ...columns }
 *   Grant    = { principal_type: 'user' | 'group', principal_id: string, permission: 'read' }
 *   Page     = { limit: number, after: string | null, fields: string[] | '*' }
 *
 * init()                                   connect, create schema if missing
 * close()                                  release connections
 * importDataset(directory)                 bulk-load a generator dataset into an empty store
 * getDocument(did)                         -> Document | null
 * createDocument(document, grants)         409 (conflict) if DID exists
 * updateDocument(did, changes)             merge fields; -> Document | null
 * getAcl(did)                              -> Grant[] | null when the document is missing
 * addGrant(did, grant)                     -> false when the document is missing
 * removeGrant(did, type, principalId)      -> false when the document or grant is missing
 * getMemberships(userId)                   -> groupId[] (empty for unknown users)
 * setMemberships(userId, groupIds)         replace the user's groups
 * findDocumentsForUser(userId, page)       -> Document[]  (direct OR via any group)
 * findDocumentsForGroup(groupId, page)     -> Document[]
 *
 * Search results are ordered by numeric DID ascending, contain only documents
 * with DID > page.after, are deduplicated, hold at most page.limit items, and
 * are projected to page.fields. Adapters may precompute access however they
 * like (fan-out on read, on write, bitmaps...) as long as results match.
 * Errors from ../errors.mjs map to HTTP statuses; anything else becomes 500.
 */
import { createMemoryAdapter } from './memory.mjs';
import { createPostgresAdapter } from './postgres.mjs';
import { createCassandraAdapter } from './cassandra.mjs';
import { createElasticsearchAdapter } from './elasticsearch.mjs';
import { createClickhouseAdapter } from './clickhouse.mjs';

export const adapterMethods = [
  'init', 'close', 'importDataset', 'getDocument', 'createDocument', 'updateDocument',
  'getAcl', 'addGrant', 'removeGrant', 'getMemberships', 'setMemberships',
  'findDocumentsForUser', 'findDocumentsForGroup',
];

const factories = {
  memory: createMemoryAdapter,
  postgres: createPostgresAdapter,
  'postgres-fanout-write': config => createPostgresAdapter(config, 'fanout-write'),
  cassandra: createCassandraAdapter,
  elasticsearch: createElasticsearchAdapter,
  opensearch: config => createElasticsearchAdapter(config, 'opensearch'),
  clickhouse: createClickhouseAdapter,
};

export async function createAdapter(name, config = process.env) {
  const factory = factories[name];
  if (!factory) throw new Error(`Unknown adapter "${name}". Available: ${Object.keys(factories).join(', ')}`);
  const adapter = factory(config);
  const missing = adapterMethods.filter(method => typeof adapter[method] !== 'function');
  if (missing.length) throw new Error(`Adapter "${name}" is missing: ${missing.join(', ')}`);
  await adapter.init();
  return adapter;
}
