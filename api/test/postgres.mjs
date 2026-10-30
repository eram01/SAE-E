// Runs the contract tests against the sare_test database for both PostgreSQL
// variants (or the adapters given as arguments), replacing their data each
// time. PG_URL is deliberately ignored, so a shell that points at sare_bench
// cannot reset it; PG_TEST_URL overrides the target. PG_USER, PG_PASSWORD and
// PG_PORT are read from the repository's .env if present.
// Usage: npm run test:postgres [-- postgres-fanout-write]
//        (after `docker compose --profile postgres up -d`)
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { connectionUrl } from '../src/adapters/postgres.mjs';

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const adapters = process.argv.length > 2 ? process.argv.slice(2) : ['postgres', 'postgres-fanout-write'];
const tests = fileURLToPath(new URL('api.test.mjs', import.meta.url));
let failed = false;
for (const adapter of adapters) {
  console.log(`# adapter ${adapter}`);
  const env = {
    ...process.env,
    ADAPTER: adapter,
    PG_URL: process.env.PG_TEST_URL ?? connectionUrl(process.env, 'sare_test'),
    PG_RESET: '1',
  };
  const { status } = spawnSync(process.execPath, ['--test', tests], { env, stdio: 'inherit' });
  failed ||= status !== 0;
}
process.exit(failed ? 1 : 0);
