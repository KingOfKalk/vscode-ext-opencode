---
title: "Spec: Instance lifecycle"
doc_type: spec
spec_id: SPEC-INST
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-18
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [FR-CON-01, FR-CON-02, FR-CON-06, FR-CON-07, FR-CON-09, FR-CON-10, FR-CON-11, FR-CON-12, FR-CON-14, NFR-SEC-01, NFR-SEC-02, NFR-SEC-05, NFR-ENV-01, NFR-ENV-02, NFR-ENV-03, NFR-COMP-01, NFR-REL-04, NFR-REL-07, NFR-PERF-03]
extension_points: [FR-CON-03, FR-CON-08]
relates_to: [overview.md, api-client-state.md, client-instructions-config.md, state-machines.md]
---

# Spec: Instance lifecycle

The instance manager owns the OpenCode child process of one window: finding and checking the binary, starting it with its own database, keeping it alive, ending it with the extension host, and recovering sessions that were running when the previous instance ended.

The instance lifecycle, the version check and the Workspace Trust gate as the code builds them, with what the user sees in each state: [state-machines.md](state-machines.md#2-instance-lifecycle).

## State model

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Untrusted: workspace not trusted
  Untrusted --> Idle: trust granted
  Idle --> Checking: first use (view container or session opened)
  Checking --> Failed: binary missing, unusable or too old
  Checking --> Starting: binary ok
  Starting --> Running: url line received, /api/info ok
  Starting --> Failed: timeout or exit
  Running --> Restarting: unexpected exit (auto)
  Running --> Failed: third crash within 2 minutes
  Restarting --> Starting
  Running --> Stopped: stop or restart command
  Stopped --> Starting: any use or restart command
  Failed --> Checking: retry
```

The instance state feeds the connection state in SPEC-API-04 (`connecting` while Checking, Starting or Restarting, and while Running until the event stream is up and resynced; `connected` while Running and the event stream is up; `error` while Failed or Untrusted (the Status Bar item shows Untrusted as restricted mode, without the error colour, SPEC-SES-03); `disconnected` while Idle or Stopped).

Stopped is reached by the stop and restart commands (SPEC-INST-08) and when the extension host ends. Checking, Starting and Restarting go to Stopped too when the stop command comes: the check or start is aborted, or the restart does not happen.

## SPEC-INST-01 Binary resolution and version check

**Traces:** FR-CON-06, NFR-COMP-01, NFR-ENV-02

- The binary is `opencode.binaryPath` if set, else `opencode` from `PATH` of the extension host (on Windows also `opencode.exe` and `opencode.cmd`). The setting has `machine` scope: it is set in user or remote settings, so a workspace's `.vscode/settings.json` cannot point it at a file of the repository. A leading `~` is the home directory; a bare name is searched in `PATH`. In a DevContainer, `devcontainer.json` can still choose the binary (`customizations.vscode.settings` sets remote settings, `remoteEnv` can change `PATH`); the user guide says so. A `.cmd` path with `%` or `"` is rejected ("unsafePath"): the Windows shell would interpret them. A `.cmd` or `.bat` starts as `cmd.exe /d /s /v:off /c ""<path>" <arguments>"` (always the system `cmd.exe`, `<SystemRoot>\System32\cmd.exe` with `SystemRoot` from the child environment if it is a drive-letter or UNC path, else `C:\Windows`; never `ComSpec`, which may name another shell, and never a bare `cmd.exe`, which is searched in the workspace folder first) with the path and every argument quoted by the extension and Node told not to quote again (`windowsVerbatimArguments`), never as `shell: true` with an `args` array: Node deprecates that (DEP0190, runtime deprecation since Node 24) because it does not escape the values. `&`, `|`, `<`, `>`, `^`, `(`, `)`, spaces and non-ASCII characters inside the quotes are literal; a word with `%`, `"`, a line break or a trailing backslash, or an argument with `!` (a shim that enables delayed expansion would expand it inside quotes; the path may have `!`, it is the user's own setting), or a command line over 8191 characters (the `cmd.exe` limit), is not started ("spawnFailed", or a failed `--version` check). The login terminal (OS-5) follows the same rule: a `.cmd` or `.bat` is never the `shellPath` handed to VS Code (VS Code would pass an array of arguments to node-pty, which quotes them like the C runtime, and `cmd.exe` reads that differently); the `shellPath` is the system `cmd.exe` and `shellArgs` is the one command line, a string, which VS Code and node-pty append to the executable unchanged on Windows. A `${` in that line makes the terminal not start with an error message, because VS Code would replace `${...}` variables in it. A native binary stays the `shellPath` with an array.
- The extension runs `<binary> --version` (timeout 10 s) and parses the first semantic version in the output.
- Version policy, constants in the extension build:
  - `MIN_SUPPORTED = 2.4.1`, `TESTED_RANGE = >=2.4.1 <2.6.0` (NFR-COMP-04; the initial pin was `<2.5.0`, widened by #427).
  - Below `MIN_SUPPORTED`: state Failed, error "OpenCode <v> is older than the supported minimum <min>".
  - Above the tested range: start anyway, show a one-time warning per version ("OpenCode <v> is newer than the tested range <range>; some features may not work"), and log it.
  - The supported range is also stated in the user guide and the extension README (NFR-COMP-01).
- When the instance runs, the version is re-read from `GET /api/info` and must match; a mismatch is logged as a warning.
- **How v1.0.0 builds it** (#427, owner decision 1 (a) of 2026-12-16 on #20; `opencode-versions.json`): tested are 2.4.1 (the minimum), 2.4.6 and 2.5.1, the newest 2.4 and 2.5 releases on npm then; 2.4.2 and 2.4.3 left the matrix. 2.5.1 passed the whole contract suite, so the range is `>=2.4.1 <2.6.0`: OpenCode 2.6.0 and later start with the warning. The contract test "passes the version check (SPEC-INST-01)" runs on each tested version; the user guide and the README state the range. The differences between the tested versions are recorded where they matter (SPEC-PERM-08, SPEC-INST-07, SPEC-API-09, SPEC-CFG-04); none changes this check.

**Fix actions** offered with every failure Notification: "Open install guide" (user guide section, opens the Markdown preview), "Set path" (opens the `opencode.binaryPath` setting), "Retry".

**Acceptance criteria**

- AC-1 Given no `opencode` on `PATH` and no path set, when the user opens the OpenCode view container, then an error Notification says OpenCode was not found and offers the three fix actions, and the Sessions view shows welcome content with the same actions.
- AC-2 Given OpenCode 2.3.2, when the instance is checked, then the error names 2.3.2 and the minimum 2.4.1, and no process is started.
- AC-3 Given OpenCode 2.6.0, when the instance starts, then a warning naming 2.6.0 and the tested range is shown once, and the instance runs.

## SPEC-INST-02 Lazy start

**Traces:** FR-CON-02, NFR-PERF-03

- Activation events: `onStartupFinished` (registers contributions and shows the Status Bar item only, no I/O, so FR-CON-04 holds from the start), `onView:opencode.sessions`, `onWebviewPanel:opencode.chat`; contributed commands activate implicitly. No `*` activation.
- The instance starts on the first of: the Sessions view becoming visible, a chat editor being opened or restored, a command that needs the instance (e.g. "Send to OpenCode").
- Activation itself does no I/O beyond registering contributions; the binary check starts only on first use.

**Acceptance criteria**

- AC-1 Given a fresh window with the extension installed and no OpenCode UI open, then no OpenCode process runs and the Status Bar item shows "disconnected".
- AC-2 Given that window, when the user clicks the OpenCode icon in the Activity Bar, then the instance starts and the Sessions view fills once it runs.

## SPEC-INST-03 Spawn

**Traces:** FR-CON-02, FR-CON-09.1, FR-CON-12, NFR-SEC-01, NFR-ENV-03

- Command: `<binary> serve --stdio --port 0 --print-logs`, spawned with `child_process.spawn` in the extension host (so it runs on the workspace side, NFR-SEC-01). `stdio: ["pipe", "pipe", "pipe"]`; the extension keeps stdin open as the lease and never writes to it. Without `--print-logs` OpenCode writes nothing to stderr; with it, one logfmt line per entry (`timestamp=... level=INFO ...`) (2.4.1–2.4.3, `probes-instance` "writes nothing to stderr without --print-logs" and "writes logfmt lines at INFO to stderr with --print-logs").
- Working directory: the session root folder (SPEC-INST-12).
- Environment: the extension host environment plus:

| Variable | Value | Why |
| --- | --- | --- |
| `OPENCODE_PASSWORD` | 32 random bytes, base64url, new per spawn | Basic auth (NFR-SEC-02); the server removes it from its own env so tools do not inherit it (spike F1) |
| `OPENCODE_DB` | `<storageUri>/opencode/opencode.db`; without a workspace `<globalStorageUri>/opencode/no-workspace.db` | Own database (FR-CON-02, spike F1 option 1) |
| `OPENCODE_CONFIG_CONTENT` | JSON built by SPEC-CFG-01, merged into a user's own value (v0.8.0, #391); not set when it adds nothing, a user's value that is no JSON object passes unchanged | Todo tool and client instructions without touching user config. The combined instructions file is written before the spawn (SPEC-CFG-04), and the start waits for it |
| `OPENCODE_DISABLE_AUTOUPDATE` | `1` | Keep the pinned, checked version during the session. No effect on `serve` in 2.4.1–2.4.3: it runs no update check with or without the variable (the updater runs in the TUI and `opencode upgrade` only; `probes-instance` "SPEC-INST-03: serve runs no update check, with or without OPENCODE_DISABLE_AUTOUPDATE"). Kept as a guard for later versions |
| `OPENCODE_LOG_LEVEL` | Mapped from VSCode's log level (SPEC-INST-13) | |

- **Credentials and the own DB (OS-5, finding 2026-12-01):** OpenCode 2.4.1–2.4.3 keeps saved API keys and OAuth tokens in the database (table `credential`; MCP OAuth tokens use the same store, source `core/src/mcp/oauth.ts` at tag `v2.4.1`). Contract tests in `probes-instance`, describe "OS-5: credentials" and "OS-5: two --stdio instances on one database":
  - An instance with another `OPENCODE_DB` does not see a login saved in the first one ("keeps provider credentials in the database: another OPENCODE_DB does not see a login"). The own DB therefore hides the user's existing logins.
  - A legacy `auth.json` in the OpenCode data directory is imported only when a database is created ("imports a legacy auth.json into a new database only").
  - Provider keys in environment variables (for example `ANTHROPIC_API_KEY`) work with any database and are not stored ("uses provider keys from the environment with any database, without storing them").
  - The login command is `opencode auth login`; it targets this instance with `--server <url>` and the password in `OPENCODE_PASSWORD`, or a database with `OPENCODE_DB=<path>` and `--standalone` (same tests, and "names the login command `opencode auth login` (SPEC-CFG-09)").
  - `GET /api/credential` returns the secrets in clear text: the extension never logs its responses.
  - Two `--stdio` instances on one database share sessions and parallel writes are safe, but each sees only its own running turns and events, cannot interrupt the other's turn, and both can run the same session at the same time ("share sessions and take parallel writes", "do not see, stop or resume each other's turns, and both can run the same session").
- **OS-5 decision (owner, 2026-12-01): one database per workspace plus a guided login.** No shared database: it would show running turns of another window as interrupted (SPEC-INST-07) and let "Continue" run them twice.
  - Command `opencode.auth.login` ("OpenCode: Log In to a Model Provider") starts the instance if needed (with the Workspace Trust gate) and opens a terminal that runs the binary itself, not a shell (a `.cmd` shim through the quoted `cmd.exe` command line of SPEC-INST-01): `<binary> auth login --server <url>`, with `OPENCODE_PASSWORD` in the terminal's environment only, working directory the session root folder, `isTransient` so VSCode does not restore it after a reload. The login is stored in this workspace's database. The same terminal serves "Log In to MCP Server" of the Status view (`InstanceHost.mcpLogin`, SPEC-CFG-08, owner decision Q7(a)): `<binary> mcp auth --server <url> -- <name>`, the name as one argument, no instance started for it.
  - The user guide (section "Set up OpenCode") also names the paths without a login: provider keys in environment variables, and the import of an existing `auth.json` when a new database is created.

- Readiness: the first stdout line must be JSON `{"url": "http://127.0.0.1:<port>"}` within 15 s. The extension then calls `GET /api/info` with Basic auth `opencode:<password>`; success means Running.
- The `url` must be `http://` with an IP loopback literal (`127.0.0.1` or `[::1]`) and a port, and nothing else: no user info, path, query or fragment. The extension uses its origin. `localhost` is rejected: 2.4.1–2.4.3 print `127.0.0.1` (`baseline` "serves /api/info with Basic auth only, on loopback (SPEC-INST-03 AC-1)"), and a name depends on name resolution. Otherwise the extension ends the process (as below) and fails with an error (defence against a changed default).
- Any start failure (timeout, exit, bad URL line, `/api/info`) closes stdin first and then kills the process tree (SPEC-INST-05), and reports the failure once the process has exited. `deactivate()` during a check or start aborts it and waits until its process has ended.
- The password exists only in memory of the extension host. It is never logged, written to disk, put into settings or secret storage, or sent to the webview.

**Acceptance criteria**

- AC-1 Given a trusted workspace and OpenCode 2.4.x, when the instance starts, then `GET /api/info` without auth returns 401 and with the password returns 200 (contract test).
- AC-2 Given the instance runs, then the DB file exists under the extension's workspace storage and `~/.local/share/opencode/opencode.db` was not modified by this instance (contract test with isolated HOME).
- AC-3 Given the instance runs, when the agent runs `env` in a shell tool, then the output contains no `OPENCODE_PASSWORD`.
- AC-4 Given the first stdout line does not arrive within 15 s, then the process is killed, the state is Failed and the error shows the last 20 lines of stderr.

## SPEC-INST-04 One instance per window, not shared

**Traces:** FR-CON-09.1, NFR-SEC-02

- Each window's extension host spawns its own instance; there is no discovery of, or registration for, other windows. Two windows on two workspaces have two processes, two ports, two passwords and two databases.
- The extension does not use `opencode serve --service` and does not start or join the shared OpenCode background service.
- Consequence documented in SPEC-INST-11: the TUI and other clients see these sessions only if they connect to this instance.

**Acceptance criteria**

- AC-1 Given two windows with different workspaces, when both have the OpenCode view open, then two OpenCode processes run with different ports, and stopping one (SPEC-INST-08) leaves the other running.

## SPEC-INST-05 Ending with the extension host

**Traces:** FR-CON-07, NFR-REL-07.1

- Normal end: `deactivate()` closes stdin; if the process has not exited after 2 s, it sends SIGTERM, and after another 2 s SIGKILL.
- Process tree: on Linux and macOS the instance leads its own process group (`detached`; the stdin lease does not depend on it). Signals go to the whole group, and when the instance exits, the rest of its group gets SIGKILL, so a launcher script cannot leave OpenCode behind. On Windows the SIGTERM step is `taskkill /PID <pid> /T /F`, which also ends the `cmd.exe` of a `.cmd` and its child.
- Windows and reused PIDs (issue #144): Windows keeps the PID of a gone parent as a process's parent PID and soon gives that PID to a new process, so parent PIDs alone can put an unrelated process into a tree (issue #141). `taskkill /T` leaves out a process created before the process its parent PID names, so stopping OpenCode never ends an unrelated process through a reused parent PID; an own tree walk with creation times or a job object (native code) is not needed. Microsoft's documentation of `/t` ("Ends the specified process and any child processes started by it") does not say how it finds the tree; settled in CI on `windows-2025` on 2026-12-05, 18 of 18 rounds in two runs ([47580471610](https://github.com/KingOfKalk/vscode-ext-opencode/actions/runs/47580471610), [47580723145](https://github.com/KingOfKalk/vscode-ext-opencode/actions/runs/47580723145)): a process O was started, its parent exited, and new processes were started until one got that parent's PID (after 246–1510 starts, 0.8–4.7 s). The root of `taskkill` had the reused PID itself (with a real child and its `conhost.exe`, 6 rounds; with only `conhost.exe`, 6 rounds), or a real child of the root had it (6 rounds); O was older and named it as parent. `taskkill /PID <root> /T /F` ended the root and every process really below it and left O alive every time. The extension also runs `taskkill` only while the process has not exited: after the exit Node has closed its handle of the process, Windows may already have given the PID to another process, and `taskkill /PID` would end that one and its tree. So a start that fails because OpenCode exited runs no `taskkill`, nor does a stop after the exit. A gap of milliseconds stays: `taskkill` starts asynchronously, and the process can exit before `taskkill` opens it; its PID would have to come back within that time, which took at least 246 process starts above. A `taskkill` that fails is logged in "OpenCode" as a warning with the PID, its exit code and the first line it wrote to stderr (`taskkill /PID <pid> /T /F failed (exit code 128): ERROR: …`; without stderr the first line of the error), and the SIGKILL step of the stop runs it again while the process has not exited (#430; `tests/unit/instance-process-windows.test.ts`: one `taskkill` on a stop, none after the exit, a failure logged and tried again).
- Abnormal end (extension host crash or kill): the OS closes the pipe, OpenCode sees stdin EOF and exits within about 100 ms, taking its PTY children with it (spike F1). No extra watchdog is needed on Linux and macOS.
- Windows: when the parent dies, OpenCode and its children end (settled in CI, issue #85: OpenCode 2.4.3 on `windows-2025`, check `Lifecycle (windows)`, `tests/lifecycle/lifecycle.test.ts`, three runs on 2026-12-04). Closing stdin alone, without a signal, ended OpenCode with exit code 0 after 45–170 ms. After SIGKILL of a stand-in extension host, OpenCode and every process below it were gone after 21–248 ms, with no shell tool running, one, and 3 or 30 child processes of one shell tool; the slowest case was a `.cmd` shim (`cmd.exe`, OpenCode, the shell tool: 104–248 ms). Node puts only the processes it spawns itself into its kill-on-close job object, with silent breakaway for their children (libuv `src/win/process.c`, `uv__job_create`): through the `.cmd` shim, `cmd.exe` is in that job but OpenCode is not, so there stdin EOF alone ended OpenCode. Nothing was left in any case, so the `instance.pid` fallback is not built. Stop and Restart through the instance manager, with a running shell tool, left no process either. macOS (`macos-26`, arm64, same runs): 37–317 ms for stdin EOF, 25–130 ms after SIGKILL of the parent.
- Local MCP servers (#426): the processes of the `local` servers of the user config end with OpenCode, on a stop and when the parent dies. A server that ends on the EOF of its stdin is gone with OpenCode after 33 to 66 ms on Linux (arm64, 2.4.1, 2.4.6, 2.5.1; 0, 1 and 3 servers; `tests/lifecycle/lifecycle.test.ts`, "local MCP servers end with the instance"), under AC-1. One that ignores the EOF (the fixture mode `deaf`; a launcher that does not pass it on would be one) is not gone within 1 s: OpenCode ends it itself about 2 s after the EOF, so after SIGKILL of the parent it is gone after 2.03 to 2.06 s, and a Stop (stdin EOF, then SIGTERM after the 2 s grace of this section) ends OpenCode with exit code 143 and the server with it after 2.04 to 2.06 s. Nothing was left in any of the cases. Every location the instance has read starts its own processes of each server (`probes-status` P2), so the number of processes is servers times locations. macOS (`macos-26`, arm64) and Windows (`windows-2025`) passed in CI on 2026-12-16 (check `Lifecycle (macos)`, `Lifecycle (windows)`, OpenCode 2.5.1): servers that end on the EOF are gone after 48 to 65 ms on macOS and 112 to 247 ms on Windows (a Stop; 20 to 22 ms after SIGKILL of the parent). Servers that ignore the EOF: on macOS as on Linux (2.05 to 2.08 s, Stop with exit code 143); on Windows a Stop takes 2.1 to 2.2 s and OpenCode exits with code 1, after SIGKILL of the parent they are gone after 20 to 37 ms (probably the kill-on-close job object of the parent, not probed).
- Running work is cancelled by the process end; sessions stay stored in the DB (OpenCode persists durably).

**Acceptance criteria**

- AC-1 Given a running turn, when the extension host process is killed with SIGKILL, then the OpenCode process and its shell children are gone within 1 s (Linux, macOS; Windows within 2 s, a margin for timing noise on hosted Windows runners, observed at most 248 ms, check `Lifecycle (windows)`).
- AC-2 Given a window is closed normally, then no OpenCode process of that window remains after 5 s.
- AC-3 Given the window reopens, then all sessions of the workspace are listed again.
- AC-4 Given 0, 1 and 3 local MCP servers that end on the EOF of their stdin, when the extension host is killed with SIGKILL or the instance is stopped, then every MCP server process is gone within the limit of AC-1 (#426). Servers that ignore the EOF are gone after about 2 s (Linux), under the limit of 5 s of the test.

## SPEC-INST-06 Unexpected exit and automatic restart

**Traces:** FR-CON-05, FR-CON-07, FR-CON-10

- An exit while Running that the extension did not request is a crash. The extension logs the exit code and the last stderr lines, and restarts automatically with back-off 1 s, 5 s, 15 s: the n-th crash since the last run of 2 minutes or longer waits the n-th delay, every later one 15 s.
- After 3 crashes within 2 minutes, the state becomes Failed with "OpenCode stopped unexpectedly" and actions "Restart" (`opencode.instance.retry`: check and start again, with a new crash count) and "Show log" (the "OpenCode Server" channel). A failure while restarting (for example a start timeout) ends in Failed with its own error.
- After every restart, SPEC-API-05 resync runs and SPEC-INST-07 marks interrupted sessions.

**Acceptance criteria**

- AC-1 Given the instance runs, when the OpenCode process is killed externally, then the Status Bar shows "connecting", a new process is spawned within 2 s and the Sessions view shows the same sessions.
- AC-2 Given the process is killed three times within 2 minutes, then no fourth restart happens and an error Notification offers "Restart" and "Show log".

## SPEC-INST-07 Interrupted sessions after an instance end

**Traces:** FR-CON-10, FR-CON-11

OpenCode keeps an execution claim for a turn that ended by shutdown, and no API releases it (spike F1). With the own DB, no other server resumes these turns. The extension detects them itself:

- **Running set:** the extension keeps the IDs of sessions with status `busy` or `retry` in `workspaceState` (`opencode.runningSessions`), updated on every status change of the running instance, written at most every 500 ms (a burst of status events is one write). The end of the instance itself sets every status idle in the store; that change does not reach the set, so it keeps what ran.
- **Fallback check:** because `workspaceState` can lose its last write on a crash, the extension also treats a root session as running if its `time.busy` is set and later than its `time.idle` (or `time.idle` is missing). A turn sets `time.busy` when it starts and `time.idle` when it ends; a killed turn leaves its `time.busy` and the `time.idle` of the turn before, so `time.busy` > `time.idle` (or no `time.idle` for a first turn); the record's `outcome` is still that of the turn before and is no sign either (2.4.1–2.4.3, `probes-session` "SPEC-INST-07: after a SIGKILL during a later turn, the record keeps the busy time of that turn, later than the idle time and the outcome of the turn before", and the OS-2 tests below). The times are milliseconds: a turn that starts in the same millisecond as the last one ended would show `time.busy` = `time.idle`; the running set covers that case. The last assistant message is no reliable sign: after stdin EOF OpenCode marks it `aborted` with `time.completed`, after a kill there may be none (2.4.1–2.4.3, `probes-session` "continues cleanly with a new prompt after the instance ended by stdin EOF" and "... after the instance was killed").
- **On Running** (first start, restart, reload): in the first resync of a new instance, right after its snapshot and before the buffered events, for every session found by the running set or the fallback check that is not in `GET /api/session/active`, the extension sets the client-side status `interrupted` (shown as "Interrupted" with its own icon `debug-disconnect`, SPEC-SES-01; glossary "Session status"); the running set starts over from the statuses of the new instance. A reconnect to the same instance checks nothing. The flag goes before the outcome of the last turn (SPEC-API-06): the outcome is that of the turn before.
- **Marked set:** the marked IDs stay in `workspaceState` (`opencode.interruptedSessions`, each with the `time.busy` of the cut-off turn) until the flag clears (Continue, a new message or turn, the session deleted). The first resync of a later instance marks them again while their `time.busy` is unchanged, so "Interrupted" outlives a second reload or restart; a newer turn (another client, or while the window was closed) ends it.
- **Only with a workspace folder:** a window without a folder has no workspace storage; its database is shared by every such window (`no-workspace.db`, SPEC-INST-03), so another window's working session would look interrupted and "Continue" would run its turn twice (OS-5). There the extension detects nothing and stores nothing: no running set, no fallback check, no marked or stopped set. Open a folder to have interrupted sessions detected.
- **Not an instance end:** a turn that ends with `session.execution.interrupted` while the instance runs is a cancel, also with the reason `shutdown` (a permission reject or a question dismiss without a message ends the execution so, 2.4.1–2.4.3, `probes-permissions`). Its status goes idle while the instance is live, so it leaves the running set and shows "cancelled". OpenCode writes neither `time.idle` nor `outcome` for such a turn, so its record looks like a cut-off turn (2.4.1–2.4.3, `contract/recovery` "a reject without a message ends the turn as a cancel, never as interrupted, also after a restart"): a root session whose turn ends other than `succeeded` while the instance runs goes into the stopped set (SPEC-INST-08), and the fallback check skips it until its next turn. After a restart it shows no status of that turn. **Version difference (#427, the same test on 2.4.6 and 2.5.1):** from 2.4.5 on such a turn settles as a user stop (reason `user`), and OpenCode writes `time.idle` and the outcome `interrupted`: the fallback check does not take it for a cut-off turn by itself, the stopped set changes nothing, and after a restart the session is not interrupted either and shows "cancelled", the outcome of that turn.
- **Offer to continue:** the session's row in the Sessions view and its chat editor show "Interrupted when OpenCode stopped" with an action "Continue". "Continue" sends the message `Continue where you left off.` (localized label, English prompt text) with `POST /api/session/{sessionID}/prompt`. The user can instead type their own message; any new message clears `interrupted`. Continue is offered for main sessions only (the Sessions view lists only those): a subagent's chat editor shows the notice without the button, and the action refuses a subagent. The main session's new turn clears the flag of its subagents at any depth. The chat editor gets the outcome of Continue as its own result (`continue`), apart from Retry.
- Pending permissions and forms of interrupted sessions are not shown. They are gone after the restart (2.4.1–2.4.3, same tests); the extension still withdraws any that the resync returns for an interrupted session, in the same step, so unattended mode (SPEC-PERM-04) never approves them. "Continue" leaves the session's approval mode as it is.

**Acceptance criteria**

- AC-1 Given a session is working, when the window reloads, then after the reload the session shows "Interrupted" in the Sessions view and in its restored chat editor, with a "Continue" action.
- AC-2 Given an interrupted session, when the user clicks "Continue", then a new turn starts and the status changes to working. (OS-2: the old claim neither blocks nor duplicates the new turn, and `POST .../interrupt` answers `{interrupted: false}` for it; 2.4.1–2.4.3, same tests.)
- AC-3 Given an idle session before the reload, then it is not marked interrupted.

## SPEC-INST-08 Stop and restart commands

**Traces:** FR-CON-14.1, FR-CON-14.2

- Commands `opencode.instance.stop` ("OpenCode: Stop Server") and `opencode.instance.restart` ("OpenCode: Restart Server").
- IF any session of this instance is working (status `busy` or `retry`, including child sessions), THEN a modal warning lists how many sessions are working and asks "Stop and cancel their work?" with "Stop" / "Restart" and "Cancel".
- On confirmation: the extension interrupts each working session (SPEC-SUB-05 order: children first, level by level; a session that starts working again during the wait is interrupted again), waits up to 3 s for `session.execution.interrupted`, then ends the process as in SPEC-INST-05. Sessions cancelled this way are shown as "cancelled", not "interrupted": the extension clears their IDs from the running set before ending the process, also when the 3 s wait times out. At most 8 interrupts of one level are on their way at once. A session whose turn has not ended after 3 s keeps `time.busy` > `time.idle` in OpenCode: the extension keeps its ID with the time of the stop in `workspaceState` (`opencode.stoppedSessions`), and the fallback check skips it until it starts a turn after that time. Such a session shows the outcome of its turn before. The sessions that still worked are taken as the store saw them while the instance lived, so a crash during the wait still records them. The time of the stop is the extension host's clock and is compared with OpenCode's `time.busy`: the server is spawned on the same machine, so both use the same clock.
- A stop or restart before the first snapshot of this instance was checked (a slow or failed first resync) leaves the running set as it is: it is still that of the instance before, and the next instance detects those sessions. Unattended mode (SPEC-PERM-04) approves nothing while a stop or restart is under way; a request that comes then waits as a card.
- An exit of the process during the stop ends the wait and counts as no crash: nothing restarts. A second stop joins the first. A stop during a restart wins: nothing starts. A restart while checking or starting aborts that and starts again. Without an instance (Idle, Failed, Untrusted) the stop command does nothing; the restart command then starts (from Failed it checks again, as Retry; while Untrusted nothing starts).
- Restart = stop, then start (SPEC-INST-03); chat editors stay open and resync.
- While Stopped, any use starts the instance again (as in SPEC-INST-02).

**Acceptance criteria**

- AC-1 Given no session works, when the user runs "Stop Server", then the process ends without a prompt and the Status Bar shows "disconnected".
- AC-2 Given two sessions work, when the user runs "Restart Server", then a modal names 2 sessions; on "Cancel" nothing changes; on "Restart" both sessions end as cancelled and a new instance runs.

## SPEC-INST-09 Window reload and extension update

**Traces:** FR-CON-11

- A reload or extension update ends the old extension host and with it the instance (SPEC-INST-05).
- The new extension host restores chat editors through `registerWebviewPanelSerializer("opencode.chat", ...)` (SPEC-CHAT-01); restoring a chat editor triggers the lazy start (SPEC-INST-02).
- Sessions that were working are handled by SPEC-INST-07.
- Extension point FR-CON-03 (Should): with a configured existing instance, reload only reconnects; the running set is not used for interrupt detection, because the instance kept running.

**Acceptance criteria**

- AC-1 Given three chat editors open in two editor groups, when the window reloads, then the three chat editors reopen in the same groups and show their history.

## SPEC-INST-10 Workspace Trust gate

**Traces:** NFR-SEC-05, FR-CFG-16 (see SPEC-CFG-04)

- `package.json`: `"capabilities": {"untrustedWorkspaces": {"supported": "limited", "description": "OpenCode runs an agent that can read and change files and run commands. It starts only in trusted workspaces."}}`.
- While `workspace.isTrusted` is false: no binary check, no spawn, no connection. The Sessions view shows welcome content "OpenCode needs a trusted workspace because the agent can run code from this folder." with a button for `workbench.trust.manage`. Commands that need the instance show the same text as an info Notification.
- On `workspace.onDidGrantWorkspaceTrust`, the state returns to Idle; the next use starts the instance.

**Acceptance criteria**

- AC-1 Given a workspace in restricted mode, when the user opens the OpenCode view container, then no OpenCode process starts and the welcome content explains why with a "Manage Workspace Trust" button.
- AC-2 Given the user then trusts the workspace, when the view is visible, then the instance starts without a reload.

## SPEC-INST-11 Stating where sessions are visible

**Traces:** FR-CON-09.2, FR-UI-05 (Could)

- The `markdownDescription` of `opencode.binaryPath` (the first setting of the extension) and the user guide section "Sessions and the TUI" state: "The extension starts its own OpenCode server per window with its own session database. Sessions created here are not visible in an OpenCode TUI started separately; a TUI sees them only when it connects to this server."
- Extension point FR-UI-05 (Could): a command can open the TUI connected to this instance (`opencode --server <url>` with the password in the terminal's env).

**Acceptance criteria**

- AC-1 Given the settings UI filtered to "OpenCode", then the text above is visible without expanding anything.
- AC-2 The user guide contains the section (checked in release review, SPEC-DIST).

## SPEC-INST-12 Session root folder

**Traces:** FR-CON-12, FR-CON-01

- Single folder: that folder. Multi-root: the first folder of `workspace.workspaceFolders` (FR-CON-12). No folder (empty window): the instance starts in the user's home directory, and a notice in the Sessions view says sessions are not tied to a project.
- The folder in use is shown as the `description` of the Sessions view (SPEC-SES-01) and in the chat editor header (SPEC-CHAT-02) when the workspace has more than one folder.
- New sessions are created with `location.directory` = that folder.
- Extension point FR-CON-08 (Should): a folder picker before "New session" sets `location.directory`; the instance is unchanged.

**Acceptance criteria**

- AC-1 Given a multi-root workspace with folders `api` and `web`, when the user creates a session, then it runs in `api` and the Sessions view description shows `api`.

## SPEC-INST-13 OpenCode server log channel

**Traces:** NFR-REL-04, NFR-REL-03

- A `LogOutputChannel` "OpenCode Server" receives the instance's stderr and any stdout after the first line, line by line, unchanged except for redaction of the password string if it ever appears.
- `OPENCODE_LOG_LEVEL` is set from the log level of the "OpenCode" channel (SPEC-PLAT-04), which follows VSCode's log level for the extension (trace and debug map to `DEBUG`, info to `INFO`, warning to `WARN`, error and off to `ERROR`). OpenCode 2.4.1–2.4.3 accepts exactly `DEBUG`, `INFO`, `WARN` and `ERROR`, in any case; any other value means `INFO` (`probes-instance` "OPENCODE_LOG_LEVEL=%s logs %j in a normal turn"). At `WARN` and `ERROR` a normal turn writes no line, so AC-1 holds only from `INFO` down. A change of VSCode's log level applies at the next instance start.
- The channel exists only while the extension uses its own instance.

**Acceptance criteria**

- AC-1 Given the instance starts, then at least one line from OpenCode appears in the "OpenCode Server" output channel (proves log output reaches the channel).

## SPEC-INST-14 Uninstall leaves nothing running or changed

**Traces:** NFR-REL-07.1, NFR-REL-07.2, NFR-REL-07.3

- Processes: the instance ends with the extension host (SPEC-INST-05). No other processes exist. `code --uninstall-extension` while a window uses the extension does not stop that window's extension host: the instance runs on until the window closes or reloads, then ends with it (observed, see below).
- OpenCode configuration: the extension never writes `opencode.json`, `~/.config/opencode/*`, AGENTS.md or OpenCode saved approvals unless the user chose "save" in a permission prompt (SPEC-PERM-02; this is user data the user created, kept in the database of the workspace, not a configuration change). OpenCode itself creates an empty `~/.config/opencode` at its start when the folder does not exist (2.5.1, observed by the uninstall test); it writes nothing into it.
- Files the extension creates, listed in the user guide section "Removing the extension":
  - `<globalStorageUri>`: `opencode/no-workspace.db` (sessions and logins) and `instructions/no-workspace-combined.md` (windows without a folder).
  - `<storageUri>` per workspace: `opencode/opencode.db` (sessions, and the logins made with `opencode.auth.login`, OS-5; with its `-wal` and `-shm` files while the instance runs), `instructions/workspace.md` (workspace-level client instructions, if written) and `instructions/combined.md`.
  - Settings, not files: the user level and the user's version of the default client instructions (`opencode.instructions.user`, `opencode.instructions.defaultOverride`, `opencode.instructions.defaultOverrideBase`, application scope) and the `opencode.instructions.*.enabled` switches (SPEC-CFG-03).
  - In the repository, only if the user created it: `.opencode/vscode-instructions.md` (SPEC-CFG-03).
- No `instance.pid` (owner decision 4 (a) of 2026-12-16 on #20): it was planned as a Windows fallback to end an instance whose parent died. Issue #85 settled that OpenCode and its children end with a killed parent on Windows too (SPEC-INST-05, check `Lifecycle (windows)`), so the fallback is not built. What the lifecycle test cannot show, the end of a real extension host on Windows, is a line of the release checklist (CONTRIBUTING.md, "Windows, end of the extension host").
- What VS Code removes after an uninstall (the [VERIFY] of this spec; #430 observed it kept both storage folders after one restart, #472 found the rule). The same rule in VS Code 1.95.0 and 1.151.1, read in its source at those tags and observed by `tests/integration/uninstall.mjs` (Linux arm64, OpenCode 2.5.1):
  - VS Code marks an extension that is in no profile any more in `.obsolete` of the extensions directory: the `ExtensionsWatcher` of the process that removes it from the profile, or of the shared process at its next start ([1.95.0](https://github.com/microsoft/vscode/blob/1.95.0/src/vs/platform/extensionManagement/node/extensionsWatcher.ts#L47-L52), [1.151.1](https://github.com/microsoft/vscode/blob/1.151.1/src/vs/platform/extensionManagement/node/extensionsWatcher.ts#L47-L52)).
  - At every start the shared process runs a clean-up ([1.151.1](https://github.com/microsoft/vscode/blob/1.151.1/src/vs/code/electron-utility/sharedProcess/contrib/extensions.ts#L27)) that reads `.obsolete` once and, for a marked extension, deletes `globalStorage/<id in lower case>` of the **default** profile ([`ExtensionsLifecycle.postUninstall`](https://github.com/microsoft/vscode/blob/1.151.1/src/vs/platform/extensionManagement/node/extensionLifecycle.ts#L43-L48)), then the extension's folder, then the mark ([1.95.0 `removeUninstalledExtensions`](https://github.com/microsoft/vscode/blob/1.95.0/src/vs/platform/extensionManagement/node/extensionManagementService.ts#L882-L914), [1.151.1 `deleteExtensionsMarkedForRemoval`](https://github.com/microsoft/vscode/blob/1.151.1/src/vs/platform/extensionManagement/node/extensionManagementService.ts#L960-L998)). So `opencode/no-workspace.db` (the sessions and logins of windows without a folder) and `instructions/no-workspace-combined.md` go with it. A profile's own `profiles/<id>/globalStorage` is not touched.
  - When: an uninstall from the Extensions view runs in the shared process, whose watcher marks the extension at once, so the next start removes it (from the source, not tested). `code --uninstall-extension` leaves no mark (observed in every run). The watcher of the next start then marks it while that start's clean-up reads `.obsolete`; whichever comes first decides (observed 1 ms apart). So the first start after it removes the extension or only marks it, and the second start removes it. That race made the check `Uninstall (stable)` flaky (#472).
  - `workspaceStorage/<id>/KingOfKalk.vscode-ext-opencode` (with `opencode/opencode.db`) stays: nothing of the uninstall touches `workspaceStorage`. VS Code's only clean-up there removes the storage of unused windows without a folder, 30 s after a start ([1.151.1 `UnusedWorkspaceStorageDataCleaner`](https://github.com/microsoft/vscode/blob/1.151.1/src/vs/code/electron-utility/sharedProcess/contrib/storageDataCleaner.ts#L31-L34)); a window without a folder has no `storageUri`, so that storage never holds this extension's files.
  - No `vscode:uninstall` script: VS Code runs it in the same clean-up, in no window, so it knows no workspace and could only remove the global storage, which VS Code removes anyway. The command below and the guide cover the workspace data.
- **How v1.0.0 builds it** (#430, owner decision 5 (a) of 2026-12-16 on #20; `src/instance/dataCommand.ts`, `src/instance/dataDelete.ts`, `InstanceManager.whileStopped` in `src/instance/manager.ts`): **OpenCode: Delete Data of This Workspace...** (`opencode.data.delete`).
  - A modal names what goes (the database of this workspace with its sessions and the provider logins in it, the workspace level and the combined file of the client instructions), says that the server of this window is stopped first, counts the sessions that are working (their work is cancelled; 1 and n worded apart), and names what stays (the settings with the user level and the default override, `.opencode/vscode-instructions.md`, other workspaces). **Delete** deletes `<storageUri>/opencode` and `<storageUri>/instructions`; the second choice **Also Delete Data of Windows Without a Folder** also deletes `<globalStorageUri>/opencode` and `<globalStorageUri>/instructions`, shared by all windows without a folder (the modal says to close them first). In a window without a folder the command offers only those. Cancel deletes nothing.
  - Stop first: `whileStopped` ends the instance and waits until its process has exited; while the delete runs, a start, a retry or a restart waits and then starts a new instance (with an empty database). If the instance has not exited within 15 s, nothing is deleted: an error message says so, with **Show log**.
  - Only these folders: each target is `<root>/<fixed name>`, the root is VS Code's `storageUri` or `globalStorageUri`, resolved with `realpath` first. A target that is a link (or junction), not a folder, or whose resolved path differs from the built one is refused; a target that overlaps a workspace folder is refused (so the project file never goes), and so is one that is or holds the home folder or OpenCode's config folder (a storage root that is a link could put them there); the roots themselves are never deleted. A target on another device than its root is refused, and the walk does not enter a folder on another device: a Linux bind mount keeps its real path, so `realpath` alone cannot see it. The walk removes links as links and does not follow them; it uses a folder only while its real path is the built one inside the root, checked before and after its listing, before each removal of an entry in it and before its own removal, and leaves the subtree as failed where that no longer holds. A process that swaps folders for links while the delete runs could still win the moment between a check and the call (Node's calls take paths, not handles); it already has the user's rights, so that is out of scope, and the walk stops where it notices. A storage that is not on a local file system (`file:`) deletes nothing.
  - A delete that fails midway goes on with the rest and reports exactly: the message lists what was deleted and what not ("partly deleted"), never success; the **OpenCode** log names the paths, the number of entries removed and the first 20 left (with "and N more"), no file contents. On Windows a file in use (`EBUSY`, `EPERM`, `EACCES`, `ENOTEMPTY`) is tried up to 5 times, 100 ms apart, with at most 5 s of such waits per delete; after that a removal fails at once.
  - Not deleted: the extension's entries in VS Code's workspace state (`state.vscdb` next to the storage folder): the IDs of running, stopped and interrupted sessions, session grants and review records. They name sessions the new database does not have; clearing them is left open (#430).
  - Tests: `tests/unit/data-delete.test.ts` (0, 1 and 3 workspaces' storage, only this one's goes; the second choice; a window without a folder; a missing storage folder or subfolder; a path with spaces and non-ASCII characters; 1,000 files and a 200-character name; links inside a target to a folder, a file and nothing, all outside intact; a target that is a link; a storage root reached through a link; a target that is a file; a relative root; a target overlapping a workspace folder either way; failing `unlink`, `readdir` and `realpath`, a folder swapped for a link during the walk, right after its check and between its listing and the removal of its files; another device below the target and a target on another device; a target that is or holds a kept folder; at most 20 left listed of 31; the retries on Windows, at most 5 s of waits in all, and none on Linux), `tests/unit/data-command.test.ts` (the modal text with 0, 1, 3 and 1,000 working sessions; stop before the first delete; each choice; nothing there; a stop that times out deletes nothing; a failure reported as partly deleted; a storage not on `file:`; the log lines), `tests/unit/instance-manager.test.ts` ("whileStopped"), `tests/lifecycle/lifecycle.test.ts` ("SPEC-INST-14 (#430)": the delete with a running instance and its database in use, under a storage path with spaces and non-ASCII characters, with a link and on Windows a junction to a folder outside in the target, which stays intact; 3 instances, the second one's data deleted, the other two run on with their sessions).
  - The uninstall test waits for VS Code's clean-up instead of racing it (#472; `tests/integration/uninstall.mjs`, `tests/integration/uninstall-shared.mjs`): after `code --uninstall-extension` VS Code starts twice more, with the workspace (`after`) and in a window without a folder (`again`), both at log level debug (the extension is gone, so no OpenCode starts whose log level would follow it). At each start the runner waits until the clean-up has settled, at most 60 s: the stage `removed`, or another accepted stage unchanged for 5 s (the clean-up reads `.obsolete` once, right at the start). It then checks the stage (`cleanupStage`: `not marked`, `marked`, `removing`, `removed`, `unexpected`) against `EXPECTED_STAGES`, when it releases VS Code and again after VS Code quit, and that `workspaceStorage` is kept; the report lists the marks, the folders and the lines of VS Code's logs about the removal. Tests: `tests/unit/uninstall-shared.test.ts` (`.obsolete` missing, empty, unreadable, not an object; 0, 1 and 2 marks of the extension, a target platform, any case, extensions with a similar name, a `false` entry, 1,000 entries; every stage; the log lines of both versions, none, and the last 20 of 1,000).

**Acceptance criteria**

- AC-1 Given the extension was used in a workspace (a turn with a tool that asks, answered once, client instructions and the todo tool on), when its instance has ended, then `~/.config/opencode`, the project's `opencode.json` and its AGENTS.md are byte-identical to before (`tests/lifecycle/lifecycle.test.ts`, "SPEC-INST-14 (#430)", Linux, macOS and Windows). Given it is uninstalled while a window uses it, then after the window closes no `opencode` process started by it remains, VS Code started again does not load it and starts no OpenCode, and `~/.config/opencode` is byte-identical (`tests/integration/uninstall.mjs`, real VS Code, Linux; CI checks `Uninstall (1.95.0)` and `Uninstall (stable)`, #455).
- AC-2 Given VS Code 1.95.0 or the stable release and the default profile, when the extension is uninstalled with `code --uninstall-extension` and VS Code starts again, then after the first start the extension is marked for removal with its folders still there, or already removed, and after the second start its folder in the extensions directory and its `globalStorage` folder are removed; its `workspaceStorage` folder is kept after both (`tests/integration/uninstall.mjs` waits for VS Code's clean-up at each start and pins this in `EXPECTED_STAGES`: a change fails it, so this spec and the guide get updated; it runs in CI with both versions, #455, #472).
- AC-3 Given data of 0, 1 or 3 workspaces, when **OpenCode: Delete Data of This Workspace...** is confirmed, then the instance of the window has exited before the first file goes, only `<storageUri>/opencode` and `<storageUri>/instructions` of this workspace are deleted (with the second choice also those of `<globalStorageUri>`), nothing outside them through a link, never the settings or the project file; when the instance does not stop within 15 s, nothing is deleted; when a delete fails, the message names what was and was not deleted.

## SPEC-INST-15 Environment support

**Traces:** FR-CON-01, NFR-ENV-01, NFR-ENV-02, NFR-ENV-03, NFR-SEC-01

- `"extensionKind": ["workspace"]`. The extension host, and with it the instance, runs where the workspace is: local, DevContainer, Remote-SSH, WSL, Codespaces.
- Local: Linux, macOS, Windows (x64, arm64 where OpenCode ships builds). Remote side: Linux only (NFR-ENV-02).
- Windows, the limit: the working directory of the spawn (SPEC-INST-12, the session root) has at most **258 characters** (UTF-16 code units, the trailing backslash counted in). Source: `MAX_PATH` is 260 characters including the terminating null ([Maximum Path Length Limitation](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation)); the current directory also takes a backslash, so "specify MAX_PATH-2 characters for the path", and "setting a current directory longer than MAX_PATH causes CreateProcessW to fail" ([SetCurrentDirectory](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-setcurrentdirectory)). Measured in the lifecycle test on windows-2025 (Node 26, libuv 1.52, `LongPathsEnabled=1`, which does not lift it): 258 characters start, 259 and more fail, with or without a trailing backslash. Constants `WINDOWS_MAX_PATH` and `WINDOWS_MAX_CWD` in `src/instance/process.ts`.
- Windows, the failure: Windows starts no process there, and Node reports `spawn …opencode.exe ENOENT`, which reads like a missing binary. The spawn code classifies it: on `win32`, a working directory of more than 258 characters and the spawn error `ENOENT` end as the StartFailure `pathTooLong` (`length`, `limit`), and the Notification says that the workspace path is N characters long and the limit is 258 (EN and DE, no path in the text). It classifies after the error and does not refuse the spawn up front, because the rule is measured, not documented for every Windows and Node version (Microsoft documents the failure and a lower bound, not the exact boundary of `CreateProcessW`); the binary was found and checked before the spawn, so `ENOENT` in a long path is the path. `ENOENT` in a short path, and any other error, stay `spawnFailed` with the text of Node. There is no uncaught error: the reads of stdout and stderr fail too (`read ENOTCONN`) and are ignored (lifecycle test "fails to start as pathTooLong in a path of 400 characters", issues #85, #124).
- Windows, workarounds (issue #124): none is built in. The long path setting of Windows does not help (above). Probed in the lifecycle job with OpenCode 2.4.3: Node starts a child with the working directory `\\?\<long path>` (libuv shortens it with 8.3 names, which needs them on the volume), and OpenCode starts and creates a session for the long folder when started in that prefixed path or in a short directory junction to the folder; whether its shell tool then runs in the long folder was not established (the probe had no control case). That is too uncertain to build in: the instance would run with a different working directory than its workspace. The user guide tells users to move the project to a shorter path.
- Paths of 240 and 258 characters, with spaces and non-ASCII characters work; on Linux and macOS 400 characters work.
- No port forwarding: the instance is reached on loopback from the extension host on the same side; the webview uses `postMessage` only.
- DevContainer auto-forwarding: VSCode may auto-forward a detected listening port to the host. The port is random and password-protected; the user guide and example devcontainer.json (NFR-DOC-03, SPEC-DIST) set `"otherPortsAttributes": {"onAutoForward": "ignore"}`. The setting applies to every port not listed in `portsAttributes`, so the guide tells users to list the ports of their own services there. [VERIFY] still open: that VSCode detects loopback-only ports in containers; if not, the note is informational.

**Acceptance criteria**

- AC-1 For each of local Linux, local macOS, local Windows, DevContainer, Remote-SSH, WSL and Codespaces (browser client): the smoke test "open view, new session, send prompt, receive answer" passes without any port setting by the user (release checklist, SPEC-DIST).
