---
title: "PRD: OpenCode extension for VSCode"
doc_type: prd
version: "0.7"
status: approved
approved: 2026-11-29
author: KingOfKalk
created: 2026-11-28
updated: 2026-12-06
language: en
license: MIT
requirements:
  functional: 132
  rejected: 1
  areas: [CON, CHAT, CTX, CHG, PERM, SES, CFG, UI, SUB, WT]
reviews:
  - spike-results.md
next_steps: ["implementation (roadmap #12)", "spec for FR-CHAT-23 with v0.4.0 (#15)"]
---

# PRD: OpenCode extension for VSCode

## Document info

This PRD describes **what** a new VSCode extension for OpenCode must do, not **how**. Specs and architecture will be derived from these requirements later.

**Conventions**

- **IDs:** `FR-<Area>-<No>` for functional, `NFR-<Area>-<No>` for non-functional requirements. IDs are never reused; dropped requirements stay listed as "rejected".
- **Priority:** Must (v1), Should (soon after v1), Could (later).
- **EARS patterns** (keywords in caps; every requirement uses SHALL, priority is a separate column):
  - Ubiquitous: "The extension SHALL ..."
  - Event-driven: "WHEN \<trigger>, the extension SHALL ..."
  - State-driven: "WHILE \<state>, the extension SHALL ..."
  - Unwanted behaviour: "IF \<condition>, THEN the extension SHALL ..."
  - Optional feature: "WHERE \<feature/setting>, the extension SHALL ..."
- **Markers:** `[OPEN]` = not yet decided (none open), GUIDELINE = non-binding target.

## Problem and context

OpenCode users in VSCode today get only the terminal UI (TUI) inside a panel, with no real editor integration. The official extension has been discontinued.

- **TUI in a terminal view:** keyboard and rendering conflicts with VSCode, no native look, no integration with explorer, editor, diff view, SCM or the Problems panel.
- **No editor context:** selection, open files and diagnostics must be passed by hand.
- **Changes are hard to review:** the agent's edits do not appear as reviewable diffs in the editor.
- **DevContainer workflow:** agents deliberately run isolated in a container. A solution must work there as well as locally without weakening that isolation.

**Opportunity:** OpenCode has a client/server architecture with an HTTP API and an SDK. This allows a native UI without wrapping the TUI.

## Target users and personas

Primary: developers who use OpenCode daily and VSCode as their main editor.

| Persona | Context | Core need |
| --- | --- | --- |
| **Container isolator** | Works in VSCode DevContainers, isolates all agents (OpenCode, Claude Code) there | Full integration inside the container, no host access for the agent |
| **Local user** | Runs OpenCode directly on the machine, no container | Native chat and review UI instead of the TUI |
| **Remote user** | VSCode Remote-SSH, WSL or Codespaces | Behaves like local, wherever the workspace lives |
| **Multi-provider user** | Switches between models/providers and agent modes | Fast switching of model, agent and session |

Teams with shared configuration are not a target group for v1; the extension is built for individual developers first.

## Goals, success criteria and non-goals

**Goals**

- **G-1** Native VSCode UI for all daily OpenCode workflows, without the TUI.
- **G-2** Pass editor context (selection, files, diagnostics) to the agent with minimal effort.
- **G-3** Review, accept, reject and revert the agent's changes in the editor.
- **G-4** Equivalent operation locally, in DevContainers and remote, without weakening isolation.
- **G-5** Keep pace with OpenCode's feature set (agents, subagents, models, commands, MCP servers) by using and showing what OpenCode provides, not reinventing it.

**Success criteria** `[GUIDELINE: not binding, measured after v1]`

| ID | Criterion | Target |
| --- | --- | --- |
| SC-1 | Daily work without switching to the TUI | 0 TUI launches in a typical work week |
| SC-2 | Time from install to first answer in a DevContainer | under 5 minutes, no manual network setup |
| SC-3 | Agent changes reviewable as diffs | 100 % of file changes made through OpenCode's edit tools |
| SC-4 | Passing a selection into a prompt | 1 action (shortcut or click) |

**Non-goals**

- **NG-1** No agent or LLM integration of its own: the extension is a client for OpenCode.
- **NG-2** No replacement for OpenCode's configuration; it is used, not duplicated.
- **NG-3** No support for other agents (Claude Code etc.); the extension is deliberately OpenCode-only, also after v1.
- **NG-4** No support for editors other than VSCode; forks (Cursor, VSCodium, Windsurf) are not targeted or tested.
- **NG-5** No container management: the extension does not create or configure DevContainers.
- **NG-6** v1 is a complete first release for daily use, not a PoC or MVP; quality-of-life features beyond the v1 scope come after v1.

## Core use cases

