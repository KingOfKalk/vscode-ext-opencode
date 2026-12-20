---
title: "Traceability: PRD v0.7 to specs"
doc_type: traceability
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-14
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.7"
coverage:
  requirements: 164
  must: 126
  must_without_spec: 0
generated_by: "script over the specs' Traces lines and extension_points frontmatter"
---

# Traceability: PRD v0.7 to specs

## Split PRD rows

Compound PRD rows are split here into sub-IDs. The PRD text is unchanged; the specs trace to the sub-IDs. Rows of FR-WT-06 (Could, after v1) are not split yet.

| Sub-ID | Part of the PRD row |
| --- | --- |
| FR-CON-09.1 | Each window uses its own instance, not shared with other windows |
| FR-CON-09.2 | Settings and user guide state that sessions in the own database are visible only in a TUI connected to this instance |
| FR-CON-14.1 | Commands to stop and to restart the own instance |
| FR-CON-14.2 | Confirmation before working sessions are cancelled |
| FR-CHAT-07.1 | OpenCode slash commands (built-in and custom) with autocompletion in the input box |
| FR-CHAT-07.2 | Built-ins OpenCode leaves to the client (/undo, /redo, /compact, /models, /agents, /new) are implemented by the extension |
| FR-CHAT-16.1 | Todo list shown live with item status and reachable without scrolling back |
| FR-CHAT-16.2 | Todo tool enabled in the own instance unless the user's config explicitly disables it |
| FR-CHAT-16.3 | With an existing instance (FR-CON-03) and the todo tool disabled, say how to enable it. N/A in v1: it needs FR-CON-03 (Should); SPEC-CFG-02 is its extension point |
| FR-CHG-15.1 | A change rejected in "per change" is not written and the rejection is reported to the agent |
| FR-CHG-15.2 | A change discarded after the write is restored and the discard is reported to the agent |
| FR-CHG-17.1 | New sessions start with review "per task" and approval "as configured" unless another default review mode is set |
| FR-CHG-17.2 | Child sessions inherit their parent's modes |
| FR-CHG-17.3 | Modes persist across window reloads |
| FR-PERM-01.1 | The request is shown with tool, target and "allow once", "allow always", "deny" |
| FR-PERM-01.2 | "Allow always" applies to the current session only unless saved as an OpenCode saved approval |
| FR-CFG-06.1 | Content of the client instructions (VSCode, Mermaid, clickable paths) |
| FR-CFG-06.2 | Delivery in the own instance as instance configuration (instructions file), applying to child sessions |
| FR-SUB-07.1 | In a child's chat editor: answer its permission requests and questions |
| FR-SUB-07.2 | In a child's chat editor: review its changes |
| FR-SUB-07.3 | In a child's chat editor: cancel it |
| FR-SUB-07.4 | Its input box is read-only while the subagent works |
| NFR-UX-01.1 | Fully operable by keyboard |
| NFR-UX-01.2 | Every control has an accessible name |
| NFR-UX-01.3 | New agent output and pending requests are announced to screen readers |
| NFR-REL-07.1 | No running processes left after uninstall |
| NFR-REL-07.2 | The user's OpenCode configuration is not changed |
| NFR-REL-07.3 | The user guide lists the files the extension creates and how to remove them |

## Matrix

Status: "specified" = covered by spec items with acceptance criteria; "extension point" = Should/Could, only the plug-in point is described (spec file in brackets); "after v1" = not covered in these specs.

