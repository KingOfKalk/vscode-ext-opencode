| `open` | "Loading suggestions..." or "No matches" above the input box; the text area is a combobox that is not expanded; Escape closes; Enter, Tab, Home and End as when `closed` |---
title: "State machines of the extension"
doc_type: spec
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-12-03
updated: 2026-12-07
language: en
baseline: "code of v0.2.0 (src/)"
relates_to: [overview.md, instance-lifecycle.md, api-client-state.md, chat-editor.md, sessions-statusbar.md, subagents.md, client-instructions-config.md]
---

# State machines of the extension

This page explains the extension through its state machines: what states each part can be in, what moves it from one to the next, and what the user sees in each. It is drawn from the code of v0.2.0, not from the specs; the specs stay the source of what the extension must do.

How to read it:

- Names in `code font` are the state values in the code. Text in quotes is what the user sees.
- Where the code has no named state (a sequence of steps), the diagram names the steps and says so.
- Codicons are written as `$(name)` for the Status Bar and by name elsewhere ([codicon list](https://microsoft.github.io/vscode-codicons/dist/codicon.html)).

## Contents

1. [How the machines feed each other](#1-how-the-machines-feed-each-other)
2. [Instance lifecycle](#2-instance-lifecycle)
3. [Version check](#3-version-check)
4. [Workspace Trust gate](#4-workspace-trust-gate)
5. [Connection state](#5-connection-state)
6. [Event stream and resync](#6-event-stream-and-resync)
7. [Provider check](#7-provider-check)
8. [Session display status](#8-session-display-status)
9. [Answer step](#9-answer-step)
10. [Parts of an answer](#10-parts-of-an-answer)
11. [Send and Stop](#11-send-and-stop)
12. [Cancel cascade](#12-cancel-cascade)
13. [Retry and Compact and retry](#13-retry-and-compact-and-retry)
14. [History: following and older pages](#14-history-following-and-older-pages)
15. [Chat editor tab](#15-chat-editor-tab)
16. [Sessions view welcome content](#16-sessions-view-welcome-content)
17. [Status Bar item](#17-status-bar-item)
18. [Review of a change](#18-review-of-a-change)
19. [Status view reads](#19-status-view-reads)
20. [Not built yet](#20-not-built-yet)

## 1. How the machines feed each other

The extension starts its own OpenCode server per window. The instance manager runs it; the connection follows the instance and keeps an event stream open; every event goes into the session store, from which all views draw. The arrows point from a machine to the machines that read it.

```mermaid
flowchart TD
  trust["Workspace Trust gate"] --> instance["Instance lifecycle"]
  version["Version check"] --> instance
  instance --> connection["Connection state"]
  stream["Event stream and resync"] --> connection
  stream --> store[("Session store")]
  connection --> provider["Provider check"]
  store --> status["Session display status"]
  store --> answer["Answer step and its parts"]
  connection --> bar["Status Bar item"]
  instance --> welcome["Sessions view welcome content"]
  connection --> welcome
  provider --> welcome
  connection --> chat["Chat editor"]
  status --> chat
  answer --> chat
  chat --> send["Send and Stop"]
  chat --> retry["Retry and Compact and retry"]
  chat --> history["History following"]
  send --> cascade["Cancel cascade"]
  store --> cascade
```

- The session store is no state machine of its own: it holds the data (sessions, messages, permission requests) that the status and answer machines are derived from.
- Counts, Stop and the cancel cascade use the **server status** of a session (`idle`, `busy`, `retry`); the views show the **display status** (section 8), which also knows waiting states.

## 2. Instance lifecycle

`src/instance/manager.ts` (SPEC-INST-02, -06, -08, -10). The server starts on first use: the Sessions view becoming visible, a restored chat editor, or a command that needs it. After a crash it restarts by itself, with growing waits; the third crash within 2 minutes ends in `failed`, and only the user's Retry starts it again. Stop Server and Restart Server end it on request.

```mermaid
stateDiagram-v2
  [*] --> idle: trusted workspace
  [*] --> untrusted: Restricted Mode
  untrusted --> idle: trust granted
  idle --> checking: first use
  checking --> starting: binary ok
  checking --> failed: binary missing, unusable or too old
  starting --> running: address line and /api/info ok
  starting --> failed: start failed
  running --> restarting: unexpected exit, or a 401
  running --> failed: third crash within 2 minutes
  restarting --> starting: after 1 s, 5 s or 15 s
  failed --> checking: Retry or Restart
  running --> stopped: Stop Server, after its sessions were stopped
  checking --> stopped: Stop Server, the check aborted
  starting --> stopped: Stop Server, the start aborted
  restarting --> stopped: Stop Server, no restart
  stopped --> starting: next use, or Restart Server
  running --> stopped: extension host ends
  stopped --> [*]
```

- `restarting` goes to `starting` with the binary checked before; `failed` goes back to `checking`, because the user may have fixed the binary. Retry also starts a new crash count.
- A 401 from the API means the running process is not the one the extension started: it is ended, and its exit counts as a crash.
- `stopped` is reached from any state when the extension host ends (window closed or reloaded), and by Stop Server. After Stop Server the next use starts again with the binary checked before.
- **Stop Server** (`stop()`): a check, a start or the wait of a restart under way is aborted (no failure, no Notification). A running instance first gets `beforeStop` (`src/instance/recovery.ts`, section 8): its working sessions are interrupted, deepest first, for at most 3 s; then the process ends as on deactivate (SPEC-INST-05). An exit meanwhile ends that wait and is no crash: nothing restarts. A second Stop joins the first; a Stop without an instance (`idle`, `failed`, `untrusted`) changes nothing. A use during the Stop waits for it, then starts.
- **Restart Server** (`restart()`): the same stop, then a start with a new crash count; from `failed` it checks again, as Retry. While checking or starting, it aborts that and starts once more. A Stop that comes during a Restart wins: nothing starts. Two Restarts at once start one instance.
- The commands (`src/instance/host.ts`) ask first in a modal while sessions work: "1 session is working. Stop and cancel its work?" or "N sessions are working. Stop and cancel their work?", with **Stop** or **Restart**; none working, or a Stop already under way: no question.

| State | Status Bar | Sessions view (while empty) | Notification |
| --- | --- | --- | --- |
| `idle` | `$(opencode-icon)   disconnected` | "Connecting to OpenCode..." (the visible view starts the server at once) | – |
| `untrusted` | `$(opencode-icon)   restricted`, no background colour | section 4 | section 4 |
| `checking`, `starting`, `restarting` | `$(opencode-icon)   connecting` | "Connecting to OpenCode..." | a newer version than tested: warning, once per version (section 3) |
| `running` | `$(opencode-icon)   connecting` until the first resync is done, then `$(opencode-icon)` (section 5) | the sessions, or section 16 | – |
| `failed` | `$(opencode-icon)   error`, error background; the tooltip names the reason and has Retry | section 16 | error with the reason and fix actions: binary problems "Open install guide", "Set path", "Retry"; start failures "Show log", "Retry"; crashes "OpenCode stopped unexpectedly." with "Restart", "Show log" |
| `stopped` | after Stop Server `$(opencode-icon)   disconnected`, the tooltip with Retry; on deactivate – (the window is closing) | after Stop Server the sessions stay listed (when there are none, "disconnected" with Retry, section 16); the server stays stopped until the next use | – |

## 3. Version check

`src/instance/binary.ts`, `opencodeVersion.ts` (SPEC-INST-01). This is what happens inside `checking`: find the binary, ask it for its version (10 s at most), and compare the version with the supported minimum and the tested range. The steps have no state values; the outcomes are the failure kinds (`CheckFailure.kind`) and the verdict (`VersionVerdict`).

```mermaid
stateDiagram-v2
  [*] --> resolve
  resolve --> notFound: no executable at the set path or on PATH
  resolve --> unsafePath: Windows .cmd path with a percent sign or a quote
  resolve --> askVersion: found
  askVersion --> versionTimeout: no answer within 10 s
  askVersion --> versionFailed: the version call failed
  askVersion --> versionUnreadable: no X.Y.Z in its output
  askVersion --> compare: version read
  compare --> tooOld: below the minimum
  compare --> newer: above the tested range
  compare --> supported: in the tested range
  newer --> [*]: start, warn once
  supported --> [*]: start
```

The minimum and the tested range come from `opencode-versions.json` (`minimum`, `range`).

| Outcome | What the user sees |
| --- | --- |
| `supported` | nothing; the server starts |
| `newer` | the server starts; warning "OpenCode X is newer than the tested range R; some features may not work.", once per version |
| `tooOld` | instance `failed`: "OpenCode X is older than the supported minimum M." Sessions view: "The installed OpenCode is older than the supported minimum..." |
| `notFound` | instance `failed`: "OpenCode was not found on PATH. Install it or set its path." (or "OpenCode was not found at …") Sessions view: "OpenCode was not found..." |
| `unsafePath`, `versionTimeout`, `versionFailed`, `versionUnreadable` | instance `failed` with the reason; Sessions view: "OpenCode could not be used...", with the reason above the list |

All binary problems offer the same three fix actions: "Open install guide", "Set path", "Retry".

## 4. Workspace Trust gate

`src/instance/manager.ts`, `host.ts` (SPEC-INST-10). In Restricted Mode nothing starts: no version check, no process, no connection. The gate is the `untrusted` state of the instance manager; trusting the workspace sends it back to `idle`, and the next use starts the server without a reload.

```mermaid
stateDiagram-v2
  [*] --> untrusted: window opens in Restricted Mode
  untrusted --> untrusted: a command needs OpenCode
  untrusted --> idle: trust granted
  idle --> checking: view visible, or next use
  checking --> [*]
```

| State | What the user sees |
| --- | --- |
| `untrusted` | Status Bar `$(opencode-icon)   restricted` without a background colour (restricted mode is the user's choice, not a failure); tooltip "OpenCode needs a trusted workspace because the agent can run code from this folder." and a "Manage Workspace Trust" link. Sessions view: the same text with "Manage Workspace Trust". A command that needs OpenCode: the same text as an info Notification with "Manage Workspace Trust" |
| `idle` after trust | Status Bar `$(opencode-icon)   disconnected` for a moment; a visible Sessions view starts the server at once |

## 5. Connection state

`src/api/connection.ts` (SPEC-API-04). The connection follows the instance: while the server starts it is `connecting`; once the server runs, the event stream opens and the first resync ends, it is `connected`. A lost stream is `connecting` again, and after 30 s without a connection `disconnected`; attempts go on in the background.

```mermaid
stateDiagram-v2
  [*] --> disconnected
  disconnected --> connecting: instance checking, starting or restarting
  connecting --> connected: stream open and resync done
  connected --> connecting: stream lost, or instance restarting
  connecting --> disconnected: 30 s without a connection
  disconnected --> connected: stream back and resync done
  disconnected --> connecting: Retry
  connecting --> error: instance failed
  disconnected --> error: instance failed, or workspace untrusted
  error --> connecting: Retry
  error --> disconnected: trust granted
```

- The 30 s count starts anew when the instance changes state, when a new instance is attached, and on Retry ("Retry Starting the Server": an attempt now, and a new start if the instance failed).
- `error` carries its reason: `untrusted`, or `failed` with the instance failure.
- The idle instance (not started yet) is `disconnected` too.

| State | Status Bar | Chat editor header | Send |
| --- | --- | --- | --- |
| `connected` | `$(opencode-icon)` (icon only) | nothing | allowed |
| `connecting` | `$(opencode-icon)   connecting` | "OpenCode connecting" | blocked: "Not connected to OpenCode. Your message is kept." |
| `disconnected` | `$(opencode-icon)   disconnected`; tooltip with Retry | "OpenCode disconnected" and "Retry" | blocked, as above |
| `error` | `$(opencode-icon)   error`, error background | "OpenCode error" in the error text colour (with "Retry" after a failure) | blocked, as above |
| `error` with the reason `untrusted` (restricted mode) | `$(opencode-icon)   restricted`, no background colour (section 17) | "OpenCode in restricted mode" in a neutral colour (`data-oc-state="restricted"`), no "Retry" | blocked, as above |

## 6. Event stream and resync

`src/api/events.ts`, `connection.ts` (SPEC-API-02, -05). One SSE stream per instance carries all live events. The stream has no replay, so every (re)connect is followed by a resync: the extension reads the sessions, running sessions, permission requests and questions (and the history of each open chat editor) and replaces its state with them, then replays the events that came meanwhile. The steps have no state values in the code.

```mermaid
stateDiagram-v2
  [*] --> opening: instance running
  opening --> resyncing: response arrived, events are buffered
  opening --> waiting: no response, an error, or 45 s of silence
  resyncing --> live: snapshot applied, buffered events replayed
  resyncing --> waiting: a snapshot call failed
  live --> waiting: server closed, network error, or 45 s of silence
  waiting --> opening: after 0.5, 1, 2, 4, then every 8 s
  waiting --> opening: Retry, at once
  live --> [*]: instance gone
```

- OpenCode sends a heartbeat every 15 s; any byte counts, so 45 s of silence means the stream is dead.
- The wait starts over at 0.5 s only after a resync worked, so a server whose snapshot calls keep failing is asked every 8 s, not every 0.5 s.
- A 401 is handled by the connection (section 5): it follows a new instance, or has the instance manager end and restart the old one.

| Step | What the user sees |
| --- | --- |
| `opening`, `resyncing` | Status Bar `$(opencode-icon)   connecting` |
| `live` | Status Bar `$(opencode-icon)`; answers stream |
| `waiting` | `$(opencode-icon)   connecting`, after 30 s `$(opencode-icon)   disconnected` (section 5). Text that was streaming when the stream dropped starts again with "…" ("The beginning of this text is missing.") until its part ends (section 10) |

## 7. Provider check

`src/api/providers.ts` (SPEC-CFG-09). Once connected, the extension reads OpenCode's catalog to tell whether a model provider is set up. The answer is a hint only: nothing is blocked in any state. The catalog loads lazily, so an empty one is read again after 1, 2 and 4 s; if it stays empty (the free provider is off and nothing else is configured), that counts as no provider.

```mermaid
stateDiagram-v2
  [*] --> unknown
  unknown --> checking: connected
  checking --> ok: a provider is set up
  checking --> none: no provider set up, or the catalog stayed empty after the re-reads
  checking --> unknown: a read failed, or the catalog stayed half loaded
  ok --> none: read again after a catalog event or a login
  none --> ok: read again after a catalog event or a login
  ok --> unknown: connection lost
  none --> unknown: connection lost
```

A read again keeps the last answer until the new one is there, so the hint does not flicker.

| State | What the user sees |
| --- | --- |
| `unknown` | nothing |
| `checking` | Sessions view, while empty: "Connecting to OpenCode..." |
| `ok` | nothing |
| `none` | Sessions view: "No model provider is set up in OpenCode." with "How to set one up" and "Log in" (with sessions listed: the first line above the list). Chat editor: the same text above the input box, with the same two buttons; Send stays enabled |

## 8. Session display status

`src/store/status.ts`, `reduce.ts` (SPEC-API-06). Each session has one display status, derived from its server status, the outcome of its last turn, its pending permission requests and questions, and client flags. The diagram shows how events move it; when several apply, the higher row of the table wins.

```mermaid
stateDiagram-v2
  state "waiting-permission" as waitingPermission
  state "waiting-answer" as waitingAnswer
  state "waiting-review" as waitingReview
  [*] --> idle
  idle --> working: execution started
  working --> waitingPermission: permission asked
  waitingPermission --> working: permission replied
  working --> waitingAnswer: question asked
  waitingAnswer --> working: question replied or cancelled
  working --> waitingReview: edit held ("per change"), or a task ended with files to review ("per task")
  waitingReview --> working: held edit answered
  waitingReview --> idle: every change of the task resolved
  working --> done: succeeded, chat editor not active
  working --> idle: succeeded, chat editor active
  working --> error: execution failed
  working --> cancelled: execution interrupted
  done --> idle: user activates the chat editor
  done --> working: next turn
  error --> working: next turn
  cancelled --> working: next turn
  working --> interrupted: the instance ended, seen on the next one
  interrupted --> working: Continue, or any message
```

- `working` covers the server statuses `busy` and `retry` (OpenCode retries by itself, section 13).
- `done` is the `unseen` flag: set when a turn succeeds while its chat editor is not the active editor (also for a turn that ended during a disconnect), cleared when the chat editor becomes active or the next turn starts.
- `waiting-review`: in "per change" while a held edit request of the session waits (#359; a request that is not a held edit, such as a shell command, keeps `waiting-permission` above it, F10 of #18); in "per task" the client flag `review` from task end until every change of the task is resolved (SPEC-CHG-06, #235), also after a "per change" task whose rows are not all resolved.
- `interrupted` is the client flag of SPEC-INST-07 (`src/instance/recovery.ts`), below. It goes before `error` and `cancelled`: after a kill the record keeps the outcome of the turn before, which says nothing about the turn that was cut off. Any new turn or message clears it (`session.execution.started`, `session.inbox.enqueued`).
- The chat editor's live region speaks on these moves: "OpenCode is answering" when a working or waiting status begins; when it ends, "The answer failed" (`error`), "The answer was stopped" (`cancelled`, `interrupted`), else "Answer finished" with the number of changed files. A Stop adds "Stopping..." once (section 11).

| Priority | Status | Icon (Sessions view row, chat editor header and tab) | Text | Activity row above the input |
| --- | --- | --- | --- | --- |
| 1 | `waiting-permission` | `shield`, warning colour | "Waiting for permission" | "Waiting for permission"; the pending area shows a card per request (below) |
| 2 | `waiting-answer` | `question`, warning colour | "Waiting for an answer" | "Waiting for an answer"; the pending area names the question, with Stop |
| 3 | `waiting-review` | `diff`, warning colour | "Waiting for review" | "per change": while a held edit waits, the review card in the pending area; "per task": nothing (the task result) |
| 4 | `working` | `sync~spin`, blue | "Working" | "Working: read src/a.ts" while a tool runs, else "OpenCode is answering" |
| 5 | `interrupted` | `debug-disconnect`, orange | "Interrupted" | above the input box "Interrupted when OpenCode stopped." with **Continue** |
| 6 | `error` | `error`, red | "Error" | – |
| 7 | `cancelled` | `circle-slash` | "Cancelled" | – |
| 8 | `done` | `check`, green | "Done" | – |
| 9 | `idle` | `circle-outline` | "Idle" | – |

Whatever the session's own status, while only its subagents work the pill "1 agent" or "N agents" stands in the input toolbar (a click lists the running subagents, SPEC-SUB-04), and Stop stays there too (section 11); a host without the pill's texts shows the activity row's line "1 subagent is working" or "N subagents are working" instead. The Sessions view lists working and waiting sessions first.

### Interrupted sessions

`src/instance/recovery.ts` (SPEC-INST-07, -08; v0.3.0). The session recovery keeps the **running set**, the IDs of the sessions (subagents too) with the server status `busy` or `retry`, in the workspace state (`opencode.runningSessions`), and checks it when a new instance runs. It has no state value of its own; the diagram names the steps.

```mermaid
stateDiagram-v2
  state "following" as following
  state "kept" as kept
  state "checking" as checking
  state "stopping" as stopping
  [*] --> checking: first snapshot of an instance
  checking --> following: interrupted sessions marked, set cleared
  following --> following: a status changes, written at most every 500 ms
  following --> kept: the instance ends (crash, kill, deactivate)
  kept --> checking: first snapshot of the next instance
  following --> stopping: Stop or Restart Server
  stopping --> kept: sessions cancelled or 3 s over, set cleared
  kept --> kept: Stop or Restart before the first snapshot, set kept
```

- `following`: only the status changes of the instance whose first snapshot was checked count. A burst of changes is one write (leading and trailing, 500 ms); an empty set removes the key.
- `kept`: an instance end sets every status idle in the store; the set does not follow that, so it keeps what ran, also across a window reload. A Stop or Restart before the first snapshot of the instance was checked (a slow or failed first resync) leaves it: it is still that of the instance before.
- A window without a folder (no workspace storage) shares its database (`no-workspace.db`) with every such window: there the recovery detects nothing and stores nothing (OS-5).
- `checking` runs inside the resync's batch, right after the snapshot and before the buffered events, only for a new instance (not on a reconnect to the same one). Every session of the set, plus every root session whose record has a `time.busy` later than its `time.idle` (or no `time.idle`; the fallback for a write that was lost), plus every session of the **marked set** (`opencode.interruptedSessions`, the sessions marked before, each with the `time.busy` of its cut-off turn) whose `time.busy` is unchanged, that does not run now (`/api/session/active`) gets the `interrupted` flag, and its pending permission requests and questions are withdrawn: nothing answers them, also not unattended mode (SPEC-PERM-04). The record's `outcome` is that of the turn before and is not read. The log says "Sessions interrupted when OpenCode ended: N".
- A cancel is no interrupt: an execution that ends `interrupted` while the instance runs, also with the reason `shutdown` (a reject or dismiss without a message), sets the status idle while the instance is live, so the session leaves the set and shows `cancelled`. Only `checking` sets the flag. OpenCode writes no `time.idle` and no `outcome` for a turn ended by a reject or dismiss (2.4.1–2.4.3), so a root whose turn ends other than `succeeded` while the instance is live goes into the stopped set (below), and the fallback skips it until its next turn.
- `stopping` (`prepareStop`, the manager's `beforeStop`): the working sessions are interrupted level by level, deepest first, at most 8 at a time; for at most 3 s (or until the process ends by itself) a session that starts working again (a cancelled subagent's result starts its parent) is interrupted again. Then the set is cleared, so these sessions show `cancelled`. A session that still works after 3 s goes into the **stopped set** (`opencode.stoppedSessions`, with the time of the stop): its record keeps a `time.busy` later than its `time.idle`, and the fallback skips it until its next turn. It shows the outcome of its turn before. Which sessions still work is read while the instance lives, so a crash during the wait still records them. The time of the stop is the extension host's clock; the server runs on the same machine, so it matches `time.busy`. Unattended mode (SPEC-PERM-04) approves nothing while a Stop or Restart is under way (`InstanceManager.isStopping`).
- **Continue** (`opencode.chat.continueInterrupted`; in the chat editor, inline on the Sessions view row, `contextValue` `session.root.interrupted`) sends "Continue where you left off." as a plain prompt: the session's model, agent and approval mode stay. One message at a time, as Send; while not connected it says "Not connected to OpenCode. Continue once it is connected again." Main sessions only (`ViewSession.continuable`; the Sessions view lists only those): a subagent's notice has no button, and the action refuses it with "Continue the main session; its subagents go on from there." A new turn or message of a main session clears the flag of its subagents at any depth. Its outcome reaches the chat editor as the result `continue`.
- The marked set forgets a session once its flag goes (Continue, a new message or turn, deleted), or when a later `checking` finds a newer `time.busy` (a turn in another client or while the window was closed).
- A session deleted while interrupted loses the flag with its record; the set forgets it. Stored values that are no list (or no object, for the stopped and marked sets) are ignored with a warning and written again clean; more than 1000 IDs keep the newest 1000.

### A permission card

`src/permissions/broker.ts`, `src/webview/permission.tsx` (SPEC-PERM-02, -08, SPEC-SUB-03; v0.3.0). Each pending permission request of the session or one of its subagents has a card in the pending area, in arrival order; from four requests on, the area says "N requests are waiting" and scrolls. The card has no state value of its own: the diagram names the steps, and the element state (`data-oc-state`) is `denying`, `confirming` or `sending`.

```mermaid
stateDiagram-v2
  state "asking" as asking
  state "denying" as denying
  state "confirming" as confirming
  state "sending" as sending
  [*] --> asking: permission asked
  asking --> sending: Allow once, Allow all or Save (all shown), Allow for this session
  asking --> denying: Deny...
  denying --> asking: Cancel, Escape
  denying --> sending: Deny and stop, Deny
  asking --> confirming: Allow all or Save, not all shown
  confirming --> confirming: requests changed, shown first, the button waits again
  confirming --> asking: Cancel, Escape, all shown again
  confirming --> sending: Allow all N, Save all N
  sending --> [*]: permission replied
  sending --> [*]: 404, "Answered in another client"
  sending --> asking: refused or failed, the error below the input box
  asking --> [*]: replied elsewhere, a cascade or withdrawn, with a note
```

- `asking`: "Permission needed: …" for a screen reader (assertive, SPEC-PLAT-03); the tool, its targets, "from subagent X" for a subagent's request, and the answers: **Allow once** (`once`), **Allow for this session** (`once`, and a grant of the listed patterns, kept by this VS Code only, that answers what they cover in the session that asked by itself; the pattern count when there are several, a visible hint on its scope, a warning that names a pattern covering every request of the action; inert for 0.75 s after the card's requests or patterns changed; for shell only exact commands or literal words with a trailing ` *`, never on `external_directory`; #86), **Save for this project** (`always`, with the exact patterns; not for edits, nor when a pattern is `*`) and **Deny...**, last. All inert while not connected.
- `denying` (#135): the deny step in place of the buttons; what the card asks for stays, greyed. Its heading says what it denies: one `reject` settles every pending request of its step (the same assistant message of the same session), so with other requests of the step it reads "Deny all N requests of this step" with the list. The feedback field has the focus; **Deny and stop** without feedback, **Deny** with it, and **Cancel**. Escape anywhere in the card is Cancel. **Deny** waits 0.75 s after the step opened or the requests it denies changed (the heading and list change first); Enter in the field denies only when it went down there and not as a repeat. The feedback is kept until the card goes, across a hidden tab too. The host refuses the deny if the step no longer has the requests the step named.
- `confirming` (#135): the user never allows or saves what the card did not show. "Allow all" (or Allow once of one request) of a card that does not show every request it answers (the commands of the first 200 shell requests; the first 200 targets of another tool's requests, and of shell requests whose command is not known, shared by all of them; `listingOf` of broker.ts, for the view and the broker alike): "N commands are not shown. Allow all anyway?" or "N requests are not shown. Allow all anyway?" with **Allow all N** and **Cancel**, which has the focus; on a card of one request "N targets are not shown. Allow anyway?" with **Allow once**. Save of a card whose patterns end in "and N more" or that does not show every request: "N patterns are not shown. Save anyway?" (with the requests not shown, if any) with **Save all N** and **Cancel**. Its answer names only the requests it shows (a snapshot); when they change, it shows them first and its button waits 0.75 s again, as after it opened. The host refuses such an Allow all or Save, and an Allow once or Save of one such request, without the confirmation, which only the webview's message carries (never a command's arguments); Allow for this session is not offered on such a card. A subagent's requests are a step of their own: the reject cascade does not cross sessions (pinned by the contract tests).
- `sending`: "Sending...", `aria-busy`, every button inert; the broker sends the reply on the route of the session that asked (a subagent's own). It lasts from the click until OpenCode's `permission.replied` (or a withdrawal), not only until the 200, and covers the other requests of the step while a deny is on its way. A second answer meanwhile sends nothing. The deny sends the IDs of the requests the user confirmed; the host refuses it unless they are exactly the step.
- When the card goes with the focus in it, the card after it takes the focus, the first when it was the last, else the input box. When a step closes with the focus in it (Cancel, Escape), the button that opened it takes it; when it closes by itself (the card shows all again), the card takes it, never an answer.
- The tool call of a request that settled without this window's answer keeps a note (client-only, it survives a resync): "Answered in another client" (another client replied, or the reply was 404), "Allowed by your saved approval" (an `always` cascade), "Withdrawn" (it went without a reply, e.g. after a Stop), "Allowed for this session: <target>" (a grant of the session answered it by itself, #86). The requests this window answered or denied by cascade get none, also when they are withdrawn before their event comes. A subagent's latest note also shows on its parent's `subagent` row; a new note is said in the polite live region.
- Ctrl+Alt+P (Cmd+Alt+P on macOS, `opencode.pending.focusNext`) moves the focus to the next card and wraps; `opencode.pending.allowOnce`, `.allowForSession`, `.allowAndSave` and `.deny` answer the focused card as its button does (`.deny` opens the deny step, run again it denies; `.allowOnce` and `.allowAndSave` open the confirmation where the button does). A held key never answers: a run while the key of the last run, or of a step's opening, is still down (from its keydown, repeats included, to its keyup; a blur or a hidden tab lets go of all keys; modifiers do not count), or within 0.75 s of the last run, may open a step but answers neither from a card's row nor from a step (`held-keys.ts`), or focus the first one when none has the focus.

### A review card

`src/permissions/broker.ts` (`accept`), `src/review/heldFiles.ts`, `src/webview/review.tsx` (SPEC-CHG-09, FR-CHG-21, FR-PERM-09; v0.7.0, #358). In review mode "per change" each held edit request of the session or one of its subagents has a review card in the pending area, in arrival order with the other cards, one per request. As with a permission card, the diagram names the steps; the element state is `checking`, `rejecting`, `confirming` or `sending`.

```mermaid
stateDiagram-v2
  state "reviewing" as reviewing
  state "checking" as checking
  state "rejecting" as rejecting
  state "confirming" as confirming
  state "sending" as sending
  [*] --> checking: edit held, rule check not passed
  [*] --> reviewing: edit held
  checking --> reviewing: rule check passed
  checking --> rejecting: Reject...
  reviewing --> sending: Accept (shown in full, no file changed)
  reviewing --> confirming: Accept, not shown in full or a file changed
  confirming --> confirming: what it confirms changed, the button waits again
  confirming --> reviewing: Cancel, Escape, nothing left to confirm
  confirming --> sending: Accept anyway
  reviewing --> rejecting: Reject...
  rejecting --> reviewing: Cancel, Escape
  rejecting --> sending: Reject
  sending --> [*]: permission replied, "Accepted" or "Rejected"
  sending --> reviewing: refused (a file changed since, not held, not in the tree), the error below the input box
  reviewing --> [*]: replied elsewhere, a cascade or withdrawn, with a note
```

- `reviewing`: "Review needed: …" for a screen reader (assertive); the tool, "Review this change · N files", the files with their diffs and Open diff, the notes of a file with unsaved changes or changed since the agent proposed the edit, **Accept** (the only primary button; inert for 0.75 s after the card appeared or its files changed) and **Reject...**, last. The call says "Waiting for your review".
- `checking`: the rule check of the request against its agent's deny rules (#357) has not passed: "Checking whether this agent may edit files..." (while it keeps failing: "... only Reject is possible."), Accept inert, and the broker refuses it; Reject stays.
- `confirming`: the card does not show the change in full (files after the first 50, a cut diff, a path no file names, a file that is not UTF-8, no diff at all) or a file changed or cannot be checked: the text says which, then "Accept anyway?" with **Accept anyway** and **Cancel**, which has the focus. Only its button sends `unlisted` and `overwrite` (the indexes of the files it showed as changed or not to be checked), never a command's arguments. Before it replies, the host reads the files again; a file that changed or cannot be checked and is not among those refuses Accept, and the card shows the new set and asks again.
- `rejecting`: the reject step in place of the buttons, as the deny step of a permission card: its heading names the other requests of the step, the feedback field has the focus (at most 10,000 characters), **Reject** and **Cancel**; without feedback the host sends "The user rejected this change.", so the agent goes on.
- `sending`: "Sending...", `aria-busy`, every button inert, until OpenCode's `permission.replied` (or a withdrawal).
- A held key never answers; `opencode.pending.accept` and `opencode.pending.reject` answer the focused review card as its button does (Reject opens the step).

### A form card

`src/permissions/forms.ts`, `src/webview/form.tsx` (SPEC-PERM-05, SPEC-SUB-03; v0.3.0, #84). Each pending form of the session or one of its subagents (the questions of the `question` tool, or a form of another source) has a card in the pending area, after the permission cards. The element state is `dismissing` or `sending`; a field with an error has the state `invalid`.

```mermaid
stateDiagram-v2
  state "asking" as asking
  state "dismissing" as dismissing
  state "sending" as sending
  [*] --> asking: form.created
  asking --> asking: Submit, a field has an error (shown at the field)
  asking --> sending: Submit
  asking --> dismissing: Dismiss...
  dismissing --> asking: Cancel, Escape
  dismissing --> sending: Dismiss, Dismiss and stop
  sending --> [*]: form.replied, form.cancelled
  sending --> [*]: 409 or 404, "Answered in another client"
  sending --> asking: 400 at a field, or refused or failed (the error below the input box)
  asking --> [*]: answered or dismissed elsewhere, withdrawn, with a note
```

- `asking`: "Question waiting: …" for a screen reader (assertive); the fields, **Submit** and **Dismiss...**.
- `dismissing` (#135): the dismiss step in place of the buttons; the fields stay, greyed and not editable. The reason field has the focus; **Dismiss and stop** (no reason: the turn ends) or **Dismiss** (a reason: the agent goes on), and **Cancel**; Escape anywhere in the card is Cancel. The dismiss button waits 0.75 s after the step opened; a link of an external field is no link while the step is open. The answers and the reason are kept until the card goes. The fields follow `when` as the user changes them. Buttons inert while not connected.
- `sending`: "Sending...", `aria-busy`, fields and buttons inert, from the click until OpenCode's event, on the route of the session that asked. A second answer meanwhile sends nothing.
- Focus, the next card and the notes on the `question` call are as for a permission card; `opencode.pending.submitForm` and `.dismissForm` answer the focused card as its buttons do (`.dismissForm` opens the dismiss step, run again it dismisses).

## 9. Answer step

`src/store/reduce.ts`, `state.ts`, `src/chat/view.ts` (SPEC-CHAT-04, -07, -16, SPEC-API-09). An answer is made of steps: each step is one assistant message, which streams until OpenCode ends it. A step ends well, fails with an error, or is stopped. If the server ends before the step was saved, the extension keeps what it streamed and marks it incomplete.

```mermaid
stateDiagram-v2
  state "complete, failed" as failed
  state "complete, cancelled" as cancelled
  [*] --> streaming: step started, or its first part arrived
  streaming --> complete: step ended
  streaming --> failed: step failed with an error
  streaming --> cancelled: step failed with type aborted
  streaming --> incomplete: server ended before the step was saved
  incomplete --> complete: resync finds the saved, finished step
```

- In the code the message has `complete` and `incomplete` flags; a failed or stopped step is `complete` with an `error` (type `aborted` for a Stop).
- A step read from a snapshot that is not finished is `streaming` while the server still runs its session, else `incomplete`.
- The "Incomplete" note ends when the session gets a new message. The step then shows as `streaming` again, because it never became `complete` (#63).
- A failed step that already showed text, Thinking or a tool call, and whose error comes from the provider (type `provider.*`), also says "The answer above is incomplete."; the usual case is a content filter.

| State | What the user sees (`chat.assistant-message` state) |
| --- | --- |
| `streaming` | the parts appear as they stream (`streaming`, `aria-busy`) |
| `complete` | the parts (`complete`) |
| complete, failed | an error block: the cause in words (for example "Authentication with the provider failed", "Rate limit reached", "The provider blocked the answer (content filter)", "Context window exceeded; compaction suggested"), "OpenCode reported: …", "The answer above is incomplete." when the provider stopped it partway, "Retry", and for a context overflow "Compact and retry" (section 13) |
| complete, cancelled | the note "Cancelled" with a ring dot, no error block |
| `incomplete` | the parts so far and the note "Incomplete: OpenCode stopped before this was saved." (`incomplete`) |

## 10. Parts of an answer

`src/store/reduce.ts`, `src/chat/tools.ts`, `src/webview/parts.tsx` (SPEC-CHAT-04, SPEC-API-09). A step holds parts: text, reasoning ("Thinking") and tool calls. Each part streams on its own and ends with its own event; an ended step ends any part that is still open.

### Text and reasoning

Text and reasoning parts share one machine (`PartState`). A part whose beginning was missed (first seen as a delta, or the stream dropped while it streamed) carries the `gap` flag until its end event brings the whole text.

```mermaid
stateDiagram-v2
  state "streaming, gap" as gap
  [*] --> streaming: started
  [*] --> gap: first seen as a delta
  streaming --> gap: stream dropped and came back
  streaming --> done: ended, or its step ended
  gap --> done: ended, with the whole text
  streaming --> incomplete: server ended first
  gap --> incomplete: server ended first
```

| State | Text part | Reasoning part |
| --- | --- | --- |
| `streaming` | the text grows; pulsing dot, read as "Being written" | "Thinking… N s" (the counter, a pulsing ring), collapsed until the user opens it; without text a plain row "Thinking… N s" |
| `streaming`, gap | starts with "…" ("The beginning of this text is missing.") | the same, inside "Thinking" |
| `done` | the text, no dot | "Thought" (its duration and time at the right end), collapsed; without text a plain row |
| `incomplete` | the text so far, ring dot | "Thought", ring dot |

### Tool call

A tool call first streams its input, then runs, then ends with its result or an error (`ToolStatus`). If the server ends first, the view shows it as interrupted, and while a permission request of the call is pending as waiting (view statuses only, `ViewToolStatus`).

```mermaid
stateDiagram-v2
  [*] --> streaming: input started
  streaming --> running: tool called
  running --> waiting: permission request pending (view only)
  waiting --> running: request allowed, withdrawn or answered elsewhere
  waiting --> error: request denied, tool failed
  running --> completed: tool succeeded
  running --> error: tool failed
  streaming --> interrupted: server ended first
  running --> interrupted: server ended first
```

| Status | What the user sees (one collapsed row: icon, name, target, status, duration) |
| --- | --- |
| `streaming` | `loading~spin` "Preparing" |
| `running` | `loading~spin` "Running"; the activity row says "Working: read src/a.ts" (tool and target) |
| `waiting` | `bell` "Waiting for you"; running dot; the card above the input box asks |
| `completed` | `check` "Done" and the duration; green dot |
| `error` | `error` "Failed"; expanded, the error; red diamond dot |
| `interrupted` | `circle-slash` "Interrupted"; ring dot |

- A call whose permission request is pending (its `source` names the call, SPEC-PERM-08) shows `waiting` while the request is pending, whichever session asked, so also a subagent's call in its own chat editor. The store builds the message again when the request comes or goes (`touchRequestRow`); the row is `running` again after Allow once, shows its end state after a deny (the call fails with `aborted` or the feedback), and shows nothing stale after a withdrawal or an answer in another client (those leave their note). Only a call that streams or runs waits; the card keeps its own announcement, the row adds none.
- A stopped or failed step always closes its tool calls: OpenCode sends `session.tool.failed` for every call that has no result yet (input still streaming, waiting for a permission, or running) before `session.step.failed`, and the durable record has the call as `error` (2.4.1–2.4.3, `probes-tools`, issue #64). A Stop gives the error `aborted` ("Tool execution interrupted"), or `tool.execution` for a running shell call; a provider connection that breaks while the step streams its tool call gives `provider.transport`. The row therefore ends as "Failed", live and after a resync, never as a "Running" or "Preparing" that stays. `finishParts` (`src/store/reduce.ts`) ends only the part's streaming state and keeps the call's status, so it is a fallback for an event OpenCode does not send. Only the server ending first (`endInstance`, SPEC-API-09) leaves a call open, and that shows "Interrupted".
- A `subagent` call ends at once: the tool only starts the subagent, which runs on in the background. Once the store knows the subagent, its row shows the subagent's status instead of the call's (SPEC-SUB-02): "Working..." (running dot) while it works, "Waiting for you" while it waits for a permission, an answer or a review, then "Done", "Failed", "Cancelled" (after a Stop) or "Interrupted" (the server ended), with the subagent's run as the duration once it ended. The status element carries it as `data-oc-state` (`working`, `waiting`, `done`, `failed`, `cancelled`, `interrupted`); the part keeps the call's own state `completed`.

### Subagent block

The block of a `subagent` call (SPEC-SUB-02, v0.6.0) is its child's status as the row says it, plus `starting` before there is a child; `view.subagentBlock.status` is that. It never has a state of its own.

```mermaid
stateDiagram-v2
  [*] --> starting: call without a child, or a child that has not run
  starting --> working: child runs
  working --> waiting: permission, answer or review pending
  waiting --> working: answered
  working --> done: succeeded
  working --> failed: failed
  working --> cancelled: stopped, or deleted while working
  working --> interrupted: instance ended
  done --> working: the child runs again
  failed --> working: the child runs again
  cancelled --> working: the child runs again
```

- A result (a `synthetic` message with `metadata.childID`) comes when the child goes idle: one per run. It lands in the block of the latest call naming that child, until a later call names it again; the block then shows the latest result, the older ones behind "Earlier results".
- A status that ends is announced once ("Subagent explore: Done"), by the block of the newest call of the child only (`current`): the earlier blocks of a resumed child end in the same patch but say nothing; a child that runs again and ends again is announced again.
- A deleted child ends the block with the status of its last result, else `cancelled`; the results stay.

## 11. Send and Stop

`src/webview/app.tsx`, `state.ts`, `src/chat/actions.ts`, `view.ts` (SPEC-CHAT-05, -07). Stop is always the last button at the right end of the input toolbar while the session or a subagent works (#219); left of it stands Queue while the session itself works and Send otherwise, and Send alone when nothing works. A Stop that is under way keeps its place for the moment in which nothing works any more ("Send and Stopping..."); Escape or Stop in an idle session starts no Stop at all (nothing to stop: the host says nothing is stopping). Subagents run in the background and do not block Send: while only they work, Send stays, with Stop right of it. A send is on its way until the host answers; meanwhile another send is ignored.

```mermaid
stateDiagram-v2
  state "Send" as send
  state "Send, message on its way" as sending
  state "Send and Stop" as subagents
  state "Queue and Stop" as stop
  state "Send and Stopping..." as stopping
  [*] --> send
  send --> sending: Enter or Send with a draft that can be sent
  subagents --> sending: Enter or Send with a draft that can be sent
  sending --> send: result arrives
  send --> subagents: only subagents work
  subagents --> send: the last subagent is idle
  send --> stop: the session starts working
  subagents --> stop: the session starts working
  stop --> subagents: the session's turn ends, subagents work on
  stop --> send: the session and its subagents are idle
  stop --> stopping: nothing works, a Stop is still under way
  subagents --> stopping: nothing works, a Stop is still under way
  stopping --> send: the cancel is over
  stopping --> stop: a turn starts during the watch
```

- After the result the button is whichever of the other states fits the session then.
- The host checks the send again: connected, the session exists, the session itself is idle, no other message on its way.
- In the code: the webview signal `sending`; `ViewSession.busy` is the session's own server status (`busy` or `retry`), `ViewSession.subagents` the number of working subagents at any depth (protocol 2).
- In a subagent's own chat editor (`ViewSession.parent` is set) the session's own status decides: while it is `busy` or `retry` the input is locked (`subagentLocked`, `state.ts`) and the host refuses a send (`ChatActionRunner.deliver`, SPEC-SUB-06); there is no Queue state for a child. A subagent of that child working does not lock it.
- A send while subagents work starts a parent turn; the subagents run on, and each result starts another parent turn. If a result starts one at the same moment, OpenCode refuses the send as busy and the draft stays.

| State | What the user sees |
| --- | --- |
| Send | "Send" at the right of the input box; Enter sends. Not connected: "Not connected to OpenCode. Your message is kept." above the input. Too long: "The message is too long: 262,144 characters at most." |
| Send, message on its way | "Send", but Enter and Send do nothing until the result. Success: the sent text leaves the draft and the history jumps to the latest. Failure: "The message was not sent. OpenCode reported: …" (or "A message to this session is already on its way.", "OpenCode is still working on this session. Wait for it or stop it."), the draft is kept |
| Send and Stop | "Send", and "Stop" at the right end of the toolbar; the pill "1 agent" or "N agents" before the usage in the toolbar (SPEC-SUB-04); without its texts the activity row says "1 subagent is working" or "N subagents are working", with no button |
| Queue and Stop | "Queue" (Send turned into it) and "Stop" at the right end; Escape in the input box stops too (as in "Send and Stop"). The activity row says what happens |
| Subagent working (child's chat editor) | The input box is read-only with "The subagent is working. You can answer its requests above."; Enter, Send, Queue, **+** and the slash button do nothing; Stop and the cards work. The draft stays. When the child is idle again the input box is enabled and sends to the child |
| Send and Stopping... | "Send", and "Stopping..." (inert) at the right end, as long as the Stop is under way after nothing works any more (the cancel's 2 s watch); it ends without a Stop button. It is never started by an idle session |

### A Stop button

The Stop of the input toolbar is the only Stop button (#219), with these states. "Stopping..." holds from the click or Escape until the cancel cascade, its 2 s watch and its re-check are over (section 12); the host decides it (`ChatActionRunner.stopping`), so Escape and the Command Palette show it too.

```mermaid
stateDiagram-v2
  state "Stop" as stop
  state "Stopping..." as stopping
  state "Stop, inert" as inert
  [*] --> stop: the session or a subagent works
  stop --> stopping: Stop or Escape
  stopping --> stop: cancel failed, a message sent, or the tree still works after the re-check
  stopping --> [*]: cascade over, nothing works
  stop --> inert: not connected
  inert --> stop: connected again
  stop --> [*]: nothing works
```

| State | What the user sees (`data-oc-state`) |
| --- | --- |
| Stop | "Stop" with the `debug-stop` icon |
| Stopping... | "Stopping..." (`stopping`), inert (`aria-disabled`, keeps the focus); the screen reader hears "Stopping..." once per Stop |
| Stop, inert | "Stop", inert while the connection is not `connected` |

A failed Stop says "The session was not stopped. OpenCode reported: …" below the input, and Stop works again.

## 12. Cancel cascade

`src/chat/cancel.ts`, `actions.ts` (SPEC-SUB-05, SPEC-CHAT-07). Stop interrupts the session, then its working subagents, deepest first. An interrupted subagent sends a "cancelled" result to its parent, which would start a new parent turn, so for 2 s the cascade interrupts anything in the tree that starts working again, and at the end interrupts whatever still works. The steps have no state values in the code; while any of them runs, the Stop buttons say "Stopping..." (`CancelCascade.cancelling`).

```mermaid
stateDiagram-v2
  [*] --> interruptSession: Stop while the tree works
  interruptSession --> failed: interrupt failed while the session itself worked
  interruptSession --> interruptSubagents: interrupt sent
  interruptSubagents --> watching: working subagents interrupted, deepest first
  watching --> watching: a tree session starts working, interrupted at once
  watching --> recheck: after 2 s
  watching --> [*]: the user sends a message, its turn runs
  recheck --> [*]: whatever still works interrupted
  failed --> [*]
```

- Stop on an idle tree does nothing. A second Stop while one is on its way joins it.
- A message sent during the cascade ends the watch, so its turn runs; the working subagents of the stopped turn are interrupted all the same.
- After the subagents and again after the re-check, the permission requests of the tree are listed again, and those OpenCode no longer has disappear from the pending area: an interrupt sends no reply event.
- After a Stop the parent does not answer by itself; it learns of the cancelled subagent with the next message. The subagent's row in the parent says "Cancelled" with how long the subagent ran (section 10).

| Step | What the user sees |
| --- | --- |
| `interruptSession`, `interruptSubagents`, `watching`, `recheck` | every Stop says "Stopping..." (section 11); the sessions turn `cancelled` one by one, the stopped steps show "Cancelled" |
| end | Send again; the session shows "Cancelled" (`circle-slash`); the screen reader hears "The answer was stopped" |
| `failed` | "The session was not stopped. OpenCode reported: …" below the input; Stop works again |

## 13. Retry and Compact and retry

`src/chat/actions.ts`, `src/webview/parts.tsx` (SPEC-CHAT-16). A failed step shows "Retry", which sends the user message of that turn again. A context overflow also shows "Compact and retry": OpenCode summarizes the session first, and only if that worked is the message sent again. Retry waits for the session itself, like Send; Compact and retry waits for its subagents too. The steps have no state values in the code.

```mermaid
stateDiagram-v2
  state "error block" as errorBlock
  [*] --> errorBlock: a step failed
  errorBlock --> retrying: Retry
  errorBlock --> compacting: Compact and retry
  retrying --> sent: connected, session idle, message found
  retrying --> refused: not connected, session works, session deleted, or no message
  compacting --> waitCompaction: compaction accepted
  compacting --> refused: not connected, session or a subagent works, or compaction refused
  waitCompaction --> sent: compaction succeeded
  waitCompaction --> refused: compaction failed, connection lost, session deleted, or 10 minutes
  refused --> errorBlock: reason below the input
  sent --> [*]: a new turn starts
```

| Step | What the user sees |
| --- | --- |
| error block | "Retry", hidden while the session works; "Compact and retry" (context overflow only), hidden while the session or a subagent works |
| `retrying`, `compacting`, `waitCompaction` | both buttons disabled until the result; Send waits too |
| `refused` | below the input: "There is no message to send again.", "Not connected to OpenCode. Retry once it is connected again.", "This session was deleted.", "OpenCode is still working on this session. Wait for it or stop it.", "The session was not compacted. OpenCode reported: …", or "The session was not compacted, so the message was not sent again." |
| `sent` | a new turn; the session is `working` |

### OpenCode retries by itself

After a rate limit or a network failure OpenCode schedules a retry of its own. These are the server statuses (`ServerStatus`) of the session.

```mermaid
stateDiagram-v2
  [*] --> busy: execution started
  busy --> retry: retry scheduled
  retry --> busy: next step started
  busy --> idle: execution ended
  retry --> idle: execution ended
```

| Status | What the user sees |
| --- | --- |
| `busy` | display status `working` |
| `retry` | display status `working`; above the input "Retrying in N s (attempt n)", counting down |
| `idle` | the display status of the outcome (section 8) |

## 14. History: following and older pages

`src/webview/history.tsx` (SPEC-CHAT-03, FR-CHAT-22, SPEC-API-10). While the history is at the bottom it follows new output. Only the user ends that: scrolling up by wheel, keys, scroll bar or touch (also by less than 40 px), or ending further than 40 px from the bottom. The history's own scrolling never does.

```mermaid
stateDiagram-v2
  state "following" as following
  state "not following" as scrolledUp
  [*] --> following: opens at the newest content
  [*] --> scrolledUp: restored position above the bottom
  following --> scrolledUp: user scrolls up, or ends over 40 px from the bottom
  scrolledUp --> following: Jump to latest, a message sent, or back within 40 px
```

The code keeps it in `follow` (and `pinned` for the button).

| State | What the user sees |
| --- | --- |
| following | new output keeps the view at the bottom |
| not following | the view stays where it is, also when content above changes; "Jump to latest" (`arrow-down`) below the history, also **OpenCode: Jump to Latest** |

### Older pages

The history loads 50 messages at a time; the next older page is asked for when the view comes within 200 px of the top.

```mermaid
stateDiagram-v2
  state "loading" as loadingOlder
  state "asked, no page" as noPage
  [*] --> idle
  idle --> loadingOlder: within 200 px of the top, older messages exist
  loadingOlder --> idle: page arrived
  loadingOlder --> noPage: request ended without the page
  noPage --> loadingOlder: the user scrolls at the top again
```

| State | What the user sees |
| --- | --- |
| loading (`loadingOlder`) | "Loading older messages..." at the top |
| idle, asked, no page | nothing; an empty session says "No messages yet." |

## 15. Chat editor tab

`src/chat/editors.ts`, `view.ts` (SPEC-CHAT-01). A chat editor shows one session. It may open before the store knows the session (a new session, or a tab restored after a reload), and it notices when the session is deleted. The state is `ViewSession.presence`.

```mermaid
stateDiagram-v2
  [*] --> loading: opened before the store knows the session
  [*] --> known: session in the store
  loading --> known: session arrives
  loading --> deleted: a full snapshot lacks it, or its history answers 404
  known --> deleted: session deleted, or gone from a snapshot
  deleted --> [*]: Close
```

A hidden tab keeps no page; when it shows again it gets everything anew from the store, and its draft and scroll position from its saved state.

| State | What the user sees |
| --- | --- |
| `loading` | "Loading the session..." and the input box; the tab shows the OpenCode icon |
| `known` | header (title, status, model and agent), history and input box; the tab shows the status icon |
| `deleted` | "This session was deleted." with "Close"; the tab shows the OpenCode icon |

### The popup of the input box

`src/webview/input/inputBox.tsx`, `keys.ts`, `completion.ts` (SPEC-CHAT-02, v0.4.0). The `/` and `@` lists open above the input box while the user types a token. The code has no named state variable: the popup is `closed` without a token (or when its source declines it, `none`), `open` with a token and no entry to accept (loading, no matches), and `active` with an active entry (`InputKey.popup`). While it is not `closed`, `ChatState.listOpen` is set and the recall (SPEC-CHAT-18) stands back.

```mermaid
stateDiagram-v2
  [*] --> closed
  closed --> open: typed a token, the source is loading or finds nothing
  closed --> active: typed a token, the source finds entries
  open --> active: typed on, entries found
  active --> open: typed on, nothing found
  active --> active: Up/Down/Home/End/PageUp/PageDown, hover
  active --> closed: Enter, Tab or a click accepts (a folder opens it again, an entry that changes nothing does not)
  open --> closed: Escape, blur, the token ends or the caret leaves it
  active --> closed: Escape, blur, the token ends or the caret leaves it
```

An IME composition changes nothing until it ends. Moving the caret into an old token does not open the popup; typing does.

| State | What the user sees |
| --- | --- |
| `closed` | the text area, a plain text box; Enter sends, Escape stops, Tab moves the focus |
| `open` | "Loading suggestions..." or "No matches" above the input box; the text area is a combobox that is not expanded; Escape closes; Enter and Tab as when `closed`, but Enter does nothing while loading (#169) |
| `active` | up to 10 rows (at most 100 entries, then "N more. Type on to narrow the list."), the active one marked; the text area is an expanded combobox; Enter or Tab accepts, Escape closes, and none of them reaches VS Code; while newer entries load, Enter does nothing (#169) |

### The todo line

`src/webview/todo.tsx`, `src/chat/todo.ts` (SPEC-CHAT-13, v0.8.0, #392). The last row of the header while the session's latest todo list has items. Open or closed is `ChatState.todoOpen`, kept for the page only: a page that (re)loads starts closed. Each chat editor shows its own session's list.

```mermaid
stateDiagram-v2
  [*] --> none
  none --> closed: a list with items (a call, or read back from older pages)
  closed --> open: its button, or opencode.chat.toggleTodo
  open --> closed: its button, opencode.chat.toggleTodo, or Escape (the focus goes to the button)
  closed --> none: the list emptied, or a staged revert hides every call
  open --> none: the list emptied, or a staged revert hides every call
```

The page keeps the open state while there is no line: a list that comes back shows open if it was open.

| State | What the user sees |
| --- | --- |
| `none` | no line; the header ends with what is above it |
| `closed` | "Todo 3/7 · <item in progress>" and a chevron down |
| `open` | the line with a chevron up, and below it every item (at most 500, then "N more items") with its status icon, at most 40 % of the window high, then it scrolls |

## 16. Sessions view welcome content

`src/ui/sessionsWelcome.ts`, `sessionsView.ts` (SPEC-SES-01, SPEC-INST-01, -10, SPEC-CFG-09). The empty Sessions view says why it is empty and offers the fix. The state (context key `opencode.sessions.welcome`) is chosen anew on every change of the connection, the instance, the provider check and the rows; the diagram shows the usual moves.

```mermaid
stateDiagram-v2
  [*] --> untrusted: Restricted Mode
  [*] --> connecting: view visible, the server starts
  untrusted --> connecting: trust granted
  connecting --> notFound: binary not found
  connecting --> tooOld: binary too old
  connecting --> unusable: other binary problem
  connecting --> disconnected: start failed, crashed, or 30 s without a connection
  connecting --> noProvider: connected, no provider set up
  connecting --> empty: connected, no sessions
  connecting --> none: connected, sessions listed
  notFound --> connecting: Retry
  tooOld --> connecting: Retry
  unusable --> connecting: Retry
  disconnected --> connecting: Retry
  noProvider --> empty: a provider is set up
  empty --> none: first session
  none --> empty: last session deleted
```

- Welcome content shows only while the tree is empty. With sessions listed, a failure reason, a missing provider and "No folder is open: sessions are not tied to a project." show as a message above the rows.
- The instance `idle` shows "connecting": the visible view starts the server at once.

| State | What the empty view says | Buttons |
| --- | --- | --- |
| `untrusted` | "OpenCode needs a trusted workspace because the agent can run code from this folder." | "Manage Workspace Trust" |
| `notFound` | "OpenCode was not found. Install it, or tell the extension where it is." | "Open install guide", "Set path", "Retry" |
| `tooOld` | "The installed OpenCode is older than the supported minimum. Update it, or tell the extension where a newer one is." | the same three |
| `unusable` | "OpenCode could not be used. Fix the problem named above, or tell the extension where a working OpenCode is." | the same three |
| `disconnected` | "OpenCode does not answer." | "Retry", "Show log" |
| `connecting` | "Connecting to OpenCode..." (also while the first provider check runs) | – |
| `noProvider` | "No model provider is set up in OpenCode." | "How to set one up", "Log in" |
| `empty` | "No sessions yet." | "Start a session" |
| `none` | the list of sessions | – |

## 17. Status Bar item

`src/ui/statusBar.ts`, `statusBarText.ts` (SPEC-SES-03). The item on the left of the Status Bar shows the connection state from the start of the window, also in Restricted Mode. It follows section 5, with the error split by its reason: a failure is an error, restricted mode is not (owner decision 2026-12-02: the user chose it, so no error colour and no "error" in the words). While connected the item also shows the session counts and turns to the warning colour while a session waits for the user (v0.3.0, SPEC-SES-03).

```mermaid
stateDiagram-v2
  state "restricted" as untrusted
  [*] --> disconnected
  disconnected --> connecting: server starting
  connecting --> connected: connected
  connected --> connecting: connection lost
  connecting --> disconnected: 30 s without a connection
  disconnected --> connecting: Retry
  connecting --> error: server failed
  error --> connecting: Retry
  [*] --> untrusted: Restricted Mode
  untrusted --> disconnected: trust granted
```

| State | Text | Tooltip | Background |
| --- | --- | --- | --- |
| `connected` | `$(opencode-icon)   $(window) 2   $(sync) 1   $(bell) 2   $(organization) 1`: open chat editors, working, waiting, running subagents; zero counts hidden except the open one | "OpenCode connected", a table of the sessions that are open, working or waiting, "OpenCode version: X" | warning while a session waits, else – |
| `connecting` | `$(opencode-icon)   connecting` | "OpenCode connecting", the version | – |
| `disconnected` | `$(opencode-icon)   disconnected` | "OpenCode disconnected", the version, "Retry" | – |
| `error` | `$(opencode-icon)   error` | "OpenCode error", the reason, "Retry" | error |
| restricted (`error` with the reason `untrusted`) | `$(opencode-icon) restricted` | "OpenCode in restricted mode", the trust text, "Manage Workspace Trust" | – |

Screen readers get the label of the item: the state and the counts in words ("OpenCode connected, 2 open, 1 working, 2 are waiting for you, 1 subagent running"). A click runs the Quick Pick of sessions (SPEC-SES-04); the badge of the Sessions view counts the waiting sessions (SPEC-SES-05); Notifications for a finished task, a failed turn and a session that needs the user are in SPEC-PERM-07. The counts, the order of the Quick Pick and the signals are in `src/ui/sessionOverview.ts` and `src/notify/`.

## 18. Review of a change

`src/review/manager.ts`, `src/review/states.ts` (SPEC-CHG-01, SPEC-CHG-02, FR-CHG-01, FR-CHG-18; v0.5.0, #227). The review manager holds the changes of a turn (the work on one user message) per session; the lists of the chat editor (#228) show them. A turn's changes go through these states (`ViewChangesState`); `final` is a flag of `ready`: the turn ended and both reads (compact and whole files) are done.

```mermaid
stateDiagram-v2
  state "loading" as loading
  state "ready" as ready
  state "ready, final" as final
  state "failed" as failed
  state "snapshotsOff" as off
  state "unavailable" as unavailable
  [*] --> loading: a step changed files, or the turn is asked for
  loading --> ready: the diff arrived
  loading --> off: an empty diff, and no snapshot
  loading --> unavailable: 400 or 404 (no user message names the turn)
  loading --> failed: any other error
  ready --> ready: read again (a step, the turn's end, a resync, the session idle); the rows stay
  ready --> ready: the whole read failed (any error); tried again after 5 s, a whole view says failed
  ready --> final: the turn ended, and the whole files are read, and no re-run, revert or idle came while they were
  failed --> ready: asked again after 5 s, or a resync
  unavailable --> ready: a resync reads it again, and the diff arrived
  final --> ready: a revert committed inside the turn (read again)
  final --> [*]: evicted, session deleted, a revert committed at or before its start
```

The host sends the state with the rows (`ViewTurnChanges`, protocol 4); the lists that show it come with #228.

| State | Meaning |
| --- | --- |
| `loading` | no read has answered yet |
| `ready` | up to 200 rows (path, kind, `+added -removed`, size, review state), then the count of the rest (`moreChanges`) |
| `ready`, final | the same; nothing reads the turn again (snapshots do not change), unless a revert is committed inside it |
| `failed` | the read failed; asking again after 5 s or a resync reads again |
| `snapshotsOff` | OpenCode keeps no snapshots (no Git, or `snapshots: false`) |
| `unavailable` | no diff names this turn (a subagent's result, a reverted message); a resync reads it again |

### Review state of one change

Decision 5 of #16: only `accepted` and `discarded` are stored (`vscodeExt.review` of the session's metadata); `unreviewed` is no entry. Past 2,000 entries the oldest turns go and count as accepted.

```mermaid
stateDiagram-v2
  [*] --> unreviewed
  unreviewed --> accepted: Accept
  unreviewed --> discarded: Discard
  accepted --> unreviewed: set back
  discarded --> unreviewed: set back
  unreviewed --> accepted: the turn left the 2,000 entries
  unreviewed --> accepted: "per change", its turn ended and every write was accepted on its card
```

In review mode "per change" (v0.7.0, #359, `src/review/perChangeReview.ts`) a change becomes `accepted` without a click in the list: once the turn of a held edit accepted on its card in this window ended and the whole tree of its chat is idle, its file is written `accepted` if every write of it in the turn came through such a card that showed it in full, the card's diff equals what the call wrote, nothing else wrote it, and the turn's whole diff proves it (decision 1 of #18, review 1 of #373). Anything else, and whatever cannot be told, leaves it `unreviewed`, with a mark on its row where the reason is known: "Written without review", "Changed by formatter" or "Changed after you accepted it" (SPEC-CHG-09). The marks are no state: they show only while the change is `unreviewed`.

## 19. Status view reads

`src/status/reader.ts`, `mcp.ts`, `providers.ts` (SPEC-CFG-08). The Status view shows the MCP servers and the providers of OpenCode. Each list has a reader that reads only while the view is shown: OpenCode starts its MCP servers with the first read of a folder, so a collapsed or hidden view reads nothing. It is no state of the instance, only of the reads.

```mermaid
stateDiagram-v2
  state "hidden" as hidden
  state "shown, waiting" as shown
  state "reading" as reading
  [*] --> hidden
  hidden --> reading: the view is shown and connected
  shown --> reading: an event of its kind (one read per burst of 250 ms), Refresh, a reconnect
  reading --> shown: the list is read, or the read failed (the old list stays, with the reason)
  reading --> reading: a request came meanwhile: read once more
  shown --> shown: the list is empty and was not believed yet: read again after 1 s (MCP servers) or 1, 2 and 4 s (providers), "Reading…" meanwhile
  shown --> hidden: the view is collapsed or hidden (a read in flight ends)
  reading --> hidden: the view is collapsed or hidden
  shown --> hidden: the connection ends (the lists are cleared)
```

| What | What the user sees |
| --- | --- |
| hidden | the rows of the last read, nothing is read |
| shown, connected | the groups "MCP servers" and "Providers" with their rows; the first read of a folder lists no MCP server, the events that follow fill it |
| a read failed | the old rows and a message above them: "Could not read the MCP servers: ... · Use Refresh to try again." |
| not connected | no rows, and a message: "OpenCode is starting.", "OpenCode is not running." or "OpenCode does not run in Restricted Mode." |

## 20. Not built yet

These states exist in the specs or in the code's types, but the code never reaches them yet:

- **Queued messages** (SPEC-CHAT-05, v0.4.0): until then Send waits while the session itself works (section 11).
