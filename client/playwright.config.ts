import { defineConfig, devices } from '@playwright/test';

/**
 * Browser checks that jsdom can't do (real layout). The API is mocked per
 * test (e2e/mockApi.ts), so no server or database is needed:
 *
 *   npm run e2e -w client
 */
export default defineConfig({
  testDir: './e2e',
  // .e2e.ts, not .spec.ts, so vitest's default glob never picks these up.
  testMatch: /.*\.e2e\.ts$/,
  timeout: 30_000,
  fullyParallel: true,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:5179',
    ...devices['Desktop Chrome'],
  },
  webServer: {
    command: 'npx vite --port 5179 --strictPort',
    url: 'http://localhost:5179',
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
