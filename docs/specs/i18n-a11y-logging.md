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
traces: [NFR-UX-01, NFR-UX-02, FR-UI-02, NFR-REL-02, NFR-REL-03, NFR-SEC-03, NFR-SEC-04, NFR-REL-06]
extension_points: [NFR-REL-05]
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

- AC-1 A keyboard-only test walks through: open session, type and send, expand a tool block, answer a permission card, open a diff, switch review mode, without a mouse.

## SPEC-PLAT-03 Accessible names and announcements

**Traces:** NFR-UX-01.2, NFR-UX-01.3

- Every button, picker, chip and card has an accessible name (`aria-label` from the l10n bundle); icons alone never carry meaning. Status icons have text alternatives.
- Semantic structure: the history is a `role="log"` list of `article` elements (one per message) with headings for user and agent turns; tool blocks are disclosure buttons (`aria-expanded`).
- **Announcements:** a polite live region announces "OpenCode is answering", the end of an answer with a short summary ("Answer finished, 2 files changed"), a failed answer ("The answer failed"), a stopped one ("The answer was stopped"), and "Stopping..." once per Stop (SPEC-CHAT-07). An assertive live region announces new pending requests ("Permission needed: shell npm test"). Streaming deltas are not announced token by token. With `vscode-using-screen-reader` on the body, the finished answer text is announced once.
- Native views set `accessibilityInformation` (Status Bar, SPEC-SES-03) and tree item labels with the status in words.
- Motion: with `vscode-reduce-motion`, spinners and auto-scroll animations are off.

**Acceptance criteria**

