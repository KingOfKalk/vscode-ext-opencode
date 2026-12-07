---
title: "Spec: Sessions view, Status Bar and commands"
doc_type: spec
spec_id: SPEC-SES
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-03
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [FR-SES-01, FR-SES-02, FR-SES-06, FR-SES-08, FR-SES-09, FR-SES-11, FR-UI-01, FR-UI-06, FR-UI-08, FR-UI-09, FR-UI-10, FR-UI-11, FR-PERM-02, FR-CON-04, FR-SUB-05]
extension_points: [FR-SES-03, FR-SES-07, FR-UI-05, FR-UI-07]
relates_to: [overview.md, api-client-state.md, subagents.md, state-machines.md]
---

# Spec: Sessions view, Status Bar and commands

The welcome content of the Sessions view and the states of the Status Bar item as the code builds them, with what the user sees in each: [state-machines.md](state-machines.md#16-sessions-view-welcome-content).

## SPEC-SES-01 View container and Sessions view

**Traces:** FR-UI-06, FR-SES-08, FR-SES-01, FR-SUB-05

- `contributes.viewsContainers.activitybar`: id `opencode`, title "OpenCode", icon `media/opencode.svg` (monochrome, theme-able): the letters "OC" drawn as stroked shapes (no text, no font) on the 24x24 grid of the codicons, 1.5 px stroke, `currentColor`, without a box so the letters stay legible at 16 px. It opens in the Primary Sidebar. The extension's own icon (`icon` in `package.json`, shown in the Extensions view) is `media/icon.png`, 128x128, the same letters in white on a rounded square in a mid-tone slate blue (`#4a5a78`) that reads on light and dark backgrounds; `media/icon.svg` is its source and `scripts/render-icons.sh` renders the PNG with the Chromium of the Playwright container (and the status bar icon font, below) (`--preview <out.png>` draws both icons at several sizes on light and dark backgrounds).
- `contributes.views.opencode`: `opencode.sessions` "Sessions" (`TreeView`).
- **Content:** root sessions of the workspace folder in use (SPEC-INST-12), sorted: working and waiting sessions first, then all others by last activity (`time.updated`) descending. Child sessions appear as children of their parent (FR-SUB-05, SPEC-SUB-02), sorted by start time.
- **Row:** label = title; description = relative time of last activity ("5 min ago", localized); icon = display status (SPEC-API-06) with a distinct codicon and color per status; tooltip (Markdown) = title, status, last activity (absolute), model, agent, modes, folder.
- **Status icons:** idle `circle-outline`, working `sync~spin`, waiting for permission `shield`, waiting for answer `question`, waiting for review `diff`, done `check`, cancelled `circle-slash`, interrupted `debug-disconnect`, error `error`. An unattended session adds the `eye-closed` icon as a decoration in the tooltip and description prefix.
- `TreeView.description` shows the folder name in multi-root workspaces.
- Welcome content (`viewsWelcome`) for: untrusted workspace (SPEC-INST-10), OpenCode not found or too old (SPEC-INST-01), no provider usable (SPEC-CFG-09), no sessions yet ("Start a session" button).
- Row click opens the chat editor (SPEC-CHAT-01) and keeps the focus in the list, like the Explorer: arrow keys, F2 and Delete go on working (v0.4.0, #201). Enter and a double click open it with the focus in its input box.
- **How v0.2.0 builds it** (`src/ui/sessionRows.ts`, `sessionsWelcome.ts`, `sessionsView.ts`; the rows come from `SessionStore`, no second state source):
  - Only root sessions of the session root folder are listed, archived ones not; a record without a folder is listed. Child sessions follow in v0.6.0 (SPEC-SUB-02).
  - The view refreshes from store changes of kind `sessions`, `status`, `permissions`, `forms` and `flags` at most every 250 ms (SPEC-API-10), and once a minute while visible so relative times move on.
  - The tooltip is plain Markdown without trusted commands; outside text (title, paths) is escaped. The accessible label is "title, status in words, last activity". A tree description cannot show a codicon: an unattended session (SPEC-PERM-04) has the tooltip line "Runs unattended", the description "Unattended · <time>" and the accessible label "title, status, runs unattended, last activity" (v0.3.0, #81).
  - The view becoming visible starts the instance (SPEC-INST-02 AC-2); with a trusted workspace granted later it starts again without a reload (SPEC-INST-10 AC-2). Neither shows a Notification for a state the welcome content already explains; a new failure shows its own.
  - The welcome content is chosen by the context key `opencode.sessions.welcome`: `untrusted`, `notFound`, `tooOld`, `unusable` (the binary exists but its version could not be read, or its path is unsafe: same fix actions), `disconnected`, `connecting`, `noProvider`, `empty` (none with rows). `viewsWelcome` shows only while the tree is empty, so a failure reason, a missing provider above existing rows and "no folder is open" (SPEC-INST-12 AC-1) are also set as `TreeView.message`.
  - **Focus (v0.4.0, #201):** VS Code runs a row's command on a click and on Enter and says which in no way, and it has no double click event. The row's command is `opencode.session.open` with `{id, click: true}`; the command opens the chat editor with the target `keep` (`OpenTarget`): `createWebviewPanel` with `preserveFocus: true`, or `reveal(undefined, true)` for an open one, and no `focusInput` for the webview, so the focus stays in the list. A second click on the same row within 500 ms (`DOUBLE_CLICK_MS`, a clock the tests set) is a double click: it opens with the focus in the input box, and the count starts over. Enter is an own keybinding of the view (`focusedView == opencode.sessions && listFocus && !inputFocus`) that runs `opencode.session.open` with `{selected: true, focus: true}`: it wins over the list's own Enter, opens the selected row (nothing, if none is selected) with the focus in the input box, so no click is involved. A session ID, the Command Palette, the Status Bar Quick Pick, a new session and the Notifications use no `click` and focus the input box (SPEC-SES-02 AC-1, SPEC-SES-04, SPEC-PERM-07).
  - Row click runs `opencode.session.open` with the session ID, which calls the `SessionOpeners` seam (`host.openers`); the chat editor registers its opener there (SPEC-CHAT-01). Without one nothing opens.
  - **The view follows the active chat editor,** like the Explorer follows the active file: when a chat editor becomes active, `ChatEditors.onDidChangeActiveSession` reports its session and the view runs `TreeView.reveal(row, {select: true, focus: false, expand: false})`. Focus stays in the editor and the view scrolls only if the row is out of sight. `reveal` needs `getParent`; every row is a root session, so it returns `undefined` (child sessions: SPEC-SUB-02). Selecting this way runs no row command, so no chat editor opens or activates again; a row that is selected already is left alone.
  - No chat editor active (another kind of editor): the selection stays. **A hidden view** selects nothing but remembers the last active session; when the view becomes visible (`onDidChangeVisibility`) that session is selected, like the Explorer shows the active file when it appears. A session that is not in the tree yet (just created) is selected once it appears in a refresh, and only then: later refreshes never take back a selection the user made. A session that is gone from the tree (deleted meanwhile) is not selected, without an error, and the selection stays.
  - **Choosing a session from a list** (the Status Bar Quick Pick, `opencode.session.open` with or without an ID, a row click) opens its chat editor and then calls `SessionsView.reveal(sessionID)`, which selects the row the same way, also when that chat editor was the active one already (no change of the active session fires then, so a selection made elsewhere in the list would stay). Nothing opened (no chat editor registered): nothing is selected. The reveal never takes focus and never runs the row's command, so a click on a row cannot loop.
  - **A subagent session** (active chat editor or chosen from a list) selects the row of its root session: only root rows exist, `getParent` returns `undefined` (child sessions: SPEC-SUB-02).
  - Cases: no sessions or one session; 30 or 500 sessions with the chosen one out of sight (`reveal` scrolls only as needed); a refresh between the choice and the reveal keeps the pending selection.

**Acceptance criteria**

- AC-1 Given sessions A (idle, 1 h ago), B (working), C (idle, 5 min ago), then the order is B, C, A.
- AC-2 Each row shows title and time of last activity; the status icon has an accessible label.
- AC-3 Given chat editors for A and B and the Sessions view visible, when the user switches from the tab of A to the tab of B, then the row of B is selected and the focus stays in the editor.
- AC-4 Given the chat editor of B is the active one and the user selected the row of A, when the user chooses B from the Status Bar Quick Pick, then the row of B is selected and the focus does not move into the Sessions view.
- AC-5 Given the Sessions view is hidden and the user chooses B from the Status Bar Quick Pick, when the view is shown, then the row of B is selected.
- AC-6 Given the active chat editor belongs to a subagent session, then the row of its root session is selected.
- AC-7 Given sessions A and B and the Sessions view has the focus, when the user clicks the row of B, then the chat editor of B shows, the focus stays in the list, and arrow keys, F2 and Delete act on the list (on the row of B: it is selected).
- AC-8 Given the focus is in the Sessions view with the row of B selected, when the user presses Enter or double-clicks the row, then the chat editor of B has the focus in its input box. Opening from the Command Palette, the Status Bar, a new session or a Notification focuses the input box too.
- AC-9 Given 0, 1 or 200 sessions, a hidden Sessions view, or a session with child sessions (only its root row exists), then the click keeps the focus in the list where a row exists; Enter without a selection opens nothing.

## SPEC-SES-02 Session actions

**Traces:** FR-SES-02, FR-SES-11, FR-SES-06, FR-SES-09

| Action | Where | OpenCode call |
| --- | --- | --- |
| New session | Sessions view title bar (`view/title`, `+` icon), command `opencode.session.new`, `/new` | `POST /api/session` `{location: {directory}, agent?, model?}` then open the chat editor |
| Open | row click (the focus stays in the list), Enter and double click on a row (the focus goes to the input box), command `opencode.session.open` (Quick Pick) | none |
| Rename | row context menu, F2 in the view, the `...` menu of the chat editor, `/rename` in a chat editor (SPEC-CHAT-08), `opencode.session.rename` | `PATCH /api/session/{sessionID}` `{title}` |
| Delete | row context menu, Delete key in the view, the `...` menu of the chat editor, `opencode.session.delete` | `DELETE /api/session/{sessionID}` after confirmation |
| Compact | row context menu, the `...` menu of the chat editor, `opencode.session.compact`, `/compact` | `POST /api/session/{sessionID}/compact` |
| Saved approvals | the `...` menu of the chat editor (v0.4.0, #178), `opencode.approvals.show` (SPEC-PERM-09) | `GET /api/permission/saved` (nothing while not connected) |

- **Delete confirmation (FR-SES-11):** a modal warning "Delete session "<title>"? Its messages and child sessions are deleted too. Files are not changed." with "Delete" and "Cancel". Open chat editors of the session and its children close after deletion.
- **While the session works (v0.4.0, #171, decision 7.2):** that Delete and Compact are disabled is no OpenCode rule (the probes below). Delete asks "Stop and Delete": the extension stops the session and its subagents first (SPEC-SUB-05), then deletes, so the stop is its own, visible and complete, although one `DELETE` would interrupt them too. A Compact of a working session is accepted by OpenCode and held until the turn ended, so the extension refuses it ("OpenCode is still working on this session. Wait for it or stop it."); the menu entry carries the hint "Not while the session works".
- **What OpenCode does (v0.4.0 probe P7, #163; 2.4.1–2.4.3, `probes-session` "SPEC-SES-02 (P7): rename, delete and compact", five tests):**
  - **Rename** (`PATCH` `{title}`): any string is stored as sent and `session.renamed` carries it whole: one character, only spaces, control characters (NUL, BEL, newline, tab, ESC), astral characters, and 10,000 characters (also in `GET /api/session`). An empty string `""` and `null` are 204 and change nothing: the title stays and no event comes, so "clear the title" does not exist and an empty input must be refused by the client. A number is 400. A new session has no title until the first answer names it (`title` is absent, not empty). The client must trim, cut and escape: control characters and very long titles reach it unchanged.
  - **Delete while the session works:** 204. OpenCode interrupts the session and its working children (each gets `session.step.failed` and `session.execution.interrupted`, the model request is cut), then deletes them: `session.deleted` for the parent first, then the child. Afterwards `GET` of each is 404, `GET /api/session/active` is empty, and a second `DELETE` (or one of an unknown ID) is 404. So one `DELETE` is already "stop and delete", also for a tree, and the confirmation text is true for a working session too.
  - **Compact:** `POST .../compact` is 200 with the held item `{type: "compaction", delivery, payload: {}}` and starts an execution: `session.compaction.started` `{reason: "manual", inputID}`, deltas, then `session.compaction.ended`, or `session.compaction.failed` with `error {type, message}`: `compaction.unavailable` "Nothing to compact yet" at once on a session without messages (no model request), `compaction.failed` "Compaction summary did not match the required template" when the model's answer does not follow the summary template. While the session works it is accepted too (no `SessionBusyError`), held, and runs after the running turn in the same execution; a second compaction while one is held returns the same item (same `id`, the first one's `delivery`); a Stop leaves it held. The mock LLM can produce a summary in the template, so the success path is probed (`session.compaction.ended`); what a real compaction does to the context is not (it needs a real model; SPEC-CHAT-15 and the contract tests of the usage events cover the numbers).
- Extension points: FR-SES-03 fork (Should) adds "Fork from here" on user messages (`POST .../fork {before}`); FR-SES-07 export/import (Could) uses the experimental routes.

**Acceptance criteria**

- AC-1 Given the user clicks `+` in the Sessions view title bar, then a new session is created and its chat editor opens with focus in the input.
- AC-2 Given the user deletes a session, then a modal asks first; "Cancel" keeps it.
- AC-3 Given a long session, when the user runs Compact, then the chat editor shows compaction progress and the context fill drops afterwards.
- AC-4 Given the user runs Rename, then an input box shows the current title selected; Enter sends the cleaned title, Escape changes nothing. An empty title (also one of only spaces or control characters) and one over 200 characters are refused as typed, with the reason under the input.
- AC-5 Given a session with 0, 1 or n child sessions, when the user deletes it, then the modal names its title and the number of child sessions, and after "Delete" the session, its children and the chat editors of all of them are gone.
- AC-6 Given a session that works, when the user chooses Delete, then the modal says it is stopped first and offers "Stop and Delete"; the session is stopped with its subagents, then deleted.
- AC-7 Given a session that works, when the user runs Compact, then nothing is sent and a warning says to wait or stop.
- AC-8 Given a session with a 10,000-character title (set in the TUI), then Rename shows it as one line, and the modal and the Notification show it cut after 80 characters.
- AC-9 Given a chat editor whose focus is in the page but not in its text box (on a button, say), when the user presses F2 or Delete (mac: Cmd+Backspace), then the rename input or the delete confirmation of that chat's session opens (issue 202). With the focus in a field or an open list of the page (the text box, a field of a form card, the feedback of a Deny, the list of a picker) F2, Delete and Backspace never reach the session (Delete and Backspace edit the text); in a context chip Delete removes the chip only; with the focus outside the chat editor (the Side Bar, the Panel, another webview) while it is the active editor, they do nothing to its session.

**How v0.4.0 builds it** (`src/sessions/manage.ts`, `manageCommands.ts`, `src/chat/actions.ts`):

- **Commands:** `opencode.session.rename`, `.delete`, `.compact` (SPEC-SES-06) take a session ID (the chat editor), a row of the Sessions view (its context menu), `{selected: true}` (F2 and Delete in the view, mac: Cmd+Backspace) or nothing (also F2 and Delete in a chat editor outside its fields and lists, issue 202): then the active chat editor's session, else a Quick Pick of the sessions ("There are no sessions yet." for none). A session that is gone says "This session was deleted."
- **The `...` button:** the header of the chat editor has a button `chat.session-actions` ("Session actions") at its right edge, while the session is known. It posts the webview action `sessionActions` (still protocol 3: the string `sessionActions` and the fields `compacting` and `compaction` are optional, so an older host shows no button and an older webview ignores them), which runs `opencode.session.actions`: a Quick Pick of the entries of `SESSION_ACTIONS` (Rename, Compact, "Saved approvals...", Delete), each a command that takes the session ID. "Saved approvals..." (#178) runs `opencode.approvals.show` for the session (SPEC-PERM-09); it is never disabled, because the command works without a connection (it lists the session grants and says OpenCode is not connected), and it adds no wire field (protocol still 3). Another feature adds its entry to that array. Decision 7.1 asked for a menu at the button; a webview cannot draw above its own bounds and the extension keeps its pickers in the host, so the menu is a Quick Pick (no new focus trap, themed and accessible by default).
- **Rename:** `SessionManager.rename` cleans the title (one line: control characters, bidi marks and other format characters out, runs of white space one space, lone surrogates replaced), refuses an empty or over-200-character result, sends nothing for an unchanged title, and `PATCH`es otherwise. OpenCode answers 204 and changes nothing for `""` and `null` (probed), which would look like a success, so the check is the extension's. A title longer than 200 is possible in OpenCode (probed with 10,000 and 2,000,000 characters); the limit is a label's, not the API's. The store takes the new title from `session.updated`, also when the TUI renames.
- **Delete:** `SessionManager.delete` reads the session and its descendants first, stops a working tree (`ChatActionRunner.cancel`, which also stops the subagents), then `DELETE`s. OpenCode deletes the children too and publishes one `session.deleted` for each (probed: a tree of 30 children and a grandchild); a 404 (deleted in the TUI meanwhile) counts as done. The chat editors of the session and its children close (`ChatEditors.closeSessions`). One Delete per session at a time. `ApiClient.deleteSession` is never retried.
- **Compact:** `ChatActionRunner.compact` shares its compaction wait with "Compact and retry" (SPEC-CHAT-16). The command shows a progress Notification "Compacting "<title>"..." until the compaction ended; the store records `session.compaction.started` in `compacting(sessionID)` (cleared by `.ended`, `.failed`, the end of the execution and a deleted session), and the chat editor's activity row reads "Compacting..." (`ViewSession.compacting`). A failure says "The session was not compacted." with OpenCode's message. A session without messages fails within about a second (`compaction.unavailable`, probed; `tests/contract/session-manage.test.ts`), so the Notification never waits for it.
- **Title cleaning and cuts:** besides control and bidi characters, every other default-ignorable character is removed (the Hangul fillers such as U+3164 draw nothing: a title of only those is empty), except the joiners U+200C and U+200D and the variation selectors (U+FE00 to U+FE0F, U+E0100 to U+E01EF). A title is cut for a modal or a Notification between grapheme clusters where `Intl.Segmenter` is available (a letter with its accents or an emoji sequence stays whole); a single cluster longer than the cap is cut by code points.
- **Keys:** F2 and Delete work only while the list has the focus and no input is focused (`focusedView == opencode.sessions && listFocus && !inputFocus`), so typing in the view's filter box never opens the modal.
- **`/rename` (SPEC-CHAT-08, #222):** typed alone in a chat editor it runs `opencode.session.rename` for that chat's session (the input box above); `/rename <title>` calls `SessionManager.rename` with the rest of the line, so the cleaning, the limit of 200 characters, the refusal of an empty title, the unchanged-title rule and the messages are those of the input box's Rename, and the result shows in the chat instead of an error Notification. Allowed for a session that works and for a subagent's session, as the row menu and the `...` menu allow it.
- **Rename race:** the command sends nothing when the cleaned input equals the title the box opened with, so pressing Enter on an untouched title cannot undo a rename made in the TUI meanwhile.
- **Delete, details:** after the user confirms, the plan is read again; if the session began to work or its number of child sessions changed, the modal is asked once more with the new numbers. A Stop that fails is logged and the Delete goes on: OpenCode interrupts a working session by itself when it deletes it (probe P7, 204).
- **Compaction timeout:** the wait for a compaction ends after 10 minutes with its own outcome, "Compaction is taking long; it goes on in OpenCode." (not "not compacted": it may still end well; the activity row goes on saying "Compacting..." until it ends). One message or compaction at a time per session; a second one is told which of the two is under way ("A message to this session is already on its way." or "A compaction of this session is already on its way.").
- **Text from outside:** a session title in the progress Notification, and the message and type of an OpenCode error in a notification or the log, pass `notifyText` and `safeType` (`src/ui/safeText.ts`): no `[x](command:...)` link, no `$(icon)`, hidden characters as escapes, cut.
- **Announcements (SPEC-PLAT-03):** the polite announcer says "Compacting..." when a compaction starts and "Compacted." or "Not compacted." when it ends (`ViewSession.compacting`, `ViewSession.compaction`), also when the compaction is automatic or comes from the TUI; nothing for the state an editor opens with.
- **Limit:** the Sessions view and the store hold at most 20,000 sessions (100 pages of 200, `ApiClient.sessions`); with more, the number of child sessions in the Delete modal may be too low. OpenCode still deletes every child.
- **Log:** the actions log their kind and an error's type, never a title (SPEC-PLAT-04).
- **Tests:** `tests/contract/probes-session-manage.test.ts` (the probes above, on every tested OpenCode), `tests/contract/session-manage.test.ts` (the actions on a real instance: 0, 1 and 30 children, a working session, a TUI rename, a failing and a working compaction), `tests/unit/session-manage*.test.ts` (cleaning, 500 sessions in the Quick Pick, 10,000-character titles), `tests/webview/app.test.tsx` (the button, "Compacting...").

## SPEC-SES-03 Status Bar item

**Traces:** FR-UI-08, FR-UI-11, FR-CON-04, FR-PERM-02

- One `StatusBarItem`, alignment left, priority 100, always shown from `onStartupFinished` (SPEC-INST-02), also in untrusted workspaces, where it shows "restricted" with the trust action in the tooltip. Restricted mode is the user's own choice, not a failure, so it has no error colour (owner decision 2026-12-02).
- **Icon:** the product icon `opencode-icon`, contributed with `contributes.icons` (`default.fontPath` `./media/opencode.woff`, `fontCharacter` `\E001`; supported since VS Code 1.54, our minimum is 1.95): the "OC" glyph, drawn from the same shapes as `media/opencode.svg` but as a filled outline (`media/glyphs/opencode-icon.svg`; font glyphs cannot be strokes). `scripts/render-icons.sh` builds the font from it with fantasticon in the Node container. The glyph has side bearings like a codicon (about 2/16 of its width free on each side, the glyph spans x 3.75 to 20.25 of 24), so it does not touch the item next to it. Product icon themes may redefine it by ID.
- **Text:** `$(opencode-icon)   <connection>` plus counts when connected: `$(window) 3   $(sync) 1   $(bell) 2   $(organization) 1` = sessions with an open chat editor, sessions working, sessions waiting for the user (waiting for permission, answer or review), running subagents. Zero counts are hidden except the open-editor count. **Spacing (#146):** a Status Bar item can only be spaced with spaces, so there are three spaces after the icon and between the groups, and one between a group's icon and its number (`OC   ⧉ 2   ⟳ 1   🔔 1`); the connection words follow the icon after the same three spaces. Connection text: none when connected, "connecting", "disconnected", "error" otherwise (FR-CON-04); in an untrusted workspace "restricted" instead of "error".
- **Colors:** waiting count > 0 uses `statusBarItem.warningBackground`; the `error` state after an instance failure uses `statusBarItem.errorBackground`; restricted mode (`error` with the reason `untrusted`) has no background colour.
- **Tooltip (FR-UI-11):** Markdown table, one row per session with an open chat editor or a non-idle status: title, status, number of running subagents; plus connection state and OpenCode version. In `disconnected`, and in `error` after an instance failure, it contains the Retry link (`command:opencode.instance.retry`); in restricted mode it has the trust text and a "Manage Workspace Trust" link (`command:workbench.trust.manage`).
- **Accessibility:** `accessibilityInformation.label` spells the counts out ("OpenCode connected, 3 open, 1 working, 2 waiting for you, 1 subagent running"); restricted mode reads "OpenCode in restricted mode".

**Acceptance criteria**

- AC-1 Given 2 open chat editors, 1 working session, 1 session waiting for permission and 1 running subagent, then the item shows those four numbers and the tooltip lists the sessions.
- AC-3 Given a workspace in restricted mode, then the item shows "restricted" with no background colour, its tooltip offers "Manage Workspace Trust", and a failed instance still shows "error" on `statusBarItem.errorBackground`.
- AC-2 Given the connection drops, then the item text shows "connecting" within 1 s.

**How v0.3.0 builds it** (`src/ui/statusBar.ts`, `statusBarText.ts`, `sessionOverview.ts`):

- The counts come from the session store, for the sessions of the session root folder (SPEC-INST-12; archived roots out), root and child alike. "Open" is `SessionStore.openSessions()`; "working" counts root sessions with the server status `busy` or `retry` (a subagent is in the fourth count, not in this one); "waiting" counts sessions of any depth in a waiting display status (SPEC-API-06), the same number as the badge (SPEC-SES-05); "subagents" counts child sessions of any depth that are `busy` or `retry` (`runningChildren`, SPEC-SUB-04). A working session that waits for a permission counts as working and as waiting.
- The text is `$(opencode-icon)   $(window) 3   $(sync) 1   $(bell) 2   $(organization) 1`, only while connected. In the other connection states the text, the label and the colours are those of the connection alone (no counts, no warning colour), and the error and restricted rules stay as above. The warning background needs "connected" and waiting > 0.
- The tooltip table has the columns Session, Status and Subagents, one row per session (root or child) with an open chat editor, working, waiting or running unattended (its status reads "<status>, unattended", SPEC-PERM-04, #81), the waiting ones first, then the working ones, then the rest by last activity, at most ten rows and "and n more". A child's row is named "<parent title> (<agent>)", or "<parent title> (<own title>)" without an agent. Titles are escaped as Markdown and may not break the row.
- The item redraws at once on every connection change and at most every 250 ms on store changes of the kinds `sessions`, `status`, `permissions`, `forms` and `flags` (SPEC-API-10); a chat editor that opens or closes redraws it too (`ChatEditors.onDidChangeOpenSessions`).
- The label reads "OpenCode connected, 3 open, 1 working, 2 waiting for you, 1 subagent running": the open count always, the others when above zero.
- Clicking the item runs `opencode.session.quickPick` (SPEC-SES-04).

## SPEC-SES-04 Quick Pick of sessions

**Traces:** FR-UI-09

- Clicking the Status Bar item runs `opencode.session.quickPick`: a Quick Pick with all root and child sessions of the workspace, sessions waiting for the user first (oldest wait first), then working, then the rest by last activity. Items show status icon, title, subagent name for children, and relative time.
- Choosing an item opens its chat editor; for a waiting session it also focuses the pending card.

**Acceptance criteria**

- AC-1 Given one waiting session among five, when the user clicks the Status Bar item, then the waiting session is the first item, and Enter opens it with the pending card focused.

**How v0.3.0 builds it** (`pickEntries` in `sessionOverview.ts`, `quickPick` in `sessions/commands.ts`):

- The command is `opencode.session.quickPick` (title "Show Sessions"). The entries are the sessions of the session root folder, root and child (a child shows its own title, and its subagent name before the time in the description). Order: waiting first, the longest wait first (the extension records when it first saw each session waiting, `WaitClock`: the store has no time for a request), then working, then the rest, newest activity first within each group (ties by ID). The label has the status icon and the title (codicon syntax in a title is escaped), the description the relative time, the detail the status in words. No session: "There are no sessions yet." as an information message.
- Choosing an entry opens its chat editor through the `SessionOpeners` seam with `target: 'pending'` for a waiting session (the input box otherwise). `ChatEditors.focusPending` is the one hook for "focus what waits": it focuses the first permission card (a `focusNext` run with `first`, after `init` for a webview that is not ready yet), or the input box when no card waits (a question until #84).

## SPEC-SES-05 Activity Bar badge

**Traces:** FR-UI-10, FR-PERM-02

- `TreeView.badge` of `opencode.sessions` = `{value: n, tooltip: "n sessions waiting for you"}`, where n counts sessions (root and child) in a waiting status. VSCode shows it on the Activity Bar icon. `value: 0` removes the badge.

**Acceptance criteria**

- AC-1 Given a permission request arrives, then the badge shows 1 until it is answered.

**How v0.3.0 builds it** (`SessionsView.updateBadge`): the number is `waitingIDs` (`sessionOverview.ts`): sessions of the session root folder, root and child, in a waiting display status; a session with three requests counts once. The tooltip is "1 session waiting for you" or "n sessions waiting for you". It shows only while connected (like the counts of the Status Bar); with none, or without a connection, the badge is set to `undefined`, which removes it (the same as `value: 0`). It is updated with the throttled refresh of the view (SPEC-API-10) and only when the number changed. The contract test `SPEC-SES-05 AC-1` runs a real permission request, its answer and the task end.

## SPEC-SES-06 Commands and keybindings

**Traces:** FR-UI-01

- Every action of the views and chat editors is a contributed command with category "OpenCode". Webview buttons call the same commands through the `command` message (SPEC-CHAT), passing the session ID; when invoked from the Command Palette without an argument, commands act on the active chat editor or ask with a Quick Pick.
- Initial command set (ids `opencode.*`): `session.new`, `session.open`, `session.quickPick`, `session.rename`, `session.delete`, `session.compact`, `session.actions`, `session.selectModel`, `session.selectAgent`, `session.setApprovalMode`, `session.setReviewMode`, `chat.send`, `chat.cancel`, `chat.focusInput`, `chat.jumpToLatest`, `chat.revertToMessage`, `chat.undoRevert`, `chat.retry`, `chat.compactAndRetry`, `chat.continueInterrupted`, `chat.toggleBlock`, `chat.showAll`, `chat.copyCode`, `chat.copyDiagramSource`, `chat.toggleDiagramSource`, `changes.show`, `changes.openDiff`, `changes.accept`, `changes.discard`, `changes.toggleWholeFile`, `changes.openAll`, `changes.acceptAll`, `changes.discardAll`, `pending.focusNext`, `pending.allowOnce`, `pending.allowSession`, `pending.allowAndSave`, `pending.deny`, `pending.acceptChange`, `pending.rejectChange`, `pending.submitForm`, `pending.dismissForm`, `queue.edit`, `queue.remove`, `sendSelection`, `instructions.edit`, `instructions.showCombined`, `instructions.reset`, `instance.stop`, `instance.restart`, `instance.retry`, `logs.show`, `logs.showServer`, `showVersion`, `auth.login`, `guide.open`, `chat.close`.
- `showVersion` opens an information message with **Copy** (copies the line), e.g. `OpenCode extension 0.1.0 (build c593eff) · OpenCode server 2.4.3 · VS Code 1.95.0`. "(build …)" is the short SHA of the commit a CI build was made of: the Build job of `ci.yml` passes it to `scripts/package.mjs`, which writes `build.commit` into the packaged `package.json` (the source file stays without it); the artifact `vsix-<sha7>` has the same SHA. On a pull request it is the PR head commit, which GitHub builds merged with `main` as of the run. A release or local build has no build commit and no "(build …)". The server part is the version of the running server, else that of the last version check with "(not running)", else "OpenCode server not started". The activation log line names the build too.
- Default keybindings (all rebindable): `chat.send` Enter and `chat.cancel` Escape in the chat input; `sendSelection` Ctrl+Alt+O / Cmd+Alt+O in a text editor with a selection; `pending.focusNext` Ctrl+Alt+P / Cmd+Alt+P; `session.rename` F2 and `session.delete` Delete (Cmd+Backspace on macOS) while the Sessions view has the focus (v0.4.0, SPEC-SES-02). Final key choices are checked against VSCode defaults before release.
- A test enumerates every webview action and fails if it has no command (FR-UI-01).
- **How v0.2.0 builds it:** Enter and Escape apply under `activeWebviewPanelId == 'opencode.chat' && opencode.chat.inputFocused`; the webview reports the focus of its input and the host sets the context key for the active chat editor. Webview buttons may pass only the session ID, a block or message ID of that session, or the fixed arguments of the action (`WEBVIEW_ACTIONS`).
- FR-UI-03 is specified in SPEC-CHAT-19 (v0.4.0, #168): `sendSelection`, `sendToOpenCode` and `fixWithOpenCode` in the editor, Explorer and editor tab context menus and as a quick fix, `chat.addContext` and `chat.removeContext` for the chips of a chat editor. FR-UI-05 and FR-UI-07 (Could) add commands only.

**Acceptance criteria**

- AC-1 Given the Command Palette filtered by "OpenCode", then every action named above is listed, and each can be assigned a keybinding in the Keyboard Shortcuts editor.
