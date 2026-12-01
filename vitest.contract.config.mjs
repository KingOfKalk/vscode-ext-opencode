import { defineConfig } from 'vitest/config';

// Contract tests (SPEC-DIST-04): the released OpenCode binaries of opencode-versions.json against
// the mock LLM. `npm run test:contract`; one version with OPENCODE_VERSION=X.Y.Z.
export default defineConfig({
  test: {
    include: ['tests/contract/**/*.test.ts'],
    globalSetup: ['tests/contract/setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    // Every test starts its own OpenCode process; a few files at a time keep the machine responsive.
    maxWorkers: 4,
  },
});
