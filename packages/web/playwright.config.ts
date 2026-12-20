import { defineConfig } from '@playwright/test';

/**
 * End-to-end tests drive real browsers against a running server (npm start after npm run build).
 * Set CHROME_PATH to use an installed Chrome instead of Playwright's own download.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  fullyParallel: false,
  reporter: 'list',
  use: {
    baseURL: process.env.E2E_URL ?? 'http://localhost:4000',
    viewport: { width: 1280, height: 800 },
    launchOptions: process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
  },
});
