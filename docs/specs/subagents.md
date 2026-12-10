---
title: "Spec: Subagents and child sessions"
doc_type: spec
spec_id: SPEC-SUB
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-03
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [FR-SUB-01, FR-SUB-02, FR-SUB-03, FR-SUB-04, FR-SUB-05, FR-SUB-06, FR-SUB-07, FR-CHAT-21, FR-CHG-11]
relates_to: [overview.md, chat-editor.md, changes-review.md, permissions-modes.md, sessions-statusbar.md, state-machines.md]
---

# Spec: Subagents and child sessions

In OpenCode 2.4.x a subagent runs in its own child session (`Session.parentID` = parent). The `subagent` tool returns at once; the child runs in the background and its result reaches the parent as a `<background-result kind="subagent">` message each time the child goes idle. The parent's turn does not wait for the child: the parent is busy only while a turn of its own runs (its first turn, or one a result started), so in 2.4.1–2.4.3 there is no turn in which the parent waits for a subagent. Interrupting the parent does not stop children (see the OpenCode agents docs).

Send and Stop while subagents work, and the cancel cascade of SPEC-SUB-05, as the code builds them, with what the user sees in each state: [state-machines.md](state-machines.md#11-send-and-stop).

## Settled by the probes (v0.6.0, #297)

The contract tests `probes-subagents`, `probes-subagents-results`, `probes-subagents-depth` and `probes-subagents-changes` (`tests/contract/`) pin the following for 2.4.1, 2.4.2 and 2.4.3; all three behave the same. Each item names its probe (P1 to P9) by the start of the test title. They settle the open items of #17 that SPEC-SUB-01 to -06 and SPEC-CHG-10 depended on. The specs below follow them; where an earlier statement differed, it is corrected there.

- **Child record (P1).** A child is a session with `parentID`, `agent` (`general`), the root's `location`, `time.created`, the usual `cost`, `tokens`, `outcome` and `time` (`busy`, `idle`), and no `model`. Its `title` is the call's `description` as it is (quotes, angle brackets and line breaks included). The order of events is `session.tool.called`, then `session.created` of the child, then the first `session.tool.progress`. `GET /api/session?parentID=<id>` lists the direct children (0, 1, 5 and 50 children), `?parentID=null` the roots only.
- **Depth (P1).** A child has neither the `subagent` nor the `question` tool by default. `experimental.subagent_depth` alone does not give them: a `subagent` permission rule (`{action: "subagent", resource: "*", effect: "allow"}`) is needed too, and `question` needs its own rule. Depth N allows N levels of nesting. Beyond that the call fails with "Subagent depth limit reached (N). Increase "experimental.subagent_depth"…"; without the tool it fails with "No tool named "subagent" is currently available…". An unknown agent fails with "Unknown agent: x", a primary agent with "Agent build cannot run as a subagent". So the extension cannot assume a tree deeper than one level unless the configuration allows it, and must handle any depth it finds.
- **The call (P2).** The input arrives whole: there is no `session.tool.input.delta`, even when the model streams the arguments in pieces. `input.started` has only the tool name, `input.ended` the whole text of the input, `called` the parsed input. `progress.metadata` is `{sessionID, status: "running"}`, the success metadata adds `truncated: false`. Prompts of 10,000 and 262,144 characters reach the child whole, behind OpenCode's one-line prefix ("You are a subagent spawned by another session."); the call keeps them whole. A call with `sessionID` runs the same child again (busy and idle times of the latest run; a working child gets the prompt as a steer). An unknown, parent or foreign `sessionID` fails ("Subagent session not found", "… is not a child of the current session"). A call without `description` fails ("Invalid arguments … description: Missing key") and starts no child.
- **Results (P3).** The result is an inbox item of the parent: `type: "synthetic"`, `delivery: "steer"`, `payload {text, description, metadata {source: "subagent", childID, agent, state}}`. The durable `synthetic` message keeps `metadata`, so the store matches a result to its block by `metadata.childID` and never parses the wrapper text. `state` is `completed`, `error` or `cancelled`; an empty answer reads "Subagent completed without a text response.", a stopped child "Subagent cancelled". The text is not truncated (checked up to 1 MB), the attributes of the wrapper are not escaped. Five children that end at once give five inbox items, delivered once each, and the parent runs between one and five turns for them. A result that arrives during a parent turn joins that execution at its next step. A staged revert of the parent holds the result in the inbox; committing the revert drops it (no turn, empty inbox).
- **Messages to a child (P4).** A prompt to an idle child is accepted (200, a `user` item, `steer`) and runs with the child's own agent and the default model. The follow-up is a plain `user` message; the child's first message is a `user` message too, with the prefix named above. The parent receives a result and a turn of its own for it. A prompt to a working child is never refused (no 409): `steer` joins the next step, `queue` the same execution; the parent gets one result, with the last answer.
- **Requests across depth (P5).** Permission requests and forms of a grandchild belong to the grandchild: they are listed by `GET /api/permission/request` and `GET /api/form`, and `GET` and `reply` work on the grandchild's route only (404 on the routes of its parent and the root). `always` saves a project rule (`GET /api/permission/saved`, for example `echo *`), not a session rule: no `session.permissions` event, no `permissions` on any session. The session rules of the root are copied into every child and grandchild at creation. OS-1 holds at depth 2: a grandchild copies the metadata its own parent has at that moment.
- **Cancel and delete (P6).** `POST …/interrupt` does not reach other sessions: not from a child to its own child, not from the root to its children (an idle session answers `interrupted: false`). An interrupted grandchild sends a `cancelled` result to its parent's inbox. `DELETE` of a working session interrupts, then deletes it and all its descendants (204); the parent keeps its call part (`completed`, `metadata.sessionID` of the deleted child), receives a `cancelled` result and runs a turn; the child's routes are 404. `DELETE` of a finished child leaves the parent's history as it is.
- **Usage (P7).** `tokens` and `cost` are per session. A parent's total is its own steps plus its title request and excludes its children, also at depth 2 (the child tree's usage is the sum over the tree, SPEC-CHAT-14). `session.usage.updated` carries the running total of one session, once per step. `session.step.ended` of every session of the tree arrives on the one global event stream.
- **Changes (P8).** A child's diff (`GET /api/session/{id}/diff`) is its own; the parent's diff and steps do not contain it. `from` alone gives the changes of that run only, `from` and `to` span the runs between, `to` alone is 400. A grandchild's write appears in the diff and `step.ended.files` of the root only if it happened during a step of the root, otherwise only in its own. When parent and child write the same file, each diff starts from the file as it was when its own step began; the diffs do not chain.
- **Jobs (P9, recorded only).** A subagent is a job: `experimental.job.updated` goes `running` to `completed` (or `cancelled`), the job ID is the child's session ID, `GET /api/experimental/job` lists running jobs only, and `POST /api/experimental/job/{childID}/cancel` stops the child like an interrupt. The extension does not use jobs.

