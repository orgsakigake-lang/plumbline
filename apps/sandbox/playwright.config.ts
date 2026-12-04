import { defineConfig, devices } from '@playwright/test';

const PORT = 4173;
// `vite preview` serves the production build under the same base path GitHub Pages uses.
const BASE = '/plumbline/sandbox/';

export default defineConfig({
  testDir: 'e2e',
  // One worker: each test boots its own tevm and PGlite, which are CPU-heavy.
  workers: 1,
  fullyParallel: false,
  timeout: 5 * 60_000,
  expect: { timeout: 30_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}${BASE}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // `build` runs `prebuild` (the ledger snapshot) first.
    command: `pnpm run build && pnpm exec vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}${BASE}`,
    timeout: 180_000,
    reuseExistingServer: !process.env.CI,
  },
});
