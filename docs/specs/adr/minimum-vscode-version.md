---
title: "ADR-4: Minimum VSCode version"
doc_type: adr
adr_id: ADR-4
version: "0.1"
status: accepted
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-01
traces: [NFR-ENV-01, NFR-ENV-02]
relates_to: [../overview.md]
---

# ADR-4: Minimum VSCode version

## Context

The specs use: `LogOutputChannel`, `vscode.l10n`, `TreeView.badge`, webview panel serializers, `vscode.diff`, the multi-file diff command `vscode.changes`, global `fetch` in the extension host (Node 20 in VSCode 1.95), Workspace Trust APIs. NG-4: VSCode only, no forks.

## Decision

`engines.vscode: "^1.95.0"`. Development and CI test against the latest stable VSCode and against 1.95.

## Consequences

- All listed APIs are stable in 1.95. The command `vscode.changes` exists in 1.95.0 and in the latest stable VSCode (smoke check "has the built-in command vscode.changes (ADR-4)" in `tests/smoke/suite.ts`, checks `Smoke (1.95.0)` and `Smoke (stable)`, 2026-12-01).
- DevContainer and Codespaces users on older VSCode builds must update.

## Alternatives considered

- Latest stable only: simpler testing, but forces updates for no functional gain.
- Lower minimum (1.80): would lose `vscode.changes` and the global `fetch` of the extension host (Node 16 in 1.80).
