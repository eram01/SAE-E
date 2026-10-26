/**
 * PostgreSQL adapter: relational baseline. Owner: TBD.
 * Driver: `npm install pg`. Config: PG_URL (postgres://user:pass@host:5432/db).
 *
 * Suggested starting schema (fan-out on read):
 *   documents(did bigint primary key, <summary columns>, meta jsonb)
 *   acl(did bigint, principal_type char(1), principal_id text, primary key (did, principal_type, principal_id))
 *   principal_documents(principal_key text, did bigint, primary key (principal_key, did))
 *     -- the inverted index; hash-partition by principal_key
 *   memberships(user_id text, group_id text, primary key (user_id, group_id))
 *
 * User search: resolve groups, then
 *   SELECT DISTINCT did FROM principal_documents
 *   WHERE principal_key = ANY($1) AND did > $2 ORDER BY did LIMIT $3
 * and join documents for the page. Variants worth measuring: precomputed
 * user_documents (fan-out on write) and pg_roaringbitmap per principal.
 * Bulk import: COPY ... FROM STDIN, create indexes after loading.
 */
import { createStubAdapter } from './stub.mjs';

export function createPostgresAdapter() {
  return createStubAdapter('postgres');
}
