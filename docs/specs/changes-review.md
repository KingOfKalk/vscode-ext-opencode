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

- **Turn:** the work on one user message in one session (OpenCode's diff unit, `GET /api/session/{sessionID}/diff` "from the first prompt after the session was last idle until its next idle marker"). A turn is named by the ID of the user message that started it; prompts steered into it belong to it (P3 below).
- **Task:** a turn of a root session plus all turns its child sessions ran until the root is idle and no child runs (PRD glossary; detection in SPEC-SUB-04).
- **Change:** one file's difference within a turn or task. Kinds: `added`, `modified`, `deleted` (OpenCode `FileDiff.status`). Renames appear as `deleted` plus `added` (P1 below).
- **Review state per change:** `pending` (held, not yet written; "per change" only), `unreviewed`, `accepted`, `discarded`, `rejected`.

## SPEC-CHG-01 Change model and sources

**Traces:** FR-CHG-01

- When a step ends with files (`session.step.ended` with `files`), the review manager fetches `GET /api/session/{sessionID}/diff?from=<turn>&context=3` (compact) for the current turn; once the turn has ended it fetches it once more without `context` (one hunk with the whole file). Results are cached per (session, turn, path).
- **What the diff is (F1, settled by P1 to P3 below):** `{file, patch, additions, deletions, status}` per file, sorted by path in byte order; `more` never appears. `file` is relative to the Git worktree root, not to the session folder. The diff compares worktree snapshots, so it holds every change in the session folder during the turn: the agent's tools, shell commands, formatters, the user's own edits and a child's writes during a step of the session. While a tool call runs, the diff compares with the working copy. `context` is an integer of 0 or more; without it each patch is the whole file.
- **Truncated and binary changes:** the patches of one diff call share a 10 MB cap. A file whose whole-file patch does not fit, and every file after it in path order, gets a placeholder patch without a hunk (`Index: <file>`, a line of `=`, `--- <file>\t`, `+++ <file>\t`) but keeps its counts. The manager treats an entry with counts above 0 and no `@@` line as truncated: it shows the compact patch of the `context=3` fetch and offers no "before" side. A binary change has `patch: ""` and counts 0/0. Bytes that are not UTF-8 arrive as U+FFFD, so their "before" side cannot be rebuilt either.
- **No snapshots:** in a folder without Git, or with `snapshots: false`, steps carry no `snapshot` and no `files` and the diff is `[]` with status 200. The manager tells this apart from "no changes" by the missing `snapshot` (state `snapshotsOff`, F4).
- For a held edit ("per change"), the change comes from the permission request's `metadata` (`files: [FileDiff]` for `edit`/`write`, `diff` plus `files` for `patch`) before anything is written.
- Both sides of each change are reconstructed from the whole-file patch, so no extra file reads of OpenCode's snapshots are needed (2.4.1–2.4.3: exact also without a trailing newline and with CRLF; not for binary, truncated or non-UTF-8 changes).
- Review states are stored in `Session.metadata["vscodeExt.review"]` as `{[turnID]: {[path]: state}}` so they survive reloads (SPEC-CHG-11). OpenCode takes metadata of 10 MB and sends it whole in `session.metadata.updated` (P12); the cap of decision 5 of #16 is the extension's own.

**Acceptance criteria**

- AC-1 Given the agent edits two files in one turn, then the chat editor lists both files under that answer, and the session's "Changes" list shows them grouped by message.

**How v0.5.0 builds it** (#227; `src/review/manager.ts`, `src/review/states.ts`, the review index of `src/store/state.ts`; the lists that show it follow with #228):

- **Turn:** named by the ID of the user message that started it, the `from` of the diff. OpenCode's turn runs from the first user message after the session was idle to its next idle marker; a message steered into a running turn belongs to it. A synthetic message (a subagent's result) starts an execution that no diff names: such a turn is `unavailable`. `from` must be a user message (an assistant's is 400, an unknown one 404, both `unavailable`; not final, a resync reads it again).
- **Index:** the store keeps, for every known session, its turns with the paths their steps changed (`session.step.ended` and `session.step.failed` with `files`: a stopped or failed step keeps what it wrote, P3), from `inbox.delivered` of a user or synthetic message to the end of the execution; at most 500 turns per session and 2,000 paths per turn (`more` past that). The paths are relative to the Git root, as in the diff (contract test). A step of a turn whose user message the store did not see (connected in the middle, or a resync that found the session working, which closes the turn the index had) goes to a new unnamed turn; the manager names it from the history, for every session, and a steered message never names it: by the user message of its steps' assistant messages on the page (step evidence), else, for the newest unnamed turn that no resync closed, by the turn that has not ended. Named after the turn it went on from, the two merge. An unnamed turn that a resync closed is set apart in its place (X3 of #228): the next step starts a new unnamed turn, so the steps of the next turn never join it, and a revert finds the right holder by the order of the turns; a set-apart turn is named, and merged, only by its own steps' evidence, and webview messages never name one. While the user message is not on the latest page of the history (a long turn), naming is tried at most every 5 s, not per step; a try that was throttled is tried again when the 5 s are up, and a turn that ends unnamed is tried once more (X2 of #228).
- **Reads:** while a turn runs, each step that changed files reads the diff with `context=3`, at most one read per session every 250 ms (a burst of 50 steps is at most 2 reads); at the end of the turn once more with `context=3`, then once without `context` (the whole files, one hunk each). A turn that ended with both reads is final and never read again. A compact read of a turn that is not final drops its whole files, so no count or size is older than the list; parallel whole views of a running turn are one read. Eagerly only for root sessions and sessions with a chat editor, whose answers show the lists (#228); any other turn is read when asked for; such a turn asked for while it runs is read again on the next ask after each later step. A failed read is tried again when asked for, at most every 5 s; so is a whole read that failed after a good compact one (any error, also 404): the list of the compact read stays, the turn is not final, and a whole view answers `failed`. The newest turn of a session that works without a current turn (after a resync) counts as running until the session is idle. Once a session is idle, every cached turn of it that is not final is read again, whole (eagerly or on the next ask, as above): a turn a resync closed, whose later steps went to an unnamed turn that never got its name, lists them then; a turn whose whole read failed less than 5 s ago waits for the 5 s here too (X1 of #228), so turns that keep failing never fill the read slots. At most 8 reads run at once; the others wait their turn.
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
- **Non-text changes (FR-CHG-18):** IF a change is a binary file (NUL byte in the first 8 KB of either side; OpenCode's sign is an empty `patch` with 0/0 counts), larger than `opencode.diff.maxTextSizeKB` (default 512), truncated (SPEC-CHG-01), deleted, or part of a rename pair, THEN it is listed with its kind and size (`workspace.fs.stat`; size of the removed file for deletions) and no text diff is rendered. Accept always works; discard only where the patch holds the "before" content (decision 10 of #16, SPEC-CHG-05).

**Acceptance criteria**

- AC-1 Given the agent adds a 2 MB PNG, then the list shows "added, binary, 2.0 MB" without a diff.
- AC-2 Given the agent deletes `old.ts`, then the list shows "deleted, 1.2 KB" and "Discard" restores the file.

**How v0.5.0 builds it** (#227, the data; #228, the lists under the answers): the host sends a turn's changes as `ViewTurnChanges` (`PROTOCOL` 4): its state (`loading`, `ready`, `failed`, `snapshotsOff`, `unavailable`) and at most 1,000 `ViewChange` rows `{path, kind, added, removed, binary?, size?, tooLarge?, state}`, then `moreChanges`. The kinds of FR-CHG-18 come from OpenCode's data, without a file read: a binary change is an empty patch with 0/0 counts; `size` is the bytes of the new side (the old one for a deletion), counted from the whole-file patch; past `opencode.diff.maxTextSizeKB` (an integer from 1 to 10,240, default 512) the row is `tooLarge` and no text diff is sent. A whole-file patch without a hunk but with counts is past OpenCode's 10 MB cap of one call: the compact patch stands in. One `diff` answer is cut at 5,000 lines or 1 MiB (`moreLines`, `cutLine`).

- **Where (#228):** `ViewMessage.changes` of the last assistant message of each turn of the history that a diff names (not a synthetic one), so the block sits by the answer's status row; the message is sent again when the manager says the turn's changes changed (a read, a review state) or a size came, and when another message becomes the turn's last. No block for a turn of 0 files, an `unavailable` one, or one whose first read has not come while its steps named no file. Without snapshots the note shows only for a turn that ran a tool call (it may have changed files); a turn that only talked has none.
- **The list:** 50 rows, then "Show all N files" (`opencode.chat.showAll`); past 1,000 a note points to the session's changes (#229, #230). The heading counts every file of the turn. A row of a text change opens its diff (`opencode.chat.toggleBlock`); a binary, deleted or too large one shows its kind and size and opens nothing. A row says its review state in words ("Not reviewed", "Accepted", "Discarded").
- **A staged revert (SPEC-CHG-07):** the block of a turn whose last message is not before the revert's boundary (`SessionRecord.revert.messageID`; OpenCode's message IDs ascend, so a boundary off the loaded pages counts too) has `reverted` and the state `reverted`: its heading says "Changed files (n), reverted", the heading and paths are dimmed by colour (not by opacity, as the messages of #230), an open diff's box is dashed. Staging, moving, undoing or committing the revert sends the messages whose blocks change again.
- **Sizes of binary files:** read on the host with `workspace.fs.stat`, once per (session, turn, path) and at most 4 at a time (at most 5,000 kept, the oldest go first), only for a path that the file resolver of SPEC-CHAT-12 finds inside a workspace folder (rules 1 to 4: no link out of it), resolved against the session's folder, then each workspace folder. A deleted binary file has no file to read: no size. The webview never names a path to read.

## SPEC-CHG-03 Compact diff and whole-file view

**Traces:** FR-CHG-08, FR-CHG-09

- The first view of every change is a compact diff in the chat editor: only changed hunks with three lines of context around each, colored with `--vscode-diffEditor-insertedTextBackground` and `--vscode-diffEditor-removedTextBackground`, with line numbers of both sides.
- One button "Whole file" switches that change in place to the whole new file with added and changed lines highlighted and removed lines shown struck through at their position; the same button ("Compact diff") switches back.
- A second button "Open diff" opens the native diff editor (SPEC-CHG-04).

**Acceptance criteria**

- AC-1 Given a 400-line file with one changed line, then the compact diff shows 8 lines (3 context, the removed and the added line, 3 context) or fewer at file edges.
- AC-2 One click on "Whole file" shows the whole file with the change highlighted; one click on "Compact diff" restores the compact view.

**How v0.5.0 builds it** (#228):

- **The query:** an open row asks the host (`diffQuery {sessionID, turn, path, view, seq}`) when it opens, when it switches views and when the change's kind or counts changed (a later step of a running turn); the answer `diff` with the same `seq` replaces the one shown, an older one is dropped. The host answers only a triple its review manager lists (`hasChange`, then `diff()` reads the turn and answers only for a path it lists): `gone` when the manager no longer has it, `failed` when the read throws. A diff that leaves the screen (closed, switched, or scrolled out of the history's window) is dropped from the page and asked for again when it shows; at most 50 are kept.
- **The lines:** a lenient reader of the unified diff: the file headers before the first hunk are left out, each hunk's lines are counted by its header (a removed line that reads `--- x` stays a line), "\ No newline at end of file" shows as a note line. Each line has the numbers of the old and the new file, a `+` or `−` glyph and the colours of VS Code's diff editor; a screen reader hears "added line 12: …", "removed line 9: …", "line 4: …" (numbers, glyphs and that text are not copied). The lines scroll on their own past about 25 lines and to the side, and take the focus for the arrow keys. Hidden characters of a line show as escapes (issue 138).
- **Whole file:** OpenCode's whole-file patch (one hunk with the whole file); removed lines are struck through at their place (in the compact view the glyph and the colour mark them). The button reads "Whole file" and, in the whole view, "Compact diff" (not "Compact": in German "Kompakt" next to "Komprimieren" of `/compact` misleads); `opencode.review.toggleWhole` runs it for the diff named or focused (FR-UI-01). A whole file past OpenCode's cap comes as the compact diff with the note `truncated`.
- **Open diff** (SPEC-CHG-04) comes with #230.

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
- **No route restores one file (F3):** OpenCode's revert works on whole turns (SPEC-CHG-07); the only source of a file's earlier content is the whole-file patch (SPEC-CHG-01). A binary, truncated or non-UTF-8 change has none: Discard is disabled for it with "Use Revert to before this message" (decision 10 of #16); an added file can always be deleted.
- **Discard (after the write):** reverts only this change: the extension applies the reverse of the change's patch to the current file with a `WorkspaceEdit` (works for open and closed files, undoable with VSCode's undo), then saves it. IF the reverse patch does not apply cleanly (a later turn or the user changed the same lines), THEN a modal offers "Restore the content before this change (overwrites later changes)" or "Cancel". IF the file has unsaved changes in an editor, THEN discard is blocked with "Save or revert your unsaved changes to <name> first." (FR-CHG-07). Added files are deleted; deleted files are recreated. Then the extension tells the agent with `POST /api/session/{sessionID}/synthetic` `{text: "The user discarded your changes to <path>; the file is back to its content before your change.", resume: false}`. State becomes `discarded`.
- When accept and discard are offered depends on the review mode (FR-CHG-03): "per change" before the write (SPEC-CHG-09), "per task" in the result summary after the task, "none" at any time in the change lists (never required).
- Discard while the session works is allowed for files whose change is complete; the synthetic message joins the running turn at its next step. On an idle session, `resume: false` holds it in the inbox (a `synthetic` item with `delivery: "steer"`, no turn) until the next prompt, whose model request carries it once, before the prompt (P9). The inbox list of the chat editor (SPEC-CHAT-07) must not show such an item as a queued message.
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
- **Pre-check (FR-CHG-19):** the extension collects the files changed in this and all later turns (including child sessions started in them) and compares each file's current content with the agent's last after state, and each turn's after state with the next turn's before state (the revert restores the earliest before state, so a change between two turns is lost too). IF any differ (the user or another tool changed them), THEN a modal lists them: "Reverting will overwrite changes not made by the agent in: a.ts, b.ts" with "Revert anyway" and "Cancel". It also lists files OpenCode cannot restore: ignored files, untracked files over 2 MiB, files outside the session folder (OpenCode snapshot limits, settled by P5), and files a child changed outside the steps of the reverted session (P8), with "These files will not be restored."
- **Revert:** `POST /api/session/{sessionID}/revert/stage` `{messageID, files: true}`. Later messages are shown dimmed with a banner "Reverted to before this message. Undo revert". The revert is committed by OpenCode with the next prompt (or `revert/commit`).
- **What OpenCode does (F2, settled by P6 to P8 below):** stage restores the files at once and answers `Session.Revert` `{messageID, snapshot, files}`; `files` are the patches of the revert itself (from the current content to the restored one). `GET …/message` keeps every message until the commit. Staging again moves the boundary, earlier or later, from the same `snapshot`. The files restored are those named by the session's own steps from the boundary on (`Assistant.snapshot.files`), each to its state at that step's start. Not restored: files outside the session folder or the repository, ignored files, untracked files over 2 MiB, files a child changed outside the session's steps, and nothing at all without snapshots (P5). A staged revert survives an instance restart and is in `Session.Info.revert`; `session.revert.staged`, `.cleared` and `.committed {to}` report the changes.
- **Undo revert (FR-CHG-05):** "Undo revert" (also `/redo`) calls `DELETE /api/session/{sessionID}/revert`; available until the next message is sent. OpenCode puts each file of `revert.files` back to its state before the revert, over any edit the user made to it in between (P7), so Undo revert needs the same pre-check as Revert (FR-CHG-19).
- **Held items:** a prompt, also one sent with `delivery: "queue"` to an idle session, commits a staged revert before its turn starts. A held item delivered later (steered after a Stop) does not: its turn runs with the revert still staged, and the model sees the messages after the boundary (P7). A child's result that arrives while the parent's revert is staged waits in the parent's inbox until the revert is cleared (P8).
- IF OpenCode rejects the revert (error response), THEN the extension shows "Revert not possible: <reason>" with OpenCode's message and changes nothing.
- **While working (FR-CHG-20):** all revert actions are disabled while the session or any of its descendants has server status `busy` or `retry`, with the tooltip "Stop the agent first to revert." OpenCode's `SessionBusyError` is handled the same way if it still occurs. OpenCode itself refuses only a session that works: 409 for stage, `DELETE` and commit; a parent whose child works can be staged (P6).

**How v0.5.0 builds it** (#230; `src/review/revert.ts` the targets, pre-checks and calls, `src/review/revertCommands.ts` the Quick Pick, the modals and the file system, `src/chat/editors.ts` the commands, `src/chat/actions.ts` the commit before a send, `src/webview/parts.tsx` and `app.tsx` the button, the dimmed messages and the banner):

- **Where:** the icon button "Revert to before this message" (`$(discard)`) in the empty line below each user message, at its left, shown while the pointer is over the message or the focus is in it (hidden by opacity only, so Tab reaches it); `opencode.session.revert` (Command Palette in a chat editor: a Quick Pick of the user messages, newest first, those already reverted marked) and `opencode.session.undoRevert`. The host reverts only to a user message the store lists, whatever the webview sends. One revert of a session runs at a time ("A revert of this session is already on its way."); the buttons wait for its result.
- **Dimmed messages:** from `ViewSession.revert {messageID}` (from `Session.Info.revert` and the `session.revert.*` events, so also after a reload or a restart, and for a revert another client made), every message whose ID is not before the boundary (OpenCode's IDs ascend) has the state `reverted`: its text in `--vscode-descriptionForeground` (no opacity, so its contrast stays readable), the box and the timeline dashed, its heading "You, reverted" or "OpenCode, reverted" for screen readers. The banner above the input box: "Reverted to before a message. The later messages are dimmed." and "Sending a message makes the revert final." ("Sending the held messages makes the revert final." while messages are held, decision 12 of #16), with "Undo revert". The change blocks under the answers (#228) are not dimmed yet; they follow with that PR.
- **Pre-check (FR-CHG-19):** the turns at stake start at the earlier of the target and a staged boundary (a second stage moves the boundary from the first one's snapshot). The turns come from the history, split also where the review index says a turn started: the messages reduced from events since the history was read have no `idle` record (`turnsOf` with `starts`). Their turn diffs (`GET …/diff?from=<user message>`, at most 4 at a time) give each file's two sides from its whole-file patch, kept as SHA-256 digests only (100 turns of patches up to 10 MB each). A file should be what the newest of them left ("after"), or, for a file a staged revert restored, its "before" in the earliest reverted turn. Each is compared with the editor's text if it has unsaved changes (always a change of the user's; a text editor or a notebook, also one opened through a link: real paths are compared) or else the disk (at most 8 files at a time, the realpath of its folder inside a workspace folder; a symbolic link by its target). Between the turns from the target on, a file's "after" in one turn must be its "before" in the next turn that changed it: the revert restores the earliest "before", so an edit in between is lost too. Files that differ either way are "Changed since the agent changed them:"; "Could not be compared with what the agent left:" are those whose sides are not known (binary, past OpenCode's 10 MB cap, not UTF-8, a diff that could not be read, a file outside the workspace folders or larger than 64 MiB), a file the steps of a turn changed that its diff does not list (changed and changed back: the revert restores it all the same, P6), a file of a staged revert's `revert.files` that no diff read lists (its turn on a page of the history not loaded), and every file when no Git root is found for the session's folder (none, or the lookup failed); the paths completed `write`, `edit` and `patch` calls of the reverted turns named that no step and no diff tracked, and the files of their subagents (at most 50) that no step tracked, are "These files will not be restored:"; only where OpenCode says so (the steps have `snapshots: false`, or a staged revert has no snapshot): "OpenCode keeps no snapshots in this folder: no file is restored, only the messages are reverted." Each list names at most 20 files, then "and N more". Nothing found: the revert runs without a modal. A check that takes longer than 500 ms shows "Checking the files before the revert…" with Cancel; Cancel changes nothing. If the boundary moved while the user was asked (another client staged, undid or committed a revert), the check runs again, at most 3 times ("The revert changed while you were asked. Nothing was changed."); a target that is gone meanwhile says "This message is no longer in the session.". The answer of the stage (the `Session.Revert`) goes to the store at once, so a second `/undo` right after starts from the new boundary. Logs name session IDs and counts, never a path.
- **Undo revert (decision 11 of #16):** the same pre-check over the files of the revert only (`revert.files`, what `DELETE` puts back; a revert of messages only asks nothing), against the "before" the revert left: "Undoing the revert will overwrite your changes since the revert." with "Undo anyway". A file of `revert.files` no diff lists cannot be compared and is named so.
- **`/undo` and `/redo` (decision 3 of #16):** `/undo` stages the last user message before the boundary (without one, the last user message), one more each time; `/redo` stages the first user message after the boundary, and past the last one undoes the whole revert. Both run the pre-check first.
- **Held items (decision 12 of #16):** before anything is sent from the chat editor while a revert is staged and the session is idle (a message, Send all, Remove held and send, Send queue now) and before a compaction (Compact, Compact and retry: the summary must not take in the reverted messages), the extension makes the revert final (`revert/commit`), before held messages are removed; whether the session works (so the message is queued) is read after the commit. If the commit fails nothing is sent or removed: "The revert could not be made final, so nothing was sent. OpenCode reported: <message>". A synthetic item (`resume: false`, a subagent's result) held meanwhile is no row of the waiting list (decision 13 of #16).
- **Errors:** 409 and a busy tree say "Stop the agent first to revert."; no connection "Not connected to OpenCode." before anything is checked (the buttons are inert meanwhile); any other refusal "Revert not possible: <reason>" or "Undo revert not possible: <reason>", OpenCode's message made plain.
- **Protocol:** `PROTOCOL` stays 4: `ViewSession.revert`, `ChatStrings.revert`, the actions `revert` and `undoRevert` and the result `revert` are new or optional; a webview shows the buttons and the banner only when its host sends the strings.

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

## Settled by the probes (v0.5.0, #225)

What OpenCode does with turn diffs, snapshots and revert, probed on 2.4.1–2.4.3 with the mock LLM in `tests/contract/probes-review.test.ts` (`probes-review`; test names cited by their start). OpenCode's snapshots run `git`: they need a Git repository and `git` on PATH. These results settle F1 to F3 of the v0.5.0 plan (#16) and feed SPEC-CHG-01, -02, -05 and -07 above.

- **P1 turn diff** (`probes-review` "P1 (SPEC-CHG-01): a turn diff lists the 0, 1, 3 or 1,000 files", "P1 (SPEC-CHG-01): `file` is the plain path", "P1, P11: a model with the `patch` tool"):
  - `GET /api/session/{sessionID}/diff` answers `{data: FileDiff.Info[]}`, one entry `{file, status, additions, deletions, patch}` per file, sorted by path in byte order (`A.txt`, `Z.txt`, `a b.txt`, `a-b.txt`, `dir.txt`, `dir/sub/x.txt`, `ä.txt`). `more` never appears. A turn without changes is `[]`; 1,000 files of one shell call are 1,000 entries (about 230 KB).
  - `file` is the plain path, relative to the Git worktree root. `patch` is git's: `diff --git a/<file> b/<file>`, `index`, `new file mode 100644` or `deleted file mode 100644`, `--- /dev/null` or `+++ /dev/null`. The header quotes as git does: a `"` in a name C-quoted (`"b/q\"t.txt"`), a name with a space followed by a tab on its `---`/`+++` line, non-ASCII as is. A hunk header can carry git's section text after the second `@@` (`@@ -197,7 +197,7 @@ line 196`).
  - A rename, by the shell or by the `patch` tool's `*** Move to`, is a `deleted` plus an `added` entry.
  - `session.step.ended.files` and `Assistant.snapshot.files` name the files changed between a step's start and end, of any origin (tools, shell, the user, a child). For a turn without outside writes they name the same files as the turn diff.
  - The `patch` tool is offered only to models whose ID contains `gpt-` (not `gpt-4`, not `oss`); those get no `edit` and no `write`.
- **P2 `context`** (`probes-review` "P2 (SPEC-CHG-03): `context` takes a non-negative integer", "P2 (SPEC-CHG-02, FR-CHG-18): file kinds", "P2 (SPEC-CHG-01): the patches of one diff share a 10 MB cap"):
  - `context` is an integer of 0 or more: `3`, `1` and `0` give that many lines around each change. AC-1 of SPEC-CHG-03 holds: one changed line of a 400-line file is `@@ -197,7 +197,7 @@` with 8 lines; at the file's start fewer (`@@ -1,4 +1,4 @@`, 5 lines). Without `context`, or with `100000`, each patch is one hunk with the whole file (`@@ -1,400 +1,400 @@`), and both sides rebuild exactly. `full`, `all`, `abc` and `1.5` are 400 `InvalidRequestError` "Expected an integer"; `-1` is 400 "Expected a value greater than or equal to 0".
  - A 1-line file: `@@ -1 +1 @@`. No trailing newline: `\ No newline at end of file` after the line on each side. CRLF: each line keeps its `\r`. Non-UTF-8 bytes arrive as U+FFFD on both sides, so that file's sides cannot be rebuilt. Binary files (a NUL byte, a 2 MB PNG, a modified binary): `patch: ""`, `additions: 0`, `deletions: 0`. A 50,000-line file: 50,000 lines without `context`, 8 with `context=3`.
  - The patches of one call share a 10 MB output cap. Without `context`, a change whose whole-file patch passes it gets the placeholder `Index: <file>\n` + 67 `=` + `\n--- <file>\t\n+++ <file>\t\n` (no hunk, counts kept, no `more`), and so does every file after it in path order, however small. With `context=3` every patch is complete. A revert restores such a file all the same.
- **P3 `from` and `to`** (`probes-review` "P3 (SPEC-CHG-01): `from` takes the user message", "P3, P6 (SPEC-CHG-01, FR-CHG-20): a prompt steered into a running turn", "P3 (SPEC-CHG-01): in a session without idle markers", "P3 (SPEC-CHG-01): a fork has new message IDs"):
  - `from` is the user message that started a turn; without `from`, the newest user message's turn. `to` extends the range through the turn of a later user message. An assistant message is 400 "Message <id> is not a user message" (`field: "from"`); `to` before `from` is 400 "Message <to> precedes <from>" (`field: "to"`), also `to` alone, which is compared with the newest user message; an unknown ID is 404 `MessageNotFoundError`.
  - A prompt steered into a running turn belongs to it: `from` of either prompt gives the whole turn, one execution. While a tool call runs, the diff compares with the working copy: the call's partial output and the user's edits are in it, and stay in the turn's diff afterwards. Stage, `DELETE` and commit are 409 `SessionBusyError` meanwhile.
  - Without idle markers (OpenCode killed during the session's first turn) a prompt's turn runs to the next user message. Once a later turn has ended, `from` of the killed prompt and `from` of the next one both give the changes of both turns.
  - A fork copies the messages with new IDs and has the source's diff; the source's IDs are 404 in the fork. After `POST …/move` a `location-switched` message follows; a range across it is 400 "Turn range spans a location change" (`field: "to"`), the turns before and after still answer alone, and a turn in a folder without Git has no changes.
- **P4 subagents** (`probes-review` "P4, P8 (decision 2): the parent writes a.ts, then its child writes", "P4, P6 (decision 2): a child that finishes after the parent's turn"):
  - Snapshots are of the shared worktree. When a child writes `a.ts` and `b.ts` while a step of the parent runs, that step's `step.ended.files`, the parent's turn diff and the child's diff all name both files; the child's diff also holds the parent's earlier write as its "before".
  - A child that finishes after the parent's turn (`subagent` returns at once, so this is the usual case): its writes are in no diff of the parent. The result comes back as a `synthetic` message that starts a new turn; `from` takes no synthetic message, and the diff without `from` is the turn of the last user message. Only the child's own diff has them. For decision 2 of #16 the root's list therefore shows a child's changes only when they happened during a step of the root.
- **P5 snapshot limits** (`probes-review` "P5 (F4): with snapshots: false", "P5 (F4): with a folder without Git", "P5 (SPEC-CHG-07, F4): paths are relative to the Git root"):
  - Without Git or with `snapshots: false`: no `snapshot` and no `files` in `session.step.ended`, no `snapshot` on the answers, the diff is `[]` (200), and stage `{files: true}` is 200 `{messageID, files: []}` without `snapshot` and restores nothing; commit still drops the messages.
  - Snapshots cover the session's folder. For a session in `pkg/` the paths are `pkg/…` (relative to the Git root). Neither listed nor restored: ignored files (`.gitignore`), untracked files over 2 MiB (2,097,153 bytes; 2,097,152 bytes are taken), files outside the session folder (also inside the repository), files outside the repository. A symlink is listed (`new file mode 120000`, its target as the content) and removed by a revert.
- **P6 stage** (`probes-review` "P6 (SPEC-CHG-07): stage {messageID, files: true}", "P4, P6 (decision 2)", "P3, P6 (SPEC-CHG-01, FR-CHG-20)"):
  - `POST …/revert/stage {messageID, files: true}` restores the files at once and answers 200 `{data: {messageID, snapshot, files}}`; `session.revert.staged {sessionID, revert}` and `Session.Info.revert` carry the same object. `snapshot` is the worktree before the first stage and stays when the boundary moves. `files` are the patches of the revert itself, with 3 lines of context: an added file of the reverted turns is `deleted`, a modified one goes from the current content to the restored one (`-s3`, `+s2`). `GET …/message` keeps all messages.
  - Staging again moves the boundary, earlier or later. Without `files` it restores as with `true`; `files: false` puts back what an earlier stage restored and stages with `files: []`. An assistant message ID is a boundary too (its step and the later ones). An unknown ID is 404 `MessageNotFoundError`.
  - The restored files are those of the session's own steps from the boundary on (`Assistant.snapshot.files`), each to its state at that step's start.
  - While the session works, stage, `DELETE` and commit are 409 `SessionBusyError {sessionID}`. While only a child works, the parent can be staged and cleared; the busy child cannot be staged (409).
- **P7 clear and commit** (`probes-review` "P7 (SPEC-CHG-07, FR-CHG-05, FR-CHG-19): DELETE puts the files", "P7 (SPEC-CHG-07): a new prompt commits", "P7 (SPEC-CHG-07): a staged revert survives an instance restart", "P7 (SPEC-CHG-07): a held item"):
  - `DELETE …/revert` (204) puts each file of `revert.files` back to the snapshot, over the user's edits to it since the stage; other files keep the user's edits. It sends `session.revert.cleared {sessionID}`, the record loses `revert`, and an `idle` marker is added after the messages. With nothing staged, `DELETE` and commit are 204 without an event.
  - `POST …/revert/commit` (204) sends `session.revert.committed {sessionID, to}`, drops the messages from the boundary on and keeps the files; the diff without `from` is then the turn before the boundary.
  - A new prompt commits first: `session.revert.committed` comes before `session.execution.started`, and the model sees no message from the boundary on. A prompt with `delivery: "queue"` to an idle session does the same.
  - A staged revert survives an instance restart: record and files are unchanged.
  - A held item (left by a Stop) does not keep a stage from working. Steering it runs a turn that does not commit: the revert stays staged, the files stay restored, and the model sees the messages after the boundary.
- **P8 revert across children** (`probes-review` "P4, P8 (decision 2)", "P8 (SPEC-CHG-07): a child result that arrives while the parent has a staged revert"): a revert to before a turn that started a subagent restores the files of the parent's steps, including those a child wrote during such a step, and nothing else of the child. The child session is kept, also after the commit. A child result that arrives while the parent's revert is staged waits in the parent's inbox (`synthetic`, `steer`, `metadata.source: "subagent"`) and starts no turn; `DELETE …/revert` lets it run.
- **P9 synthetic** (`probes-review` "P9 (SPEC-CHG-05): synthetic {text, resume: false}"): `{text, resume: false}` on an idle session is 200 with the inbox item `{id, sessionID, time, type: "synthetic", payload: {text}, delivery: "steer"}`, sends only `session.inbox.enqueued`, starts no turn and is not in `GET …/message` yet. The next prompt's model request carries it once, as a user message before the prompt, and later requests keep it once. `resume: true` or no `resume` starts a turn at once. While the session works it joins the running turn's next step. Texts of 10,000, 262,144 and 1,000,000 characters are taken.
- **P10 events** (`probes-review` "P10 (F6, SPEC-CHG-08): filesystem.changed comes only for files watched", "P10 (SPEC-CHG-09): a formatter's changes"): `filesystem.changed {file, event}` comes only for files watched with `POST /api/experimental/fs/watch?location[directory]=<folder>` `{path}` (204): a write by the write tool, the shell or another process is `change`, a removal `unlink`, `file` is absolute and the event has the `location`. The watcher reports in its own time: the events need not come in the order of the writes (seen on CI), and the probe does not rule out that one write comes more than once, so a consumer treats each event as "this file changed" and does not count or order them. Without a watch nothing comes, also for the agent's own writes. `step.ended.files` names shell changes (P1). A formatter's output is in the turn diff and in the edit call's patch.
- **P11 tool metadata** (`probes-review` "P11 (decision 8): an edit call's metadata.files", "P1, P11: a model with the `patch` tool"): an `edit` call's `metadata` is `{files: [{file, status, additions, deletions, patch}], truncated: false}` with a jsdiff patch (`Index: <path as the call gave it>`, a line of `=`, 4 lines of context, one hunk per change, three for a `replaceAll` of three places; also for a 50,000-line file). A `patch` call has one entry per file, headed by the absolute path; a move is one `modified` entry under the new name with the old path in its header. `write` has `{truncated: false}` only, `shell` `{status, truncated, exit}`. Decision 8 of #16: edit and patch rows show their own diff; write rows link to the answer's list.
- **P12 metadata size** (`probes-review` "P12 (decision 5, SPEC-CHG-11): PATCH with metadata of"): `PATCH /api/session/{sessionID}` with metadata of 100 KB, 1 MB and 10 MB is 204; `session.metadata.updated` and `GET` carry the whole object.
