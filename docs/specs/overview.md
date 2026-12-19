---
title: "Specs overview: OpenCode extension for VSCode"
doc_type: spec
spec_id: SPEC-OVR
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-14
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
inputs:
  - ../prd/spike-results.md
baseline:
  opencode: "2.4.x (release tags v2.4.1, v2.4.2, v2.4.3)"
  vscode_api: "vscode.d.ts 1.149 (minimum engine: see ADR-4)"
relates_to:
  - traceability.md
  - state-machines.md
---

# Specs overview

## 1. Purpose and reading order

The specs describe **how** the extension meets the PRD v0.6 requirements. The PRD stays the source of truth for **what**. Every spec item traces to one or more PRD IDs; the full mapping is in [traceability.md](traceability.md). To explain the extension to someone new, start with [state-machines.md](state-machines.md): every state machine of the code as a diagram, with what the user sees in each state.

| File | Component | PRD areas |
| --- | --- | --- |
| `overview.md` | Architecture, conventions, OpenCode API baseline | all |
| `instance-lifecycle.md` | Instance manager | CON, NFR-SEC-01/-02/-05, NFR-ENV, NFR-REL-07 |
| `api-client-state.md` | API client, event stream, session store | CON-04/-05/-13, SES-05, NFR-COMP, NFR-REL-01 |
| `chat-editor.md` | Chat editor (webview) incl. input, context, Mermaid | CHAT, CTX, UI-02/-04, NFR-SEC-06, NFR-UX-01 |
| `changes-review.md` | Review manager | CHG |
| `permissions-modes.md` | Permission broker, approval and review modes | PERM |
| `sessions-statusbar.md` | Sessions view, Status Bar, badge, Quick Pick, commands (the Status view of MCP servers and providers is SPEC-CFG-08 in `client-instructions-config.md`) | SES, UI |
| `subagents.md` | Child sessions and subagent blocks | SUB |
| `client-instructions-config.md` | Client instructions, models, agents, OpenCode config | CFG |
| `i18n-a11y-logging.md` | Localization, accessibility, logging, bug report (deferred after v1.0.0) | NFR-UX, NFR-REL-02..06 |
| `distribution-docs-testing.md` | Packaging, user guide, test strategy, version pinning | NFR-DIST, NFR-DOC, NFR-COMP-01/-04 |
| `state-machines.md` | All state machines of the code as diagrams, with what the user sees (no spec items) | |
| `adr/` | Architecture decision records | |

## 2. Conventions

