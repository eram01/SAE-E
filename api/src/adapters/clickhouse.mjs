/**
 * ClickHouse adapter: columnar append-only store. Owner: TBD (optional).
 * Driver: `npm install @clickhouse/client`. Config: CLICKHOUSE_URL.
 *
 * Suggested starting tables:
 *   documents ENGINE = MergeTree ORDER BY did
 *   principal_documents(principal_key, did) ENGINE = MergeTree ORDER BY (principal_key, did)
 *   memberships ENGINE = ReplacingMergeTree ORDER BY (user_id, group_id)
 * Alternative: AggregatingMergeTree with groupBitmap(did) per principal;
 * a user's access is bitmapOr over their principals.
 *
 * Revoking a grant needs a lightweight DELETE or a tombstone row; measure it,
 * because ClickHouse is optimised for appends.
 */
import { createStubAdapter } from './stub.mjs';

export function createClickhouseAdapter() {
  return createStubAdapter('clickhouse');
}
