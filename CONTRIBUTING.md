# Contributing

Development here is mostly agent-driven, with the owner reviewing before merge. A few conventions keep `main` releasable. Agent rules are in [AGENTS.md](AGENTS.md). The requirements and specs are in [`docs/prd/`](docs/prd/) and [`docs/specs/`](docs/specs/).

## Workflow

1. Open an issue first, so scope is discussed before code is written.
2. Never commit to `main`. The `main` ruleset requires a pull request and the required checks.
3. Work in a git worktree on a new branch from the latest `origin/main`; the main checkout stays on `main`:
   `git worktree add --no-track <path> -b <type>/<issue-number>-<slug> origin/main`
   After the merge, remove the worktree and delete the local branch.
4. Push early and open a draft PR (`gh pr create --draft`). Mark it ready (`gh pr ready`) when the work is done and CI is green. End the PR body with `Closes #<issue>`.
5. The owner merges. PRs are squash-merged; the PR title becomes the commit subject and the PR body is dropped. Mark a breaking change in the title (`feat!: ...`); a `BREAKING CHANGE:` footer in the body has no effect.

Branch names: `<type>/<issue-number>-<slug>`, `<type>` being the Conventional Commit type, `<slug>` short and kebab-case.

## Issue lifecycle

The `status/*` labels show where an issue stands. An open issue without one is a new idea; a closed one without one is done. At most one status label at a time; swap them, do not stack them. Ideas for later are collected as one line each in #45 instead of their own issues; one gets an issue when the owner moves it into a milestone.

| State       | Label                | Meaning                                                        |
| ----------- | -------------------- | -------------------------------------------------------------- |
| Idea        | none                 | just created                                                   |
| Refining    | `status/refining`    | being discussed; notes and open questions as comments          |
| Ready       | `status/ready`       | plan agreed and in the issue body; waits for "work on it"      |
| In progress | `status/in-progress` | someone works on it; draft PR, progress as comments            |
| Blocked     | `status/blocked`     | waits for the owner; the question is in the latest comment     |
| Review      | `status/review`      | PR ready, CI green; waits for the owner                        |
| Done        | none                 | merged; worktree and branch removed                            |
| Won't do    | `status/wont-do`     | the owner decided against it; reason in a comment, then closed |

- Comment on every transition, for example `**Status: In progress** (Ready -> In progress)` and what happened. A new session can then resume from GitHub alone.
- `status/wont-do` is set only on the owner's instruction, with a reason.
- Large work is a parent issue with one sub-issue and one PR each.
- Work planned for one release gets a milestone `vX.Y.Z`.

Type labels (`feat`, `fix`, `perf`, `docs`, `style`, `refactor`, `test`, `build`, `ci`, `chore`, plus `breaking`) match the PR title; put them on the PR too. `bug` and `idea` mark the kind of an issue.

## Commits

[Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/), scope = area (`fix(chat): ...`, `docs: ...`). The type sets the next version and the changelog section:

| Type       | Version bump | Changelog section        |
| ---------- | ------------ | ------------------------ |
| `feat`     | minor        | Features                 |
| `fix`      | patch        | Bug Fixes                |
| `perf`     | patch        | Performance Improvements |
| `revert`   | patch        | Reverts                  |
| `refactor` | patch        | Code Refactoring         |
| `docs`     | patch        | Documentation            |
| `style`    | patch        | Styles                   |
| `test`     | patch        | Tests                    |
| `build`    | patch        | Build System             |
| `ci`       | patch        | Continuous Integration   |
| `chore`    | patch        | Chores                   |

A `!` after the type marks a breaking change: major, or minor while the version is `0.x`.

## Checks

