# UI elements

Every part of the extension's UI has a stable ID, so tests, bug reports and the docs can name it. This catalog lists them by area. `tests/webview/ui-elements.test.tsx` keeps it in sync with the code.

## Rules

- **IDs name what an element is, never its state.** Format: dotted, kebab-case segments, `area.element` (`chat.header`, `chat.assistant-message`). Different kinds of elements, and separate elements, get different IDs.
- **IDs are stable.** Renaming an ID, or a state of one, is a breaking change. A new element gets a new ID.
- **State goes into `data-oc-state`.** The allowed values per ID are listed below and in `ELEMENT_STATES` (`src/webview/elements.ts`). No state means no attribute, never a value like "none" or "inactive".
- **The chat editor webview** sets `data-oc-id` on every element it renders, and `data-oc-state` where the element has a state, only through `elementProps` in `src/webview/elements.ts`.
- **What VS Code renders** (view container, Sessions view, Status Bar item, commands, settings, notifications, context keys, the chat editor tab) is in the catalog only, with no attribute. Its IDs reuse the existing keys: `command.<command ID>`, `setting.<setting key>`, `view.<view ID>`, `welcome.<welcome key>`, `context.<context key>`.
- **Tests** query by role first (accessibility), then by `data-oc-id` and `data-oc-state` where a role does not identify the element. They never select by class.

### CSS classes

- Classes are for styling only, prefixed `oc-` (`oc-message`, `oc-button`). They are free to rename and not part of this catalog.
- A class never names a state: a state is styled with `[data-oc-state="…"]`. CSS does not select on `data-oc-id`; that attribute is for tests and this catalog.
- Exceptions: the icon font's own classes `codicon codicon-*` (including `codicon-modifier-spin`), and the classes VS Code puts on `body` (`vscode-light`, `vscode-reduce-motion`, ...).

## Chat editor (webview)

