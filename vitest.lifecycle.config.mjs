import { defineConfig } from 'vitest/config';

// Lifecycle tests (SPEC-INST-05, -08, SPEC-INST-01 `.cmd`): the extension's spawn code and the
// instance manager with the released OpenCode binary on Linux, macOS and Windows, without VS Code.
// `npm run test:lifecycle`; another tested version with OPENCODE_VERSION=X.Y.Z.
export default defineConfig({
  test: {
    include: ['tests/lifecycle/**/*.test.ts'],
    globalSetup: ['tests/lifecycle/setup.ts'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    // The tests count processes of the whole machine: one file at a time.
    fileParallelism: false,
  },
});
