import { defineConfig, devices } from '@playwright/test';

// Browser tests for the frontend. They boot the compiled backend, which serves
// the compiled frontend, against a throwaway database. Before running them,
// build both (pnpm build) and install the browser (pnpm --filter picsur-backend
// exec playwright install chromium).
//
// Uses the configuration in test/e2e/helpers/server.ts (for example to test a
// Docker image) and optionally:
//   E2E_BROWSER
//       Chrome or Chromium binary to use instead of Playwright's.
export default defineConfig({
  testDir: 'test/browser',
  outputDir: 'test/browser/.output/results',
  // Each worker gets its own server, so parallel tests cannot interfere
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  reporter: [
    ['list'],
    ['html', { outputFolder: 'test/browser/.output/report', open: 'never' }],
  ],
  use: {
    ...devices['Desktop Chrome'],
    launchOptions: { executablePath: process.env['E2E_BROWSER'] },
    permissions: ['clipboard-read', 'clipboard-write'],
    actionTimeout: 10_000,
    screenshot: 'only-on-failure',
    trace: 'on-first-retry',
  },
  expect: { timeout: 10_000 },
  timeout: 60_000,
});
