---
title: "Spec: Changes and review"
doc_type: spec
spec_id: SPEC-CHG
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-07
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [FR-CHG-01, FR-CHG-02, FR-CHG-03, FR-CHG-04, FR-CHG-05, FR-CHG-06, FR-CHG-07, FR-CHG-08, FR-CHG-09, FR-CHG-10, FR-CHG-11, FR-CHG-12, FR-CHG-15, FR-CHG-16, FR-CHG-17, FR-CHG-18, FR-CHG-19, FR-CHG-20, FR-CHG-21]
extension_points: [FR-CHG-13, FR-CHG-14]
relates_to: [overview.md, permissions-modes.md, subagents.md]
---

# Spec: Changes and review

The review manager lists what the agent changed, shows it as diffs, lets the user accept or discard per file, and drives revert. Review mode "per change" holds edits before they are written; that hold is implemented in the permission broker (SPEC-PERM-06), and this spec covers what the user sees and does with changes.

## Terms

- **Turn:** the work on one user message in one session (OpenCode's diff unit, `GET /api/session/{sessionID}/diff` "from the first prompt after the session was last idle until its next idle marker").
- **Task:** a turn of a root session plus all turns its child sessions ran until the root is idle and no child runs (PRD glossary; detection in SPEC-SUB-04).
- **Change:** one file's difference within a turn or task. Kinds: `added`, `modified`, `deleted` (OpenCode `FileDiff.status`). Renames appear as `deleted` plus `added`.
- **Review state per change:** `pending` (held, not yet written; "per change" only), `unreviewed`, `accepted`, `discarded`, `rejected`.

## SPEC-CHG-01 Change model and sources

**Traces:** FR-CHG-01

- When a step ends with files (`session.step.ended` with `files`), the review manager fetches `GET /api/session/{sessionID}/diff` for the current turn twice: with `context=3` (compact) and without `context` (full-file patch). Results are cached per (session, turn, path).
- For a held edit ("per change"), the change comes from the permission request's `metadata` (`files: [FileDiff]` for `edit`/`write`, `diff` plus `files` for `patch`) before anything is written.
- Both sides of each change are reconstructed from the full-file patch, so no extra file reads of OpenCode's snapshots are needed.
- Review states are stored in `Session.metadata["vscodeExt.review"]` as `{[turnID]: {[path]: state}}` so they survive reloads (SPEC-CHG-11).

**Acceptance criteria**

- AC-1 Given the agent edits two files in one turn, then the chat editor lists both files under that answer, and the session's "Changes" list shows them grouped by message.

**How v0.5.0 builds it** (#227; `src/review/manager.ts`, `src/review/states.ts`, the review index of `src/store/state.ts`; the lists that show it follow with #228):

- **Turn:** named by the ID of the user message that started it, the `from` of the diff. OpenCode's turn runs from the first user message after the session was idle to its next idle marker; a message steered into a running turn belongs to it. A synthetic message (a subagent's result) starts an execution that no diff names: such a turn is `unavailable`. `from` must be a user message (an assistant's is 400, an unknown one 404, both `unavailable`; not final, a resync reads it again).
- **Index:** the store keeps, for every known session, its turns with the paths their steps changed (`session.step.ended` and `session.step.failed` with `files`: a stopped or failed step keeps what it wrote, P3), from `inbox.delivered` of a user or synthetic message to the end of the execution; at most 500 turns per session and 2,000 paths per turn (`more` past that). The paths are relative to the Git root, as in the diff (contract test). A step of a turn whose user message the store did not see (connected in the middle, or a resync that found the session working, which closes the turn the index had) goes to a new unnamed turn; the manager names it from the history, for every session, and a steered message never names it. Named after the turn it went on from, the two merge. An unnamed turn that a resync closed goes on with the next step (it is not replaced as an ended one is), so two resyncs before the naming lose no path. While the user message is not on the latest page of the history (a long turn), naming is tried at most every 5 s, not per step.
- **Reads:** while a turn runs, each step that changed files reads the diff with `context=3`, at most one read per session every 250 ms (a burst of 50 steps is at most 2 reads); at the end of the turn once more with `context=3`, then once without `context` (the whole files, one hunk each). A turn that ended with both reads is final and never read again. A compact read of a turn that is not final drops its whole files, so no count or size is older than the list; parallel whole views of a running turn are one read. Eagerly only for root sessions and sessions with a chat editor (until the lists of #228 show them these reads have no reader yet); any other turn is read when asked for; such a turn asked for while it runs is read again on the next ask after each later step. A failed read is tried again when asked for, at most every 5 s; so is a whole read that failed after a good compact one (any error, also 404): the list of the compact read stays, the turn is not final, and a whole view answers `failed`. The newest turn of a session that works without a current turn (after a resync) counts as running until the session is idle. Once a session is idle, every cached turn of it that is not final is read again, whole (eagerly or on the next ask, as above): a turn a resync closed, whose later steps went to an unnamed turn that never got its name, lists them then. At most 8 reads run at once; the others wait their turn.
- **Cache:** at most 100 turns and 32 Mi characters of patches, least recently used first; an evicted turn is read again when asked for, also for a diff query or review states (both read the turn first). A turn being read is not evicted; turns whose reads wait for a slot hold no patches yet, and each read that ends evicts again, so the bound holds once the reads ended. The list of a turn is built once per read, not per query. A resync reads again what is not final; a deleted session and the cap take the cache along; an entry that goes aborts its reads.
- **Commit:** `session.revert.committed {to}` drops the messages from `to` on. The index drops the turn `to` started and the later ones; if `to` is a step, the later turns, and its turn (the holder) loses its steps from `to` on (its paths stay: the index does not know which step changed which). If the index does not know `to` (a steered message, a turn older than the index), every turn from `to` on in ID order goes, since OpenCode's IDs ascend (checked by the contract test), and the last turn before it is the holder. Limit: a prompt may carry an ID its client chose (`id` of the prompt body); a client that chooses IDs out of that order breaks this ID order, and such a commit may drop or keep the wrong turns of the history. The extension's own prompts take OpenCode's IDs. The manager drops the cached turns from `to` on, also those read from the history, and reads the holder again.
- **No snapshots** (no Git, `snapshots: false`): the diff is `[]` and the assistant's record has no `snapshot`: `snapshotsOff`. A failed step without a snapshot says nothing about snapshots.
- **Paths:** `file` of the diff is relative to the Git root. The webview asks for a diff by `(sessionID, turn, path)` (`diffQuery`). The host takes a triple the manager lists, or one of a turn it knows (the index, the history) whose list is not in the cache; `diff()` reads that turn first and answers only for a path it lists, from the patches OpenCode sent; it never reads a path the webview names.
- **Kinds past the 10 MB cap:** a whole-file read without a hunk is truncated when its counts or the compact patch show lines; whether a file is binary comes from the compact read (a binary file past the cap is a header with 0/0 counts there too).
- **Revert state:** `SessionRecord.revert` from the record, the snapshot and `session.revert.staged`, `.cleared` and `.committed`; the client has `sessionDiff`, `revertStage`, `revertClear`, `revertCommit` and `synthetic`. A 409 `SessionBusyError` (stage, clear or commit while the session works) is a `BusyError`.
- **Review states (deviation, decision 5 of #16):** stored as `{turns: {[turnID]: {at, files: {[path]: "accepted" | "discarded"}}}, acceptedBefore?}` instead of `{[turnID]: {[path]: state}}`: `unreviewed` is no entry, at most 2,000 entries; past that the oldest turns go, but never one of the write at hand, and every turn that started at or before `acceptedBefore` counts as accepted (turns left over the cap keep their discarded entries only). An `acceptedBefore` later than now (or not a number) is ignored, and written back as it came unless a trim sets its own. Keys this version does not know (in the review object, in a turn, turns of another shape) are written back as they came, and so are file entries it cannot read (another state, another shape) until a state is set for that path here; they count for no cap and go with their turn. Written through the `MetadataWriter` of the modes, every other key kept, one write per burst. Two windows or clients that write at once: the last write wins (the writer reads the record right before it writes, but OpenCode has no compare-and-set).
- **Not settled by the probes:** steps before a user message is steered into an execution that a synthetic message started; the index gives them to the synthetic turn (`unavailable`).
- Logs name session IDs and counts, never a path or a patch.

## SPEC-CHG-02 Change lists in the chat editor

**Traces:** FR-CHG-01, FR-CHG-08, FR-CHG-18

- **Per message:** under each answer that changed files, a "Changed files (n)" block lists path, kind and `+added -removed` line counts; each entry expands to the compact diff (SPEC-CHG-03).
- **Per session:** a header button "Changes (n)" opens a panel with all changed files of the session grouped by message, newest first, with their review state.
- **Non-text changes (FR-CHG-18):** IF a change is a binary file (NUL byte in the first 8 KB of either side), larger than `opencode.diff.maxTextSizeKB` (default 512), deleted, or part of a rename pair, THEN it is listed with its kind and size (`workspace.fs.stat`; size of the removed file for deletions) and no text diff is rendered. Accept and discard still work.

**Acceptance criteria**

- AC-1 Given the agent adds a 2 MB PNG, then the list shows "added, binary, 2.0 MB" without a diff.
- AC-2 Given the agent deletes `old.ts`, then the list shows "deleted, 1.2 KB" and "Discard" restores the file.

**How v0.5.0 builds it** (#227, the data; the lists come with #228): the host sends a turn's changes as `ViewTurnChanges` (`PROTOCOL` 4): its state (`loading`, `ready`, `failed`, `snapshotsOff`, `unavailable`) and at most 200 `ViewChange` rows `{path, kind, added, removed, binary?, size?, tooLarge?, state}`, then `moreChanges`. The kinds of FR-CHG-18 come from OpenCode's data, without a file read: a binary change is an empty patch with 0/0 counts; `size` is the bytes of the new side (the old one for a deletion), counted from the whole-file patch; past `opencode.diff.maxTextSizeKB` (an integer from 1 to 10,240, default 512) the row is `tooLarge` and no text diff is sent. A whole-file patch without a hunk but with counts is past OpenCode's 10 MB cap of one call: the compact patch stands in. One `diff` answer is cut at 5,000 lines or 1 MiB (`moreLines`, `cutLine`). The size of a binary file (`workspace.fs.stat`) is left to the lists (#228).

## SPEC-CHG-03 Compact diff and whole-file view

**Traces:** FR-CHG-08, FR-CHG-09

- The first view of every change is a compact diff in the chat editor: only changed hunks with three lines of context around each, colored with `--vscode-diffEditor-insertedTextBackground` and `--vscode-diffEditor-removedTextBackground`, with line numbers of both sides.
- One button "Whole file" switches that change in place to the whole new file with added and changed lines highlighted and removed lines shown struck through at their position; the same button ("Compact") switches back.
- A second button "Open diff" opens the native diff editor (SPEC-CHG-04).

**Acceptance criteria**

- AC-1 Given a 400-line file with one changed line, then the compact diff shows 8 lines (3 context, the removed and the added line, 3 context) or fewer at file edges.
- AC-2 One click on "Whole file" shows the whole file with the change highlighted; one click on "Compact" restores the compact view.

## SPEC-CHG-04 Native diff editor

**Traces:** FR-CHG-02, FR-CHG-11

- A `TextDocumentContentProvider` for the scheme `opencode-before` serves the before side: `opencode-before:/<path>?session=<id>&turn=<id>` (or `task=<id>`).
- "Open diff" runs `vscode.diff(beforeUri, fileUri, "<name> (before agent change) vs. current")`. The right side is the real workspace file, so the user can edit it there.
- For a held change ("per change"), the right side is a read-only `opencode-after:` document with the proposed content, because the file is not written yet.
- For a set of changes (result summary, session list), "Open all" runs `vscode.changes(title, [[fileUri, beforeUri, afterUri], ...])` (multi-file diff editor).

**Acceptance criteria**

- AC-1 Given a modified file, when the user clicks "Open diff", then VSCode's diff editor opens with the before content left and the current file right.
- AC-2 Given a result summary with 4 files, when the user clicks "Open all", then the multi-file diff editor lists the 4 files.

## SPEC-CHG-05 Accept and discard per file

**Traces:** FR-CHG-03, FR-CHG-15.2

- **Accept:** sets the state `accepted`; no file operation.
- **Discard (after the write):** reverts only this change: the extension applies the reverse of the change's patch to the current file with a `WorkspaceEdit` (works for open and closed files, undoable with VSCode's undo), then saves it. IF the reverse patch does not apply cleanly (a later turn or the user changed the same lines), THEN a modal offers "Restore the content before this change (overwrites later changes)" or "Cancel". IF the file has unsaved changes in an editor, THEN discard is blocked with "Save or revert your unsaved changes to <name> first." (FR-CHG-07). Added files are deleted; deleted files are recreated. Then the extension tells the agent with `POST /api/session/{sessionID}/synthetic` `{text: "The user discarded your changes to <path>; the file is back to its content before your change.", resume: false}`. State becomes `discarded`.
- When accept and discard are offered depends on the review mode (FR-CHG-03): "per change" before the write (SPEC-CHG-09), "per task" in the result summary after the task, "none" at any time in the change lists (never required).
- Discard while the session works is allowed for files whose change is complete; the synthetic message is queued by OpenCode for the next step.
- Extension point FR-CHG-14 (Should): discard per hunk after the write via the same `WorkspaceEdit` path.

**Acceptance criteria**

- AC-1 Given an unreviewed modified file, when the user discards it, then the file has its old content on disk, an open editor shows it, and the session's next model request contains the synthetic note (contract test).
- AC-2 Given a discarded file, when the user presses Ctrl+Z in its editor, then VSCode's undo brings back the agent's version.

## SPEC-CHG-06 Waiting for review

**Traces:** FR-CHG-16

- "Per change": the session is "waiting for review" while any held edit request of the session or its children is unanswered.
- "Per task": the session is "waiting for review" from task end until every change in the result summary is `accepted` or `discarded`.
- "None": never "waiting for review".
- The status feeds SPEC-API-06 and so the Sessions view, badge, Status Bar and notifications.

**Acceptance criteria**

- AC-1 Given "per task" and a finished task with 3 changed files, then the session shows "waiting for review" until all 3 are accepted or discarded, then "done" or "idle".

## SPEC-CHG-07 Revert and undo revert

**Traces:** FR-CHG-04, FR-CHG-05, FR-CHG-19, FR-CHG-20

- Each user message has the action "Revert to before this message" (also `/undo` for the last one, SPEC-CHAT-08).
- **Pre-check (FR-CHG-19):** the extension collects the files changed in this and all later turns (including child sessions started in them) and compares each file's current content with the agent's last after state. IF any differ (the user or another tool changed them), THEN a modal lists them: "Reverting will overwrite changes not made by the agent in: a.ts, b.ts" with "Revert anyway" and "Cancel". It also lists files OpenCode cannot restore: ignored files, untracked files over 2 MiB, files outside the session folder (OpenCode snapshot limits), with "These files will not be restored."
- **Revert:** `POST /api/session/{sessionID}/revert/stage` `{messageID, files: true}`. Later messages are shown dimmed with a banner "Reverted to before this message. Undo revert". The revert is committed by OpenCode with the next prompt (or `revert/commit`).
- **Undo revert (FR-CHG-05):** "Undo revert" (also `/redo`) calls `DELETE /api/session/{sessionID}/revert`; available until the next message is sent.
- IF OpenCode rejects the revert (error response), THEN the extension shows "Revert not possible: <reason>" with OpenCode's message and changes nothing.
- **While working (FR-CHG-20):** all revert actions are disabled while the session or any of its descendants has server status `busy` or `retry`, with the tooltip "Stop the agent first to revert." OpenCode's `SessionBusyError` is handled the same way if it still occurs.

**Acceptance criteria**

- AC-1 Given three turns, when the user reverts to before turn 2, then the files are back to the state before turn 2, turns 2 and 3 are dimmed, and "Undo revert" restores everything.
- AC-2 Given the user edited `a.ts` after turn 3, when they revert, then the modal names `a.ts` before anything changes.
- AC-3 Given the session is working, then "Revert" is disabled.

## SPEC-CHG-08 Files changed under open editors

**Traces:** FR-CHG-06, FR-CHG-07

- **No unsaved changes:** VSCode reloads a non-dirty document from disk when the file changes; the extension does nothing that blocks this (no own document model for workspace files). The editor shows the new content without a dialog.
- **Unsaved changes:** on `filesystem.changed` (or a `FileSystemWatcher` event) for a path that has a dirty `TextDocument` and is in a change of the agent, the extension shows a warning Notification "OpenCode changed <name>, which has unsaved changes." with "Compare" (`workbench.files.action.compareWithSaved` on that document), "Keep my version" (no action; VSCode's save conflict handling applies on save) and "Use agent's version" (`workbench.action.files.revert` on that document). Neither version is discarded without a user action.
- In "per change", the hold prompt for such a file shows "This file has unsaved changes in the editor." before the user accepts.

**Acceptance criteria**

- AC-1 Given `a.ts` is open and saved, when the agent edits it, then the editor shows the new content without a dialog.
- AC-2 Given `a.ts` has unsaved edits, when the agent edits it, then the Notification appears, the buffer keeps the user's text, and the disk has the agent's text.

## SPEC-CHG-09 Review mode "per change" (user side)

**Traces:** FR-CHG-21, FR-CHG-15.1, FR-PERM-09

- The permission broker turns every edit-tool call into a held request (SPEC-PERM-06). The pending area shows one "Review change" card per request: tool, file(s), compact diff of each file (a `patch` call can hold several files), "Accept", "Reject", and a feedback field.
- **Accept:** reply `once`. The file is written by OpenCode; state `accepted`. The extension never replies `always` to an edit request.
- **Reject (FR-CHG-15.1):** if other requests of the same step are pending, the cascade confirmation of SPEC-PERM-08 is shown first (FR-PERM-11). Then reply `reject` with `message` = the user's feedback, or "The user rejected this change." if empty. Nothing is written; OpenCode returns the feedback to the model. State `rejected`.
- Formatters can change the written content after approval; the change list then shows the actual written diff, and differences from the approved preview are marked "changed by formatter".
- Shell commands that change files are not held; they fall under the approval mode (SPEC-PERM-04).

**Acceptance criteria**

- AC-1 Given "per change", when the agent calls `edit` on `a.ts`, then the file is unchanged on disk until the user clicks Accept, and is written right after.
- AC-2 Given a `patch` call on 3 files, then one card shows 3 diffs and one decision covers all 3.
- AC-3 Given the user rejects with "use a map instead", then `a.ts` is unchanged and the next model request contains that feedback.

## SPEC-CHG-10 Result summary

**Traces:** FR-CHG-11, FR-CHG-10

- At task end (SPEC-SUB-04), the chat editor of the root session appends a "Task result" block: the agent's final answer (last assistant text of the last root turn of the task, collapsed after 10 lines) and the combined change set of the task.
- **Combined set:** union of the changed files of all root turns of the task (the first turn and the follow-ups after background results) and of every child session turn that ran during the task. Per file, before = the earliest before state in the task, after = the current working copy. A file changed by parent and child appears once.
- Actions: per file "Accept", "Discard", "Open diff"; for all "Accept all", "Discard all", "Open all" (SPEC-CHG-04).
- In "per task" and "none", the agent is never held for review (FR-CHG-10): the summary is informative, the next message can be sent at once. In "none" the block is shown too; its files stay reviewable and revertible later.

**Acceptance criteria**

- AC-1 Given a task where the parent edits `a.ts` and a subagent edits `a.ts` and `b.ts`, then the result summary lists `a.ts` once and `b.ts`, each diffed from the state before the task.
- AC-2 Given "per task", then the user can send a new message while the summary has unreviewed files; the session stays "waiting for review" in the Sessions view until reviewed.

## SPEC-CHG-11 Review mode per session and defaults

**Traces:** FR-CHG-12, FR-CHG-17.1, FR-CHG-17.2, FR-CHG-17.3

- Modes: `perChange`, `perTask`, `none`; picker in the input bar next to the approval mode (placement per SPEC-CHAT-02) and command `opencode.session.setReviewMode`.
- **Default (FR-CHG-17.1):** new root sessions start with `opencode.reviewMode.default` (default `perTask`) and approval mode "as configured". Extension point FR-CHG-13 (Should): `opencode.reviewMode.byAgent` and `opencode.reviewMode.byModel` maps override the default.
- **Change during a session:** takes effect for the next edit-tool call. Switching away from `perChange` while edit cards are pending leaves those cards in place (they still need an answer).
- **Child sessions (FR-CHG-17.2):** inherit the parent's review and approval modes. OpenCode copies `Session.metadata` into a child when it creates it and never updates that copy (OS-1; 2.4.1–2.4.3, `probes-session` "OS-1: a child session copies the metadata of its parent at creation and keeps its own copy"). On `session.created` with a `parentID`, the extension checks the child's metadata and writes the parent's modes if missing. Mode changes on a parent apply to its running children too: the extension writes them to each child itself (`PATCH /api/session/{sessionID}`), because OpenCode does not.
- **Persistence (FR-CHG-17.3):** modes are stored in `Session.metadata["vscodeExt.modes"] = {review, approval}` via `PATCH /api/session/{sessionID}`, so they survive reloads and restarts.
- **Metadata writes:** `PATCH /api/session/{sessionID}` with `metadata` replaces the whole object, nested objects included; nothing is merged, so a write of one key drops all others. `session.metadata.updated` carries the new object whole. A `PATCH` without `metadata` (title, rules) or with `metadata: null` keeps it; `{}` clears it; a non-object is 400. A new session has no `metadata` at all. Of two writes at the same time one wins whole (2.4.1–2.4.3, `probes-session` "SPEC-CHG-11: PATCH with `metadata` replaces the whole object; the event carries the new object; a PATCH without it, or with null, keeps it"). So every writer of `vscodeExt.*` keys (modes; grants, SPEC-PERM-02; review states, SPEC-CHG-01; rule count, SPEC-PERM-06) writes the whole object: the latest one it has (from the record or the last `session.metadata.updated`) with its own key changed and every other key kept, including those of other clients. The extension's writes to one session go one at a time.
- **How v0.3.0 builds it** (`src/permissions/modes.ts`; #81): the approval mode only; the review mode, its picker and AC-1's "Review: per task" come with the review mode (a later version); the approval writes keep a `review` key. Each write reads the record from OpenCode right before it (`GET /api/session/{sessionID}`) and writes the whole object with every other key kept, one write per session at a time. Children: on `session.created` a child whose approval mode differs from its parent's (the parent's write on its way, or a child created while the parent switched back) gets the parent's; a parent's switch to unattended goes to its children that run or wait for a permission, a switch back to every unattended child (any depth), so a subagent that resumes later never runs unattended against its parent's mode. A child created while its parent switches back is kept as configured at once, before its write. A switch back also reaches the children whose write of unattended is queued or on its way, and drops those writes that have not started (see SPEC-PERM-04). A fork never starts unattended (SPEC-PERM-04).

**Acceptance criteria**

- AC-1 Given a new session and no setting changed, then its input bar (placement per SPEC-CHAT-02) shows "Review: per task" and "Approval: as configured".
- AC-2 Given a parent in "per change", when it starts a subagent, then the subagent's edits are held too.
- AC-3 Given a session set to "none", when the window reloads, then it is still "none".