| ID | Use case | Flow (short) | Goal |
| --- | --- | --- | --- |
| UC-1 | Give the agent a task | Write a prompt, attach file/selection, follow the answer live | G-1, G-2 |
| UC-2 | Explain or fix code | Select in editor, run "Send to OpenCode", result as diff | G-2, G-3 |
| UC-3 | Review changes | List of changed files, diff per file, accept or discard | G-3 |
| UC-4 | Approve a tool call | Agent asks for permission (e.g. shell command); user allows once/always or denies | G-1, G-4 |
| UC-5 | Switch and resume sessions | List past sessions, open, continue, fork | G-1 |
| UC-6 | Rewind | Return to an earlier message, including file changes | G-3 |
| UC-7 | Switch model or agent | Pick model/provider and agent mode (e.g. Plan, Build) | G-5 |
| UC-8 | Work in a DevContainer | Open workspace in container; extension connects to OpenCode in the container | G-4 |
| UC-9 | Fix a problem from the Problems panel | Pick a diagnostic, "Fix with OpenCode" | G-2 |
| UC-10 | Cancel running work | Stop the agent; state stays consistent | G-1 |
| UC-11 | Follow a subagent | Agent delegates to a subagent; user sees its progress and opens its session | G-1, G-5 |
| UC-12 | Adapt client instructions | View and edit what the extension tells the model about VSCode, per user, workspace or project; see the combined result | G-1, G-5 |
| UC-13 | Follow the agent's plan | See the agent's todo list live and diagrams it draws, rendered in the chat | G-1 |

## v1 scope

v1 delivers an OpenCode view container with a Sessions view and native, streaming chat editors (as in Claude Code for VSCode), including rendered Mermaid diagrams.

**v1 user flow**

1. An icon in the Activity Bar opens the OpenCode view container in the Primary Sidebar (FR-UI-06).
2. Its Sessions view shows running and recent sessions with status and offers "New session" (FR-SES-08, FR-SES-09).
3. A session opens as a chat editor in an editor tab, not as a terminal with the TUI (FR-SES-10, FR-CHAT-01).
4. The chat streams text, reasoning and tool calls live; input box at the bottom (FR-CHAT-02, -04, -10).
5. Mermaid blocks in answers appear as rendered diagrams (FR-CHAT-11 to -13).
6. Subagent calls are visible in the stream and their sessions can be opened (FR-SUB-01 to -06).

**In v1:** all Must requirements, FR and NFR. Among them: diff review and revert, subagents in full scope (SUB), client instructions (CFG-06 to -09, -14 to -17), model defaults and switching (CFG-11/-12), Mermaid (CHAT-11 to -13), the agent's todo list (CHAT-16), English and German UI (NFR-UX-02) and the user guide (NFR-DOC-01/-02).

**After v1:** Should and Could requirements unless listed above, including quality-of-life features (NG-6) such as Git worktrees for parallel agents (WT).

