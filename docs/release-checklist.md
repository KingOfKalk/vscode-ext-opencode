# Release checklist

What CI cannot check: other environments, a real screen reader, a real VS Code window on Windows, and the diagrams in two VS Code versions (SPEC-DIST-05, "Manual release checklist"). The owner runs it once, after every sub-issue of the release is merged, on the `.vsix` of the release PR's head and before the release PR is merged.

Copy this file into a comment on the release PR and tick the boxes. A failed line gets the environment, the step (`RC-CORE-n`) and what happened. Each line has an ID (`RC-<AREA>-<n>`); [`traceability.md`](specs/traceability.md) cites them, and `scripts/check-traceability.mjs` reads the acceptance criteria (`SPEC-X-N AC-M`) a line names.

## How to run

1. Find the head commit of the release PR (its first 7 characters are `<sha7>`). Download the artifact `vsix-<sha7>` of the `Build` job of its latest CI run and unzip it. Do not use `vsix-dev-<sha7>`.
2. In each environment below, run **Extensions: Install from VSIX...** with that `.vsix` (in a remote window: install it into the remote side), then **Developer: Reload Window**.
3. Run **OpenCode: Show Version**: it must say `(build <sha7>)` of the release PR's head, and no `dev build`.
4. A provider and a model are needed for the checks that send a prompt. Either log in with **OpenCode: Log In to a Model Provider**, or put the provider's key into the environment of VS Code (user guide, "Provider login"); then choose a model with **OpenCode: Select Model**. Never paste a key into a comment or a log.
5. Run the core block and the line of the environment. The first use of a window starts OpenCode, so give it a moment.

### Core block

- RC-CORE-1: **Show Version** names the build and an OpenCode server version (not "not started" once the view is open).
- RC-CORE-2: the OpenCode icon opens the Sessions view; it lists the sessions or says there are none. No port or proxy setting was needed.
- RC-CORE-3: **+** (New Session) opens a chat editor with the cursor in the input box.
- RC-CORE-4: send a short prompt; the answer streams and ends with its summary row.
- RC-CORE-5: send a prompt that takes long (for example "count slowly from 1 to 200 in your answer"); **Stop** ends it, the status line says it stopped, and a new prompt works.
- RC-CORE-6: open the Status view (expand it, **Refresh**): the MCP servers and providers list without an error message.
- RC-CORE-7: **Developer: Reload Window**: the chat editor comes back with its session, and the Sessions view lists the sessions again. SPEC-INST-05 AC-3.
- RC-CORE-8: close the window; after 5 s no `opencode` process of that window remains (`pgrep -a opencode` on the same machine, Task Manager on Windows). SPEC-INST-05 AC-2.

## Environments

Each line: install per "How to run", run the core block, tick when every step passed.

