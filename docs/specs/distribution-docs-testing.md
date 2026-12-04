---
title: "Spec: Distribution, documentation and testing"
doc_type: spec
spec_id: SPEC-DIST
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-03
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [NFR-DIST-02, NFR-DIST-03, NFR-ENV-04, NFR-DOC-01, NFR-DOC-02, NFR-DOC-03, NFR-COMP-01, NFR-COMP-04]
extension_points: [NFR-DIST-01, NFR-PERF-01, NFR-PERF-02, NFR-PERF-03]
relates_to: [overview.md, adr/repository-and-tooling.md]
---

# Spec: Distribution, documentation and testing

## SPEC-DIST-01 Repository and license

**Traces:** NFR-DIST-02

- Public GitHub repository from the first commit, MIT license (`LICENSE`), `README.md`, `CONTRIBUTING.md`, `docs/` for the user guide, the PRD (`docs/prd/`) and the specs (`docs/specs/`).
- Conventional Commits, branch names `<type>/<issue-number>-<slug>`, pull requests as drafts first (ADR-1).
- CI on every pull request: lint, type check, unit tests, webview tests, contract tests against the pinned OpenCode versions (check `Contract`, SPEC-DIST-04), package build (the `.vsix` records the commit under test, which Show Version names, SPEC-SES-06; a release `.vsix` records none), a smoke test of the `.vsix` in the minimum and the latest stable VS Code (checks `Smoke (1.95.0)` and `Smoke (stable)`), the integration test of the `.vsix` with a real OpenCode and the mock LLM, with the network test (check `Integration`, SPEC-DIST-05), and the E2E test of the chat page in Chromium (check `E2E`, SPEC-DIST-05).

## SPEC-DIST-02 Release package

**Traces:** NFR-DIST-03, NFR-ENV-04

- Each release builds one platform-independent `.vsix` with `@vscode/vsce package` and attaches it to a GitHub Release (tag `vX.Y.Z`). The extension contains no native code; the OpenCode binary is not bundled (A-3).
- Install: `code --install-extension vscode-ext-opencode-X.Y.Z.vsix`, locally or inside a DevContainer (`docs/examples/devcontainer.json`: `postCreateCommand` downloads the release asset, `postAttachCommand` installs it once VS Code is attached and skips a version that is installed already).
- Extension points: NFR-DIST-01 (Could) publishes the same VSIX to the Marketplace and Open VSX; NFR-ENV-04 (Should) is met until then by the example DevContainer, which installs the release package (SPEC-DIST-03), and uses `customizations.vscode.extensions` once the extension is published.

**Acceptance criteria**

- AC-1 Given a fresh DevContainer with OpenCode 2.4.x, when the VSIX from the release is installed with `code --install-extension`, then the extension activates and the smoke test (SPEC-INST-15) passes.

## SPEC-DIST-03 User guide

**Traces:** NFR-DOC-01, NFR-DOC-02, NFR-DOC-03, FR-CON-09.2, NFR-REL-07.3

- `docs/user-guide.md`, English, short. Required sections:
  1. Install (local; DevContainer, including the `.vsix` step and `otherPortsAttributes` note, SPEC-INST-15)
  2. Set up OpenCode (supported versions, NFR-COMP-01; provider login)
  3. Sessions and the TUI (own server and database per window, SPEC-INST-11)
  4. Client instructions (levels, order, project file, Workspace Trust)
  5. Approval and review modes (what each mode does and does not do, including "unattended" never overriding deny rules and the per-change limits: one decision per edit call, formatters, saved approvals)
  6. Known pitfalls (Workspace Trust; files outside the mounted folder in a DevContainer are not visible to the agent; subagents keep running unless cancelled from the extension; models that think without sharing the text, and the Claude thinking option that shows a summary)
  7. Troubleshooting (log channels, restart server, version warnings)
  8. Removing the extension (files list, SPEC-INST-14)
