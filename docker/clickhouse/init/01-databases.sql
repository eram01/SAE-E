-- Runs once, when the clickhouse-data volume is empty.
-- sare_test is for `npm test`; sare_bench for benchmarks.
CREATE DATABASE IF NOT EXISTS sare_bench;
CREATE DATABASE IF NOT EXISTS sare_test;
