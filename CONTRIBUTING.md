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

The `status/*` labels show where an issue stands. An open issue without one is a new idea; a closed one without one is done. At most one status label at a time; swap them, do not stack them.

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

[`ci.yml`](.github/workflows/ci.yml) runs on every pull request and every push to `main`. All five checks must pass:

| Check | Runs |
| --- | --- |
| `Lint` | format check, ESLint, `tsc --noEmit` |
| `Test` | Vitest unit tests (after `Lint`) |
| `Build` | `npm run package`, `check:vsix`, uploads the `.vsix` as an artifact for 14 days (after `Test`) |
| `Smoke (1.95.0)` | installs the `.vsix` into the minimum VS Code of `engines.vscode` under Xvfb (after `Build`) |
| `Smoke (stable)` | the same in the latest stable VS Code (after `Build`) |

Each job writes a summary. Run `npm run check` locally first; `npm run test:smoke` needs Xvfb, see [AGENTS.md](AGENTS.md#build-and-test).

## Releases

[release-please](https://github.com/googleapis/release-please-action) keeps a release PR (`chore(main): release X.Y.Z`) up to date on every push to `main`: the version bump and `CHANGELOG.md`. The first release is `0.1.0`. The workflow arrives with the release setup (#5).

- Merging the release PR (squash, title unchanged) tags `vX.Y.Z` and creates the GitHub release.
- The release workflow attaches `vscode-ext-opencode-X.Y.Z.vsix` to the GitHub release.
- Nothing is published to a marketplace. Users install the `.vsix` by hand (`code --install-extension vscode-ext-opencode-X.Y.Z.vsix`).
- Do not tag, bump versions or edit `CHANGELOG.md` by hand.

## Dependencies

Dependabot configuration is added with the release setup (#5). Dependabot PRs wait for the owner: do not push to their branches and do not enable auto-merge.
