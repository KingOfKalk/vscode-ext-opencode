---
title: "Spec: Distribution, documentation and testing"
doc_type: spec
spec_id: SPEC-DIST
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-01
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [NFR-DIST-02, NFR-DIST-03, NFR-ENV-04, NFR-DOC-01, NFR-DOC-02, NFR-DOC-03, NFR-COMP-01, NFR-COMP-04]
extension_points: [NFR-DIST-01, NFR-PERF-01, NFR-PERF-02, NFR-PERF-03]
relates_to: [overview.md, adr/repository-and-tooling.md]
---

# Spec: Distribution, documentation and testing

## SPEC-DIST-01 Repository and license

**Traces:** NFR-DIST-02

- Public GitHub repository from the first commit, MIT license (`LICENSE`), `README.md`, `CONTRIBUTING.md`, `docs/` for the user guide, the PRD (`docs/prd/`) and the specs (`docs/specs/`).
- Conventional Commits, branch names `<type>/<issue-number>-<slug>`, pull requests as drafts first (ADR-1).
- CI on every pull request: lint, type check, unit tests, webview tests, contract tests against the pinned OpenCode versions (check `Contract`, SPEC-DIST-04), package build (the `.vsix` records the commit under test, which Show Version names, SPEC-SES-06; a release `.vsix` records none), and a smoke test of the `.vsix` in the minimum and the latest stable VS Code (checks `Smoke (1.95.0)` and `Smoke (stable)`).

## SPEC-DIST-02 Release package

**Traces:** NFR-DIST-03, NFR-ENV-04

- Each release builds one platform-independent `.vsix` with `@vscode/vsce package` and attaches it to a GitHub Release (tag `vX.Y.Z`). The extension contains no native code; the OpenCode binary is not bundled (A-3).
- Install: `code --install-extension vscode-ext-opencode-X.Y.Z.vsix`, locally or inside a DevContainer (`docs/examples/devcontainer.json`: `postCreateCommand` downloads the release asset, `postAttachCommand` installs it once VS Code is attached and skips a version that is installed already).
- Extension points: NFR-DIST-01 (Could) publishes the same VSIX to the Marketplace and Open VSX; NFR-ENV-04 (Should) is met until then by the example DevContainer, which installs the release package (SPEC-DIST-03), and uses `customizations.vscode.extensions` once the extension is published.

**Acceptance criteria**

- AC-1 Given a fresh DevContainer with OpenCode 2.4.x, when the VSIX from the release is installed with `code --install-extension`, then the extension activates and the smoke test (SPEC-INST-15) passes.

## SPEC-DIST-03 User guide

**Traces:** NFR-DOC-01, NFR-DOC-02, NFR-DOC-03, FR-CON-09.2, NFR-REL-07.3

- `docs/user-guide.md`, English, short. Required sections:
  1. Install (local; DevContainer, including the `.vsix` step and `otherPortsAttributes` note, SPEC-INST-15)
  2. Set up OpenCode (supported versions, NFR-COMP-01; provider login)
  3. Sessions and the TUI (own server and database per window, SPEC-INST-11)
  4. Client instructions (levels, order, project file, Workspace Trust)
  5. Approval and review modes (what each mode does and does not do, including "unattended" never overriding deny rules and the per-change limits: one decision per edit call, formatters, saved approvals)
  6. Known pitfalls (Workspace Trust; files outside the mounted folder in a DevContainer are not visible to the agent; subagents keep running unless cancelled from the extension; models that think without sharing the text, and the Claude thinking option that shows a summary)
  7. Troubleshooting (log channels, restart server, version warnings)
  8. Removing the extension (files list, SPEC-INST-14)