- [ ] RC-ENV-1: macOS local (MacBook). SPEC-INST-15 AC-1.
- [ ] RC-ENV-2: Windows 11 local. SPEC-INST-15 AC-1.
- [ ] RC-ENV-3: WSL (a WSL window of the Windows 11 machine; install into WSL). SPEC-INST-15 AC-1.
- [ ] RC-ENV-4: Fedora Linux local. SPEC-INST-15 AC-1.
- [ ] RC-ENV-5: DevContainer, built from `docs/examples/devcontainer.json` as it is on `main` (not the release PR's branch: there it names the version being released, whose asset does not exist yet and the `curl -f` download fails), with `postAttachCommand` removed from your copy (it installs the pinned release on every attach and would replace the build under test). OpenCode is installed as the user guide says. Install the `.vsix` under test by hand, reload. The extension activates with no port setting. SPEC-INST-15 AC-1, SPEC-DIST-02 AC-1.
- [ ] RC-ENV-6: Remote-SSH (to a Linux machine; OpenCode installed there). SPEC-INST-15 AC-1.
- [ ] RC-ENV-7: Codespaces (a personal codespace, in the browser; OpenCode installed in it). SPEC-INST-15 AC-1.

## Windows 11 local: the end of the host

Needs a long-running shell tool: ask for "run `Start-Sleep -Seconds 120` in the shell" and allow it. Check in Task Manager (Details) or with `Get-Process opencode`.

- [ ] RC-WIN-1: while the command runs, close the VS Code window (the X). After 5 s no `opencode.exe` and no `powershell.exe` of that command remain. Open the folder again: the sessions are listed. SPEC-INST-05 AC-2, AC-3.
- [ ] RC-WIN-2: run it again; end the extension host with **Developer: Restart Extension Host**, and once more by ending its `Code.exe` process in the Task Manager (find it with **Developer: Open Process Explorer**; not the window). Within 2 s no `opencode.exe` and no shell tool of the command is left. SPEC-INST-05 AC-1.

## Diagrams (VS Code 1.95.0 and the latest stable)

Run the lines in each of the two VS Code versions, on any one environment, with **Developer: Toggle Developer Tools** open on the chat editor. The model must be able to write Mermaid.

- [ ] RC-DIAG-1: VS Code 1.95.0. Ask for a flowchart, a sequence diagram and a pie chart (three answers). Each draws with readable labels; **Copy source** and **Show source** work (Copy gives the fenced text exactly); a switch between a dark and a light theme redraws them; Developer Tools shows no Content Security Policy error. SPEC-CHAT-10 AC-1, AC-4.
- [ ] RC-DIAG-2: the latest stable VS Code, the same. SPEC-CHAT-10 AC-1, AC-4.

## Keyboard and screen reader (once, on the MacBook with VoiceOver)

The keys are the macOS ones (`package.json`): Cmd+Alt+P for the next pending request, Cmd+Backspace for Delete, Cmd+Shift+P for the Command Palette. Enter and F2 are the same as elsewhere.

- [ ] RC-A11Y-1: VoiceOver on: a new permission request (a shell command in "As configured" mode) is announced, and the focus does not move. SPEC-PLAT-03 AC-2.
- [ ] RC-A11Y-2: the keyboard walkthrough of the user guide ("Keyboard and screen readers", "A walk without the mouse") works with no mouse. Then Tab onto **Jump to latest** and press it: the button goes away and the focus moves to the history, not to the page. SPEC-PLAT-02 AC-1.
- [ ] RC-A11Y-3: Sessions view, **Delete** by keyboard (Cmd+Backspace): the dialog takes Enter (deletes), Escape (cancels) and Tab between its buttons. Delete on a subagent's row does nothing. SPEC-SES-02 AC-2.
- [ ] RC-A11Y-4: Sessions row menu with Shift+F10: Open, Rename, Compact and Delete; **Continue** on an interrupted session. SPEC-PLAT-02 AC-1.
- [ ] RC-A11Y-5: Status view: **Log In to MCP Server** through Shift+F10, and the row's sign-in button by keyboard. SPEC-PLAT-02 AC-1.
- [ ] RC-A11Y-6: Sessions view with 0 sessions: Tab reaches the welcome button **New Session**; Enter presses it. SPEC-PLAT-02 AC-1.
- [ ] RC-A11Y-7: in both views, Tab reaches the title buttons (**Refresh**, **Open User Guide**).
- [ ] RC-A11Y-8: VoiceOver reads the Sessions rows as "<title>, <status>, last activity <time>", the Status rows as "<name>, <state>" and the Quick Pick entries; a 200-character title is clipped.
- [ ] RC-A11Y-9: the focus is visible in both views and in every Quick Pick (Open Session, the Status Bar item, Select Model).
- [ ] RC-A11Y-10: Sessions view, Enter on a session whose chat editor is closed: once it has loaded, the input box has the focus (type a letter).
- [ ] RC-A11Y-11: Enter on a session, then at once Cmd+Shift+P (or F2 in the Sessions view): the Command Palette (the rename box) stays open; Escape: the focus goes to the input box of the new chat editor.
- [ ] RC-A11Y-12: focus in the terminal, Command Palette **OpenCode: Focus Input Box** (and Cmd+Alt+P with a waiting card): the chat editor comes to the front and the input box (the card) has the focus.
- [ ] RC-A11Y-13: focus in the terminal, **OpenCode: Edit Queued Message**: the chat editor comes to the front, the draft is in the input box and has the focus.
- [ ] RC-A11Y-14: VoiceOver, after RC-A11Y-10: the input box is announced once, nothing else first.

## Guide and package

- [ ] RC-DOC-1: read the user guide (`docs/user-guide.md`, also in the `.vsix`) top to bottom. Its sections are there and match what you saw: Install, Set up OpenCode, The Sessions view, The Status view, Chat editors, Keyboard and screen readers, Status Bar and notifications, Sessions and the TUI, Known pitfalls, Troubleshooting, Removing the extension. SPEC-DIST-03 AC-1.
- [ ] RC-PKG-1: the `Build` job of the run is green (it runs `check:vsix` on the file) and the `.vsix` is about as big as the last release's (Releases page); an unexpected jump is looked at before the merge.
