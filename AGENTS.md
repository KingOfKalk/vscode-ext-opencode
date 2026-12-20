# AGENTS.md

Guidance for any coding agent working in this repository. [CONTRIBUTING.md](CONTRIBUTING.md) has the workflow.

## Rules

- Keep changes minimal and focused. Follow the code that is already there.
- Never commit secrets or build output (`dist/`, `*.vsix`, `node_modules/`). "No generated files" means build output: the API types in `src/api/schema.d.ts` are generated and committed (see `npm run api-types` below).
- German texts address the user formally ("Sie"), as VS Code does.
- A text that names a count (files, lines, messages, ...) has a singular and a plural form, never "1 lines": use `plural()` of `src/plural.ts` in the host and `counted()` of `src/webview/state.ts` for `ChatStrings` pairs (SPEC-PLAT-01). `tests/unit/l10n.test.ts` fails for a new `{0} ...s` text that skips it.
- UI elements have stable IDs, cataloged in [`docs/ui-elements.md`](docs/ui-elements.md): a new webview element gets a `data-oc-id` through `elementProps` and a catalog row; CSS classes are for styling only (`oc-` prefix), never for state or tests.
- No AI attribution in commits, pull requests, issues, code or docs. No `Co-Authored-By`.
- Commits and PR titles are Conventional Commits; the type drives the release version.
- Never commit or push to `main`. Work on a branch, open a draft PR, push only to `origin`.
- Never edit `CHANGELOG.md` or `.release-please-manifest.json`; the release PR owns them. Never tag or bump `version` by hand.
- Never push to a Dependabot branch and never enable auto-merge yourself. The Dependabot workflow auto-merges eligible updates; the owner merges everything else. The one exception is a grant by the owner for named PRs or a milestone, with its conditions (e.g. the planned review left no Blocker or Major, CI green): then enable it only after those checks, because `gh pr merge --auto` merges at once when the checks are already green. Release PRs and Dependabot PRs stay excluded unless the grant names them.
- This repo is public: no tokens, local paths, personal data, gists, forks or visibility changes.
- No publishing to any marketplace: no publish script, token or step.
- Dependencies: look up the latest stable version at its source, never take it from memory; pin it exactly; actions by full commit SHA with a `# vX.Y.Z` comment. Name the versions in the PR.
- Workflows: `permissions: {}` at the top and the minimum per job, `persist-credentials: false` on checkout, no `pull_request_target`, runners pinned to `ubuntu-26.04`, and for the `Lifecycle` jobs to `windows-2025`, `ubuntu-26.04` (x64) and `macos-26` (arm64), never `*-latest`, `timeout-minutes` on every job.
- Shell scripts fail loudly (`set -euo pipefail`); a script that hides a failure is a bug.

## Issues

