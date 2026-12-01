import { defineConfig } from 'vitest/config';
// Test files run one at a time: 0004_roles.sql creates the cluster-wide role ledger_app, and
// CREATE ROLE from two databases at once would race (advisory locks are per database).
export default defineConfig({ test: { include: ['test/**/*.test.ts'], fileParallelism: false, testTimeout: 30000, hookTimeout: 30000 } });
