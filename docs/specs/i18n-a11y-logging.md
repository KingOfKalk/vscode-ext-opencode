---
title: "Spec: Localization, accessibility, logging and privacy"
doc_type: spec
spec_id: SPEC-PLAT
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-03
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [NFR-UX-01, NFR-UX-02, FR-UI-02, NFR-REL-02, NFR-REL-03, NFR-SEC-03, NFR-SEC-04]
extension_points: [NFR-REL-05, NFR-REL-06]
relates_to: [overview.md, chat-editor.md, state-machines.md]
---

# Spec: Localization, accessibility, logging and privacy

What the live regions announce on each change of a session's status: [state-machines.md](state-machines.md#8-session-display-status).

## SPEC-PLAT-01 Localization

**Traces:** NFR-UX-02, FR-UI-02

- Languages: English (source) and German. `package.nls.json` and `package.nls.de.json` for contributions (commands, settings, views); `l10n/bundle.l10n.json` and `l10n/bundle.l10n.de.json` for runtime strings via `vscode.l10n.t`.
- VSCode's display language decides (`env.language`); `de` and `de-*` use German, every other language English.
- Webview strings are resolved by the host and sent in `init` (SPEC-CHAT-17); the webview has no own language logic. Dates and numbers use `Intl` with the display language.
- **Counts in texts (#248):** a text that names a count has a singular and a plural form, each its own string with `{0}` in both bundles ("{0} line added" and "{0} lines added", "{0} Zeile hinzugefügt" and "{0} Zeilen hinzugefügt"), never "1 lines". One helper chooses, `plural(count, { one, other }, language)` in `src/plural.ts` (`Intl.PluralRules` of the language of the texts: German for `de` and `de-*`, English for every other display language, so French does not call 0 "one"): `one` for exactly 1, `other` for 0 ("0 Zeilen"), 2 and 1,000. In the extension host the two forms are written side by side, `one` first, with `vscode.env.language`: `plural(n, { one: t('{0} file', n), other: t('{0} files', n) }, vscode.env.language)`. For the chat editor `ChatStrings` carries the pair (`Plural`: `one`, `other`, both with `{0}`) and the webview writes it with `counted(strings.x, count, language, shown?)` (`src/webview/state.ts`; `shown` when the count is written otherwise: "999+", "12.6k", "1,000"). With two numbers ("{0} of {1} requests") the form follows the count the noun names, the second. Not a pair: a limit that is a constant above 1, a count shown only from a threshold, a branch that has the one case apart; those are listed with their reason in `ALWAYS_PLURAL` of `tests/unit/l10n.test.ts`, and the test fails for a new `{0} ...s` text that is neither. Tests: `tests/unit/plural.test.ts` (0, 1, 2 and 1,000 for every pair, English and German).
- Not translated: model output, OpenCode error messages (shown as received, with a translated lead-in), the model-facing client instructions.
- A test fails if a key exists in one bundle but not the other.
- A test fails if a key occurs twice in one file of either kind (a raw-text scan: `JSON.parse` keeps the last one and hides the rest).

**Acceptance criteria**

- AC-1 Given display language German, then commands, views, settings, Notifications and chat editor controls are German.
- AC-2 Given display language French, then all UI is English.

## SPEC-PLAT-02 Keyboard operation

**Traces:** NFR-UX-01.1, FR-UI-01

- Native parts (tree view, Quick Pick, Status Bar, Notifications, diff editors) are keyboard operable by VSCode.
- In the chat editor every control is reachable with Tab in visual order, operable with Enter or Space, and has a visible focus outline (`--vscode-focusBorder`), which a hover never replaces (issue #108). Popups (mentions, slash commands, pickers) use arrow keys, Enter and Escape, and return focus to the input.
- Shortcuts inside the chat editor are commands with `when` clauses (SPEC-SES-06), so users can rebind them. The history is a focusable region, outlined on keyboard focus only (`:focus-visible`), so a click into it shows no frame; Page Up and Page Down scroll it; `opencode.pending.focusNext` jumps to the next pending card.

**Acceptance criteria**

- AC-1 A keyboard-only test walks through: open session, type and send, expand a tool block, answer a permission card, open a diff, switch review mode, without a mouse. The chat editor part (issue #429) is the E2E test `tests/e2e/keyboard-walkthrough.spec.ts`; the native views (Sessions view, Status view, Quick Picks) are the Integration test `tests/integration/suite.ts` (see below).
- **How v1.0.0 builds it (#429, NFR-UX-01.1 and .2; `tests/e2e/keyboard.ts`, `tests/e2e/keyboard-walkthrough.spec.ts`, `tests/e2e/keyboard-sweep.spec.ts`, `tests/unit/guide-keys.test.ts`, `docs/user-guide.md` "Keyboard and screen readers"):** the E2E test drives the real chat page with the keyboard only (Tab, Shift+Tab, Enter, Space, Escape, arrow keys and the default keys of `package.json`; no mouse and no `click`). It types and sends, expands a tool block, answers a permission card with the key that jumps to it, answers a form, opens the changes panel, a row and its diff, switches the review mode in its list, opens the todo list, shows a diagram source and cancels with Escape and Stop. At every stop the focus is not on the page body, is drawn (`:focus-visible` with an outline; the input box draws its frame) and has an accessible name. The host side of a keybinding (key, command, `run` message) is emulated by the test from the manifest. A second test goes through every state of every E2E fixture: no `tabindex` above 0, every kind of control has a name, and the Tab key reaches every control and leaves the last one (no focus trap) in the last state of each fixture. Cases: a chat with 0 messages (the input has the focus), 1, and 1,000 (the focus on a button survives scrolling the virtualized history with Page Up, Home, Page Down and End), and 3 pending cards in a row (the key jumps from card to card, an answered card passes the focus to the next one, the last answer to the input). A product finding of the walkthrough: "Jump to latest" could go away while it had the focus (the history reached its end by the wheel, a key or growing content), which dropped the focus to the page; `src/webview/history.tsx` now moves it to the history then. The guide lists the default keys and the commands without a key; `tests/unit/guide-keys.test.ts` compares both tables with `package.json`, so a new key or command fails it until the guide names it.
- **How v1.0.0 builds it, the native views (#429, NFR-UX-01.1 and .2; `tests/integration/suite.ts`, `src/sessions/commands.ts`):** the Integration test drives a real VS Code with the keys' commands: a key is the command its keybinding runs, with the arguments of the installed manifest (Enter, F2 and Delete of the Sessions view), or the command VS Code binds the key to (`list.focusDown` is Down, `list.focusFirst` Home, `quickInput.accept` Enter in a Quick Pick, `workbench.action.closeQuickOpen` Escape, `workbench.action.quickOpen` the Command Palette). It sees which chat editor is in front, the tabs, the terminals, the log and whether a command still waits for the user, no tree and no Quick Pick. Sessions view: with 0 sessions Enter, F2 and Delete act on nothing and Open Session and Show Sessions say there is none; with 1 Home and Enter bring its chat editor to the front (the suite cannot see the focus inside a webview; that Enter puts it in the input box is a unit test), F2 opens the rename box and Escape keeps the title, Open Session lists it; with 3 Home, Down, Down and Enter bring the 3 chat editors to the front one by one, Up and End go back, Show Sessions from the Command Palette opens one with Enter and another with Down and Enter, F2, a new title (pasted) and Enter rename the row's session, and F2 on a row whose chat editor is closed opens it without the focus while the rename box stays open until Escape. With 1,000 (996 more made through OpenCode's API, as another client would) the new sessions show in the view and in Open Session, below the sessions that work or wait for the user, which rank first by design (SPEC-SES-01; the renamed session waits for its review): Enter on the first entry of Open Session brings the waiting session's chat editor to the front, Down and Enter open a new session, Home and Enter in the view bring the waiting session to the front again, End and Enter the oldest one, and End in Open Session reaches its last entry. Status view: with 3 MCP servers, one of them needing a login (the loopback HTTP fixture of the contract tests, every request 401), Refresh from the Command Palette reads them again and "Log In to MCP Server" opens the login terminal, which the test closes at once (no login); with 0 (phase 2 configures none) Home, Down and Enter on "No MCP servers are configured." open the user guide. Quick Picks: each command that shows one (`showQuickPick`, `createQuickPick`) is registered and in the Command Palette; with a chat editor in front, those with entries wait for a choice and close with Down and Escape (sessions, session actions, review and approval mode, models, agents, kinds of context), those with none say so and wait for nothing (saved approvals, saved edit approvals, running subagents), and End and Enter in Client Instructions open the combined text. The row labels: the tree items of the extension's own code (`sessionItem`, `statusItem`) on the real API read "<title>, <status>, last activity <time>" and "<name>, <state>" for 0, 1, 3 and 1,000 sessions in every status and a 5,000-character title, and for 0 MCP servers and every state. A product finding: in a tree view of an extension the arrow keys move only the focus, and VS Code tells the extension the selection, so Enter, F2 and Delete acted on the selected row, not on the one the user had moved to. They now run `list.select` (VS Code's own Enter: it selects the focused row and runs its command, which opens it like a click) and act on the row that names first: the ID of that row command, or the selection once it changed; both come as messages that may arrive after `list.select` returned, so reading the selection at once could give the old row. If neither comes within 500 ms (`SELECTION_WAIT_MS`; no row has the focus), the key acts on nothing (`focusedRow`). The key acts only once the row command's own open (it shows the chat editor without the focus) is done, so no late reveal lands after the key's open, the rename box or the Delete prompt. The row command counts as no click, however often it comes, so Enter and then F2 on one row are no double click (which would move the focus to the input box and close the rename box). Delete checks that the focused row is a main session and does nothing on a subagent's row (SPEC-SES-01 AC-10, decision 8); the context key of the selected row it used before is gone, as the selected row need not be the focused one. A row whose chat editor is closed gets it opened by `list.select`, also for Delete; the tab stays when the user cancels the confirmation. A second one: a group of the Status view drawn first without rows (before OpenCode is connected) stayed closed once it had rows, as VS Code keeps the state of an ID it knows, so Down skipped "No MCP servers are configured."; such a group now has another ID (`statusItem`). What the test cannot drive stays on the release checklist: a modal dialog (the confirmation of Delete), a context menu (the rows' menus, "Log In to MCP Server" with Shift+F10), Tab between the parts of a view (the welcome buttons, the view's title buttons) and a screen reader.
- **How v1.0.0 builds it, a Quick Pick right after Enter (#457, NFR-UX-01.1; `src/webview/host-focus.ts`):** Open Session or F2 pressed right after Enter on a row closed by itself when the row's chat editor loaded its page meanwhile (it was hidden or new): the page put the focus in its input box once loaded and took it from the Quick Pick or the rename box, which VS Code closes when they lose the focus. The Integration test waited 300 ms after each Enter, which hid it on Linux; on macOS the page loaded later. The page now takes the focus the host asks for only while it has the focus, otherwise once the focus comes to it (SPEC-SES-01, "A late focus takes nothing"). Repeated presses of Focus Next Pending Request (Ctrl+Alt+P) that arrive before the page has the focus count as one move: a newer request replaces the one that waits. The Integration test no longer waits after Enter and opens Open Session and F2 at once: with 1 session (its chat editor closed, so Enter opens a new one), with 3 (Home and End in turn, 4 times each) and with 1,000; with 1,000 it also creates 6 sessions while Open Session and 6 while the rename box is open, and both stay open while the view redraws. The retry of Open Session that #456 added is gone.

## SPEC-PLAT-03 Accessible names and announcements

**Traces:** NFR-UX-01.2, NFR-UX-01.3

- Every button, picker, chip and card has an accessible name (`aria-label` from the l10n bundle); icons alone never carry meaning. Status icons have text alternatives.
- Semantic structure: the history is a `role="log"` list of `article` elements (one per message) with headings for user and agent turns; tool blocks are disclosure buttons (`aria-expanded`).
- **Announcements:** a polite live region announces "OpenCode is answering", the end of an answer with a short summary ("Answer finished, 2 files changed"), a failed answer ("The answer failed"), a stopped one ("The answer was stopped"), and "Stopping..." once per Stop (SPEC-CHAT-07). An assertive live region announces new pending requests ("Permission needed: shell npm test"). Streaming deltas are not announced token by token. With `vscode-using-screen-reader` on the body, the finished answer text is announced once.
- Native views set `accessibilityInformation` (Status Bar, SPEC-SES-03) and tree item labels with the status in words.
- Motion: with `vscode-reduce-motion`, spinners and auto-scroll animations are off.

**Acceptance criteria**

- AC-1 An automated axe check of the chat editor (rendered fixture sessions and the states of their buttons, in Dark Modern, Light Modern, Dark High Contrast and Light High Contrast; SPEC-DIST-05, check `E2E`) reports no critical or serious violations (decision of 2026-12-03). Findings left for a decision would be listed in `tests/e2e/known-axe.ts` (none since issue #99); a new one fails the check, and so does contrast axe cannot decide: an element partly out of view is checked again in view, anything else needs a decision there. Focus rings of buttons reach 3:1 to the background next to them, hovered too, but those listed there for a decision (Dark Modern's focus border next to the input box and the error background, and on Copy hovered and focused). Icons, which axe does not check, reach 3:1 to their background (WCAG 1.4.11), measured by the same check (issue #108). In the high contrast themes every button that is not disabled or inert shows a visible hover (SPEC-CHAT-17).
- AC-2 With a screen reader (VoiceOver on macOS, owner decision; release checklist), a new permission request is announced without moving focus.
- **How v1.0.0 builds it (#429, NFR-UX-01.3; `tests/webview/announcements.test.tsx`, `tests/e2e/keyboard-walkthrough.spec.ts`):** the two live regions are tested for permissions, forms (questions) and held changes, in the main session and in a subagent editor, with 0, 1, 3 to 4 and 1,000 waiting requests (a new card is said at once, at most 3 new ones are joined, more are counted, one card of 1,000 requests names the number), and for the polite region with no text, one answer (said once with a screen reader), 1,000 deltas (nothing said, one element) and a restored session of 1,000 messages (nothing said). The E2E walkthrough checks that a new permission card is announced without the focus leaving the input. Reading with a real screen reader stays a release checklist item.

## SPEC-PLAT-04 Extension log channel

**Traces:** NFR-REL-02, NFR-REL-03

- `window.createOutputChannel("OpenCode", {log: true})` gives a `LogOutputChannel` that follows VSCode's log level for the extension (Developer: Set Log Level) with trace, debug, info, warning, error.
- Logged: instance lifecycle, API calls (method, route, status, duration) at debug, events by type at trace, errors with stack at error.
- A redaction helper removes the password and any value of keys named like `key`, `token`, `secret`, `password`, `authorization`, `cookie` (also with spaces round `=` or `:`, and whole quoted values) before writing a line, plus the user info of a URL (`https://user:password@host`), cookie headers, the OAuth `code` of a query, credentials of an auth scheme (`Basic`, `Bearer`) and provider and forge tokens by their prefixes (`sk-`, `xai-`, `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`, `glpat-`, `AIza`, AWS `AKIA` and `ASIA` key IDs). Every pattern runs in linear time on a long line (issue #447; `tests/unit/log.test.ts`).
- A redaction helper removes the password and any value of keys named like `key`, `token`, `secret`, `password`, `authorization` before writing a line.
- Commands `opencode.logs.show` and `opencode.logs.showServer` (SPEC-INST-13).
- The dev build (SPEC-DIST-06) writes IDs, statuses, counts, types and sizes only, through an allowlist: its protocol log and its store dump never contain a prompt, an answer, a tool's input or output, a target, a title, a path or an error message.
- Extension points: NFR-REL-05 (Should; `opencode.debugLog.enabled` logs full traffic with a visible warning in the Status Bar) is not planned (owner decision 2026-12-02, roadmap #12); NFR-REL-06 (Should) "Collect bug report" bundles logs and versions with redaction; it is deferred after v1.0.0 (#431, owner decision 2026-12-16).

**Acceptance criteria**

- AC-1 Given log level trace and a session with a prompt "secret plan", then the "OpenCode" channel does not contain "secret plan".

## SPEC-PLAT-05 Credentials and telemetry

**Traces:** NFR-SEC-03, NFR-SEC-04

- Provider credentials stay in OpenCode (its own credential store). Logins made with `opencode.auth.login` (SPEC-CFG-09, OS-5) are therefore in the OpenCode database that the extension creates per workspace, `<storageUri>/opencode/opencode.db` (SPEC-INST-03, SPEC-INST-14), not in VSCode secret storage; this deviates from the wording of NFR-SEC-03, see the erratum in `traceability.md`. The extension itself stores no credentials in v1; the instance password is ephemeral and in memory only (SPEC-INST-03). If a later feature needs to store a secret (e.g. FR-CON-03 password), it uses `ExtensionContext.secrets`.
- No telemetry in v1. No network calls by the extension itself other than to its own OpenCode instance. If telemetry is added later, it requires `opencode.telemetry.enabled` (default `false`) and VSCode's `telemetry.telemetryLevel`.

**Acceptance criteria**

- AC-1 A network test (the extension host records its connections through Node's diagnostics channels, SPEC-DIST-05 "Network test") shows connections only to the instance's loopback port during a full session.
