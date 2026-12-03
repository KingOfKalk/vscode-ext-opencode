---
title: "ADR-1: Repository and tooling"
doc_type: adr
adr_id: ADR-1
version: "0.1"
status: accepted
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-03
traces: [NFR-DIST-02, NFR-DIST-03]
relates_to: [../distribution-docs-testing.md]
---

# ADR-1: Repository and tooling

## Context

Open source from the first commit (NFR-DIST-02), VSIX releases from GitHub (NFR-DIST-03), two runtimes: extension host (Node) and webview (browser).

## Decision

- TypeScript (strict) for extension host and webview, one repository, two entry points.
- Package manager: npm (no extra tool needed in DevContainers).
- Bundler: esbuild, two bundles: `dist/extension.js` (CommonJS, Node target of the minimum VSCode, ADR-4) and `dist/webview/main.js` (ESM, browser).
- Tests: Vitest (unit, webview with jsdom, contract), Playwright Chromium (CSP, Mermaid, axe), `@vscode/test-electron` (integration).
  Amended 2026-12-03: the integration tests run on the harness of the Smoke tests instead of `@vscode/test-electron` (SPEC-DIST-05).
- Lint and format: ESLint (typescript-eslint), Stylelint 18.2.0 with stylelint-order 9.0.0 for the chat editor style sheets, and Prettier.
- Conventional Commits; draft pull requests; CI on GitHub Actions.

## Consequences

- One language and one toolchain for both sides; the webview protocol types are shared from one module.
- esbuild has no type checking; CI runs `tsc --noEmit` separately.

## Alternatives considered

- pnpm: faster installs, but one more tool in every DevContainer. Can be switched later without code changes.
- webpack: slower, more configuration, no benefit here.