- Work starts from an issue: open one, or claim the one you were given (set `status/in-progress`). The status labels and transitions are in [CONTRIBUTING.md](CONTRIBUTING.md#issue-lifecycle).
- Comment on every status transition.

## Milestones and ideas

- The roadmap is #12: one milestone `vX.Y.Z` per version, each with a parent issue. The plan of a milestone is a comment on its parent, with numbered decisions for the owner; each sub-issue carries its own `## Plan` checklist.
- A new issue for a milestone is linked as a sub-issue of its parent and added to the parent's checklist when it is created, not later.
- Ideas go to #45, one line each, after a check against the roadmap (planned work is not an idea). They are not planned, analysed or turned into issues until the owner moves one into a milestone. No side work outside the current milestone.
- At most 3 CI runs per PR; ask the owner before a 4th. A push that only merges `main` and a rerun of failed jobs don't count.

## Design rules

The owner agreed these rules; every change to what the extension shows or decides keeps them.

- Calm layouts on the half-line grid (#132): vertical gaps are multiples of half a line, checked by `tests/e2e/grid.spec.ts` at 320, 800 and 1600 px.
- Over-mark, never under-mark (SPEC-CHG-10): when it is not known whether something changed or still needs review, show it as changed or needing review.
- A permission or review card never allows or saves what it did not show (`listingOf`, shared by the card and the host).
- A held key never answers a card (#135): answer commands and buttons wait until the card or what it answers has been shown.
- Tool rows label their parts "Input:" and "Output:", with the colon (#437).
- Every list, count and text is built and tested empty, with one, with many and very large (e.g. 0, 1, 50 and 10,000 entries; a 1-line and a 50,000-line diff; a very long title). Issues name these cases, and tests cover them.

## Specs

- The requirements are the PRD in [`docs/prd/`](docs/prd/): what the extension must do.
- The specs in [`docs/specs/`](docs/specs/) say how; start with [`overview.md`](docs/specs/overview.md). Decisions are ADRs in [`docs/specs/adr/`](docs/specs/adr/).
- Requirement IDs (`FR-*`, `NFR-*`) and spec IDs (`SPEC-*`) are traced in [`docs/specs/traceability.md`](docs/specs/traceability.md). Cite the IDs in code comments, tests and PRs; keep the specs in sync when behaviour changes.

## Build and test

Node `^26` (see `engines.node`), npm. Install with `npm ci --ignore-scripts --allow-git=none`.

- `npm run check`: format check, lint (ESLint, and Stylelint for the chat editor's style sheets), typecheck, unit tests, build. Run it before every push.
- `npm run format`: fix formatting. `npm run package` builds `vscode-ext-opencode-<version>.vsix` (`npm run package:dev` the dev build `dev-vscode-ext-opencode-<version>.vsix`, with dev-only commands, see [CONTRIBUTING.md](CONTRIBUTING.md#dev-build); dev code never goes into a release: `check:vsix` without `--dev` fails on it); `npm run check:vsix -- [--dev] [--commit <sha>] <file>` checks its contents and its build commit: with `--commit` (the `Build` job) the packaged `package.json` must have that `build.commit`, without it no `build` field at all (a local or release build).
- `npm run test:smoke -- [--vscode <min|stable|X.Y.Z>] [<file.vsix>]`: installs the `.vsix` into a real VS Code (Linux: under Xvfb; Windows and macOS: on the desktop, the VS Code `.zip` of the update service). Linux needs Xvfb and the system packages of `scripts/install-system-deps.sh`; CI runs it on Linux (`Smoke (1.95.0)`, `Smoke (stable)`) and on Windows and macOS (`Smoke (windows)`, `Smoke (macos)`), with the versions the `VS Code versions` job resolved once for the run (#455). On Windows the runner ends the processes of a run by their command line (the run directory), never by an old PID (#455).
- `npm run api-types`: regenerates `src/api/schema.d.ts` with `openapi-typescript` from the OpenAPI document of OpenCode 2.4.1 (types only, ADR-2); `node scripts/api-types.mjs --check` fails if the committed file differs, which the `Contract API types` job runs (part of `Contract`). Never edit the file by hand.
- `npm run test:integration -- [--vscode <min|stable|X.Y.Z>] [<file.vsix>]`: the `.vsix` in a real VS Code (default: the latest stable) under Xvfb with the newest tested OpenCode and the mock LLM, in an isolated HOME, behind the backstop of the contract tests with the mock pinned and guarded (#411, see [CONTRIBUTING.md](CONTRIBUTING.md#contract-tests-opencode-never-reaches-a-real-provider)), plus the network test of the extension host (SPEC-DIST-05). Needs what `test:smoke` needs, and Linux x64 or arm64, macOS arm64 or Windows x64 for OpenCode (downloaded like for `test:contract`). On macOS, `127.0.0.2` must be on the loopback (`sudo ifconfig lo0 alias 127.0.0.2 up`). Linux starts OpenCode through a POSIX script and reads its environment from `/proc`; the other systems (and Linux with `INTEGRATION_LAUNCHER=node`) through `tests/integration/hold.mjs`, which writes the environment for the guard; the Windows `.cmd` that starts it is ASCII only and reads its paths from `INTEGRATION_HOLD_*` variables (#455). CI runs it on Linux (`Integration`) and on Windows and macOS (`Integration (windows)`, `Integration (macos)`).
- `npm run test:uninstall -- [--vscode <min|stable|X.Y.Z>] [<file.vsix>]`: uninstalls the `.vsix` from a real VS Code under Xvfb while its instance runs, then starts VS Code twice more and waits each time for VS Code's clean-up of the uninstalled extension (SPEC-INST-14, #430, #472). Linux only (reads `/proc`); needs what `test:integration` needs. CI: `Uninstall (1.95.0)`, `Uninstall (stable)`.
- `npm run test:e2e`: the real chat page (`chatPage()` with its CSP, the bundle of `dist/webview`) in Chromium with Playwright and axe, in a loud test palette, Dark Modern, Light Modern, Dark High Contrast and Light High Contrast (SPEC-DIST-05). Run `npm run build` first; install Chromium once with `npx playwright install chromium` (not part of `npm ci`, which keeps `--ignore-scripts`). Screenshots and results go to `e2e-output/` (not committed). Without unprivileged user namespaces (a plain container, the CI runners) Chromium needs `E2E_NO_SANDBOX=1`. A new webview state is a new fixture in `tests/e2e/fixtures.ts`.
- `npm run docs:ui`: draws the labelled screenshots of the chat editor in `docs/ui/` (Dark Modern, a box and a label with the ID round every element with a `data-oc-id`) from states in `tests/e2e/ui-docs-fixtures.ts`, and writes `docs/ui/manifest.json` (the IDs each image shows, the state it was taken in). Run `npm run build` first. **Run it and commit `docs/ui/` in every PR that changes what the chat editor shows**: a new, moved or removed element, a new state, a changed layout; the E2E job fails if the manifest differs. A new `data-oc-id` needs a catalog row and a state in `ui-docs-fixtures.ts` that shows it (the job names an ID that is in no image). Generate the images in the Playwright container, the one place whose fonts the committed images share: `docker run --rm -v "$PWD":"$PWD" -w "$PWD" --user "$(id -u):$(id -g)" -e HOME=/tmp -e E2E_NO_SANDBOX=1 mcr.microsoft.com/playwright:v<version>-noble npm run docs:ui` (`<version>` that of `@playwright/test`); `UI_DOCS_OUT=<dir>` writes elsewhere, `UI_DOCS_ONLY=name,name` draws only those images. Each image stays at 150 KB or less: crop or split it. `node scripts/check-ui-docs.mjs` checks the committed images, the manifest and the catalog without a browser. The images never go into the `.vsix`.
- `npm run test:contract`: contract tests (SPEC-DIST-04) of the OpenCode versions in `opencode-versions.json` against a mock LLM; `OPENCODE_VERSION=X.Y.Z` runs one version. Linux x64 or arm64 only. The first run downloads each tarball (about 130 MB per version) and the pinned ripgrep into `.opencode-test/`, or into `$OPENCODE_CACHE_DIR`, where they stay; every run checks them and unpacks its own binaries (270 MB per version) into `runs/` there, removed at its end (#404); no API key or network LLM is used. `CONTRACT_STREAM_DELAY_MS=300` (or `1000`) delays the events the tests read, to find checks that depend on the event stream being up to date (SPEC-DIST-04). A new OpenCode version is added to `opencode-versions.json` with the npm `dist.integrity` of `@opencode/cli-linux-x64`, `@opencode/cli-linux-arm64`, `@opencode/cli-darwin-arm64` and `@opencode/cli-windows-x64` (`npm view <package>@<version> dist.integrity`), and passes `Contract` first.
- `npm run test:lifecycle`: the lifecycle of the own instance (SPEC-INST-01 `.cmd`, -03, -05, -08, issue #85) with the newest tested OpenCode (`OPENCODE_VERSION=X.Y.Z` for another) and the mock LLM, without VS Code: the spawn code and the instance manager start, stop and restart it, and a stand-in extension host is killed with SIGKILL; afterwards neither OpenCode nor any process it started may run. On Windows it also checks the sweep of the Smoke and Integration runners with real processes (`tests/lifecycle/sweep.test.ts`, #455). Linux, macOS arm64 and Windows x64; CI runs it on Windows, Linux x64 and macOS (`Lifecycle (windows)`, `Lifecycle (linux)`, `Lifecycle (macos)`). Downloads the binary like `test:contract`.
- Done means: `npm run check` passes locally, the draft PR has every CI check green (`Lint`, `Test`, `Contract`, `Build`, `VS Code versions`, `Smoke (1.95.0)`, `Smoke (stable)`, `Integration`, `Smoke (windows)`, `Smoke (macos)`, `Integration (windows)`, `Integration (macos)`, `Uninstall (1.95.0)`, `Uninstall (stable)`, `E2E`, `Lifecycle (windows)`, `Lifecycle (linux)`, `Lifecycle (macos)`) and the gate `CI` over them, and the PR body lists the versions of changed dependencies and where you checked them.
- Docs-only pull requests: if every changed file is on the allow-list [`.github/ci-docs-only.txt`](.github/ci-docs-only.txt) (the ADRs, PRD, `AGENTS.md`, `CONTRIBUTING.md`), CI runs only `Lint` and `CI` and skips the rest; green `CI` is then done. Put a file on the list only if no test, script, build step or `.vsix` reads it (`tests/unit/ci-docs-only.test.ts` checks); see [CONTRIBUTING.md](CONTRIBUTING.md#checks).
- Keep `--ignore-scripts`. Bump `engines.vscode` and `@types/vscode` together.
