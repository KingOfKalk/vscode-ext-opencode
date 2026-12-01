# AGENTS.md

Guidance for any coding agent working in this repository. [CONTRIBUTING.md](CONTRIBUTING.md) has the workflow.

## Rules

- Keep changes minimal and focused. Follow the code that is already there.
- Never commit secrets, or generated files (`dist/`, `*.vsix`, `node_modules/`).
- No AI attribution in commits, pull requests, issues, code or docs. No `Co-Authored-By`.
- Commits and PR titles are Conventional Commits; the type drives the release version.
- Never commit or push to `main`. Work on a branch, open a draft PR, push only to `origin`.
- Never edit `CHANGELOG.md` or `.release-please-manifest.json`; the release PR owns them. Never tag or bump `version` by hand.
- Never push to a Dependabot branch and never enable auto-merge. Merging is the owner's job.
- This repo is public: no tokens, local paths, personal data, gists, forks or visibility changes.
- No publishing to any marketplace: no publish script, token or step.
- Dependencies: look up the latest stable version at its source, never take it from memory; pin it exactly; actions by full commit SHA with a `# vX.Y.Z` comment. Name the versions in the PR.
- Workflows: `permissions: {}` at the top and the minimum per job, `persist-credentials: false` on checkout, no `pull_request_target`, runners pinned to `ubuntu-26.04`, `timeout-minutes` on every job.
- Shell scripts fail loudly (`set -euo pipefail`); a script that hides a failure is a bug.

## Issues

- Work starts from an issue: open one, or claim the one you were given (set `status/in-progress`). The status labels and transitions are in [CONTRIBUTING.md](CONTRIBUTING.md#issue-lifecycle).
- Comment on every status transition.

## Specs

- The requirements are the PRD in [`docs/prd/`](docs/prd/): what the extension must do.
- The specs in [`docs/specs/`](docs/specs/) say how; start with [`overview.md`](docs/specs/overview.md). Decisions are ADRs in [`docs/specs/adr/`](docs/specs/adr/).
- Requirement IDs (`FR-*`, `NFR-*`) and spec IDs (`SPEC-*`) are traced in [`docs/specs/traceability.md`](docs/specs/traceability.md). Cite the IDs in code comments, tests and PRs; keep the specs in sync when behaviour changes.

## Build and test

The extension code does not exist yet. The build and test commands, and the definition of done that uses them, are added with the project scaffold (issue #4).
