/**
 * Cassandra / ScyllaDB adapter: wide-column store. Owner: TBD.
 * Driver: `npm install cassandra-driver`. Config: CASSANDRA_CONTACT_POINTS,
 * CASSANDRA_DATACENTER, CASSANDRA_KEYSPACE.
 *
 * Suggested starting tables (one table per query):
 *   documents_by_id ((did), ...metadata)
 *   acl_by_document ((did), principal_type, principal_id)
 *   documents_by_principal ((principal_key, bucket), did, <summary columns>)
 *     -- clustering by did ASC; bucket = did / BUCKET_SIZE caps partition size
 *   groups_by_user ((user_id), group_id)
 *
 * User search: query each of the user's principals bucket by bucket and
 * merge-sort the streams by did, deduplicating, until the page is full.
 * Hot groups (org-wide) are the main risk; measure partition sizes.
 */
import { createStubAdapter } from './stub.mjs';

export function createCassandraAdapter() {
  return createStubAdapter('cassandra');
}
