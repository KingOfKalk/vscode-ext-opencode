---
title: "Tech spike: open PRD questions (OpenCode VSCode extension)"
doc_type: spike-report
version: "1.2"
status: final
author: KingOfKalk
created: 2026-11-28
updated: 2026-11-29
changelog:
  - "1.2 (2026-11-29): the owner decided option 1 (separate DB via OPENCODE_DB)"
  - "1.1 (2026-11-29): F4 confirmed live with Mistral (mistral-large-latest)"
  - "1.0 (2026-11-28): initial spike report"
opencode_version: "2.4.1 (binary @opencode/cli-linux-x64@2.4.1, source tag v2.4.1)"
mermaid_version: "11.17.2"
browser: "Chromium (Playwright, headless)"
relates_to:
  - prd-opencode-vscode-extension.md
---

# Tech spike: open PRD questions

## Summary

| # | Question | Answer | Confidence |
|---|---|---|---|
| F1 | Does `opencode serve --stdio` work as an extension-owned subprocess per window, and does it end with the parent? | **Yes.** Ready in ~0.5 s, prints `{"url":...}`, Basic auth, ends within ~80 ms when the parent dies (SIGKILL included) and takes its PTY children with it. **But:** interrupted turns stay "claimed" in the shared database and the shared OpenCode service (started by the TUI) resumes them, even while they are still running in the extension's instance. | Live-tested |
| F2 | Can todo and client instructions be enabled via instance config at spawn, without touching user config, and do subagents get them? | **Yes, both, including subagents**, via `OPENCODE_CONFIG_CONTENT` (or `OPENCODE_FLAGS=todo` for todo). User config file unchanged; user `instructions` are kept (arrays are unioned). Instruction-file edits apply from the next message without restart. Per-session instruction entries (API) do **not** reach subagents. | Live-tested with a mock LLM |
| F3 | Does Mermaid render under a strict webview CSP? | **Only with `style-src ... 'unsafe-inline'`.** A style nonce does not help (Mermaid does not set nonces). Scripts can stay nonce-only; `'unsafe-eval'` is not needed. CSP is a required second line of defence: strict mode leaves a transient `onerror` attribute that only CSP blocks. | Live-tested (headless Chromium) |
| F4 | Do session token/cost totals include subagents? | **No.** Parent `Session.tokens/cost` = own steps + title generation (+ compaction); child sessions are separate. The extension must sum the session tree. | Live-tested with a mock LLM, code reading and a real provider (Mistral) |

Note on versions: an earlier feasibility check cited source at commit `2204311`, which is **156 commits after v2.4.2 and in no release**. Some routes it lists do not exist in 2.4.1 (e.g. `GET /api/experimental/flag` returns 404). The files this spike relies on have the same semantics in v2.4.1 and `2204311`. Specs should pin a released version and cite tags, not `main`.

## Method

- Installed the released binary `@opencode/cli-linux-x64@2.4.1` (no global install, isolated `HOME`/XDG dirs per test). Source: `sst/opencode` at tag `v2.4.1`.
- No LLM key was available, so a **local OpenAI-compatible mock LLM** (throwaway script) was configured as a custom provider. It logs every request (system prompt, tool list, messages) and returns scripted answers with fixed usage (parent step 100/10 tokens, child step 1000/50, price $1/M input, $10/M output). This made F2 and F4 testable end to end through the real OpenCode server.
- Mermaid: headless Chromium via Playwright, page with a VSCode-like CSP (`default-src 'none'`, scripts by nonce), four `style-src` variants.
- The spike scripts and screenshots were throwaway material and are not part of this repository.

## F1: `opencode serve --stdio` as a private instance per window

### Answer

Works as intended for FR-CON-02/07/09. One serious side effect on interrupted work (see "Orphaned turns").

### Evidence (live, throwaway scripts)

| Check | Result |
|---|---|
| Start `opencode serve --stdio --port 0` with `OPENCODE_PASSWORD` in env | First stdout line `{"url":"http://127.0.0.1:<random port>"}` after ~505 ms |
| Auth | `GET /api/info` without auth: 401; with Basic `opencode:<password>`: 200 `{"version":"2.4.1","pid":...}`. Binds to 127.0.0.1 only. In stdio mode the server deletes `OPENCODE_PASSWORD` from its env, so agent tools do not inherit it (`cli/src/server-process.ts`) |
| Parent closes stdin | Server exits with code 0 |
| Parent killed with SIGKILL | Server exits after ~76 ms (stdin EOF; the OS closes the pipe) |
| Parent killed with SIGTERM | Server exits after ~84 ms |
| PTY child (`POST /api/pty`, `sleep 600`) | Gone after the parent was SIGKILLed |
| Two instances (two "windows") | Two ports, both work; killing one leaves the other at 200 |
| Data location | Same SQLite DB as TUI/service (`~/.local/share/opencode/opencode.db`); `~/.config/opencode` untouched |

