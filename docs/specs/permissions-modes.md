---
title: "Spec: Permissions, approval and review modes"
doc_type: spec
spec_id: SPEC-PERM
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-03
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [FR-PERM-01, FR-PERM-02, FR-PERM-03, FR-PERM-04, FR-PERM-05, FR-PERM-06, FR-PERM-07, FR-PERM-08, FR-PERM-09, FR-PERM-10, FR-PERM-11, FR-CHG-21]
extension_points: [FR-PERM-12]
relates_to: [overview.md, changes-review.md, subagents.md]
---

# Spec: Permissions, approval and review modes

The permission broker receives every `permission.asked` and `form.created` event, decides whether it may answer automatically, and otherwise shows a prompt. It also installs the session rules that make review mode "per change" hold edits.

## OpenCode semantics this spec relies on (v2.4.x)

- OpenCode's base policy allows almost everything (`* * allow`); config and agent rules can set `ask` or `deny` per action and resource. A `deny` never produces a request (see the OpenCode permissions docs).
- Session rules (`PATCH /api/session/{sessionID}` `permissions`) are appended after agent and config rules, last match wins, re-read on every check, and inherited by child sessions unless the child gets its own.
- Reply decisions: `once`, `always` (saves a durable, project-scoped approval in OpenCode's database), `reject` with optional `message`. A `reject` also rejects the other pending requests of the same assistant message; an `always` settles the other pending requests of the project (any session) that its saved patterns now allow. Details and tests: SPEC-PERM-02 and SPEC-PERM-08 (2.4.1–2.4.3, `probes-permissions`).
- Requests and patterns (2.4.1–2.4.3, `probes-permissions` "SPEC-PERM-02: `save` is `*` for read and edit requests and the command prefix plus ` *` per shell command; read resources are relative to the workspace"):
  - `resources` of a read or edit request is the path relative to the workspace, also when the tool got an absolute or `./` path. A shell request has one resource per command of a chain (`echo hi && ls -la` gives `echo hi` and `ls -la`); a `cd` is no resource (`cd sub && ls` gives `ls`); a leading variable assignment stays (`FOO=1 npm test`).
  - `save` is `["*"]` for read and edit requests (every path), and per shell command its prefix plus ` *` (`npm test *`, `git status *`, `npm run build *`, `ls *`, `echo *`; `FOO=1 npm test` also gives `npm test *`).
- Wildcard (rules and saved approvals; 2.4.1–2.4.3, `probes-permissions` "SPEC-PERM-02, SPEC-PERM-03: OpenCode's wildcard matches the whole resource, case-sensitively; `*` spans `/` and spaces, `?` one character, and a trailing ` *` may match nothing"):
  - A pattern matches the whole resource, case-sensitively, with no whitespace or path normalization: `src/*` does not match `other/src/a.ts`, `s*` does not match `Src.txt`, `echo hi` does not match `echo  hi`.
  - `*` matches any run of characters, `/` and spaces included (`src/*` and `src/*.ts` match `src/deep/b.ts`, `*.ts` matches `a.ts` and `src/deep/b.ts`); `?` matches exactly one character (`src/?.ts` matches `src/a.ts`, not `src/ab.ts`).
  - A trailing ` *` also matches nothing: `echo hi *` matches `echo hi` and `echo hi there`, not `echo high`; `echo hi*` matches all three.
- Edit tools (`edit`, `write`, `patch`) ask with action `edit` before writing; the request metadata carries the diff; one `patch` call is one request.

## SPEC-PERM-01 Mode controls

**Traces:** FR-PERM-06

- The chat editor shows four controls, always visible (placement per SPEC-CHAT-02: the toolbar of the input box): model, agent, approval mode, review mode. Each opens a picker in place (webview dropdown with keyboard support) and has a command for the Command Palette: `opencode.session.selectModel`, `opencode.session.selectAgent`, `opencode.session.setApprovalMode`, `opencode.session.setReviewMode` (FR-UI-01).
- Model and agent switching: SPEC-CFG-07. Review mode: SPEC-CHG-11. Approval mode: SPEC-PERM-04.
- **How v0.3.0 builds it** (`src/webview/approval.tsx`, `src/chat/editors.ts`; #81): of the four controls only the approval mode is there, the first control of the input toolbar: "Approval: <mode>", a button that opens a listbox of the two modes above it (Enter, Space, Down or Up open it; Up, Down, Home and End move; Enter and Space choose; Escape and Tab close it), with `opencode.session.setApprovalMode` (a Quick Pick) in the Command Palette of a chat editor. The review mode control comes with the review mode (SPEC-CHG-11, a later version), model and agent with SPEC-CFG-07 (v0.4.0); AC-1 holds for the approval mode now and for the others when they come.

**Acceptance criteria**

- AC-1 Given any chat editor, then the four current values are visible without scrolling or opening a menu, and each can be changed with keyboard only.

## SPEC-PERM-02 Permission prompt

**Traces:** FR-PERM-01.1, FR-PERM-01.2

- Card in the pending area (SPEC-CHAT-02) with: tool or action, target (command, path or URL from `resources`), the asking session (child sessions show the subagent name, SPEC-SUB-03), and the buttons:
  - **Allow once:** reply `once`.
  - **Allow for this session:** reply `once`, and store a session grant `{action, patterns}` where `patterns` are the request's `save` patterns (or its `resources` if `save` is empty). Later requests of the same session whose action matches and whose resources all match a stored pattern are answered `once` automatically and shown as a one-line note "Allowed for this session: <target>". Grants are kept in `Session.metadata["vscodeExt.grants"]` and apply to that session only, not to its child sessions (FR-PERM-01.2). `PATCH` replaces the whole metadata object, so a grant is written as read, modify, write of the whole object (SPEC-CHG-11).
  - The grant matcher is equal to or stricter than OpenCode's wildcard ("OpenCode semantics" above), never broader: whole resource, case-sensitive, `*` across `/` and spaces, `?` one character, a trailing ` *` that may match nothing. A shell request matches only if every one of its resources matches.
  - The `save` patterns are broad for reads and edits: `*`, every path of the project (2.4.1–2.4.3). "Allow for this session" with `*` is offered with a warning that shows the pattern (owner decision 2026-12-03); shell patterns are the command prefix (`npm test *`).
  - The card shows the exact patterns a session grant or saved approval would cover (from `save`), not only the requested target.
  - **Save for this project:** a secondary option under "Allow for this session" ("Allow always and save for this project"): reply `always`; OpenCode stores each `save` pattern as a saved approval `{id, projectID, action, resource, time}` (project-scoped, in OpenCode's database, not the config file), settles the other pending requests of the project that the new approvals cover, in any session (SPEC-PERM-08), and from then on allows matching requests of every session of the project without a request (2.4.1–2.4.3, `probes-permissions` "SPEC-PERM-02 AC-3, SPEC-PERM-08: `always` saves the `save` patterns as project approvals in the database, settles the pending requests they cover with `always`, and leaves opencode.json unchanged"). For a read request this saves `read *`: every read of the project, `.env` files included. The tooltip says so.
  - **Deny:** reply `reject` (with optional feedback text, SPEC-PERM-08). The reply body is `{decision, message?}`. In 2.4.1–2.4.3 a reject rejects every pending request of the same step (SPEC-PERM-08). With feedback, their calls fail (`session.tool.failed` with error `{type: "permission.rejected", message}`, the same message for each) and the turn goes on; without feedback, their calls are declined (`aborted`, "The user declined this tool call") and the execution ends as `interrupted` with reason `shutdown` (`probes-permissions` "SPEC-PERM-08: a reject without a message rejects every pending request of the step, declines their calls and ends the execution as interrupted; other sessions keep theirs" and "SPEC-PERM-08: a reject with a message rejects every pending request of the step with that message, and the turn goes on", `probes-session` "SPEC-PERM: a rejected permission is a permission.replied event with reply reject; no permission.rejected").
- Edit requests in review mode "per change" are shown as review cards instead (SPEC-CHG-09) and never offer "always" options. Edit requests in other review modes (when the user's config asks for edits) offer "Allow for this session" but not "save for this project", because a saved edit approval would later bypass "per change" (SPEC-PERM-06).
- **How v0.3.0 builds it** (`src/permissions/broker.ts`, `src/chat/view.ts`, `src/webview/permission.tsx`; #79): the card has Allow once, Save for this project, a feedback field and Deny; "Allow for this session" comes with #86 (the broker's `reply` is its hook). Owner decisions: Save for this project is offered only for narrow patterns, never for edits and never when a `save` pattern is `*` or any other pattern of wildcards and blanks only (so not for reads in 2.4.1–2.4.3); its tooltip says OpenCode saves the listed patterns for the whole project. Deny without feedback is labelled "Deny and stop" (the turn ends), with feedback "Deny with feedback" (the agent goes on). The host answers only a request it has as pending in the session tree of the chat editor, on the route of the session that asked, and refuses `always` where the card offers no Save (`src/chat/checks.ts`, broker); logs name the decision and the request ID, never a target or the feedback. Keyboard: `opencode.pending.focusNext` (Ctrl/Cmd+Alt+P), `opencode.pending.allowOnce`, `.allowAndSave`, `.deny` (contract tests `permissions.test.ts`, 2.4.1–2.4.3).

**Acceptance criteria**

- AC-1 Given a shell request `npm test`, then the card shows "shell", the command, and the three buttons plus the save option.
- AC-2 Given "Allow for this session" on `npm test`, when the agent asks for `npm test` again in that session, then it is allowed without a card and a note is shown; in another session it is asked again.
- AC-3 Given "Allow always and save for this project", then `GET /api/permission/saved` lists the approval and `opencode.json` is unchanged.

## SPEC-PERM-03 No automatic grants by default

**Traces:** FR-PERM-03

The broker answers a request without the user only in these cases:

1. A session grant matches (SPEC-PERM-02), and the request is not an edit request while the review mode is "per change" (grants never answer held edits, FR-PERM-09).
2. The session's approval mode is "unattended" and the request is not an edit request held for review (SPEC-PERM-04).

Everything else waits for the user. OpenCode's own allow rules and saved approvals are OpenCode's decision and never reach the broker: a request they allow sends no `permission.asked` (2.4.1–2.4.3, `probes-permissions` "SPEC-PERM-02 AC-3, SPEC-PERM-08: `always` saves ..."). A session grant uses OpenCode's wildcard or a stricter one (SPEC-PERM-02). A request that arrives while the extension is disconnected simply waits (fail-safe).

**Acceptance criteria**

- AC-1 Given approval mode "as configured", no grants, and a config rule `shell: ask`, when the agent runs a command, then the extension shows a card and sends no reply until the user acts.

## SPEC-PERM-04 Approval modes

**Traces:** FR-PERM-05, FR-PERM-07, FR-PERM-09

- **"As configured"** (default): the extension adds no rules for non-edit actions. Every request OpenCode asks about is shown.
- **"Unattended":** the broker replies `once` to every request of the session that OpenCode asks about, immediately and one by one, except edit requests held for review in "per change" (FR-PERM-09: those are always asked, regardless of the approval mode). It never replies `always`, never adds allow rules to the session or to OpenCode, and so never overrides deny rules (FR-PERM-07). Each auto-approval is shown in the stream as "Approved automatically (unattended): <tool> <target>" and logged at info level with tool name and request ID only; the target is logged only at trace level while debug logging (NFR-REL-05) is on (SPEC-PLAT-04).
- Forms and questions are never answered automatically in either mode; they notify the user (SPEC-PERM-07).
- **Visible marking (FR-PERM-07):** while unattended, the chat editor header shows an "Unattended" badge in warning color, the Sessions view row shows an "unattended" icon, and the Status Bar tooltip lists the session as unattended.
- Child sessions inherit the approval mode (SPEC-CHG-11).
- Switching mode applies to the next request; switching to "unattended" also answers currently pending non-edit requests of that session `once` after a confirmation ("Approve 2 pending requests now?").
- Extension point FR-PERM-12 (Should): a third mode "ask always" that requires the optional companion plugin; the picker shows it only when the plugin reports itself (`GET /api/plugin`).
- **How v0.3.0 builds it** (`src/permissions/modes.ts`, `unattended.ts`, `broker.ts`; #81):
  - The mode is `Session.metadata["vscodeExt.modes"].approval`, `"asConfigured"` or `"unattended"`; no metadata, another value or another key is "as configured", so a new session starts as configured and the mode is never a default for new sessions. It is per session and survives a reload (FR-CHG-17.3; contract test `unattended.test.ts`). Writes are read, modify, write of the whole object, every other key kept (`vscodeExt.grants`, other clients' keys), one write per session at a time (SPEC-CHG-11).
  - Going unattended holds only once OpenCode has the mode (its `session.metadata.updated`, or the snapshot of a resync): the extension never approves on a mode it only meant to write. Going back to "as configured" holds at once, before the write; if the write fails the window keeps the session as configured until the user switches again or the window reloads (fail-safe), and the error says so.
  - Replies go one at a time, oldest request first, through the broker's `approveUnattended`, which checks the request as a card's Allow once does: a request answered elsewhere meanwhile (another client, the TUI, a card of this window) gets no second reply, a 404 is no error. The mode is checked again right before each reply, so a switch back stops the replies at once, also in the middle of a burst. A reply OpenCode refuses leaves the card and is not retried until the next resync; without a connection nothing is sent, and the resync after the reconnect starts over.
  - The confirmation counts the pending requests of the session and of the subagent sessions the switch makes unattended ("Approve 1 pending request now?", "Approve N pending requests now?"); Cancel keeps the mode. Requests that arrive while it is open are approved too once the user confirms. Edit requests are approved like any other until the review mode "per change" comes (SPEC-CHG-11, a later version); AC-3 applies then.
  - The note in the stream is "Approved automatically (unattended)" below the tool call (the call shows its tool and target); it is not said by the live region, a burst would flood it. The info log line names the tool and the request ID; the target is never logged, at no level (stricter than above).
  - No "needs your approval" notification for a request of an unattended session (SPEC-PERM-07): it is answered by itself. Its questions, failures and the end of its task still notify.
  - Marking: the header badge (SPEC-CHAT-02), the Sessions view row "Unattended · <time>" with "runs unattended" in its accessible name and tooltip (a tree item's description shows no codicon), and the Status Bar tooltip row "<status>, unattended", also while the session is idle (SPEC-SES-01, -03).
  - Children: see SPEC-CHG-11.
  - OpenCode 2.4.x has no `webfetch` tool: AC-2 is pinned with a `shell` deny rule next to `shell: ask` (contract test `unattended.test.ts`).

**Acceptance criteria**

- AC-1 Given "unattended", when the agent asks for three shell commands, then all three run without a card, each with a note in the stream.
- AC-2 Given "unattended" and a config rule `webfetch: deny`, then web fetches stay denied (no request reaches the extension).
- AC-3 Given "unattended" and review mode "per change", then edit requests still show a review card.

## SPEC-PERM-05 Questions and forms

**Traces:** FR-PERM-04

- On `form.created` (tool `question` or any other form source), the session's chat editor shows a form card in the pending area and in the stream position where it was asked.
- Field types (v2.4.x `Form` schema): `string` (text field, multi-line if marked; with `options` a single choice, plus a free text if `custom`), `number`, `integer` (numeric input with validation), `boolean` (checkbox), `multiselect` (checkboxes, plus a free text if `custom`; single choice if `maxItems = 1`), `external` (shows the field's description and a link if given; answered outside). `when` conditions hide or show fields live.
- **Questions (the `question` tool, 2.4.1–2.4.3):** one form titled "Questions" with `metadata: {kind: "question", tool: {messageID, id}}` (`id` is the tool call) and one field per question, keys `q0`, `q1`, ...: `title` = the question's header, `description` = the question, `options` = `{value, label, description}` per option (value = label), `custom: true`, no `required`. A question is a `string` field (single choice or own text); with `multiple: true` it is a `multiselect` field (`probes-permissions` "a question is a `string` field with its options and `custom: true`, with `multiple: true` a `multiselect` field; answered forms are settled (409)"). The other field types and `when` come only from other form sources (MCP elicitation), which the contract tests cannot produce with the mock LLM; they are covered by unit tests.
- "Submit" sends `POST /api/session/{sessionID}/form/{formID}/reply` with `{answer: {<key>: value}}` (204); OpenCode sends `form.replied` with the answer. "Dismiss" sends `DELETE /api/session/{sessionID}/form/{formID}?message=<optional reason>` (204); OpenCode sends `form.cancelled` `{id, sessionID}` without the reason; the form record (`GET .../form/{formID}`) then has `state: {status: "cancelled", message}`. With a reason the `question` call fails with `{type: "tool.execution", message: <reason>}`, the model gets it and the turn goes on; without one the call is declined (`aborted`, "The user dismissed this question") and the execution ends as `interrupted` with reason `shutdown`, as for a Deny without feedback (2.4.1–2.4.3, `probes-permissions` "a dismiss with a message: form.cancelled, the call fails with the message and the turn goes on" and "a dismiss without a message declines the call and ends the execution as interrupted").
- Validation errors from OpenCode are shown at the field: a wrong value type is 400 `{_tag: "FormInvalidAnswerError", id, message}` with the field key in the message ("Expected string for form field: q0", "Expected string array for form field: q1"), an unknown key "Unknown form field: <key>"; the form stays pending. A body without `answer` is 400 `InvalidRequestError`. For questions OpenCode accepts missing fields (the model gets "Unanswered") and values outside the options (2.4.1–2.4.3, `probes-permissions` "a wrong type or an unknown field is 400 FormInvalidAnswerError and the form stays pending; missing fields and values outside the options are accepted; an unknown form is 404").

**Acceptance criteria**

- AC-1 Given the agent asks a question with options A, B, C, then the card shows three choices; choosing B and Submit continues the agent with answer B.
- AC-2 Given a form with a boolean that shows a text field when checked, then the text field appears only when checked.

## SPEC-PERM-06 Review mode "per change" (broker side)

**Traces:** FR-CHG-21, FR-PERM-09

Goal: every edit-tool call waits for the user, without weakening any deny rule.

- **Rule construction:** when a session enters "per change" (and on agent switch, and for each new child session), the broker builds rules for action `edit` from the effective rules of the session's agent (`GET /api/agent` entry, field `permissions`: ordered `{action, resource, effect}` rules; 2.4.1–2.4.3, `probes-instance` "SPEC-PERM: /api/agent entries carry `permissions` without the rules of the user config"):
  1. `{action: "edit", resource: "*", effect: "ask"}` (covers the base `allow`);
  2. then each config and agent rule whose action is `edit` or `*`, in its original order, re-appended **with the action rewritten to `edit`**, `allow` changed to `ask`, `ask` and `deny` unchanged. Rules for other actions are never re-appended, so shell, web and other tools keep their configured effect (FR-PERM-05).
  Appended after the existing rules with last match wins, this yields min(original effect, ask) per resource for `edit` only: allow becomes ask, deny stays deny.
- The `GET /api/agent` entry does not contain the config-level rules (same test). The broker merges the `permissions` of the config documents that `GET /api/config` lists (lowest priority first) before the agent rules, in OpenCode's own order.
- The broker writes these rules with `PATCH /api/session/{sessionID}` `{permissions: <session rules without broker rules> + <broker rules>}`, and remembers which rules are its own (marker in `Session.metadata["vscodeExt.ruleCount"]`) so leaving "per change" restores the previous session rules exactly.
- **Child sessions:** a child inherits the parent's session rules, which were computed for the parent's agent and could turn a child agent's edit `deny` into `ask`. Therefore, on `session.created` with a `parentID` whose modes say "per change", the broker computes rules for the child's agent and patches the child at once, replacing the inherited broker rules. Until that patch is confirmed, the broker evaluates edit requests of the child client-side against the child agent's own rules and replies `reject` ("Edits are not allowed for this agent.") where they deny edit. Race: the child could run an edit before the patch lands [VERIFY timing in contract test]. Any edit-tool success in a "per change" session without a preceding held request is flagged in the change list as "Written without review" and the session shows "waiting for review" for it.
- **Saved approvals:** when a session enters "per change", the broker reads `GET /api/permission/saved`. IF saved approvals for `edit` exist, THEN the header shows a warning "Saved edit approvals bypass review" with "Show" and "Remove" (`DELETE /api/permission/saved`, after confirmation).
- **Answering:** never `always` for edit requests (SPEC-CHG-09). Exactly one card per request, so one decision per edit-tool call.
- Extension point FR-PERM-12 (Should): with the companion plugin, its `permission` `evaluate` hook replaces the rule construction and closes the child race.

**Acceptance criteria**

- AC-1 Given agent Plan (edit denied) in "per change", then edits stay denied and no review card appears.
- AC-2 Given agent Build (edit allowed) in "per change", then each `edit` call produces one review card and waits.
- AC-3 Given the session leaves "per change", then `GET /api/session/{sessionID}` shows the same `permissions` as before it entered.

## SPEC-PERM-07 Notifications

**Traces:** FR-PERM-08

- Events: task finished (SPEC-SUB-04), turn failed, and "needs input" (permission request, form, review hold, waiting for review after a task) of the session or one of its children.
- A Notification is shown IF the session's chat editor is not visible (`WebviewPanel.visible` false, or the window is not focused), and ALWAYS for unattended sessions.
- Text: "<session title>: finished", "... failed: <cause>", "... needs your approval", "... asks a question", "... waits for review". Action "Open" reveals the chat editor and focuses the pending card. One Notification per session at a time; a newer one replaces the older.
- Child sessions notify with the parent's title and the subagent name.

**Acceptance criteria**

- AC-1 Given the chat editor is in a background tab, when the task finishes, then a Notification "<title>: finished" with "Open" appears.
- AC-2 Given an unattended session whose chat editor is visible, when it finishes, then the Notification appears anyway.

**How v0.3.0 builds it** (`src/notify/signals.ts`, `taskEnd.ts`, `notifier.ts`; the first two are pure):

- `Notifier` watches the store (kinds `sessions`, `status`, `permissions`, `forms`, `flags`, `inbox`). `SignalDetector` turns the changes into signals: a **new** permission request ("needs your approval"), form ("asks a question"), or a `review` flag turned on ("waits for review"), in the session or one of its subagents; a turn that ended `failed` ("failed", the session's `time.idle` moved with the outcome `failed`); and a **finished** task (SPEC-SUB-04, below). What was pending when the extension first saw the store (the first snapshot after it started, or a store that already had sessions) is not news. A later resync (`StoreChange.reset`) signals only what is new: a failed turn only for a session that was `busy` or `retry` at the look before (the times of a snapshot are the server's, those of live events are not), and a resync never counts as the start of a new task.
- A task that ended is told as "finished" only if the root ran in it and its last turn `succeeded`, and no session of the tree waits for review: the root's last `time.idle` is not older than the task's start (so not after the instance ended mid-task, when the statuses go idle without an execution event and the outcome is still that of the turn before, nor when a message went straight to a subagent), a failed task has told so, a stopped one (outcome `interrupted`, or the `interrupted` flag) needs no word, and a review hold, also on a subagent, says so instead.
- The Notification is shown if the unattended flag is set on the session or one of its ancestors, or none of the chat editors of the session and its ancestors is visible (`WebviewPanel.visible`; the pending area of a root shows its subagents' requests, SPEC-SUB-03), or the window has no focus (`window.state.focused`). The unattended flag is `flags.unattended` of the store, set from the approval mode (`ApprovalModes`, #81). A permission request of a session with the flag gives no "needs your approval": unattended mode answers it (SPEC-PERM-04); its questions, failures and the end of its task notify as above.
- The text is the title of the root session (shortened to 60 characters, on one line, "Untitled session" without one) and for a subagent " (<agent>)" after it. Only the title and the kind: no prompt, tool output, form answer or failure cause (SPEC-PLAT-04; the specified "failed: <cause>" is not built, because the cause can carry such text), and the log has only the kind. A failure is an error message, a finished task an information message, the rest warnings. "Open" opens the root's chat editor with `target: 'pending'` for the kinds that need the user (see SPEC-SES-04), else with the default focus.
- One per session: signals of one root that arise in one store change collapse into the newest, and each signal is shown once. VS Code has no API to withdraw a Notification, so an older one that is still on screen stays until closed; its "Open" works. While a Notification of the same root and kind is pending (its promise stays pending until it is closed or clicked, also after the toast hid into the notification center), the next signal of that root and kind is dropped, so several requests of one step that arrive one by one show one toast. The suppression ends when its reason is over (no request, question or review hold is pending in the root's tree any more) or after 60 s, whichever comes first; other kinds are never suppressed by it, so a pending approval toast does not silence a later "finished", "failed" or question.
- More than three roots in one store change give one Notification "n sessions need you" whose action "Show Sessions" runs the Quick Pick (SPEC-SES-04), not one toast each. Only sessions in scope notify: those of the session root folder that are not archived, like the badge, the counts and the Quick Pick; subagents follow their root.
- Titles are shown inert: Notification messages read Markdown links, so the brackets and parentheses of a title become the full-width ones (`［ ］（ ）`), which look alike and make no link.
- The detector looks only at what changed: the sessions of `StoreChange.sessionIDs`, their roots and the roots with a task under way; a reset looks at everything. The children of every session are indexed once per look. The wait clock of the Quick Pick order, which reads who waits across all sessions, runs at most every 250 ms (SPEC-API-10) and fresh when the Quick Pick opens.

## SPEC-PERM-08 Answered elsewhere, withdrawn, several pending

**Traces:** FR-PERM-10, FR-PERM-11

- **Answered in another client:** on `permission.replied` (any reply, including `reject`; 2.4.x has no `permission.rejected`), `form.replied` or `form.cancelled` for a shown prompt, the card is removed and a short note "Answered in another client" (or "Withdrawn") stays in the stream. Requests missing after a resync are removed the same way (SPEC-API-05).
- **Late answers:** a reply to a permission request that is already answered (here or elsewhere, also by a cascade) or unknown is 404 `{_tag: "PermissionNotFoundError", requestID, message}`; an invalid `decision` is 400 `InvalidRequestError` (2.4.1–2.4.3, `probes-permissions` "SPEC-PERM-08: a reply to an answered or unknown request is 404 PermissionNotFoundError"). A reply or dismiss of a form that is already answered or dismissed is 409 `{_tag: "FormAlreadySettledError", id, message}`, of an unknown form 404 `FormNotFoundError` (same version range, `probes-permissions` "SPEC-PERM-05: questions as forms"). The card treats these as "Answered in another client", not as an error.
- **Several pending:** all pending cards of a session (and its children, SPEC-SUB-03) are shown in arrival order, each answerable on its own. The pending area shows a count when more than three are pending and scrolls.
- **Many pending (#98):** the pending requests of one session, one step (`source.messageID`) and one action are one card, at most `MAX_STEP` (1000) requests (more go on to the next card); a request alone, or one without a step, keeps its own card. The card shows the action, the count ("30 requests") and the targets in arrival order (the first 200, then "and N more"; patterns the same), and offers **Allow all (n)** instead of Allow once; a screen reader names it "Permission needed: 30 requests: read".
  - **Allow all** sends the IDs of the card's requests (`requests`, 1 to `MAX_STEP`); the host checks the message as any answer (at least one of them pending in the session tree of the chat editor, `src/chat/checks.ts`), and the broker (`replyAll`) replies `once` to each request that is still pending there, one after the other, on the route of the session that asked, each checked as a single reply. It never replies `always`. The pending ones must be one card (the same session, step and action), else nothing is sent ("The requests of this card changed"). Requests settled meanwhile (another client, withdrawn) are skipped without an error; a 404 counts as answered elsewhere. The first other failure stops it, and the result names how many requests were not answered ("2 of 30 requests were not answered. …"): the one that failed and those after it still pending, of those still pending at their turn (requests skipped as settled count for neither). A request whose step a deny from this window settles meanwhile is skipped too. The card waits ("Sending...") while any of its requests is queued or on its way. Logs name the decision and the request IDs, never a target.
  - **Save for this project** on a card is offered only if every request of it offers it (SPEC-PERM-02); it shows the patterns of all of them, each once, and replies `always` to each still pending request the same way. The host enforces the same rule: it refuses `always`, for a list of requests or for one, unless every pending request of that card (the same session, step and action) offers Save, so a crafted message that names only the savable ones of a card is refused. The broker remembers what it expects of the requests it answers, a reply or a cascade on its way and every request of an Allow all or Save that runs, whatever their number; it forgets only settled ones, beyond 2000 (2 × `MAX_STEP`). The requests the first `always` settles (OpenCode's cascade) are this window's answer: they get no note.
  - **Deny** of a card denies all of its requests (one `reject` with the confirmed step). It asks first only when the step has pending requests of another action too; the confirmation lists the card ("30 requests: read") and those requests per action ("2 requests: shell", or the request itself when it is the only one of its action). A step of more than `MAX_STEP` pending requests cannot be denied at once (the host takes at most `MAX_STEP` confirmed IDs): Deny sends nothing and the chat editor says so, "More than 1000 requests of this step are waiting: they cannot be denied at once. Use Stop to end the turn."
  - **Layout:** the pending area is at most 16 lines high and gives way to the input box in a short window (the input area is a column in the page's last grid row, `minmax(0, auto)`, in which only the pending area shrinks, and the input box grows to at most 30% of the window's height); its count stays above the scrolling cards. In a window too short for even that, the cards keep 2 lines, the area 3, and the whole area scrolls: nothing of it is ever under the input box. A list of targets, patterns or step requests scrolls after 5 lines inside its card and is then one tab stop (axe `scrollable-region-focusable`), so a card stays lower than the area. A card that gets the focus (`opencode.pending.focusNext`, or the card after one that went) is scrolled into view. The E2E test checks at 800×1000 and 800×600 that no card or button is under the input box, for 0, 1, 3, 4, 30 and 1000 requests, a card of 500 targets, very long targets, and steps, tools and subagents mixed; and at 800×350 and 800×600 with a draft of 10 lines, a question and two cards, that the count, Stop, every button and feedback field, and each focused card, brought into view, are inside the area, above the input box and not covered (`tests/e2e/chat.spec.ts`).
  - **Keyboard and announcements:** `opencode.pending.allowOnce` on a focused card of several is its Allow all. A new card is announced at once; a card that grows is announced again with its count once no request has joined it for a second (not on every request); more than three cards at once are announced as "N requests are waiting".
  - Contract tests (`permissions.test.ts`, 2.4.1–2.4.3): Allow all of the reads of one step, with one answered in another client meanwhile; a step of reads and a shell command as two cards; Save for this project of a card of shell commands.
- **Deny cascade:** before sending `reject` (from a permission card or a review card's Reject, SPEC-CHG-09), the broker checks for other pending requests with the same assistant message ID (`source.messageID` in `permission.asked`; requests of one step share it, 2.4.1–2.4.3, `probes-session` "SPEC-PERM: a rejected permission is a permission.replied event with reply reject; no permission.rejected"). IF there are any, THEN the Deny button turns into an inline confirmation: "Denying also rejects 2 other pending requests of this step: <targets>." with "Deny all 3" and "Cancel". Feedback text entered on the card is sent as `message`.
  - What OpenCode does (2.4.1–2.4.3, `probes-permissions` "SPEC-PERM-08: a reject without a message rejects every pending request of the step, ..." and "... with a message ..."): one `reject` settles every pending request of the step: a `permission.replied` with reply `reject` for the answered request, then one per other request of the step, in that order; requests of other sessions stay pending. With a `message`, each call fails with `permission.rejected` and that message, and the turn goes on; without one, each call is declined (`aborted`) and the execution ends `interrupted` with reason `shutdown`. A later reply to a cascaded request is 404.
- **Child sessions:** the reject cascade stays in the session that asked: a deny of a parent's request leaves a pending request of its subagent pending (2.4.1–2.4.3, `permissions` "SPEC-SUB-03: a subagent's request is answered from its parent's chat editor, on the subagent's route; a deny of the parent's step does not reach it"). The confirmation counts the requests of the asking session's step only.
- **How v0.3.0 builds it** (#79): the confirmation reads "Deny all N requests of this step?" with the list, "Deny all N" and "Cancel"; the webview sends the IDs of the confirmed requests, and the host refuses the deny unless they are exactly the step. A 404 counts as "Answered in another client". The note sits below the tool call that asked (`source.id`), client-only, and survives a resync; the requests a deny or reply of this window settles get none, also when they are withdrawn before their event. A card stays "Sending..." until its request is settled. While a request is pending, its tool call says "Waiting for you" with the bell instead of "Running" (#94), also a subagent's call in the chat editor of the subagent; it is "Running" again after Allow once, and ends as the call ends after a deny; a withdrawn request or one answered elsewhere leaves only its note. The latest note of a subagent's requests also shows on its parent's `subagent` row, as the subagent's history is not in the parent's chat editor.
- **Always cascade:** after a `always` reply, requests that OpenCode settles as a consequence disappear with the note "Allowed by your saved approval". OpenCode sends `permission.replied` with reply `always` for the answered request, then one with reply `always` for each pending request of the project that the saved patterns now cover, also in other sessions; the others stay pending (2.4.1–2.4.3, `probes-permissions` "SPEC-PERM-02 AC-3, SPEC-PERM-08: `always` saves ..."). The event does not say which requests the cascade settled, and the settled requests of other sessions get the note too.

**Acceptance criteria**

- AC-1 Given a permission card, when the TUI connected to the same instance answers it, then the card disappears within 1 s.
- AC-2 Given two pending requests of the same step, when the user clicks Deny on one, then the confirmation names the other before anything is sent.
