-- Applied by the cassandra-init / scylla-init container after the node is
-- healthy. Safe to re-run. Tables are created by the adapter's init()
-- (see api/src/adapters/cassandra.mjs).
-- Single node, so SimpleStrategy with replication factor 1 (works with both
-- Cassandra's "dc1" and Scylla's default "datacenter1"). For a multi-node
-- benchmark switch to NetworkTopologyStrategy with RF 3 and record it.

CREATE KEYSPACE IF NOT EXISTS sare_bench
  WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};

CREATE KEYSPACE IF NOT EXISTS sare_test
  WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};