Code: `waitForStdinClose()` in [cli/src/server-process.ts][v-server-process]; the TUI's own standalone client uses the same pattern ([cli/src/services/standalone.ts][v-standalone]).

### Orphaned turns (new finding, live-tested)

OpenCode writes a durable "execution claim" when a turn starts and releases it only at a terminal event. A shutdown (stdin EOF, crash, SIGKILL) keeps the claim. Recovery (`resumeSuspendedSessions`) runs **only in the registered managed service** (`serve --service`), never in a `--stdio` instance ([server/src/process.ts][v-server-proc], [core/src/session/execution/restart.ts][v-restart]: "unregistered servers sharing the database never sweep", "assumes every orphaned claim's owner is dead").

| Scenario (mock LLM hangs on the turn) | Result |
|---|---|
| Instance A mid-turn, A's stdin closed, new stdio instance B started | B does **not** resume the turn; no idle/interrupted marker is written; `session/active` empty |
| B calls `POST /api/session/{id}/interrupt` on that session | `{"interrupted":false}`; the claim stays |
| Later, the shared service starts (`opencode` TUI autostarts it by default, [cli/src/services/server-connection.ts][v-server-conn]) | Service **resumes the old turn in the background** (new LLM request seen at the mock) |
| Stdio instance A still **running** a turn, service starts | Service **also resumes A's live turn** → the same turn runs twice (duplicate LLM calls and tool side effects) |

Impact: with the PRD's process model (own instance per window, shared DB) and the owner's workflow (TUI and extension in the same DevContainer), closing VSCode mid-turn can let the TUI's service silently continue that work later, and starting the TUI while the extension works can double-execute a turn. FR-CON-10 ("mark as interrupted and offer to continue") cannot be implemented cleanly via the API: there is no call that releases the claim.

Options (decision needed for specs):

1. **Separate DB for the extension's instance** (`OPENCODE_DB=<path>`, supported in v2.4.1, [cli/src/database-path.ts][v-db-path]). Safe; the TUI no longer sees extension sessions and vice versa.
2. **Use the shared service** (the original recommendation of the earlier feasibility check) instead of a private instance. Safe and shared, but changes FR-CON-07/09 (work continues after VSCode closes).
3. Keep shared DB + private instance, document the risk, and report it upstream (stdio instances should own/release their claims). Not recommended as the only measure.

Recommendation: option 1 for v1 (preserves FR-CON-07/09 semantics), plus an upstream issue. If seeing extension sessions in the TUI matters, option 2.

**Decision (the owner, 2026-11-29): option 1, separate DB via `OPENCODE_DB` for the extension instance.**

## F2: Todo and client instructions via instance config

### Answer

Yes. `OPENCODE_CONFIG_CONTENT` (JSON) passed at spawn enables `experimental.todo` and adds `instructions`, for the main session **and** subagent child sessions, without writing any user file. `OPENCODE_FLAGS=todo` works as an alternative for todo.

### Evidence (live, mock LLM)

Setup: user config `~/.config/opencode/opencode.json` with `instructions: [user-instr.md]`; spawn env `OPENCODE_CONFIG_CONTENT={"experimental":{"todo":true},"instructions":[".../ext-instr.md"], ...}`; one per-session instruction entry via `PUT /api/experimental/session/{id}/instructions/entries/spike`; prompt makes the model call one subagent.

| Request seen by the LLM | `todowrite` tool | extension instruction | user instruction | session entry |
|---|---|---|---|---|
| Parent step 1 (calls `subagent`) | yes | yes | yes | yes |
| Child session step | **yes** | **yes** | yes | **no** |
| Parent after `<background-result>` | yes | yes | yes | yes |

Baselines: without config → no `todowrite` anywhere (off by default confirmed). With `OPENCODE_FLAGS=todo` only → `todowrite` in parent and child. User config file byte-identical after the run.

Live edit: editing the instruction file between two messages, without restart → the second request carries the new text as an in-conversation update (system prompt keeps the old version, so prompt caching survives). FR-CFG-14 "applies from the next message" holds for file-based instructions.

Code: `OPENCODE_CONFIG_CONTENT` layer ranks **above** user and project config and below managed (MDM/system) config ([core/src/config.ts][v-config]); `instructions` from all layers are unioned ([core/src/config/plugin/instruction.ts][v-instr]).

### Caveats