**Pulled in and planned (owner decisions 2026-12-02 and 2026-12-03):** NFR-DOC-03 and NFR-ENV-04 are delivered with v0.2.0 (the example DevContainer in `docs/examples/devcontainer.json`, PR #39); FR-CFG-05 (provider login) is done by the guided login `opencode.auth.login` (SPEC-INST-03, SPEC-CFG-09); FR-UI-03 and the new FR-CHAT-23 (clock times, Should), FR-CHAT-24 (recall of earlier messages, Should) and FR-PERM-13 (list and remove saved approvals and session grants, Should; owner decision 2026-12-06) are planned for v0.4.0 (#15); NFR-REL-06 is planned for v1.0.0 (#20). NFR-REL-05 is not planned.

## Functional requirements

132 requirements in 10 areas (1 rejected). "The extension" = the VSCode extension to be built, "OpenCode" = the OpenCode instance it works with.

### CON - Connection to OpenCode

| ID | Prio | Requirement |
| --- | --- | --- |
| FR-CON-01 | Must | The extension SHALL work with an OpenCode instance in the same environment as the workspace (local, DevContainer, remote). |
| FR-CON-02 | Must | WHEN the user first opens the OpenCode view container or a session in a workspace and no instance is reachable for it, the extension SHALL start its own instance for that workspace as its child process, with an OpenCode database separate from the user's default one, unless the user has configured an existing instance (FR-CON-03). |
| FR-CON-03 | Should | WHERE the user has configured an existing instance, the extension SHALL connect to it instead of starting its own, and SHALL NOT stop it. |
| FR-CON-04 | Must | The extension SHALL permanently show the connection state (connected, connecting, disconnected, error) in the Status Bar item (FR-UI-08). |
| FR-CON-05 | Must | IF the connection drops, THEN the extension SHALL reconnect automatically, keep unsent input and show the sessions' current state. |
| FR-CON-06 | Must | IF OpenCode is not installed or older than the minimum supported version, THEN the extension SHALL report this with a concrete way to fix it. |
| FR-CON-07 | Must | WHEN VSCode is closed or the extension host ends for any reason, including a crash, the extension's own instance SHALL end with it; running work SHALL be cancelled and sessions SHALL remain stored. |
| FR-CON-08 | Should | WHERE a workspace has several folders, the extension SHALL let the user choose the folder for a new session and show each session's folder. |
| FR-CON-09 | Must | Each window SHALL use its own instance, which the extension SHALL NOT share with other windows. The extension SHALL state in its settings and the user guide that sessions in its own database are visible only in a TUI connected to its instance (FR-UI-05). |
| FR-CON-10 | Must | WHEN the extension starts and finds sessions in its own database that were running when the previous instance ended, it SHALL show them as interrupted and offer to continue them by sending a new message. |
| FR-CON-11 | Must | WHEN the window reloads or the extension is updated, the extension SHALL start a new instance (or reconnect to a configured one, FR-CON-03), reopen the chat editors that were open and treat interrupted work as in FR-CON-10. |
| FR-CON-12 | Must | WHERE folder choice (FR-CON-08) is not implemented and a workspace has several folders, the extension SHALL use the first folder and show which folder it uses. |
| FR-CON-13 | Must | IF reconnecting fails for 30 seconds, THEN the extension SHALL show the state "disconnected" and offer a manual retry. |
| FR-CON-14 | Must | The extension SHALL offer commands to stop and to restart its own instance; IF sessions are working, THEN it SHALL ask for confirmation before their work is cancelled. |

### CHAT - Conversation

| ID | Prio | Requirement |
| --- | --- | --- |
| FR-CHAT-01 | Must | The extension SHALL provide a native chat editor that needs neither a terminal nor the TUI. |
| FR-CHAT-02 | Must | WHILE the agent is responding, the extension SHALL stream text, reasoning steps and tool calls. |
| FR-CHAT-03 | Must | The extension SHALL render answers with Markdown, syntax highlighting and copyable code blocks. |
| FR-CHAT-04 | Must | The extension SHALL show every tool call with tool type, target and result, collapsed by default. |
| FR-CHAT-05 | Must | WHILE the agent is working, the extension SHALL offer a cancel action. |
| FR-CHAT-06 | Must | WHILE the agent is working, the extension SHALL accept and queue further user messages. |
| FR-CHAT-07 | Must | The extension SHALL offer OpenCode slash commands (built-in and custom) in the input box with autocompletion; built-in commands that OpenCode leaves to the client (such as /undo, /redo, /compact, /models, /agents, /new) SHALL be implemented by the extension. |
| FR-CHAT-08 | Must | The extension SHALL show the session's token usage and cost including subagents, computed by the extension as the session's own total plus the recursive sum of its child sessions' totals, and the session's own current context fill (used vs. model limit). |
| FR-CHAT-09 | Could | The extension SHALL allow images (e.g. screenshots) as prompt attachments. |
| FR-CHAT-10 | Must | The chat editor SHALL show the history above and the input box permanently at the bottom. |
| FR-CHAT-22 | Must | WHILE an answer is streaming and the user has not scrolled up, the chat editor SHALL follow the newest content. |
| FR-CHAT-11 | Must | WHEN an answer contains a Mermaid diagram, the extension SHALL render it as a graphic in the chat, matching the VSCode color theme. |
| FR-CHAT-12 | Must | IF a Mermaid diagram is incomplete (still streaming) or invalid, THEN the extension SHALL show its source with a notice instead of an empty or broken graphic. |
| FR-CHAT-13 | Must | The extension SHALL let the user view and copy the source of every rendered diagram. |
| FR-CHAT-14 | Rejected | Rejected 2026-11-28: superseded by the client instructions in FR-CFG-06 to -09, which tell the model that Mermaid is rendered. |
| FR-CHAT-15 | Could | The extension SHALL let the user open rendered diagrams enlarged and export them as images. |
| FR-CHAT-16 | Must | WHEN the agent creates or updates its todo list, the extension SHALL show it live in the chat editor with each item's status (pending, in progress, done) and keep the current list reachable without scrolling back. The extension SHALL enable OpenCode's todo tool in its own instance unless the user's OpenCode configuration explicitly disables it; WHERE an existing instance (FR-CON-03) has the todo tool disabled, it SHALL say how to enable it. |
| FR-CHAT-17 | Must | The extension SHALL show for each answer the model, input, output and cached tokens, cost, time to first output and total response time, collapsed by default. |
| FR-CHAT-18 | Should | WHEN the context fill of a session exceeds a configurable threshold (default 80 %), the extension SHALL warn the user and offer compaction (FR-SES-06). |
| FR-CHAT-19 | Could | The extension SHALL show aggregated token usage and cost across sessions, per day and per model. |
| FR-CHAT-20 | Must | IF OpenCode reports an error for a message (such as failed authentication, rate limit, quota exceeded, network failure or context overflow), THEN the extension SHALL show the error and its cause in the chat editor and offer to retry the message. |
| FR-CHAT-21 | Must | WHEN the user cancels, the extension SHALL stop the agent, explicitly interrupt all its running child sessions, withdraw pending permission requests and questions, keep changes already written listed (FR-CHG-01) and show the session as cancelled. |
| FR-CHAT-23 | Should | The extension SHALL show the clock time of every user message and answer step (HH:MM in the VSCode locale, full date and seconds on hover). Designed together with FR-CHAT-17. |
| FR-CHAT-24 | Should | WHEN the caret is on the first line of the input box and the user presses ArrowUp, the chat editor SHALL replace the input with the previous user message of the session; ArrowDown SHALL go forward and, past the newest, restore the draft. |

### CTX - Editor context

| ID | Prio | Requirement |
| --- | --- | --- |
| FR-CTX-01 | Must | WHEN the user selects text in the editor and triggers "Send to OpenCode", the extension SHALL attach file, line range and content to the input box of the most recently active chat editor; IF no chat editor is open, THEN it SHALL open a new session and attach them there. |
| FR-CTX-02 | Must | The extension SHALL offer workspace files and folders as references via @-mention with search in the input box. |
| FR-CTX-03 | Should | WHERE enabled, the extension SHALL offer the active file and selection as context automatically and let the user remove them before sending. |
| FR-CTX-04 | Should | The extension SHALL let the user attach VSCode diagnostics (errors, warnings) as context, individually or per file. |
| FR-CTX-05 | Must | The extension SHALL list all attached context items visibly before sending. |
| FR-CTX-06 | Could | The extension SHALL let the user attach terminal output or Git changes as context. |
| FR-CTX-07 | Must | The extension SHALL NOT attach files matched by the repository's ignore rules automatically, and SHALL mark such files when the user references them explicitly. |

### CHG - Changes and review

| ID | Prio | Requirement |
| --- | --- | --- |
| FR-CHG-01 | Must | WHEN the agent changes files, the extension SHALL list the changed files per session and per message. |
| FR-CHG-02 | Must | The extension SHALL let the user open every change in the native VSCode diff editor. |
| FR-CHG-03 | Must | The extension SHALL let the user accept or discard changes per file; the review mode (FR-CHG-12) determines when. |
| FR-CHG-04 | Must | The extension SHALL let the user revert a session to the state before a given message, including file changes. |
| FR-CHG-05 | Must | WHEN the user reverts a session, the extension SHALL let the user undo the revert until the next message. |
| FR-CHG-06 | Must | WHILE a file changed by the agent is open in an editor and has no unsaved user changes, the extension SHALL show its new content without a conflict dialog. |
| FR-CHG-07 | Must | IF a file has unsaved user changes and the agent changes it, THEN the extension SHALL show the conflict and SHALL NOT silently discard either version. |
| FR-CHG-08 | Must | WHEN the extension shows a change, it SHALL first show a compact diff in the chat editor with only the changed hunks and three lines of context around each hunk. |
| FR-CHG-09 | Must | The extension SHALL let the user switch in one action between the compact diff and the whole file with all added, changed and removed lines highlighted. |
| FR-CHG-10 | Must | WHILE the review mode is "per task" or "none", the extension SHALL NOT make the agent wait for a review before it continues; in "none", changes stay reviewable and revertible. |
| FR-CHG-11 | Must | WHEN the agent finishes a task, the extension SHALL show a result summary with the agent's final answer and all files changed during the task, including changes by subagents, reviewable as one combined set. |
| FR-CHG-12 | Must | The extension SHALL let the user choose a review mode per session, "per change", "per task" or "none", and change it during the session. |
| FR-CHG-21 | Must | WHILE the review mode is "per change", each call of OpenCode's file editing tools SHALL wait until the user accepts it before it is written (one call may change several files), and the extension SHALL NOT answer such requests with "allow always"; changes by shell commands fall under the approval mode (FR-PERM-05). |
| FR-CHG-13 | Should | The extension SHALL let the user set a default review mode, globally and per model or agent, which new sessions start with. |
| FR-CHG-14 | Should | The extension SHALL let the user accept or discard changes per hunk. |
| FR-CHG-15 | Must | WHEN the user rejects a change in review mode "per change", the extension SHALL NOT let it be written and SHALL report the rejection to the agent; WHEN the user discards changes after they were written, the extension SHALL restore the previous file content and report this to the agent. |
| FR-CHG-16 | Must | WHILE changes in review mode "per change" or "per task" are neither accepted nor discarded, the extension SHALL show the session as "waiting for review". |
| FR-CHG-17 | Must | New sessions SHALL start with review mode "per task" and approval mode "as configured", unless the user set another default review mode (FR-CHG-13); child sessions SHALL inherit their parent's modes; modes SHALL persist across window reloads. |
| FR-CHG-18 | Must | IF a change cannot be shown as a text diff (binary file, file larger than a configurable size limit, deleted or renamed file), THEN the extension SHALL list it with its kind and size. |
| FR-CHG-19 | Must | IF a revert would overwrite file changes not made by the agent, THEN the extension SHALL ask before going on; IF a revert is not possible, THEN it SHALL tell the user why. |
| FR-CHG-20 | Must | WHILE the agent is working in a session, the extension SHALL NOT allow reverting that session. |

### PERM - Permissions

| ID | Prio | Requirement |
| --- | --- | --- |
| FR-PERM-01 | Must | WHEN OpenCode requests a permission, the extension SHALL show the request with tool, target (e.g. command, path) and the options "allow once", "allow always", "deny"; "allow always" SHALL apply to the current session only, unless the user chooses to save it as an OpenCode saved approval (project-scoped, stored by OpenCode, not in the configuration file). |
| FR-PERM-02 | Must | WHILE a permission request is pending, the extension SHALL also signal it with the Activity Bar badge (FR-UI-10) and in the Status Bar item (FR-UI-08). |
| FR-PERM-03 | Must | The extension SHALL NOT grant permissions automatically unless they are defined in the OpenCode configuration or granted by the user in the current session, or the session runs unattended (FR-PERM-07). |
| FR-PERM-04 | Must | WHEN OpenCode asks the user a question or presents a form, the extension SHALL show it in the session's chat editor and let the user answer it there. |
| FR-PERM-05 | Must | The extension SHALL let the user choose per session between two approval modes for tool calls other than file changes (such as shell commands and web access): "as configured" (OpenCode's own permission rules apply, and every request OpenCode asks about is shown to the user) and "unattended" (the extension approves each such request once, automatically). |
| FR-PERM-06 | Must | The extension SHALL show the active model, agent mode (e.g. Plan, Build), approval mode and review mode of a session permanently in its chat editor and let the user switch each of them there (see also FR-CFG-02, FR-CFG-12). |
| FR-PERM-07 | Must | WHILE a session runs unattended, the extension SHALL approve only requests OpenCode asks about, each once, SHALL NOT add allow rules to OpenCode or override its deny rules, and SHALL mark the session visibly as unattended. |
| FR-PERM-08 | Must | WHEN a session finishes, fails or needs user input, the extension SHALL notify the user with a Notification if its chat editor is not visible, and always if the session runs unattended. |
| FR-PERM-09 | Must | WHILE the review mode is "per change", the extension SHALL ask the user exactly once per call of OpenCode's file editing tools (FR-CHG-21), regardless of the approval mode. |
| FR-PERM-10 | Must | IF a permission request or question is answered in another client, THEN the extension SHALL withdraw its own prompt for it. |
| FR-PERM-11 | Must | WHILE several permission requests are pending, the extension SHALL show all of them and let the user answer each one individually; IF denying one also rejects other pending requests of the same agent step, THEN the extension SHALL say so before the user confirms. |
| FR-PERM-12 | Should | WHERE the user has installed the optional companion OpenCode plugin shipped with the extension, the extension SHALL offer a third approval mode "ask always" that asks before every tool call OpenCode would otherwise allow, while deny rules stay final. |
| FR-PERM-13 | Should | The extension SHALL list the saved approvals of the project and the session grants ("allow always" for the current session, FR-PERM-01) with the tool and the pattern of each, and SHALL let the user remove one, several or all of them, after a confirmation that names how many; a request they allowed SHALL ask again. |

### SES - Sessions

| ID | Prio | Requirement |
| --- | --- | --- |
| FR-SES-01 | Must | The extension SHALL show each session's title and time of last activity. |
| FR-SES-02 | Must | The extension SHALL let the user create, open, rename and delete sessions. |
| FR-SES-11 | Must | WHEN the user deletes a session, the extension SHALL ask for confirmation before deleting it. |
| FR-SES-03 | Should | The extension SHALL let the user fork a session from a given message. |
| FR-SES-04 | Must | The extension SHALL run several sessions at once and show their status separately. |
| FR-SES-05 | Must | WHEN a session is changed in another client (e.g. the TUI), the extension SHALL show the new state. |
| FR-SES-06 | Must | The extension SHALL let the user compact a session. |
| FR-SES-07 | Could | The extension SHALL let the user export and import sessions. |
| FR-SES-08 | Must | WHEN the user opens the OpenCode view container, the extension SHALL show, in a Sessions view, the workspace's sessions, running sessions first, then the others by last activity, each with its status (see "Session status" in the glossary). |
| FR-SES-09 | Must | The extension SHALL offer a "New session" action in the title bar of the Sessions view. |
| FR-SES-10 | Must | WHEN the user opens or creates a session, the extension SHALL show it as a chat editor in its own editor tab, not in a terminal or the Panel; the extension SHALL allow several chat editors to be open at once. |

### CFG - Agents, models, configuration

| ID | Prio | Requirement |
| --- | --- | --- |
| FR-CFG-01 | Must | The extension SHALL let the user pick the model/provider per session from those available in OpenCode. |
| FR-CFG-02 | Must | The extension SHALL let the user pick the agent/mode (e.g. Plan, Build, custom) per session and show the active one. |
| FR-CFG-03 | Must | The extension SHALL use the existing OpenCode configuration (global and per project) without requiring a second configuration source. |
| FR-CFG-04 | Must | The extension SHALL show the status of MCP servers and provider logins. |
| FR-CFG-05 | Could | The extension SHALL let the user start a provider login from VSCode. |
| FR-CFG-06 | Must | The extension SHALL pass OpenCode client instructions for the model that describe the client environment and its capabilities, at least: the session runs inside VSCode, Mermaid diagrams are rendered, and file paths are shown as clickable links. In its own instance, the extension SHALL pass them as instance configuration (an instructions file it maintains), so that they apply to every session including child sessions. |
| FR-CFG-07 | Must | The extension SHALL let the user view, edit and disable the client instructions on three levels: user (all workspaces), workspace, and project as a file that can be committed to the repository. |
| FR-CFG-17 | Must | The extension SHALL let the user view the combined client instructions (order: FR-CFG-14). |
| FR-CFG-08 | Must | The extension SHALL ship default client instructions, keep user changes across extension updates and let the user reset them to the default. |
| FR-CFG-09 | Must | The client instructions SHALL add to the user's own OpenCode instructions and configuration and SHALL NOT replace or change them. |
| FR-CFG-10 | Should | The extension SHALL show which OpenCode instructions, skills, agents and commands are active for a session and where each comes from (global or project), without managing them itself (NG-2). |
| FR-CFG-11 | Must | WHEN a new session starts, the extension SHALL use the default model from the OpenCode configuration, or the model configured for the chosen agent, unless the user picks another one. |
| FR-CFG-12 | Must | The extension SHALL let the user switch provider and model during a session, effective from the next model step. |
| FR-CFG-13 | Must | IF no provider is usable in OpenCode, THEN the extension SHALL say so before the user sends a message and state how to set one up. |
| FR-CFG-14 | Must | The client instruction levels SHALL be appended in the order default, user, workspace, project; each level SHALL add to the earlier ones; a level the user disables SHALL be left out; changes SHALL apply from the next message, including child sessions. |
| FR-CFG-15 | Must | The default client instructions SHALL describe only capabilities the installed version of the extension has. |
| FR-CFG-16 | Must | WHILE the workspace is not trusted (Workspace Trust), the extension SHALL NOT apply project-level client instructions. |

### UI - VSCode integration

| ID | Prio | Requirement |
| --- | --- | --- |
| FR-UI-01 | Must | Every action offered in the extension's views and chat editors SHALL also be available as a command in the Command Palette, and every command SHALL be bindable to a keyboard shortcut. |
| FR-UI-02 | Must | The extension SHALL adapt to VSCode's color theme, font size and display language. |
| FR-UI-03 | Should | The extension SHALL offer actions in the editor context menu, the explorer and as a quick fix on diagnostics ("Send to OpenCode", "Fix with OpenCode"). |
| FR-UI-04 | Must | The extension SHALL render file paths in answers as clickable links to file and line. |
| FR-UI-05 | Could | The extension SHALL let the user open the TUI as an alternative. |
| FR-UI-06 | Must | The extension SHALL contribute its own view container to the Activity Bar, opening in the Primary Sidebar. |
| FR-UI-10 | Must | The extension's Activity Bar icon SHALL show the number of sessions waiting for the user as a badge. |
| FR-UI-07 | Could | WHERE enabled, the extension SHALL mirror shell commands run by the agent and their output into a read-only Terminal in the Panel. |
| FR-UI-08 | Must | The extension SHALL show a Status Bar item with the connection state and the number of sessions with an open chat editor, sessions the agent is working on, sessions waiting for the user (permission, question or review) and running subagents. |
| FR-UI-11 | Must | The Status Bar item's tooltip SHALL break the numbers of FR-UI-08 down per session. |
| FR-UI-09 | Must | WHEN the user clicks the Status Bar item, the extension SHALL open a Quick Pick of the sessions, sessions waiting for the user first, and open the chosen session's chat editor. |

### SUB - Subagents

| ID | Prio | Requirement |
| --- | --- | --- |
| FR-SUB-01 | Must | WHEN the agent calls a subagent, the extension SHALL show the call in the stream as its own block with subagent name, task, status and result. |
| FR-SUB-02 | Must | The extension SHALL let the user open the child session of a subagent call from that block in its own editor tab. |
| FR-SUB-03 | Must | WHILE a subagent is working, the extension SHALL stream its child session live, like any other session. |
| FR-SUB-04 | Must | WHEN a subagent requests a permission, the extension SHALL also show it in the parent session and let the user answer it there. |
| FR-SUB-05 | Must | The extension SHALL show child sessions in the Sessions view as a tree under their parent session. |
| FR-SUB-06 | Must | The extension SHALL offer the available subagents in the same @-mention list as files and folders (FR-CTX-02), visibly distinguished from them. |
| FR-SUB-07 | Must | In a child session's chat editor, the extension SHALL let the user answer its permission requests and questions, review its changes and cancel it; its input box SHALL be read-only while the subagent is working. |

### WT - Worktrees (after v1)

| ID | Prio | Requirement |
| --- | --- | --- |
| FR-WT-01 | Could | The extension SHALL let the user start a session in its own Git worktree on its own branch. |
| FR-WT-02 | Could | The extension SHALL show the worktree and branch of each session in the Sessions view and in its chat editor. |
| FR-WT-03 | Could | The extension SHALL let the user open a session's worktree in a new window or add it to the current workspace in one action. |
| FR-WT-04 | Could | The extension SHALL show the combined diff of a worktree against its base branch, as a result summary like FR-CHG-11. |
| FR-WT-05 | Could | The extension SHALL let the user merge a worktree's result into its base branch or, after confirmation, discard the worktree. |
| FR-WT-06 | Could | The extension SHALL create worktrees only inside the file system available to the current environment (e.g. the folder mounted into a DevContainer; R-1) and SHALL run a worktree's session in that worktree, because snapshots of a session in the main checkout do not cover nested worktrees. |
| FR-WT-07 | Could | IF merging a worktree causes conflicts, THEN the extension SHALL show them in VSCode's merge editor and SHALL NOT resolve them silently. |

## Non-functional requirements

| ID | Prio | Requirement |
| --- | --- | --- |
| NFR-SEC-01 | Must | The extension SHALL let OpenCode run in the same environment as the workspace, so an agent in a DevContainer gets no access to the host file system or host processes. |
| NFR-SEC-02 | Must | Communication between the extension and OpenCode SHALL be protected against access by other processes or users (no open, unauthenticated interface to the outside); processes of the same OS user are outside this protection. |
| NFR-SEC-03 | Must | The extension SHALL store credentials (API keys, tokens) only in VSCode's secret storage. |
| NFR-SEC-04 | Must | The extension SHALL NOT send telemetry unless the user has explicitly enabled it. |
| NFR-SEC-05 | Must | WHILE VSCode runs in restricted mode (Workspace Trust), the extension SHALL NOT start or connect to an OpenCode instance and SHALL say why. |
| NFR-SEC-06 | Must | The chat editor SHALL run with a restrictive content security policy: no remote origins, scripts only from the extension; inline styles only where diagram rendering requires them; diagrams SHALL be rendered in the renderer's strict security mode. |
| NFR-ENV-01 | Must | The extension SHALL work locally, in DevContainers, over Remote-SSH, in WSL and in GitHub Codespaces with the same feature set. |
| NFR-ENV-02 | Must | The extension SHALL work when VSCode runs on Linux, macOS or Windows; in remote setups (NFR-ENV-01) it SHALL support Linux on the remote side. |
| NFR-ENV-03 | Must | The extension SHALL work without port forwarding or network configuration by the user. |
| NFR-ENV-04 | Should | The extension SHALL be pre-installable declaratively in DevContainer configurations; until published (NFR-DIST-01), by installing the release package from the repository during container setup. |
| NFR-PERF-01 | Should | The extension SHALL display streamed output within 200 ms of it reaching the extension. `[GUIDELINE, measured after v1]` |
| NFR-PERF-02 | Should | The extension SHALL display sessions with at least 500 messages such that scrolling and typing respond within 100 ms. `[GUIDELINE, measured after v1]` |
| NFR-PERF-03 | Should | The extension SHALL delay VSCode startup by at most 100 ms. `[GUIDELINE, measured after v1]` |
| NFR-COMP-01 | Must | The extension SHALL state the supported OpenCode versions and warn on a version newer than the tested range. |
| NFR-COMP-04 | Must | The extension SHALL be tested against a pinned range of released OpenCode versions (initially 2.4.x); specs SHALL reference release tags, not unreleased commits. |
| NFR-COMP-02 | Must | The extension SHALL display unknown content (new message types, tools) generically and SHALL tolerate unknown event types and fields instead of failing. |
| NFR-COMP-03 | Must | The extension SHALL work on the same sessions in parallel with other OpenCode clients (TUI, web). |
| NFR-UX-01 | Must | The extension SHALL be fully operable by keyboard; every control SHALL have an accessible name, and new agent output and pending requests SHALL be announced to screen readers. |
| NFR-UX-02 | Must | The UI SHALL be available in English and German and follow VSCode's display language; for any other display language it SHALL use English. |
| NFR-REL-01 | Must | IF the extension or OpenCode crashes, THEN no session content that was already displayed SHALL be lost. |
| NFR-REL-02 | Must | The extension SHALL provide diagnostic logs in its own output channel and SHALL NOT log prompt contents by default. |
| NFR-DIST-01 | Could | The extension SHALL be published on the VS Code Marketplace and Open VSX. |
| NFR-DIST-02 | Must | The extension SHALL be developed as open source in a public GitHub repository from the first commit, under the MIT license. |
| NFR-DIST-03 | Must | The extension SHALL be installable without a marketplace, from a package published in the GitHub repository, locally and inside DevContainers. |
| NFR-DOC-01 | Must | The repository SHALL contain a short user guide in Markdown, in English, that explains installation (locally and in a DevContainer), setting up OpenCode, the client instruction levels, approval and review modes, known pitfalls (Workspace Trust, files outside the mounted folder in a DevContainer) and basic troubleshooting. |
| NFR-DOC-02 | Must | WHEN a release changes user-visible behaviour, the user guide SHALL be updated in the same release. |
| NFR-DOC-03 | Should | The repository SHALL contain a minimal example DevContainer configuration that installs OpenCode and the extension and disables automatic port forwarding for the OpenCode port. |
| NFR-REL-03 | Must | The extension's log output SHALL support log levels (trace, debug, info, warning, error) and follow VSCode's log level setting for extensions. |
| NFR-REL-04 | Must | WHERE the extension uses its own instance, it SHALL show OpenCode's log output in a separate output channel. |
| NFR-REL-05 | Should | WHERE debug logging is enabled by the user, the extension SHALL log the full communication with OpenCode, including prompt contents, and SHALL show a visible warning while it is active. |
| NFR-REL-06 | Should | The extension SHALL offer a command that collects logs, extension, OpenCode and VSCode versions and environment type for a bug report, with credentials redacted and prompt contents excluded unless the user opts in. |
| NFR-REL-07 | Must | IF the extension is uninstalled, THEN it SHALL leave no running processes behind and SHALL NOT have changed the user's OpenCode configuration; the user guide SHALL list the files the extension creates (such as the project client instructions file) and how to remove them. |

## Assumptions, dependencies, constraints

**Assumptions**

- **A-1** OpenCode offers a documented client interface (per its docs: HTTP API with an OpenAPI spec, official SDK). The extension targets OpenCode 2.x (V2 API under /api), whose HTTP API is marked "experimental" as a whole; the experimental routes used are listed in the specs, and a tested version range is pinned (NFR-COMP-04).
- **A-2** OpenCode provides sessions, messages, diffs, revert, permissions, questions (forms), subagents with child sessions, and agent and model switching. The requirements assume only that these capabilities exist, not how they are accessed.
- **A-3** OpenCode is installed or installable in the target environment (e.g. inside the DevContainer).
- **A-4** Several clients can work with one OpenCode instance at the same time (basis for FR-SES-05, NFR-COMP-03). Verified for clients of the same instance; instances sharing one database can resume interrupted runs twice, hence the separate database in FR-CON-02.

**Dependencies**

- **D-1** OpenCode's release cycle and API changes; the extension must cope with frequent updates (NFR-COMP-01, -02).
- **D-2** VSCode's remote architecture (extensions run in the workspace context or in the UI).

**Constraints**

- **R-1** Isolation through DevContainers takes priority over convenience: no requirement may require the agent to run outside the container.
- **R-2** Existing alternatives: the official OpenCode IDE integration (discontinued) only launched the TUI in a terminal (with shortcuts and file references); a community GUI so far offers only a basic chat without streaming, multiple sessions or undo.

## Glossary and sources

| Term | Meaning |
| --- | --- |
| OpenCode | Open source coding agent with a TUI and a client/server architecture |
| TUI | OpenCode's terminal user interface |
| Session | A conversation with the agent, including messages and file changes |
| Agent / mode | OpenCode configuration for behaviour and tools, e.g. Plan or Build |
| Subagent | Agent that the main agent (or the user) delegates a task to; runs in its own child session |
| Permission | User approval for a tool call |
| EARS | Easy Approach to Requirements Syntax, sentence patterns for unambiguous requirements |
| DevContainer | VSCode development environment inside a container |
| Window | One VSCode window with one workspace (VSCode) |
| Workspace | The folder(s) open in a window; multi-root workspaces are defined in a .code-workspace file (VSCode) |
| Activity Bar | Vertical icon bar at the far edge of the window; each icon opens a view container (VSCode) |
| Primary / Secondary Sidebar | Areas next to the editors that host view containers; Explorer lives in the Primary Sidebar (VSCode) |
| View container / View | A view container groups views; a view is one collapsible section (e.g. the Sessions view), with its own title bar actions (VSCode) |
| Editor / Editor group / Editor tab | Main content area; editors open as tabs in one or more side-by-side editor groups (VSCode) |
| Chat editor | PRD term: the chat view of one session, opened as an editor tab (FR-SES-10) |
| Diff editor | Editor that shows two versions of a file side by side or inline (VSCode) |
| Panel | Area below the editors with Terminal, Problems, Output and Debug Console (VSCode) |
| Status Bar | Bar at the bottom of the window with short status items (VSCode) |
| Command Palette / Quick Pick | Searchable list of all commands; Quick Pick is the same kind of list for any selection (VSCode) |
| Notification | Toast message in the bottom corner, optionally with action buttons (VSCode) |
| Badge | Small counter on an Activity Bar icon or view (VSCode) |
| Output channel | Named log stream in the Output panel (VSCode) |
| User / Workspace settings | Setting scopes: User applies to all workspaces (per profile); Workspace lives in .vscode/settings.json and can be committed (VSCode) |
| Session status | PRD term: idle, working, waiting for permission, waiting for answer, waiting for review, done, cancelled, error |
| Instruction levels | PRD term: user (all workspaces), workspace (this workspace on this machine, not committed), project (a file in the repository, committed) |
| Approval mode / review mode | PRD terms: approval mode covers tool calls other than file changes: "as configured" or "unattended" (FR-PERM-05), optionally "ask always" (FR-PERM-12); review mode covers file changes (FR-CHG-12) |
| Child session | OpenCode session in which a subagent runs, linked to the session that started it (parent session) |
| Client instructions | PRD term: instructions the extension passes to OpenCode for the model, describing the VSCode client and its capabilities (FR-CFG-06 to -09) |
| Instance | A running OpenCode server that the extension works with, either started by the extension or configured by the user (FR-CON-02, FR-CON-03) |
| Task | PRD term: the agent's work on one user message, until the session is idle and none of its child sessions is running; unit of the review mode "per task" (FR-CHG-11) |
| Unattended | PRD term: a session running without approval (FR-PERM-05), marked visibly (FR-PERM-07) |

**Sources** (read on 2026-11-28)

- [OpenCode server / API reference](https://opencode.ai/docs/server/)
- [OpenCode IDE integration](https://opencode.ai/docs/ide)
- [opencode-gui (community extension)](https://github.com/saffron-health/opencode-gui)
- [VS Code UX Guidelines](https://code.visualstudio.com/api/ux-guidelines/overview)
