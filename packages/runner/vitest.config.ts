import { defineConfig } from 'vitest/config';
// Pure tests only. *.int.test.ts need Anvil, Foundry and PostgreSQL: see vitest.int.config.ts.
export default defineConfig({ test: { include: ['test/**/*.test.ts'], exclude: ['test/**/*.int.test.ts', '**/node_modules/**'] } });