The page of a chat editor (SPEC-CHAT-02). Elements are listed from top to bottom.

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.app` | Chat editor | the whole page | header, history and input box in a grid | – |
| `chat.header` | Header | top, fixed | session, status, folder and connection | – |
| `chat.header-line` | Header line | header, first line | title and status side by side | – |
| `chat.title` | Session title | header line | the session title (level 1 heading) | – |
| `chat.status` | Session status | header line, right | the display status (SPEC-API-06) | `idle`, `working`, `waiting-permission`, `waiting-answer`, `waiting-review`, `done`, `cancelled`, `interrupted`, `error` |
| `chat.status-icon` | Status icon | session status | the codicon of the status (SPEC-SES-01) | – |
| `chat.status-text` | Status text | session status | the status in words | – |
| `chat.folder` | Folder | header, multi-root workspaces only | the folder in use (SPEC-INST-12) | – |
| `chat.connection` | Connection state | header, when not connected | the connection state (SPEC-API-04) | `connecting`, `disconnected`, `error` |
| `chat.connection-text` | Connection text | connection state | the state in words | – |
| `chat.retry` | Retry | connection state | runs `opencode.instance.retry` | – |
| `chat.loading` | Loading notice | instead of the history | the session is not known yet | – |
| `chat.history` | History | middle, scrolls | the messages (`role="log"`) | – |
| `chat.history-empty` | Empty history | history | "No messages yet." | – |
| `chat.user-message` | User message | history | one message of the user (`article`) | – |
| `chat.assistant-message` | Assistant message | history | one step of the agent (`article`) | `streaming`, `complete`, `incomplete` |
| `chat.message-heading` | Message heading | top of a message | "You" or "OpenCode" (level 2 heading) | – |
| `chat.user-text` | User text | user message | the text the user sent | – |
| `chat.text-part` | Text part | assistant message | answer text | `streaming`, `done`, `incomplete` |
| `chat.reasoning-part` | Reasoning part | assistant message | the agent's reasoning | `streaming`, `done`, `incomplete` |
| `chat.reasoning-label` | Reasoning label | reasoning part | "Thinking" | – |
| `chat.reasoning-text` | Reasoning text | reasoning part | the reasoning text | – |
| `chat.tool-part` | Tool call | assistant message | a tool call | `streaming`, `running`, `completed`, `error` |
| `chat.tool-icon` | Tool icon | tool call | the tools codicon | – |
| `chat.tool-name` | Tool name | tool call | "Tool: name" | – |
| `chat.unknown-part` | Unknown part | assistant message | a part the editor cannot show yet | – |
| `chat.input-area` | Input area | bottom, fixed | holds the input box | – |
| `chat.input` | Input box | input area | the draft (SPEC-CHAT-06) | – |
| `chat.deleted-notice` | Deleted notice | instead of history and input | "This session was deleted." | – |
| `chat.deleted-text` | Deleted text | deleted notice | the notice in words | – |
| `chat.close` | Close | deleted notice | runs `opencode.chat.close` | – |

## Chat editor tab

Rendered by VS Code (SPEC-CHAT-01).

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `editor.opencode.chat` | Chat editor tab | editor area | one session per tab (view type `opencode.chat`); title cut at 40 characters; icon by status, the OpenCode icon while the session is not known or deleted | `idle`, `working`, `waiting-permission`, `waiting-answer`, `waiting-review`, `done`, `cancelled`, `interrupted`, `error` |

## View container and Sessions view

Rendered by VS Code (SPEC-SES-01).

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `view-container.opencode` | OpenCode | Activity Bar | opens the Sessions view | – |
| `view.opencode.sessions` | Sessions | OpenCode view container | the sessions of the workspace folder | – |
| `sessions.row` | Session row | Sessions view | one root session; a click opens its chat editor | `idle`, `working`, `waiting-permission`, `waiting-answer`, `waiting-review`, `done`, `cancelled`, `interrupted`, `error` |
| `sessions.message` | View message | above the rows | a failure reason, a missing provider, or "no folder is open" | – |

### Welcome content

Shown while the Sessions view has no rows; chosen by the context key `opencode.sessions.welcome`.

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `welcome.untrusted` | Untrusted workspace | Sessions view | explains Workspace Trust, offers Manage Workspace Trust | – |
| `welcome.notFound` | OpenCode not found | Sessions view | install guide, set path, retry | – |
| `welcome.tooOld` | OpenCode too old | Sessions view | install guide, set path, retry | – |
| `welcome.unusable` | OpenCode unusable | Sessions view | install guide, set path, retry | – |
| `welcome.disconnected` | Disconnected | Sessions view | retry, show log | – |
| `welcome.connecting` | Connecting | Sessions view | waits for the server | – |
| `welcome.noProvider` | No provider | Sessions view | provider login guide, log in | – |
| `welcome.empty` | No sessions | Sessions view | start a session | – |

## Status Bar

Rendered by VS Code (SPEC-SES-03).

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `statusbar.item` | OpenCode status | Status Bar, left | the connection state; the tooltip has the version and Retry | `connected`, `connecting`, `disconnected`, `error` |

## Commands

Rendered by VS Code: Command Palette, menus and buttons (SPEC-SES-06).

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `command.opencode.showVersion` | OpenCode: Show Version | Command Palette | shows the extension version | – |
| `command.opencode.logs.show` | OpenCode: Show Log | Command Palette, welcome content | opens the "OpenCode" log | – |
| `command.opencode.logs.showServer` | OpenCode: Show Server Log | Command Palette | opens the "OpenCode Server" log | – |
| `command.opencode.instance.retry` | OpenCode: Retry Starting the Server | Command Palette, Status Bar tooltip, welcome content, chat editor header | starts or reconnects the server | – |
| `command.opencode.auth.login` | OpenCode: Log In to a Model Provider | Command Palette, welcome content | opens the login terminal | – |
| `command.opencode.session.new` | OpenCode: New Session | Command Palette, Sessions view title bar, welcome content | creates a session and opens its chat editor | – |
| `command.opencode.session.open` | OpenCode: Open Session | Command Palette, Sessions view row | opens the chat editor of a session | – |
| `command.opencode.guide.open` | OpenCode: Open User Guide | welcome content only | opens a section of the user guide | – |
| `command.opencode.chat.close` | OpenCode: Close Chat Editor | Command Palette in a chat editor, deleted notice | closes a chat editor | – |

## Settings

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `setting.opencode.binaryPath` | OpenCode: Binary Path | user or remote settings | the `opencode` program to run | – |

## Context keys

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `context.opencode.sessions.welcome` | Sessions welcome | `when` clauses of the welcome content | which welcome content shows | `untrusted`, `notFound`, `tooOld`, `unusable`, `disconnected`, `connecting`, `noProvider`, `empty`, `none` |

## Notifications

Rendered by VS Code.

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `notification.instance-failure` | Server failure | error notification | why the server did not start or stopped, with its fix actions | – |
| `notification.newer-version` | Newer OpenCode | warning notification, once per version | the version is above the tested range | – |
| `notification.untrusted` | Untrusted workspace | information notification | a command needs a trusted workspace; Manage Workspace Trust | – |
| `notification.session-create-failed` | Session not created | error notification | OpenCode's error type and message | – |
| `notification.no-sessions` | No sessions | information notification | Open Session found no session | – |
| `notification.version` | Version | information notification | Show Version | – |