- AC-1 An automated axe check of the chat editor (rendered fixture sessions and the states of their buttons, in Dark Modern, Light Modern, Dark High Contrast and Light High Contrast; SPEC-DIST-05, check `E2E`) reports no critical or serious violations (decision of 2026-12-03). Findings left for a decision would be listed in `tests/e2e/known-axe.ts` (none since issue #99); a new one fails the check, and so does contrast axe cannot decide: an element partly out of view is checked again in view, anything else needs a decision there. Focus rings of buttons reach 3:1 to the background next to them, hovered too, but those listed there for a decision (Dark Modern's focus border next to the input box and the error background, and on Copy hovered and focused). Icons, which axe does not check, reach 3:1 to their background (WCAG 1.4.11), measured by the same check (issue #108). In the high contrast themes every button that is not disabled or inert shows a visible hover (SPEC-CHAT-17).
- AC-2 With a screen reader (NVDA on Windows, VoiceOver on macOS; release checklist), a new permission request is announced without moving focus.

## SPEC-PLAT-04 Extension log channel

**Traces:** NFR-REL-02, NFR-REL-03, NFR-REL-06

- `window.createOutputChannel("OpenCode", {log: true})` gives a `LogOutputChannel` that follows VSCode's log level for the extension (Developer: Set Log Level) with trace, debug, info, warning, error.
- Logged: instance lifecycle, API calls (method, route, status, duration) at debug, events by type at trace, errors with stack at error.
- **Not logged by default:** prompt text, model output, file contents, tool inputs and outputs, form answers, the instance password, credentials. Routes are logged with IDs but without query values that contain user text.
- A redaction helper removes the password and any value of keys named like `key`, `token`, `secret`, `password`, `authorization`, `cookie` before writing a line (`src/log/redact.ts`): as `name=value` and `name: value` with or without spaces round `=` and `:`, quoted values as a whole (JSON, YAML, JS), `Cookie:` and `Set-Cookie:` header values to the end of the line, `Basic` and `Bearer` credentials, OAuth's `code`, `access_token` and `refresh_token` query values, the user name and password in a URL (`https://[REDACTED]@host`), and bare tokens by their prefix (`sk-`, `xai-`, `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`, `glpat-`, `AIza`, `AKIA` and `ASIA` key ids). Every pattern runs in linear time (bounded name prefixes, no nested quantifiers; a 200,000-character line takes well under a second).
- Commands `opencode.logs.show` and `opencode.logs.showServer` (SPEC-INST-13).
- The dev build (SPEC-DIST-06) writes IDs, statuses, counts, types and sizes only, through an allowlist: its protocol log and its store dump never contain a prompt, an answer, a tool's input or output, a target, a title, a path or an error message.
- Extension points: NFR-REL-05 (Should; `opencode.debugLog.enabled` logs full traffic with a visible warning in the Status Bar) is not planned (owner decision 2026-12-02, roadmap #12). NFR-REL-06 (Should) "Collect bug report" is an item since v1.0.0, see below.
- **Collect Bug Report** (`opencode.bugReport.collect`, NFR-REL-06; decision 6 (a) of #20): one Markdown report the user reviews before it goes anywhere. Prompts are never in it, so the PRD's "unless the user opts in" needs no opt-in.

**How v1.0.0 builds it** (#431; `src/log/ring.ts` the log tails, `src/diagnostics/report.ts` the report, `src/diagnostics/paths.ts` the path shortening, `src/diagnostics/settings.ts` the settings, `src/diagnostics/command.ts` the command):

- **Log tails:** VS Code cannot read a `LogOutputChannel` back, so the host keeps the last 2,000 lines of "OpenCode" and of "OpenCode Server" in memory from activation on (a ring each; the oldest line goes first, a line is cut at 2,000 characters with a count of the rest). Only redacted lines come in: the logger's sink is teed after its redaction, and each server line is redacted before its channel and its ring get it. A ring keeps only the lines its channel shows at its log level. Nothing is written to disk.
- **The report** (its frame is English; the review line at the top follows the display language, and a log tail line may carry a failure text in the display language with its detail, such as a file name or an address, shortened and redacted like every line): versions (extension and build commit, OpenCode of `/api/info` and of `--version` with its verdict, the tested range, VS Code and its product name); environment (`remoteName` as local, dev-container (also `attached-container`), ssh-remote, wsl, codespaces or other, never the raw name of another remote; `uiKind`, `appHost`, OS, release and arch of the extension host, the number of workspace folders, trust, display language, the log levels of both channels); every `opencode.*` setting that differs from its default with its scope; state (instance state, the last failure by kind and its numbers only, never its detail, output, stderr, path or URL; the last exit's code and signal; connection; provider check; sessions: main, subagents, running, waiting, held changes); more sections from a provider (the MCP servers follow with the Status view, #428, by name and state); the two log tails in fences longer than any backtick run in them.
- **Settings:** a value is shown only if it cannot hold free text: a boolean, a finite number, or a string listed in the setting's `enum`. Any other value is "set, N characters" (strings), "set, N entries" (arrays) or "set"; `opencode.binaryPath` is "set" with whether it resolved. So `opencode.instructions.user` and `opencode.instructions.defaultOverride*` never show their text.
- **Shortening and redaction:** every part is shortened, then redacted with the instance passwords, before it is cut to its limit and measured (a token across a cut is redacted whole); the whole text is redacted once more at the end. Shortened: the home folder to `~`, the session root folder to `<workspace>`, further workspace folders to `<folder N>` (at most 50), the workspace storage to `<storage>` and the global storage to `<global-storage>`, each also by its real path; as a whole path segment only (`/home/al` leaves `/home/alice`), in each spelling logs use (`\` and `/`, JSON's `\\`, a `file:` URI's `/c%3A/…` and `/C:/…`, percent-encoded as `encodeURI` and as VS Code's `Uri.toString()` write it: `%20`, `%28`, `%C3%BC`), Windows and UNC paths in any case. A Windows drive root counts only after a character that is not a letter, digit, `_` or `-`; other roots also after one, so `vscode-remote://ssh-remote%2Bhost/home/…` is shortened. The authority of a remote URI (`vscode-remote://…`, `ssh-remote+…`, `dev-container+…` and the other remote kinds) becomes `<remote>`.
- **Sizes:** the report stays under 1,000,000 bytes (UTF-8). A fact is cut at 500 characters, a section at 1,000 lines and 100,000 bytes, at most 200 settings. The two tails share what is left: half each, and what one does not need the other gets; the newest lines are kept, with "N earlier lines left out". If the last redaction makes the text longer than the limit, it is cut with a note.
- **The command:** opens the report as an untitled Markdown document (the user may edit it) and a notification with **Copy** and **Open Issue Page**. Copy puts what the document holds now on the clipboard and offers Open Issue Page; once the document is closed, both refuse with "The report editor was closed. Collect the report again." and copy nothing, so an edit the user made is never undone by the collected text; Open Issue Page copies it too and opens the repository's issue form (`.github/ISSUE_TEMPLATE/bug.yml`, a field for the report) in the browser. A report longer than an issue takes (65,536 characters) is to be saved and attached. The extension sends nothing; the log names the size and the line counts only.

**Acceptance criteria**

- AC-1 Given log level trace and a session with a prompt "secret plan", then the "OpenCode" channel does not contain "secret plan".
- AC-2 Given log level trace, a prompt "secret plan", a tool call with input "secret input" and a form answer, then neither log tail nor the bug report contains them (`tests/contract/bug-report.test.ts`, every tested OpenCode version); the same holds for a file's content (read, write, edit), the answer, the session title, the provider key and an MCP server's header and environment values of the OpenCode config, with OpenCode at `DEBUG`, and a workspace path with a space and non-ASCII characters is shortened; the instance password, a provider key, `Authorization: Bearer …`, a token in a URL and a JSON `apiKey` are redacted and the home and workspace paths shortened in every spelling (`tests/unit/bug-report.test.ts`, `tests/unit/log.test.ts`).

## SPEC-PLAT-05 Credentials and telemetry

**Traces:** NFR-SEC-03, NFR-SEC-04

- Provider credentials stay in OpenCode (its own credential store). Logins made with `opencode.auth.login` (SPEC-CFG-09, OS-5) are therefore in the OpenCode database that the extension creates per workspace, `<storageUri>/opencode/opencode.db` (SPEC-INST-03, SPEC-INST-14), not in VSCode secret storage; this deviates from the wording of NFR-SEC-03, see the erratum in `traceability.md`. The extension itself stores no credentials in v1; the instance password is ephemeral and in memory only (SPEC-INST-03). If a later feature needs to store a secret (e.g. FR-CON-03 password), it uses `ExtensionContext.secrets`.
- No telemetry in v1. No network calls by the extension itself other than to its own OpenCode instance. If telemetry is added later, it requires `opencode.telemetry.enabled` (default `false`) and VSCode's `telemetry.telemetryLevel`.

**Acceptance criteria**

- AC-1 A network test (the extension host records its connections through Node's diagnostics channels, SPEC-DIST-05 "Network test") shows connections only to the instance's loopback port during a full session.
