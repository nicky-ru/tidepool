import { defineConfig } from '@playwright/test';
const port = Number(process.env.PLAYWRIGHT_WEB_PORT ?? 4173);
const baseURL = 'http://127.0.0.1:' + port;
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  workers: process.env.CI ? 1 : 3,
  use: { baseURL, headless: true },
  webServer: {
    command:
      'pnpm --filter @reactive402/web dev --host 127.0.0.1 --port ' + port,
    url: baseURL,
    reuseExistingServer: false,
  },
  reporter: [['list'], ['html', { open: 'never' }]],
});