| PRD ID | Prio | Spec items | Status |
| --- | --- | --- | --- |
| FR-CON-01 | Must | SPEC-INST-12, SPEC-INST-15 | specified |
| FR-CON-02 | Must | SPEC-INST-02, SPEC-INST-03 | specified |
| FR-CON-03 | Should | - | extension point (instance-lifecycle) |
| FR-CON-04 | Must | SPEC-API-04, SPEC-SES-03 | specified |
| FR-CON-05 | Must | SPEC-API-02, SPEC-API-05, SPEC-CHAT-06, SPEC-INST-06 | specified |
| FR-CON-06 | Must | SPEC-INST-01 | specified |
| FR-CON-07 | Must | SPEC-INST-05, SPEC-INST-06 | specified |
| FR-CON-08 | Should | - | extension point (instance-lifecycle) |
| FR-CON-09 | Must | SPEC-DIST-03 (FR-CON-09.2), SPEC-INST-03 (FR-CON-09.1), SPEC-INST-04 (FR-CON-09.1), SPEC-INST-11 (FR-CON-09.2) | specified |
| FR-CON-10 | Must | SPEC-INST-06, SPEC-INST-07 | specified |
| FR-CON-11 | Must | SPEC-CHAT-01, SPEC-INST-07, SPEC-INST-09 | specified |
| FR-CON-12 | Must | SPEC-INST-03, SPEC-INST-12 | specified |
| FR-CON-13 | Must | SPEC-API-04 | specified |
| FR-CON-14 | Must | SPEC-INST-08 (FR-CON-14.1), SPEC-INST-08 (FR-CON-14.2) | specified |
| FR-CHAT-01 | Must | SPEC-CHAT-01 | specified |
| FR-CHAT-02 | Must | SPEC-CHAT-04 | specified; the labels of the details column end in a colon, built in v1.0.0 (#437; `tests/webview/rendering.test.tsx`, `tests/webview/subagent-block.test.tsx`); "Thinking" collapsed from the start with a live counter built in v1.0.0 (#476; `tests/webview/thinking-clock.test.tsx`, `tests/webview/rendering.test.tsx`, `tests/e2e/thinking.spec.ts`); the diffs in the rows of `edit` and `patch` built in v0.5.0 (#234; `tests/unit/chat-tool-diffs.test.ts`, `tests/webview/tool-diffs.test.tsx`, the `tool-diffs` E2E fixture, the tool-row checks of `tests/e2e/diff-scroll.spec.ts`) |
| FR-CHAT-03 | Must | SPEC-CHAT-03 | specified |
| FR-CHAT-04 | Must | SPEC-CHAT-04 | specified |
| FR-CHAT-05 | Must | SPEC-CHAT-07 | specified |
| FR-CHAT-06 | Must | SPEC-CHAT-05 | specified |
| FR-CHAT-07 | Must | SPEC-CHAT-08 (FR-CHAT-07.1), SPEC-CHAT-08 (FR-CHAT-07.2) | specified; `/undo` and `/redo` built in v0.5.0 (#230); `/new` takes the chips along (SPEC-CHAT-09, #206; `tests/unit/chat-editors.test.ts`, `tests/unit/context-commands.test.ts`) |
| FR-CHAT-08 | Must | SPEC-CHAT-02, SPEC-CHAT-14 | specified |
| FR-CHAT-09 | Could | - | extension point (chat-editor) |
| FR-CHAT-10 | Must | SPEC-CHAT-02 | specified |
| FR-CHAT-22 | Must | SPEC-CHAT-03 | specified |
| FR-CHAT-11 | Must | SPEC-CHAT-10 | specified; built in v0.8.0 (issue 390; `tests/webview/diagram.test.tsx`, `tests/e2e/diagram.spec.ts`, the `diagram` E2E fixture) |
| FR-CHAT-12 | Must | SPEC-CHAT-10 | specified; built in v0.8.0 (issue 390; `tests/webview/diagram.test.tsx`, `tests/e2e/diagram.spec.ts`) |
| FR-CHAT-13 | Must | SPEC-CHAT-10 | specified; Show source and Copy source built in v0.8.0 (issue 390; `tests/webview/diagram.test.tsx`, `tests/e2e/diagram.spec.ts`) |
| FR-CHAT-14 | Rejected | - | rejected |
| FR-CHAT-15 | Could | - | extension point (chat-editor) |
| FR-CHAT-16 | Must | SPEC-CHAT-02 (FR-CHAT-16.1), SPEC-CHAT-13 (FR-CHAT-16.1), SPEC-CFG-01 (FR-CHAT-16.2), SPEC-CFG-02 (FR-CHAT-16.3, N/A in v1) | specified; the todo tool turned on in the own instance unless a layer of the user sets `experimental.todo` (FR-CHAT-16.2), built in v0.8.0 (#391; `tests/unit/instance-config-content.test.ts`, `tests/unit/instance-config-host.test.ts`, `tests/contract/instructions.test.ts`); the todo list shown live under the header with each item's status (FR-CHAT-16.1), built in v0.8.0 (#392; `tests/unit/chat-todo.test.ts`, `tests/unit/chat-todo-host.test.ts`, `tests/webview/todo.test.tsx`, E2E `todo` fixture, `tests/contract/todo.test.ts`) |
| FR-CHAT-17 | Must | SPEC-CHAT-15 | specified |
| FR-CHAT-18 | Should | - | extension point (chat-editor) |
| FR-CHAT-19 | Could | - | extension point (chat-editor) |
| FR-CHAT-20 | Must | SPEC-CHAT-16 | specified |
| FR-CHAT-21 | Must | SPEC-CHAT-07, SPEC-SUB-05 | specified; the cascade at depth 2 in v0.6.0 (#304) |
| FR-CHAT-23 | Should | SPEC-CHAT-15 | specified |
| FR-CHAT-24 | Should | SPEC-CHAT-18 | specified |
| FR-CTX-01 | Must | SPEC-CHAT-09, SPEC-CHAT-19 | specified |
| FR-CTX-02 | Must | SPEC-CHAT-09 | specified |
| FR-CTX-03 | Should | - | extension point (chat-editor) |
| FR-CTX-04 | Should | - | extension point (chat-editor) |
| FR-CTX-05 | Must | SPEC-CHAT-05, SPEC-CHAT-09 | specified; Edit of a queued message gives back its files and subagents as chips, checked again before the removal, built in v0.5.0 (#194; `tests/unit/chat-actions.test.ts`, `tests/unit/chat-editors.test.ts`, `tests/webview/app.test.tsx`, `tests/contract/queue.test.ts`) |
| FR-CTX-06 | Could | - | extension point (chat-editor) |
| FR-CTX-07 | Must | SPEC-CHAT-09 | specified; the name-based "sensitive" badge, independent of Git, built in v0.5.0 (#196; `tests/unit/sensitive.test.ts`, `tests/unit/chat-context.test.ts`, `tests/webview/context-chips.test.tsx`) |
| FR-CHG-01 | Must | SPEC-CHG-01, SPEC-CHG-02 | specified; the review manager (changes per turn, review states, revert state) built in v0.5.0 (#227), the lists under the answers (#228; `tests/unit/chat-changes.test.ts`, `tests/webview/changes.test.tsx`); the session's changes panel in the chat editor (#254; `tests/unit/chat-changes.test.ts`, `tests/webview/changes-panel.test.tsx`) |
| FR-CHG-02 | Must | SPEC-CHG-04 | specified; Open diff built in v0.5.0 (#232; `tests/unit/review-documents.test.ts`, `tests/unit/review-files.test.ts`, `tests/webview/changes.test.tsx`, the Smoke and Integration checks of SPEC-CHG-04) |
| FR-CHG-03 | Must | SPEC-CHG-05 | specified; Accept and Discard per file built in v0.5.0 (#233; `tests/unit/review-discard.test.ts`, `tests/webview/changes.test.tsx`, the `changes` E2E fixture); Accept all and Discard all of a task in v0.5.0 (#235) |
| FR-CHG-04 | Must | SPEC-CHG-07 | specified; Revert to before this message built in v0.5.0 (#230) |
| FR-CHG-05 | Must | SPEC-CHG-07 | specified; Undo revert built in v0.5.0 (#230) |
| FR-CHG-06 | Must | SPEC-CHG-08 | specified; built in v0.5.0 (#231): VS Code reloads documents without unsaved changes, the guard leaves them alone |
| FR-CHG-07 | Must | SPEC-CHG-08 | specified; built in v0.5.0 (#231): the warning with Compare, Keep my version and Use agent's version; in "per change" built in v0.7.0: the review card says "This file changed since the agent proposed this edit." and "This file has unsaved changes in the editor.", and Accept asks first (#358, #360; `tests/unit/held-files.test.ts`, `tests/contract/review-cards.test.ts`) |
| FR-CHG-08 | Must | SPEC-CHG-02, SPEC-CHG-03 | specified; the compact diff under each answer built in v0.5.0 (#228; `tests/webview/changes.test.tsx`, the `changes` E2E fixture) |
| FR-CHG-09 | Must | SPEC-CHG-03 | specified; Whole file and Compact diff in place built in v0.5.0 (#228; `tests/webview/changes.test.tsx`); Open diff in v0.5.0 (#232) |
| FR-CHG-10 | Must | SPEC-CHG-10 | specified; the task result in v0.5.0 (#235): informative in "per task" and "none", the agent is never held (`tests/unit/review-summary.test.ts`, `tests/webview/task-result.test.tsx`, the `task-result` E2E fixture); AC-1 of SPEC-CHG-10 (a subagent's writes during a step of the parent are in the parent's turn diff, so in the result once): contract probe "P4, P8 (decision 2)" in `tests/contract/probes-review.test.ts`; AC-2 of SPEC-CHG-10 (sending while files are unreviewed keeps the flag, the next task end notifies): "the task result and the detector together" in `tests/unit/signals.test.ts`; AC-1 and AC-3 of SPEC-CHG-10 (a subagent's own changes, also a background one's, in the task result, v0.6.0, #303): "the subagents of a task" in `tests/unit/review-summary.test.ts`, the cross-session tests in `tests/unit/review-discard.test.ts`, the `task-result` E2E fixture; against the released OpenCode binaries (#324): `tests/contract/review-subagents.test.ts` and `review-subagents-background.test.ts` |
| FR-CHG-11 | Must | SPEC-CHG-04, SPEC-CHG-10, SPEC-SUB-04 | specified; Open all of an answer's changes built in v0.5.0 (#232); the result summary at task end with Accept all, Discard all and Open all in v0.5.0 (#235; the range read in the review contract test); a task's file resolves by the task's own state or only when every turn of the task that changed it has a state (#293, `ranges` in the review states; "a task file resolves only when every turn that changed it has a state" in `tests/unit/review-manager.test.ts`); files that changed again after the task: marked, Accept asks first (a user turn's row only where it resolves the file), Accept all skips them (#286; contract probe "P13" in `tests/contract/probes-review.test.ts`, "a listed path that changed again after the task" in `tests/unit/review-summary.test.ts`, "rows that changed again after the task" in `tests/webview/task-result.test.tsx`, the `task-result` E2E fixture); the same across windows and reloads (#295: both marks count, task ends join their lists, a commit after the task cuts them, an unreadable `again` reads as `true`, a pending task end asks, an unknown list cancels; "#295" tests in `tests/unit/review-summary.test.ts` and `tests/unit/review-states.test.ts`); the subagents' changes in the task result (#303): one row per path naming who changed it, each source's diff, the actions over every source, Discard newest first across sessions with a note to each session, states in each session, Open of a subagent's line ("the subagents of a task" in `tests/unit/review-summary.test.ts`, "#303" in `tests/unit/review-discard.test.ts` and `tests/unit/chat-checks.test.ts`, the `task-result` E2E fixture, `docs/ui/task-result-subagents.png`); a reverted task keeps its subagents' changes reviewable, staged and committed (#322; "a reverted task keeps its subagents' changes reviewable" in `tests/unit/review-summary.test.ts` and `tests/webview/task-result.test.tsx`, "#322" in `tests/unit/review-states.test.ts`, `tests/unit/review-discard.test.ts` and `tests/unit/chat-editors.test.ts`, the `task-result` E2E fixture); a committed revert keeps what only the task result listed: its descendants past the 50 sources as sources, what no chat can resolve counted (#331; "the commit keeps what only the task result listed" in `tests/unit/review-summary.test.ts`); the root's next task end takes over what a commit left counted, where its Accept all clears it, and a committed task's record names up to 100 sources (#337; "the next task end takes over what a commit left counted" in `tests/unit/review-summary.test.ts`, "#337" in `tests/unit/review-states.test.ts`); a subagent's change the revert took out of its file no longer counts, and a commit in the subagent's own chat keys its source again to the turns left (#332; "rows a revert already restored are not left to review" in `tests/unit/review-summary.test.ts`, "outOfFile" in `tests/unit/review-discard.test.ts`, "#332" in `tests/webview/task-result.test.tsx` and `tests/contract/review-subagents.test.ts`); the remaining review findings of that check (#339): a write by another tool heard by a watch of the workspace's files, a window with unsaved changes in the file wins over the one whose check found the change out (no record removed, no `done`), at most 1,000 reads per revert, and list writes merged with the record's list ("the remaining review findings of the restored-row check" and "N3 (review 1 of #338, #339)" in `tests/unit/review-summary.test.ts`, "a write that replaces the list of sources" in `tests/unit/review-states.test.ts`); a subagent deleted before the task end keeps its files as rows with Accept and Open file, one gone with a resync counts one more, at most 200 kept per root (#323; "a subagent deleted before the task end" in `tests/unit/review-summary.test.ts`); a deleted subagent's part of a file the main session changed too, and that of "N more subagents", stays to review after the main session's Discard, until the row Accept or Accept all takes it per path, and a Discard with nothing left to take out says "discarded already" (#333; "the main session's Discard of a file a deleted subagent changed too" in `tests/unit/review-summary.test.ts`, "#333" in `tests/unit/review-discard.test.ts` and `tests/unit/chat-editors.test.ts`); the leftovers of those reviews (#334): the task end's backstop for subagents deleted before it that this window never saw, a step of a kept one in the batch of its delete, a live source whose parent was deleted first after a reload, the note of an answer row's Discard, the row Accept and Accept all of a reverted task while the main session's set cannot be read, an action from a reverted result after Undo revert, Discard all's message, `{more}` per path ("the leftovers of the task result reviews" in `tests/unit/review-summary.test.ts`, "#334" in `tests/unit/chat-editors.test.ts` and `tests/unit/chat-checks.test.ts`; the delete order: "#334" in `tests/contract/probes-subagents-depth.test.ts`; Undo revert of a deleted background subagent's write: "#334" in `tests/contract/review-subagents-background.test.ts`); what a task end may have missed in v0.6.0 (#341: the calls of the tree read from OpenCode after a reload or a resync, a deleted grandchild, steps past the cap, a history loaded in part or a closed chat, a child past the session list; "the backstop reads what it missed" in `tests/unit/review-summary.test.ts`; #348: the record written at once while the check runs, the read bounded by an earlier record, a skewed server clock, a subagent that worked unseen, a live subagent below a deleted parent; "#348" in `tests/unit/review-summary.test.ts`, `tests/unit/review-states.test.ts` and `tests/unit/task-end.test.ts`); in "per change" the rows of edits accepted on their cards are accepted at turn end, with the marks "Written without review", "Changed by formatter" and "Changed after you accepted it" (#359; `tests/unit/per-change-review.test.ts`, `tests/webview/task-result.test.tsx`) |
| FR-CHG-12 | Must | SPEC-CHG-11 | specified; "per task" and "none" in v0.5.0, "per change" built in v0.7.0 (#360; `tests/unit/review-modes.test.ts`, `tests/webview/review-mode.test.tsx`, `tests/unit/chat-editors.test.ts`) |
| FR-CHG-21 | Must | SPEC-CHG-09, SPEC-PERM-06 | specified; the broker side of "per change" (session rules per agent, held edits, the child race) built in v0.7.0 (#357, released with #360, which removed the gate `PER_CHANGE`; `tests/unit/edit-rules.test.ts`, `tests/unit/per-change-rules.test.ts`, `tests/contract/per-change.test.ts`); the review cards (Accept, Reject with feedback, the data-loss guard, Open diff) (#358; `tests/unit/held-edits.test.ts`, `tests/unit/held-files.test.ts`, `tests/webview/review-card.test.tsx`, `tests/contract/review-cards.test.ts`); a request the store first learned from a resync has no baseline (#368; `tests/unit/held-files.test.ts`, `tests/unit/store.test.ts`); paths relative to the session folder in a subfolder of a Git repository (#367; `tests/contract/probes-per-change.test.ts`, `tests/unit/held-edits.test.ts`); the review states of accepted held edits and the marks (#359; `tests/unit/per-change-review.test.ts`, `tests/contract/review-states-per-change.test.ts`); the warning of saved edit approvals in the header, Show and Remove (#360; `tests/unit/saved-edits.test.ts`, `tests/unit/approvals-command.test.ts`, `tests/webview/saved-edits.test.tsx`) |
| FR-CHG-13 | Should | - | extension point (changes-review) |
| FR-CHG-14 | Should | - | extension point (changes-review) |
| FR-CHG-15 | Must | SPEC-CHG-05 (FR-CHG-15.2), SPEC-CHG-09 (FR-CHG-15.1) | specified; FR-CHG-15.2 built in v0.5.0 (#233): the file restored, one synthetic note per burst (`tests/unit/review-discard.test.ts`, the Integration check of Ctrl+Z and Undo, the Contract check of the note in the next request); FR-CHG-15.1 built in v0.7.0 with the review cards (#358, #360): Reject with the feedback, or "The user rejected this change." (`tests/unit/held-edits.test.ts`, `tests/contract/review-cards.test.ts`) |
| FR-CHG-16 | Must | SPEC-CHG-06 | specified; "waiting for review" in "per task" built in v0.5.0 (#235; `tests/unit/review-summary.test.ts`, `tests/unit/signals.test.ts`); a task file is resolved only when every turn that changed it has a state (#293; `tests/unit/review-manager.test.ts`); the task records stay within a size budget of 4 MiB (#343; `tests/unit/review-states.test.ts`, `tests/contract/probes-review.test.ts` P12); a failed or cut-off write of task records is retried and replayed after a reload as a join (#352; `tests/unit/review-retry.test.ts`); "waiting for review" in "per change" while a held edit waits, a shell request keeps "waiting for permission" (#359, F10; `tests/unit/per-change-review.test.ts`), built in v0.7.0 (#360) |
| FR-CHG-17 | Must | SPEC-CHG-11 (FR-CHG-17.1), SPEC-CHG-11 (FR-CHG-17.2), SPEC-CHG-11 (FR-CHG-17.3) | specified; the review mode in v0.5.0 (#229); inherited by a grandchild in v0.6.0 (#304); "per change" as the default (a session without a mode of its own shows "per task"; a new session is switched before its chat editor opens) built in v0.7.0 (#360; `tests/unit/review-modes.test.ts`, `tests/unit/session-commands.test.ts`, `tests/unit/manifest.test.ts`); overlapping switches of one session leave every subagent in its parent's mode in v1.0.0 (#385; `tests/unit/review-mode-races.test.ts`) |
| FR-CHG-18 | Must | SPEC-CHG-02 | specified; kinds, sizes and `opencode.diff.maxTextSizeKB` in the review manager built in v0.5.0 (#227), the rows and the sizes of binary files (`workspace.fs.stat`) in the lists (#228); Discard where the patch holds the "before" content, else "Use Revert to before this message" (decision 10 of #16, #233) |
| FR-CHG-19 | Must | SPEC-CHG-07 | specified; the pre-checks of Revert and Undo revert built in v0.5.0 (#230); saves during an outage while the session is idle, while its events are held, and the lifetime of those records in v1.0.0 (#266) |
| FR-CHG-20 | Must | SPEC-CHG-07 | specified; revert actions inert while the session or a subagent works, built in v0.5.0 (#230) |
| FR-PERM-01 | Must | SPEC-PERM-02 (FR-PERM-01.1), SPEC-PERM-02 (FR-PERM-01.2) | specified |
| FR-PERM-02 | Must | SPEC-SES-03, SPEC-SES-05 | specified |
| FR-PERM-03 | Must | SPEC-PERM-03 | specified |
| FR-PERM-04 | Must | SPEC-PERM-05 | specified |
| FR-PERM-05 | Must | SPEC-PERM-04 | specified |
| FR-PERM-06 | Must | SPEC-CHAT-02, SPEC-CFG-07, SPEC-PERM-01 | specified; the review mode picker with "per change" built in v0.7.0 (#360; `tests/webview/review-mode.test.tsx`) |
| FR-PERM-07 | Must | SPEC-PERM-04 | specified |
| FR-PERM-08 | Must | SPEC-PERM-07, SPEC-SUB-04 | specified |
| FR-PERM-09 | Must | SPEC-CHG-09, SPEC-PERM-04, SPEC-PERM-06 | specified; held edits are never answered by grants or unattended mode, built in v0.7.0 (#357, released with #360; `tests/unit/per-change-rules.test.ts`, `tests/contract/per-change.test.ts`); a switch writes each session's rules with its mode in one `PATCH`, so no other window removes them as a leftover (#375; `tests/unit/per-change-rules.test.ts`, `tests/contract/probes-session-rules.test.ts`); the unattended badge says edits still wait for review in "per change" (#360; `tests/webview/saved-edits.test.tsx`) |
| FR-PERM-10 | Must | SPEC-PERM-08 | specified |
| FR-PERM-11 | Must | SPEC-PERM-08 | specified |
| FR-PERM-12 | Should | - | extension point (permissions-modes) |
| FR-PERM-13 | Should | SPEC-PERM-09 | specified |
| FR-SES-01 | Must | SPEC-SES-01 | specified |
| FR-SES-02 | Must | SPEC-SES-02 | specified |
| FR-SES-11 | Must | SPEC-SES-02 | specified |
| FR-SES-03 | Should | - | extension point (sessions-statusbar) |
| FR-SES-04 | Must | SPEC-API-03, SPEC-API-06, SPEC-API-07 | specified |
| FR-SES-05 | Must | SPEC-API-02, SPEC-API-03, SPEC-API-05 | specified |
| FR-SES-06 | Must | SPEC-SES-02 | specified |
| FR-SES-07 | Could | - | extension point (sessions-statusbar) |
| FR-SES-08 | Must | SPEC-API-06, SPEC-SES-01 | specified |
| FR-SES-09 | Must | SPEC-SES-02 | specified |
| FR-SES-10 | Must | SPEC-CHAT-01 | specified |
| FR-CFG-01 | Must | SPEC-CFG-07 | specified; the model picker is a list in the chat, the Command Palette a Quick Pick (#204); the host filters the list, at most 500 models per answer, with the ID and the match count (#218) |
| FR-CFG-02 | Must | SPEC-CFG-07 | specified |
| FR-CFG-03 | Must | SPEC-CFG-01 | specified |
| FR-CFG-04 | Must | SPEC-CFG-08 | specified; the states, events, sizes and provider logins probed on 2.4.1, 2.4.6 and 2.5.1 (#426; `tests/contract/probes-status.test.ts`, `tests/lifecycle/lifecycle.test.ts` for the MCP processes); the Status view with MCP servers and providers built in v1.0.0 (#428; `tests/unit/status-rows.test.ts`, `status-reader.test.ts`, `status-view.test.ts`, `tests/contract/status.test.ts`, the Status view test of `tests/integration/suite.ts`; owner decisions 2 (a), replaced for Needs login by Q7(a) on #428 (Log In to MCP Server), and 3 (a) of #20) |
| FR-CFG-05 | Could | SPEC-CFG-09 | specified (pulled in: done by the guided login `opencode.auth.login`) |
| FR-CFG-06 | Must | SPEC-CFG-01 (FR-CFG-06.2), SPEC-CFG-04 (FR-CFG-06.2), SPEC-CFG-05 (FR-CFG-06.1) | specified; the shipped default with capability tags and the combined file in `instructions` built in v0.8.0 (#391; `tests/unit/instructions-combined.test.ts`, `tests/contract/instructions.test.ts`, `tests/lifecycle/lifecycle.test.ts`) |
| FR-CFG-07 | Must | SPEC-CFG-03 | specified; the four levels and their enable settings built in v0.8.0 (#391; the user level and the default override as settings, owner decision 2a on #19; `tests/unit/instructions-levels.test.ts`); edited in an editor tab and turned on and off from a Quick Pick and a CodeLens, built in v0.8.0 (#393, owner decision 4a on #19; `tests/unit/instructions-edit.test.ts`) |
| FR-CFG-17 | Must | SPEC-CFG-06 | specified; the read-only combined view with the state of each level, its size and the large mark, equal to the combined file byte for byte and live, with "Show combined" in the Command Palette, the Sessions view's `...` menu, the session actions of a chat editor, the levels Quick Pick and the CodeLens of a level editor, built in v0.8.0 (#394; `tests/unit/instructions-view.test.ts`, `tests/unit/instructions-writer.test.ts`, `tests/unit/instructions-edit.test.ts`) |
| FR-CFG-08 | Must | SPEC-CFG-03 | specified; the shipped default in `dist/instructions/default.md`, the user's levels outside the extension's files, built in v0.8.0 (#391); Reset and "A newer default is available" with Compare built in v0.8.0 (#393; `tests/unit/instructions-edit.test.ts`, with the update path of AC-1) |
| FR-CFG-09 | Must | SPEC-CFG-01, SPEC-CFG-04 | specified; merged into a user's `OPENCODE_CONFIG_CONTENT`, the user config untouched, built in v0.8.0 (#391; `tests/unit/instance-config-content.test.ts`, `tests/contract/instructions.test.ts`) |
| FR-CFG-10 | Should | - | extension point (client-instructions-config) |
| FR-CFG-11 | Must | SPEC-CFG-07 | specified |
| FR-CFG-12 | Must | SPEC-CFG-07 | specified |
| FR-CFG-13 | Must | SPEC-CFG-09 | specified |
| FR-CFG-14 | Must | SPEC-CFG-04 | specified; the writer (500 ms, atomic, only on change) and the notice in the chat built in v0.8.0 (#391; `tests/unit/instructions-writer.test.ts`, `tests/unit/instructions-notice.test.ts`, `tests/contract/instructions.test.ts`) |
| FR-CFG-15 | Must | SPEC-CFG-05 | specified; the capability registry and its test built in v0.8.0 (#391; `tests/unit/instructions-combined.test.ts`) |
| FR-CFG-16 | Must | SPEC-CFG-04, SPEC-INST-10 | specified; the project file read only while trusted, inside the session folder, a regular file of at most 128 KB (1 MB until #427), built in v0.8.0 (#391; `tests/unit/instructions-levels.test.ts`, `tests/contract/instructions.test.ts`); created only on the user's command after a modal, never while untrusted, through a symbolic link or out of the folder, checked again at write time (#393; `tests/unit/instructions-edit.test.ts`) |
| FR-UI-01 | Must | SPEC-PLAT-02, SPEC-SES-06, SPEC-SUB-04 | specified |
| FR-UI-02 | Must | SPEC-CHAT-17, SPEC-PLAT-01 | specified |
| FR-UI-03 | Should | SPEC-CHAT-19 | specified |
| FR-UI-04 | Must | SPEC-CHAT-12 | specified |
| FR-UI-05 | Could | SPEC-INST-11 | specified (beyond v1 scope) |
| FR-UI-06 | Must | SPEC-SES-01 | specified |
| FR-UI-10 | Must | SPEC-SES-05 | specified |
| FR-UI-07 | Could | - | extension point (sessions-statusbar) |
| FR-UI-08 | Must | SPEC-API-06, SPEC-SES-03 | specified |
| FR-UI-11 | Must | SPEC-SES-03 | specified |
| FR-UI-09 | Must | SPEC-SES-04 | specified |
| FR-SUB-01 | Must | SPEC-SUB-02, SPEC-SUB-04 | specified |
| FR-SUB-02 | Must | SPEC-SUB-02, SPEC-SUB-04, SPEC-SUB-06 | specified |
| FR-SUB-03 | Must | SPEC-SUB-01 | specified |
| FR-SUB-04 | Must | SPEC-SUB-03 | specified; the label as a link and the chain at depth 2 in v0.6.0 (#304) |
| FR-SUB-05 | Must | SPEC-SES-01, SPEC-SUB-01 | specified |
| FR-SUB-06 | Must | SPEC-CHAT-09, SPEC-SUB-07 | specified |
| FR-SUB-07 | Must | SPEC-SUB-03 (FR-SUB-07.1), SPEC-SUB-05 (FR-SUB-07.3), SPEC-SUB-06 (FR-SUB-07.1), SPEC-SUB-06 (FR-SUB-07.2), SPEC-SUB-06 (FR-SUB-07.3), SPEC-SUB-06 (FR-SUB-07.4) | specified; requests of a grandchild answered from the root in v0.6.0 (#304) |
| FR-WT-01 | Could | - | after v1, not specified |
| FR-WT-02 | Could | - | after v1, not specified |
| FR-WT-03 | Could | - | after v1, not specified |
| FR-WT-04 | Could | - | after v1, not specified |
| FR-WT-05 | Could | - | after v1, not specified |
| FR-WT-06 | Could | - | after v1, not specified |
| FR-WT-07 | Could | - | after v1, not specified |
| NFR-SEC-01 | Must | SPEC-INST-03, SPEC-INST-15 | specified |
| NFR-SEC-02 | Must | SPEC-API-01, SPEC-INST-04 | specified |
| NFR-SEC-03 | Must | SPEC-PLAT-05 | specified |
| NFR-SEC-04 | Must | SPEC-PLAT-05 | specified |
| NFR-SEC-05 | Must | SPEC-INST-10 | specified |
| NFR-SEC-06 | Must | SPEC-CHAT-10, SPEC-CHAT-11 | specified; Mermaid in strict mode, its SVG cleaned again, its chunks under the nonce-only policy, built in v0.8.0 (issue 390; `tests/e2e/diagram.spec.ts`) |
| NFR-ENV-01 | Must | SPEC-INST-15 | specified |
| NFR-ENV-02 | Must | SPEC-INST-01, SPEC-INST-15 | specified; on Windows a failed `taskkill` of the stop is logged, built in v1.0.0 (#430; `tests/unit/instance-process-windows.test.ts`); the `.vsix` smoke and integration tests run in a real VS Code on Windows and macOS too, built in v1.0.0 (#433, required checks since #455; `Smoke (windows)`, `Smoke (macos)`, `Integration (windows)`, `Integration (macos)`, with one VS Code version for all systems of a run from `VS Code versions`); on Windows their runners end the processes of a run by their command line and creation time, never by a PID of the past, built in v1.0.0 (#455, #466; `tests/unit/vscode-run.test.ts`, `tests/lifecycle/sweep.test.ts`) |
| NFR-ENV-03 | Must | SPEC-INST-03, SPEC-INST-15 | specified |
| NFR-ENV-04 | Should | SPEC-DIST-02 | specified (pulled in: delivered with v0.2.0, PR #39) |
| NFR-PERF-01 | Should | SPEC-API-10 | specified (beyond v1 scope) |
| NFR-PERF-02 | Should | SPEC-API-10, SPEC-CHAT-03 | specified (beyond v1 scope) |
| NFR-PERF-03 | Should | SPEC-INST-02 | specified (beyond v1 scope) |
| NFR-COMP-01 | Must | SPEC-DIST-04, SPEC-INST-01 | specified; v1.0.0 tests 2.4.1, 2.4.6 and 2.5.1, range `>=2.4.1 <2.6.0` (#427; the contract tests on all three) |
| NFR-COMP-04 | Must | SPEC-DIST-04 | specified; v1.0.0 pins 2.4.1, 2.4.6 and 2.5.1 with their npm integrity (#427) |
| NFR-COMP-02 | Must | SPEC-API-01, SPEC-API-03, SPEC-API-08, SPEC-CHAT-04, SPEC-DIST-04 | specified; the version differences of 2.4.4 to 2.5.1 recorded in the specs ("Version difference (#427)") and tested per version |
| NFR-COMP-03 | Must | SPEC-API-02, SPEC-API-07 | specified |
| NFR-UX-01 | Must | SPEC-PLAT-02 (NFR-UX-01.1), SPEC-PLAT-03 (NFR-UX-01.2), SPEC-PLAT-03 (NFR-UX-01.3), SPEC-CHAT-04 (reduced motion and screen readers of the Thinking counter, #476) | specified; the chat editor part built in v1.0.0 (#429; `tests/e2e/keyboard-walkthrough.spec.ts`, `tests/e2e/keyboard-sweep.spec.ts`, `tests/webview/announcements.test.tsx`, `tests/unit/guide-keys.test.ts`), the native views too (`tests/integration/suite.ts`; reading with a screen reader, modal dialogs and context menus on the release checklist, `RC-A11Y-1` to `RC-A11Y-14`); a Quick Pick or input box opened right after Enter keeps the focus while the chat editor loads (#457; `src/webview/host-focus.ts`, `tests/webview/host-focus.test.ts`, `tests/integration/suite.ts`) |
| NFR-UX-02 | Must | SPEC-CHAT-17, SPEC-PLAT-01 | specified |
| NFR-REL-01 | Must | SPEC-API-05, SPEC-API-09, SPEC-CHAT-06 | specified; from OpenCode 2.4.5 on a history read or resync mid-step shows each character of the streaming text once, built in v1.0.0 (#444; `tests/unit/store-replay.test.ts`, `tests/unit/connection.test.ts`, `tests/contract/store.test.ts`) |
| NFR-REL-02 | Must | SPEC-PLAT-04 | specified |
| NFR-DIST-01 | Could | - | extension point (distribution-docs-testing) |
| NFR-DIST-02 | Must | SPEC-DIST-01 | specified |
| NFR-DIST-03 | Must | SPEC-DIST-02 | specified; listed under the categories AI and Chat, built in v1.0.0 (issue 438; `tests/unit/manifest.test.ts`) |
| NFR-DOC-01 | Must | SPEC-DIST-03 | specified; the guide gets its final pass in v1.0.0 (#432): the install on each system and remote setup, the Status view, the keys and screen readers, removing; every command title is named in it (`tests/unit/guide-commands.test.ts`), the key tables are checked against `package.json` (`tests/unit/guide-keys.test.ts`) |
| NFR-DOC-02 | Must | SPEC-DIST-03 | specified |
| NFR-DOC-03 | Should | SPEC-DIST-03 | specified (pulled in: delivered with v0.2.0, PR #39) |
| NFR-REL-03 | Must | SPEC-PLAT-04, SPEC-INST-13 | specified |
| NFR-REL-04 | Must | SPEC-INST-13 | specified |
| NFR-REL-05 | Should | - | not planned (owner, 2026-12-02; i18n-a11y-logging) |
| NFR-REL-06 | Should | - | extension point (i18n-a11y-logging), deferred after v1.0.0 (#431, owner decision 2026-12-16) |
| NFR-REL-07 | Must | SPEC-DIST-03 (NFR-REL-07.3), SPEC-INST-05 (NFR-REL-07.1), SPEC-INST-14 (NFR-REL-07.1), SPEC-INST-14 (NFR-REL-07.2), SPEC-INST-14 (NFR-REL-07.3) | specified; VS Code 1.95.0 and 1.151.1 keep the extension's `workspaceStorage` on uninstall and delete its `globalStorage` of the default profile at the first or second start after it (#472), so v1.0.0 builds "Delete Data of This Workspace" and the guide says what stays and where (#430, #472; `tests/integration/uninstall.mjs`, `tests/unit/uninstall-shared.test.ts`, `tests/lifecycle/lifecycle.test.ts`, `tests/unit/data-delete.test.ts`, `tests/unit/data-command.test.ts`) |

## Errata

Deviations from the PRD wording that the owner accepted. The PRD text is unchanged; the spec named here is the reference.

| PRD ID | Erratum | Decided | Spec |
| --- | --- | --- | --- |
| NFR-SEC-06 | "Inline styles only where diagram rendering requires them" cannot be enforced: a content security policy cannot limit inline styles to the diagram elements. The chat editor page allows `style-src 'unsafe-inline'` as a whole, because Mermaid injects inline styles (spike F3); scripts stay nonce-only. Accepted risk: CSS injection only, mitigated by escaped HTML, Mermaid strict mode and DOMPurify. No sandboxed iframe per diagram (OS-6) | 2026-11-29 | SPEC-CHAT-11 |
| NFR-SEC-03 | "Store credentials only in VSCode's secret storage" does not hold for logins made with `opencode.auth.login`. Since OS-5 (#22, PR #30), OpenCode itself stores such API keys and OAuth tokens in its database (table `credential`), which the extension creates per workspace under `storageUri` (`opencode/opencode.db`, one database per workspace). The extension stores no credentials itself, and `GET /api/credential` (clear text) is not used. | 2026-12-02 | SPEC-PLAT-05, SPEC-INST-03 |

## Tests

The column "Test" (SPEC-DIST-05) is written by `npm run traceability` (`scripts/check-traceability.mjs`): every acceptance criterion (AC) of the specs, with the files of the automated tests that name it as `SPEC-X-N AC-M` (anywhere below `tests/`) and the lines of the [release checklist](../release-checklist.md) (`RC-…`) that name it. Do not edit the table by hand: add the reference to the test or the checklist line, then run the script. "Prio" is the highest priority of the PRD rows that list the spec item (`-`: none does). `tests/unit/traceability.test.ts` fails on a Must AC with neither a test nor a checklist line, unless the script lists it as an accepted gap with its reason, and on a table that differs from what the script writes (a renamed test file, a new reference).

| AC | Prio | Test |
| --- | --- | --- |
| SPEC-API-01 AC-1 | Must | `tests/unit/api-client.test.ts` |
| SPEC-API-01 AC-2 | Must | `tests/unit/api-client.test.ts` |
| SPEC-API-02 AC-1 | Must | `tests/unit/api-events.test.ts`, `tests/unit/connection.test.ts` |
| SPEC-API-02 AC-2 | Must | `tests/contract/stack.ts`, `tests/contract/store.test.ts`, `tests/unit/connection.test.ts` |
| SPEC-API-04 AC-1 | Must | `tests/unit/connection.test.ts` |
| SPEC-API-04 AC-2 | Must | `tests/unit/connection.test.ts` |
| SPEC-API-05 AC-1 | Must | `tests/webview/app.test.tsx` |
| SPEC-API-05 AC-2 | Must | `tests/contract/store.test.ts` |
| SPEC-API-05 AC-3 | Must | `tests/contract/store.test.ts` |
| SPEC-API-06 AC-1 | Must | `tests/contract/store.test.ts` |
| SPEC-API-06 AC-2 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-API-06 AC-3 | Must | `tests/unit/store.test.ts` |
| SPEC-API-07 AC-1 | Must | `tests/contract/store.test.ts`, `tests/unit/store.test.ts` |
| SPEC-API-08 AC-1 | Must | `tests/unit/store.test.ts` |
| SPEC-API-08 AC-2 | Must | `tests/unit/chat-tools.test.ts`, `tests/unit/store.test.ts`, `tests/webview/rendering.test.tsx` |
| SPEC-API-09 AC-1 | Must | `tests/contract/store.test.ts` |
| SPEC-CHG-01 AC-1 | Must | `tests/contract/review.test.ts` |
| SPEC-CHG-02 AC-1 | Must | `tests/webview/changes.test.tsx` |
| SPEC-CHG-02 AC-2 | Must | `tests/webview/changes.test.tsx` |
| SPEC-CHG-03 AC-1 | Must | `tests/unit/review-patch.test.ts` |
| SPEC-CHG-03 AC-2 | Must | `tests/webview/changes.test.tsx` |
| SPEC-CHG-04 AC-1 | Must | `tests/unit/review-documents.test.ts` |
| SPEC-CHG-04 AC-2 | Must | `tests/unit/review-documents.test.ts` |
| SPEC-CHG-05 AC-1 | Must | `tests/contract/review.test.ts` |
| SPEC-CHG-05 AC-2 | Must | `tests/integration/suite.ts` |
| SPEC-CHG-06 AC-1 | Must | `tests/unit/review-summary.test.ts` |
| SPEC-CHG-07 AC-1 | Must | `tests/contract/revert.test.ts` |
| SPEC-CHG-07 AC-2 | Must | `tests/unit/review-revert-commands.test.ts` |
| SPEC-CHG-07 AC-3 | Must | `tests/unit/review-revert-commands.test.ts` |
| SPEC-CHG-08 AC-1 | Must | `tests/integration/shared.mjs`, `tests/integration/suite.ts` |
| SPEC-CHG-08 AC-2 | Must | `tests/integration/shared.mjs`, `tests/integration/suite.ts` |
| SPEC-CHG-09 AC-1 | Must | `tests/contract/probes-per-change.test.ts`, `tests/contract/review-cards.test.ts` |
| SPEC-CHG-09 AC-2 | Must | `tests/contract/probes-per-change.test.ts`, `tests/contract/review-cards.test.ts` |
| SPEC-CHG-09 AC-3 | Must | `tests/contract/probes-per-change.test.ts`, `tests/contract/review-cards.test.ts` |
| SPEC-CHG-10 AC-1 | Must | `tests/contract/review-subagents.test.ts` |
| SPEC-CHG-10 AC-2 | Must | `tests/unit/signals.test.ts` |
| SPEC-CHG-10 AC-3 | Must | `tests/contract/review-subagents-background.test.ts` |
| SPEC-CHG-11 AC-1 | Must | `tests/webview/review-mode.test.tsx` |
| SPEC-CHG-11 AC-2 | Must | `tests/contract/per-change.test.ts` |
| SPEC-CHG-11 AC-3 | Must | `tests/unit/review-modes.test.ts` |
| SPEC-CHAT-01 AC-1 | Must | `tests/integration/suite.ts` |
| SPEC-CHAT-01 AC-2 | Must | `tests/integration/mock.ts`, `tests/integration/shared.mjs`, `tests/integration/suite.ts` |
| SPEC-CHAT-01 AC-3 | Must | `tests/integration/suite.ts` |
| SPEC-CHAT-02 AC-1 | Must | `tests/e2e/chat.spec.ts` |
| SPEC-CHAT-02 AC-2 | Must | `tests/webview/input-bar-app.test.tsx` |
| SPEC-CHAT-02 AC-3 | Must | `tests/webview/input-bar-app.test.tsx` |
| SPEC-CHAT-02 AC-4 | Must | `tests/webview/input-bar-app.test.tsx` |
| SPEC-CHAT-02 AC-5 | Must | `tests/webview/input-bar-app.test.tsx` |
| SPEC-CHAT-02 AC-6 | Must | `tests/e2e/toolbar-widths.spec.ts` |
| SPEC-CHAT-02 AC-7 | Must | `tests/e2e/toolbar-widths.spec.ts` |
| SPEC-CHAT-03 AC-1 | Must | `tests/unit/chat-editors.test.ts`, `tests/webview/rendering.test.tsx` |
| SPEC-CHAT-03 AC-2 | Must | `tests/webview/rendering.test.tsx` |
| SPEC-CHAT-03 AC-3 | Must | `tests/webview/app.test.tsx`, `tests/webview/replay.test.tsx`, `tests/webview/styles.test.ts` |
| SPEC-CHAT-03 AC-4 | Must | `tests/webview/rendering.test.tsx` |
| SPEC-CHAT-03 AC-5 | Must | `tests/webview/markdown-spacing.test.tsx` |
| SPEC-CHAT-04 AC-1 | Must | `tests/webview/replay.test.tsx` |
| SPEC-CHAT-04 AC-2 | Must | `tests/webview/rendering.test.tsx`, `tests/webview/replay.test.tsx` |
| SPEC-CHAT-04 AC-3 | Must | `tests/webview/rendering.test.tsx` |
| SPEC-CHAT-04 AC-4 | Must | `tests/webview/step-spacing.test.tsx` |
| SPEC-CHAT-04 AC-5 | Must | `tests/webview/tool-diffs.test.tsx` |
| SPEC-CHAT-04 AC-6 | Must | `tests/webview/tool-diffs.test.tsx` |
| SPEC-CHAT-04 AC-7 | Must | `tests/e2e/thinking.spec.ts`, `tests/webview/thinking-clock.test.tsx` |
| SPEC-CHAT-04 AC-8 | Must | `tests/e2e/thinking.spec.ts`, `tests/webview/thinking-clock.test.tsx` |
| SPEC-CHAT-04 AC-9 | Must | `tests/e2e/thinking.spec.ts`, `tests/webview/thinking-clock.test.tsx` |
| SPEC-CHAT-05 AC-1 | Must | `tests/contract/queue.test.ts` |
| SPEC-CHAT-05 AC-2 | Must | `tests/contract/queue.test.ts` |
| SPEC-CHAT-05 AC-3 | Must | `tests/contract/queue.test.ts` |
| SPEC-CHAT-05 AC-4 | Must | `tests/unit/chat-actions.test.ts` |
| SPEC-CHAT-06 AC-1 | Must | `tests/webview/app.test.tsx` |
| SPEC-CHAT-07 AC-1 | Must | `tests/contract/chat.test.ts` |
| SPEC-CHAT-07 AC-2 | Must | `tests/contract/queue.test.ts` |
| SPEC-CHAT-07 AC-3 | Must | `tests/contract/queue.test.ts` |
| SPEC-CHAT-08 AC-1 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-CHAT-08 AC-2 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-CHAT-08 AC-3 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-CHAT-08 AC-4 | Must | `tests/unit/slash-confirm.test.ts` |
| SPEC-CHAT-08 AC-5 | Must | `tests/unit/slash-confirm.test.ts` |
| SPEC-CHAT-08 AC-6 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-CHAT-09 AC-1 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-CHAT-09 AC-2 | Must | `tests/unit/context-commands.test.ts` |
| SPEC-CHAT-09 AC-3 | Must | `tests/unit/mentions.test.ts` |
| SPEC-CHAT-09 AC-4 | Must | `tests/webview/mentions-app.test.tsx` |
| SPEC-CHAT-09 AC-5 | Must | `tests/webview/rendering.test.tsx` |
| SPEC-CHAT-10 AC-1 | Must | `tests/e2e/diagram.spec.ts`, `RC-DIAG-1`, `RC-DIAG-2` |
| SPEC-CHAT-10 AC-2 | Must | `tests/webview/diagram.test.tsx` |
| SPEC-CHAT-10 AC-3 | Must | `tests/webview/diagram.test.tsx` |
| SPEC-CHAT-10 AC-4 | Must | `tests/webview/diagram.test.tsx`, `RC-DIAG-1`, `RC-DIAG-2` |
| SPEC-CHAT-10 AC-5 | Must | `tests/webview/diagram.test.tsx` |
| SPEC-CHAT-11 AC-1 | Must | `tests/e2e/chat.spec.ts` |
| SPEC-CHAT-12 AC-1 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-CHAT-12 AC-2 | Must | `tests/unit/chat-files.test.ts` |
| SPEC-CHAT-12 AC-3 | Must | `tests/unit/chat-files.test.ts` |
| SPEC-CHAT-12 AC-4 | Must | `tests/webview/file-links.test.tsx` |
| SPEC-CHAT-12 AC-5 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-CHAT-12 AC-6 | Must | `tests/unit/chat-files.test.ts` |
| SPEC-CHAT-13 AC-1 | Must | `tests/contract/todo.test.ts`, `tests/unit/chat-todo-host.test.ts`, `tests/webview/todo.test.tsx` |
| SPEC-CHAT-14 AC-1 | Must | `tests/unit/chat-metrics.test.ts` |
| SPEC-CHAT-14 AC-2 | Must | `tests/unit/chat-metrics.test.ts` |
| SPEC-CHAT-14 AC-3 | Must | `tests/webview/metrics.test.tsx` |
| SPEC-CHAT-14 AC-4 | Must | `tests/unit/chat-metrics.test.ts` |
| SPEC-CHAT-15 AC-1 | Must | `tests/unit/chat-metrics.test.ts` |
| SPEC-CHAT-15 AC-2 | Must | `tests/webview/metrics.test.tsx` |
| SPEC-CHAT-15 AC-3 | Must | `tests/webview/metrics.test.tsx` |
| SPEC-CHAT-15 AC-4 | Must | `tests/webview/metrics.test.tsx` |
| SPEC-CHAT-15 AC-5 | Must | `tests/webview/metrics.test.tsx` |
| SPEC-CHAT-16 AC-1 | Must | `tests/contract/chat.test.ts`, `tests/unit/chat-view.test.ts`, `tests/webview/app.test.tsx` |
| SPEC-CHAT-17 AC-1 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-CHAT-17 AC-2 | Must | `tests/e2e/grid.spec.ts` |
| SPEC-CHAT-18 AC-1 | Should | - |
| SPEC-CHAT-18 AC-2 | Should | - |
| SPEC-CHAT-18 AC-3 | Should | - |
| SPEC-CHAT-18 AC-4 | Should | - |
| SPEC-CHAT-18 AC-5 | Should | - |
| SPEC-CHAT-18 AC-6 | Should | - |
| SPEC-CHAT-18 AC-7 | Should | - |
| SPEC-CHAT-18 AC-8 | Should | - |
| SPEC-CHAT-18 AC-9 | Should | - |
| SPEC-CHAT-18 AC-10 | Should | - |
| SPEC-CHAT-18 AC-11 | Should | - |
| SPEC-CHAT-19 AC-1 | Must | `tests/unit/context-commands.test.ts` |
| SPEC-CHAT-19 AC-2 | Must | `tests/unit/context-commands.test.ts` |
| SPEC-CHAT-19 AC-3 | Must | `tests/unit/context-commands.test.ts` |
| SPEC-CHAT-19 AC-4 | Must | `tests/unit/context-commands.test.ts` |
| SPEC-CFG-01 AC-1 | Must | `tests/contract/instructions.test.ts`, `tests/contract/probes-instructions.test.ts` |
| SPEC-CFG-01 AC-2 | Must | `tests/contract/instructions.test.ts`, `tests/contract/probes-todo.test.ts` |
| SPEC-CFG-01 AC-3 | Must | `tests/contract/instructions.test.ts`, `tests/contract/probes-todo.test.ts` |
| SPEC-CFG-03 AC-1 | Must | `tests/unit/instructions-edit.test.ts` |
| SPEC-CFG-03 AC-2 | Must | `tests/unit/instructions-edit.test.ts` |
| SPEC-CFG-03 AC-3 | Must | `tests/contract/instructions.test.ts` |
| SPEC-CFG-04 AC-1 | Must | `tests/contract/instructions.test.ts` |
| SPEC-CFG-04 AC-2 | Must | `tests/contract/instructions.test.ts`, `tests/contract/probes-instructions.test.ts` |
| SPEC-CFG-04 AC-3 | Must | `tests/contract/instructions.test.ts`, `tests/contract/probes-instructions.test.ts` |
| SPEC-CFG-05 AC-1 | Must | `tests/unit/instructions-combined.test.ts` |
| SPEC-CFG-06 AC-1 | Must | `tests/unit/instructions-view.test.ts` |
| SPEC-CFG-06 AC-2 | Must | `tests/unit/instructions-view.test.ts` |
| SPEC-CFG-06 AC-3 | Must | `tests/unit/instructions-view.test.ts` |
| SPEC-CFG-06 AC-4 | Must | `tests/unit/instructions-view.test.ts` |
| SPEC-CFG-07 AC-1 | Must | `tests/contract/pickers.test.ts`, `tests/unit/chat-view.test.ts`, `tests/unit/pickers.test.ts` |
| SPEC-CFG-07 AC-2 | Must | `tests/contract/pickers.test.ts` |
| SPEC-CFG-07 AC-3 | Must | `tests/unit/picker-commands.test.ts` |
| SPEC-CFG-07 AC-4 | Must | `tests/webview/model-list.test.tsx` |
| SPEC-CFG-07 AC-5 | Must | `tests/unit/picker-commands.test.ts` |
| SPEC-CFG-08 AC-1 | Must | `tests/contract/status.test.ts` |
| SPEC-CFG-08 AC-2 | Must | `tests/unit/status-rows.test.ts` |
| SPEC-CFG-08 AC-3 | Must | `tests/unit/status-rows.test.ts` |
| SPEC-CFG-08 AC-4 | Must | `tests/unit/status-reader.test.ts` |
| SPEC-CFG-09 AC-1 | Must | `tests/webview/app.test.tsx` |
| SPEC-CFG-09 AC-3 | Must | `tests/unit/provider-check.test.ts` |
| SPEC-CFG-09 AC-2 | Must | `tests/contract/store.test.ts` |
| SPEC-DIST-02 AC-1 | Must | `RC-ENV-5` |
| SPEC-DIST-03 AC-1 | Must | `RC-DOC-1` |
| SPEC-DIST-04 AC-1 | Must | `tests/contract/baseline.test.ts` |
| SPEC-DIST-06 AC-1 | - | - |
| SPEC-DIST-06 AC-2 | - | - |
| SPEC-DIST-06 AC-3 | - | - |
| SPEC-DIST-06 AC-3a | - | - |
| SPEC-DIST-06 AC-3b | - | - |
| SPEC-DIST-06 AC-4 | - | - |
| SPEC-PLAT-01 AC-1 | Must | `tests/webview/app.test.tsx` |
| SPEC-PLAT-01 AC-2 | Must | `tests/unit/l10n.test.ts` |
| SPEC-PLAT-02 AC-1 | Must | `tests/e2e/keyboard-walkthrough.spec.ts`, `RC-A11Y-2`, `RC-A11Y-4`, `RC-A11Y-5`, `RC-A11Y-6` |
| SPEC-PLAT-03 AC-1 | Must | `tests/e2e/chat.spec.ts` |
| SPEC-PLAT-03 AC-2 | Must | `tests/e2e/keyboard-walkthrough.spec.ts`, `RC-A11Y-1` |
| SPEC-PLAT-04 AC-1 | Must | `tests/contract/store.test.ts`, `tests/unit/instance-host.test.ts`, `tests/unit/log.test.ts` |
| SPEC-PLAT-05 AC-1 | Must | `tests/integration/canaries.ts`, `tests/integration/connections.ts`, `tests/integration/driver.ts`, `tests/integration/run.mjs`, `tests/integration/shared.mjs`, `tests/integration/suite.ts`, `tests/unit/integration.test.ts` |
| SPEC-INST-01 AC-1 | Must | `tests/smoke/results.mjs`, `tests/smoke/suite.ts`, `tests/unit/sessions-welcome.test.ts`, `tests/unit/user-guide.test.ts` |
| SPEC-INST-01 AC-2 | Must | `tests/unit/instance-binary.test.ts`, `tests/unit/instance-manager.test.ts` |
| SPEC-INST-01 AC-3 | Must | `tests/unit/instance-binary.test.ts`, `tests/unit/instance-warnings.test.ts` |
| SPEC-INST-02 AC-1 | Must | `tests/smoke/suite.ts`, `tests/unit/status-bar.test.ts` |
| SPEC-INST-02 AC-2 | Must | `tests/integration/suite.ts`, `tests/smoke/results.mjs`, `tests/smoke/run.mjs`, `tests/smoke/suite.ts`, `tests/unit/sessions-view.test.ts`, `tests/unit/sessions-welcome.test.ts` |
| SPEC-INST-03 AC-1 | Must | `tests/contract/baseline.test.ts`, `tests/contract/instance.test.ts` |
| SPEC-INST-03 AC-2 | Must | `tests/contract/baseline.test.ts`, `tests/contract/instance.test.ts` |
| SPEC-INST-03 AC-3 | Must | `tests/contract/baseline.test.ts`, `tests/contract/instance.test.ts` |
| SPEC-INST-03 AC-4 | Must | `tests/unit/instance-process.test.ts` |
| SPEC-INST-04 AC-1 | Must | `tests/contract/instance.test.ts` |
| SPEC-INST-05 AC-1 | Must | `tests/contract/fixtures/parent.ts`, `tests/contract/instance.test.ts`, `tests/lifecycle/lifecycle.test.ts`, `RC-WIN-2` |
| SPEC-INST-05 AC-2 | Must | `RC-CORE-8`, `RC-WIN-1` |
| SPEC-INST-05 AC-3 | Must | `RC-CORE-7`, `RC-WIN-1` |
| SPEC-INST-05 AC-4 | Must | `tests/lifecycle/lifecycle.test.ts` |
| SPEC-INST-06 AC-1 | Must | `tests/contract/store.test.ts`, `tests/unit/connection.test.ts` |
| SPEC-INST-06 AC-2 | Must | `tests/unit/instance-messages.test.ts` |
| SPEC-INST-07 AC-1 | Must | `tests/contract/recovery.test.ts`, `tests/integration/suite.ts` |
| SPEC-INST-07 AC-2 | Must | `tests/contract/recovery.test.ts` |
| SPEC-INST-07 AC-3 | Must | `tests/contract/recovery.test.ts` |
| SPEC-INST-08 AC-1 | Must | `tests/unit/instance-host.test.ts` |
| SPEC-INST-08 AC-2 | Must | `tests/contract/recovery.test.ts` |
| SPEC-INST-09 AC-1 | Must | `tests/integration/suite.ts` |
| SPEC-INST-10 AC-1 | Must | `tests/unit/sessions-view.test.ts`, `tests/unit/sessions-welcome.test.ts` |
| SPEC-INST-10 AC-2 | Must | `tests/unit/sessions-view.test.ts` |
| SPEC-INST-11 AC-1 | Must | `tests/unit/manifest.test.ts` |
| SPEC-INST-11 AC-2 | Must | `tests/unit/user-guide.test.ts` |
| SPEC-INST-12 AC-1 | Must | `tests/unit/sessions-view.test.ts`, `tests/unit/sessions-welcome.test.ts` |
| SPEC-INST-13 AC-1 | Must | `tests/contract/instance.test.ts` |
| SPEC-INST-14 AC-1 | Must | `tests/lifecycle/lifecycle.test.ts` |
| SPEC-INST-14 AC-2 | Must | `tests/integration/uninstall-shared.mjs`, `tests/integration/uninstall.mjs`, `tests/unit/uninstall-shared.test.ts` |
| SPEC-INST-14 AC-3 | Must | `tests/lifecycle/lifecycle.test.ts` |
| SPEC-INST-15 AC-1 | Must | `RC-ENV-1`, `RC-ENV-2`, `RC-ENV-3`, `RC-ENV-4`, `RC-ENV-5`, `RC-ENV-6`, `RC-ENV-7` |
| SPEC-PERM-01 AC-1 | Must | `tests/webview/toolbar-compact.test.tsx` |
| SPEC-PERM-02 AC-1 | Must | `tests/webview/app.test.tsx` |
| SPEC-PERM-02 AC-2 | Must | `tests/contract/grants.test.ts` |
| SPEC-PERM-02 AC-3 | Must | `tests/contract/probes-permissions.test.ts` |
| SPEC-PERM-03 AC-1 | Must | `tests/contract/unattended.test.ts` |
| SPEC-PERM-04 AC-1 | Must | `tests/contract/unattended.test.ts` |
| SPEC-PERM-04 AC-2 | Must | `tests/contract/unattended.test.ts` |
| SPEC-PERM-04 AC-3 | Must | `tests/contract/per-change.test.ts`, `tests/unit/per-change-rules.test.ts`, `tests/webview/saved-edits.test.tsx` |
| SPEC-PERM-05 AC-1 | Must | `tests/contract/forms.test.ts` |
| SPEC-PERM-05 AC-2 | Must | `tests/webview/form.test.tsx` |
| SPEC-PERM-06 AC-1 | Must | `tests/contract/per-change.test.ts` |
| SPEC-PERM-06 AC-2 | Must | `tests/contract/per-change.test.ts` |
| SPEC-PERM-06 AC-3 | Must | `tests/contract/per-change.test.ts` |
| SPEC-PERM-07 AC-1 | Must | `tests/unit/notifier.test.ts` |
| SPEC-PERM-07 AC-2 | Must | `tests/unit/notifier.test.ts` |
| SPEC-PERM-08 AC-1 | Must | `tests/contract/permissions.test.ts` |
| SPEC-PERM-08 AC-2 | Must | `tests/webview/app.test.tsx` |
| SPEC-PERM-09 AC-1 | Should | - |
| SPEC-PERM-09 AC-2 | Should | - |
| SPEC-PERM-09 AC-3 | Should | - |
| SPEC-PERM-09 AC-4 | Should | - |
| SPEC-PERM-09 AC-5 | Should | - |
| SPEC-PERM-09 AC-6 | Should | - |
| SPEC-PERM-09 AC-7 | Should | - |
| SPEC-PERM-09 AC-8 | Should | - |
| SPEC-PERM-09 AC-9 | Should | - |
| SPEC-PERM-09 AC-10 | Should | - |
| SPEC-PERM-09 AC-11 | Should | - |
| SPEC-SES-01 AC-1 | Must | `tests/unit/session-rows.test.ts`, `tests/unit/sessions-view.test.ts` |
| SPEC-SES-01 AC-2 | Must | `tests/unit/session-rows.test.ts` |
| SPEC-SES-01 AC-3 | Must | `tests/unit/sessions-view.test.ts` |
| SPEC-SES-01 AC-4 | Must | `tests/unit/sessions-view.test.ts` |
| SPEC-SES-01 AC-5 | Must | `tests/unit/sessions-view.test.ts` |
| SPEC-SES-01 AC-6 | Must | `tests/unit/sessions-view.test.ts` |
| SPEC-SES-01 AC-7 | Must | `tests/unit/session-commands.test.ts` |
| SPEC-SES-01 AC-8 | Must | `tests/unit/session-commands.test.ts` |
| SPEC-SES-01 AC-9 | Must | `tests/unit/session-commands.test.ts` |
| SPEC-SES-01 AC-10 | Must | `tests/unit/sessions-view.test.ts` |
| SPEC-SES-01 AC-11 | Must | `tests/unit/sessions-view.test.ts` |
| SPEC-SES-02 AC-1 | Must | `tests/contract/store.test.ts`, `tests/integration/suite.ts`, `tests/unit/chat-editors.test.ts`, `tests/unit/session-commands.test.ts`, `tests/webview/app.test.tsx` |
| SPEC-SES-02 AC-2 | Must | `tests/unit/session-manage-commands.test.ts`, `RC-A11Y-3` |
| SPEC-SES-02 AC-3 | Must | `tests/unit/session-manage-commands.test.ts` |
| SPEC-SES-02 AC-4 | Must | `tests/unit/session-manage-commands.test.ts` |
| SPEC-SES-02 AC-5 | Must | `tests/unit/session-manage-commands.test.ts` |
| SPEC-SES-02 AC-6 | Must | `tests/unit/session-manage-commands.test.ts` |
| SPEC-SES-02 AC-7 | Must | `tests/unit/session-manage-commands.test.ts` |
| SPEC-SES-02 AC-8 | Must | `tests/unit/session-manage-commands.test.ts` |
| SPEC-SES-02 AC-9 | Must | `tests/webview/toolbar-compact.test.tsx` |
| SPEC-SES-03 AC-1 | Must | `tests/unit/session-overview.test.ts`, `tests/unit/status-bar.test.ts` |
| SPEC-SES-03 AC-3 | Must | `tests/unit/status-bar.test.ts` |
| SPEC-SES-03 AC-2 | Must | `tests/contract/store.test.ts`, `tests/unit/connection.test.ts` |
| SPEC-SES-04 AC-1 | Must | `tests/unit/chat-editors.test.ts`, `tests/unit/session-overview.test.ts`, `tests/webview/app.test.tsx` |
| SPEC-SES-05 AC-1 | Must | `tests/contract/store.test.ts`, `tests/unit/session-overview.test.ts` |
| SPEC-SES-06 AC-1 | Must | `tests/unit/manifest.test.ts` |
| SPEC-SUB-02 AC-1 | Must | `tests/webview/subagent-block.test.tsx` |
| SPEC-SUB-02 AC-2 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-SUB-03 AC-1 | Must | `tests/contract/permissions.test.ts` |
| SPEC-SUB-03 AC-2 | Must | `tests/contract/permissions.test.ts` |
| SPEC-SUB-03 AC-3 | Must | `tests/unit/chat-editors.test.ts` |
| SPEC-SUB-04 AC-1 | Must | `tests/contract/chat.test.ts`, `tests/unit/notifier.test.ts` |
| SPEC-SUB-05 AC-1 | Must | `tests/contract/chat.test.ts` |
| SPEC-SUB-06 AC-1 | Must | `tests/webview/subagent-chat.test.tsx` |
