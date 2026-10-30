// Runs the contract tests against the sare_test database, replacing its data
// each time. PG_URL is deliberately ignored, so a shell that points at
// sare_bench cannot reset it; PG_TEST_URL overrides the target. PG_USER,
// PG_PASSWORD and PG_PORT are read from the repository's .env if present.
// Usage: npm run test:postgres   (after `docker compose --profile postgres up -d`)
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { connectionUrl } from '../src/adapters/postgres.mjs';

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = {
  ...process.env,
  ADAPTER: 'postgres',
  PG_URL: process.env.PG_TEST_URL ?? connectionUrl(process.env, 'sare_test'),
  PG_RESET: '1',
};
const tests = fileURLToPath(new URL('api.test.mjs', import.meta.url));
const { status } = spawnSync(process.execPath, ['--test', tests], { env, stdio: 'inherit' });
process.exit(status ?? 1);
