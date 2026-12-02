import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The unit tests of the VS Code side (host.ts) run against a small stand-in of the API.
  resolve: {
    alias: { vscode: fileURLToPath(new URL('./tests/unit/vscode-mock.ts', import.meta.url)) },
  },
  test: { include: ['tests/unit/**/*.test.ts', 'tests/webview/**/*.test.{ts,tsx}'] },
});
