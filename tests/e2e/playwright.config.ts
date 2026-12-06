// Playwright (Chromium only) for the E2E tests of the chat editor page (SPEC-DIST-05). Needs
// `npm run build` first (dist/webview; the global setup builds dist/webview-e2e, with fake
// completion sources) and a Chromium installed with `npx playwright install chromium`. Output
// (results, screenshots) goes to e2e-output/, which is not committed.
import { defineConfig } from '@playwright/test';
import { join } from 'node:path';

const OUTPUT = join(__dirname, '..', '..', 'e2e-output');

export default defineConfig({
  testDir: __dirname,
  // The second bundle, with the fake completion sources (#164).
  globalSetup: join(__dirname, 'global-setup.ts'),
  testMatch: '*.spec.ts',
  outputDir: join(OUTPUT, 'results'),
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // On CI only failures and a summary: the job summary shows the head of the log. The JSON report
  // (with the time of every test, issue #161) goes into the artifact with the screenshots.
  reporter: process.env.CI
    ? [['failures'], ['json', { outputFile: join(OUTPUT, 'report.json') }]]
    : [['list']],
  use: {
    viewport: { width: 800, height: 1000 },
    locale: 'en',
    deviceScaleFactor: 1,
    // The sandbox needs unprivileged user namespaces, which a plain container and the CI runners do not
    // allow: the local container run and the E2E job set this, the sandbox stays on otherwise.
    // Playwright hides the scroll bars of a headless Chromium: they show, as in VS Code (issue #150).
    launchOptions: {
      chromiumSandbox: process.env.E2E_NO_SANDBOX !== '1',
      ignoreDefaultArgs: ['--hide-scrollbars'],
    },
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
