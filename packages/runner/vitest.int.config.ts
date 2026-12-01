import { defineConfig } from 'vitest/config';
// Integration tests: Anvil + `forge script` + PostgreSQL (TEST_DATABASE_URL). Files run one at a time:
// migrations create the cluster-wide role ledger_app, and CREATE ROLE from two databases at once races.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 120000,
    hookTimeout: 180000,
  },
});