- The guide is packaged in the `.vsix` (`docs/user-guide.md`); "Open install guide" (SPEC-INST-01) opens its Markdown preview. Until v0.3.0 answers permission requests, section 2 says which tools ask by default and how to decide them in the OpenCode config: a `permissions` rule with effect `allow` or `deny` decides reads of `.env` files without a request (2.4.1–2.4.3, `probes-instance` "SPEC-PERM: by default only reads of .env files ask; shell, edits, writes, other reads and subagents run" and "SPEC-DIST-03: a user config rule with effect %s decides reads of .env files without a request").
- **Doc gate (NFR-DOC-02):** the pull request template has the checkbox "User guide (`docs/user-guide.md`) updated, or not needed"; release notes are generated from Conventional Commits.
- **Example DevContainer (NFR-DOC-03, Should; delivered with v0.2.0, PR #39):** `docs/examples/devcontainer.json` with OpenCode install, VSIX install and `otherPortsAttributes`; a unit test keeps its versions in step with `opencode-versions.json` and the release.

**Acceptance criteria**

- AC-1 The release checklist confirms each of the 8 sections exists and matches the released behaviour.

## SPEC-DIST-04 Version pinning and contract tests

**Traces:** NFR-COMP-04, NFR-COMP-01, NFR-COMP-02

- `opencode-versions.json` in the repo lists the tested versions (initially `2.4.1`, `2.4.2`; `2.4.3` added after it passed), the minimum (`2.4.1`), the tested range (`>=2.4.1 <2.5.0`) and, per version, the npm `dist.integrity` of each platform package the tests download (`linux-x64` for CI, `linux-arm64` for local runs). SPEC-INST-01 reads its constants from this file at build time.
- **Contract tests** (`tests/contract/`, `npm run test:contract`, one version with `OPENCODE_VERSION`) run the real released OpenCode binary of each listed version (downloaded from npm `@opencode/cli-<platform>@<version>` by `scripts/opencode.mjs`, which checks the pinned integrity before use) as a private `serve --stdio` instance with isolated HOME and XDG dirs, and a local mock LLM (OpenAI-compatible, scripted answers and usage, as in the spike). They cover:
  - every route in the API baseline (SPEC overview section 4) with the fields the extension reads;
  - the event mapping table (SPEC-API-03);
  - the `[VERIFY]` items of all specs (OS-1 to OS-3, metadata inheritance, edit rule construction, child race, folder URLs, log level values). Settled items name the versions and the test (overview §2); still open: the child race of SPEC-PERM-06.
  - **The event stream is not ordered with our own calls (#41, #106):** an event can reach the test after the API call that caused it returned, and after the model's request it belongs to. So a probe tells turns apart by the order of the events on the stream, never by when its own calls ran:
    - a position taken with `stream.mark()` after an API call is only safe for checks that something did happen; a check that something did **not** happen (no `started`, no new turn, no further event of a call) counts from an event of the turn it belongs to (`turnStarted`, `executionEnd`, `stream.events.indexOf(event)`) or uses state that does not depend on the stream: the mock's requests, the session's `outcome`, `/api/session/active`, the inbox. Wait for the session to be idle with `POST /api/experimental/session/{id}/wait`; no sleeps;
    - a list or count of events (`stream.events`, `eventsOf`, `typesOf`) is read after the last event it must hold (`waitFor`), and a "nothing after X" check after the turn's end;
    - `CONTRACT_STREAM_DELAY_MS=300` (and `1000`) hands the events to the test late, in order, as a loaded machine does (`tests/contract/harness.ts`, test only): a check that depends on the stream being up to date fails every time instead of now and then. Run the suite with both after a change to a probe that reads the stream; every probe passes with both.
- Specs and code comments cite OpenCode release tags (`v2.4.1`), never `main` or unreleased commits.
- Raising the range is a pull request that adds the version to the file and passes the contract tests.
- An optional live job (manual trigger) runs the token-sum and instruction checks against a real provider, like spike F4.

**Acceptance criteria**

- AC-1 CI fails when a route or event field the extension reads is missing in any listed version.

## SPEC-DIST-05 Test strategy

**Traces:** all specs (acceptance criteria)

| Level | Tool | Scope |
| --- | --- | --- |
| Unit | Vitest | Store reducers, status derivation, usage sums, rule construction, version parsing, redaction |
| Webview | Vitest + Testing Library in jsdom; Playwright (Chromium) for CSP, Mermaid and axe | Rendering, streaming, popups, CSP, accessibility |
| Contract | Vitest + real OpenCode binary + mock LLM | SPEC-DIST-04 |
| Integration | The Smoke harness (`scripts/vscode.mjs`, `scripts/vscode-run.mjs`) + real OpenCode + mock LLM | Activation, views, commands, serializer, diff editor, Notifications, with a real instance and mock LLM; the network test |
| Manual release checklist | | Environments (SPEC-INST-15), screen readers, Windows end-of-host behaviour |

- Webview tests query by role first, then by `data-oc-id` and `data-oc-state` where a role does not identify the element, as cataloged in `docs/ui-elements.md`; never by CSS class. `tests/webview/ui-elements.test.tsx` keeps the catalog in sync with the code.
- **E2E** (`tests/e2e/`, `npm run test:e2e`, check `E2E`): the real page of a chat editor in Chromium (Playwright, only Chromium, installed with `npx playwright install chromium`; `@playwright/test` and `@axe-core/playwright` pinned exactly). The harness (`harness.ts`) builds the page with the real `chatPage()` (its content security policy and a fresh nonce; `cspSource` is the origin of the harness), serves the files of `dist/webview` by name at that origin and aborts every request to another origin, replaces `acquireVsCodeApi` by a stub that records what the webview posts, and sets what VS Code sets: a theme's `--vscode-*` variables on the root element and its kind as a class on `body`. The states are host messages (`init`, then `patch`) in `fixtures.ts`: a turn that streams and ends (reasoning, text with code and line numbers, tools, a subagent row, an unknown part), permission cards (with a subagent, the confirmation of a deny that rejects a whole step, a reply on its way, more than three requests, the notes a tool call keeps) and a question, errors and retries, an interrupted session, connection states and a deleted session; a later sub-issue adds its states there. A fixture `colours` shows every colour of text the style sheets set: code in ten languages with every highlight.js token class `code.css` colours, the error of a failed call, an action error and a draft that is too long (issue #99). Lists and sizes are tried at 0, 1, n and very large: 0 to 30 pending requests, targets from none to 60, 40 patterns and a 600-character word, a history of 0, 1 and 1000 messages, lines of 24000 characters in a message, a tool target and output, and an error, and a 5000-line output. Every state runs in five themes (`themes.ts`):
  - **Loud:** every `--vscode-*` colour variable the style sheets use (read from them) gets its own fully saturated colour (`colors.ts`); the check collects every colour the browser computed for every element and its `::before`, `::after`, `::placeholder` and `::marker` (colour, background, drawn borders and outlines, text decoration, shadows, gradients, text fill, caret and accent colour, `fill` and `stroke` of SVG) and fails on any that is none of the palette or fully transparent: a hard-coded colour, one with another opacity, and an element nobody styled (the browser's own grey or black) all show. A form control the browser still draws itself (a checkbox, radio, range, progress or meter without `appearance: none`) with `accent-color: auto` fails too: its colours are the browser's, whatever `color` says (the task checkbox of a Markdown list is drawn by the style sheet for that reason). After the states, a keyboard walk, a hover and an expanded block are checked the same way. The loud theme has the class of dark themes on `body`; a second run puts those of light and high contrast themes there, all at once, for the states of the fixture `colours` and a Stop under way, so the rules for those kinds are checked too. The loud palette is test code and never shipped; its screenshots are not kept.
  - **Dark Modern, Light Modern, Dark High Contrast and Light High Contrast:** the variables are the values of VS Code's own theme files (`themes/*.json` name the source commit; colours the theme files leave out have the registry's default for the theme's kind), and a variable whose default is null in a theme is left unset (`unset` in the file), as VS Code leaves it: the fallbacks of the style sheets render, and so do the rules for `body.vscode-high-contrast` and `body.vscode-high-contrast-light` (Light High Contrast has both classes, as in VS Code). `tests/unit/e2e-colors.test.ts` checks that each file sets or names every colour variable of the style sheets. axe runs on every state and fails on critical and serious findings, but for those listed in `known-axe.ts`, each by element, theme, fixture and the colour pair axe measured, so a contrast drop of another status or state is a new finding; a listed finding that is gone fails too. A contrast axe cannot decide (`incomplete`) fails too: an element partly out of view (`elmPartiallyObscured`: scrolled out of the history or a list of a card, or cut by its row) is scrolled into view and checked by axe alone, with the clipping of its scroll containers lifted if part of it is still cut, and fails if axe fails it or still cannot decide it there; any other needs a decision in `known-axe.ts` for its theme, fixture, reason, element and colour pair, and a decision that no longer occurs fails as well. Both lists are empty. What axe could not decide at first goes to `e2e-output/axe-incomplete`, once per step, reason, element and outcome, with a count. The colour check of the loud palette runs only there; the real themes check contrast, not where colours come from. The rule `document-title` is off: the page is the content of a VS Code frame, which names it.
  - **Button states (issue #99):** in every theme, every visible button of a few scenes (a finished turn with its calls expanded, a permission card and a question, the deny confirmation, one card for three requests, a reply on its way, subagents at work, a Stop under way, failed answers, a retry on its way, disconnected without a provider, scrolled up in 1000 messages) is checked, inert ones too: hovered, the loud palette's colour check or axe's contrast check of that button (axe must have looked at its text if it has text and is not inert; an inert one it leaves out, as WCAG does); pressed (released elsewhere, so no click) the same, but only where it then looks other than hovered (no sheet has an `:active` rule now); focused from the keyboard (it must match `:focus-visible`; a disabled one takes no focus), the colour check, or in the real themes the focus ring: an outline is drawn and its colour reaches 3:1 to the background next to it (the button's own for an outline offset inwards, else its parent's), but for inert buttons (no contrast needed, WCAG 1.4.11) and the rings `KNOWN_FOCUS_RINGS` in `known-axe.ts` lists for a decision, by theme, buttons and colour pair (one that no longer occurs fails). `e2e-output/button-states` lists the buttons per theme, with the numbers checked.
  - Every run fails on any `securitypolicyviolation`, any console error or uncaught error and any request outside the origin. Control tests show that the watch sees what the policy blocks (inline script and handlers, `fetch`, a foreign image, and `eval` from a script with the page's nonce, which itself shows that the nonce lets a script run; the script is added from a timer task, since DevTools lets eval through while a call of `evaluate` runs) and that model output with HTML (`<img src=x onerror=...>`) is text. The policy is checked to have no `unsafe-eval` too.
  - Screenshots of every step of every fixture in all five themes (`e2e-output/screenshots`) are artifacts of the job for 14 days; there is no visual diff. `tests/unit/e2e-colors.test.ts` tests the palette and the colour check without a browser. The job builds `dist/webview` itself and caches the browsers; it uses its own browser cache key.
- **Integration** (`tests/integration/`, `npm run test:integration`, check `Integration`): the `.vsix` of the `Build` job in the latest stable VS Code under Xvfb, with OpenCode 2.4.3 (`scripts/opencode.mjs`; Contract covers the other tested versions, Smoke the minimum VS Code) and the mock LLM of the contract tests as the only provider, in an isolated HOME and environment. The runner (`run.mjs`) starts the mock in its own process and writes the OpenCode user config into that HOME; VS Code passes its environment to the extension and on to OpenCode (SPEC-INST-03), and `opencode.binaryPath` names the binary.
  - A driver extension under development (`driver.ts`, `--extensionDevelopmentPath`) runs the suite (`suite.ts`) in the extension host and quits VS Code at the end of each phase. Not VS Code's test mode (`--extensionTestsPath`, which Smoke uses): there VS Code keeps the workspace state in memory only, and a restart would find nothing. Both are bundled into the run directory, never into the `.vsix`, and the extension has no test API: the suite drives it only with commands (Paste into the input box, `opencode.chat.send` as Enter does, rows of the Sessions view through `list.select`) and observes only the "OpenCode" log, `window.tabGroups`, commands and the turn log the mock writes.
  - Phase 1 is a session: the view starts the instance, New session, a message reaches the mock, a second session in a second editor group, both turns at the mock at once (it holds both answers until both prompts arrived), opening an open session from the Sessions view (SPEC-CHAT-01 AC-1 to AC-3); it ends by quitting VS Code. Phase 2 starts VS Code again on the same profile and workspace and checks that the instance starts again and both chat editors are back; what they show is checked with SPEC-INST-07 and -09.
  - **Network test (SPEC-PLAT-05 AC-1, decision of 2026-12-03):** the driver extension activates on `*` and, before anything else, subscribes in the extension host process to Node's diagnostics channels `net.client.socket` (client sockets: TCP with address and port, a host name before its lookup, Unix sockets with their path), `undici:client:beforeConnect` (`fetch`, also over TLS), `http.client.request.start` (`http` and `https` requests) and `udp.socket`, and wraps the name lookups of `node:dns` (`lookup`, `resolve*`, `reverse`, also of `dns.promises` and both `Resolver` prototypes). Each record is appended to a file of the run directory, so the end of the extension is recorded too; a record that cannot be written fails the phase. The driver writes when it started to record, and the runner compares it with the "OpenCode" log: in phase 1 it must be before the extension activated and before it checked for an instance ("Instance state: checking"). In phase 2 the restored Sessions view activates the extension, which checks at once, before `*` activates the driver (a few milliseconds later); there it must be before the instance ran ("Instance state: running"), since the address of the instance is known only from then. So phase 2 misses no connection to the instance, but would miss one elsewhere in its first milliseconds; phase 1 runs the same code from the start. After each phase the runner fails on every connection or lookup that does not go to `127.0.0.1` or `[::1]` and a port of that phase's instances (from the "OpenCode" log line "OpenCode X runs at <url>"), and also when no connection to the instance was recorded at all; a record from a built-in extension of VS Code is named so in the message, and fails too. The job output names per phase how many connections were recorded, how many went to instance ports and how many were canaries. This covers every extension in the extension host; OpenCode's own connections (to the mock) are not checked.
  - **Canaries, the control of the network test:** which sockets publish `net.client.socket` depends on Node: the Node of VS Code 1.149 publishes it for every socket that connects (TLS included), Node 20 (VS Code 1.95) only for one from the module-level `net.connect`. So in phase 1, before the suite, the driver opens one connection of each kind to a loopback port of the runner: `net.connect`, `new net.Socket().connect`, `tls.connect`, `http.get`, `https.get`, `fetch` over http and https, and a `dgram` send, and it looks up `127.0.0.1` with `dns.lookup`. Each must be recorded, or the phase fails ("the recorder does not see this kind of connection here"); their records are left out of the verdict. A VS Code whose Node does not show a kind fails the test there (e.g. `--vscode min`), instead of passing a weaker one.
  - **Not seen:** worker threads (their own channels and modules), child processes (OpenCode itself) and native code that opens sockets without Node.
  - After VS Code ended, the runner waits up to 5 s for each OpenCode instance of the phase (the pids of the "runs at" lines) to end; it kills those still running, which fails the phase. The environment of VS Code has no `OPENCODE_*` variables but the runner's and no provider credentials (`*_API_KEY`, tokens, cloud credentials), and the OpenCode config allows only the mock provider (`enabled_providers`).
- Every acceptance criterion `AC-n` in the specs maps to at least one automated test or a release checklist line; the mapping is kept in `traceability.md` (column "Test").
- Guidelines NFR-PERF-01 to -03 are measured after v1 with a fixture session of 500 messages and activation timing; they do not block v1.