- Scalar keys in `OPENCODE_CONFIG_CONTENT` override the user's. `experimental.todo: true` would override a user's explicit `false`; the extension should read the effective user value first or only set keys it owns.
- `instructions` takes file paths, globs or URLs, not inline text. The extension writes the merged client instructions (default, user, workspace levels) to a file in its storage and references it; the project level can be referenced directly as the committed file.
- Per-session instruction entries are not inherited by subagents (confirms the earlier feasibility check). With instance config they are not needed for FR-CFG-06/14.
- Only for the extension's own instance. With a user-configured existing instance (FR-CON-03) none of this applies (already covered by FR-CHAT-16 text).

## F3: Mermaid under a strict webview CSP

### Answer

Mermaid 11.17.2 with `securityLevel: "strict"` renders correctly only if styles may be inline: `style-src ${webview.cspSource} 'unsafe-inline'`. Scripts can stay strict (`script-src 'nonce-...'`), no `'unsafe-eval'` needed.

### Evidence (live, throwaway scripts and screenshots)

CSP base: `default-src 'none'; script-src 'nonce-N'; img-src 'self' data:; font-src 'self'`. Diagrams: flowchart, sequence, malicious label.

| `style-src` | Violations | Result |
|---|---|---|
| A `'self'` | `style-src-elem`, `style-src-attr` | Broken: black shapes, flowchart labels missing, wrong size |
| B `'self' 'nonce-N'` | same as A | Broken like A; Mermaid's `<style>` and `style=""` carry no nonce |
| C `'self' 'unsafe-inline'` | none for styles | Correct, theme colours applied via `theme: "base"` + `themeVariables` |
| D `'self'` + CSSOM workaround (move `<style>` into a constructed stylesheet, re-apply `style=""` via `element.style`) | blocked during render | Mostly coloured but labels clipped (text measured unstyled) and HTML labels break XML parsing. Not viable without much more work |

Security probe (variant C): label `<img src=x onerror=...>`, `click X "javascript:..."`, `click X call alert(1)`. Nothing executed; final DOM has no `on*` or `javascript:` attributes. But a `script-src-attr` violation fired for the `onerror` case, i.e. the handler existed briefly during Mermaid's text measurement and **only the CSP stopped it**. So `script-src` must never get `'unsafe-inline'`.

Impact: allow `'unsafe-inline'` for styles only. Risk is CSS injection (no script execution), acceptable with strict mode, a pinned Mermaid version and DOMPurify (bundled with Mermaid). Alternative if a fully strict policy is required: render Mermaid in a separate sandboxed iframe with its own relaxed style policy.

## F4: Do session totals include subagents?

### Answer

**No.** Parent session totals do not include child sessions. They do include extra usage that is not visible as assistant messages (title generation, compaction).

### Evidence (live, mock LLM, re-checked with a second throwaway script)

| Source | input / output tokens | cost (USD) |
|---|---|---|
| Parent `Session.tokens` / `cost` | 400 / 40 | 0.0008 |
| Sum of parent assistant messages (3 steps) | 300 / 30 | 0.0006 |
| Title generation request (seen at the mock) | 100 / 10 | 0.0002 |
| Child session `Session.tokens` / `cost` | 1000 / 50 | 0.0015 |
| `GET /api/experimental/session/stats` | 1300 / 80 | 0.0021 |

Code (v2.4.1): session totals are a projection of `UsageRecorded` events for that `sessionID` only ([core/src/session/projector.ts][v-projector] `applyUsage`); title generation, compaction and `generate` publish `UsageRecorded` on the session ([core/src/session/title.ts][v-title]). `session/stats` aggregates **all sessions in a time range or project** (no session filter) and counts compaction but not title usage, so it is not usable per session.

Impact: FR-CHAT-08 "including subagents" = parent total + recursive sum of child session totals (`GET /api/session` and filter by `parentID`; the list query has no `parentID` parameter in 2.4.1). Live updates via `session.usage.updated` for each session in the tree. Context fill stays per session (last step of that session).

### Live confirmation with a real provider (done, 2026-11-29)

Setup: cloud container, OpenCode 2.4.1 (`@opencode/cli-linux-x64@2.4.1`, isolated `HOME`/XDG dirs), built-in `mistral` provider, model `mistral/mistral-large-latest`. API key injected by a network proxy (no key in config). One run of a throwaway verification script.

| Source | input / output tokens | cache read | cost (USD) |
|---|---|---|---|
| Parent `Session.tokens` / `cost` | 8600 / 393 | 14848 | 0.007885 |
| Sum of parent assistant messages (3 steps) | 8600 / 393 | 14848 | 0.007885 |
| Child session `Session.tokens` / `cost` (1 child) | 4056 / 331 | 2560 | 0.003713 |

