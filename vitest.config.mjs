import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The unit tests of the VS Code side (host.ts) run against a small stand-in of the API.
  resolve: {
    alias: { vscode: fileURLToPath(new URL('./tests/unit/vscode-mock.ts', import.meta.url)) },
  },
  // The release build: the code behind `if (__DEV__)` is not what the tests of the app and the
  // extension host run. The dev modules are tested by importing them (SPEC-DIST-06).
  define: { __DEV__: 'false', __COLOUR_VARIABLES__: '[]' },
  test: { include: ['tests/unit/**/*.test.ts', 'tests/webview/**/*.test.{ts,tsx}'] },
});
