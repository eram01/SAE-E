-- Runs once, when the postgres-data volume is empty.
-- sare_bench is created by POSTGRES_DB. sare_test is for `npm test`, which
-- modifies data and must never run against sare_bench.
-- Tables are created by the adapter's init() (see api/src/adapters/postgres.mjs).

CREATE DATABASE sare_test;

\connect sare_bench
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

\connect sare_test
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

-- TODO: add extensions needed by adapter variants, e.g. roaringbitmap
-- (needs a custom image; see docker/postgres/README.md).
