---
title: "Spec: Client instructions, models, agents and OpenCode configuration"
doc_type: spec
spec_id: SPEC-CFG
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-07
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [FR-CFG-01, FR-CFG-02, FR-CFG-03, FR-CFG-04, FR-CFG-05, FR-CFG-06, FR-CFG-07, FR-CFG-08, FR-CFG-09, FR-CFG-11, FR-CFG-12, FR-CFG-13, FR-CFG-14, FR-CFG-15, FR-CFG-16, FR-CFG-17, FR-CHAT-16]
extension_points: [FR-CFG-10]
relates_to: [overview.md, instance-lifecycle.md, state-machines.md]
---

# Spec: Client instructions, models, agents and OpenCode configuration

The provider check of SPEC-CFG-09 as the code builds it, with what the user sees in each state: [state-machines.md](state-machines.md#7-provider-check).

## SPEC-CFG-01 Instance configuration

**Traces:** FR-CFG-03, FR-CFG-09, FR-CHAT-16.2, FR-CFG-06.2

- OpenCode loads the user's global and project configuration itself (FR-CFG-03). The extension has no OpenCode configuration of its own and never writes the user's files.
- At spawn, `OPENCODE_CONFIG_CONTENT` (SPEC-INST-03) contains only keys the extension owns:

```json
{
  "instructions": ["<storageUri>/instructions/combined.md (empty window: <globalStorageUri>/instructions/no-workspace-combined.md)"],
  "experimental": { "todo": true }
}
```

- This layer ranks above user and project config; `instructions` arrays of all layers are unioned, so the user's own instructions stay (spike F2, FR-CFG-09).
- **Todo (FR-CHAT-16.2):** `experimental.todo` is set only if the user's configuration does not set it to `false` explicitly. Before spawn, the extension reads the OpenCode config files that 2.4.x loads (global `opencode.json`/`opencode.jsonc` in the OpenCode config dir, the file in `OPENCODE_CONFIG` if set, project `opencode.json`/`opencode.jsonc` and `.opencode/` in the folder) with a JSONC parser; the exact list is in "Probe results" below. If any sets `experimental.todo: false`, the key is omitted. Parse errors mean "not set".
- After start, `GET /api/config` is read and logged at debug level (effective `instructions` and `experimental.todo`) to support troubleshooting.

**Probe results (#389; OpenCode 2.4.1, 2.4.2 and 2.4.3; `tests/contract/probes-instructions.test.ts` and, for the todo tool, `probes-todo.test.ts`; tests cited by the start of their name)**

- **Sources and order** ("P1 (SPEC-CFG-01 AC-1, FR-CFG-09): a global AGENTS.md, …"): every instruction source is in the system prompt, one block, each as `Instructions from: <path>` and its text, a blank line between: the global `AGENTS.md`, the project `AGENTS.md`, then the `instructions` of the config layers from the lowest to the highest (user config, project `opencode.json`, `OPENCODE_CONFIG_CONTENT`). The client instructions come last. Nothing goes into the user message; the user config file is byte-identical afterwards.
- **The config files** ("P1 (SPEC-CFG-01, the [VERIFY] file list): …"): `GET /api/config?location[directory]=<folder>` answers a bare array, lowest priority first: the global `opencode.json`, then `opencode.jsonc`, in `$XDG_CONFIG_HOME/opencode` (with `OPENCODE_CONFIG_DIR` that folder instead, and the global folder is then not read at all); the file in `OPENCODE_CONFIG` (with or without `OPENCODE_CONFIG_DIR`); the `opencode.json` of every folder above the session folder, from the top down ("P1 (SPEC-CFG-01, the folders above): …"; probed up to three folders above: the search does **not** stop at the root of a Git repository, whether the session folder is the repository root, a subfolder of it, or a repository lies between the session folder and the folders above; how far up it goes beyond the probed folders is not pinned); the folder's `opencode.json`, `opencode.jsonc`, `.opencode/opencode.json` and `.opencode/opencode.jsonc`; `OPENCODE_CONFIG_CONTENT` last, a `document` without `path`. `config.json` and `~/.opencode/opencode.json` are not read. Every file may be JSONC (comments, trailing commas). The pre-spawn read for `experimental.todo` reads exactly these.
- **`OPENCODE_CONFIG_CONTENT`** ("P4 (SPEC-CFG-01, FR-CFG-09): …"): one variable, one layer: the extension's keys and a user's go into one merged object; there is no second layer (`GET /api/config` shows its keys as given, `model` split into `{providerID, model}`). It is read as JSONC. A value that is no JSON object (not JSON, empty, an array, `null`, a number, a string, `true`) is dropped without a word: no document, nothing on stderr, the instance starts and answers.
- **The todo tool** ("P5 (SPEC-CFG-01 AC-2, AC-3, F6): …"): off by default; `experimental.todo: true` in any layer turns it on for the root session and its subagents. The tool is `todowrite` only (no `todoread`). `OPENCODE_CONFIG_CONTENT` `true` wins over an explicit `false` in the user or the project config. `OPENCODE_FLAGS=todo` turns it on too, does **not** yield to an explicit `false` (user config, project config, `OPENCODE_CONFIG_CONTENT`), and `GET /api/config` does not show it: the extension keeps a user's `false` only by the pre-spawn read above, not with the flag.

**Acceptance criteria**

- AC-1 Given a user config with `instructions: ["mine.md"]`, then the model receives both `mine.md` and the client instructions, and the user config file is byte-identical afterwards (contract test with mock LLM, as in spike F2).
- AC-2 Given a user config with `experimental.todo: false`, then the instance has no `todowrite` tool.
- AC-3 Given no setting for todo, then parent and child sessions have the `todowrite` tool.

## SPEC-CFG-02 Todo with an existing instance

**Traces:** FR-CHAT-16.3

- Applies only once FR-CON-03 (Should) is implemented. With a user-configured instance, the extension reads `GET /api/config`; IF `experimental.todo` is not `true`, THEN the chat editor shows once per workspace: "The agent's todo list is off in this OpenCode server. Set `experimental.todo: true` in your OpenCode config to see it here." with "Open guide".

## SPEC-CFG-03 Instruction levels and storage

**Traces:** FR-CFG-07, FR-CFG-08

| Level | Stored in | Edited by | Disable |
| --- | --- | --- | --- |
| Default | Shipped in the extension (`dist/instructions/default.md`); optional override in `<globalStorageUri>/instructions/default.override.md` | "Edit default" creates the override from the shipped text | `opencode.instructions.default.enabled` (application scope) |
| User | `<globalStorageUri>/instructions/user.md` | "Edit user instructions" | `opencode.instructions.user.enabled` (application scope) |
| Workspace | `<storageUri>/instructions/workspace.md` (not committed) | "Edit workspace instructions" | `opencode.instructions.workspace.enabled` (workspace scope) |
| Project | `.opencode/vscode-instructions.md` in the session folder (committable) | "Edit project instructions" (creates the file with a header comment if missing) | `opencode.instructions.project.enabled` (workspace scope) |

- Editing opens the file in a normal text editor; saving triggers SPEC-CFG-04.
- **Updates (FR-CFG-08):** extension updates replace only the shipped default; override, user, workspace and project files are never touched by an update.
- **Reset (FR-CFG-08):** "Reset default instructions" deletes the override after confirmation; the shipped default applies again. If the shipped default changed since the override was created, the editor of the override shows a notice "A newer default is available" with "Compare" (diff shipped vs override).
- Commands: `opencode.instructions.edit` (Quick Pick of the levels), `opencode.instructions.reset`, `opencode.instructions.showCombined`.

**Acceptance criteria**

- AC-1 Given the user edits the user level and the extension updates, then the user level text is unchanged.
- AC-2 Given an override of the default, when the user resets, then the combined instructions contain the shipped default again.
- AC-3 Given the project level is disabled in workspace settings, then its text is not in the combined instructions.

## SPEC-CFG-04 Combined instructions file

**Traces:** FR-CFG-14, FR-CFG-06.2, FR-CFG-09, FR-CFG-16

- The extension writes `<storageUri>/instructions/combined.md` (the single path in `instructions`, SPEC-CFG-01): enabled levels in the order default, user, workspace, project, each preceded by a heading `## VSCode client instructions: <level>`. A disabled level is left out. All disabled: the file contains one comment line, so the path stays valid.
- **Project level and trust (FR-CFG-16):** the project level is included only while `workspace.isTrusted`. (While untrusted the instance does not run at all, SPEC-INST-10; the rule also guards the file content if trust is revoked later.)
- Rewritten on: start, save of any level file (a `FileSystemWatcher` covers the project file, including changes by Git checkout), a change of the enable settings, trust changes.
- OpenCode reads the file again for the next message without a restart, for root and child sessions (spike F2). So changes apply from the next message, including child sessions (FR-CFG-14).

**Probe results (#389; OpenCode 2.4.1, 2.4.2 and 2.4.3; `tests/contract/probes-instructions.test.ts`)**

- **When a change arrives** ("P2 (SPEC-CFG-04 AC-2, FR-CFG-14): …"): OpenCode watches the instruction files; a change reaches the model once its watcher has seen it, about 100 to 150 ms after the write (measured by hand on 2.4.1, not pinned: the probes send messages until the change shows). A message sent sooner may still have the old text. Two writes with no message between reach the model as one update with the last text, and the first text never reaches it (pinned for two atomic writes right after each other). "From the next message" holds for a message sent after the watcher saw the change; the 500 ms debounce of #391 is longer.
- **How it arrives:** as a user message `<system-update>`, `The instructions changed:` and the `Instructions from: <path>` block of each file that changed, right before the prompt; the system prompt keeps the first text (prompt caching survives). In a running turn ("P2 (SPEC-CFG-04, FR-CFG-14): in a running turn, …") it is added after the tool result, in the next step of the same turn. The same text written again sends nothing; an atomic write (a temporary file renamed over it) is seen every time, and so is a write in place (which truncates first, so the watcher may see the empty file; #391 writes atomically).
- **The event** `session.instructions.updated` `{sessionID, delta, text?}` ("P1 (SPEC-CFG-01 AC-1, FR-CFG-09): …", "P2 (SPEC-CFG-04 AC-3): …"): the first turn of every session (root or subagent) lists every section of the system prompt with its SHA-256 (`core/codemode`, `core/skill-guidance`, `core/instructions` while an instruction file exists, `core/date`, `core/environment`) and has no `text`; a change has `delta: {"core/instructions": <hash>}` and the `text` the model gets inside `<system-update>`. It comes after `session.execution.started`, before `session.inbox.delivered`.
- **The history:** every event with a `text` is also a message of its own in `GET /api/session/{id}/message`, `{id: "msg_…", type: "system", text, description: "Instructions updated: core/instructions", metadata: {notice: "instructions", instructionSources: ["core/instructions"]}, time}`, not a part of an assistant message; the first turn's event adds none. This is the message #391 draws as one quiet line (F3).
- **Emptied, removed, created again** ("P2 (SPEC-CFG-04): a removed file …", "P3: a file missing at the start …"): an emptied file stays a source (its header with no text). A removed file sends "The instructions from <path> no longer apply."; when the last one is gone, `delta: {"core/instructions": "removed"}` and "Previously loaded instructions no longer apply.". A file created again at the same path, or missing at the start and created later, is not seen by itself (not for 1.5 s, not in a new session); it comes only with the next change of another instruction file (as "New instructions apply from:" and its block, before the files that changed); a restart was not probed. A missing file is no error (nothing on stderr). So #391 writes `combined.md` before the spawn and never deletes it while the instance runs: every rewrite is an atomic rename over it.
- **Sizes and paths** ("P2, P3 (FR-CFG-14): 1 MB written …", "P3: a file of …", "P3: an absolute path …", "P3: a pattern …"): OpenCode cuts nothing: files of 1 MB and 10 MB are in the system prompt whole, a 1 MB change is in the update whole (the probes use a model with 100 M tokens of context; with 100,000 tokens, 1 MB overflowed it and OpenCode compacted, seen by hand and not pinned). The size limit is the extension's. An absolute path with spaces, non-ASCII characters, `*`, `?`, `[]` or `{}` is read as it is, and a folder such a glob would match is not read; a real pattern (`*.md`) is a glob. OpenCode does not read `.opencode/vscode-instructions.md` by itself ("P3: OpenCode does not read …").
- **Subagents** ("P2 (SPEC-CFG-04 AC-3): …"): a subagent started after a change has the new text in its system prompt; a resumed subagent gets the change as a `<system-update>` and as a `system` message of its own history.

**Acceptance criteria**

- AC-1 Given all four levels with text, then `combined.md` has them in the order default, user, workspace, project.
- AC-2 Given the user edits the workspace level between two messages, then the second message's model request contains the new text, without an instance restart (contract test with mock LLM).
- AC-3 Given a subagent runs, then its model request contains the combined instructions.

## SPEC-CFG-05 Shipped default content

**Traces:** FR-CFG-06.1, FR-CFG-15

- The shipped default tells the model, at least:
  - it works inside VSCode through the extension, not the TUI;
  - Markdown is rendered; fenced `mermaid` blocks are rendered as diagrams (prefer them for flows and architecture);
  - file paths written as `path` or `path:line` relative to the project root become clickable links;
  - the user sees tool calls, diffs and a todo list (when enabled) in the editor, and reviews changes according to the session's review mode.
- **Only existing capabilities (FR-CFG-15):** each statement in `default.md` is marked with a capability tag comment, e.g. `<!-- cap:mermaid -->`. A build test fails if a tag is not in the extension's capability registry (a constant list maintained with the features). The tags are stripped when writing `combined.md`.
- Language: English (model-facing), independent of the UI language.

**Acceptance criteria**

- AC-1 The build test fails when `default.md` contains a tag that is not registered.

## SPEC-CFG-06 Viewing the combined instructions

**Traces:** FR-CFG-17

- `opencode.instructions.showCombined` opens a read-only virtual document `opencode-instructions:/combined.md` with the exact text OpenCode receives, plus a header block listing each level with its state (enabled, disabled, empty, not trusted) and a link to edit it.

**Acceptance criteria**

- AC-1 Given the user level is disabled, then the combined view shows "user: disabled" and its text is absent.

## SPEC-CFG-07 Model and agent per session

**Traces:** FR-CFG-01, FR-CFG-02, FR-CFG-11, FR-CFG-12, FR-PERM-06

- **Model picker:** models from `GET /api/model`, grouped by provider, only providers that are usable (SPEC-CFG-09); shows name, context limit and cost per million tokens where known. **Agent picker:** agents from `GET /api/agent` with mode `primary` or `all`, not hidden, with description.
- **New session (FR-CFG-11):** model = the user's pick in the new-session flow if any, else the chosen agent's configured model, else `GET /api/model/default`. Agent = OpenCode's default agent unless picked. Both are passed to `POST /api/session`.
- **Compact buttons (issue 202):** the toolbar buttons of the model and the agent show an icon and the value only ("Claude Sonnet 5.5", "Build"); "Model: Claude Sonnet 5.5 (Anthropic)" and "Agent: Build" are their accessible names and the first line of their tooltips, the provider in brackets only where the catalog names it. Agent names read with a capital first letter, everywhere they are shown; the header reads "provider · model · agent" (SPEC-CHAT-02).
- **Switch during a session (FR-CFG-12):** `POST /api/session/{sessionID}/model` and `POST /api/session/{sessionID}/agent`. OpenCode applies them from the next model step, also within a running turn; the picker tooltip says "Applies from the next model step." The header updates on `session.model.selected` and `session.agent.selected`, so changes from other clients show too.
- **How v0.4.0 builds it** (#165; `src/api/pickers.ts`, `src/chat/pickerCommands.ts`, `src/webview/pickers.tsx`): the lists come from `GET /api/model`, `/api/provider`, `/api/integration` and `/api/agent` of the session root folder, read on connect and, once per burst, on every catalog event (`agent.updated`, `model.updated`, `provider.updated`, `integration.updated` and the credential events); an empty answer (the catalog loads lazily) is read again after 1, 2 and 4 s. Agents: `mode` `primary` or `all`, not `hidden`, at most 200 (the picker says how many more are not shown), names of at most 256 characters. Models: not `enabled: false`, of a provider that is set up (SPEC-CFG-09), by provider name, then model name; the providers whose models are not usable come last as "Not set up" and open the login. **Model picker (#204, replaces decision 1a.1):** a list in the page above the toolbar, like the agent and approval mode pickers (the shared listbox), opened by the "Model" button, by the header's model and by `/models` typed in the chat. A filter on top has the focus (a combobox): every word must be in the model's name, its provider or its ID, or in the name of a provider that is not set up. The models come in groups by provider; every entry names its provider, its ID (left out where the name is the ID; #218) and what OpenCode says of it ("Anthropic · claude-sonnet-5-5 · 200K context · $3 in, $15 out per 1M tokens", "free" for 0/0); the current model has a check mark and says so in its name ("Claude Sonnet 5.5, Anthropic, current"); the same model ID under two providers is two entries (#191); the providers that are not set up come last under "Not set up" ("Log in to use its models"), and choosing one runs the login (`opencode.provider.login`). Opening the list asks the host (`modelsQuery` without a `filter`), which reads the catalog again (#210) and answers with the first 500 models that match (`models`, `matched` the number of matches; #218); a change of the filter is a new `modelsQuery` with the `filter` (also an empty one) of its words with one space between (a trailing space is no change, an IME that composes sends none until it ends, at most 200 characters) after 150 ms without a key, which does not read the catalog again, and the host answers only the newest query (a query that comes while the opening still reads waits for that read; the host keeps the newest filter per chat editor, so an answer it sends later, when the lists change, is filtered the same way). The host drops a `filter` that is no string or has more than 200 characters (the field takes 200). The list keeps the previous answer until the answer to the newest query comes (no "Loading models..." in between; while the list is the answer to an older filter, Enter sends the pending query at once and chooses nothing, the list keys are ignored and nothing is announced), applies only answers to queries of the open list and never an older one after a newer, and puts the active entry on the current model only for the first answer of an opening (not for the answer to a cleared filter). The page says how many more match ("Type to narrow the list.") and how many models, and providers that are not set up, the host left out; the input box's polite announcer says "{0} models" (the models that match; the providers that are not set up are not counted) once per answer that changes it, or "No model matches the filter.". An answer without `matched` is an older host's (all models, unfiltered): the page filters it itself and sends no further query. Home and End in the filter move the caret (the ARIA editable combobox pattern); Up, Down, Page Up and Page Down move the list. While the list is open the host answers again when the lists or the current model change (the catalog read late, a login, a switch from the Command Palette). Choosing runs `opencode.session.selectModel` with `{model}` (provider and model ID); the host switches only to a model of its catalog (read again once if it is not there). **The Command Palette (#204):** Select Model and Select Agent show a Quick Pick with the same entries (provider on every model entry, the current one marked, the providers that are not set up last; the agents with their description), as Set Approval Mode does; the toolbar and `/models`, `/agents` open the lists in the page. **Agent picker:** the webview's listbox of the toolbar, opened by the "Agent" button, by the header's agent and by `/agents` typed in the chat; with `{agent}` the command switches. **Cycle (decision 1a.2):** `opencode.session.cycleAgent`, Ctrl+. / Cmd+. in a chat editor, goes to the next agent of the list and wraps; two quick presses go on from the first one's target (the event may come after the call returns, #41; the intent is kept for 3 s). **Variant (decision 1a.3):** a switch sends none; the label shows a variant in brackets and hides `default`. The picker buttons show the model and agent of the host (the store), never the one chosen, so a switch that failed does not show. Only an agent of the list and a model of the picker are sent (OpenCode checks nothing, probe P8); a failure is shown in the chat editor, its text made plain with `notifyText`. Protocol (v0.5.0: still 4 with `ModelsQueryMessage.filter`, `ModelsMessage.matched` and `ModelListStrings.count`, all optional, #218): `PROTOCOL` stays 3 in v0.4.0 (optional fields `ViewSession.agentPicker` (the session offers the pickers: a known root session of a host with them), `modelLabel`, `ChatStrings.pickers`, `CommandMessage.agent`; for the model list the new messages `modelsQuery` and `models`, `CommandMessage.model`, `PickerStrings.models` (with the optional `moreProviders`), `ModelsMessage.moreProviders`, and the run actions `agentList`, `modelList`); a host without the lists shows the header as plain text as before, and one without the strings of the model list keeps its Quick Pick behind the model button. **The agent list (#188, v0.5.0):** it is no part of the session, so a change of the session never carries up to 200 agents (each with a name of up to 256 and a description of up to 300 characters) to every chat editor: `InitMessage.agents` and, whole, `PatchMessage.agents` (a `ViewAgentList`: `list` and `more`) carry it once per chat editor and when the agents change; the host makes a new list object only when the agents' JSON changed, so a change of the models alone sends nothing; a chat editor gets it only while its session has `agentPicker`, so never a subagent's, and it comes again with a new `init` (the page was hidden and shown) or when a loading session becomes known; the webview shows the pickers only with the flag and the list. **Subagent sessions (owner decision, review of #184):** their parent chose their model and agent, so their chat editor gets no lists: no pickers, the header as plain text, and the three commands (also Ctrl+.), `/models` and `/agents` refuse with "The model and the agent cannot be changed in the chat of a subagent."

- An agent switch in review mode "per change" recomputes the edit rules (SPEC-PERM-06).
- **What OpenCode does (v0.4.0 probe P8, #163; 2.4.1–2.4.3, `probes-instance` "SPEC-CFG-07 (P8): switching the model and the agent", three tests):**
  - **Bodies:** `POST .../model` `{model: {providerID, id, variant?}}`, `POST .../agent` `{agent}`; both 204.
  - **OpenCode checks nothing.** A model that is not set up (a provider without a login, e.g. `anthropic/…`; `GET /api/model` lists only the models of providers that are set up, SPEC-CFG-09), one the catalog does not list, and one of a provider that does not exist are all 204, and the record shows them at once. The next turn then fails: `session.execution.failed`, `error {type: "provider.no-route", message: "Model unavailable: <provider>/<id>"}`, no request to a provider. An agent name is accepted the same way: a primary, a subagent-only (`general`, `explore`), a hidden primary, an internal one (`compaction`, `title`, `summary`) and an unknown one; a turn runs for all of them except the unknown, which fails with `{type: "unknown", message: "Agent not found: \"<name>\""}`. So the pickers filter in the client (the lists of the first bullet) and must not offer what the turn will refuse; and the header of a session that another client switched to a name the lists do not show has to show the name as it is.
  - **Record and events:** the session record (`GET /api/session/{id}`) has the new `model` and `agent` when the call returns; the event may come later (#41). A model switch without a `variant` leaves the record with `variant: "default"` (so a variant label must hide "default"). `session.model.selected` has `{sessionID, model, previous?}` (`previous` after the first switch, with its variant); `session.agent.selected` has `{sessionID, agent}`. Events come in the order of the calls, models and agents interleaved as they were sent. The next model request carries the new model (`model` of the request body); `GET /api/agent` entries have `mode` (`primary`, `subagent`, `all`) and `hidden` (the internal agents are `primary` and hidden), which is what the two filters use.
  - Not probed: a switch in the middle of a running turn (the claim of the second bullet rests on the source of the step loop, not on a test).

**Acceptance criteria**

- AC-1 Given agent `plan` has model X in config, when the user starts a session with agent `plan`, then the header shows model X.
- AC-2 Given a running session, when the user switches the model, then the next step's assistant message reports the new model (SPEC-CHAT-15).
- AC-3 Given the chat editor of a subagent session, then it shows no model or agent picker, and `opencode.session.selectModel`, `selectAgent` and `cycleAgent` change nothing there.
- AC-4 Given 0, 1, 100 and 1,000 models of 0, 1 and 30 providers, one model ID under two providers and a provider name of 200 characters, when the user opens the model list and types, then the list shows the models in groups by provider (at most 500, with how many more match), each entry names its provider, the current one is checked and named "…, current", the two entries of the same ID stay apart, and the filter finds models by name, ID and provider; Up, Down, Page Up, Page Down, Enter and Escape work in the filter, Home and End move its caret, and axe finds no violation in the four themes (#204; `tests/webview/model-list.test.tsx`, the `model-list` fixture of the E2E tests). AC-4a Given 0, 1, 100, 500, 501 and 20,000 models, a filter of 0, 1, 200 and 201 characters, one that matches 0, 1, 500 and 501 models, and providers that are not set up, when the user types in the filter, then the host answers at most 500 models with how many match and the providers that match, the message stays small (it was several MB at 20,000 models), the list keeps the previous answer until the newest comes (Enter chooses nothing from it), a key during the opening or a burst of keys never shows an older answer or moves the active entry, the filter field takes 200 characters and the host drops a longer one, each option shows the model's ID (a 256-character ID wraps whole), and "{0} models" is said once per answer that changes it (#218; `tests/unit/chat-editors.test.ts`, `tests/unit/chat-checks.test.ts`, `tests/unit/picker-commands.test.ts`, `tests/webview/model-list.test.tsx`, the `model-list` fixture of the E2E tests).
- AC-5 Given the Command Palette, when the user runs Select Model, Select Agent or Set Approval Mode, then a Quick Pick shows the entries of the list in the page, the provider on every model entry (#204).

## SPEC-CFG-08 MCP servers and provider logins

**Traces:** FR-CFG-04

- A second view `opencode.status` "Status" in the OpenCode view container (collapsed by default) with two groups:
  - **MCP servers:** from `GET /api/mcp`, live via `mcp.status.changed`: name, status (connected, connecting, failed, disabled, needs authentication), error message in the tooltip.
  - **Providers:** from `GET /api/provider` with `GET /api/integration` and `GET /api/credential`: name, logged in or not, auth kind (key, OAuth, env).
- The chat editor's model picker (placement per SPEC-CHAT-02) marks models of providers that are not logged in as unavailable.
- FR-CFG-05 (Could, pulled into v1) is met by the guided login `opencode.auth.login` (SPEC-CFG-09, SPEC-INST-03); no `/api/integration/{integrationID}/connect/*` flow is built.
- Extension point FR-CFG-10 (Should) adds a third group "Instructions, skills, agents, commands" with origin.

**Acceptance criteria**

- AC-1 Given an MCP server that fails to start, then the Status view shows it as failed with the error in the tooltip, and the state updates live when it reconnects.

## SPEC-CFG-09 No provider set up

**Traces:** FR-CFG-05, FR-CFG-13

- After start and after every credential or provider change, the extension checks whether OpenCode has a provider set up (below). IF none, THEN the Sessions view welcome content and every chat editor input show "No model provider is set up in OpenCode." with "How to set one up" (user guide section) and "Log in" (command `opencode.auth.login`: a terminal in the session folder running OpenCode's login command `opencode auth login --server <url>` against this instance, with the password in the terminal's `OPENCODE_PASSWORD`; OS-5 decision, see SPEC-INST-03; 2.4.1–2.4.3, `probes-instance` "names the login command `opencode auth login` (SPEC-CFG-09)").
- **The hint never blocks (owner decision 2026-12-02):** Send stays enabled and drafts are untouched. If a turn needs a provider that does not work, OpenCode reports it as an error of that turn (SPEC-CHAT-16). The login terminal's closing and OpenCode's credential events read the check again, so the hint goes away by itself.
- **What counts as a provider set up (2.4.1–2.4.3; contract tests `store` "SPEC-CFG-09 ..." on all three versions, probed with the mock LLM and without a network).** A model counts (`enabled` is not `false`) when its provider is one of:
  - (a) a provider with a login: its integration (`provider.integrationID`, else the provider's own ID: a provider from the user's config has none) has at least one connection in `GET /api/integration`, of type `env` (a key in an environment variable) or `credential` (a stored login), not in status `needs_auth`;
  - (b) the free built-in provider `opencode`, with at least one model. It needs no login, and its models are listed from the catalog bundled with the binary, without a network;
  - (c) a provider OpenCode reports as enabled (`GET /api/provider`, `activation: "enabled"`). This covers a provider of the user's config with only a `baseURL` (a local model), one with an API key in `settings` or `options`, and one whose key variable is unset: none of them has a connection.
- **What 2.4.x shows:** `GET /api/provider` lists only active providers and `GET /api/model` only their models; every provider listed is `enabled`, so (c) holds for all of them and (a) and (b) are not needed to say "ok" there. The free provider is always active unless the config turns it off (`disabled_providers`, or an `enabled_providers` list that leaves it out; both probed on all three versions); with it off and nothing else configured both lists are empty, which looks the same as a catalog that has not loaded. **Owner decision 2026-12-03:** this case counts as `none`, so the hint shows (it never blocks Send); an empty catalog is told from one that has not loaded by the re-reads below. `none` is also reached by a catalog that lists models of providers that are not enabled, have no login and are not the free one (a later OpenCode may). `GET /api/credential` is not used: it returns secrets in clear text.
- **The catalog loads lazily, in stages (overview §4):** the first call for a location starts the load, and models and providers are empty until it is done. The load is not atomic: on 2.4.1 under load the lists were seen to pass a stage of about 60 to 150 ms that still lists the built-in `opencode` provider although the config disables it, before the final lists. A check can say `ok` on such a stage and is corrected by the events that follow, so tests (and any code) that look at the lists wait until they are settled instead of reading once. An empty catalog is read again after 1, 2 and 4 s; if it is still empty the state is `none` (decision 2026-12-03, see above). A catalog with only one of the two lists (providers without models, or the reverse) is a load in progress: after the re-reads the state is `unknown`, not `none`. A failed call is `unknown`. The check reads again on `integration.updated`, `provider.updated`, `model.updated`, `models-dev.refreshed`, `credential.updated` and `credential.switched` (the store reports them as a change of kind `catalog`), after every reconnect and when the login terminal closes. Events of one burst start one read, 300 ms after the last; a newer read aborts the calls and the wait of the older one, and the older answer is dropped.
- **Seam for the chat editor:** the check lives in `src/api/providers.ts` (`ProviderCheck`, reached as `host.providers`); `state` is `unknown`, `checking`, `ok` or `none`. The chat editor shows the hint when it is `none` and subscribes with `onDidChange`; nothing in it blocks Send.
- **One catalog read for the check and the pickers (#189, `src/api/catalogReader.ts`).** `ProviderCheck` and `PickerCatalog` read the same three lists (`GET /api/model`, `/api/provider`, `/api/integration`) on the same events, so both go through one `CatalogReader` (`host.ts` makes it and hands it to both): a call that comes while a read of the same location and instance is in flight shares it, and the debounce timers of one event fire together, so one burst makes one set of three requests instead of two. The sharing is only for reads that are still current: a catalog event, a change of the connection and a call that needs newer data (`refresh` of the pickers, which keeps its one read in flight plus one follow-up, #210; `ProviderCheck.refresh`) end it. Nothing is kept after a read ends, a read that nobody waits for any more is aborted, and a failure is the failure of every caller of that read. `/api/agent` stays a read of the pickers alone. Retries of an empty catalog (1, 2, 4 s) and the re-reads of the pickers (#190) are unchanged; they share a read when their timers fire together.

**Acceptance criteria**

- AC-1 Given a catalog that lists models of providers that are not enabled, have no login and are not the free provider, when the user opens the Sessions view or a new session, then the hint "No model provider is set up in OpenCode." is shown with its two actions, and Send is not disabled (unit tests `provider-check`, `sessions-welcome`).
- AC-3 Given the free provider is disabled and nothing else is configured, then the catalog stays empty after the re-reads, the state is `none`, and the hint is shown without blocking Send (owner decision 2026-12-03; unit tests `provider-check`, contract test `store` "SPEC-CFG-09: with the free provider off by ..." on all three versions, for both ways; the default config, with the free provider on, stays ok).
- AC-2 Given OpenCode 2.4.1–2.4.3 with a key in an environment variable, a keyless provider with only a `baseURL`, a provider with an API key in its config, or nothing configured (the free provider), then the check is ok (contract tests `store` "SPEC-CFG-09 (a)", "(c)", "(b)").