## SPEC-SUB-01 Session tree

**Traces:** FR-SUB-05, FR-SUB-03

- The store keeps `children(sessionID)` from `parentID` of all sessions (the session list has a `parentID` filter in 2.4.1–2.4.3, overview §4, but the store still filters client-side, SPEC-API-05) and updates it on `session.created` and `session.deleted`.
- Child events are routed like any session's (SPEC-API-07); each child has its own messages, status, usage, changes and pending prompts.
- Depth is not limited by the extension (OpenCode's `experimental.subagent_depth` defaults to 1, and a child gets the `subagent` tool only with a `subagent` permission rule too, so deeper trees exist only by configuration); all functions work recursively. A grandchild's requests belong to the grandchild and are answered on its own routes (see "Settled by the probes").
- **The tree in the Sessions view (v0.6.0, #298):** the children are rows below their parent, collapsed at first, expanded by themselves while one of them waits for the user, with Open and Rename only in their menu: [SPEC-SES-01](sessions-statusbar.md#spec-ses-01-view-container-and-sessions-view), "How v0.6.0 builds it".

## SPEC-SUB-02 Subagent block in the parent stream

**Traces:** FR-SUB-01, FR-SUB-02

- A `subagent` tool call renders as a subagent block instead of a generic tool block: agent name (from input `agent`), task (input `description`, with the full `prompt` behind "Show prompt"), status (`starting`, `working`, `waiting for you`, `done`, `failed`, `cancelled`, derived from the child session's display status), duration, usage of the child tree (SPEC-CHAT-14 formula), and the result.
- The result is the text of the matching `<background-result kind="subagent">` message in the parent (collapsed after 10 lines); the message is matched to its block by `metadata.childID` of the durable `synthetic` message, not by parsing the wrapper (the text is not escaped and not truncated), and `metadata.state` (`completed`, `error`, `cancelled`) gives the state. Background-result messages are not shown a second time as separate user messages; they appear inside their block.
- "Open" (and a click on the agent name) opens the child session in its own chat editor tab (SPEC-CHAT-01); the child's ID comes from the tool's result metadata `sessionID` or the first `session.tool.progress` event.
- In the Sessions view, the child appears under its parent (SPEC-SES-01).
- **How v0.2.0 builds it** (#66): v0.2.0 builds the status line; the block follows in v0.6.0 (#17). The `subagent` call keeps its generic tool row (SPEC-CHAT-04), but once the store knows its child, the row shows the child's status instead of the call's own, which ends at once (SPEC-SUB-04): "Working..." while the child works, "Waiting for you" while it waits for a permission, an answer or a review, then "Done", "Failed", "Cancelled" or "Interrupted" (the instance ended, SPEC-INST-07), mapped from the child's display status and, for "Done", its outcome `succeeded`. The duration is the child's run, from `time.busy` to `time.idle` of its record, once it ended. Before the child is known, or while it has not run, the row shows the call as before. No result text, "Show prompt", "Open" or usage yet.
  - The child ID is `metadata.sessionID` of the call's first `session.tool.progress` and of its `session.tool.success`, which the durable record keeps in `state.metadata`; the result text names it too but is not parsed. The child record has the outcome and the busy and idle times of its execution events (2.4.1–2.4.3, `probes-session` "SPEC-SUB-02: the subagent call names its child ...").
  - Live: a change of the child's status, requests or flags, or its removal, changes the version of the parent's messages that have a `subagent` call naming it (`StoreState.touch`), so the chat editor builds them again (SPEC-API-10). The outcome and the busy and idle times change only with the status (the execution events); other record changes (usage, title, model) do not rebuild the row. After a resync or reload, the row comes from the child's record and the parent's durable messages.
  - After a Stop the parent does not answer by itself; the row says "Cancelled", and the parent learns of the cancelled child with the next message.
  - A child that runs again (a later `subagent` call with its `sessionID`, or a message to it) is shown with its latest run: every row naming it shows the current status, and the duration is that of the latest run.
  - The row reflects the child's own status and requests only, not those of its own subagents (depth > 1; OpenCode's default depth is 1). The pending area still names the requests of the whole tree (SPEC-SUB-03).
- **How v0.6.0 builds it** (issue 300, `src/chat/subagents.ts`, `src/store/subagentResults.ts`, `src/webview/subagent.tsx`; `PROTOCOL` stays 5, the history note names `ViewTool.subagentBlock`):
  - A `subagent` call has `ViewTool.subagentBlock` in place of its generic block: the call's `input` and `output` are left empty, the block carries the prompt and the results. A host that sends no block or no `ChatStrings.subagentBlock` has the page draw the generic row as before. The row (`ViewTool.subagent`, `duration`) keeps the child's status and run time of v0.2.0.
  - **Row:** agent (`input.agent`, else the child's own agent; cut at 200 characters), task (`input.description`, cut at 1,000), Open, the status (the status of the row, plus `starting` before there is a child or while it has not run), the run time (counted up every second from `time.busy` while it works or waits, then the finished run), and the usage of the child's tree (`treeUsage`, SPEC-CHAT-14) once above 0. A usage update of the child or of any session below it builds the blocks of the calls along its way up again.
  - **Prompt:** `input.prompt` as plain text behind "Show prompt", cut after 5,000 lines or 1 MB with "N more lines"; bidi controls are shown as `\u{XXXX}` escapes. An empty prompt says "No prompt text"; a call without a prompt has no button. (The prompt is always sent, cut, not only when the button is pressed: a call has no streamed input and the cut keeps it small.)
  - **Results:** the durable `synthetic` messages with `metadata {source: "subagent", childID, agent, state}`, matched to a call by `metadata.childID` only. A call gets the results after its message and before the next message with a call that names the same child; a call followed in its own message by another call of that child has none. The text inside OpenCode's `<background-result …>` wrapper is found by rebuilding the exact opening tag from the message's own metadata and description (the attributes are not escaped, so no `>` is looked for), and shown whole where that does not match. The result of an empty child ("Subagent completed without a text response.", state `completed`) is "No result text". A result that is no `completed`, `error` or `cancelled` one, or has no child, is no result. Live, a delivered `synthetic` inbox item with that metadata becomes the message at once (the store kept its text and metadata), so the block shows it without a reload; other synthetic items stay unshown.
  - **Shown:** the latest result below the row, state and label ("Result: Done", "Failed", "Cancelled"), its first ten lines (at most 1,000 characters) as Markdown, "Show the whole result" for the rest; the older results of a resumed child behind "Earlier results (N)", oldest first, at most 50 (older ones are counted: "N older results are not shown."). A result is cut after 5,000 lines or 1 MB.
  - **Text is outside text:** a result is drawn only through the Markdown renderer of the page (SPEC-CHAT-03: no HTML, http(s) links only); the prompt, the agent, the task and the error are text nodes. Tests: `<img onerror>`, `javascript:` links, a code fence holding `</pre>`, bidi controls.
  - **Open** posts the call by its message and part ID (`opencode.subagent.openCall`, `CommandMessage.call`); the host checks that the chat's own history has that `subagent` call (`SenderContext.hasSubagentCall`), reads the child from the stored tool part and runs `opencode.subagent.open` for the chat's session, which checks the child is a descendant. No session or child ID of the webview is ever used. A call without a child ("This call has no subagent chat to open."), a deleted child ("The subagent's session was deleted.") and a child of another tree open nothing; the block shows Open disabled (`aria-disabled`) for them.
  - **Deleted child:** the block keeps its results and says "The subagent's session was deleted."; its status is that of its last result, else `cancelled` (OpenCode's delete of a working child gives its parent a `cancelled` result). A call that failed without a child (an unknown agent) shows its error message as the note. A child whose record names another parent than the chat's session is not this call's child: no status, usage, results or Open.
  - **Announcement:** when a block ends (`done`, `failed`, `cancelled`, `interrupted`) the polite live region says "Subagent explore: Done" once; not for a block that was over when the editor opened, and again when a resumed child ends again.
  - **Not verified here:** contract tests against a real OpenCode (the shapes are those of the probes of issue 297); the block follows the 2.4.1–2.4.3 formats of `probes-subagents-results`.

**Acceptance criteria**

- AC-1 Given the agent calls subagent `explore` with task "find config loading", then the parent stream shows a block "explore: find config loading, working", which turns "done" with the result text when the child finishes.
- AC-2 Given that block, when the user clicks "Open", then a new tab shows the child session streaming live.

## SPEC-SUB-03 Child prompts shown in the parent

**Traces:** FR-SUB-04, FR-SUB-07.1

- Permission requests, forms and review holds of any descendant session are shown in the pending area of the root session's chat editor (and of every open ancestor), labelled "from subagent <name>", and in the child's own chat editor.
- Answers go to the child's routes (`/api/session/{childID}/permission/{requestID}/reply`, `/api/session/{childID}/form/{formID}/reply`). After an answer in either place, the other card is removed by the normal event flow (SPEC-PERM-08).
- **How v0.6.0 builds it** (#304, `src/chat/view.ts` `requesterOf`, `src/chat/editors.ts` `openRequester`):
  - A card names who asks: `subagent` (the agent of the session that asks, else its title, else its ID) and, for a subagent of a subagent, `under`: the names between the chat's session and it, nearest the chat first. At depth 1 it reads "from subagent explore", at depth 2 "from subagent general (under explore)". At most 3 names stand in `under` (the first and the last two; "…" stands for those left out), so the label stays short at depth 10. Every name is cut at 200 characters (`PARENT_NAME_LENGTH`), a parent the store does not know ends the chain, and a loop of parents cannot make it endless. In the chat of a subagent, its own subagent is a direct child again.
  - The label is a link (a button in the card's heading). It posts only the card's ID (`opencode.pending.openRequester`, `{card}`), never a session ID. The host takes the session that asks from its own pending request in the store, only one in the session tree of that chat editor (`PermissionBroker.pendingIn`, `FormBroker.pendingIn`), and runs `opencode.subagent.open` with the session of that chat editor and that child. A forged, answered, foreign or own-session card ID opens nothing (a warning for the user, no IDs in the log).
  - A grandchild's request and form use the grandchild's own routes (OpenCode 2.4.1-2.4.3, `probes-subagents-depth`); answered from the root's chat editor, the card goes from every chat editor of the tree.
  - A grandchild's request notifies once for its root (SPEC-PERM-07).

**Acceptance criteria**

- AC-1 Given a subagent asks to run `rm -rf build`, then the parent chat editor shows the card labelled with the subagent's name; allowing it there lets the child continue, and the child's chat editor no longer shows the card.
- AC-2 Given a grandchild of the open session asks (depth 2), then the root's chat editor shows its card labelled "from subagent general (under explore)"; answering there replies on the grandchild's route and the card goes from the root's, the subagent's and the grandchild's chat editor, and the other pending card stays.
- AC-3 Given a card from a subagent, when the user clicks its label, then the chat editor of that subagent opens (or gets the focus); a card ID the extension does not hold as pending in that session tree opens nothing.

## SPEC-SUB-04 Task end

**Traces:** FR-CHG-11, FR-PERM-08

- A task of root session R starts with a user message to R and ends when all of these hold: R and every descendant have server status `idle`; R has no undelivered inbox entry (`GET /api/session/{sessionID}/inbox` empty, which includes background results waiting for delivery: a child's result arrives as `session.inbox.enqueued` with an item of type `synthetic`, text `<background-result kind="subagent" sessionID="..." state="completed" ...>` and `payload.metadata` `{source: "subagent", childID, state}`, and starts a parent turn; 2.4.1–2.4.3, `probes-session` "SPEC-SUB-05: a subagent result reaches the parent through its inbox and starts a parent turn"); no `session.execution.started` arrived for R or a descendant after the last idle; and this has held for 1 s.
- A task can span several turns of R: the first one and each follow-up turn started by a `<background-result>`. All of them belong to the task.
  - Results of several children that end together start between one and as many turns as children (they join a running turn at its next step), and a result that waits behind a staged revert of R keeps the inbox non-empty until the revert is committed, which drops it (2.4.1–2.4.3, `probes-subagents-results` "P3").
- A user message to R while R is idle and descendants still work is accepted: `POST /api/session/{sessionID}/prompt` starts a turn of R at once, the descendants run on, and a later result reaches R's inbox as usual and starts another turn of R (2.4.1–2.4.3, `probes-session` "SPEC-CHAT-05: a prompt to an idle parent whose background subagent works starts a parent turn; the subagent runs on and its result comes afterwards"). So the chat editor allows Send while only descendants work (SPEC-CHAT-05); that turn belongs to the same task.
- At task end the review manager builds the result summary (SPEC-CHG-10), the session gets "done" or "waiting for review", and notifications fire (SPEC-PERM-07).
- The store exposes `runningChildren(R)` = number of descendants with server status `busy` or `retry` (SPEC-API-06); the Status Bar counts running subagents as the sum over all root sessions (SPEC-SES-03).

**Acceptance criteria**

- AC-1 Given the parent turn ends while a subagent still works, then no result summary appears; it appears 1 s after the subagent and the parent's follow-up turn are both idle.

**How v0.3.0 builds it** (`src/notify/taskEnd.ts`, a pure module; the "finished" Notification, SPEC-PERM-07, uses it and the review manager of v0.5.0 will too):

- `taskTree(store, rootID)` reads the tree: `busy` (the root or a descendant has the server status `busy` or `retry`), `inbox` (the undelivered inbox entries of the root, `SessionStore.inbox`) and `started` (the latest `time.busy` in the tree, i.e. the time of the last `session.execution.started`). `TaskEndDetector.observe(root, tree, now)` is called on every store change for the roots whose sessions changed and the roots with a task under way (all of them after a resync; the tree is read from an index of the children built once per look); `poll(now)` returns the roots whose task ended; `nextPollIn(now)` says when to poll again.
- A root's first look is a baseline: a quiet tree then has no task, a working one has. A task is active from the first look that sees the tree busy or its inbox non-empty (or `started` moved on). It ends when, after that, the tree was quiet (not busy, inbox empty, no newer `started`) for `TASK_END_HOLD_MS` = 1000 ms and no look in that time saw otherwise; it is reported once, and the next work starts a new task. A start between two looks (`started` newer, the tree quiet again) restarts the 1 s, except on a look after a resync, where times are the server's and a newer start is not a restart. The detector keeps the task's start (`startOf(root)`, the latest `started` when the task became active): a caller that wants "the task ended well" compares the root's last `time.idle` with it, since a root that did not run in the task (the instance ended mid-task, or a message went straight to a subagent) has an older idle.
- The store builds the inbox from the inbox events of every session, but a resync reads `GET .../inbox` only for sessions with an open chat editor (SPEC-API-05 step 3). An entry that was enqueued while the connection was down is therefore unknown for other sessions; the 1 s and the `started` check cover it: the result starts the parent turn within the hold.
- Unit tests drive the detector with plain numbers; the contract tests `SPEC-SUB-04 AC-1` (a subagent that works after the parent turn ended, its result, the follow-up turn) and `SPEC-SES-05 AC-1` run it against the released OpenCode binaries.

## SPEC-SUB-05 Cancel including children

**Traces:** FR-CHAT-21, FR-SUB-07.3

- Cancel on a session S (SPEC-CHAT-07, SPEC-INST-08):
  1. Interrupt S with `POST /api/session/{sessionID}/interrupt`, so it cannot start new subagents.
  2. Collect all descendants of S with server status `busy` or `retry` (including those waiting for permission, an answer or review, SPEC-API-06) and interrupt them, deepest first.
  3. Re-check after 2 s: interrupt S again if it started a new turn (for example, from a background result of an interrupted child), and interrupt any descendant that is busy again or new. 2.4.1–2.4.3 do start a parent turn on an interrupted child: the child sends a background result with `state="cancelled"` to the parent's inbox (`probes-session` "SPEC-SUB-05: an interrupted child sends a cancelled result to the parent and starts a parent turn"), so this re-check is required.
- Cancel in a child's chat editor interrupts only that child and its descendants; the parent continues and receives OpenCode's notification.
- OpenCode does not cascade: an interrupt reaches the one session it names, in every direction (child to its own child, root to children, 2.4.1–2.4.3, `probes-subagents-depth` "P6"). A stopped child sends a `cancelled` result to its parent; `DELETE` of a session stops and deletes its whole subtree, and the parent keeps its call part and gets a `cancelled` result and a turn.
- **How v0.2.0 builds it** (`src/chat/cancel.ts`, `actions.ts`):
  - Steps 1 and 2 as above. A failed interrupt of S fails the cancel only if S was `busy` or `retry`; otherwise (Stop on an idle parent whose subagents work) it is logged and the descendants are interrupted all the same. OpenCode treats an interrupt of an idle session as a no-op (`SessionExecution.interrupt`, 2.4.1). A failed interrupt of a descendant is logged by its error type and the others go on. Cancel on a tree where nothing works does nothing.
  - Step 3 also watches: for 2 s (`RECHECK_MS`) every store change is checked, and a tree session that goes from idle to working, or a new working descendant, is interrupted at once. At 2 s the re-check interrupts whatever of the tree still works, deepest first, then S.
  - Of the permission requests of the tree known before the request, those `GET /api/permission/request` no longer lists are withdrawn, after step 2 and after the re-check (`SessionStore.withdrawPermissions`). Nothing is added and other sessions are not touched, because the list may be older than the events that came meanwhile.
  - A message the user sends to S (also "Compact and retry") ends the watch, so that turn runs; a cascade still under way checks this before it starts its watch and at each step of the re-check. A second Stop while one is on its way joins it, and a new cancel replaces the watch of an earlier one, so there is one watch per session.
  - At depth 2 the same steps stop all three (#304): OpenCode passes no interrupt on, so the extension interrupts the grandchild, the subagent and the root itself (deepest first), and the re-check catches the background results the cancelled children send to their parents. The contract test `SPEC-SUB-05 AC-1 at depth 2` checks that all three end within 3 s, stay stopped and that the grandchild's permission prompt goes.

**Acceptance criteria**

- AC-1 Given a parent with two working subagents, when the user cancels the parent, then within 3 s all three sessions are no longer working and each shows "cancelled".
- AC-1 also at depth 2: given a root, its subagent and the subagent of that subagent work, when the user cancels the root, then within 3 s all three are no longer working.

## SPEC-SUB-06 Child session chat editor

**Traces:** FR-SUB-07.1, FR-SUB-07.2, FR-SUB-07.3, FR-SUB-07.4, FR-SUB-02

- A child's chat editor is a normal chat editor (SPEC-CHAT) with these differences:
  - Header shows "Subagent <name> of <parent title>" with a link to the parent.
  - Pending area: its own permission requests, forms and review holds, answerable there (FR-SUB-07.1).
  - Changes: its change lists and diffs, accept and discard (FR-SUB-07.2). The diffs of a child and of its parent are independent (2.4.1–2.4.3, `probes-subagents-changes` "P8"): a child's changes are in the parent's result summary only if the extension adds them, and a grandchild's write is in the root's diff only when it happened during a step of the root.
  - Stop: cancels the child (SPEC-SUB-05, FR-SUB-07.3).
  - Input box: read-only while the child is working, with the placeholder "The subagent is working. You can answer its requests above." (FR-SUB-07.4). When the child is idle, the input is enabled; a message is sent to the child session, and the placeholder says "Messages go to this subagent session."
- Mode controls show the inherited modes (set by the main session). A change in the child's chat editor applies to the child and its subagents, not to the main session (SPEC-SUB-04).
- **How v0.6.0 builds it** (`src/chat/editors.ts`, `view.ts`, `actions.ts`, `src/webview/subagent.tsx`; protocol 5):
  - **Opening:** `opencode.subagent.open {sessionID, childID}` (hidden from the Command Palette; the callers are the subagent row, the Sessions tree and the pending cards, each added by its own issue of v0.6.0) opens the chat editor of `childID` like any session. The host trusts neither argument: `sessionID` must be a session the store knows and `childID` one of its descendants at any depth (`SessionStore.descendants`). Anything else (another tree, an unknown ID, a root ID, the session itself, a value that is not a string) opens nothing, returns `false` and shows "This subagent session is not part of this chat." A deleted child opens as a deleted session. The editor is restored after a reload like any chat editor.
  - **Header:** `ViewSession.parent` (protocol 5) is built by `viewParent` from `parentID` in the store, never from a caller's ID. The line "Subagent <agent> of <ancestors> âº <main session>" has the subagent's agent name (title, then ID, when it has none) and the chain of its ancestors, root first. The chain shows at most 3 names; a deeper one shows the first name, "â¦" and the last two. Each name is cut after 200 characters. The nearest ancestor is the link (`opencode.session.openParent`, active in a chat editor only); it opens the parent's chat editor, and for a deleted parent the line says "(deleted)" without a link. A rename or deletion of an ancestor refreshes the header. A main session has no `parent` and no line.
  - **Read-only while it works:** the input box is read-only (`aria-readonly`) while the child's own server status is `busy` or `retry`, with the placeholder "The subagent is working. You can answer its requests above."; the Queue button, **+** and the slash button stay but are inert (`aria-disabled`), and the draft is kept. Permission, question and review cards, Stop and scrolling work as in any chat editor. Idle, the input box is enabled with "Messages go to this subagent. When it is done, its main session gets the answer too." and a send goes to the child session.
  - **The host refuses too:** `ChatActionRunner.deliver` (send and slash commands) refuses a send to a subagent session that is not idle with "The subagent is working. Send your message when it is done, or stop it first." OpenCode itself never refuses a prompt to a working child (`probes-subagents` "P4"); the check is the extension's own, and it follows the store at the moment of the send, so a read-only input box that is slightly behind the store cannot send.
  - The tooltips of the approval and review mode buttons add "Set by the main session; a change here applies to this subagent and its subagents." in a child's chat editor.
  - 0, 1, n: a child without a parent in the store (ancestry unknown) is a main session; a chain of 1, 2, 3 names shows all, 4 and 1,000 show the shortened chain; a 10,000-character title is cut.

**Acceptance criteria**

- AC-1 Given a working child, then its input box cannot be typed in, while its permission cards can be answered and Stop works.

## SPEC-SUB-07 Subagents in the mention list

**Traces:** FR-SUB-06

- Specified in SPEC-CHAT-09: separate "Subagents" group, agent icon, sent as `agents` in the prompt.