[`ci.yml`](.github/workflows/ci.yml) runs on every pull request and every push to `main`. All checks below must pass, and the gate `CI` over all of them; the `main` ruleset requires only `CI`, which needs every other job (issue #397).

- **`CI`** is the gate: it needs every job (`tests/unit/ci-docs-only.test.ts` checks that `needs` names every other job of `ci.yml`) and fails if any failed or was cancelled. A skipped job passes only on a docs-only run (never `Changes` or `Lint`); on a full run it fails `CI`. Its summary says which kind of run it was and why.
- **Docs-only pull requests**: the first job, `Changes` ([`scripts/ci-docs-only.mjs`](scripts/ci-docs-only.mjs)), lists the files the pull request changes (`git diff --name-only --no-renames <base>...<head>`, so a rename counts with its old and its new path). If every one matches a pattern of [`.github/ci-docs-only.txt`](.github/ci-docs-only.txt) (now `docs/specs/adr/**`, `docs/prd/**`, `AGENTS.md`, `CONTRIBUTING.md`), only `Lint` and `CI` run, in about two minutes, and the other jobs are skipped. Anything else is a full run: a push to `main`, a pull request into another branch than `main` (its green `CI` would still count after a retarget to `main`, which starts no new run; the workflow does not run on `edited`, which would rerun everything on every title or body edit), a file off the list, no changed file, a missing or empty list, an error, and any change to `.github/` or `scripts/`.
- **Changing the allow-list**: only files that no test, script, build step or `.vsix` reads may go on it (never `README.md`, `CHANGELOG.md`, `docs/user-guide.md`, `docs/ui-elements.md` or `docs/ui/`); `tests/unit/ci-docs-only.test.ts` fails otherwise. Patterns: `**` as a whole path segment, `*` within a name, the rest literal; anything else fails closed. CI reads the list from the base commit, so a change to it counts from its merge on, and the pull request that makes it is a full run. This guards against mistakes, not against a pull request that edits CI itself (that one runs its own workflow): review of `.github/` and `scripts/` stays the boundary.

| Check | Runs |
| --- | --- |
| `Lint` | format check, ESLint and Stylelint, `tsc --noEmit` |
| `Test` | Vitest unit tests (after `Lint`) |
| `Contract` | `npm run test:contract`: the released OpenCode binaries of `opencode-versions.json` against a mock LLM, one job `Contract (X.Y.Z)` per tested version in parallel, plus `Contract API types` (`node scripts/api-types.mjs --check`); `Contract` itself aggregates them and passes only if all succeeded (after `Lint`) |
| `Build` | `npm run package -- --commit <sha>` and `check:vsix -- --commit <sha>` with the commit under test (the pushed commit; on a pull request: the PR head commit, built merged with `main` as of the run), uploads the `.vsix` as the artifact `vsix-<sha7>` for 14 days, then builds the dev build (see [Dev build](#dev-build)), checks it with `--dev` and uploads it as `vsix-dev-<sha7>` for 7 days (after `Test` and `Contract`). **OpenCode: Show Version** of that build names `(build <sha7>)`; a release `.vsix` has no build commit |
| `VS Code versions` | resolves the VS Code versions of the run once (`scripts/vscode-version.mjs`, issue #455): the minimum of `engines.vscode`, and as stable the latest stable release that Linux x64, Windows x64 and macOS arm64 all have (during a rollout the update service can name a newer one for one platform first; it takes the lowest and says so in the log); every Smoke, Integration and Uninstall job tests these two, so all systems of a run test the same VS Code; it fails if the update service cannot be reached or does not answer for a platform (after `Changes`) |
| `Smoke (1.95.0)` | installs the `.vsix` into the minimum VS Code of `engines.vscode` under Xvfb (after `Build` and `VS Code versions`) |
| `Smoke (stable)` | the same in the stable VS Code of `VS Code versions` (after `Build` and `VS Code versions`) |
| `Integration` | `npm run test:integration`: the `.vsix` in the stable VS Code of `VS Code versions` under Xvfb with the newest tested OpenCode and the mock LLM, in an isolated HOME: a session in two chat editors, then VS Code closes and starts again on the same profile; fails on any connection of the extension host other than to its OpenCode instance (after `Build` and `VS Code versions`) |
| `E2E` | `npm run test:e2e`: the real chat page (`chatPage()` with its content security policy, `dist/webview`) in Chromium with Playwright, for every state of `tests/e2e/fixtures.ts` in a loud test palette, Dark Modern, Light Modern, Dark High Contrast and Light High Contrast, and the buttons hovered, pressed, focused, and hovered and focused: fails on any content security policy violation, on any colour that is no variable's (loud palette, with the classes of dark, light and high contrast themes), on axe critical and serious findings and contrast axe could not decide even in view (real themes; the known findings and the decisions are in `tests/e2e/known-axe.ts`), on a focus ring below 3:1 (also hovered), on a focus ring that a list which scrolls cuts (every control of the pending area at the edges of its list), on an icon below 3:1 to its background (axe does not check icons), and on a button without a visible hover (in high contrast: the dashed hover line), on an edge of text or a block off the columns of the layout grid, a vertical gap that is no multiple of its unit or a control off its native size, at font size 13 and 16 (issue #132), and on a page that does not draw a frame and lay out within 5 s after axe's check in view, or with 1000 messages and a line of 10,000 or 1,000,000 characters when it comes, scrolls or gets narrower (issue #115). In three shards in parallel, `E2E (1/3)` to `E2E (3/3)`: each lists all tests and runs every third one of the sorted list (`scripts/e2e-shard.mjs`, `--test-list`; not `--shard`, which put the slow tests together), fails unless it ran exactly the tests of its list, and uploads the screenshots of the real themes as the artifact `e2e-screenshots-<n>` for 14 days, no visual diff. `E2E (UI screenshots)`, next to them, draws the labelled UI screenshots again (`npm run docs:ui`, uploaded as the artifact `ui-screenshots`) and fails if the manifest differs from the committed `docs/ui/manifest.json`, if a webview ID of `docs/ui-elements.md` is in no image, or if an image is above 150 KB; pixels are not compared. `E2E` itself aggregates the four and passes only if all succeeded, the shards listed the same tests (one SHA-256 of the sorted listing) and ran as many tests as were listed; its summary has the test counts per shard (after `Build`) |
| `Lifecycle (windows)` | `npm run test:lifecycle` on `windows-2025`: the extension's spawn code and instance manager with the newest tested OpenCode and the mock LLM, without VS Code: readiness, the stdin lease, SIGKILL of a stand-in extension host with 0, 1, 3 and 30 child processes, Stop and Restart, Stop of 1, 3 and 8 instances at once, a `.cmd` shim, workspace paths with spaces, non-ASCII characters, 240 and 400 characters (on Windows past MAX_PATH: a clean `spawnFailed`); on Windows also the sweep of the Smoke and Integration runners with real processes (`tests/lifecycle/sweep.test.ts`, issues #455, #466): it ends the processes of a run and what they started, leaves another run's, and a process whose creation time does not match its PID's (after `Lint`) |
| `Lifecycle (linux)` | the same on `ubuntu-26.04` (x64), without the `.cmd` shim; a workspace path of 400 characters starts there (after `Lint`) |
| `Lifecycle (macos)` | the same on `macos-26` (arm64), without the `.cmd` shim (after `Lint`) |
| `Smoke (windows)`, `Smoke (macos)` | the `.vsix` in the minimum and in the stable VS Code of `VS Code versions` on `windows-2025` and `macos-26` (issues #433, #455), on the runner's desktop (no Xvfb), one after the other in one job; on macOS the built-in GitHub Authentication extension is off in the test VS Code (`--disable-extension=vscode.github-authentication`; it reads the keychain at startup, and without one macOS shows a blocking "Keychain Not Found" dialog); on Windows the runner ends the processes of a run by their command line (the run directory) and what they started, never by a PID of the past (after `Build` and `VS Code versions`) |
| `Integration (windows)`, `Integration (macos)` | `npm run test:integration` as `Integration` (issues #433, #455), with the `windows-x64` or `darwin-arm64` OpenCode and the mock LLM; the guard of #411 reads the environment of the instance from the file the launcher `tests/integration/hold.mjs` writes instead of `/proc`; macOS gets `127.0.0.2` on its loopback for the stray provider and the GitHub Authentication extension off, as for the smoke tests; on Windows the runner ends the instances and the rest of a run by their command lines (the launcher, the folder of the OpenCode binary, the run directory), also when it exits early (after `Build` and `VS Code versions`) |
| `Uninstall (1.95.0)`, `Uninstall (stable)` | `npm run test:uninstall`: the `.vsix` in the minimum and in the stable VS Code of `VS Code versions` under Xvfb with the newest tested OpenCode and the mock LLM; `code --uninstall-extension` removes the extension while its instance runs, then VS Code starts twice more on the same profile, each time until its clean-up of the uninstalled extension has settled; fails if an OpenCode process is left, if the extension still loads, if the user's OpenCode configuration changed, or if VS Code treats the extension's folders otherwise than its rule (issues #430, #472, SPEC-INST-14); Linux only, it reads `/proc` (after `Build` and `VS Code versions`) |

Every check is in `needs` of the gate `CI`, the Windows and macOS ones since issue #455. A new check that must run green a few times before it is required goes into `NOT_REQUIRED` of `tests/unit/ci-docs-only.test.ts` and stays out of `needs` of `ci`; to require it, move its job from that list to `needs`.

Each job writes a summary. Run `npm run check` locally first; `npm run test:smoke` and `npm run test:integration` need Xvfb on Linux (none on Windows and macOS: they start VS Code on the desktop), `npm run test:e2e` Chromium (`npx playwright install chromium`, after `npm run build`), `npm run test:contract` Linux x64 or arm64, `npm run test:uninstall` Linux and `npm run test:lifecycle` Linux, macOS arm64 or Windows x64, see [AGENTS.md](AGENTS.md#build-and-test).

### Contract tests: OpenCode never reaches a real provider

Every OpenCode the contract, lifecycle and integration tests start talks to the mock LLM only (issues #404, #411). Without it, OpenCode falls back to its built-in provider, which needs no key and answers from the internet. The mock pinned in the config is what keeps it local; the checks of `tests/contract/guard.ts`, which the harness (`tests/contract/harness.ts`) and the integration suite share, check that pin and add two layers of defence in depth. Which layers a start gets depends on its path:

| Start | Before the start | The network | After the step |
| --- | --- | --- | --- |
| `startOpencode` (harness) | `assertMockOnly`, `assertBackstop` | backstop | the step guard and `runTurn` |
| `startWithoutMock` (harness, the proofs of `backstop.test.ts`) | `assertLocalProvidersOnly`, `assertBackstop` | backstop | none: no mock |
| `tests/contract/stack.ts` (the extension's code) | `assertMockOnly` (not with `withoutMock`), `assertBackstop` | backstop | a check of the store when the stacks close |
| the spawn code in `instance.test.ts`, the CLI calls of `probes-instance.test.ts` | `assertMockOnly` and `assertBackstop`; the CLI calls, which ask no model, `assertBackstop` only | backstop | none |
| the lifecycle tests | `assertMockOnly`, `assertBackstop` | backstop | none |
| the integration tests (`tests/integration`: VS Code with the `.vsix`, whose extension starts OpenCode) | `run.mjs`: `assertBackstop` and `assertMockOnly` on VS Code's environment, which pins the mock in `OPENCODE_CONFIG_CONTENT`; the suite: both again on the environment each OpenCode the extension started really has (`/proc/<pid>/environ`), before it sends anything | backstop, passed on by VS Code and the extension; the stray-provider check of phase 2 proves it | the step guard on each instance's event stream, against the count of the mock's turn log |

- **Before the start:** `assertMockOnly` refuses a start whose config does not pin the mock provider and a mock model (in `OPENCODE_CONFIG_CONTENT`, or in the sandbox's user config with nothing that hides it). A test that changes the config layers pins the mock in `OPENCODE_CONFIG_CONTENT`. A stack for the checks of the provider catalog, which sends no prompt, sets `withoutMock: true` instead and may have no answer at all. `assertBackstop` refuses a start that drops or changes one of the backstop's variables.
- **The network (backstop):** OpenCode's environment points `HTTP_PROXY` and `HTTPS_PROXY` (and their lower-case forms) at a closed local port, with `NO_PROXY=127.0.0.1,localhost` for the mock LLM. The tested OpenCode versions (`opencode-versions.json`) send every provider request through it, so a provider request to any other host fails with a refused connection and does not leave the machine. It covers the HTTP(S) requests of OpenCode and of the tools it runs that honour these variables, not raw sockets (`nc`, `ssh`, DNS). The test "a start without the mock provider reaches no network" of `tests/contract/backstop.test.ts` proves it for every tested version: a local recorder at the provider's address gets no connection, so the refusal comes from the proxy; the proof itself cannot reach the network.
- **After the step:** the mock counts the model requests it served (title requests aside). The step guard watches the events of every instance the harness starts: a step on a provider other than the mock, or a step that ended without a request at the mock, fails the test, and `runTurn` fails a turn that ended without one. `stack.ts` checks the store instead: no answer of another provider, and no more finished answers than the mock served. The integration suite fails the check a violation came in and stops (`tests/integration/guard.ts`).
- **ripgrep:** OpenCode's file search, `glob` and `grep` run `rg`; without one on PATH, OpenCode downloads it from GitHub, which the backstop blocks. `tests/contract/setup.ts` puts the ripgrep pinned in [`scripts/ripgrep.mjs`](scripts/ripgrep.mjs) (Linux x64 and arm64, with the SHA-256 of each release asset) first on OpenCode's PATH, and fails before any test if it cannot. The asset is downloaded once into the cache, like the OpenCode tarballs; in CI the download step of each `Contract` leg fetches it (`node scripts/ripgrep.mjs`), and the cache key has `scripts/ripgrep.mjs`, so a new pin saves a cache with its asset. Dependabot does not update it: a new version gets its release notes read and both SHA-256 checked against the release's `.sha256` files.

The binaries themselves are never reused from the cache: anything that can write to it could have changed them. `scripts/opencode.mjs` and `scripts/ripgrep.mjs` keep the tarballs in the cache, check each against its pinned integrity or SHA-256 in every run (downloading it again if it is missing or differs), and unpack the binaries into a run directory of their own (`runs/` in the cache, removed when the run ends, or by the next run after a day if it was killed). The unpack reads the tarball once, for the check and for tar, and keeps the binary only if that digest matches; otherwise it removes the run directory and fails. The binaries and their folders are read-only, and the contract and lifecycle setups make the run directory read-only once they have unpacked. A `runs/` that is a symbolic link is refused, and the clean-up follows no symbolic link.

## Dev build

A second build of the same commit with commands for manual checks (SPEC-DIST-06, issue #87). It is never released: the release workflow does not build it, and `check:vsix` without `--dev` fails on any dev code in a release `.vsix`.

- **Get it:** the artifact `vsix-dev-<sha7>` of the `Build` job (7 days), or locally `npm run package:dev` (after `npm ci`), which writes `dev-vscode-ext-opencode-<version>.vsix` next to the release file. `npm run build:dev` builds `dist/` only. `npm run package` and `npm run build` always build the release again.
- **Install:** **Extensions: Install from VSIX...** (or `code --install-extension <file>`), then reload the window. It keeps the release's extension ID (`publisher.name`), so installing it replaces the installed release (VS Code shows no second extension) and shares its state: settings, the stored state of the chat editors and the log. To go back, install the release `.vsix` again (**Extensions: Install from VSIX...**) and reload the window.
- **Tell it apart:** the Extensions view calls it **OpenCode (dev build)**, **OpenCode: Show Version** says `(dev build <sha7>)` and the log says so at activation, and the Command Palette has the category **OpenCode Dev**. A release has none of that.
- **Commands** (Command Palette, English only):
  - **OpenCode Dev: Show Element IDs** labels every `data-oc-id` of the active chat editor (run it again to hide the labels).
  - **OpenCode Dev: Toggle Loud Palette** puts the loud test palette of the E2E tests on the active chat editor, one colour per colour variable; run it again to take it off. A theme change while it is on keeps its new colours; reload the chat editor to be sure.
  - **OpenCode Dev: Log Protocol Messages (Toggle)** writes one line per message between the extension and the chat editors into the **OpenCode** log: type, the IDs it names, counts and size in bytes, never a text; at most 50 lines a second, the rest is counted.
  - **OpenCode Dev: Dump Store (IDs, Statuses, Counts)** opens an untitled JSON editor with what the session store holds, as far as it names no content (an allowlist: IDs, statuses, counts, types). Attach it to a bug report only after reading it.
- **Adding to it:** a dev command goes into `src/dev/manifest.json` (and its code under `src/dev/` or `src/webview/dev/`, behind `if (__DEV__)` where it is wired in), with a marker string there that the dev code uses; never into the committed `package.json`. A new field in the store dump is added to the allowlist in `src/dev/storeDump.ts` and to `ALLOWED_PATHS` in `tests/unit/dev-store-dump.test.ts`, deliberately.

## UI screenshots

[`docs/ui/`](docs/ui/) holds a screenshot of every part of the chat editor with a box and a label (the ID) round each element, shown in [`docs/ui-elements.md`](docs/ui-elements.md). They are generated from the E2E fixtures, never edited by hand.

- A PR that changes what the chat editor shows (an element added, moved or removed, a new state, a changed layout) runs `npm run docs:ui` and commits the result in `docs/ui/`, the same PR. How and where to run it: [AGENTS.md](AGENTS.md#build-and-test).
- A new element or state needs a fixture state in `tests/e2e/ui-docs-fixtures.ts` that shows it; CI names an ID of the catalog that no image shows.
- Review the images in the diff (or the artifact `ui-screenshots` of the `E2E (UI screenshots)` job). CI checks the manifest, not the pixels.

## Releases

[release-please](https://github.com/googleapis/release-please-action) ([`release-please.yml`](.github/workflows/release-please.yml)) keeps a release PR (`chore(main): release X.Y.Z`) up to date on every push to `main`: the version bump and `CHANGELOG.md`. The first release is `0.1.0`.

- Merging the release PR (squash, title unchanged) tags `vX.Y.Z` and creates the GitHub release.
- The workflow then checks that `package.json` matches the tag, packages, checks (`check:vsix`) and smoke-tests the `.vsix` in the minimum VS Code and the latest stable one, and attaches `vscode-ext-opencode-X.Y.Z.vsix` to the release. That job must not run the auto-merged tools: it has no `npm run check` (the tree passed the required checks) and calls the scripts with `node`, not with `npm run` or `npx`. A rerun of the workflow adds a missing file.
- Nothing is published to a marketplace. Users install the `.vsix` by hand (`code --install-extension vscode-ext-opencode-X.Y.Z.vsix`).
- Do not tag, bump versions or edit `CHANGELOG.md` by hand.
- The workflows use a GitHub App (secrets `RELEASE_APP_CLIENT_ID`, `RELEASE_APP_PRIVATE_KEY`), so that release PRs and auto-merges start the other workflows.
- The release workflow runs on pushes to `main` only, not on pull requests.
- release-please also bumps the `.vsix` version in [`docs/examples/devcontainer.json`](docs/examples/devcontainer.json) (`extra-files` in [`release-please-config.json`](release-please-config.json)). Its `OPENCODE_VERSION` is the newest tested version of [`opencode-versions.json`](opencode-versions.json); a unit test keeps both in step.

### Release checklist

Before merging the release PR, the owner runs the manual checklist [`docs/release-checklist.md`](docs/release-checklist.md) (SPEC-DIST-05) on the `vsix-<sha>` artifact of the Build job of the release PR's head: every environment (macOS, Windows 11, WSL, Fedora Linux, DevContainer, Remote-SSH, Codespaces), the end of the extension host on Windows, the diagrams in two VS Code versions, the keyboard and screen reader checks with VoiceOver, and the user guide. Each line has an ID (`RC-<AREA>-<n>`) that [`docs/specs/traceability.md`](docs/specs/traceability.md) cites.

### Traceability: the "Test" column

[`scripts/check-traceability.mjs`](scripts/check-traceability.mjs) (SPEC-DIST-05) lists every acceptance criterion (AC) of `docs/specs/*.md` and the automated tests and checklist lines that name it as `SPEC-X-N AC-M`, and writes the table of the section "Tests" of `traceability.md`.

- Name the AC in the test: a comment or the title, `SPEC-X-N AC-M` (also `AC-1, AC-2` and `AC-1–3`), anywhere below `tests/`. A hand check is a line of the checklist that starts with its ID and names the AC.
- `npm run traceability` writes the table; `npm run check:traceability` checks it. `tests/unit/traceability.test.ts` fails on a Must AC (a spec item that a Must row of the matrix lists) with neither a test nor a checklist line, on a table that differs from what the script writes (a renamed test file, a new reference), and on an entry of `ACCEPTED_GAPS` in the script that is no gap any more.
- A gap is closed by a test or a checklist line, not by an entry in `ACCEPTED_GAPS`; an entry needs its reason.
- A spec change, a new reference or a rename touches the table, so the unit tests read `docs/specs/*.md` and the checklist: they are not on the docs-only list, and a pull request that changes a spec runs the full CI.

## Dependencies

[Dependabot](.github/dependabot.yml) checks npm and GitHub Actions weekly (7-day cooldown), with `chore(deps)` titles.

- Minor and patch updates of npm and GitHub Actions are auto-merged after the required checks, but only if every commit in the PR is a verified Dependabot commit ([`dependabot-automerge.mjs`](scripts/dependabot-automerge.mjs)). The decision shows as a notice in the run.
- Left for the owner's review: major updates, and `esbuild`, `typescript`, `@vscode/vsce`, `actions/create-github-app-token`, `actions/download-artifact`, `dependabot/fetch-metadata` and `googleapis/release-please-action`. They wait for the owner; do not merge or update them on your own.
- Behind `main`: comment `@dependabot rebase` on the Dependabot PR, not "Update branch". That button adds a commit that is not Dependabot's, and auto-merge stops.
- `package.json` `overrides` gives `@vscode/vsce` `minimatch` 11.0.10: `@vscode/vsce` 4.1.1 needs `minimatch` `^10.2.6`, and no 10.x release has the fixes for GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4 (11.0.8 and newer). Remove the override once `@vscode/vsce` depends on `minimatch` `^11`; check it whenever `@vscode/vsce` is raised. After a change, `vsce ls` must list the same files as before.
- `@types/vscode` is ignored by Dependabot; it and `engines.vscode` are raised together by hand. TypeScript 6.1 and newer is ignored until typescript-eslint supports it.
