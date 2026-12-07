# OpenCode for VS Code: user guide

The extension gives [OpenCode](https://opencode.ai) a native UI in VS Code. This guide covers installing it, setting up OpenCode, and what to do when something goes wrong.

## Install

Needs VS Code 1.95 or newer (also in a DevContainer or other remote window).

### Local

1. Install OpenCode and check that `opencode --version` works in a terminal (see [Set up OpenCode](#set-up-opencode) for the supported versions).
2. Download `vscode-ext-opencode-X.Y.Z.vsix` from the latest [GitHub release](https://github.com/KingOfKalk/vscode-ext-opencode/releases).
3. Install it: `code --install-extension vscode-ext-opencode-X.Y.Z.vsix`, or in VS Code run **Extensions: Install from VSIX...**.

### DevContainer (and Remote-SSH, WSL, Codespaces)

The extension runs where the workspace is: in a DevContainer it runs inside the container, and so does OpenCode. Nothing runs on your local machine.

**The quick way:** copy the [example configuration](https://github.com/KingOfKalk/vscode-ext-opencode/blob/main/docs/examples/devcontainer.json) to `.devcontainer/devcontainer.json` (or merge its keys into yours) and run **Dev Containers: Rebuild and Reopen in Container**. It does the three steps below:

- `postCreateCommand` installs OpenCode in the version of `OPENCODE_VERSION` (the newest tested one) with the official install script, links it to `/usr/local/bin/opencode`, and downloads the `.vsix` of the release in `VSCODE_EXT_OPENCODE_VERSION` from GitHub.
- `postAttachCommand` installs that `.vsix` into the container once VS Code is attached (the `code` command is available only then). It skips the install when exactly that version is installed already. Any other version is replaced (`--force`), also a newer one you installed by hand: the container then runs the version the file names.
- `otherPortsAttributes` with `"onAutoForward": "ignore"` keeps VS Code from forwarding the port of the OpenCode server. It applies to **every port not listed in `portsAttributes`**: list the ports of your own services there if VS Code should still forward them.

The example on `main` names the latest release; to update, change the two versions and rebuild the container. Add your provider keys with `remoteEnv` (see [Provider login](#provider-login)), never in a committed file.

**By hand:**

1. Install OpenCode **inside the container**, for example in the Dockerfile or a `postCreateCommand`, so that `opencode` is on the `PATH` of the container user. Otherwise set **OpenCode: Binary Path** (`opencode.binaryPath`) in the remote settings of the container. Note that `devcontainer.json` decides which binary runs: `customizations.vscode.settings` can set `opencode.binaryPath` and `remoteEnv` can change `PATH`, so open only DevContainer configurations you trust.
2. Install the `.vsix` into the container: open the container window and run **Extensions: Install from VSIX...** there. VS Code installs it on the container side.
3. The OpenCode server listens on a random port on the container's loopback address and needs a password, so it is not reachable from outside. To stop VS Code from forwarding that port, add this to `devcontainer.json`:

   ```json
   {
     "otherPortsAttributes": { "onAutoForward": "ignore" }
   }
   ```

   This ignores every port you have not listed in `portsAttributes`; list the ports of your own services there.

## Set up OpenCode

### Supported versions

| | Versions |
| --- | --- |
| Minimum | 2.4.1 |
| Tested | 2.4.1, 2.4.2, 2.4.3 (range `>=2.4.1 <2.5.0`) |

- An older version does not start: the extension shows the version it found and the minimum.
- A newer version starts, with a warning once per version: some features may not work.
- The extension uses `opencode` from the `PATH` of VS Code, or the file in **OpenCode: Binary Path** (`opencode.binaryPath`). The setting can be set in user or remote settings only, not per workspace.

### Your OpenCode configuration

The extension starts OpenCode with your normal configuration (for example `~/.config/opencode/opencode.json`): providers, models, agents and permission rules apply as in the TUI. It never writes to that configuration.

### Provider login

The extension keeps its sessions in **its own database per workspace** (see [Sessions and the TUI](#sessions-and-the-tui)). OpenCode stores logins (API keys and OAuth tokens) in its database, so the logins you made in the OpenCode TUI are not visible to the extension. There are three ways to give the extension a provider:

1. **Log in through the extension.** Run **OpenCode: Log In to a Model Provider**. It starts the OpenCode server of this window if needed and opens a terminal with `opencode auth login --server <address of this server>`. Follow the prompts there. The login is stored in this workspace's database: it stays for later sessions of this workspace, and each other workspace needs its own login.
2. **API keys in environment variables.** OpenCode reads provider keys such as `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` from the environment of VS Code. These work in every workspace and are not stored. In a DevContainer, set them with `remoteEnv` or `containerEnv` in `devcontainer.json`, not in a committed file.
3. **An existing `auth.json`.** If your OpenCode data directory (for example `~/.local/share/opencode/auth.json`) holds logins from an older OpenCode version, OpenCode imports them when it creates a new database, so on the first start in each workspace. Changes to the file after that are not picked up.

### Tools that ask for permission

With OpenCode 2.4.1 to 2.4.3 and no rules of your own, only reading `.env` files asks (`*.env`, `*.env.*`; 2.4.3 also asks before loading a skill pinned by digest). Shell commands, edits, writes, other reads and subagents run without asking. Your own rules with `"effect": "ask"` add more.

When a tool asks, the turn waits and a card appears above the input box of the chat editor; a screen reader announces it at once. The card shows the tool, what it asks for (the command, the file, the address) and, when a subagent asks, "from subagent" with its name: the requests of a subagent are answered in the chat editor of the session that started it. With more than three requests waiting, the area says how many; the cards scroll below that count, in an area that never pushes a card or its buttons under the input box, also in a small window: there a long draft gives way too, and the whole area scrolls when even the count and a card do not fit. A long list of targets or patterns scrolls inside its card; Tab reaches the list once, and the arrow keys scroll it. A card lists the first 200 targets and patterns, then "and N more".

- **Shell commands:** the card shows, under "Runs", the whole command each request runs, not only what OpenCode asks about: OpenCode leaves some parts out of its question, such as a `cd` or `export X=1;` before the command. When a command runs more than OpenCode asks about, a warning above it says so in words, for example "OpenCode asks only about: npm test. Also runs: export X=1", and the parts it asks about are underlined in the command. The warning names what runs besides even when it is in a part of a long command the card does not show. **Allow once**, **Allow all** and the other answers allow or deny the whole command. A folder the command runs in shows as "In folder: …"; anything else in the call that OpenCode's shell tool does not use, such as `cwd`, shows as "Also has: cwd=…". A subagent's request shows its whole command as well, although its chat editor is not open: the extension loads the command from OpenCode while the request waits. When the command is not available, because it is still being written or could not be loaded, the card says "Full command not available. It may run more than OpenCode asks about: …" and names what OpenCode asks about. Line breaks, tabs and invisible characters (right-to-left marks, zero-width spaces, variation selectors) show as escapes in a frame, such as `\n` or `\u{202E}`, so nothing can hide or reorder a part of the command; screen readers get the same escapes. A command longer than 4000 characters is cut, and a note above it says how many characters it does not show. A card of several commands shows each of them and counts those that run more than OpenCode asks about and those that are not available; screen readers hear that too. **Save for this project** is not offered when a command runs more than OpenCode asks about or is not available, because the saved pattern would allow it without asking again; **Allow once** and **Allow for this session** stay.
- **Several requests of one tool in one step:** when the agent asks for many things of the same tool at once (for example 30 files to read), they share one card, "read 30 requests", with their targets. A screen reader announces the card when it appears, and once more with its count ("30 requests: read") when no request has joined it for a second.
- **Allow once:** the tool runs this time; the next request of the kind asks again.
- **Allow all (N):** on a card of several requests, allows each of them once.
- **What the card does not show:** you never allow or save what the card did not show you. A card lists the commands of its first 200 shell requests, or the first 200 targets of another tool's requests, and the first 200 patterns of **Save for this project**, then "and N more"; shell requests whose command is not known show their targets instead, the first 200 of them together. Very long targets, patterns and commands are cut after 4000 characters and still count as shown: what you see of them is their start. Where the card does not show all of them, **Allow all** asks first, in the card: "N commands are not shown. Allow all anyway?" on a shell card, "N requests are not shown. Allow all anyway?" on another, with **Allow all N**, which names how many requests it allows, and **Cancel**; **Allow once** of one request with more targets than that asks "N targets are not shown. Allow anyway?". **Save for this project** asks the same way, "N patterns are not shown. Save anyway?" (and how many requests or targets are not shown, if any), with **Save all N** and **Cancel**. Cancel has the focus, Escape anywhere in the card cancels too. When requests come or go while the question is open, it shows them first and answers only those it shows; its button then waits a moment again, as it does right after the question opens, so a double click or a held key never answers at once. The question closes by itself when the card shows everything again; the focus then goes to the card, never to an answer. The extension refuses such an Allow all or Save without the question, also from the keyboard and from any other caller of the commands. **Allow for this session** is not offered on such a card. Requests that were answered meanwhile (in another client, or withdrawn) are skipped by **Allow all**. If OpenCode refuses one, the rest are not sent and the card says how many were not answered; it never saves anything for the project.
- **Allow for this session:** allows it once now and, from then on, every request of the same tool in the same session that the listed patterns cover, without a card (for example `npm test *` covers `npm test` and `npm test --watch`, not `npm run build`: a pattern that ends in `*` allows the command with any arguments). With more than one pattern the button says how many. Each tool call allowed this way says "Allowed for this session: <target>"; it sends no notification. Other sessions ask again, and so do the subagents the session starts. On a subagent's card it is for the session of that subagent, which the card names; the parent asks again, and a subagent's shell request is answered by it once its command is loaded. Only what you allowed in this VS Code counts: it keeps the patterns for the workspace, so they still count after a reload, and drops them when the session is deleted; a grant another window or client wrote does nothing. To see or remove them, run **OpenCode: Show Saved Approvals and Session Grants** (see below). A pattern that is only wildcards, such as `*` for reads, allows every request of that tool in the session: the card warns about it. For shell commands it is offered only for one exact command or a command and `*` (`npm test *`), never for `*` alone, and never for a command that runs other commands, a shell, a script or code: `env`, `exec`, `command`, `builtin`, `time`, `coproc`, `!`, `nohup`, `nice`, `ionice`, `timeout`, `xargs`, `sudo`, `doas`, `su`, `setsid`, `stdbuf`, `unbuffer`, `watch`, `chroot`, `flock`, `script`, `busybox`, the shells (`sh`, `bash`, `zsh`, `dash`, `ksh`, `fish`, `csh`, `tcsh`, `pwsh`, `powershell`, `cmd`), `source`, `.`, `eval`, `node`, `deno`, `bun`, `npx`, `pnpx`, `bunx`, `python`, `perl`, `ruby`, `php`, `lua`, `osascript`, `awk`, `gawk`, `mawk`, `nawk` and `ssh`, also with a path, a version or in capitals (`./env`, `python3.12`, `node22`, `NODE`), nor for one that starts with a variable (`X=1 npm test`). The extension matches as strictly as OpenCode or more strictly: a command chained with `;`, `&&` or `|`, one with `$(…)`, braces (`{a,b}`), a redirection, a `cd` or `export X=1;` before it, a word with `..` or a path from the root (`/etc/…`, `~/…`, `--prefix=../…`) always shows the card, and so does a command when its chat editor is closed (a subagent's, for example). It never saves anything for the project, never allows what your rules deny, and is not offered when the card cannot list every pattern (more than 200) or does not show every request it answers, nor for leaving the workspace. On a card of several requests it allows each of them once and keeps the patterns of all of them. Right after the card appears or changes, the button waits a moment before it takes a click.
- **Save for this project:** allows it and saves the patterns the card lists (for example `npm test *`) in OpenCode for the whole project, as its tooltip says: every session of the project may then do this without asking, and other waiting requests the patterns cover are allowed at once (their tool calls say "Allowed by your saved approval"). OpenCode keeps them in its database, not in `opencode.json`. The card says that they apply to every session of the project, with a link **Manage saved approvals** to the list below. It is not offered for edits and writes, nor when a pattern OpenCode would save is only wildcards, such as `*` (every read of the project, for example), nor for a shell command that runs more than OpenCode asks about or is not available. On a card of several requests it saves the patterns of all of them, and only when each of them may be saved; the extension checks that for all the waiting requests of the card, whoever runs the command.
- **Session or project:** **Allow for this session** lasts as long as the session and counts in that session only; **Save for this project** counts in every session of the project, now and later, until you remove the approval.
- **See and remove what you allowed:** **OpenCode: Show Saved Approvals and Session Grants** (or **Manage saved approvals** on a card, or **Saved approvals...** in the **...** menu of the chat editor's header) lists the approvals saved for the project ("Saved for this project", newest first, with the time each was saved) and the session grants ("Allowed for this session", then those of its subagents; run from the Command Palette without a chat editor, those of every session). Each entry shows the pattern and the tool; a pattern that allows every request of its tool has a warning. Remove one with its trash button, select several and press Enter, remove all grants of a session with its **Revoke all** entry, or remove all with the button at the top; a dialog names how many go first. Session grants go at once. Saved approvals are removed in OpenCode one by one, for every session of the project, in a notification with progress and **Cancel**; at the end you are told "N removed" and how many failed or were not removed. A request that a removed entry allowed asks again. Without a connection to OpenCode only the session grants are listed. While the chat or one of its subagents has session grants, the input bar shows a button "N session grants" next to the approval mode (it says "999+" from 1,000 grants); it opens the same list for this chat, and it goes when no grant is left.
- **Deny...:** opens a step of its own in the card, in place of its buttons: what the card asks for stays, greyed, and the cursor is in the field "Feedback for the agent (optional)". **Deny and stop** refuses the request and ends the turn; on the card of a subagent's request it ends the subagent's turn. With feedback the button says **Deny**, and the agent gets your feedback and goes on, for example to try another way. Its button waits a moment after the step opens, or after the requests it denies change, before it takes a click. Enter pressed in the field denies with the feedback when you let it go (an Enter held down from elsewhere does nothing); Shift+Enter adds a new line. **Cancel**, or Escape anywhere in the card, closes the step without denying; Escape never denies. The feedback stays until the card goes, also when you switch to another tab and back.
- **Several requests of one step:** OpenCode denies all the requests the agent made in the same step at once. Deny on a card of several requests denies them all ("Deny these N requests"). When requests of another tool of the same step wait too, the step says so, "Deny all N requests of this step", with the list per tool (for example "30 requests: read"). If the requests of the step change meanwhile, the deny is not sent and you are asked to check them again. A step of more than 1000 waiting requests cannot be denied at once: the chat editor says so, and **Stop** ends the turn instead. The requests of a subagent are a step of their own.
- **Keyboard:** Ctrl+Alt+P (Cmd+Alt+P on macOS), or **OpenCode: Focus Next Pending Request**, moves the focus to the next card and scrolls it into view; Tab reaches its buttons. **OpenCode: Allow Once** (on a card of several requests: Allow all), **OpenCode: Allow for This Session**, **OpenCode: Allow and Save for This Project** and **OpenCode: Deny Permission Request** answer the card that has the focus, as its button does; when none has, they move the focus to the first card, so you see what the next one answers. **OpenCode: Deny Permission Request** opens the deny step, and a second time denies from it; on a card that asks before **Allow all** or **Save for this project**, **OpenCode: Allow Once** or **OpenCode: Allow and Save for This Project** opens that question, and a second time answers it. A key held down that runs one of these commands again and again answers nothing after its first run, neither the next card nor from a step it opened; it may open a step. Let go of the key and press it again to answer. From the Command Palette, a run within 0.75 s of the last one counts the same. A keybinding cannot confirm what the card does not show either: its arguments are ignored for that. While a step of the card is open, the other answers say "Finish or cancel the open step of this card first." and answer nothing. On a card without **Allow for this session** or **Save for this project**, its command says so and answers nothing. When the card that has the focus goes, the card after it takes the focus (the first one if it was the last), or the input box when no card is left.
- **While it waits:** the tool call that asked says "Waiting for you" with a bell instead of "Running". After **Allow once** it says "Running" again; after a deny it shows how the call ended. A screen reader hears the card, not the row.
- **Answered elsewhere:** a request answered in another client (the TUI, another window) disappears, and its tool call says "Answered in another client". One that goes without an answer, for example when you stop the session, says "Withdrawn". For a subagent's request, the `subagent` row shows its latest note. A screen reader hears each new note.
- **Not connected:** the buttons do nothing until the extension is connected to OpenCode again. While an answer is on its way, until OpenCode confirms it, the card says "Sending..." and its buttons do nothing.

To decide such a request up front, add a rule to your OpenCode configuration (`~/.config/opencode/opencode.json`, or `opencode.json` in the project). Rules are checked in order and the last match wins; `effect` is `allow`, `ask` or `deny`:

```json
{
  "permissions": [
    { "action": "read", "resource": "*.env", "effect": "deny" },
    { "action": "read", "resource": "*.env.*", "effect": "deny" }
  ]
}
```

Use `"effect": "allow"` instead to let the agent read `.env` files, or `"effect": "ask"` to be asked.

### Questions

The agent can ask you questions (OpenCode's `question` tool), and other sources can ask you to fill in a form. The turn then waits, and a card appears above the input box, after the permission cards; a screen reader announces it at once ("Question waiting: …"). The questions of a subagent are answered in the chat editor of the session that started it, and the card says "from subagent" with its name.

- **Answering:** each question has its choices as option buttons, plus **Own answer** with a text field when the agent allows your own words; a question that allows several answers has checkboxes. Forms of other sources can also have text fields, numbers, checkboxes and links to answer outside the chat editor (for example to sign in in your browser); fields may show or hide as you fill in others. Defaults are filled in. A field marked "(required)" must be answered; a question you leave empty tells the agent "Unanswered". Numbers take "." or the decimal separator of your display language (for example "1,5" in German).
- **Submit** sends the answers and the agent goes on. A field that is not right (a required field left empty, text where a number belongs, too many choices) says what is wrong below it, and the cursor moves to it; nothing is sent until it is right. If OpenCode refuses an answer, it says so at the field too.
- **Dismiss...:** opens a step of its own in the card, in place of **Submit**: the questions stay, greyed and not editable, with your answers, and the cursor is in the field "Reason for the agent (optional)". **Dismiss and stop** dismisses without a reason and ends the turn; on the card of a subagent's questions it ends only the subagent's turn, not the turn of the session that started it. With a reason the button says **Dismiss**, and the agent gets your reason and goes on. **Cancel** or Escape closes the step; your answers and the reason stay, also when you switch to another tab and back, until the card goes.
- **Keyboard:** Tab moves through the fields, then to **Submit** and **Dismiss...**. Enter in a single-line field (a number, your own answer) submits; in a larger text field and in the reason it adds a new line. Escape closes the dismiss step and never dismisses a card. Ctrl+Alt+P (Cmd+Alt+P on macOS) moves the focus to the next card; **OpenCode: Submit Answers** and **OpenCode: Dismiss Question** act on the card that has the focus, as its buttons do: **OpenCode: Dismiss Question** opens the dismiss step, and a second time dismisses from it; **OpenCode: Submit Answers** while the step is open says "Finish or cancel the open step of this card first."
- **In the answer:** the `question` row of the answer lists the questions and, once you answered, your answers ("Your answer: …", or "Unanswered").
- **Answered elsewhere:** questions answered in another client (the TUI, another window) disappear, and their row says "Answered in another client". While the answers are on their way the card says "Sending..." and does nothing more.
- **Hidden tabs:** what you typed or chose on a card, and the reason, stay when you switch to another tab and back, and after a reload of the window; they go with the card.
- **Private:** the extension never writes your answers and reasons to its log. What OpenCode itself logs (the "OpenCode Server" output) is up to OpenCode.
- **Many questions:** a card shows the first 100 fields of a form and the first 1000 choices of a field, then "and N more".

### Running unattended

Each session has an approval mode, shown as an icon and **As configured** (its full name, "Approval: As configured", is its tooltip) at the left of the toolbar below the input box:

- **As configured** (every new session starts so): you answer every request OpenCode asks about, as described above.
- **Unattended:** the extension answers every request OpenCode asks about with **Allow once**, by itself, one after the other. It never saves anything for the project and never allows what your rules deny: a tool with `"effect": "deny"` stays denied, because OpenCode never asks for it. Questions of the agent still wait for you.

To switch, click the picker (or reach it with Tab and press Enter, Space or Down), choose the mode with the arrow keys and press Enter; Escape closes the list. **OpenCode: Set Approval Mode** does the same with a Quick Pick for the active chat editor. When requests are waiting as you switch to unattended, the extension asks first, for example "Approve 2 pending requests now?"; **Cancel** keeps the mode as it is.

- **Subagents:** the mode goes to the subagents of the session: those that work or wait when you switch, and every subagent it starts later. Switching back stops them too, also those it is still switching. A fork of the session starts as configured.
- **Switching back:** from the moment you choose **As configured**, nothing is approved by itself any more, also in the middle of many requests; the requests after that show cards again.
- **What you see:** the header says **Unattended** in the warning colour, each tool call allowed this way says "Approved automatically (unattended)", the Sessions view shows "Unattended ·" before the time, and the Status Bar tooltip lists the session as unattended. A request it approves by itself sends no notification; the end of the task, a failure and a question do.
- **Kept:** the mode is stored in OpenCode with the session, and the extension remembers in this workspace that you chose it, so it stays after a reload of the window. If it cannot be stored (for example while the extension is not connected), the input box says so: switching to unattended then does nothing, and switching back holds in this window, also after a reload, and is stored in OpenCode once the extension is connected again.
- **Set elsewhere:** only a session you switched to unattended in this workspace runs unattended. If another window or another program sets a session to unattended, its requests still wait for you, and a warning says so once, with **Allow unattended** (asks first when requests are waiting) and **Set as configured**. Closing the warning changes nothing; it comes back at most once a minute. Choosing **As configured** in the picker for such a session stores "as configured" in OpenCode. One limit: if another program sets a session as configured and then unattended again while VS Code is closed, the extension still runs it unattended, because you chose so in this workspace before.
- **The log** names the tool and the request of each automatic approval, never the command or the file.

## The Sessions view

The OpenCode icon in the Activity Bar opens the **Sessions** view. Opening it starts the OpenCode server of the window, and the view lists the sessions of the workspace folder once the server runs.

- **Order:** sessions that are working or waiting for you come first, then all others, newest activity first. Child sessions of subagents are not listed yet.
- **Row:** the session title, the time of its last activity ("5 min. ago"), and an icon for its status. The tooltip adds the exact time, the model, the agent and the folder. Screen readers read the status as a word. A session that runs unattended has "Unattended ·" before the time (see [Running unattended](#running-unattended)).
- **New session:** the **+** button in the title bar of the view (or **OpenCode: New Session**) creates a session in the workspace folder. If OpenCode refuses, a notification shows OpenCode's error type and message.
- **Open session:** a click on a row shows the session in a chat editor and keeps the focus in the list, so the arrow keys, F2 and Delete go on working; Enter or a double click on a row opens it with the focus in the input box. **OpenCode: Open Session** asks with a Quick Pick and opens the session in a chat editor, see [Chat editors](#chat-editors). A new session opens in one too.
- **Rename, delete, compact:** the context menu of a row has **Rename...**, **Compact** and **Delete...**; F2 renames the selected row, Delete (Cmd+Backspace on macOS) deletes it. The same three are in the **...** button at the right of a chat editor's header, and in the Command Palette (**OpenCode: Rename Session**, **OpenCode: Delete Session**, **OpenCode: Compact Session**), which act on the active chat editor's session or ask which one.
  - **Rename:** an input box shows the title; Enter saves, Escape changes nothing. The title is one line of at most 200 characters; an empty title is refused.
  - **Delete:** a question names the session and says how many child sessions are deleted with it. Files are not changed. While the session works, the button says **Stop and Delete**: the session and its subagents are stopped first. Open chat editors of the session and its child sessions close.
  - **Compact:** OpenCode summarizes the session to free context. A notification and the line above the input box say "Compacting..." until it is done. While the session works, Compact is not offered: wait for it or stop it.
- **Badge:** while sessions wait for you (for a permission, an answer or a review), the icon of the view in the Activity Bar shows their number; its tooltip says "n sessions waiting for you". The badge counts sessions, subagent sessions included, not requests, and goes away when nothing waits. See [Status Bar and notifications](#status-bar-and-notifications).
- **Folder:** with several folders in the workspace the view shows the folder in use (the first one) next to its title. Without a folder the view says that sessions are not tied to a project, and the server runs in your home directory.

| Status | Icon | Meaning |
| --- | --- | --- |
| Idle | empty circle | Nothing runs; the last turn has no result to show. |
| Working | spinning arrows | The agent is working on a turn. |
| Waiting for permission | shield | A tool waits for your permission. |
| Waiting for an answer | question mark | The agent asked a question. |
| Waiting for review | diff | Changes wait for your review. |
| Done | check mark | The last turn finished and you have not looked at it yet. |
| Cancelled | crossed circle | The last turn was cancelled. |
| Interrupted | broken plug | OpenCode ended while the turn was running; see [Interrupted sessions](#interrupted-sessions). |
| Error | cross | The last turn failed. |

When the view cannot list sessions it says why and offers the fix; see [Troubleshooting](#the-sessions-view-says-it-cannot-start-or-has-nothing-to-show).

## Chat editors

A session opens in a chat editor: an editor tab like a file, with the session title (cut after 40 characters) and the icon of its status (see [The Sessions view](#the-sessions-view)).

- **Open:** a click on a session in the Sessions view, **OpenCode: Open Session**, or **+** for a new session. The cursor is in the input box at the bottom. Opening a session that already has a chat editor brings that tab to the front; no second tab opens.
- **Several at once:** each session has its own chat editor, and any number can be open. To see two sessions side by side, drag one chat editor tab into another editor group (or to the side of the editor area). A chat editor cannot be split or duplicated: each session has one tab.
- **Layout:** the header shows the title on the left, then the status (and **Unattended** while the session runs unattended) and, on the right, the model and the agent the session uses, as "model · agent" (you cannot change them here yet). Below the title are the folder in multi-root workspaces and the connection state when the extension is not connected (with **Retry** when it is disconnected or the server failed). Below the header are the messages (see [Reading answers](#reading-answers)), then the input box (see [Chatting](#chatting)).
- **Theme, font and language:** the chat editor follows the colour theme (high contrast too), the font settings and the display language of VS Code (English or German), without reopening it.
- **After a reload:** chat editors that were open come back after **Developer: Reload Window** or a restart of VS Code, in the same editor groups, with their draft. Opening them starts the OpenCode server of the window. A chat editor in a background tab loads only when you show it; if you open its session from the Sessions view first, a new tab opens, and the old tab, once shown, adds its draft to the new one and closes.
- **A deleted session:** if the session is deleted elsewhere, its chat editor says "This session was deleted." and offers **Close**; **OpenCode: Close Chat Editor** does the same for the active chat editor.
- **Links:** web links (http and https) open in your browser after VS Code asks; file links open the file in VS Code (see [Reading answers](#reading-answers)); other links do nothing.

### Chatting

- **Send:** type in the input box and press Enter or **Send** (bottom right in the input box). Shift+Enter adds a new line. The input box starts one line high and grows with your text up to ten lines (in a short window at most 30% of its height); longer text scrolls inside it. The tooltip of **Send** names the default key ("Send (Enter)") and screen readers read "Enter to send · Shift+Enter for a new line" with the input box ("Enter to queue" while OpenCode works). **OpenCode: Focus Input Box** puts the cursor in the input box of the active chat editor. Enter and Escape are keybindings of **OpenCode: Send Message** and **OpenCode: Stop**; you can change them under **Preferences: Open Keyboard Shortcuts**. Plain Enter never inserts a new line in the input box, even when you bind Send to another key; use Shift+Enter. A message can be up to 262,144 characters long. While OpenCode works on a session, the hint of the input box says "Queue a message: it is sent when OpenCode is done", and a **Queue** button stands beside **Stop**; while messages are held it says "Queue a message: it is sent after the held messages". The usage at the right of the toolbar shows the cost only when it is above 0. F2 and Delete (Cmd+Backspace on macOS) in a chat editor rename and delete its session when the focus is in the chat editor but not in the input box, a field of a card or an open list.
- **While OpenCode works:** a line above the input box says what it does, for example "Working: read src/app.ts", and **Stop** appears at the right end of the input box toolbar, with **Queue** (**Send** turns into it) left of it, until the answer is finished. You can go on typing and press Enter (or run **OpenCode: Send Message**): the message goes to the queue (see below).
- **Queued messages:** a message you send while OpenCode works goes to the queue, above the input box after the permission and question cards: "2 queued messages", sent after the current answer, oldest first, each as its own turn. The context items of the input box go with it and leave the input box once it is queued. A screen reader hears "Message queued.". Each row shows the start of the message and how many files, subagents and skills it has; **Edit** (the pencil) takes it out of the queue and puts its text back in the input box, after what you have typed; **Remove** (the cross) takes it out; **Remove all** takes out every queued message. A message with files, subagents or skills (also context items sent with it) can only be removed for now, not edited: Edit says so and the message stays in the queue. If OpenCode sent the message just before your Edit, the input box says so and nothing changes; if it is not certain whether the message was removed or sent, its text still comes back and a warning says so. A screen reader hears "Message removed." and "Queued messages removed." Messages sent from the TUI or another client to the same session show in the queue too. The queue lists the first 200 messages and says how many more there are. **OpenCode: Edit Queued Message**, **OpenCode: Remove Queued Message** and **OpenCode: Remove All Queued Messages** act on the active chat editor (Edit and Remove on its newest queued message).
- **Held messages:** when the session is idle, for example after **Stop**, OpenCode keeps the queued messages: "3 held messages". They wait until you choose: **Send queue now** (or **OpenCode: Send Queue Now**) sends them, oldest first, one turn each; **Remove all** removes them. If you send a new message while messages are held, the queue asks first: "3 held messages will be sent first." **Send all** sends them, then your message; **Remove held and send** removes them and sends only your message; **Cancel** (or Escape) keeps your message in the input box. While a subagent of the stopped session still works, its result sends the held messages, and the queue says so.
- **While only subagents work:** a subagent runs in the background, and the answer of the session can be finished before the subagent is. Then the line above the input box says "1 subagent is working" (or how many), and **Stop** is at the right end of the input box toolbar, as always, with **Send** left of it; **Send** stays: you can send your next message at once, the subagents go on working, and their results come in afterwards. The `subagent` row in the answer follows its subagent: "Working..." while it works, "Waiting for you" while it waits for a permission, an answer or a review, then "Done", "Failed", "Cancelled" (stopped) or "Interrupted" (OpenCode ended while it worked), with how long the subagent ran once it ended. It keeps that after a reload of the window.
- **Stop:** **Stop**, Escape in the input box, or **OpenCode: Stop** stops the session and every subagent it started. While it stops, the button says **Stopping...** and does nothing more; a screen reader hears it once. The answer then says **Cancelled**, and the session gets the status cancelled; so does the row of each stopped subagent. The session does not answer by itself afterwards: it learns that its subagents were stopped with your next message. A subagent that starts within 2 seconds of the Stop is stopped too. While the extension is not connected to OpenCode, **Stop** does nothing.
- **Drafts:** what you type is kept when you hide the tab, when the connection drops, and after a reload. Only once OpenCode has accepted the message does the sent text leave the input box (what you typed after it stays); if the send fails, the text stays.
- **Earlier messages:** with the cursor on the first line of the input box, ArrowUp shows your previous message of this session, ArrowUp again the one before it; ArrowDown goes forward and, past the newest, brings back what you had typed. The cursor goes to the start of the message after ArrowUp, so the key goes on through a message of several lines, and to its end after ArrowDown. In a text of several lines, or one that wraps, the arrow keys move the cursor first, and ArrowUp recalls only from the first line, ArrowDown only from the last line. If you change a recalled message, it becomes your draft; Ctrl+Z (Cmd+Z) still brings back what the input box held before. The text you had typed stays kept while a recalled message shows: it comes back with ArrowDown past the newest message, after a reload of the window, and when you send the recalled message unchanged. A message you sent several times in a row is recalled once. The keys do nothing special with Shift, Alt, Ctrl or Cmd, with selected text, while an input method composes text, or when there is no earlier message. Only the messages the chat editor has loaded are recalled: scroll to the top of the history to load older ones. A screen reader hears "Message 2 of 5" (counted from the newest) and "Draft" when the draft comes back.
- **Files, folders and lines as context:** select lines in a file and press Ctrl+Alt+O (Cmd+Alt+O on macOS), or right-click and choose **Send Selection to OpenCode**; without a selection the whole file goes. In the Explorer or on an editor tab, right-click files or folders and choose **Send to OpenCode**. On a problem the editor underlines, the light bulb offers **Fix with OpenCode**: it adds the lines and puts "Fix:" and the problem into the input box, and sends nothing. The **+** at the bottom left of the input box adds **Files and Folders...**, the **Selection** of the last text editor or **Open Editors...**. Each becomes a chip above your text, in the chat editor you used last (or a new session if none is open); the chips go with your next message. **×** on a chip removes it; with the keyboard, Tab reaches the chips once, the arrow keys move between them, and Delete or Backspace removes one. A chip says **ignored** when the repository's ignore rules match the file (it is still sent, because you added it) and **unsaved** when its editor has changes that are not saved (then the text of the editor is sent). Only files and folders in the workspace folders can be sent, and they are checked again when you send. Selected lines go as text, so only those lines count. A message takes at most 100 chips, a file at most 1 MB, a folder at most 10,000 entries, and all files, lines and folder listings at most 4 MB together; send some lines or a smaller folder instead.
- **Slash commands:** type `/` at the very start of the input box, or press **/** next to **+** (or **OpenCode: Insert Slash Command**), and a list of commands opens; type on to narrow it, Up and Down move, Enter or Tab puts the command into the input box. Under **Chat** are the commands of the extension: `/new` opens a new session in a new chat editor, with the rest of the line as its draft; `/compact` compacts this session; `/models` and `/agents` open the model and agent pickers; `/rename` alone opens the Rename input box, and `/rename Release plan` renames this session at once (the rest of the line is the title: one line, at most 200 characters, not empty; a title that does not pass is explained in the chat and stays in the input box). Under **OpenCode** are OpenCode's commands, such as `/init` and `/review`, and your own from `.opencode/commands` or your OpenCode configuration; the rest of the line goes with the command (`/review src`), and so do the chips. **Before one of OpenCode's commands runs, VS Code asks first**: a command can run shell commands while OpenCode prepares it, without the permission card that other shell commands get, even when your configuration says to ask or deny, and the text after the command goes into those shell commands. The question names the command (characters outside ASCII also as `\u{…}`, so a look-alike name stands out) and where it is defined, for example "Defined in .opencode/commands/review.md", with **Open File** to read it; Enter answers **Do Not Run**. Run it only if you trust where it comes from; **Run** is remembered for that command in this workspace, and in a folder with files of OpenCode's configuration (`.opencode`, `opencode.json`, there or in a folder above) only as long as those files stay the same: a changed file (after a pull, say) asks again. Where the extension cannot tell what OpenCode reads (a file it cannot read, a path through `/proc`, a `{file:…}` that a variable forms, a link loop in `.opencode`, or a command none of those files defines although they exist), it asks every time. A text after the command with a character a shell reads (`` ; | & $ ` < > ( ) { } ' " \ * ? [ ] ~ # ! % ^ ``, a typographic quote, a tab or a line break) asks every time and shows the text; a text with `` !` `` is refused, because OpenCode would run it as a shell command. Plain words still go into the command's shell commands, as options too (`--pre=…`): allow only commands you trust. While the question is open, other commands are refused until you answer it. **OpenCode: Reset Allowed Slash Commands** forgets every **Run** of the workspace. If one of OpenCode's commands has the name of one of the extension's, typing it runs the extension's; choose the one under **OpenCode** in the list to run OpenCode's. A `/` later in the text, a text that starts with a space, and a `/word` that is no command are sent as a message. While OpenCode works, OpenCode's commands go to the queue as messages do, after the question; a queued command's template, its shell commands included, runs when it is queued, not when OpenCode gets to it. `/compact` waits until OpenCode is done; `/rename` works at any time. `/undo` and `/redo` come in a later version.
- **@-mentions:** type `@` in the input box to pick a file, a folder or a subagent: the list shows the files and folders of the workspace whose path has the typed letters in order, then the subagents. Enter or Tab adds what you pick as a chip; a subagent's name goes into your message (OpenCode does not call the subagent, the model reads the name). What `files.exclude` or `search.exclude` hide, and files the repository's ignore rules match (`.env` in `.gitignore`) are not listed; add them with **+** if you mean to send them. Hidden files and folders (a name that starts with `.`, such as `.prettierrc.json`, `.editorconfig` or `.github/`) are listed only when Git says they are not ignored: in a folder without a Git repository, or while Git does not answer, they are left out. A file Git tracks counts as not ignored even if `.gitignore` names it (a `.env` added with `git add -f` is listed). After an ignore rule changes outside the workspace (your global excludes file, a `.gitignore` above the workspace folder), a hidden file can stay in the list for up to 30 seconds. Nothing in a `.git` folder is ever listed. Visible files come before hidden ones that match as well. While Git is slow to answer or fails for a repository, the files it cannot check are left out too, so the list can be shorter, or empty, for a while (30 seconds after Git failed); visible files with no `.git` folder above them, in the workspace or any folder above it (no Git repository), are not left out for this reason, also when Git is off or the workspace is not trusted.
- **Model and agent:** the toolbar of the input box has an agent and a model button, each an icon and its value ("Build", "Claude Sonnet 5.5"; hover one for "Agent: Build" or "Model: Claude Sonnet 5.5 (Anthropic)"), and the model and agent in the header ("Anthropic · Claude Sonnet 5.5 · Build") open the same pickers. Agent names start with a capital letter. **Agent** opens a list of the agents you can switch to (Build and Plan by default, plus your own; hidden and subagent-only agents are not offered); Up, Down, Home and End move, Enter or a click chooses, Escape closes it. **Model** opens a list above the toolbar with a filter on top: type to filter by model or provider name. It shows the models of the providers you are logged in to, grouped by provider, each with its provider and, where OpenCode knows them, the context size and the price per million tokens; the current one has a check mark. The same model from two providers is listed twice, once under each. Providers you have not set up come last; picking one opens the login. Up, Down, Home and End move, Enter or a click chooses, Escape closes it. Typing `/models` or `/agents` in the input box opens the lists too. From the Command Palette, **OpenCode: Select Model** and **OpenCode: Select Agent** show the same entries in a Quick Pick. **OpenCode: Switch to Next Agent** (Ctrl+. or Cmd+. in a chat editor) goes to the next agent. A switch applies from the next model step, also while an answer is being written; the buttons show what OpenCode reports, so a switch that failed never shows as done. A model with a variant shows it in brackets, for example "Claude Sonnet 4 (high)". Until OpenCode has loaded its lists, the agent picker says "No agents available."; with no model at all, the model list says so.
- **Not connected:** while the extension is not connected to OpenCode, sending is blocked, and above the input box it says "Not connected to OpenCode. Your message is kept." Send again once the header no longer shows the connection state.
- **No model provider:** if OpenCode has no model provider set up, a note above the input box says so, with **How to set one up** and **Log in** (see [Provider login](#provider-login)). This is only a hint: you can still send, and OpenCode reports an error if it cannot answer.
- **When an answer fails:** the answer shows an error block with the cause in words (for example "Authentication with the provider failed" or "Rate limit reached") and OpenCode's own message. **Retry** (or **OpenCode: Retry Message**) sends the same message again. When the context window of the model is full, the cause is "Context window exceeded; compaction suggested", and **Compact and retry** (or **OpenCode: Compact Session and Retry Message**) lets OpenCode summarize the session first and, once that has worked, sends the message again; if the compaction fails or you stop it, the message is not sent and the input box says so. **Compact and retry** shows only while no subagent works. See [An answer failed](#an-answer-failed).
- **When OpenCode retries by itself:** after a rate limit or a network failure OpenCode tries again on its own. Above the input box it then shows "Retrying in N s (attempt n)" and counts down.
- **When OpenCode waits for you:** if a tool needs a permission, a card above the input box asks you, see [Tools that ask for permission](#tools-that-ask-for-permission). If the agent asks a question, a card with the question appears there too, see [Questions](#questions). A screen reader announces each request at once.

### Reading answers

Answers appear as OpenCode writes them. Your message is in a box; the answer below it is a timeline: its steps (text, Thinking, tool calls) follow each other on a line, each with a dot for its state: green when a tool call is done, blue and pulsing while it runs, a red diamond when it failed, a ring while the model thinks and when a step was interrupted or stopped. Each step also says its state in words.

- **Text:** formatted as Markdown: headings, lists, task lists, tables, quotes, bold, italic and strikethrough. HTML in an answer is shown as text, never run. Web links (http and https) and file links are links; images show as a link to their address.
- **File links:** a path in an answer (`src/app.ts`, `src/app.ts:42`, `src/app.ts:42:7` or `src/app.ts#L42`, in the text, as `code` or as a Markdown link) is a link if it is a file in one of your workspace folders. Click it, or press Enter on it, and the file opens next to the chat editor (or in the editor group you used last) at that line. **OpenCode: Open File Link** opens the file link that has the focus. The extension checks each path when the answer is done and again when the turn ends, so a file the agent writes later in the turn becomes a link then; a path to a file that does not exist, to a folder, or to a file outside your workspace folders (also through a symbolic link) stays plain text. Paths in code blocks are never links. Before it opens a file, the extension checks it again; if the file is gone, it says so.
- **Code:** each code block shows its language and is highlighted in colours of your theme, with line numbers on the left (so you can say "change line 12"). The numbers are never copied: select code with the mouse or keyboard and copy it, or use **Copy code**, and you get the code only. **Copy code**, the copy icon at the top right of the block, puts exactly the code on the clipboard; it shows while the pointer is over the block or when you reach it with Tab. After a click it shows a check mark and "Copied" for 2 seconds, and a screen reader says "Copied". **OpenCode: Copy Code** copies the code block that has the focus (or the last one).
- **Thinking:** what the model reasons before it answers shows in a **Thinking** block. It is open while the model works on that step and closes when the step is done; click it to open or close it again. Once the model has finished thinking, the block says "Thought" and, on the right, how long it took, for example "4.2 s · 09:41 AM". Some models think without sharing the text (Claude models by default): then the step is a plain row, "Thinking..." and then "Thought" with its duration, with nothing to open; see [Known pitfalls](#known-pitfalls) to see a summary instead.
- **Tool calls:** each tool call is one closed row with its icon, the tool name, what it works on (a file, a command, a pattern, a web address), its status (preparing, running, done, failed) how long it took and its time of day (all at the right end of the row, "Done · 0.12 s · 09:41 AM"), and, when it works on a file in your workspace folders, an icon at the end of the row that opens the file ("Open src/app.ts"); a `subagent` row has the status and the running time of its subagent instead (see [Chatting](#chatting)). Click it, or press Enter or Space on it, to see the input and the output in a panel (Input, Output, and Error when it failed). Long output shows the first 200 lines and **Show all**. A tool this version does not know yet, and anything else it cannot show, appears as a block with its name and its raw data.
- **Times:** every row ends the same way, on the right: status, how long it took, and the time of day, the time always last ("Done · 0.12 s · 09:41 AM"; Thinking: "Thought" on the left, "0.8 s · 09:41 AM" on the right). Your message shows its time below its box, at the right end like the other rows. The time is `HH:MM` as your VS Code display language writes it ("09:41", in English "09:41 AM"); hover it for the date and the seconds. Durations are written one way everywhere ("4 s", "1 min 7 s", "1 h 3 min"). An answer text has no time of its own. A screen reader reads "at 09:41"; copying an answer copies only what you see.
- **End of an answer:** when an answer is done, a status row ends it, on the right: "Done · 1 min 7 s · ⓘ · 05:58 PM" (how it ended: Done, Failed, Cancelled when you stopped it, Interrupted when OpenCode ended it; how long it took in all; the time it ended). Click ⓘ, or press Enter or Space on it, to see the details in a panel under the row: the models (more than one if the model changed during the answer), every token kind, the cost, the times until the first output and until the end, and how many steps the answer had. The cost shows only when it is above 0: a free model or one that reports no cost has none. While the answer is written there is no row yet.
- **Usage of the session:** in the toolbar of the input box, before Send, the chat editor shows what this session used so far: "12.6k tokens · $0.0116 · context 34 %". It counts the session itself, not its subagents. "Context" is how full the model's context window is; it says "context n/a" while the window of the model is not known. Hover it for every token kind. In a narrow window only the context fill stays.
- **Missing text:** after a reconnect, text whose beginning was missed starts with "…" until OpenCode sends it whole. If OpenCode stopped before it saved an answer, the answer says "Incomplete: OpenCode stopped before this was saved."
- **Following the answer:** while you are at the bottom of the messages, the view follows new output. Scroll up and it stays where you are; **Jump to latest** (bottom right, or **OpenCode: Jump to Latest**) brings you back and follows again. Older messages load when you scroll to the top.
- **Keyboard and screen readers:** Tab moves through the blocks and buttons; Page Up and Page Down scroll the messages. **OpenCode: Expand or Collapse Block** and **OpenCode: Show All Output** act on the block that has the focus; all these commands can get a keybinding. A screen reader hears "OpenCode is answering", the end of an answer with the number of changed files, and failures, never the text word by word; with VS Code's screen reader mode on, the finished answer is read once.

### Interrupted sessions

- **Interrupted:** when OpenCode ends while a session works (a crash, a window reload, VS Code closing), the turn is cut off. Once OpenCode runs again, the session shows **Interrupted**, and its chat editor says "Interrupted when OpenCode stopped." with **Continue**. The permission requests and questions of that turn are gone; unattended mode approves none of them.
- **Continue:** sends "Continue where you left off." with the session's model, agent and approval mode, from the chat editor or the session's row in the Sessions view. You can type your own message instead; any new message ends Interrupted. Until then it stays, also after another reload.
- **Subagents:** a subagent that was cut off shows Interrupted too, without **Continue**: continue its main session, which goes on from there and clears the subagent's Interrupted.
- **Stop and Restart:** **OpenCode: Stop Server** and **OpenCode: Restart Server** stop the working sessions first (after asking you), so they show **Cancelled**, not Interrupted. While they run, unattended mode approves nothing.
- **Without a folder:** in a window without a folder, interrupted sessions are not detected: all such windows share one session database, and a session working in another window would look interrupted here. Open a folder to have them detected.

### Review and undo changes

The extension keeps track of the files the agent changed, per answer: everything OpenCode did for one of your messages, including messages you sent while it worked.

- **What it needs:** OpenCode records changes in snapshots, which need a Git repository in your workspace folder and snapshots switched on in your OpenCode configuration (on by default). Without them there are no changes to review.
- **What it lists:** for each changed file its path (relative to the Git repository), whether it was added, modified or deleted, and how many lines were added and removed. A binary file, or one larger than the setting **OpenCode › Diff: Max Text Size KB** (`opencode.diff.maxTextSizeKB`, 512 KB by default, 1 to 10,240), is listed without a text diff. One answer lists up to 200 files and says how many more there are.
- **Subagents:** the result a subagent returns to its main session starts work that has no changes of its own; the subagent's changes belong to its own session.
- **Accepted and discarded:** what you accept or discard is kept in the session, so it is still there after a reload or in another window. Up to 2,000 decisions are kept per session; past that the oldest answers count as accepted.
- **Undo:** OpenCode can undo an answer and everything after it: the files go back at once. The undo is kept, also across a restart, until you send your next message; then the messages from that answer on are gone and the files stay as they are.

#### Review mode

Each session has a review mode: whether the files an agent changed are offered for review once its task is done. It is shown as an icon and **Per task** (its full name, "Review: Per task", is its tooltip) in the toolbar below the input box, right of the approval mode:

- **Per task** (every new session starts so, unless you set another default): the changes of a task are offered for review when the task ends.
- **No review:** no review step; the changes are not offered for review.

To switch, click the picker (or reach it with Tab and press Enter, Space or Down), choose the mode with the arrow keys and press Enter; Escape closes the list. **OpenCode: Set Review Mode** does the same with a Quick Pick for the active chat editor. At 480 px and less the picker shows its icon only; its name stays the same for screen readers and the tooltip.

- **Subagents:** the mode goes to the subagents of the session, at any depth, and a subagent that starts while you switch, or later, gets the mode of its session. A fork keeps the mode of the session it was made from.
- **Default:** the setting **OpenCode > Review Mode: Default** (`opencode.reviewMode.default`) is the mode of every session you create from now on. It is **Per task** or **No review**; any other value counts as **Per task**. A session that has no mode of its own (one made by another program, or by an older version of the extension) follows the setting; a mode you chose stays. A workspace that you have not trusted cannot change it; only your own settings count there.
- **Kept:** the mode is stored in OpenCode with the session, so it stays after a reload of the window and other windows see it. If it cannot be stored (for example while the extension is not connected), the input box says so and the picker keeps showing the mode OpenCode has.
- **Set elsewhere:** a mode another program wrote counts when it is **Per task** or **No review**; any other value is ignored and the default counts, until you choose a mode.

## Status Bar and notifications

The OpenCode item on the left of the Status Bar, the badge of the Sessions view and notifications tell you who works and who waits for you, without opening each session.

### Counts

While connected, the item shows the icon and four counts: `$(window)` sessions with an open chat editor, `$(sync)` sessions that work, `$(bell)` sessions that wait for you (permission, answer or review, subagent sessions included) and `$(organization)` running subagents. A count of zero is hidden, except the open chat editors. Each icon is followed by its number; the OpenCode icon and the groups are set apart by wider gaps, for example "OC   ⧉ 2   ⟳ 1   🔔 1". With at least one session waiting for you, the item has the warning background. Screen readers read the counts in words, for example "OpenCode connected, 3 open, 1 working, 2 waiting for you, 1 subagent running".

The tooltip has a table with one row per session that has an open chat editor, works, waits or runs unattended: its title, its status ("Idle, unattended" for an unattended one) and its running subagents (up to ten rows). It also has the connection state and the OpenCode version. A subagent's session is named after its parent and the subagent, for example "Fix the build (explore)".

Without a connection the item shows the connection state only, see [Connection status](#connection-status). A server that failed to start keeps the red error background, and restricted mode has none.

### Quick Pick

A click on the item (or **OpenCode: Show Sessions**) opens a Quick Pick of the sessions of the workspace folder, subagent sessions included: the sessions waiting for you first, the one that has waited longest at the top, then the working ones, then all others, newest activity first. Each entry has the status icon, the title, the subagent's name for a subagent session, the time of the last activity and the status in words. Enter opens the chat editor of the entry. For a waiting session the focus goes to its first permission card (see [Tools that ask for permission](#tools-that-ask-for-permission)), or to the input box when only a question waits.

### Notifications

OpenCode shows a notification when

- a task finished: the session and all its subagents have been idle for a second and there is no result of a subagent waiting to be delivered. A task can take several turns of the parent, because a subagent's result starts a new one;
- a turn failed;
- a session needs you: a permission request, a question, or a review.

The text is the session title and the event, for example "Fix the build: needs your approval" or "Fix the build: finished". It never contains your prompt, the output of a tool or your answers. For a subagent the title is the parent's, with the subagent's name. **Open** opens the chat editor of the session, with the focus on its first permission card when one waits.

A notification appears only while the chat editor of the session is not visible (another tab is in front, or it is closed) or the VS Code window has no focus. A session that runs unattended (see [Running unattended](#running-unattended)) always notifies, but not for the requests it approves by itself; if OpenCode refuses such an approval, the request waits for you and notifies. A stopped task does not notify, and a task that failed notifies once, as failed. For each session one notification is sent per event, and while one of the same kind for a session is still pending no second one is added, for at most a minute and only while the request, question or review is still open; VS Code cannot withdraw a notification, so an older one stays until you close it. When more than three sessions need you at once, one notification "n sessions need you" with the button **Show Sessions** opens the Quick Pick. Only sessions of the workspace folder that are not archived notify. A task that was cut off because the OpenCode server ended is not reported as finished.

## Sessions and the TUI

The extension starts its own OpenCode server per window with its own session database. Sessions created here are not visible in an OpenCode TUI started separately; a TUI sees them only when it connects to this server.

- The server starts the first time you use OpenCode in a window (for example when you open the Sessions view), not when VS Code starts, and it ends with the window.
- It runs in the first folder of the workspace; in a window without a folder it runs in your home directory.
- Each workspace has its own database, so sessions of one workspace do not show in another.

## Known pitfalls

- **Workspace Trust:** OpenCode starts only in a trusted workspace. In Restricted Mode nothing runs, and the chat editor cannot send; see [Workspace Trust](#workspace-trust).
- **Long folder paths on Windows:** OpenCode does not start in a folder whose path has more than 258 characters (Windows allows 260 for a path, and the working directory of a process needs two of them). The extension says so with the length and the limit; see [The workspace path is too long (Windows)](#the-workspace-path-is-too-long-windows).
- **Files outside the folder:** OpenCode runs in the first folder of the workspace. In a DevContainer it sees only what is in the container: files on your local machine that are not mounted into the container do not exist for it, and neither do other folders of a multi-root workspace unless you name their full path.
- **One message at a time:** while a session works on an answer, a new message cannot be sent yet; it stays in the input box. Stop the session or wait for the answer. Subagents that still work in the background do not block it.
- **Questions of subagents:** with OpenCode 2.4.x only the primary agents (Build, Plan) can ask you questions by default. A subagent cannot, unless your configuration allows the `question` action, for example `{ "action": "question", "resource": "*", "effect": "allow" }` in `permissions`.
- **Thinking without text:** current Claude models (Anthropic) think by default but do not share the thinking text, so the chat editor shows only "Thought" with its duration. To see a summary of the thinking, set the `thinking` option of the model in your `opencode.json` to `{"type": "adaptive", "display": "summarized"}`, with the model ID in place of `<model>`:

  ```json
  {
    "provider": {
      "anthropic": {
        "models": {
          "<model>": {
            "options": { "thinking": { "type": "adaptive", "display": "summarized" } }
          }
        }
      }
    }
  }
  ```

  Tested with OpenCode 2.4.3 and Claude Sonnet 5.5, which rejects `{"type": "enabled", ...}`.

## Troubleshooting

### The Sessions view says it cannot start or has nothing to show

The Sessions view shows one of these messages instead of the list. Each has buttons that fix it.

| The view says | What it means | What to do |
| --- | --- | --- |
| **OpenCode needs a trusted workspace** | The workspace is in Restricted Mode, so no server starts. | **Manage Workspace Trust**, then trust the workspace. The server starts without a reload, see [Workspace Trust](#workspace-trust). |
| **OpenCode was not found** | No `opencode` on the `PATH` of VS Code, or not at the path you set. | **Open install guide**, **Set path** or **Retry**, see [OpenCode was not found or is too old](#opencode-was-not-found-or-is-too-old). |
| **The installed OpenCode is older than the supported minimum** | The version is below the minimum in [Supported versions](#supported-versions). | Update OpenCode, or **Set path** to a newer one, then **Retry**. |
| **OpenCode could not be used** | OpenCode exists, but its version could not be read (`--version` failed, timed out or printed no version), or its path contains `%` or `"` on Windows. The message above the list says which. | Fix the problem named there, or **Set path** to a working OpenCode, then **Retry**. |
| **OpenCode does not answer** | The server stopped, crashed, did not start, or the connection to it was lost. The line above says why, if it failed. | **Retry**, or **Show log** and see [OpenCode stopped unexpectedly](#opencode-stopped-unexpectedly) and [Connection status](#connection-status). |
| **Connecting to OpenCode...** | The server is starting, or the extension is checking the model providers. | Wait a few seconds. If it stays, see [Connection status](#connection-status). |
| **No model provider is set up in OpenCode** | The server runs, but OpenCode lists no model of a provider that is set up: none has a key in an environment variable or a login, none is enabled in your OpenCode configuration, and the free built-in provider is off. This is only a hint: nothing is blocked, and you can still create sessions and send messages; OpenCode reports an error if a turn cannot run. | **How to set one up** opens [Provider login](#provider-login); **Log in** opens a terminal with `opencode auth login` for this server. The view updates when the login is saved. |
| **No sessions yet** | All is well; the workspace has no session. | **Start a session**, or **+** in the title bar. |
| **No folder is open** (above the list) | The window has no folder; the server runs in your home directory. | Open a folder if you want sessions tied to a project. |

### An answer failed

The error block in the chat editor names the cause. What to do:

| Cause | What to do |
| --- | --- |
| **Authentication with the provider failed** | The API key or login is wrong or expired. Fix it (see [Provider login](#provider-login)), then **Retry**. |
| **Rate limit reached** | Wait a moment, then **Retry**. OpenCode often retries by itself first ("Retrying in N s"). |
| **Quota exceeded** | Your plan with the provider, or the free tier, has no credit left, or a usage or budget limit is reached; OpenCode's message below says which. Top it up, wait for the limit to reset, or switch the model, then **Retry**. |
| **Network failure or timeout** | Check the network (in a DevContainer: the network of the container), then **Retry**. |
| **The provider blocked the answer (content filter)** | The provider's content filter stopped the answer, often partway: the block then adds "The answer above is incomplete." and the text above it is what arrived before. **Retry** usually gets the same result, because the same request meets the same filter. Rephrase the request instead, for example without asking for well-known text word for word, or try another model. |
| **Context window exceeded; compaction suggested** | The session is too long for the model. **Compact and retry**, or start a new session. |
| **OpenCode reported an error** | Any other error; its type follows the colon, and OpenCode's message is below. **OpenCode: Show Server Log** may say more. |

- **"The answer above is incomplete."** in an error block: the provider stopped the answer partway (for example by its content filter), so the text above the block is only what arrived before. It is not shown for an error before any output.
- **"The message was not sent. OpenCode reported: ..."** below the input box: OpenCode refused the message, for example because the session was busy. The text stays in the input box; send it again.
- **"The session was not stopped. OpenCode reported: ..."**: the Stop did not reach OpenCode, for example because the connection dropped. Choose **Stop** again once connected.
- A stopped answer shows **Cancelled**, not an error.

### Log channels

- **OpenCode: Show Log** opens the "OpenCode" output channel: what the extension does, at the log level of VS Code (**Developer: Set Log Level...**). Prompts, answers, file contents, the server password and credentials are never written to it.
- **OpenCode: Show Server Log** opens the "OpenCode Server" output channel: the log of the OpenCode server. Its detail follows the same log level (Trace and Debug log at OpenCode's `DEBUG`); a change applies at the next server start.

### Which version runs

To report a problem, run **OpenCode: Show Version** and choose **Copy**: it copies a line like `OpenCode extension 0.1.0 (build c593eff) · OpenCode server 2.4.3 · VS Code 1.95.0` for your report.

- **(build c593eff)**: a test build from CI, made of that commit; its `.vsix` is the artifact `vsix-c593eff`. For a pull request it is the PR head commit, built merged with `main` as it was at the time of the build. A release has no build part.
- **OpenCode server not started**: no server has started in this window yet. **(not running)** after the server version: the version OpenCode reported when it was last checked; the server does not run now.
- After installing another `.vsix`, reload the window (**Developer: Reload Window**). Until then the window runs the build from before, and Show Version and the first line of the "OpenCode" log name that one.

### OpenCode was not found or is too old

The error offers three actions: **Open install guide** (this page), **Set path** (opens the `opencode.binaryPath` setting) and **Retry**. Install or update OpenCode, or point the setting at the binary, then choose **Retry** or run **OpenCode: Retry Starting the Server**.

### Version warning

"OpenCode X is newer than the tested range" appears once per version. The server runs anyway; if something does not work, install a tested version (see [Supported versions](#supported-versions)).

### OpenCode stopped unexpectedly

When the server exits on its own, the extension restarts it after 1 s, then 5 s, then 15 s. After three crashes within 2 minutes it stops trying and offers **Restart** and **Show log**; the server log shows why it exited.

### OpenCode did not start within 15 s

The error shows the last lines of the server log. Check the OpenCode configuration and the server log, then choose **Retry**.

### The workspace path is too long (Windows)

The message reads "The workspace path is N characters long, but Windows starts OpenCode in a folder of at most 258 characters (MAX_PATH)". Windows does not start a process in a working directory that long, and the setting for long paths (`LongPathsEnabled`) does not lift this. Move or clone the project to a shorter path, for example `C:\src\project`, and open that folder. The limit counts the whole path of the folder OpenCode runs in (the first folder of the workspace), with the drive and every parent folder. Linux, macOS, DevContainers, WSL and Remote-SSH have no such limit.

### Connection status

The Status Bar item on the left shows whether the extension is connected to the OpenCode server of this window. Its tooltip names the state and the OpenCode version.

| Item | Meaning |
| --- | --- |
| the icon and the counts of your sessions | Connected, see [Status Bar and notifications](#status-bar-and-notifications). |
| **connecting** | The server is starting or restarting, or the connection to it dropped and is being re-established. |
| **disconnected** | No server runs yet (it starts when you first use OpenCode in the window), it was stopped, or the connection did not come back within 30 s. The extension keeps trying every 8 s. |
| **error** | The server did not start. The tooltip says why. The item has the red error background. |
| **restricted** | The workspace is in Restricted Mode, so no server starts. This is your choice, not a failure, so the item has no error colour. The tooltip has a **Manage Workspace Trust** link. |

- **Retry:** the tooltip of a disconnected or failed server has a **Retry** link, and **OpenCode: Retry Starting the Server** does the same: it starts the server if it is not running and otherwise tries to reconnect at once.
- **What a reconnect keeps:** after every reconnect the extension reads the sessions, permission requests and questions from the server again, so changes made meanwhile (in another client, or a turn that finished) show up, and requests that were answered elsewhere disappear. Answer text that was being written when the connection dropped is shown only from the point where the connection came back, and in full once the answer part is finished, because the extension cannot know what it missed. If the server itself stopped while an answer was being written, that text is kept and marked as incomplete until the session gets a new message, because OpenCode saves an answer part only when it is finished.
- The sessions are saved by the server, so they are the same after a restart of the server.

### Workspace Trust

OpenCode runs an agent that can read and change files and run commands, so it starts only in trusted workspaces. In Restricted Mode the extension starts nothing and offers **Manage Workspace Trust**. Once you trust the workspace, the next use starts the server without a reload.

## Removing the extension

Uninstalling ends the server with the window. The extension never changes your OpenCode configuration. It keeps these files in the extension storage of VS Code:

- per workspace: `opencode/opencode.db`, the sessions and the logins made with **OpenCode: Log In to a Model Provider**;
- for windows without a folder: `opencode/no-workspace.db` in the global extension storage.
