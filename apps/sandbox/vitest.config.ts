import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'e2e/**'],
    // One file at a time: sandbox.test.ts times a 10 s boot, which must not race chain.test.ts for CPU.
    fileParallelism: false,
  },
});