- The guide is packaged in the `.vsix` (`docs/user-guide.md`); "Open install guide" (SPEC-INST-01) opens its Markdown preview. Until v0.3.0 answers permission requests, section 2 says which tools ask by default and how to decide them in the OpenCode config: a `permissions` rule with effect `allow` or `deny` decides reads of `.env` files without a request (2.4.1–2.4.3, `probes-instance` "SPEC-PERM: by default only reads of .env files ask; shell, edits, writes, other reads and subagents run" and "SPEC-DIST-03: a user config rule with effect %s decides reads of .env files without a request").
- **Doc gate (NFR-DOC-02):** the pull request template has the checkbox "User guide (`docs/user-guide.md`) updated, or not needed"; release notes are generated from Conventional Commits.
- **Example DevContainer (NFR-DOC-03, Should; delivered with v0.2.0, PR #39):** `docs/examples/devcontainer.json` with OpenCode install, VSIX install and `otherPortsAttributes`; a unit test keeps its versions in step with `opencode-versions.json` and the release.

**Acceptance criteria**

- AC-1 The release checklist confirms each of the 8 sections exists and matches the released behaviour.

## SPEC-DIST-04 Version pinning and contract tests

**Traces:** NFR-COMP-04, NFR-COMP-01, NFR-COMP-02

- `opencode-versions.json` in the repo lists the tested versions (initially `2.4.1`, `2.4.2`; `2.4.3` added after it passed), the minimum (`2.4.1`), the tested range (`>=2.4.1 <2.5.0`) and, per version, the npm `dist.integrity` of each platform package the tests download (`linux-x64` for CI, `linux-arm64` for local runs). SPEC-INST-01 reads its constants from this file at build time.
- **Contract tests** (`tests/contract/`, `npm run test:contract`, one version with `OPENCODE_VERSION`) run the real released OpenCode binary of each listed version (downloaded from npm `@opencode/cli-<platform>@<version>` by `scripts/opencode.mjs`, which checks the pinned integrity before use) as a private `serve --stdio` instance with isolated HOME and XDG dirs, and a local mock LLM (OpenAI-compatible, scripted answers and usage, as in the spike). They cover:
  - every route in the API baseline (SPEC overview section 4) with the fields the extension reads;
  - the event mapping table (SPEC-API-03);
  - the `[VERIFY]` items of all specs (OS-1 to OS-3, metadata inheritance, edit rule construction, child race, folder URLs, log level values). Settled items name the versions and the test (overview §2); still open: the child race of SPEC-PERM-06.
- Specs and code comments cite OpenCode release tags (`v2.4.1`), never `main` or unreleased commits.
- Raising the range is a pull request that adds the version to the file and passes the contract tests.
- An optional live job (manual trigger) runs the token-sum and instruction checks against a real provider, like spike F4.

**Acceptance criteria**

- AC-1 CI fails when a route or event field the extension reads is missing in any listed version.

## SPEC-DIST-05 Test strategy

**Traces:** all specs (acceptance criteria)

| Level | Tool | Scope |
| --- | --- | --- |
| Unit | Vitest | Store reducers, status derivation, usage sums, rule construction, version parsing, redaction |
| Webview | Vitest + Testing Library in jsdom; Playwright (Chromium) for CSP, Mermaid and axe | Rendering, streaming, popups, CSP, accessibility |
| Contract | Vitest + real OpenCode binary + mock LLM | SPEC-DIST-04 |
| Integration | `@vscode/test-electron` | Activation, views, commands, serializer, diff editor, Notifications, with a real instance and mock LLM |
| Manual release checklist | | Environments (SPEC-INST-15), screen readers, Windows end-of-host behaviour |

- Webview tests query by role first, then by `data-oc-id` and `data-oc-state` where a role does not identify the element, as cataloged in `docs/ui-elements.md`; never by CSS class. `tests/webview/ui-elements.test.tsx` keeps the catalog in sync with the code.
- Every acceptance criterion `AC-n` in the specs maps to at least one automated test or a release checklist line; the mapping is kept in `traceability.md` (column "Test").
- Guidelines NFR-PERF-01 to -03 are measured after v1 with a fixture session of 500 messages and activation timing; they do not block v1.
