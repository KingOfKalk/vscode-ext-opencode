// Playwright for `npm run docs:ui` (issue #110): not tests but a generator. It renders chosen
// fixture states in Dark Modern and writes the labelled screenshots of docs/ui/. Needs
// `npm run build` first and a Chromium, like the E2E tests; see tests/e2e/ui-docs.gen.ts.
import { defineConfig } from '@playwright/test';
import { join } from 'node:path';

export default defineConfig({
  testDir: __dirname,
  // The second bundle, with the fake completion sources (#164).
  globalSetup: join(__dirname, 'global-setup.ts'),
  testMatch: 'ui-docs*.gen.ts',
  outputDir: '../../e2e-output/ui-docs-results',
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    viewport: { width: 800, height: 1000 },
    locale: 'en',
    // The clock times of a picture do not depend on the machine that draws it.
    timezoneId: 'UTC',
    deviceScaleFactor: 1,
    // Playwright hides the scroll bars of a headless Chromium: they show, as in VS Code (issue #150).
    launchOptions: {
      chromiumSandbox: process.env.E2E_NO_SANDBOX !== '1',
      ignoreDefaultArgs: ['--hide-scrollbars'],
    },
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
