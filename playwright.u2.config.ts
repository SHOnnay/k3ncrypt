import { defineConfig, devices } from '@playwright/test';

// Web U2 screenshot tests. Only the Vite client runs: the chat, file and media contexts are replaced by
// fixtures in e2e/u2/harness.ts, so there is no backend, no database and no network.
const port = process.env.PLAYWRIGHT_U2_PORT ?? '43302';
const clientUrl = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './e2e/u2',
  testMatch: /.*\.spec\.ts/,
  timeout: 30_000,
  expect: { timeout: 10_000, toHaveScreenshot: { maxDiffPixelRatio: 0.002, animations: 'disabled' } },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFileName}/{arg}{ext}',
  use: {
    baseURL: clientUrl,
    headless: true,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
    launchOptions: { args: ['--mute-audio'] },
  },
  projects: [
    { name: 'phone', use: { ...devices['Desktop Chrome'], viewport: { width: 360, height: 760 }, deviceScaleFactor: 1 } },
  ],
  webServer: {
    command: `cross-env CHATE2EE_API_URL=http://127.0.0.1:1 npm run dev --workspace=client -- --host 127.0.0.1 --port ${port}`,
    url: clientUrl,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