- **Spec IDs:** `SPEC-<COMP>-NN`, e.g. `SPEC-INST-03`. Component codes: `INST`, `API`, `CHAT`, `CHG`, `PERM`, `SES`, `SUB`, `CFG`, `PLAT` (i18n, a11y, logging), `DIST`. IDs are never reused.
- **Each spec item** has: `Traces` (PRD IDs), behaviour, interfaces (OpenCode routes, VSCode API), and acceptance criteria `AC-n` in Given/When/Then form.
- **Compound PRD rows** are split into sub-IDs in the specs only, e.g. `FR-CHAT-16.1`. The PRD is not changed. Sub-IDs and their wording are listed in [traceability.md](traceability.md#split-prd-rows).
- **Scope:** Must requirements are specified in full. Should and Could requirements get only an extension point (a sentence on where they plug in), so v1 design does not block them.
- **OpenCode references** cite release tags (`v2.4.1`, `v2.4.2`, `v2.4.3`), never unreleased commits (NFR-COMP-04). Routes are written as in the OpenAPI document (`/api/session/{sessionID}/...`).
- **Markers:** `[VERIFY]` = assumption to confirm in implementation (contract test), `[EXPERIMENTAL]` = route or flag under `/api/experimental` or an experimental config key.
- **Settled items** name the OpenCode versions and the contract test that pins them, e.g. (2.4.1–2.4.3, `probes-session` "OS-1: ..."): the test file in `tests/contract/` and the test title. The test fails when a listed version behaves differently (SPEC-DIST-04).

## 3. Architecture

### 3.1 Process and deployment model

- The extension runs as a **workspace extension** (`"extensionKind": ["workspace"]`). In a DevContainer, Remote-SSH, WSL or Codespace, the extension host runs on the remote side next to the workspace (FR-CON-01, NFR-ENV-01, NFR-SEC-01).
- Per window, the extension starts **its own OpenCode instance** as a child process: `opencode serve --stdio --port 0` with a random password and its own database (`OPENCODE_DB`). The instance ends when the extension host ends (stdin EOF), also on a crash (FR-CON-02, -07, -09; spike F1).
- The instance listens on `127.0.0.1` only. Only the extension host talks to it. The webview never connects to OpenCode; all traffic passes through `postMessage` (NFR-ENV-03, Codespaces browser client).
- An existing, user-configured instance (FR-CON-03, Should) replaces the child process; everything above the instance manager stays the same.

```mermaid
flowchart LR
  subgraph UI["VSCode UI side (local machine or browser)"]
    W["Chat editor webviews"]
    N["Native UI: Sessions view, Status view, Status Bar, Quick Pick, diff editor"]
  end
  subgraph WS["Workspace side (local, container or remote)"]
    subgraph EH["Extension host"]
      IM["Instance manager"]
      AC["API client + event stream"]
      ST["Session store"]
      PB["Permission broker"]
      RM["Review manager"]
      IN["Instructions manager"]
      CE["Chat editor controller"]
    end
    OC["OpenCode serve --stdio (own DB)"]
    FS["Workspace files"]
  end
  W <-- postMessage --> CE
  N --- ST
  IM -- spawn, stdin lease --> OC
  AC -- HTTP + SSE 127.0.0.1, Basic auth --> OC
  AC --> ST
  ST --> PB
  ST --> RM
  ST --> CE
  IN -- instructions file --> OC
  OC --> FS
  RM --> FS
```

### 3.2 Components

| Component | Responsibility | Spec |
| --- | --- | --- |
| Instance manager | Find the binary, check the version, spawn, health, stop, restart, logs, Workspace Trust gate | 01 |
| API client | Typed HTTP calls, Basic auth, lenient decoding, SSE connection with heartbeat and reconnect | 02 |
| Session store | Single in-memory model of sessions, messages, parts, status, permissions, forms, todos, usage; built from REST snapshots plus SSE events; source for all views | 02 |
| Chat editor controller | One `WebviewPanel` per session, serializer for restore, host side of the webview protocol | 03 |
| Webview app | Rendering of history, streaming, tool blocks, Mermaid, diffs, input box with mentions and slash commands | 03 |
| Review manager | Changed files per message and task, accept/discard, revert and undo revert, conflict handling, result summary | 04 |
| Permission broker | Permission and form prompts, approval mode "unattended" auto-reply, review mode "per change" holds, session-scoped "allow always" | 05 |
| Sessions UI | Sessions tree view, Status view (MCP servers and providers, read-only except Log In to MCP Server, SPEC-CFG-08), Status Bar item, Activity Bar badge, Quick Pick, notifications | 06 |
| Subagent tracker | Parent/child mapping, subagent blocks, task-end detection, cascading cancel | 07 |
| Instructions manager | Client instruction levels, combined file for the instance, models and agents, config status | 08 |
| Platform | Commands and keybindings, l10n, accessibility helpers, log channels, bug report (deferred after v1.0.0) | 09 |

### 3.3 State ownership

| State | Owner | Persistence |
| --- | --- | --- |
| Sessions, messages, diffs, snapshots, saved approvals | OpenCode | Extension's own OpenCode DB |
| Approval mode, review mode, review state per change | Extension | `Session.metadata` keys under `vscodeExt.*`; OpenCode copies the parent's metadata into a child session when it creates it and never updates the copy (2.4.1–2.4.3, `probes-session` "OS-1: a child session copies the metadata of its parent at creation and keeps its own copy") |
| Session-scoped "allow always" grants | Extension | Memory, plus the workspace state so a reload keeps them; only grants this VS Code made count (owner decision 2026-12-05, #86) |
| Open chat editors and their scroll/input draft | VSCode | Webview serializer state (`getState`/`setState`) |
| Client instructions: user level | Extension | File in `globalStorageUri` |
| Client instructions: workspace level | Extension | File in `storageUri` |
| Client instructions: project level | Repository | `.opencode/vscode-instructions.md` (committable; see SPEC-CFG) |
| Settings | VSCode | `opencode.*` configuration keys |

### 3.4 Webview protocol (overview)

Typed messages, versioned with a `protocol` number so a restored webview from an older extension version can be rebuilt instead of misread.

- Host to webview: `init` (session snapshot, l10n strings, settings), `patch` (batched store deltas), `prompt` (permission, form, review hold), `theme`, `focusInput`, `addDraft` (the draft of a merged restored tab, SPEC-CHAT-01), `run` (a webview command ran, such as copy code or send, FR-UI-01), `result` (how a send, cancel or retry ended, SPEC-CHAT-05), `paths` (which file link candidates of a message are files, SPEC-CHAT-12).
- Webview to host: `ready` (loaded, asks for `init`), `send`, `cancel`, `command` (FR-UI-01), `reply` (permission/form/review), `resolvePaths` (the file link candidates of a message, SPEC-CHAT-12), `openDiff`, `openLink` (http(s) only, SPEC-CHAT-11), `copy`, `stateSaved`, `inputFocus` (the input box got or lost the focus; sets the keybinding context, SPEC-SES-06), `pageFocus` (the page got or lost the focus outside its fields and lists; the context of F2 and Delete, issue 202), `loadOlder` (the history was scrolled to the top; SPEC-API-10).
- **Untrusted sender:** the webview renders model output, so the host treats every message as untrusted: `command` accepts only an allowlist of `opencode.*` commands; session, message and request IDs must exist in the store; `resolvePaths`, the `path` of `opencode.chat.openFile` and `openDiff` accept only paths inside the workspace folders that the host resolved itself, again on each click (SPEC-CHAT-12).
- Details in SPEC-CHAT.

## 4. OpenCode API baseline (v2.4.x)

Route presence was checked in the released 2.4.2 binary; semantics come from the v2.4.1 spike and source reading at tag `v2.4.1`. The whole V2 HttpApi is labelled "Experimental HttpApi surface for selected instance routes" (A-1), so every route below is covered by contract tests (SPEC-DIST). The routes and fields v0.2.0 reads are pinned for 2.4.1–2.4.3 in `tests/contract/baseline.test.ts`.

- **Catalog loads lazily:** `GET /api/agent`, `/api/model`, `/api/provider` and `/api/integration` return empty lists (or 404 for one ID) until the instance has loaded the location's catalog in the background; `agent.updated`, `model.updated`, `provider.updated` and `integration.updated` announce it. The extension refetches on these events instead of trusting the first answer (2.4.1–2.4.3, `baseline` "lists the configured provider and model in /api/provider, /api/model and /api/model/default").

| Route / event | Used for | Specs | Note |
| --- | --- | --- | --- |
| `GET /api/info` | Version check, health | INST | |
| `GET /api/event` (SSE) | All live updates | API | No replay; resync after reconnect. Events are `{id, created, type, data}` (`data.sessionID`); `server.connected` comes first, the heartbeat is the SSE comment `: heartbeat` every 15 s (2.4.1–2.4.3, `store` "reduces a full turn to the expected store state, and logs no prompt text") |
| `GET/POST /api/session`, `GET/PATCH/DELETE /api/session/{sessionID}` | List, create, rename, metadata, delete | SES, API | List pages with `limit` and `cursor` (`cursor.next`). List filters by `parentID` (`?parentID=null`: root sessions only) in 2.4.1–2.4.3 (`baseline` "runs subagents as child sessions and lists them by parentID"); `?parentID=<id>` lists the direct children only, with `cursor {previous, next}` like the unfiltered list (`probes-subagents` "P1"). `DELETE` of a session also interrupts and deletes its descendants (`probes-subagents-depth` "P6"). `PATCH` takes metadata up to 10 MB and the event and `GET` carry it whole (2.4.1–2.4.3, `probes-review` "P12 …"). `PATCH {permissions}` replaces the session rules whole (0 to 1,000 rules) and sends `session.permissions {sessionID, permissions}`; `null` or no key keeps them, without an event (2.4.1–2.4.3, `baseline` "replaces the session rules with PATCH {permissions} …", `probes-per-change` "P3 …"; SPEC-PERM-06) |
| `GET /api/session/active` | Running sessions | API, SES | `{data: {<sessionID>: {type: "running"}}}`; only executions of this process (`probes-instance` "do not see, stop or resume each other's turns, and both can run the same session") |
| `GET /api/session/{sessionID}/message` | History, paged | API, CHAT | |
| `POST /api/session/{sessionID}/prompt` | Send, queue (`delivery`) | CHAT | |
| `GET/PATCH/DELETE /api/session/{sessionID}/inbox[/{inboxID}]` | Queued messages | CHAT | `PATCH` takes only `{delivery}`; steering one held item of an idle session sends all of them (SPEC-CHAT-05, -07). A subagent result is a `synthetic` item (`steer`) with `payload.metadata {source: "subagent", childID, agent, state}`; a prompt to a child is accepted while it is idle or working (`probes-subagents-results` "P3", "P4") |
| `POST /api/session/{sessionID}/interrupt` | Cancel | CHAT, SUB | Does not stop children |
| `POST /api/session/{sessionID}/command` | Slash commands | CHAT | `{name, text, files?, agents?, skills?, delivery?}` (SPEC-CHAT-08) |
| `GET /api/command` | Slash command list | CHAT | `{name, description?}` only (SPEC-CHAT-08) |
| `POST /api/session/{sessionID}/compact` | Compaction | CHAT, SES | |
| `POST /api/session/{sessionID}/agent`, `/model` | Switch agent and model | CFG | Effective from next model step |
| `GET /api/session/{sessionID}/diff` | Turn diffs: `context=3` per step, whole files after the turn | CHG | `?from=<user message ID>&to=…&context=<integer ≥ 0>`; without `from` the newest turn, without `context` whole files. `{data: [{file, status, additions, deletions, patch}]}` sorted by path, `file` relative to the Git root, git patches; binary files `patch: ""` 0/0; the patches of one call share a 10 MB cap (later files get a header-only placeholder); no `more`. Needs Git and snapshots, otherwise `[]` (2.4.1–2.4.3, `probes-review` "P1 …", "P2 …", "P3 …", "P5 …"; SPEC-CHG-01) |
| `POST /api/session/{sessionID}/revert/stage`, `/revert/commit`, `DELETE .../revert` | Revert, undo revert | CHG | Stage `{messageID, files?}` restores at once and answers `{messageID, snapshot, files}` (`session.revert.staged`); `DELETE` puts the files back, also over the user's edits (`session.revert.cleared`); commit drops the messages, keeps the files (`session.revert.committed`); a new prompt commits first, a steered held item does not. 409 `SessionBusyError` while the session works (2.4.1–2.4.3, `probes-review` "P6 …", "P7 …", "P8 …"; SPEC-CHG-07) |
| `POST /api/session/{sessionID}/synthetic` | Tell the agent about a discard | CHG | `{text, resume: false}` on an idle session waits in the inbox (`synthetic`, `steer`) and starts no turn; the next prompt carries it. While busy it joins the next step (2.4.1–2.4.3, `probes-review` "P9 …"; SPEC-CHG-05) |
| `[EXPERIMENTAL]` `POST /api/experimental/fs/watch`, `DELETE …/fs/watch` | Watch the files the agent changed that are open in an editor | CHG | `?location[directory]=<folder>` `{path}` relative to it, 204; a watch lasts 24 hours and makes OpenCode send `filesystem.changed` for the file (2.4.1–2.4.3, `probes-review` "P10 …"; SPEC-CHG-08) |
| `GET /api/permission/request` | All pending permissions (resync) | API | `{location, data: [<request as in permission.asked>]}`; per session `GET /api/session/{sessionID}/permission` gives `{data: [...]}` (2.4.1–2.4.3, `baseline` "asks for permissions and takes replies (SPEC-PERM)") |
| `GET /api/session/{sessionID}/permission`, `POST .../permission/{requestID}/reply` | Permission prompts | PERM | Reply body `{decision: "once" \| "always" \| "reject", message?}`. The assistant message ID is `source.messageID` in `permission.asked`. There is no `permission.rejected` event: a reject is `permission.replied` with `reply: "reject"` (2.4.1–2.4.3, `probes-session` "SPEC-PERM: a rejected permission is a permission.replied event with reply reject; no permission.rejected") |
| `GET /api/permission/saved?projectID=`, `DELETE /api/permission/saved/{id}`, `GET /api/location` | Detect, list and remove saved approvals; the project of a folder | PERM | One project per list (without `projectID` that of the request's location), all in one response; no bulk delete; DELETE answers 204 also for an ID that is gone; no events (SPEC-PERM-09; 2.4.1–2.4.3, `probes-permissions` and `saved-approvals` "SPEC-PERM-09 (P6): …") |
| `GET /api/form`, `/api/session/{sessionID}/form[/{formID}[/reply]]` | Questions and forms | PERM | |
| `POST /api/session/{sessionID}/fork` | Fork (Should) | SES | The fork has new message IDs and its own turn diffs (2.4.1–2.4.3, `probes-review` "P3 (SPEC-CHG-01): a fork has new message IDs …") |
| `GET /api/agent`, `/api/model`, `/api/model/default`, `/api/provider` | Pickers, defaults | CFG | Once the catalog has loaded, an agent's `permissions` are OpenCode's built-ins, then the config's top-level rules, then its own (2.4.1–2.4.3, `probes-per-change` "P3 … `GET /api/agent` lists …"; SPEC-PERM-06) |
| `GET /api/config` | The config documents and their rules | PERM, CFG | A bare array `[{type: "document", path, info}, {type: "directory", path}]`, lowest priority first, `OPENCODE_CONFIG_CONTENT` last without `path` (the files: SPEC-CFG-01 "Probe results"; 2.4.1–2.4.3, `probes-instructions` "P1 (SPEC-CFG-01, the [VERIFY] file list) …"); `info` holds the document's keys (`permissions`, `agents`). A change of the user config sends `config.updated`, then `agent.updated` (2.4.1–2.4.3, `baseline` "replaces the session rules with PATCH {permissions} …", `probes-per-change` "P3 …") |
| `GET /api/mcp`, `/api/integration`, `/api/credential` | MCP and provider status | CFG | `GET /api/mcp` and `/api/integration` are read by the Status view while it is shown (SPEC-CFG-08, `probes-status`); `/api/credential` never (clear-text secrets) |
| `GET /api/fs/find` | @-mention search fallback | CHAT | Primary: `workspace.findFiles`, an index of at most 50,000 files; the finder beyond it. It ignores `.gitignore`, `files.exclude` and hidden files, so the extension filters its entries (SPEC-CHAT-09) |
| SSE `session.*`, `permission.*`, `form.*`, `mcp.status.changed`, `filesystem.changed` | Live state | API | Unknown types ignored and logged. Each instance sends only its own events, also when two share a database. `filesystem.changed {file, event}` comes only for files watched with `[EXPERIMENTAL]` `POST /api/experimental/fs/watch` (2.4.1–2.4.3, `probes-review` "P10 (F6, SPEC-CHG-08) …") |
| `[EXPERIMENTAL]` `experimental.todo` config key | Todo tool | CHAT, CFG | Set via `OPENCODE_CONFIG_CONTENT`, which wins over a user's `false`, so only when no config file sets `false` (SPEC-CFG-01). The tool is `todowrite` (no `todoread`), for the root session and its subagents; input `{todos: [{content, status}]}`, result `metadata: {todos, truncated: false}`, nothing cut; no todo route or event. `OPENCODE_FLAGS=todo` also turns it on, over any `false`, and is not used (2.4.1–2.4.3, `probes-todo` "P5 …", "P6 …"; SPEC-CHAT-13) |
| `[EXPERIMENTAL]` `/api/experimental/session/stats`, `/export`, `/import` | Could requirements only | | Not used in v1 |

Not used in v1: per-session instruction entries (not inherited by subagents, spike F2), `GET /api/experimental/flag` (absent in 2.4.1).

## 5. Settings (initial list)

| Key | Default | Specs |
| --- | --- | --- |
| `opencode.binaryPath` | `""` (search `PATH`) | INST |
| `opencode.reviewMode.default` | `perTask` | CHG (FR-CHG-17; per model/agent = FR-CHG-13 Should) |
| `opencode.diff.maxTextSizeKB` | `512` | CHG (FR-CHG-18) |
| `opencode.instructions.default.enabled`, `.user.enabled` (application scope), `.workspace.enabled`, `.project.enabled` (window scope) | `true` | CFG (SPEC-CFG-03, v0.8.0) |
| `opencode.instructions.user`, `opencode.instructions.defaultOverride` (application scope, multi-line text) | `""` | CFG (SPEC-CFG-03, owner decision 2a on #19, v0.8.0) |
| `opencode.instructions.defaultOverrideBase` (application scope; written by the extension with the override: the SHA-256 of the shipped default it was made from) | `""` | CFG (SPEC-CFG-03, #393, v0.8.0) |

## 6. Cross-cutting rules

- **Lenient decoding (NFR-COMP-02):** responses and events are parsed as plain JSON and checked only for the fields the extension needs. Unknown event types are logged at debug level and ignored; unknown parts and tools render with a generic block.
- **Errors:** every failed OpenCode call surfaces in the place the user acted (chat editor, view, Notification) with the OpenCode error type and message; never only in the log.
- **No user-config writes (FR-CFG-09, NFR-REL-07):** the extension never writes `opencode.json`, the user's instructions or AGENTS.md. It changes OpenCode behaviour only through spawn environment, session API calls and its own files.
- **Workspace Trust (NFR-SEC-05):** no instance is started and no connection made while the workspace is untrusted.

## 7. Open spec items

| ID | Item | Where |
| --- | --- | --- |
| OS-1 | Exact `Session.metadata` inheritance by child sessions in 2.4.x: SETTLED 2026-12-01, copied at child creation, never updated afterwards (2.4.1–2.4.3, `probes-session` "OS-1: ..."); at depth 2 a grandchild copies the metadata its own parent has at that moment (`probes-subagents-depth` "P5") | Contract test, SPEC-PERM, SPEC-CHG-11 |
| OS-2 | Whether a new prompt on an interrupted session releases the old execution claim cleanly in its own DB: SETTLED 2026-12-01, yes; after stdin EOF and after SIGKILL nothing resumes the old turn, pending permissions are gone, and a new prompt runs exactly once (2.4.1–2.4.3, `probes-session` "OS-2: ...") | Contract test, SPEC-INST-07 |
| OS-3 | Error type for a terminal context overflow: SETTLED 2026-12-01, no own type; OpenCode compacts first (`session.compaction.started`, `.failed`), then fails with `provider.invalid-request` (status 400) (2.4.1–2.4.3, `probes-errors` "OS-3: ...") | SPEC-CHAT-16 |
| OS-4 | Upstream issue for stdio/service claim conflict: out of scope for these specs | - |
| OS-5 | Where 2.4.x stores provider credentials, OAuth and MCP tokens (DB or files); decides whether the own DB hides existing logins. FINDING 2026-12-01: in the database (table `credential`, also MCP OAuth tokens), so the own DB hides logins of the user's default DB; details in SPEC-INST-03. DECIDED 2026-12-01 by the owner: one database per workspace plus a guided login (`opencode.auth.login`, a terminal with `opencode auth login --server <url>`); no shared database (SPEC-INST-03) | Contract test, SPEC-INST-03, SPEC-CFG-09 |
| OS-6 | Page-wide `style-src 'unsafe-inline'` for Mermaid: DECIDED 2026-11-29, accepted, no iframe | SPEC-CHAT-11 |