Result:

- **Verdict confirmed:** parent totals do NOT include the child session. Tree total = parent + child (12656 / 724 tokens, $0.011598).
- Parent total equals the sum of its own assistant messages exactly. No title-generation surplus this time: the session stayed "Untitled session", so no title was generated in this run (differs from the mock run; cause not investigated). The extension must therefore not assume a fixed surplus; it should read `Session.tokens/cost` and not re-sum messages.
- F2 live check: subagent tool used (`subagent`), instruction marker `SPIKE-MARKER` present in the final answer (instance-config `instructions` work with a real model).

To reproduce (DevContainer, OpenCode 2.4.x, signed-in provider), write a script that starts a private `serve --stdio`, asks the model to call one subagent, prints parent totals, the sum of parent messages, child totals, and a verdict. It also checks F2 live (todo enabled, instruction marker in the answer). Side effect: one parent and one child session in the normal OpenCode history. Expected verdict: "parent totals do NOT include child sessions".

## Proposed PRD changes

| ID | Change | Reason |
|---|---|---|
| FR-CON-02, -07, -09 | Keep the private instance per window. Add: the extension's own instance SHALL use its own OpenCode database (`OPENCODE_DB`) unless the user opts into shared history; state the consequence (extension sessions not visible in the TUI) | F1 orphaned-turn and double-execution risk with a shared DB |
| FR-CON-10 | Rewrite: "WHEN the extension starts and finds sessions of its own database that were running when the previous instance ended, it SHALL show them as interrupted and offer to continue them by sending a new message." Add a spec note that OpenCode keeps an execution claim that no API releases | No API to mark or release; continuing = new prompt |
| FR-CON-11 | Unchanged in intent; reference FR-CON-10 behaviour above | |
| New NFR-COMP | Pin a released OpenCode version range (2.4.x) and cite release tags in specs, not `main` | An earlier feasibility check cited an unreleased commit; some routes missing in 2.4.1 |
| FR-CHAT-08 | Define "including subagents" as parent total + recursive sum of child session totals, computed by the extension; context fill per session | F4 |
| FR-CHAT-11 / NFR-SEC (new or spec note) | Webview CSP: `default-src 'none'`, scripts by nonce only, `style-src ${cspSource} 'unsafe-inline'`, no remote origins; Mermaid pinned, `securityLevel: "strict"` | F3 |
| FR-CHAT-16 | Mechanism confirmed: `experimental.todo: true` via instance config (or `OPENCODE_FLAGS=todo`). Add: IF the user's config sets `experimental.todo: false` explicitly, THEN the extension SHALL respect it | Instance config overrides user scalars (FR-CFG-09) |
| FR-CFG-06, -14 | Mechanism confirmed: instance config `instructions` pointing to a file the extension maintains; reaches child sessions; edits apply from the next message. Remove the dependency on experimental per-session instruction entries | F2 |
| Assumption A-4 | Partly verified: several instances can share one DB at the same time; but see F1 claim risk | F1 |
| "Not verified" list | Remove: Mermaid CSP, session totals incl. children (confirmed live), instruction-entry race (no longer needed) | This spike |

## Still open after this spike

- Why no title was generated for an API-created session in the Mistral run (minor; affects only the size of the parent surplus, not the F4 verdict).
- Whether a new prompt on an orphaned session cleanly releases the old claim (relevant for FR-CON-10 if option 1 is not chosen).
- Upstream issue for the stdio/service claim conflict (not filed; nothing was posted externally).

[v-server-process]: https://github.com/sst/opencode/blob/v2.4.1/packages/cli/src/server-process.ts
[v-standalone]: https://github.com/sst/opencode/blob/v2.4.1/packages/cli/src/services/standalone.ts
[v-server-conn]: https://github.com/sst/opencode/blob/v2.4.1/packages/cli/src/services/server-connection.ts
[v-server-proc]: https://github.com/sst/opencode/blob/v2.4.1/packages/server/src/process.ts
[v-restart]: https://github.com/sst/opencode/blob/v2.4.1/packages/core/src/session/execution/restart.ts
[v-db-path]: https://github.com/sst/opencode/blob/v2.4.1/packages/cli/src/database-path.ts
[v-config]: https://github.com/sst/opencode/blob/v2.4.1/packages/core/src/config.ts
[v-instr]: https://github.com/sst/opencode/blob/v2.4.1/packages/core/src/config/plugin/instruction.ts
[v-projector]: https://github.com/sst/opencode/blob/v2.4.1/packages/core/src/session/projector.ts
[v-title]: https://github.com/sst/opencode/blob/v2.4.1/packages/core/src/session/title.ts
