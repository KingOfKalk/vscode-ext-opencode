# UI elements

Every part of the extension's UI has a stable ID, so tests, bug reports and the docs can name it. This catalog lists them by area. `tests/webview/ui-elements.test.tsx` keeps it in sync with the code.

## Rules

- **IDs name what an element is, never its state.** Format: dotted, kebab-case segments, `area.element` (`chat.header`, `chat.assistant-message`). Different kinds of elements, and separate elements, get different IDs.
- **IDs are stable.** Renaming an ID, or a state of one, is a breaking change. A new element gets a new ID.
- **State goes into `data-oc-state`.** The allowed values per ID are listed below and in `ELEMENT_STATES` (`src/webview/elements.ts`). No state means no attribute, never a value like "none" or "inactive".
- **The chat editor webview** sets `data-oc-id` on every element it renders, and `data-oc-state` where the element has a state, only through `elementProps` in `src/webview/elements.ts`.
- **What VS Code renders** (view container, Sessions view, Status Bar item, commands, settings, notifications, context keys, the chat editor tab) is in the catalog only, with no attribute. Its IDs reuse the existing keys: `command.<command ID>`, `setting.<setting key>`, `view.<view ID>`, `welcome.<welcome key>`, `context.<context key>`.
- **Tests** query by role first (accessibility), then by `data-oc-id` and `data-oc-state` where a role does not identify the element. They never select by class, except the `hljs-*` token classes below, which show that code is highlighted (SPEC-CHAT-03 AC-1).

### CSS classes

- Classes are for styling only, prefixed `oc-` (`oc-message`, `oc-button`). They are free to rename and not part of this catalog.
- A class never names a state: a state is styled with `[data-oc-state="…"]`. CSS does not select on `data-oc-id`; that attribute is for tests and this catalog.
- Exceptions: the icon font's own classes `codicon codicon-*` (including `codicon-modifier-spin`), the classes VS Code puts on `body` (`vscode-light`, `vscode-reduce-motion`, ...), and the token classes of highlight.js (`hljs-keyword`, `hljs-string`, ...), on `chat.code-token` elements only.

## Chat editor (webview)

The page of a chat editor (SPEC-CHAT-02). Elements are listed from top to bottom.

The pictures in this chapter are made by `npm run docs:ui` from the E2E fixtures (Dark Modern), never by hand; they live in [`docs/ui/`](ui/), and the manifest there lists the IDs each image shows. A box is drawn round every element with a `data-oc-id`, labelled with its ID without `chat.`, plus `[state]` for its `data-oc-state`; boxes of one depth share a colour. Equal elements of one parent get one label with `×N` and a box each. An element without a box in the picture (visually hidden, empty, or off screen like the spacers of a long history) is listed under it. CI fails if an ID below is in no picture.

### Page

The parts of the page: header, history, pending area and input box. Open permission requests and a question are shown.

![The chat editor with its header, history, pending area and input box, each part boxed and labelled](ui/overview.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.app` | Chat editor | the whole page | header, history and input box in a grid | – |

### Header

Session title, status, model, agent, folder (multi-root workspaces), the warning of saved edit approvals (review mode "per change"), the connection line and the todo line.

![The header with a folder, a working status, model and agent, and a connection line with Retry](ui/header.png)

![The header of a session in review mode Per change, run unattended, with the warning of saved edit approvals and its Show and Remove](ui/saved-edits.png)

![The todo line under the header, open: two of seven items done, one in progress, one cancelled, one more item; below, a todowrite row with the items its call added, changed and removed](ui/todo.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.header` | Header | top, fixed | session, status, model and agent, folder and connection | – |
| `chat.header-line` | Header line | header, first line | title on the left; status, model and agent on the right | – |
| `chat.title` | Session title | header line | the session title (level 1 heading) | – |
| `chat.status` | Session status | header line, after the title | the display status (SPEC-API-06) | `idle`, `working`, `waiting-permission`, `waiting-answer`, `waiting-review`, `done`, `cancelled`, `interrupted`, `error` |
| `chat.status-icon` | Status icon | session status | the codicon of the status (SPEC-SES-01) | – |
| `chat.status-text` | Status text | session status | the status in words | – |
| `chat.unattended-badge` | Unattended badge | header line, after the status, while the session runs unattended | "Unattended" in the warning colour; its tooltip says that every permission request is approved once, automatically (SPEC-PERM-04, FR-PERM-07). Shown in [the approval mode picture](#approval-mode) | – |
| `chat.unattended-icon` | Unattended icon | unattended badge | the closed eye (`eye-closed`), hidden from screen readers | – |
| `chat.model-agent` | Model and agent | header line, right, when one of them is known | "provider · model · agent" of the session (SPEC-CFG-07, #202), "Anthropic · Claude Sonnet 5.5 · Build": the session's selection, else what its latest answer used; shrinks before the title; the "·" is drawn by the style sheet, a screen reader reads "Provider …, Model …, Agent …"; the model and the agent are buttons that open the pickers when the host sends them, else plain text | – |
| `chat.provider` | Provider | model and agent, before the model | the provider of the model as the catalog names it (`ViewSession.provider`), plain text; none while the catalog does not list the model | – |
| `chat.provider-label` | Provider label | provider, for screen readers only | "Provider" | – |
| `chat.model` | Model | model and agent | the model as it reads (`ViewSession.modelLabel`: the catalog's name, the variant in brackets unless it is `default`; the ID where the catalog does not know it). A button that opens the model list of the toolbar (#204) when the host sends the pickers, else plain text; the whole text is its tooltip | – |
| `chat.model-label` | Model label | model, for screen readers only | "Model" | – |
| `chat.agent` | Agent | model and agent | the agent (`build`, `plan`, ...) with a capital first letter ("Build"), also one the lists do not show (another client switched to it). A button that opens the agent picker of the toolbar (`aria-haspopup="listbox"`) when the host sends the pickers, else plain text | – |
| `chat.agent-label` | Agent label | agent, for screen readers only | "Agent" | – |
| `chat.changes-button` | Changes | header line, before the session actions, while the loaded turns changed at least one file | "Changes (n)": opens or closes the session's changes panel (`opencode.review.showChanges`, SPEC-CHG-02 per session, #254); n counts the distinct files of the turns of the loaded history (a file of 5 turns once). At 480 px and less its icon only; the text stays its name and tooltip. `aria-expanded` says whether the panel is open. Shown in [the changes panel pictures](#changes-panel) | `expanded` |
| `chat.changes-button-icon` | Changes icon | Changes | the codicon `diff-multiple`, hidden from screen readers | – |
| `chat.changes-button-text` | Changes text | Changes | "Changes (n)"; hidden at 480 px and less | – |
| `chat.session-actions` | Session actions | header line, at the right edge, while the session is known | the `...` button (decision 7.1): runs `opencode.session.actions`, a Quick Pick of Rename, Compact, Saved approvals... and Delete for this session; "Saved approvals..." runs `opencode.approvals.show` for it, with or without a connection (SPEC-SES-02, SPEC-PERM-09); named "Session actions" | – |
| `chat.session-actions-icon` | Session actions icon | session actions | the ellipsis (`ellipsis`), hidden from screen readers | – |
| `chat.folder` | Folder | header, multi-root workspaces only | the folder in use (SPEC-INST-12) | – |
| `chat.connection` | Connection state | header, when not connected | the connection state (SPEC-API-04) | `connecting`, `disconnected`, `error`, `restricted` |
| `chat.connection-text` | Connection text | connection state | the state in words | – |
| `chat.retry` | Retry | connection state | runs `opencode.instance.retry` | – |
| `chat.saved-edit-warning` | Saved edit approvals warning | header, under the header line, while the session is in review mode "per change" and its project has saved approvals that allow edits (or their read failed) | "Saved edit approvals bypass review (n)" in the warning colour: OpenCode allows such edits without asking, so they never reach a review card (SPEC-PERM-06, #360); past the first 10,000 saved approvals "(n among the first 10000 saved approvals)"; a failed read says "Saved approvals could not be read; edits they allow are not held." without the buttons. The text wraps, the buttons wrap below it in a narrow editor; `role="status"`. Shown in the second picture of the header | `found`, `failed` |
| `chat.saved-edit-icon` | Warning icon | saved edit approvals warning, before its text | the warning sign (`warning`), hidden from screen readers | – |
| `chat.saved-edit-text` | Warning text | saved edit approvals warning | the icon and the warning in words | – |
| `chat.saved-edit-show` | Show | saved edit approvals warning, while found | runs `opencode.session.showSavedEditApprovals` for the chat's session: the list of the saved approvals that allow edits; tooltip "Show the saved approvals of this project that allow edits" | – |
| `chat.saved-edit-remove` | Remove | saved edit approvals warning, while at least one is found | runs `opencode.session.removeSavedEditApprovals` for the chat's session: a modal "Remove n saved edit approvals?", then one `DELETE` each, at most 4 at a time, and the outcome (SPEC-PERM-09) | – |
| `chat.todo` | Todo line | header, its last row, while the session's latest todo list has an item (SPEC-CHAT-13, FR-CHAT-16.1, #392) | the agent's todo list: the line and, open, the list below it, so the history moves down; never over the history. Escape in it closes the list and puts the focus on `chat.todo-button` | – |
| `chat.todo-button` | Todo button | todo line | the whole line, a disclosure: runs `opencode.chat.toggleTodo` (the list opens or closes); its name what it shows ("Todo 2/5 <item in progress>"), its tooltip "Show the todo list" or "Hide the todo list" | `expanded`: the list is open |
| `chat.todo-icon` | Todo icon | todo button, first | the codicon `checklist`, hidden from screen readers | – |
| `chat.todo-summary` | Todo count | todo button | "Todo 2/5": the completed items and all items of the list, also all done ("Todo 7/7") | – |
| `chat.todo-current` | Item in progress | todo button, after the count | " · " and the text of the first item in progress, cut with "…" at the end of the line; none without one | – |
| `chat.todo-chevron` | Todo chevron | todo button, at the right end | `chevron-down` closed, `chevron-up` open, hidden from screen readers | – |
| `chat.todo-list` | Todo list | todo line, below the button, while open | every item, at most 500 (the host cuts each text at 1,000 characters and shows bidi controls as escapes); at most 40 % of the window high, then it scrolls; focusable to scroll it with the keys; named "Todo list" | – |
| `chat.todo-item` | Todo item | todo list | the icon of its status, its status in words (hidden), its text; done and cancelled items in the description colour, cancelled ones struck through. A status the extension does not know shows as pending. Its state is `planned` for the status `pending` (a class `oc-pending` exists) | `planned`, `in-progress`, `completed`, `cancelled` |
| `chat.todo-item-icon` | Todo status icon | todo item, and a changed item of a `todowrite` row, first | `circle-large-outline` pending, `circle-large-filled` in progress, `pass` done, `circle-slash` cancelled; hidden from screen readers | – |
| `chat.todo-item-status` | Todo status | todo item, before its text | "Done: ", "In progress: ", "Pending: " or "Cancelled: " for screen readers only | – |
| `chat.todo-more` | More items | todo list, last | "N more items": the items past the first 500 | – |

### Subagent's chat editor

The chat editor of a subagent (SPEC-SUB-06, FR-SUB-02, -03, -07, #299): a line under the title that says whose it is, and an input box that is read-only while the subagent works. A subagent of a subagent shows the chain of its ancestors, the first name and the last two; the link opens the parent's chat editor. The parent is gone: its name is plain "(deleted)".

![A subagent three levels down that works: its line, the read-only input box with Queue, the add and slash buttons inert, Stop, a permission request to answer](ui/subagent.png)

![The header of an idle subagent whose parent is deleted](ui/subagent-orphan.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.parent` | Subagent line | header, under the title line, in a subagent's chat editor only (the host sends `parent` and the strings) | "Subagent explore of Fix the failing build"; its parts shrink and end in "…", never widen the page | – |
| `chat.parent-prefix` | Subagent name | subagent line, first | "Subagent <agent> of": the agent of the subagent, else its title, else its ID, cut at 200 characters | – |
| `chat.parent-ancestors` | Ancestors | subagent line, before the parent, from depth 2 | "<main> › … › <grandparent> › ": the names of the chain before the parent, at most three names in all with the parent, "…" for the ones left out; plain text | – |
| `chat.parent-link` | Parent link | subagent line, last | the parent's title, cut at 200 characters (its tooltip "Open <title>"): runs `opencode.session.openParent`, which opens the parent's chat editor; the host reads the parent from the store | – |
| `chat.parent-deleted` | Parent deleted | subagent line, last, when the store no longer holds the parent | "(deleted)", plain text | – |

### Loading

Until the session is known.

![The loading notice in place of the history](ui/loading.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.loading` | Loading notice | instead of the history | the session is not known yet | – |

### History

The messages. An empty session shows a notice; the history scrolls.

![An empty history](ui/empty-history.png)

![A turn that streams, with the timeline dots of its steps and the notice for older messages](ui/messages.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.history-area` | History area | middle | the history, and Jump to latest below it | – |
| `chat.history` | History | middle, scrolls | the messages (`role="log"`) | – |
| `chat.history-older` | Older messages notice | top of the history | "Loading older messages..." while an older page loads (SPEC-API-10) | – |
| `chat.history-empty` | Empty history | history | "No messages yet." | – |
| `chat.history-spacer-before` | Spacer above | history, before the rendered messages | stands in for the messages above that are not rendered (virtualizer) | – |
| `chat.user-message` | User message | history | one message of the user (`article`), its text in a box, its time (`chat.time`) in the first line below the box, right-aligned on the right text column | `reverted`: from the boundary of a staged revert on, dimmed with a dashed box (SPEC-CHG-07) |
| `chat.assistant-message` | Assistant message | history | one step of the agent (`article`): its parts, notes and error block as steps on a timeline on the edge column, their text on the text column, one line (2u) apart, tool calls in a row one unit (u) apart (SPEC-CHAT-04, the layout grid of SPEC-CHAT-17) | `streaming`, `complete`, `incomplete`, `reverted` |
| `chat.message-heading` | Message heading | top of a message, for screen readers only | "You" or "OpenCode", with ", reverted" after it in a reverted message (level 2 heading); visually hidden and not copied (`user-select: none`) | – |
| `chat.step-dot` | Step dot | first in each step of an assistant message: text, reasoning, tool call, unknown part, notes, error block | the state of the step on the timeline, by colour and shape; hidden from screen readers where the step says it in words, "Being written" (an image label) on an answer text that streams. An answer text with nothing to show yet is hidden with its dot. `thinking`: reasoning (a ring; it pulses while the reasoning streams, not with reduced motion); `done`: a tool call that ended (a `subagent` row: its child); `running`: a tool call or text that runs or streams, a subagent that works or waits for you (it pulses); `error`: a failed tool call or step (a diamond); `interrupted`: cut off, cancelled or stopped (a ring); none: an answer text that ended, an unknown part | `thinking`, `done`, `running`, `error`, `interrupted` |
| `chat.user-text` | User text | user message | the text the user sent | – |
| `chat.user-chips` | Sent chips | user message, below its text in the box, only when the message went with files, folders, lines or agents and the host sent the strings of the chips | a read-only list named "Context" (`role="list"`) of the chips the message was sent with, files first, then agents, at most 200, wrapping onto more rows; no remove button, no tab stop, nothing to act on (FR-CTX-05); dimmed with the message in a reverted one | – |
| `chat.user-chip` | Sent chip | sent chips, one per file, folder, lines or agent | one list item, read in words by `chat.user-chip-spoken`; the whole label as the tooltip of its visible label | – |
| `chat.user-chip-icon` | Sent chip icon | sent chip, first | the kind: `file`, `folder`, `list-selection` (lines) or `hubot` (a subagent); hidden from screen readers | – |
| `chat.user-chip-label` | Sent chip label | sent chip | the path relative to its workspace folder as it was when the message was shown (a folder ends with `/`, lines follow as `:3-10`), `@name` for a subagent; cut with "…" where the row is too narrow | – |
| `chat.user-chip-badge` | Sent chip badge | sent chip, after the label, only for a file or folder whose name says it may hold secrets (#196) | "sensitive", muted, as the badge of the input row; hidden from screen readers, the spoken words carry it | `sensitive` |
| `chat.user-chip-spoken` | Sent chip, spoken | sent chip, for screen readers only | the chip in words, as the remove button of the input row names it without "Remove" ("src/a.ts, lines 3 to 10", "subagent build"; ".env, sensitive"); the visible label is hidden from screen readers so a browse mode reads it once | – |
| `chat.revert` | Revert to before this message | user message, in the first line below the box, at its left | an icon button named "Revert to before this message": runs `opencode.session.revert` with the message (SPEC-CHG-07, FR-CHG-04). Shown while the pointer is over the message or the focus is in it; hidden by opacity only, so Tab reaches it. Inert while the session or a subagent works, with the tooltip "Stop the agent first to revert." (FR-CHG-20), while not connected, and while a revert is on its way | – |
| `chat.revert-icon` | Revert icon | Revert to before this message | the codicon `discard` | – |

The chips of a sent message (`chat.user-chips`, FR-CTX-05) close the box of its text; they are read-only:

![A sent message with its chips below the text: a file, lines, a folder, a file with a sensitive name and a subagent](ui/sent-chips.png)

### Answer text

The Markdown elements of an answer. One label stands for equal elements of one parent (`×N`).

![An answer with every Markdown element, boxed and labelled](ui/answer-text.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.text-part` | Text part | assistant message | answer text | `streaming`, `done`, `incomplete` |
| `chat.part-gap` | Gap marker | first line of a text or reasoning, start of a tool input | "…": its beginning was missed (SPEC-API-09); goes when the part ends | – |
| `chat.md-paragraph` | Paragraph | text or reasoning | a Markdown paragraph | – |
| `chat.md-heading` | Heading | text or reasoning | a Markdown heading, levels 3 to 6 (below the message heading) | – |
| `chat.md-bullet-list` | Bullet list | text or reasoning | a list | – |
| `chat.md-ordered-list` | Numbered list | text or reasoning | a numbered list | – |
| `chat.md-list-item` | List item | list | one item | – |
| `chat.md-task-checkbox` | Task checkbox | list item | a GFM task, read-only | – |
| `chat.md-blockquote` | Quote | text or reasoning | a block quote | – |
| `chat.md-table` | Table | text or reasoning | a GFM table | – |
| `chat.md-table-head` | Table head | table | the header row | – |
| `chat.md-table-body` | Table body | table | the other rows | – |
| `chat.md-table-row` | Table row | table head or body | one row | – |
| `chat.md-table-header` | Header cell | table row | a column heading | – |
| `chat.md-table-cell` | Cell | table row | one cell | – |
| `chat.md-rule` | Rule | text or reasoning | a thematic break | – |
| `chat.md-strong` | Bold | text | strong emphasis | – |
| `chat.md-emphasis` | Italic | text | emphasis | – |
| `chat.md-strikethrough` | Strikethrough | text | GFM strikethrough | – |
| `chat.md-link` | Link | text | an http(s) link, or the http(s) URL of an image; a click opens it through the host (SPEC-CHAT-11). Other URLs are plain text | – |
| `chat.file-link` | File link | text, inline code, a Markdown link to a path | a path (`src/a.ts`, `src/a.ts:42:7`, `src/a.ts#L42`) the host found to be a file in a workspace folder; a click or Enter opens it beside the chat editor at that line, after the host checked it again: runs `opencode.chat.openFile` (SPEC-CHAT-12). Any other path is plain text | – |
| `chat.md-inline-code` | Inline code | text | code in a line | – |
| `chat.md-line-break` | Line break | text | a hard line break | – |

### Code block

A code block with line numbers. Copy shows while the pointer is over the block; here it was just clicked (`copied`). The code tokens (`chat.code-token`, one per highlighted word) get no box.

![A code block with Copy clicked](ui/answer-code.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.code-block` | Code block | text or reasoning | a fenced or indented code block (SPEC-CHAT-03) | – |
| `chat.code-header` | Code block header | top of a code block | language, "Copied" and Copy | – |
| `chat.code-language` | Language | code block header | the language of the fence, else "Text" | – |
| `chat.copy-status` | Copied | code block header, left of Copy | a polite live region (`role="status"`): "Copied" for 2 s after a click on Copy, else empty | – |
| `chat.copy-code` | Copy | code block header | an icon button named "Copy code": runs `opencode.chat.copyCode` with exactly the code. Shown while the pointer is over the code block or the button has the focus; hidden by opacity only, so Tab reaches it. `copied`: for 2 s after a click, with a green check mark; each code block has its own | `copied` |
| `chat.copy-icon` | Copy icon | Copy | the codicon `copy`, `check` while copied, green: `--vscode-testing-iconPassed` (light themes: `--vscode-gitDecoration-untrackedResourceForeground`, 3:1 on a code block) | – |
| `chat.code-body` | Code body | code block | the line numbers and the code side by side | – |
| `chat.code-gutter` | Line numbers | code body, left of the code | the numbers of the code's lines, right-aligned, `aria-hidden` and `user-select: none` so that no copy of the code holds them (issue #69); outside the scrolling code, so they stay in place | – |
| `chat.code` | Code | code body | the code (`pre`; scrolls sideways) | – |
| `chat.code-text` | Code text | code | the code (`code`) | – |
| `chat.code-token` | Code token | code text | a highlighted token, with its `hljs-*` classes | – |

### Diagram

A Mermaid diagram (SPEC-CHAT-10): a fenced block with the language `mermaid`, drawn in the theme's colours; below it one still being written, and one Mermaid could not parse.

![A drawn diagram, one still being written and an invalid one](ui/answer-diagram.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.diagram` | Diagram | text or reasoning | the block of a `mermaid` fence: the header, a notice, and the drawn diagram or its source. `writing`: the fence is still open; `rendering`: closed, not drawn yet (drawn when it comes into view), its source shows; `rendered`: drawn; `invalid`: Mermaid could not parse it; `too-large`: over the limits (50,000 characters, 2,000 statements, 400 nodes and edges of any type, a Gantt chart's date format over 64 characters or over 100 entries of `excludes` and `includes` or its axis over 1,000 ticks, a render still on its way after 20 s) | `writing`, `rendering`, `rendered`, `invalid`, `too-large` |
| `chat.diagram-header` | Diagram header | top of a diagram | the language, "Copied", Copy source and Show source | – |
| `chat.diagram-language` | Language | diagram header | "Mermaid" | – |
| `chat.diagram-copy` | Copy source | diagram header | an icon button named "Copy source": runs `opencode.chat.copyCode` with exactly the fenced content. Shown as Copy of a code block (`chat.copy-code`), with "Copied" (`chat.copy-status`) and the check mark (`chat.copy-icon`) | `copied` |
| `chat.diagram-toggle` | Show source | diagram header, drawn diagrams only | an icon button named "Show source", a toggle (`aria-pressed`): runs `opencode.chat.toggleDiagramSource`; pressed, the source shows instead of the diagram | `pressed` |
| `chat.diagram-toggle-icon` | Show source icon | Show source | the codicon `code` | – |
| `chat.diagram-notice` | Diagram notice | below the header; under the drawing of a Gantt chart with `excludes` or of a diagram with settings of its own | "Diagram is still being written.", "Diagram could not be rendered: <message>" (the parser's message as text, cut after 500 characters) or "This diagram is too large to draw."; under a drawn Gantt chart with `excludes`, "Excluded days (excludes) are not shown."; under a drawn diagram with a `%%{init}%%` (or `%%{initialize}%%`, `%%{wrap}%%`) directive or a front matter `config`, "Diagram settings (init) are ignored." (neither with Show source) | – |
| `chat.diagram-svg` | Drawn diagram | diagram | the SVG, cleaned before it is placed (no script, no `on*`, no link out of it, no CSS or ID that reaches outside it), an image (`role="img"`) named by the diagram's `accTitle` and `accDescr`, else "Diagram". As wide as drawn up to the answer's width, then it scrolls sideways; as high as drawn, rounded up to the grid unit | – |
| `chat.diagram-source` | Diagram source | diagram | the source (`pre`; scrolls sideways): while the fence is open, until it is drawn, when it is invalid or too large, and while Show source is pressed | – |

### Thinking

The agent's reasoning: a button with text, a plain row without. Both are closed from the start, also while the agent thinks; while it does, the row counts the seconds ("Thinking… 12 s") and its dot pulses (issue 476).

![Reasoning with text, one open and one that streams, and a Thinking row without text](ui/reasoning.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.reasoning-part` | Reasoning part | assistant message | the agent's reasoning | `streaming`, `done`, `incomplete` |
| `chat.reasoning-label` | Reasoning label | reasoning part with text | the heading (level 3) that holds the Thinking button | – |
| `chat.reasoning-row` | Reasoning row | reasoning part without text | a plain row instead of the button, nothing to open: "Thinking… 12 s" (the counter, `chat.reasoning-clock`) while it streams, then "Thought" with its duration and time at the right end ("Thought … 4 s · 09:41 AM") | – |
| `chat.reasoning-toggle` | Thinking button | reasoning label | expands or collapses the reasoning: runs `opencode.chat.toggleBlock`; collapsed from the start, while the step runs and after it, and what the user chose stays. "Thinking… 12 s" (the counter, `chat.reasoning-clock`) while it streams, then "Thought"; its duration and time are at the right end (`chat.row-meta`) | `expanded` |
| `chat.reasoning-clock` | Thinking counter | Thinking button, Thinking row | "Thinking… 12 s", drawn from its `data-text` by the style sheet (no text node, so it is not copied): the seconds since the part started, once a second, only while the part streams and the page is visible (also with reduced motion); hidden from screen readers (`aria-hidden`): the toggle has a stable `aria-label` ("Thinking…, 09:41 AM") and the plain row `chat.reasoning-name` instead | – |
| `chat.reasoning-name` | Thinking name for screen readers | Thinking row | "Thinking…", visually hidden and not copied (`user-select: none`), in front of the counter and the time while a part without text streams; the button of a part with text has its `aria-label` instead | – |
| `chat.disclosure-icon` | Disclosure chevron | Thinking, tool and unknown part buttons | points right when collapsed, down when expanded | – |
| `chat.reasoning-text` | Reasoning text | reasoning part | the reasoning text | – |

### Tool calls

Closed calls in each state, calls open, file links in a tool row and in text (SPEC-CHAT-12), subagent rows, a long run of calls (30; the picture ends after the first rows, the label counts all of them), and the questions of a `question` call with their answers.

![Tool calls closed, in the states streaming, running, waiting, done, failed and interrupted](ui/tools.png)

![Three tool calls open; the output is cut to 7 lines in this picture only](ui/tools-open.png)

![A tool row and text with file links; the tool row's link has the focus, a missing file is text](ui/file-links.png)

![Subagent rows in the states of their child](ui/subagents.png)

![The first rows of 30 tool calls in one answer](ui/tools-many.png)

![Answered questions of a `question` call, one unanswered](ui/form-answered.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.tool-part` | Tool call | assistant message | one block per tool call (SPEC-CHAT-04); unknown tools too (SPEC-API-08). The state is the call's own, also in a `subagent` row (its call ends at once); `waiting` while a permission request of the call is pending (#94) | `streaming`, `running`, `waiting`, `completed`, `error`, `interrupted` |
| `chat.tool-toggle` | Tool button | tool call | icon, name and target; its name is the whole state of the call (name, target, lines changed, status, duration, time); expands or collapses the call: runs `opencode.chat.toggleBlock`. The end of the row (status, duration, time) is beside it, not inside (`chat.row-meta`, issue 275) | `expanded` |
| `chat.tool-icon` | Tool icon | tool button | the codicon of the tool | – |
| `chat.tool-name` | Tool name | tool button | the name of the tool | – |
| `chat.tool-target` | Tool target | tool button | what the call works on (SPEC-CHAT-04) | – |
| `chat.tool-status` | Tool status | end of the tool button row | the status in words. In a `subagent` row whose child session is known, the child's (SPEC-SUB-02): "Working..." while it works, "Waiting for you" while it waits for a permission, an answer or a review, then "Done", "Failed", "Cancelled" (stopped) or "Interrupted" (the server ended); the state says which. Another row has the state `waiting` ("Waiting for you") while a permission request of its call is pending, else none | `working`, `waiting`, `done`, `failed`, `cancelled`, `interrupted` |
| `chat.tool-status-icon` | Tool status icon | tool status | spinner, check, error or slashed circle; a bell while a subagent, or a call with a pending permission request, waits for you | – |
| `chat.tool-duration` | Duration | end of the tool button row | how long the call took, once it ended; in a `subagent` row with its child's status, how long the child ran, once it ended | – |
| `chat.tool-row` | Tool row | tool call | the tool button, then the file link or the "Show in changed files" button if the call has one (a link cannot be inside the button), then the end of the row (`chat.row-meta`), side by side; the end of the row is on the right text column with or without the icon (issue 275) | – |
| `chat.tool-file-link` | Tool file link | tool row, between the tool button and the end of the row | opens the file the call works on (`read`, `edit`, `write`, the first file of `patch`), named "Open <file>": runs `opencode.chat.openFile` (SPEC-CHAT-12). Tab order: tool button, then this link. The end of the row follows it, so every time ends on the common right edge (issue 275) | – |
| `chat.tool-file-icon` | Tool file icon | tool file link | the codicon `go-to-file` | – |
| `chat.tool-details` | Tool details | expanded tool call | input, output and error in one panel, a row each, the labels on the left | – |
| `chat.tool-input-label` | Input label | tool details | "Input:" | – |
| `chat.tool-input` | Input | tool details | the input as JSON | – |
| `chat.tool-output-label` | Output label | tool details | "Output:" | – |
| `chat.tool-output` | Output | tool details | the result, cut after 200 lines | – |
| `chat.tool-show-all` | Show all | below a cut output | shows all lines: runs `opencode.chat.showAll` | – |
| `chat.tool-error-label` | Error label | tool details | "Error:" | – |
| `chat.tool-error` | Error | tool details | the error of a failed call | – |
| `chat.tool-lines` | Lines changed by the call | end of the tool button row of an `edit` or `patch` call | the lines the call added and removed in all its files, "+3 −1", before the status (decision 8 of #16); its name is the tool button's | – |
| `chat.tool-added` | Lines added | line counts of a tool call or of a file of its diffs | "+3" | – |
| `chat.tool-removed` | Lines removed | line counts of a tool call or of a file of its diffs | "−1" | – |
| `chat.tool-reveal` | Show in changed files | end of the tool row of a `write` call, or of an `edit` or `patch` call without a diff of its own (no `metadata.files`, or cut) | an icon button named "Show in changed files": the host maps the call's path to the answer's list, which opens that file's row and takes the focus; runs `opencode.chat.revealChange` | – |
| `chat.tool-reveal-icon` | Show in changed files icon | show in changed files | the codicon `list-flat` | – |
| `chat.tool-diffs` | Diffs of the call | expanded `edit` or `patch` call, above its details | the files the call changed, one row each like the changed files under an answer; a call with one file shows its diff open | – |
| `chat.tool-diffs-list` | Files of the call | diffs of the call | one row per file, in the order of the call's result | – |
| `chat.tool-diff-file` | File of the call | diffs of the call | one file; the state is its kind | `added`, `modified`, `deleted` |
| `chat.tool-diff-toggle` | File button | file of the call | the row; opens or closes the file's diff (`chat.diff` with no bar: the compact diff only): runs `opencode.chat.toggleBlock`. Its name is `chat.tool-diff-spoken` | `expanded` |
| `chat.tool-diff-spoken` | File for screen readers | file button | the row in words: "src/a.ts, modified, 3 lines added, 1 removed"; visually hidden | – |
| `chat.tool-diff-path` | Path | file button | the path relative to the session's folder, the folder cut first; the whole path is its hover text | – |
| `chat.tool-diff-folder` | Folder | path of a file of the call | the folder with its last slash; cut with an ellipsis first | – |
| `chat.tool-diff-name` | File name | path of a file of the call | the file's name | – |
| `chat.tool-diff-counts` | End of the row | file button | kind and line counts, right-aligned | – |
| `chat.tool-diff-kind` | Kind | end of the row of a file of the call | "added", "modified" or "deleted" | `added`, `modified`, `deleted` |
| `chat.tool-diff-lines` | Line counts | end of the row of a file of the call | the lines added and removed in the file: `chat.tool-added` and `chat.tool-removed` | – |
| `chat.tool-diffs-show-all` | Show all files | below the first 50 files | "Show all N files": runs `opencode.chat.showAll` | – |
| `chat.tool-diffs-note` | More files | diffs of the call | "N more files are not listed here. …": the call changed more than 1,000 files | – |
| `chat.permission-note` | Permission note | below a tool call whose permission request, or form (the questions of a `question` call, SPEC-PERM-05), went without this window's answer; below a `subagent` row, the latest such note of its subagent | "Answered in another client" (another client answered it, or OpenCode no longer had it), "Withdrawn" (it went without an answer, e.g. the session was stopped), "Allowed by your saved approval" (an "always" saved the patterns that settled it) (SPEC-PERM-08, SPEC-SUB-03), "Approved automatically (unattended)" (this window approved it once, as the session runs unattended, SPEC-PERM-04), "Allowed for this session: <target>" (this window approved it once, as a session grant covers it, SPEC-PERM-02, #86; on a `subagent` row, or a call without a target, "Allowed for this session"), "Waiting for your review" (a held edit, SPEC-CHG-09, #358: its review card is in the pending area), "Accepted" and "Rejected" (this window answered its review card), "Rejected by the agent’s rules" (this window rejected a held edit its agent's rules deny, #357); a new note is said in the polite announcer, but for an automatic approval or a review note | `answered-elsewhere`, `withdrawn`, `saved-approval`, `unattended`, `session-grant`, `review-waiting`, `accepted`, `rejected`, `rejected-by-rules` |
| `chat.permission-feedback-note` | Feedback note | below the note "Rejected" of a held edit rejected with feedback in this window | "Your feedback: <feedback>", cut at 10,000 characters; hidden characters as escapes (SPEC-CHG-09, #358) | – |
| `chat.question-list` | Questions | below a `question` call | its questions at their place in the history, read-only: the form card in the pending area answers them (SPEC-PERM-05); the first 100 (then "and N more") | – |
| `chat.question` | Question | questions | one question, and once the call completed its answer | – |
| `chat.question-title` | Question header | question | the header of the question, if it has one | – |
| `chat.question-text` | Question text | question | the question | – |
| `chat.question-answer` | Answer | question, once the call completed | the label and the answer | – |
| `chat.question-answer-label` | Answer label | answer | "Your answer:" | – |
| `chat.question-answer-text` | Answer text | answer | the answer given, choices joined by commas, or "Unanswered" | – |
| `chat.question-more` | More questions | questions | "and N more": the last line of a list the host cut | – |
| `chat.tool-todo-changes` | Changed todo items | below a completed `todowrite` row, when the list before the call is known (SPEC-CHAT-13, #392) | the items the call changed against the list before it, matched by their text: a list; "No item changed" (a paragraph) for a call that wrote the same list | – |
| `chat.tool-todo-change` | Changed todo item | changed todo items | the icon of its status (`chat.todo-item-icon`), its text and what happened (`chat.tool-todo-change-note`); at most 50 | `added`, `removed`, `changed`: its status changed |
| `chat.tool-todo-change-note` | Change note | changed todo item, after its text | "Added", "Removed" or "Done (was In progress)", in the description colour | – |
| `chat.tool-todo-more` | More changes | changed todo items, last | "and N more": the changes past the first 50 | – |

### Subagent block

The block of a `subagent` call in its parent's stream (SPEC-SUB-02, FR-SUB-01, FR-SUB-02, issue 300): it takes the place of the generic tool row for a call, when the host sends the block and its texts. The host never sends the child's ID: Open names the call by its message and part, and the host reads the child from its stored tool part. The prompt and the results are outside text: the prompt is plain text, a result is drawn only through the Markdown renderer (no HTML, http(s) links only), both cut by the host after 5,000 lines or 1 Mi characters (the results of a block together keep to 1 Mi characters); a result shows its first ten lines or 1,000 characters, the rest behind "Show the whole result". The state of the block is the status of its child: `starting` while the call has none yet.

![The block of a subagent call in every status](ui/subagent-block.png)

![A resumed subagent with its prompt, its latest result and the earlier results opened](ui/subagent-block-open.png)

![A subagent whose session was deleted with an empty prompt, and a call that failed](ui/subagent-block-notes.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.subagent` | Subagent block | assistant message, for a `subagent` call | one block per call: the row, the prompt button, the latest result and the earlier ones | `starting`, `working`, `waiting`, `done`, `failed`, `cancelled`, `interrupted` |
| `chat.subagent-row` | Subagent row | subagent block | icon, agent, task, Open, then the end of the row (`chat.row-meta`) | – |
| `chat.subagent-icon` | Subagent icon | subagent row | the codicon `organization` | – |
| `chat.subagent-agent` | Agent link | subagent row, while the child's chat editor can be opened | the agent's name (cut at 200 characters) as a link, its tooltip "Open the chat of subagent X": runs `opencode.subagent.openCall` with the call | – |
| `chat.subagent-name` | Agent name | subagent row, where the child cannot be opened | the agent's name as plain text | – |
| `chat.subagent-task` | Task | subagent row | the call's description (cut at 1,000 characters), on one line with an ellipsis | – |
| `chat.subagent-open` | Open | subagent row | "Open": runs `opencode.subagent.openCall`; dimmed and without effect (`aria-disabled`) while the call has no child, the child is gone or it is not in this chat's tree; its tooltip says "The subagent's session was deleted." when it is gone | – |
| `chat.subagent-status` | Subagent status | end of the subagent row | "Starting...", "Working...", "Waiting for you", "Done", "Failed", "Cancelled" or "Interrupted": the child's status; a status that ends is announced once in the polite live region ("Subagent explore: Done") | `starting`, `working`, `waiting`, `done`, `failed`, `cancelled`, `interrupted` |
| `chat.subagent-status-icon` | Subagent status icon | subagent status | spinner, check, error or slashed circle; a bell while it waits for you | – |
| `chat.subagent-duration` | Subagent duration | end of the subagent row | counted up every second while the latest run works or waits, then how long the child ran | – |
| `chat.subagent-usage` | Subagent usage | end of the subagent row, once above 0 | tokens and cost of the child and its subagents (tooltip "Used by this subagent and its subagents") | – |
| `chat.subagent-note` | Subagent note | below the row | "The subagent's session was deleted." or the call's own error message (a call that failed without a child) | `deleted`, `error` |
| `chat.subagent-prompt-toggle` | Prompt button | subagent block, when the call has a prompt | "Show prompt" and "Hide prompt": runs `opencode.chat.toggleBlock` | `expanded` |
| `chat.subagent-details` | Prompt panel | expanded prompt button | the label and the prompt | – |
| `chat.subagent-prompt-label` | Prompt label | prompt panel | "Prompt:" | – |
| `chat.subagent-prompt` | Prompt | prompt panel | the prompt as plain text | – |
| `chat.subagent-prompt-empty` | No prompt text | prompt panel | "No prompt text": the call's prompt is empty | – |
| `chat.subagent-prompt-more` | More prompt lines | prompt panel | "N more lines": what the host's cut left out | – |
| `chat.subagent-result` | Result | subagent block, below the row | the answer the child sent its parent when it went idle; the state is how it ended (OpenCode's own: `completed`, `error`, `cancelled`) | `completed`, `error`, `cancelled` |
| `chat.subagent-result-label` | Result label | result | "Result: Done" (or Failed, Cancelled) | – |
| `chat.subagent-result-text` | Result text | result | the answer as Markdown, its first ten lines (and at most 1,000 characters) until it is expanded | – |
| `chat.subagent-result-empty` | No result text | result without text | "No result text": the child ended without a text response | – |
| `chat.subagent-result-more` | More result lines | expanded result | "N more lines": what the host's cut left out | – |
| `chat.subagent-result-trimmed` | Result cut to fit | result the block cut | "Open the subagent’s chat for the whole result": all results of a block together keep to 1 Mi characters, the older ones are cut first; the note takes the place of the button for the rest of the text | – |
| `chat.subagent-result-toggle` | Result button | result of more than ten lines or a cut one | "Show the whole result" and "Show less": runs `opencode.chat.toggleBlock` | `expanded` |
| `chat.subagent-earlier` | Earlier results button | subagent block, once the child ran again | "Earlier results (N)": opens the older results: runs `opencode.chat.toggleBlock` | `expanded` |
| `chat.subagent-earlier-list` | Earlier results | expanded earlier results button | the older results, oldest first, one box each (`chat.subagent-result`) | – |
| `chat.subagent-omitted` | Omitted results | earlier results | "N older results are not shown.": past 50 results | – |

### Times and metrics

The clock time of a step and the status row of an answer (FR-CHAT-23, SPEC-CHAT-15). One format at the right end of every row, the time always last so that all times end on one edge: a tool call "✓ Done · 0.12 s · 09:41 AM", Thinking "Thought … 0.8 s · 09:41 AM", the end of an answer "✓ Done · 1 min 7 s · ⓘ · 09:42 AM"; a user message has its time in the first line below its box, right-aligned on the same right edge (issue 221), and one empty line after it before the answer (issue 261). A time is `HH:MM` in the display language of VS Code ("09:41", in English "09:41 AM"); the full date and time with seconds is its hover text, and a screen reader reads "at 09:41" (the name of the `time`, not a hidden text, so copying picks up only what is visible). A duration is written one way everywhere ("4 s", "1 min 7 s", "1 h 3 min"). An answer text has no time or duration of its own. Only a time the host sent shows. The status row sums up one answer (all its steps until the next user message) once the session is idle; ⓘ opens the models, the tokens by kind, the cost (only when above 0), the two times and the steps as a panel under the row. An older host that sends no strings shows none of these.

![Two answers with their times and status rows: one with its details closed, one open after a switch of the model](ui/metrics.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.time` | Time | user message (below its box), end of a row | a `time` element: the clock time of a step | – |
| `chat.time-text` | Time text | time | "09:41", hidden from screen readers; its full date and time with seconds as the hover text | – |
| `chat.time-spoken` | Time for screen readers | time | "at 09:41", with the date before it ("on Dec 5, 2026 at 09:41") when the time is not today; visually hidden and not copied (`user-select: none`); none inside a button, whose name holds the time | – |
| `chat.row-meta` | End of a row | tool row (beside the tool button, outside it, not read by a screen reader a second time: the button's name has it), Thinking button or row, answer status row | the pieces of the row's end, right-aligned: status, duration, ⓘ, time, the time last, a "·" between them (drawn by the style sheet, not text); ends on the right text column in every row, also in a tool row with a file link, where the link icon (`chat.tool-file-link`) comes before it | – |
| `chat.step-duration` | Duration | end of a Thinking row or of an answer status row | how long it took: "4 s", "1 min 7 s", "1 h 3 min" | – |
| `chat.metrics` | Answer end | assistant message, the last step of an answer, once the session is idle | the status row of the answer and its details; none while the answer is written | – |
| `chat.answer-status` | Answer status | answer end | the row "✓ Done · 1 min 7 s · ⓘ · 09:42 AM" | `done`, `failed`, `cancelled`, `interrupted` |
| `chat.answer-status-text` | Answer status text | answer status | how the answer ended, in words, as a tool row says it | – |
| `chat.answer-status-icon` | Answer status icon | answer status text | the check, error or circle-slash codicon | – |
| `chat.metrics-toggle` | Details button | end of the answer status row | ⓘ: opens or closes the details: runs `opencode.chat.toggleBlock`. Its name is "Answer metrics" | `expanded` |
| `chat.metrics-icon` | Details icon | details button | the info codicon | – |
| `chat.metrics-details` | Metrics details | answer end, open | the details of the answer as a panel under the row | – |
| `chat.metrics-list` | Metrics list | metrics details | a list of labels and values | – |
| `chat.metrics-row` | Metrics row | metrics list | one label and its value | – |
| `chat.metrics-label` | Metrics label | metrics row | "Model", "Models", "Input tokens", "Output tokens", "Reasoning tokens", "Cache read tokens", "Cache write tokens", "Cost" (only above 0), "Time to first output", "Total response time" | – |
| `chat.metrics-value` | Metrics value | metrics row | the model or models, the token counts in full, the cost, the times | – |
| `chat.metrics-steps` | Metrics steps | metrics details | how many steps the answer has: "1 answer step", "3 answer steps" | – |

### Changed files

The files a turn changed, under the last message of its answer, below its status row (SPEC-CHG-02, FR-CHG-01, -18; #228). The heading counts the turn's files; one row per file: the path (the folder gives way first, with an ellipsis, so the file's name stays), what happened to it, `+a −r` and the review state; 50 rows, then "Show all N files" (up to 1,000; past that a note points to the session's changes). A text change opens into its diff like a tool call opens; a binary file, a deleted one and one past `opencode.diff.maxTextSizeKB` show their kind and size instead and open nothing. The diff (SPEC-CHG-03) shows the line numbers of both sides, a +/− glyph and VS Code's diff colours; "Whole file" switches it to the whole file (removed lines struck through) and "Compact diff" back. "Open diff" beside each row and in the bar of an open diff opens the change in VS Code's diff editor, the content before the change against the file; "Open all" at the heading opens the turn's files in the multi-file diff editor (SPEC-CHG-04, #232). Open diff is off, with the reason in its tooltip, for a binary file and for one whose content before the change is not available. Where OpenCode keeps no snapshots, one note stands in the block's place. Paths and diff lines are untrusted text: hidden characters show as escapes (`chat.permission-escape`).

![The changed files of an answer: one row open with its compact diff, binary, deleted and too large rows, and the review states](ui/changes.png)

![Open diff beside each row and in the bar of an open diff, Open all at the heading; Open diff off for a binary file and for one without its content before the change](ui/changes-open.png)

![A diff in the whole-file view, cut, and the note of a diff whose change went; a turn of 55 files with Show all](ui/changes-diff.png)

![An edit call open on its diff, and a write call with its link to the changed files](ui/tool-diffs.png)

![A patch of three files, its second row open on its diff](ui/tool-diffs-files.png)

![A patch of 55 files: the first rows, Show all and the note of the files not listed (rows 5 to 50 left out)](ui/tool-diffs-many.png)

![The notes of a block: its files still being read, a read that failed, and no snapshots; a block a staged revert took back, dimmed](ui/changes-notes.png)

![The result of a task of two user turns: its heading, Accept all, Discard all and Open all, its files, and a file a subagent's result changed after it with Open file and Accept only](ui/task-result.png)

![The result of a task whose subagents changed files: "(3 files by subagents)" in its heading, a line per subagent with Open (one deleted since, without), who changed each row, and a row of the main session and a subagent open on both diffs](ui/task-result-subagents.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.changes` | Changed files | assistant message, the last of an answer, below its status row | the files the turn changed, a region named by its heading; `reading` until the first read of the turn came, `failed` when it could not be read (rows of an earlier read stay) | `reading`, `ready`, `failed`, `reverted`: a staged revert took the turn back (its answer is from the boundary on, SPEC-CHG-07): the heading says ", reverted", the heading and paths are dimmed by colour, an open diff's box is dashed |
| `chat.changes-bar` | Changed files bar | changed files, at the top | the heading, and Open all at its right | – |
| `chat.changes-heading` | Changed files heading | changed files bar | "Changed files (n)": the turn's files, also those past the list | – |
| `chat.changes-open-all` | Open all | changed files bar, at its right | a toolbar button with an icon and its text, named by the text "Open all": runs `opencode.review.openAll` with the turn, VS Code's multi-file diff editor with the turn's files (SPEC-CHG-04, FR-CHG-11). Not there while the block lists no file | – |
| `chat.changes-open-all-icon` | Open all icon | Open all | the codicon `diff-multiple`, hidden from screen readers | – |
| `chat.changes-note` | Changed files note | changed files, or in its place | "Reading the changed files...", "The changed files could not be read.", "N more files are not listed here. …" (past 1,000 files), or in place of the block "Changes are not tracked here: …" (no snapshots, F4) | `snapshots-off`, `reading`, `failed`, `more` |
| `chat.changes-list` | Changed files list | changed files | one row per file, in OpenCode's path order | – |
| `chat.changes-show-all` | Show all files | below the first 50 rows | "Show all N files": runs `opencode.chat.showAll` | – |
| `chat.changes-panel-link` | Show in Changes | changed files note `more`, after its text | "Show in Changes": runs `opencode.review.showChanges` with the turn and its second page, the session's changes panel opens at the turn's group, on files 1,001 and on (#254) | – |
| `chat.change` | Changed file | changed files list | one file; the state is its kind | `added`, `modified`, `deleted` |
| `chat.change-line` | Changed file line | changed file | the row, and Open diff, Accept and Discard beside it (no button inside a button) | – |
| `chat.change-open-diff` | Open diff | end of the changed file line | an icon button named "Open diff", with that tooltip: runs `opencode.review.openDiff` with the change, VS Code's diff editor with the content before the agent's change against the file now (SPEC-CHG-04, FR-CHG-02). It sits on the right text column, as a tool row's file link, unless Accept and Discard follow it. Disabled (`aria-disabled`, focusable) with a tooltip that says why: "Binary file: no diff." or "The content before this change is not available." | `binary`, `no-before`: disabled, and why |
| `chat.change-open-diff-icon` | Open diff icon | Open diff | the codicon `diff-single`, hidden from screen readers | – |
| `chat.change-accept` | Accept | changed file line, after Open diff | an icon button named "Accept", with that tooltip: runs `opencode.review.accept` with the change, its state becomes "Accepted"; no file changes (SPEC-CHG-05, FR-CHG-03). Only once the turn has ended; not there for a discarded change. Disabled (`aria-disabled`, focusable) once accepted, with the tooltip "Accepted". For a file that changed again after its task (#286; a task result's row, or a row of one of the task's user turns), the host first asks in a modal that names the file and, in its detail, its path and the later change: Open diff (the file before this row's changes against the file now; left out for a binary file or one without content before), Accept anyway, or Cancel. Without a modal nothing is accepted; a turn that still runs is not asked about | `accepted`: disabled |
| `chat.change-accept-icon` | Accept icon | Accept | the codicon `check`, hidden from screen readers | – |
| `chat.change-discard` | Discard | end of the changed file line, after Accept | an icon button named "Discard", with that tooltip: runs `opencode.review.discard` with the change, the agent's change taken back out of the file (an added file deleted, a deleted one created again), the agent told, the state "Discarded" (SPEC-CHG-05, FR-CHG-03, FR-CHG-15.2). Only once the turn has ended. It sits on the right text column. Disabled (`aria-disabled`, focusable) with a tooltip that says why: "Discarded", "Use Revert to before this message" (binary, no content before the change; always on a task result's row of a file no diff lists) or "Stop the agent first to discard.". On a task result's row that changed again after the task (#286) it stays enabled with the tooltip "Discard takes out only this task's changes; if they no longer apply, it asks first" | `discarded`, `use-revert`, `busy`: disabled, and why; `task-only`: enabled, takes out only the task's changes |
| `chat.change-discard-icon` | Discard icon | Discard | the codicon `discard`, hidden from screen readers | – |
| `chat.change-toggle` | Changed file button | changed file with a text diff | the row; opens or closes its diff: runs `opencode.chat.toggleBlock`. Its name is `chat.change-spoken`, the row in words: "src/a.ts, modified, 3 lines added, 1 removed, Not reviewed" | `expanded` |
| `chat.change-row` | Changed file row | changed file without a diff (binary, deleted, too large) | the same row as text, with room where the chevron would be | – |
| `chat.change-spoken` | Changed file for screen readers | changed file button or row | the row in words: "img/logo.png, added, binary, 2.0 MB, Not reviewed"; visually hidden. The path and the end of the row are hidden from screen readers | – |
| `chat.change-shown` | Changed file as shown | changed file button or row | what the row shows besides its chevron: the path and the end of the row. It wraps (#281): the end of the row goes below the path where the path would get narrower than about 12 characters. Hidden from screen readers (they read `chat.change-spoken`) | – |
| `chat.change-path` | Path | changed file button or row | the path relative to the Git root; the whole path is its hover text | – |
| `chat.change-folder` | Folder | path | the folder with its last slash; cut with an ellipsis first | – |
| `chat.change-name` | File name | path | the file's name | – |
| `chat.change-meta` | End of the row | changed file button or row | kind, binary or too large, size, line counts and state, right-aligned, a "·" between them; below the path, where it starts, in a narrow window (#281) | – |
| `chat.change-kind` | Kind | end of the row | "added", "modified" or "deleted" | `added`, `modified`, `deleted` |
| `chat.change-note` | Why no diff | end of the row | "binary" or "too large for a diff" (FR-CHG-18) | – |
| `chat.change-again` | Changed again | end of the row, before the state, only in a task result, only while the row is not reviewed | "Changed again after this task" (SPEC-CHG-10, #286): a root turn started by a subagent's result changed the file after the task, and the row's counts and diff leave that change out; also in the row's spoken name. Also after a reload and in another window (the task's record keeps it) | – |
| `chat.change-mark` | Mark of a change | end of the row, after Changed again and before the state, in change lists and task results, only while the row is not reviewed; one per mark | Why a change of review mode "per change" waits for review (SPEC-CHG-09, #359): "Written without review" (an edit call ran without a card accepted for it in this window: a saved edit approval, unattended mode, a session grant, Allow once, another window or client, the switch window, a subagent before its rules; or a file the accepted card did not show in full), "Changed by formatter" (the result of an accepted `edit` or `patch` differs from its card), "Changed after you accepted it" (a later step wrote the file too); also in the row's spoken name. Kept in this workspace across a reload, and per turn in the session's record: another window marks every unreviewed row of such a turn | `withoutReview`, `formatter`, `afterAccept` |
| `chat.change-size` | Size | end of the row | the size of a file without a diff: "2.0 MB" (`workspace.fs.stat` for a binary file in a workspace folder; the old side for a deleted one) | – |
| `chat.change-lines` | Line counts | end of the row | the lines added and removed; none for a binary file | – |
| `chat.change-added` | Lines added | line counts | "+3" | – |
| `chat.change-removed` | Lines removed | line counts | "−1" | – |
| `chat.change-state` | Review state | end of the row | "Not reviewed", "Accepted" or "Discarded" (SPEC-CHG-05) | `unreviewed`, `accepted`, `discarded` |
| `chat.change-sources` | Changed by | end of the row, after the state, only in a task result whose subagents changed files | "Changed by main session, explore" (SPEC-CHG-10, #303): who changed the file, the main session first, then the subagents by start; up to 5 names, then "+N"; a deleted subagent "explore (deleted)". Also in the row's spoken name. The row's Accept, Discard and Open diff then act on every source's change (the host looks them up) | – |
| `chat.change-source` | Source's diff | open row of a task result whose subagents changed files, in place of the row's one diff | one per source that changed the file (#303), up to 5, the main session first: its name (`chat.change-source-name`), then its own diff (`chat.diff`); the first one's bar has Open diff. A deleted subagent has none | `main`, `child` |
| `chat.change-source-name` | Source's name | source's diff, above it | "main session", or the subagent's agent (else its title, else "Subagent") | – |
| `chat.task-result` | Task result | assistant message, the last answer of a task, below its status row, in place of that answer's changed files | what the whole task changed (SPEC-CHG-10, FR-CHG-10, #235): the combined changes of the task's user turns, a region named by its heading; the rows are those of `chat.change`, each with Open diff, Accept and Discard. `reading` until the first read of the task came, `failed` when it could not be read | `reading`, `ready`, `failed`, `reverted`: a staged revert took the task's first turn back: the heading says ", reverted", no Accept all, Discard all or per-row review |
| `chat.task-bar` | Task result bar | task result, at the top | the heading, then Accept all, Discard all and Open all | – |
| `chat.task-heading` | Task result heading | task result bar | "Task result: N files changed, M to review": the task's files, also those past the list, and those not reviewed yet ("at least N files changed" when a size fold of the task record made its counts a lower bound, #343); "Task result" while its files are first read | – |
| `chat.task-accept-all` | Accept all | task result bar | a toolbar button with an icon and its text, named by the text "Accept all": runs `opencode.review.acceptAll` with the task, every file not reviewed yet becomes "Accepted" in one write; no file changes (FR-CHG-11). Not there for a task without files or a reverted one. Disabled (`aria-disabled`, focusable) while nothing is left to review | `done`: disabled |
| `chat.task-accept-all-icon` | Accept all icon | Accept all | the codicon `check-all`, hidden from screen readers | – |
| `chat.task-discard-all` | Discard all | task result bar, after Accept all | a toolbar button with an icon and its text, named by the text "Discard all": runs `opencode.review.discardAll` with the task; a modal names the count first, files that changed since, have unsaved changes or need Revert are skipped, one message names the result (FR-CHG-11). Disabled (`aria-disabled`, focusable) with the tooltip "Stop the agent first to discard." while the session or a subagent works | `busy`: disabled |
| `chat.task-discard-all-icon` | Discard all icon | Discard all | the codicon `discard`, hidden from screen readers | – |
| `chat.task-open-all` | Open all of a task | task result bar, at its right | as `chat.changes-open-all`: runs `opencode.review.openAll` with the task, its combined changes in VS Code's multi-file diff editor. Not there while the result lists no file | – |
| `chat.task-open-all-icon` | Open all icon | Open all of a task | the codicon `diff-multiple`, hidden from screen readers | – |
| `chat.task-note` | Task result note | task result, or in its place | "No files changed.", "Reading the changed files...", "The changed files could not be read.", the note under rows no diff lists ("Changed after a subagent's result: …"), "N files changed again after this task: …" (#286: N counts the files not reviewed yet; Accept asks first, Accept all skips them, Discard takes out only the task's changes and asks first if they no longer apply; not on a reverted task), "N more files are not listed here. …" (past 1,000 files; "At least N more files …" when the counts are a lower bound, #343), or in place of the block "Changes are not tracked here: …" (no snapshots) | `snapshots-off`, `none`, `reading`, `failed`, `unlisted`, `again`, `more` |
| `chat.task-list` | Task result list | task result | the rows of the task's combined changes; after them and Show all, a second list with the rows no diff lists | – |
| `chat.task-unlisted` | File no diff lists | task result list, after the other rows | a file a root turn started by a subagent's result changed (the store's index): its path and state, Open file, Accept, and Discard disabled with the tooltip "Use Revert to before this message"; built from `chat.change-line`, `chat.change-row` and their parts | – |
| `chat.task-open-file` | Open file | file no diff lists, after its row | an icon button named "Open file", with that tooltip: runs `opencode.chat.openFile` with the change (`{turn, to?, path}`): the host takes only a change it lists, resolves the path against the Git root of the session's folder (no line or column) and opens the file in an editor | – |
| `chat.task-open-file-icon` | Open file icon | Open file | the codicon `go-to-file`, hidden from screen readers | – |
| `chat.task-subagents` | Subagents of a task | task result, below its bar | one line per subagent whose changes the task took (SPEC-CHG-10, #303), in the order they started, at most 50; only where a subagent changed files. The heading then adds "(M by subagents)" | – |
| `chat.task-subagent` | Subagent of a task | subagents of a task | "explore: 3 files" (`chat.task-subagent-files`), then Open; a deleted subagent "explore (deleted): 3 files", without Open | `deleted` |
| `chat.task-subagent-files` | Subagent's files | subagent of a task | its name (its agent, else its title, else "Subagent") and the files it changed in the task | – |
| `chat.task-subagent-open` | Open subagent | subagent of a task, after its files | a link button "Open", named "Open the chat of subagent explore": runs `opencode.review.openSubagent` with the task and the subagent; the host opens its chat editor only if it is a source of that task in its store | – |
| `chat.diff` | Diff | open changed file | the diff of one file; the state is the view shown, or why there is none: `reading` until the host's answer came (after a switch the lines of the view before stay meanwhile, issue 270); `truncated`: the whole file was past OpenCode's cap, the compact diff stands in | `reading`, `compact`, `whole`, `binary`, `too-large`, `truncated`, `gone`, `failed` |
| `chat.diff-bar` | Diff bar | diff | the toolbar above the lines, at least a row high, its buttons right-aligned: Whole file, then Open diff (SPEC-CHG-04); not in the diff of a tool call's file (`chat.tool-diff-file`), which has neither | – |
| `chat.diff-whole-toggle` | Whole file | diff bar | a toolbar button with an icon and its text, named by the text: "Whole file", in the whole view "Compact diff": runs `opencode.review.toggleWhole`; it keeps its place on the screen while the box below it changes size (issue 270) | – |
| `chat.diff-toggle-icon` | Whole file icon | Whole file | the codicon `unfold` ("Whole file"), `fold` in the whole view ("Compact diff"), hidden from screen readers | – |
| `chat.diff-open-diff` | Open diff in the bar | diff bar, after Whole file | a toolbar button with an icon and its text, named by the text "Open diff": as `chat.change-open-diff`. Disabled with the tooltip "The content before this change is not available." | `no-before`: disabled |
| `chat.diff-open-diff-icon` | Open diff icon | Open diff in the bar | the codicon `diff-single`, hidden from screen readers | – |
| `chat.diff-note` | Diff note | diff | "Loading the diff...", why there is no diff or not the one asked for, "N more lines are not shown." (cut at 5,000 lines or 1 MiB), "The last line is cut." | – |
| `chat.diff-lines` | Diff lines | diff | the lines, a group named "Diff of <path>", in the editor's font size with half a line of space above and below; scrolls past 25 lines and to the side, and takes the focus for the arrow keys; the whole file arrives scrolled to about 3 lines above its first change (issue 270) | – |
| `chat.diff-line` | Diff line | diff lines | one line of the patch: added, removed, context, a hunk header (a light band across the box), or "No newline at end of file" | `added`, `removed`, `context`, `hunk`, `no-newline` |
| `chat.diff-number` | Line number | diff line | the number in the old file, then in the new one; hidden from screen readers and not copied | – |
| `chat.diff-glyph` | Glyph | diff line | "+" or "−"; hidden from screen readers and not copied | – |
| `chat.diff-text` | Line text | diff line | the line, as `ins`, `del` or text; removed lines are struck through in the whole view | – |
| `chat.diff-spoken` | Line for screen readers | line text | "added line 12: ", "removed line 9: ", "line 4: "; visually hidden and not copied | – |
| `chat.diff-hunk-text` | Hunk header | diff line | "@@ -1,3 +1,3 @@" or "No newline at end of file" | – |

### Changes panel

The session's changes, below the header (SPEC-CHG-02 per session, FR-CHG-01; #254, decision 4 of #16): "Changes (n)" in the header opens and closes it (`opencode.review.showChanges`); n counts the distinct files the turns of the loaded history changed. One group per turn, newest first: the first line of the user message, its time, the turn's files and how many of them are reviewed, "Reverted" or "Running" where it applies, and Open all. The first 20 groups are open, the others closed until opened; only an open group's rows come from the host, as the host reads them. The rows are those of the answers' lists (`chat.change` and on): Open diff, Accept, Discard and the diff; 50 first, then "Show all". At most 50 groups and 2,000 rows get their rows at a time, those opened last first; a group is read once each time the user opens, closes or pages a group, and one whose list the cache let go says so instead of being read again. A turn of more than 1,000 files shows them in pages of 1,000. "Load earlier messages" at the end loads the next older page of the history (`opencode.chat.loadOlder`, SPEC-API-10). Escape closes the panel and puts the focus back on "Changes". The answer's note of more than 1,000 files links to the panel at its group (`chat.changes-panel-link`).

![The header's Changes button and the open panel: three groups, the newest open with its rows, a reverted one and a running one; Load earlier messages](ui/changes-panel.png)

![A group of 2,345 files on its second page with its first 50 rows, Show all, the range, previous and next; two open groups the host did not load, with their notes; older messages loading](ui/changes-panel-pages.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.changes-panel` | Changes panel | below the header, while open | the session's changes, a region named by its heading; at most half the window high, then it scrolls. Escape in it closes it and puts the focus on `chat.changes-button` | `reading`: its first answer is on its way |
| `chat.changes-panel-heading` | Changes panel heading | changes panel, at the top | "Changes" (level 2 heading) | – |
| `chat.changes-panel-note` | Changes panel note | changes panel | "Reading the changes...", "No changes in the loaded messages.", "Loading earlier messages..." | `reading`, `no-changes`, `loading-earlier` |
| `chat.changes-groups` | Groups | changes panel | one group per turn of the loaded history that changed files, newest first | – |
| `chat.changes-group` | Group | groups | the changes of one turn, by the user message that started it | `reverted`: a staged revert took the turn back (dimmed like the answer's block); `running`: the turn still runs (no Accept or Discard yet) |
| `chat.changes-group-bar` | Group bar | group, at the top | the group's button, and Open all at its right | – |
| `chat.changes-group-toggle` | Group button | group bar | opens or closes the group: runs `opencode.chat.toggleBlock`; the first 20 groups are open until closed | `expanded` |
| `chat.changes-group-shown` | Group as shown | group button | what the button shows besides its chevron: the title, the time and the counts. The time and the counts wrap below the title, where it starts, where the title would get narrower than about 12 characters (#281) | – |
| `chat.changes-group-title` | Group title | group button | the first line of the user message, cut to 200 characters, then with an ellipsis; "Message without text" for a message of attachments only. Its tooltip is the whole of it, as the line may be cut by the width | – |
| `chat.changes-group-time` | Group time | group button | when the message was sent, the full date and time as its hover text | – |
| `chat.changes-group-counts` | Group counts | group button | "5 files · 2 of 5 reviewed", then "Reverted" or "Running" | – |
| `chat.changes-group-open-all` | Open all of a group | group bar, at its right | as `chat.changes-open-all`: runs `opencode.review.openAll` with the turn. Its name is "Open all: <the group's title>" | – |
| `chat.changes-group-rows` | Group rows | open group | the rows of the page the group shows (`chat.changes-list` with `chat.change` rows), or a note while they are read | – |
| `chat.changes-group-range` | Page range | group rows, above the rows, for a turn of more than 1,000 files | "Files 1,001 to 2,000 of 2,345" | – |
| `chat.changes-group-page` | Page button | group rows, before and after the rows | "Show the previous 1,000 files", "Show the next 345 files": runs `opencode.review.showChanges` with the turn and the page | `previous`, `next` |
| `chat.changes-group-show-all` | Show all of a group | group rows, after the rows, while the group shows the first 50 rows of its page | "Show all 1,000 files", as `chat.changes-show-all`: runs `opencode.chat.showAll`; the host sends the whole page then (at most 2,000 rows in the panel) | – |
| `chat.changes-group-note` | Group note | group rows, in place of the rows | "These changes did not fit beside the other open groups. Close some of them, then open this one again.": the review manager's cache let the group's list go after the panel read it, and the panel reads it again only when a group is opened or closed; "Too many files are open in this panel. Close some groups to see this one.": past 50 open groups or 2,000 rows (review 1 of #254) | `evicted`, `too-many` |
| `chat.changes-load-earlier` | Load earlier messages | changes panel, at the end, while the session has older messages | runs `opencode.chat.loadOlder`: the next older page of the history, whose turns join the panel | – |

### Unknown content and notes

What ends or interrupts a step, and what OpenCode adds between the messages.

![An interrupted answer, the notice of updated instructions, a stopped answer and an unknown part open](ui/notes.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.unknown-part` | Unknown part | assistant message | a part of a type the editor does not know (SPEC-API-08) | – |
| `chat.unknown-toggle` | Unknown part button | unknown part | "Unknown content: type"; expands or collapses its data: runs `opencode.chat.toggleBlock` | `expanded` |
| `chat.unknown-json` | Unknown part data | expanded unknown part | the part as JSON (SPEC-API-08) | – |
| `chat.incomplete-note` | Incomplete note | end of a message | "Incomplete: OpenCode stopped before this was saved." (SPEC-API-09) | – |
| `chat.cancelled-note` | Cancelled note | end of a stopped step | "Cancelled": the user stopped it (SPEC-CHAT-07) | – |
| `chat.instructions-notice` | Instructions notice | history, between the messages | "The agent got updated instructions": one quiet line on the timeline where OpenCode gave the agent changed client instructions (a `system` message of the history, SPEC-CFG-04, F3 of #19); never the text the agent got | – |

### Errors

Why an answer failed, and what to do about it.

![Three failed answers with their error blocks and actions](ui/errors.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.error-block` | Error block | end of a failed step | why the step failed (SPEC-CHAT-16), a group named by its cause | – |
| `chat.error-cause` | Error cause | error block | the cause in words, from OpenCode's error type | – |
| `chat.error-icon` | Error icon | error cause | the error codicon | – |
| `chat.error-message` | Error message | error block | "OpenCode reported: …" with OpenCode's own message | – |
| `chat.error-incomplete` | Incomplete answer note | error block, when the provider stopped the answer partway | "The answer above is incomplete." (SPEC-CHAT-16) | – |
| `chat.error-actions` | Error actions | error block, while the session does not work | Retry, and Compact and retry for a context overflow | – |
| `chat.retry-message` | Retry | error actions | sends the user message of the failed answer again: runs `opencode.chat.retry` | – |
| `chat.compact-and-retry` | Compact and retry | error actions, context overflow only, while neither the session nor a subagent works | compacts the session, then sends the message again: runs `opencode.chat.compactAndRetry` | – |

### Scrolled history

A long history is drawn in a window; the spacers stand in for the rest. Jump to latest shows while scrolled up.

![A history scrolled up with a message that has the focus, the spacers and Jump to latest, while the session works: its boxes end where Jump to latest and Stop end, its scroll bar inside the page margin](ui/history-scrolled.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.history-spacer-between` | Spacer between | history, between the message with the focus and the rendered ones | stands in for the messages between them, so that the focused message stays rendered (SPEC-PLAT-02) | – |
| `chat.history-spacer-after` | Spacer below | history, after the rendered messages | stands in for the messages below that are not rendered (virtualizer) | – |
| `chat.jump-to-latest` | Jump to latest | bottom right, below the history (covers no content), while scrolled up | follows the newest content again: runs `opencode.chat.jumpToLatest` (FR-CHAT-22) | – |
| `chat.jump-icon` | Jump icon | Jump to latest | the arrow | – |

### Input area

Below the history; the next areas are its parts, top to bottom.

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.input-area` | Input area | bottom, fixed | holds the activity row, the pending area, the hints and the input box | – |

### Activity row

While the session works (while only subagents work, the pill of the input toolbar says it, issue 301). It has no button: Stop is in the input toolbar (#219).

![The input area while the session reads a file: the activity row says so](ui/activity.png)

![The input area while the session compacts: the activity row says "Compacting..."](ui/compacting.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.activity` | Activity row | input area, top, while the session or a subagent works | "Working: read src/a.ts" while a tool call runs, the waiting status while the session waits, "N subagents are working" while only subagents work and the host sends no texts for the pill (with them the pill in the input toolbar says it and this row stays away; Stop stays in the toolbar, #219), "Compacting..." while the session compacts (SPEC-SES-02), else "OpenCode is answering"; no live region (the announcers speak) | – |
| `chat.activity-dot` | Activity dot | activity row | the running dot, hidden from screen readers | – |
| `chat.activity-text` | Activity text | activity row | what happens, in words | – |

### Pending area

The count and the cards of the requests that wait (30 here: the cards scroll).

![The pending area with 30 permission requests](ui/permission-many.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.pending-area` | Pending area | input area, top, while OpenCode retries, waits for the user or has queued messages | the retry countdown, the count, the requests the session or its subagents wait for and the queue; at most 16 lines high, less in a short window, so no card or button is ever under the input box; in a window too short for its parts the whole area scrolls, its cards keeping 3 lines (#98) | – |
| `chat.retrying` | Retry countdown | pending area | "Retrying in N s (attempt n)" while OpenCode retries by itself (SPEC-CHAT-16) | – |
| `chat.pending-count` | Pending count | pending area, top, from four requests on (a card of several counts each) | "N requests are waiting"; stays in view while the cards scroll (SPEC-PERM-08) | – |
| `chat.pending-cards` | Pending cards | pending area, below the count | the permission and form cards, then the queue; scrolls, and a card that gets the focus is scrolled into view (#98) | – |

### Permission cards

One card with every part, the whole command of a shell request, a long one, one card for several shell commands, one card for several requests, the deny step, the confirmations of "Allow all" and Save, and a reply on its way.

![A permission card with every part, asked by a subagent: its command not available, no Save](ui/permission-card.png)

![The whole command of a shell request: what OpenCode asks about and what runs besides in words, the parts asked about underlined, the folder, an input key the shell tool does not have, a hidden character](ui/permission-command.png)

![A long shell command: what runs besides after the first 4000 characters is named above the command, with the note of how much is cut](ui/permission-command-long.png)

![One card for three shell commands: each its own, one not available, the summary](ui/permission-commands.png)

![One card for 203 requests, with Allow all and the targets cut after 200](ui/permission-group.png)

![The deny step of a card whose step has another request, feedback typed](ui/permission-deny-step.png)

![The confirmation of "Allow all" on a shell card of 203 requests that lists 200 commands](ui/permission-allow-confirm.png)

![The confirmation of Save on a card of 205 patterns that lists 200](ui/permission-save-confirm.png)

![A card whose reply is on its way](ui/permission-sending.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.permission-card` | Permission card | pending cards, one per permission request of the session or a subagent, in arrival order; the requests of one session, step and tool share one card, up to 1000 (#98) | a group named "Permission needed: …" (on a shell card with ", runs more than OpenCode asks about" or ", full command not available" where that is so, #138; with ", from subagent X" for a subagent's request; hidden characters as escapes), for a card of several requests "Permission needed: N requests: tool"; `opencode.pending.focusNext` moves the focus to it; inert while not connected. A card of several stays while its requests settle one by one. When it goes with the focus in it, the card after it takes the focus, the first when it was the last, else the input box. Escape in the card never denies. States: its deny step is open (`denying`), a confirmation of "Allow all" or Save is open (`confirming`, #135), or an answer to one of its requests is on its way or waits for its turn (until OpenCode says it is settled) | `sending`, `denying`, `confirming` |
| `chat.permission-heading` | Card heading | permission card | the tool, the count of a card of several, and who asks | – |
| `chat.permission-icon` | Card icon | card heading | a shield, in the list warning colour (`--vscode-list-warningForeground`, else `--vscode-editorWarning-foreground`), 3:1 on the pending area | – |
| `chat.permission-action` | Card tool | card heading | the tool that asks (shell, edit, read, ...); hidden characters as escapes | – |
| `chat.permission-count` | Card count | card heading, on a card of several requests | "N requests" (#98) | – |
| `chat.permission-subagent` | Card subagent | card heading | "from subagent X", for a subagent of a subagent "from subagent X (under Y › Z)" (the names between this chat's session and X, nearest first, at most three, "…" for the ones left out): a subagent asks, answered from its parent's card (SPEC-SUB-03); hidden characters of its names as escapes; each name is cut at 200 characters | – |
| `chat.permission-subagent-link` | Card subagent link | card subagent | the same text as a link (its tooltip "Open the chat of subagent X"): runs `opencode.pending.openRequester`, which opens the subagent's chat editor; the message names the card, and the host takes the subagent from its own pending request (SPEC-SUB-03, FR-SUB-04). Plain text where the host sends no tooltip string | – |
| `chat.permission-content` | Card content | permission card, below the heading | what the card asks for: the commands or targets, the patterns and the broad pattern warning. While a step of the card is open, it stays in view, greyed, and is still read and scrolled (#135) | `greyed` |
| `chat.permission-targets-label` | Targets label | permission card, not on a shell card (it has the commands label) | "Asks for"; names the targets | – |
| `chat.permission-targets` | Targets | permission card, not on a shell card (it has the commands) | what the requests of the card ask for: commands, files, URLs, in order, the first 200 (then "and N more"); after 5 lines it scrolls, and is then one tab stop (#98) | – |
| `chat.permission-target` | Target | targets | one target, as OpenCode sent it; a long one wraps anywhere, hidden characters show as escapes | – |
| `chat.permission-commands-label` | Commands label | shell card, in place of the targets label | "Runs"; names the commands (#138) | – |
| `chat.permission-commands` | Commands | shell card, in place of the targets | the whole command of each request of the card, from its tool call's input, in order, the first 200 (then "and N more"): OpenCode asks only about parts of a command (its targets) and leaves a `cd` and declarations such as `export X=1;` out (SPEC-PERM-02, #138); scrolls as the targets do | – |
| `chat.permission-command` | Command | commands | one request: the folder it runs in, what runs besides what OpenCode asks about, the input keys the shell tool does not have, how much of the command is cut off, then the command; or that the command is not available | – |
| `chat.permission-command-workdir` | Command folder | command, where the call names a folder (`workdir`) | "In folder: <path>" | – |
| `chat.permission-command-workdir-path` | Folder path | command folder | the folder as inline code, as the call names it (cut after 4000 characters) | – |
| `chat.permission-command-also` | Also runs | command, where it runs more than OpenCode asks about | "OpenCode asks only about: …. Also runs: …" (or "OpenCode asks about no part of it. It runs: …"), with a warning sign; names the parts as code, from the whole command, also where it is cut off (the first 20 of each, then "and N more"; #138) | – |
| `chat.permission-command-icon` | Command warning icon | also runs, also has, command not available, commands summary | a warning sign in the list warning colour (`--vscode-list-warningForeground`, else `--vscode-editorWarning-foreground`), 3:1 on the pending area | – |
| `chat.permission-command-warning-text` | Command warning text | also runs, also has, command not available, commands summary | the text of the warning, in the foreground colour | – |
| `chat.permission-command-asked-part` | Asked part named | also runs | a part of the command OpenCode asks about (one of its targets), as inline code (cut after 200 characters) | – |
| `chat.permission-command-also-part` | Also runs part | also runs | a part of the command OpenCode does not ask about (`export X=1`, `cd sub`, or any text not among its targets), as inline code (cut after 200 characters) | – |
| `chat.permission-command-other` | Also has | command, where the call's input has keys OpenCode's shell tool does not have (`cwd`, any other) | "Also has: key=value, …" with a warning sign: no input is hidden (#138) | – |
| `chat.permission-command-other-part` | Other input | also has | a key of the input and its value (as JSON unless text), as inline code (the first 20, each cut after 200 characters) | – |
| `chat.permission-command-text` | Command text | command | the whole command as code, wrapping anywhere, its characters left to right in the order they run (`unicode-bidi: isolate-override`); cut after 4000 characters | – |
| `chat.permission-command-asked` | Asked part | command text, where the command runs more than OpenCode asks about | a part OpenCode asks about (one of its targets), underlined; the also runs warning names it in words | – |
| `chat.permission-command-cut` | Command cut | command, above the command text, when it is longer than 4000 characters | "Long command: N more characters are not shown." | – |
| `chat.permission-command-missing` | Command not available | command, in place of the command text | "Full command not available. It may run more than OpenCode asks about: …" with a warning sign and the targets as code (of all the card's such commands the first 200, then "and N more"): the tool call's input is still streaming, the store has no tool call and loading it failed (a subagent's request, whose chat editor is not open, #145), its `command` is no text, or the call is not one of the shell tool (#138) | – |
| `chat.permission-command-resource` | Asked target | command not available | a target OpenCode asks about, as inline code | – |
| `chat.permission-commands-summary` | Commands summary | shell card of several requests, below the commands, where one of them runs more than OpenCode asks about or is not available | "Commands that run more than OpenCode asks about: N.", "Commands not available in full: N.", counted over all the requests of the card, also those after the first 200 (#138) | – |
| `chat.permission-escape` | Hidden character | the texts of a permission card: the tool, the subagent, targets, commands, patterns, the parts and input of a command, the requests of a step | a control, format or other default-ignorable character (a line break, a tab, a bidi control, a zero-width character, a variation selector, NUL) as its escape (`\n`, `\t`, `\u{202E}`) in a frame: it cannot hide or reorder the text; a line break still breaks the line (#138) | – |
| `chat.permission-patterns-label` | Patterns label | permission card, where "Allow for this session" or saving is offered | "Allowed for this session as", "Saved for the project as", or with both "Allowed for this session or saved for the project as"; names the patterns | – |
| `chat.permission-patterns` | Patterns | permission card, where "Allow for this session" or saving is offered | the exact patterns "Allow for this session" grants and "Save for this project" saves (of all the requests of the card, each once); with "Allow for this session" all of them, in full (it is offered for at most 200); scrolls as the targets do | – |
| `chat.permission-pattern` | Pattern | patterns | one pattern | – |
| `chat.permission-more` | More | targets, patterns | "and N more": the last line of a list the host cut after 200 items (#98) | – |
| `chat.permission-broad` | Broad pattern warning | permission card, below the patterns, where "Allow for this session" grants a pattern that covers (nearly) every request of the tool: wildcards with only blanks, dots and slashes besides (`*`, `*.*`, `**/*`); never for shell, where such patterns are not offered | "The pattern * allows every read request of this session.", "The patterns … allow …" for several: names the patterns as code and the tool (owner decision 5 of #14); describes "Allow for this session" (#86) | – |
| `chat.permission-broad-icon` | Warning icon | broad pattern warning | a warning sign in the list warning colour (`--vscode-list-warningForeground`, else `--vscode-editorWarning-foreground`), 3:1 on the pending area | – |
| `chat.permission-broad-text` | Warning text | broad pattern warning | the text of the warning, in the foreground colour | – |
| `chat.permission-broad-pattern` | Broad pattern | broad pattern warning text | a pattern as inline code, isolated from the text direction around it (`unicode-bidi: isolate`), several separated by commas | – |
| `chat.permission-actions` | Card actions | permission card, while no step is open | the answers, the main one first: Allow once (or Allow all), the only primary button, then Allow for this session and Save for this project, and Deny... last, at the row's end (#135) | – |
| `chat.permission-allow-once` | Allow once | card actions, on a card of one request | allows this request only: runs `opencode.pending.allowOnce`. Where the card does not show all its targets (more than 200), it opens the confirmation of "Allow all" first (#135) | – |
| `chat.permission-allow-all` | Allow all | card actions, on a card of several requests, in place of Allow once | "Allow all (N)": allows each request of the card once (never "always"); those settled meanwhile are skipped, a partial failure names how many were not answered: runs `opencode.pending.allowOnce` with the card's requests (#98). On a card that does not show every request it allows (a shell card of more than 200 requests lists 200 commands, another card 200 targets) it opens the confirmation of "Allow all" first; the host refuses such an "Allow all" without it, from every path (#135) | – |
| `chat.permission-allow-session` | Allow for this session | card actions, where every request of the card offers it: it has patterns (`save`, else its targets if they have no wildcard), at most 200 on the card, none longer than 4000 characters; only on a card that shows every request it answers (at most 200 commands or targets, #135); for shell only exact commands or literal words and a trailing ` *` (`npm test *`); never for `external_directory` | "Allow for this session", with more than one pattern "Allow for this session (3 patterns)"; allows the requests of the card once and from then on, without a card, every request of the same session and tool whose targets the listed patterns all cover (a shell request only if it is its whole command), each with the note "Allowed for this session: <target>"; never "always", never in other sessions, subagents included; described by the session hint and the broad pattern warning; inert for 0.75 s after the card appeared or its requests or patterns changed: runs `opencode.pending.allowForSession` (#86) | `settling` |
| `chat.permission-save` | Save for this project | card actions; not for edits nor when a pattern is `*`, not on a shell card whose command runs more than OpenCode asks about or is not available (#138; the host refuses it too), on a card of several only if every request offers it | allows it and saves the patterns in OpenCode for the whole project (its tooltip says so): runs `opencode.pending.allowAndSave`. On a card whose patterns end in "and N more", or that does not show every request it answers, it opens the confirmation of Save first; the host refuses such a Save without it, from every path (#135) | – |
| `chat.permission-deny` | Deny... | card actions, last | opens the deny step in place of the card actions (#135); sends nothing. A step of more than 1000 requests cannot be denied at once: the step does not open, and the action error says so (#98) | – |
| `chat.permission-session-hint` | Session hint | card actions, where "Allow for this session" is offered | "For this session until it ends: other sessions, its subagents included, still ask." (on a subagent's card "For the session of subagent <name> until it ends: other sessions, its parent included, still ask.", #145), for a shell pattern that ends in ` *` also "A pattern that ends in * allows the command with any arguments."; describes "Allow for this session" (#86) | – |
| `chat.permission-save-hint` | Save hint | card actions, where Save for this project is offered | "Saved approvals apply to every session of the project." and the link Manage saved approvals (decision 9.3 of #173: a tooltip cannot hold a link) | – |
| `chat.permission-manage-saved` | Manage saved approvals | save hint | a button that looks like a link: opens the list of the saved approvals of the project and the session grants for the chat editor's session: runs `opencode.approvals.show` (SPEC-PERM-09); inert while the card waits or is not connected, as its buttons | – |
| `chat.permission-deny-step` | Deny step | permission card, in place of the card actions, after Deny... | a group named by its heading; the feedback field takes the focus when it opens; Cancel or Escape closes it, the focus back on Deny..., the feedback kept until the card goes (also while the chat editor is hidden). One `reject` denies every pending request of the step (SPEC-PERM-08), so this is the one place to deny them: where the step has requests on other cards too, it lists them (#135) | – |
| `chat.permission-deny-heading` | Deny heading | deny step | "Deny this request", "Deny these N requests" on a card of several, "Deny all N requests of this step" where the step has requests on other cards too; names the step | – |
| `chat.permission-step` | Step | deny step, where the step has pending requests on other cards | the requests a deny settles: the card ("N requests: tool" for a card of several), then the other requests of the step; scrolls as the targets do | – |
| `chat.permission-step-item` | Step request | step | the card, then the other requests of the step per tool: one request by its text, several as "N requests: tool" (#98) | – |
| `chat.permission-feedback-label` | Feedback label | deny step | "Feedback for the agent (optional)"; names the feedback field | – |
| `chat.permission-feedback` | Feedback | deny step | optional feedback for the agent, sent with Deny, at most 10,000 characters; Enter denies with it, Shift+Enter is a new line; read-only while the answer is on its way | – |
| `chat.permission-deny-hint` | Deny hint | deny step, below the feedback | "Without feedback the turn stops." or, with feedback typed, "The agent gets your feedback and goes on." (on a subagent's card: the subagent's turn); describes the feedback field and Deny | – |
| `chat.permission-deny-actions` | Deny step actions | deny step | Deny and Cancel | – |
| `chat.permission-deny-send` | Deny | deny step actions | "Deny and stop" without feedback (the turn ends), "Deny" with it (the agent goes on): runs `opencode.pending.deny` with the requests of the step the user saw; the host refuses it if they are no longer the step. Inert for 0.75 s after the step opened or its requests changed (#135) | `settling` |
| `chat.permission-deny-cancel` | Cancel | deny step actions | closes the deny step, the focus back on Deny...; nothing goes to the host | – |
| `chat.permission-allow-confirm` | Allow all confirmation | permission card, in place of the card actions, after Allow all (or Allow once) on a card that does not show every request it allows | a group named by its text; Cancel takes the focus when it opens (Enter there allows nothing); Cancel or Escape closes it, the focus back on Allow all; it closes by itself when the card shows every request again, the focus then on the card, never on an answer (#135) | – |
| `chat.permission-allow-confirm-text` | Confirmation text | Allow all confirmation | "N commands are not shown. Allow all anyway?" on a shell card, "N requests are not shown. Allow all anyway?" on another ("1 command is not shown. …", "1 request is not shown. …"); on a card of one request "N targets are not shown. Allow anyway?" ("1 target is not shown. …"), N the targets it does not show; else N the requests the card does not show when the confirmation opened or its requests last changed | – |
| `chat.permission-allow-confirm-actions` | Confirmation actions | Allow all confirmation | Allow all and Cancel | – |
| `chat.permission-allow-confirmed` | Allow all | confirmation actions | "Allow all N" ("Allow once" on a card of one request): allows once each request the confirmation shows, N of them, never one that came later: runs `opencode.pending.allowOnce` with those requests and the confirmation (#135). Inert for 0.75 s after the confirmation opened or its requests changed | `settling` |
| `chat.permission-allow-cancel` | Cancel | confirmation actions | closes the confirmation, the focus back on Allow all; nothing goes to the host | – |
| `chat.permission-save-confirm` | Save confirmation | permission card, in place of the card actions, after Save for this project on a card whose patterns end in "and N more" or that does not show every request it answers | a group named by its text; Cancel takes the focus when it opens (Enter there saves nothing); Cancel or Escape closes it, the focus back on Save for this project; it closes by itself when the card shows all again, the focus then on the card (#135) | – |
| `chat.permission-save-confirm-text` | Save confirmation text | Save confirmation | "N patterns are not shown." where the patterns end in "and N more", "N commands are not shown." or "N requests are not shown." where requests are not shown ("N targets are not shown." on a card of one request), then "Save anyway?" ("1 pattern is not shown. …" for one), as when the confirmation opened or its requests last changed | – |
| `chat.permission-save-confirm-actions` | Save confirmation actions | Save confirmation | Save all and Cancel | – |
| `chat.permission-save-confirmed` | Save all | Save confirmation actions | "Save all N" ("Save for this project" on a card of one request): allows and saves each request the confirmation shows, N of them, never one that came later: runs `opencode.pending.allowAndSave` with those requests and the confirmation (#135). Inert for 0.75 s after the confirmation opened or its requests changed | `settling` |
| `chat.permission-save-cancel` | Cancel | Save confirmation actions | closes the confirmation, the focus back on Save for this project; nothing goes to the host | – |
| `chat.permission-save-confirm-hint` | Save hint | Save confirmation, below its actions | the save hint of the card actions, in the confirmation of Save (SPEC-PERM-09) | – |
| `chat.permission-save-confirm-manage` | Manage saved approvals | save hint of the Save confirmation | as `chat.permission-manage-saved` | – |
| `chat.permission-sending` | Sending | permission card, while its answer is on its way | "Sending..."; no live region, the card is `aria-busy` | – |

### Review cards

In review mode "per change" every edit waits for the user (SPEC-CHG-09, #358): a review card per held edit, a subagent's too, in arrival order with the permission cards. A card that does not show its change in full asks before Accept; Reject... opens a step like Deny.... The notes of held edits stay on their calls in the history.

![A review card of a subagent's edit of two files: both rows open with their diffs](ui/review-card.png)

![The confirmation of Accept on a card whose files changed since the agent proposed it, one with unsaved changes, with a diff too large for the card, and two more files](ui/review-confirm.png)

![A review card with a moved file and a file that is not UTF-8 and cannot be checked for changes of the user](ui/review-unknown.png)

![The reject step of a review card whose step has another request, feedback typed](ui/review-reject-step.png)

![Two held edits that cannot be shown: one with its input while its rule check runs, one without input](ui/review-missing.png)

![A review card whose Accept is on its way](ui/review-sending.png)

![Held edits in the history: one waits for review, one accepted, one rejected with the user's feedback, one rejected by the agent's rules](ui/review-notes.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.review-card` | Review card | pending cards, one per held edit request of the session or a subagent, in arrival order with the other cards; never grouped (one decision per call) | a group named "Review needed: <tool> <files>" (", from subagent X" for a subagent's edit; hidden characters as escapes); `opencode.pending.focusNext` moves the focus to it; inert while not connected; only Accept and Reject answer it (Allow, Deny and the grants never do), from its buttons or from `opencode.pending.accept` and `opencode.pending.reject` on the focused card. Escape closes its step, never rejects. States: its reject step is open (`rejecting`), the confirmation of Accept is open (`confirming`), the check of the request against the agent's deny rules runs (`checking`: Accept waits, Reject stays), or an answer is on its way (`sending`) | `sending`, `rejecting`, `confirming`, `checking` |
| `chat.review-heading` | Review heading | review card | the tool, "Review this change · N files", and "from subagent X" where a subagent asks | – |
| `chat.review-card-icon` | Review icon | review heading | Codicon `diff` | – |
| `chat.review-tool` | Tool | review heading | the tool that edits (`edit`, `write`, `apply_patch`); hidden characters as escapes | – |
| `chat.review-title` | Review title | review heading | "Review this change" and, with files, "· N files" ("· 1 file"), the files after the first 50 counted too | – |
| `chat.review-subagent` | From subagent | review heading, a subagent's edit | holds the link to the subagent | – |
| `chat.review-subagent-link` | Subagent link | from subagent | as `chat.permission-subagent-link`: opens the chat editor of the subagent that asks (`opencode.pending.openRequester`) | – |
| `chat.review-content` | Review content | review card | the files, or the note that the change cannot be shown; grey while a step of the card is open | `greyed` |
| `chat.review-files-label` | Files label | review content | "Files"; names the list | – |
| `chat.review-files` | Files | review content | the files of the edit, the first 50, as the request has them (`metadata.files`, or the diff of `apply_patch`); the host takes them from the pending request | – |
| `chat.review-file` | File | files | a file of the edit: its row, its notes and, open, its diff box; state: its kind | `added`, `modified`, `deleted` |
| `chat.review-file-line` | File line | file | the row and Open diff | – |
| `chat.review-file-toggle` | File row | file line, a file whose diff the card shows | a disclosure button: the path, the kind and "+N −M"; opens and closes the diff box (`opencode.chat.toggleBlock`); open at first on a card of up to 3 files | `expanded` |
| `chat.review-file-row` | File row without diff | file line, a file whose diff is too large for the card | the same row, read as its text, room where the chevron would be | – |
| `chat.review-file-spoken` | File text | file row | for a screen reader: the path, the kind and the line counts ("src/a.ts, modified, 2 lines added, 1 removed") | – |
| `chat.review-file-shown` | File row text | file row | the path and the counts, hidden from a screen reader (the file text reads them) | – |
| `chat.review-path` | Path | file row | the path, relative to the session's folder where it is in it; the folder is cut first; tooltip: the whole path; hidden characters as escapes | – |
| `chat.review-folder` | Folder | path | the folder of the path | – |
| `chat.review-name` | File name | path | the name of the file | – |
| `chat.review-counts` | Counts | file row | the kind and the line counts | – |
| `chat.review-kind` | Kind | counts | "added", "modified" or "deleted" | `added`, `modified`, `deleted` |
| `chat.review-lines` | Line counts | counts | "+N −M" | – |
| `chat.review-open-diff` | Open diff | file line | opens the workspace file against the content the agent proposes in a diff editor (`opencode.review.openHeldDiff` with the request and the file's index; the host builds both sides, the proposed one as an `opencode-after:` document, SPEC-CHG-04); "This file is not in a workspace folder" or "Open diff not available" where it cannot; inert while not connected | – |
| `chat.review-open-diff-icon` | Open diff icon | Open diff | Codicon `diff-single` | – |
| `chat.review-cut` | Cut note | file, a file whose diff is too large for the card | "Its diff is too large to show here. Open diff shows it." | – |
| `chat.review-unsaved` | Unsaved note | file, where an editor has unsaved changes to it | "This file has unsaved changes in the editor." (FR-CHG-07) | – |
| `chat.review-changed` | Changed note | file, where it changed since the agent proposed the edit | "This file changed since the agent proposed this edit." (the data-loss guard: OpenCode's `once` writes over it) | – |
| `chat.review-changed-icon` | Changed icon | changed note | Codicon `warning` | – |
| `chat.review-changed-text` | Changed text | changed note | the text of the note, in the foreground colour | – |
| `chat.review-unknown-file` | Not checked note | file, where the guard cannot check it (outside every workspace folder, a link, unreadable or too large, no session folder, no first read to compare with, e.g. after a reload, or a request not read from its ask: first listed by a resync, or held later than its ask, #368) and it has no unsaved changes | "This file cannot be checked for changes of yours."; Accept asks first, as for a changed file | – |
| `chat.review-unknown-file-icon` | Not checked icon | not checked note | Codicon `warning` | – |
| `chat.review-unknown-file-text` | Not checked text | not checked note | the text of the note, in the foreground colour | – |
| `chat.review-from` | Moved from | file, a move (`apply_patch`) | "Moved from <path>": the path Accept removes, relative to the session's folder where it is in it; hidden characters as escapes | – |
| `chat.review-lossy` | Not UTF-8 note | file, whose removed lines hold U+FFFD, or whose text as read holds it (the data-loss guard) | "This file is not UTF-8: accepting replaces bytes this card cannot show."; the file counts as not shown in full | – |
| `chat.review-lossy-icon` | Not UTF-8 icon | not UTF-8 note | Codicon `warning` | – |
| `chat.review-lossy-text` | Not UTF-8 text | not UTF-8 note | the text of the note, in the foreground colour | – |
| `chat.review-diff` | Diff box | open file | the diff box (`chat.diff`) of the file, from the pending request only (`diffQuery` with `held`), compact, no whole-file view | – |
| `chat.review-more` | More files | files, after the first 50 | "and N more" | – |
| `chat.review-missing` | Cannot be shown | review content, a request without the files of its edit | "This change cannot be shown." (OpenCode had no diff, e.g. an `oldString` it did not find) | – |
| `chat.review-missing-icon` | Cannot be shown icon | cannot be shown | Codicon `warning` | – |
| `chat.review-missing-text` | Cannot be shown text | cannot be shown | the text of the note, in the foreground colour | – |
| `chat.review-input-label` | Input label | review content, a change that cannot be shown whose call is in the store | "Input" | – |
| `chat.review-input` | Input | review content | the input of the call: up to 10 keys, each value cut at 4000 characters; hidden characters as escapes | – |
| `chat.review-input-item` | Input key | input | "key: value" | – |
| `chat.review-input-missing` | No input | review content, a change that cannot be shown whose call is not in the store | "Its input is not available." | – |
| `chat.review-overwrite` | Overwrite warning | review content, where files changed since the agent proposed the edit | "N files changed since the agent proposed this edit. Accepting overwrites your changes." ("1 file … your change.") | – |
| `chat.review-overwrite-icon` | Overwrite icon | overwrite warning | Codicon `warning` | – |
| `chat.review-overwrite-text` | Overwrite text | overwrite warning | the text of the warning, in the foreground colour | – |
| `chat.review-unknown` | Not checked warning | review content, where files cannot be checked (also those after the first 1000 of a call) | "N files cannot be checked for changes of yours. Accepting may overwrite them." | – |
| `chat.review-unknown-icon` | Not checked warning icon | not checked warning | Codicon `warning` | – |
| `chat.review-unknown-text` | Not checked warning text | not checked warning | the text of the warning, in the foreground colour | – |
| `chat.review-checking` | Checking note | review content, while the check against the agent's deny rules runs, or the first read of its files by the data-loss guard | "Checking whether this agent may edit files..."; while the check keeps failing, "This edit could not be checked against the agent’s rules: only Reject is possible."; while only the first read runs, "Checking the files of this change..."; Accept waits; a status | – |
| `chat.review-actions` | Review actions | review card | Accept and Reject... | – |
| `chat.review-accept` | Accept | review actions | the only primary button: replies `once` (`opencode.pending.accept`); the host answers only a held request pending in this chat editor's session tree, only what the card showed, and checks the files again first. Where the card does not show the change in full or a file changed, it opens the confirmation instead. Inert while checking, and for 0.75 s after the card appeared or its files changed (#135) | `settling` |
| `chat.review-reject` | Reject... | review actions, at the end | opens the reject step; nothing goes to the host | – |
| `chat.review-reject-step` | Reject step | review card, in place of the review actions | a group named by its heading; the feedback field takes the focus; Cancel or Escape closes it, the focus back on Reject... | – |
| `chat.review-reject-heading` | Reject heading | reject step | "Reject this change", or "Reject this change and N other requests of this step" where the step has other pending requests | – |
| `chat.review-step` | Step | reject step, where the step has other pending requests | the other requests a reject settles | – |
| `chat.review-step-item` | Step request | step | a request of the step by its text | – |
| `chat.review-feedback-label` | Feedback label | reject step | "Feedback for the agent (optional)"; names the feedback field | – |
| `chat.review-feedback` | Feedback | reject step | optional feedback for the agent, at most 10,000 characters (the host checks it too); Enter rejects with it, Shift+Enter is a new line; read-only while the answer is on its way | – |
| `chat.review-reject-hint` | Reject hint | reject step | "The agent gets your feedback and goes on." (without feedback the host sends "The user rejected this change.", so the agent goes on too) | – |
| `chat.review-reject-actions` | Reject step actions | reject step | Reject and Cancel | – |
| `chat.review-reject-send` | Reject | reject step actions | replies `reject` with the feedback and the requests of the step the user saw (`opencode.pending.reject`). Inert for 0.75 s after the step opened or its requests changed | `settling` |
| `chat.review-reject-cancel` | Cancel | reject step actions | closes the reject step; nothing goes to the host | – |
| `chat.review-confirm` | Accept confirmation | review card, in place of the review actions, after Accept on a card that does not show the change in full or whose file changed | a group named by its text; Cancel takes the focus when it opens; Cancel or Escape closes it, the focus back on Accept; it closes by itself when nothing is left to confirm | – |
| `chat.review-confirm-text` | Confirmation text | Accept confirmation | "This change cannot be shown.", "N files are not shown in full.", the overwrite warning, the not checked warning, then "Accept anyway?" | – |
| `chat.review-confirm-actions` | Confirmation actions | Accept confirmation | Accept anyway and Cancel | – |
| `chat.review-confirm-accept` | Accept anyway | confirmation actions | replies `once` with what the user confirmed (not shown in full; the indexes of the files it showed as changed or not to be checked, and the host refuses when its fresh read finds another); only the webview's message passes it, never the command's arguments. Inert for 0.75 s after the confirmation opened or what it confirms changed | `settling` |
| `chat.review-confirm-cancel` | Cancel | confirmation actions | closes the confirmation; nothing goes to the host | – |
| `chat.review-sending` | Sending | review card, while its answer is on its way | "Sending..."; the card is `aria-busy` | – |

### Form cards

The questions of the `question` tool while OpenCode retries by itself, a form of a subagent with every type of field and an error at a field, the dismiss step, and answers on their way (SPEC-PERM-05).

![Questions waiting, with the retry countdown](ui/form-questions.png)

![A form card with every type of field and an error](ui/form-card.png)

![The dismiss step of the questions, no reason typed](ui/form-dismiss-step.png)

![Questions whose answers are on their way](ui/form-sending.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.form-card` | Form card | pending cards, one per form (the questions of a `question` call, or a form an MCP server asks for) of the session or a subagent, in arrival order with the permission cards | a group named "Question waiting: …" (with ", from subagent X" for a subagent's form); `opencode.pending.focusNext` moves the focus to it; Submit, Dismiss... and the dismiss step's Dismiss inert while not connected. When it goes with the focus in it, the card after it takes the focus, the first when it was the last, else the input box. Escape in the card never dismisses it. States: its dismiss step is open (`dismissing`, #135), or its answer is on its way, or waits until OpenCode says it is settled | `sending`, `dismissing` |
| `chat.form-heading` | Form heading | form card | the title and who asks | – |
| `chat.form-icon` | Form icon | form heading | a speech bubble, in the colour of the permission card's shield | – |
| `chat.form-title` | Form title | form heading | "Questions" for the `question` tool, else the form's title | – |
| `chat.form-subagent` | Form subagent | form heading | "from subagent X", for a subagent of a subagent "from subagent X (under Y)": a subagent asks, answered from its parent's card (SPEC-SUB-03) | – |
| `chat.form-subagent-link` | Form subagent link | form subagent | the same text as a link, as `chat.permission-subagent-link` is on a permission card: runs `opencode.pending.openRequester` | – |
| `chat.form-fields` | Fields | form card | a fieldset of the fields in order, the first 100 (then "and N more"); a field whose `when` does not hold is not shown, and shows as soon as it holds (AC-2). While the dismiss step is open it is disabled: the fields stay in view, greyed and not editable, their answers kept (#135) | – |
| `chat.form-field` | Field | fields | one field: its label, description, control and error. State: the answer cannot go as it is (Submit checked it, or OpenCode refused it); it takes the focus, and its control is `aria-invalid` and described by the error | `invalid` |
| `chat.form-label` | Field label | field, or the legend of a choice | the field's title (of a question, its header), else its key; names the control | – |
| `chat.form-required` | Required | field label | "(required)"; the control is `aria-required` | – |
| `chat.form-description` | Field description | field | what the field asks (of a question, the question itself); describes the control | – |
| `chat.form-text` | Text | field of type `string` without choices | multi-line; Enter is a new line | – |
| `chat.form-number` | Number | field of type `number` or `integer` | a single-line text, checked as typed on Submit (a number, a whole number, the minimum and maximum); Enter submits | – |
| `chat.form-checkbox` | Checkbox | field of type `boolean` | checked or not; its label next to it | – |
| `chat.form-choices` | Choices | field of type `string` with options, or `multiselect` | a fieldset named by its legend: a radio group for one answer (also a `multiselect` of at most one), checkboxes for several; the first 1000 options (then "and N more") | – |
| `chat.form-option` | Option | choices, boolean field | a radio button or checkbox with its label | – |
| `chat.form-option-input` | Option control | option | the radio button or checkbox; arrow keys move within a radio group | – |
| `chat.form-option-text` | Option text | option | the label and the description of an option | – |
| `chat.form-option-label` | Option label | option text | what the option says | – |
| `chat.form-option-description` | Option description | option text | what the option means | – |
| `chat.form-own-text` | Own answer | choices that take one (a question always does) | "Own answer": typed instead of a choice (one answer) or besides the choices (several); typing chooses it; Enter submits | – |
| `chat.form-external` | External field | field of type `external` | answered outside the chat editor: its title, description and link | – |
| `chat.form-external-note` | External note | external field | "Answered outside the chat editor." | – |
| `chat.form-link` | External link | external field, if its URL is http(s) | opens the URL through VS Code, which asks first for a site the user has not trusted; while the dismiss step is open it is text and opens nothing (#135) | – |
| `chat.form-field-error` | Field error | field, while invalid | why the answer cannot go: "Answer this field.", "Enter a number.", "At least 3." and so on, or OpenCode's refusal of the field; never the answer itself | – |
| `chat.form-more` | More | fields, choices | "and N more": the last line of a list the host cut | – |
| `chat.form-actions` | Form actions | form card, while the dismiss step is not open | Submit, the only primary button, first; Dismiss... last, at the row's end (#135) | – |
| `chat.form-submit` | Submit | form actions | checks the answers, then sends them: runs `opencode.pending.submitForm`; with an error, the first invalid field takes the focus and nothing is sent; answers longer than 262,144 characters in all are not sent, and the action error says so | – |
| `chat.form-dismiss` | Dismiss... | form actions, last | opens the dismiss step in place of the form actions (#135); sends nothing | – |
| `chat.form-dismiss-step` | Dismiss step | form card, in place of the form actions, after Dismiss... | a group named by its heading; the reason field takes the focus when it opens; Cancel or Escape closes it, the fields editable again with their answers, the focus back on Dismiss..., the reason kept until the card goes (also while the chat editor is hidden) (#135) | – |
| `chat.form-dismiss-heading` | Dismiss heading | dismiss step | "Dismiss these questions" for the `question` tool, else "Dismiss this form"; names the step | – |
| `chat.form-reason-label` | Reason label | dismiss step | "Reason for the agent (optional)"; names the reason field | – |
| `chat.form-reason` | Reason | dismiss step | an optional reason for the agent, sent with Dismiss, at most 10,000 characters; Enter is a new line; read-only while the answer is on its way | – |
| `chat.form-dismiss-hint` | Dismiss hint | dismiss step, below the reason | "Without a reason the turn stops." or, with a reason typed, "The agent gets your reason and goes on." (on a subagent's card: the subagent's turn); describes the reason field and Dismiss | – |
| `chat.form-dismiss-actions` | Dismiss step actions | dismiss step | Dismiss and Cancel | – |
| `chat.form-dismiss-send` | Dismiss | dismiss step actions | "Dismiss and stop" without a reason (the turn ends), "Dismiss" with one (the agent gets it and goes on): runs `opencode.pending.dismissForm`. Inert for 0.75 s after the step opened (#135) | `settling` |
| `chat.form-dismiss-cancel` | Cancel | dismiss step actions | closes the dismiss step, the focus back on Dismiss...; nothing goes to the host | – |
| `chat.form-sending` | Sending | form card, while its answer is on its way | "Sending..."; no live region, the card is `aria-busy` | – |

### Queue

Messages sent while the session works wait in OpenCode's queue; after a Stop they are held until sent or removed (SPEC-CHAT-05, -07). Here five held messages, of which the queue lists the first three (one with attachments) and says "and 2 more", and the question a send asks while messages are held.

![Five held messages after a Stop, the first three listed, one with attachments](ui/queue-held.png)

![A send while messages are held: the question whether they go first](ui/queue-question.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.queue` | Queue | pending cards, last, while the session has queued or held messages (from this chat editor, the TUI or any other client) | a group named by its title; the messages OpenCode delivers one turn each after the running one, oldest first. When it goes with the focus in it, the pending area passes the focus on: its first card, else the input box. State: the messages are held (after a Stop, also while it is under way) | `held` |
| `chat.queue-heading` | Queue heading | queue | the icon and the title | – |
| `chat.queue-icon` | Queue icon | queue heading | a numbered list while queued, pause while held; hidden from screen readers | – |
| `chat.queue-title` | Queue title | queue heading | "N queued messages", or "N held messages"; names the queue | – |
| `chat.queue-hint` | Queue hint | queue, below the heading | what happens to them: "Sent after the current answer, oldest first, one turn each.", "Held: they wait until you send or remove them." (not "after Stop": the page cannot tell a Stop from another way to idle), or, while a subagent still works, that its result sends them | – |
| `chat.queue-actions` | Queue actions | queue, while messages are held or from two messages, while the question is not open | Send queue now and Remove all | – |
| `chat.queue-send-now` | Send queue now | queue actions, while held | OpenCode delivers the held messages, oldest first, one turn each: runs `opencode.queue.sendNow`; inert while a Stop is under way, not connected or while it or Remove all is on its way (a double click sends once) | – |
| `chat.queue-remove-all` | Remove all | queue actions, from two messages | removes every queued message, also those the queue does not list: runs `opencode.queue.removeAll`; says how many were not removed; inert while it or Send queue now is on its way (a double click removes once); a screen reader hears "Queued messages removed." | – |
| `chat.queue-list` | Queue list | queue | the first 200 messages, oldest first; scrolls after five rows | – |
| `chat.queue-item` | Queued message | queue list | one row: its text, its attachments, Edit and Remove. When it goes with the focus on its Edit or Remove, the same button of the message that follows it takes the focus (by its place in the list before it went), else of the one before, else the input box. State: its Edit or Remove is on its way; its buttons wait | `removing` |
| `chat.queue-text` | Message text | queued message | the text on one line, cut with an ellipsis (the first 200 characters, the last the ellipsis; the tooltip repeats the cut text, not more); a message of files, subagents or skills only says "(no text)"; describes Edit and Remove | – |
| `chat.queue-attachments` | Attachments | queued message, if it has files, subagents or skills | "1 attachment", "N attachments" | – |
| `chat.queue-edit` | Edit | queued message | removes the message from the queue and puts its text back in the draft, its files and subagents back in the chips row (checked again by the host, #194), the focus in the input box: runs `opencode.queue.edit`. A message with skills or with files that cannot come back as chips, or one that fails the check again, is refused before anything is removed (the action error says why), and so is one whose text and the draft would be over 262,144 characters together, or whose attachments and the chips row would be over 100 items together. If OpenCode delivered it first, the action error says so and nothing is added; if it is not certain whether it was removed, the text comes back and a warning says so | – |
| `chat.queue-edit-icon` | Edit icon | Edit | a pencil, hidden from screen readers | – |
| `chat.queue-remove` | Remove | queued message | removes the message from the queue: runs `opencode.queue.remove`; a screen reader hears "Message removed." | – |
| `chat.queue-remove-icon` | Remove icon | Remove | a cross, hidden from screen readers | – |
| `chat.queue-more` | More | queue, below the list | "and N more": the messages the queue does not list | – |
| `chat.queue-held-step` | Held question | queue, in place of the queue actions, after Send or Enter while messages are held | a group named by its heading; "Send all" takes the focus when it opens; Cancel or Escape (not while composing text, IME) closes it, the draft kept, the focus back in the input box (decision 2.1 of #15) | – |
| `chat.queue-held-heading` | Held question heading | held question | "N held messages will be sent first."; names the step | – |
| `chat.queue-held-actions` | Held question actions | held question | Send all, Remove held and send, Cancel | – |
| `chat.queue-send-all` | Send all | held question actions | sends the held messages, then the draft, each in its own turn: runs `opencode.queue.sendAll`; with an empty draft the action error says the input box is empty | – |
| `chat.queue-remove-held` | Remove held and send | held question actions | removes the held messages, then sends the draft; if one is not removed, nothing is sent and the action error says how many: runs `opencode.queue.removeHeldAndSend`; with an empty draft the action error says the input box is empty | – |
| `chat.queue-held-cancel` | Cancel | held question actions | closes the question; nothing goes to the host | – |

### Hints and errors above the input box

Everything the input area can say at once: no provider, not connected, a failed send and a draft that is too long.

![The input area with a provider hint, a connection notice, a send error and a draft that is too long](ui/input-area.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.provider-hint` | Provider hint | input area, when no model provider is set up | "No model provider is set up in OpenCode." (SPEC-CFG-09); never blocks Send | – |
| `chat.provider-hint-text` | Provider hint text | provider hint | the hint in words | – |
| `chat.provider-guide` | How to set one up | provider hint | opens the user guide at provider login: runs `opencode.guide.open` | – |
| `chat.provider-login` | Log in | provider hint | opens the login terminal: runs `opencode.auth.login` | – |
| `chat.send-blocked` | Send blocked | input area, while not connected | Send waits for the connection; the draft is kept (SPEC-CHAT-05) | – |
| `chat.too-long` | Too long | input area, while the draft is too long | the draft is longer than a message may be; Send does nothing | – |
| `chat.action-error` | Action error | input area | why the last send, stop, retry, continue or change of the approval mode failed, with OpenCode's message | – |

### Interrupted session

The session worked when OpenCode stopped (SPEC-INST-07): the notice above the input box offers Continue. Any new message clears it.

![The input area of an interrupted session with the notice and Continue](ui/interrupted.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.interrupted-notice` | Interrupted notice | input area, while the session's status is Interrupted | "Interrupted when OpenCode stopped.", with Continue for a main session; a subagent's notice has none (its main session continues it) | – |
| `chat.interrupted-text` | Interrupted text | interrupted notice | the notice in words | – |
| `chat.continue` | Continue | interrupted notice of a main session | sends "Continue where you left off.": runs `opencode.chat.continueInterrupted`; inert while not connected and while a Continue, a Retry or a message is on its way | – |

### Revert

A staged revert (SPEC-CHG-07): the files are back as they were before the chosen message, the messages from it on are dimmed and stay until the next message makes the revert final. The banner above the input box says so and offers "Undo revert", which restores the files and the messages. `/undo` and `/redo` step one message back and forth.

![A staged revert: the reverted messages dimmed, the banner with Undo revert above the input box](ui/revert.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.revert-notice` | Revert notice | input area, while a revert of the session is staged | "Reverted to before a message. The later messages are dimmed." and that the next message makes it final ("Sending the held messages makes the revert final." while messages are held), with Undo revert; also after a reload and for a revert another client made | – |
| `chat.revert-text` | Revert text | revert notice | the notice in words | – |
| `chat.undo-revert` | Undo revert | revert notice | restores the files and the messages: runs `opencode.session.undoRevert`, which asks first when files changed since the revert (FR-CHG-05); inert while the session or a subagent works, while not connected and while a revert is on its way | – |

### Input box

The draft, the approval mode picker, the key hint and Send.

![The input box with a draft](ui/input-bar.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.input-row` | Input row | input area, bottom | one box: the context chips, the input box, and the input toolbar below it | – |
| `chat.input` | Input box | input row | the draft (SPEC-CHAT-06); one line, growing with its content up to ten lines (at most 30% of the window's height, #98), then it scrolls; described by the key hint (not drawn). Its hint and its accessible name are one text that follows the state: idle "Ask OpenCode"; working "Queue a message: it is sent when OpenCode is done"; held "Queue a message: it is sent after the held messages" (#202); empty, it is one line high whatever its hint (a longer one is cut at its edge). In a subagent's chat editor it is `readonly` with `aria-readonly` while the subagent works, its hint and name "The subagent is working. You can answer its requests above."; the draft stays; while the subagent is idle its hint is "Messages go to this subagent. When it is done, its main session gets the answer too.". While the completion popup is open it is the popup's combobox (`role="combobox"`, `aria-expanded`, `aria-controls`, `aria-activedescendant` naming the active entry) and keeps the focus; the keys follow the order of SPEC-CHAT-02 | – |
| `chat.input-toolbar` | Input toolbar | input row, below the input box | the controls, the status slot, and, at the right, Stop (while the session or a subagent works) as the last button with Queue (the session itself works) or Send left of it, else Send alone (#219); one line, nothing wraps, no control lies over another, down to 320 px. The narrow layout (#216, SPEC-CHAT-02): every picker keeps at least its icon and chevron, its text is cut first, then the usage gives way; at 720 px and less Send, Queue and Stop show their icon only; at 480 px and less the pickers and the session grants show their icon only too, and the usage its context fill only. A control that shows its icon only keeps its whole text as its accessible name and tooltip | – |
| `chat.input-controls` | Input controls | input toolbar, left | the slots of the controls in the order `[+] [/] Agent Model Approval` (SPEC-CHAT-02), light buttons with an icon and the value only, more space between them (#202); an empty slot renders nothing, so this version shows the `+`, the `/` and the agent, model and approval mode pickers of a known session only. Its controls are items of the toolbar's own row (no box of its own, #216), so each keeps its smallest width | – |
| `chat.key-hint` | Key hint | input toolbar, for screen readers only | "Enter to send · Shift+Enter for a new line", while the session works "Enter to queue · Shift+Enter for a new line": the default keys (Send can be rebound); visually hidden since #202, it is the accessible description of the input box | – |
| `chat.input-status` | Input status | input toolbar, before Send, Queue or Stop | a slot: the pill of the running subagents while any work (`chat.agents`, SPEC-SUB-04, issue 301), then the usage of the session and its subagents once it has an answer (SPEC-CHAT-14; the cost only above 0, #202); empty before | – |
| `chat.send` | Send | input toolbar, left of Stop while only subagents work or a Stop is under way; at the right end while nothing works; not while the session itself works (Queue stands there) | sends the draft: runs `opencode.chat.send` (SPEC-CHAT-05); the tooltip is "Send (Enter)"; while messages are held the queue asks first whether they go first (SPEC-CHAT-07). While the session works, Enter and the command put the draft in the queue. The same element as Queue, so the focus stays when the one turns into the other (#219). "Send" is its accessible name; at 720 px and less it shows its icon only (#216) In a subagent's chat editor while the subagent works it is inert (`aria-disabled`): the host would refuse the message anyway (SPEC-SUB-06) | – |
| `chat.send-icon` | Send icon | Send | the paper plane (`send`); hidden from screen readers | – |
| `chat.send-text` | Send text | Send | "Send"; hidden at 720 px and less (#216) | – |
| `chat.queue-button` | Queue | input toolbar, left of Stop, while the session itself works (#193, #202, #219) | puts the draft in the queue: runs `opencode.chat.send` as Send does (SPEC-CHAT-05, -07), "Queue (Enter)" as its tooltip; two plain buttons, no split button; the text box says "Queue a message: it is sent when OpenCode is done". Inert while not connected (`aria-disabled`), as Stop; it is the same element as Send, so the focus stays when the session is done and Send takes its place. "Queue" is its accessible name; at 720 px and less it shows its icon only (#216) Inert too while the subagent of a subagent's chat editor works (SPEC-SUB-06) | – |
| `chat.queue-button-icon` | Queue icon | Queue | the ordered list (`list-ordered`), as the queue's card has it; hidden from screen readers | – |
| `chat.queue-button-text` | Queue text | Queue | "Queue"; hidden at 720 px and less (#216) | – |
| `chat.stop` | Stop | input toolbar, always the last button at the right end, while the session or a subagent works, and while a Stop that was shown is under way (#219); Queue or Send stands left of it. The only Stop: the activity row has none | stops the session and its subagents: runs `opencode.chat.cancel` (SPEC-CHAT-07, SPEC-SUB-05); "Stopping..." and inert while a Stop is under way, inert while not connected (`aria-disabled`). Its text is its accessible name and tooltip; at 720 px and less it shows its icon only (#216). When it goes while it has the focus (nothing works any more), Send takes the focus | `stopping` |
| `chat.stop-icon` | Stop icon | Stop | the stop square (`debug-stop`), hidden from screen readers | – |
| `chat.stop-text` | Stop text | Stop | "Stop", or "Stopping..." while a Stop is under way; hidden at 720 px and less (#216) | – |

### Context chips

What goes with the next message (SPEC-CHAT-09, FR-CTX-05, #168): files, folders and lines that Send to OpenCode, Fix with OpenCode and the `+` added, and subagents. The host checks each one when it adds it and again when the message is sent; a sent message takes them along and the row empties.

![The input box with chips of every kind, three with a badge (ignored, unsaved, sensitive), and the text Fix with OpenCode put in the draft; the focus on a remove button](ui/context-chips.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.context-chips` | Context chips | input row, above the input box, while there are chips | a toolbar named "Context" of at most 100 chips, wrapping onto more rows, described by its keys (so a screen reader passes the arrow keys through); its remove buttons are one tab stop: the arrow keys move between them, Home and End go to the first and last, Delete or Backspace removes the chip | – |
| `chat.context-chips-keys` | Chips keys | context chips, for screen readers only | "Arrow keys move between the items; Delete removes one.": the description of the toolbar; not there when the host sends no such string (an older host) | – |
| `chat.context-chip-hint` | Badge meaning | context chips, for screen readers only, once per badge in the row | what a badge means, as its tooltip says it: the description of the remove buttons of the chips with that badge, so it is heard without hovering; `agent`: once if a subagent chip is in the row, what the chip does (stored with the message, OpenCode does not call the subagent) | `ignored`, `unsaved`, `sensitive`, `agent` |
| `chat.context-chip` | Context chip | context chips, one per item | one item: its icon (its kind), its label, its badges and its remove button; the whole label as its tooltip | – |
| `chat.context-chip-icon` | Chip icon | context chip, first | the kind: `file`, `folder`, `list-selection` (lines) or `hubot` (a subagent); hidden from screen readers | – |
| `chat.context-chip-label` | Chip label | context chip | the path relative to its workspace folder (a folder ends with `/`, lines follow as `:3-10`), `@name` for a subagent; cut with "…" where the row is too narrow | – |
| `chat.context-chip-badge` | Chip badge | context chip, after the label | "ignored": the ignore rules of the repository match it, it is sent because you added it (FR-CTX-07); "unsaved": its editor had unsaved changes, the text of the editor is sent; "sensitive": its name, or its link target's, says it may hold secrets (`.env`, `*.pem`, `.ssh/`; SPEC-CHAT-09, #196), with or without Git. The meaning as its tooltip | `ignored`, `unsaved`, `sensitive` |
| `chat.context-chip-remove` | Remove chip | context chip, last | "Remove src/a.ts, lines 3 to 10", with the badges ("Remove .env, ignored, sensitive"), described by what the badges mean: runs `opencode.chat.removeContext` for this chip (named by a digest of what it names, not by its place in the row); the focus goes to the next chip's remove button, else the one before, else the input box | – |
| `chat.context-chip-remove-icon` | Remove icon | remove chip | the cross (`close`), hidden from screen readers | – |
| `chat.context-add` | Add context | input controls, first, of a known session | "Add Context...": runs `opencode.chat.addContext`, a Quick Pick of "Files and Folders...", "Selection" and "Open Editors..."; inert (`aria-disabled`) while the subagent of a subagent's chat editor works (SPEC-SUB-06) | – |
| `chat.context-add-icon` | Add context icon | add context | the plus (`add`), hidden from screen readers | – |

### Model and agent

The agent and model pickers of the input toolbar, and the header's "model · agent", which opens them (SPEC-CFG-07). Both lists are the page's own, above the toolbar, as the approval mode's (#204, the rule for dialogs in [SPEC-CHAT-02](specs/chat-editor.md)); the model list has a filter on top. The Command Palette's Select Model and Select Agent show a Quick Pick with the same entries.

![The agent list open above the toolbar with its agent and model pickers, the header's model and agent as buttons](ui/pickers.png)

![The model list open above the toolbar: the filter, the models in groups by provider with the current one checked, the same model of a second provider, "Not set up" last, and the status line](ui/model-list.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.agent-select` | Agent | input controls, of a known session whose host sends the pickers | the agent picker and its list | – |
| `chat.agent-picker` | Agent picker | agent | none in the chat of a subagent session (SPEC-CFG-07); an icon and the agent with a capital first letter ("Build"), "Default agent" while none is known; its accessible name and the first line of its tooltip are "Agent: Build", the second "Applies from the next model step." ("No agents available." when the list is empty, then `aria-disabled`); a button that opens the list of the agents (`aria-haspopup="listbox"`, `aria-expanded`); Enter, Space, Down or Up open it too, and so does the header's agent (the Command Palette's `opencode.session.selectAgent` shows a Quick Pick, #204). State: the list is open | `expanded` |
| `chat.agent-picker-icon` | Agent icon | agent picker | the robot (`hubot`), hidden from screen readers | – |
| `chat.agent-picker-text` | Agent text | agent picker | the agent ("Build"); cut with "…" before the toolbar overflows | – |
| `chat.agent-picker-chevron-icon` | Agent chevron | agent picker | the chevron (`chevron-down`) of a drop-down, hidden from screen readers | – |
| `chat.agent-list` | Agent list | above the toolbar, while open | a listbox of the agents the host sends (mode `primary` or `all`, not hidden; at most 200), named "Agent", with the focus while open: Up, Down, Home and End move, Enter and Space choose, Escape and Shift+Tab close it; Tab moves the focus on and the list closes as the focus leaves it, without choosing; a click outside closes it; it scrolls when it is taller than 40 % of the window. Choosing runs `opencode.session.selectAgent` with the agent; the picker shows the agent the host sends | – |
| `chat.agent-option` | Agent option | agent list, one per agent | the agent, `aria-selected` for the current one. State: the keyboard or the mouse is on it | `active` |
| `chat.agent-option-mark` | Option mark | agent option, first | the column of the check mark, so the texts line up | – |
| `chat.agent-check-icon` | Check mark | option mark, of the current agent | the check mark (`check`), hidden from screen readers | – |
| `chat.agent-option-text` | Option text | agent option | the name and the description of the agent | – |
| `chat.agent-option-label` | Option name | option text | the agent's name with a capital first letter; a long one breaks | – |
| `chat.agent-option-description` | Option description | option text, if the agent has one | the description of the agent, cut to 300 characters | – |
| `chat.agent-more` | More agents | after the last option of the agent list, when the list is cut | "{0} more agents are not listed." | – |
| `chat.model-select` | Model | input controls, of a known session whose host sends the pickers | the model picker | – |
| `chat.model-picker` | Model picker | model | none in the chat of a subagent session (SPEC-CFG-07); an icon and the model ("Claude Sonnet 5.5", the model as the header reads it), "Default model" while none is known; its accessible name and the first line of its tooltip are "Model: Claude Sonnet 5.5 (Anthropic)" (the provider only where the catalog names it), the second "Applies from the next model step." A button that opens the model list (`aria-haspopup="listbox"`, `aria-expanded`; #204); Down or Up open it too, and so does the header's model. A host that sends no strings of the list keeps the Quick Pick of `opencode.session.selectModel` (`aria-haspopup="dialog"`). State: the list is open | `expanded` |
| `chat.model-picker-icon` | Model icon | model picker | the sparkle (`sparkle`), hidden from screen readers | – |
| `chat.model-picker-text` | Model text | model picker | the model; cut with "…" first when the toolbar is narrow | – |
| `chat.model-picker-chevron-icon` | Model chevron | model picker | the chevron (`chevron-down`) of a drop-down, hidden from screen readers | – |
| `chat.model-popup` | Model list popup | above the toolbar, from its left edge, while the model list is open | the filter, the list and its status line (SPEC-CFG-07, #204); opening it asks the host for the models (`modelsQuery` without a `filter`, which reads the catalog again, #210) and shows "Loading models..." until they come; a change of the filter is a new query with the filter after 150 ms of rest (#218), and the list keeps the previous answer until the newest comes; at most half the window high, the list scrolls. A press in it leaves the focus in the filter; a click outside, Escape, Shift+Tab or the focus leaving it close it without choosing, and the focus goes back to what opened it | – |
| `chat.model-filter` | Filter models | model list popup, top | a text field, "Filter models", with the focus while the list is open: the combobox of the list (`role="combobox"`, `aria-controls`, `aria-activedescendant` naming the active entry). Typing filters, on the host (#218): every word must be in the model's name, its provider or its ID, or in the name of a provider that is not set up; the first match is active; at most 200 characters (`maxLength`). Up, Down, PageUp and PageDown move over the entries of all groups; Home and End move the caret, as the ARIA editable combobox pattern has it (#218); Enter chooses (while the list is still the answer to an older filter, Enter sends the query at once and chooses nothing, and Up, Down, Page Up and Page Down are ignored); Escape and Shift+Tab close; the page and VS Code see none of these keys | – |
| `chat.model-list` | Model list | model list popup, below the filter, while something matches | a listbox named "Models" (the shared list of the pickers): a group per provider in the order the host sends, then "Not set up"; at most 500 models, the filter reaches the rest. The active entry is the selected one (as in the completion popup); the current model says so in its name and has the check mark | – |
| `chat.model-group` | Model group | model list, one per provider, and one for the providers that are not set up | a group of options, named by its heading | – |
| `chat.model-group-label` | Model group heading | model group, top | the provider's name ("Anthropic"; a long one breaks), or "Not set up" | – |
| `chat.model-group-options` | Model group options | model group | the options of the group | – |
| `chat.model-option` | Model option | model group, one per model | a model. Its accessible name is "Claude Sonnet 5.5, Anthropic", the current one "Claude Sonnet 5.5, Anthropic, current" (`chat.model-option-name`); its description the provider and what OpenCode says of it. The same model ID of two providers is two options (#191). Enter or a click runs `opencode.session.selectModel` with `{model}` (provider and model ID), which switches the session to that model of the catalog. State: the keyboard or the mouse is on it | `active` |
| `chat.model-login-option` | Provider to set up | "Not set up" group, one per provider that has no credentials | the provider's name, "Log in to use its models" as its description; choosing it runs `opencode.provider.login` (FR-CFG-03). State: the keyboard or the mouse is on it | `active` |
| `chat.model-option-mark` | Option mark | each option of the model list, first | the column of the check mark, so the texts line up | – |
| `chat.model-check-icon` | Check mark | option mark, of the current model | the check mark (`check`), hidden from screen readers | – |
| `chat.model-option-text` | Option text | each option of the model list | the name, then the description: on one line where the list is wide enough | – |
| `chat.model-option-name` | Option name for screen readers | option text, visually hidden | the accessible name of the option: "Claude Sonnet 5.5, Anthropic", the current one "Claude Sonnet 5.5, Anthropic, current", a provider to set up its name; the visible name and the description are hidden from screen readers, so the name is this text only | – |
| `chat.model-option-label` | Option label | option text | the model's name, or the provider's, as seen; hidden from screen readers (the option name says it); a long one breaks | – |
| `chat.model-option-description` | Option description | option text | the provider, the model's ID (left out where the name is the ID; a long ID wraps whole, #218) and, where OpenCode says it, the context limit and the price ("Anthropic · claude-sonnet-5-5 · 200K context · $3 in, $15 out per 1M tokens"); "Log in to use its models" for a provider that is not set up; the option's accessible description, hidden from screen readers as text | – |
| `chat.model-status` | Model list status | model list popup, bottom, when there is something to say | "Loading models..." (`searching`), "No models. Log in to a provider, or try again in a moment." (`no-models`), "No model matches the filter." (`no-matches`), "{0} more models match. Type to narrow the list.", "{0} more models are not listed." and "{0} more providers that are not set up are not listed." (`more`); the input box's polite announcer says, once per answer that changes it, "{0} models" (the models that match, not the providers that are not set up; "{0} model" for one), with the `more` text where the list is cut, or "No model matches the filter.", never "Loading" | `searching`, `no-models`, `no-matches`, `more` |

### Usage indicator

What this session used (SPEC-CHAT-14): in the status slot of the input toolbar, "12.6k tokens · $0.0116 · context 34 %". The tokens and the cost are the total of the session and its subagents (v0.6.0, #302); the context fill is the latest answer's tokens over the context window of its model; while the window is not known it says "context n/a". It shows after the first answer, and not at all on a host that sends no strings. The hover text and a description for screen readers give every token kind and the figures in full, and with subagents split the total into "This session" and "Subagents (n)". In the narrow layout (480 px and less) the indicator keeps the fill only, or the tokens while the window is unknown.

![The input toolbar with the usage of the session](ui/usage.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.usage-slot` | Usage slot | input status slot, after the agents pill, once the session has an answer | the room of the usage beside the pill: the usage gives way here before the pill does | – |
| `chat.usage` | Usage | input status slot | the usage of the session (`role="group"`) | – |
| `chat.usage-tokens` | Usage tokens | usage | all tokens of the session as OpenCode counts them: "12.6k tokens" | – |
| `chat.usage-cost` | Usage cost | usage | the cost of the session in US dollars: "$0.0116"; not drawn at 0 (the tooltip and the usage detail still say "Cost: $0.00") | – |
| `chat.usage-context` | Usage context | usage | the context fill: "context 34 %", or "context n/a" while the window of the model is unknown | – |
| `chat.usage-context-label` | Usage context label | usage context | the words around the figure ("context"); the narrow layout drops them | – |
| `chat.usage-context-value` | Usage context value | usage context | the fill as a whole percent, ">999 %" beyond | – |
| `chat.usage-separator` | Usage separator | usage | " · ", hidden from screen readers | – |
| `chat.usage-detail` | Usage detail | usage | every token kind and the figures in full, visually hidden, read once (no `aria-describedby`); with subagents also "This session: …" and "Subagents (n): …" | – |

### Running subagents

The "N agents" pill and the list of the running subagents (SPEC-SUB-04, FR-SUB-01, FR-SUB-02, issue 301): in the status slot of the input toolbar, before the usage. It replaces the activity row's "N subagents are working" line; Stop stays in the toolbar. A row of the list only opens the subagent's chat: no Stop per row. The host sends the rows (`ViewSession.runningAgents`: at most 200, in the order of the tree); the agent and the task of a row are outside text, cut by the host (100 and 300 characters) with the bidi controls shown as escapes, and drawn as text nodes. A row's Open names the subagent by its session ID; the host checks that it is below this chat's session in its own store before it opens anything, so a forged, unknown or foreign ID opens nothing.

![The input toolbar with the pill "3 agents" and a bell while one waits](ui/agents-pill.png)

![The same in a medium window: the pill is its icon and its number](ui/agents-pill-short.png)

![The list of the running subagents: three levels, a waiting one, a long task, "and 3 more"](ui/agents-list.png)

![The list when no subagent is left](ui/agents-list-empty.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.agents` | Running subagents | input status slot, before the usage, while at least one subagent works (or while its list is open) and the host sends the texts | the pill and its list; nothing at 0 subagents, nothing for a host without the texts (the activity row says "N subagents are working" then) | – |
| `chat.agents-button` | Agents pill | running subagents | "1 agent" or "N agents" (DE "1 Agent", "N Agenten"; from 1,000 "999+ agents") with the `organization` icon; its accessible name and the first line of its tooltip are that text, with ", N is waiting for you" or ", N are waiting for you" (DE "wartet", "warten") while subagents wait; a button that opens the list (`aria-haspopup="listbox"`, `aria-expanded`): a click, Enter or Space; Down and Up open it too. What it shows depends on the room, as the fixed pickers do (SPEC-CHAT-02): the whole text from 72em of the input box's width (83em with the session grants), else the icon and the number, at every width; the exceptions are the icon only, the bell in the icon's place while one waits, where the toolbar with the pill at its widest has no room for the number (`toolbar-widths.spec.ts`): with the session grants below 74em, below 23em, above 480 px of the window and below 41em (the pickers' texts are back) and, with Queue, above 720 px and below 57em (its text is back); the toolbar's gaps are halved below 74em while the pill stands there. State: the list is open | `expanded` |
| `chat.agents-icon` | Agents icon | agents pill | the `organization` icon, as in the Status Bar; hidden from screen readers | – |
| `chat.agents-text` | Agents text | agents pill | "3 agents"; shown only where there is room for the whole text (see the pill) | – |
| `chat.agents-count` | Agents count | agents pill | &", "999+"); shown where the whole text is not (see the pill), except in the icon-only windows | – |
| `chat.agents-bell-icon` | Waiting mark | agents pill, last, while a subagent waits for you | the bell (`bell`); hidden from screen readers (the name says "N are waiting for you"); where the pill is its icon only, it takes the place of the icon | – |
| `chat.agents-list` | Subagent list | above the toolbar, while open | a listbox named "Running subagents" with the focus while open: Up, Down, Home and End move, Enter and Space open the active subagent's chat, Escape and Shift+Tab close it and the focus goes back to the pill (to the input box when no subagent is left); Tab moves the focus on and the list closes as the focus leaves it; a click outside closes it. It updates live: a subagent that ends leaves it, one that starts joins it, the active row stays on its subagent. It scrolls when it is taller than 40 % of the window | – |
| `chat.agents-option` | Subagent row | subagent list, one per running subagent, in the order of the tree | indented by its depth below this chat, three levels at most; a click or Enter runs `opencode.subagent.openChild` with the subagent's session ID, which opens its chat. State: the keyboard or the mouse is on it | `active` |
| `chat.agents-option-row` | Row content | subagent row | the row's icon, texts, and status and time in one line; indented by the level | – |
| `chat.agents-option-icon` | Row icon | subagent row, first | a spinner while it works, a bell while it waits for you; hidden from screen readers | – |
| `chat.agents-option-text` | Row text | subagent row | the agent and the task | – |
| `chat.agents-option-agent` | Row agent | row text | the agent (cut at 100 characters; "Subagent" while it has none), in strong weight; its tooltip is "Open the chat of subagent X" | – |
| `chat.agents-option-level` | Row level | row text, from the second level, for screen readers only | "Level 2" | – |
| `chat.agents-option-task` | Row task | row text | the task: the call's `description` where this chat's messages are loaded, else the session's title; cut at 300 characters, two lines are shown | – |
| `chat.agents-option-meta` | Row meta | end of the subagent row | the status and the time, stacked, at the right end | – |
| `chat.agents-option-status` | Row status | end of the subagent row | "Working..." or "Waiting for you" | – |
| `chat.agents-option-time` | Row time | end of the subagent row, once the run's start is known | how long its run has lasted, counted up every second while the list is open ("1 min 7 s") | – |
| `chat.agents-empty` | No subagents | subagent list, when none are left | "No subagents are working": a note in the list (`aria-disabled`), not a choice | – |
| `chat.agents-more` | More subagents | subagent list, last, past 200 rows | "and N more": opens the Status Bar's Quick Pick of the sessions (`opencode.session.quickPick`), where every session is. State: the keyboard or the mouse is on it | `active` |

### Approval mode

The approval mode picker of the input toolbar with its list open, in a session that runs unattended: the badge in the header and the calls approved automatically (SPEC-PERM-01, SPEC-PERM-04).

![A session run unattended, with the Unattended badge, two calls approved automatically and the list of approval modes open](ui/approval.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.approval` | Approval mode | input controls, of a known session | the picker and its list | – |
| `chat.approval-picker` | Approval mode picker | approval mode | an icon and the mode ("As configured" or "Unattended"); its accessible name and the first line of its tooltip are "Approval: As configured", the second the description of the mode; in a subagent's chat editor a third line says "Set by the main session; a change here applies to this subagent and its subagents."; a button that opens the list of the modes (`aria-haspopup="listbox"`, `aria-expanded`); Enter, Space, Down or Up open it too. State: the list is open | `expanded` |
| `chat.approval-icon` | Approval icon | approval mode picker | the shield (`shield`) as configured, the closed eye (`eye-closed`) unattended; hidden from screen readers | – |
| `chat.approval-text` | Approval text | approval mode picker | the mode in words | – |
| `chat.approval-chevron-icon` | Approval chevron | approval mode picker | the chevron (`chevron-down`) of a drop-down, hidden from screen readers | – |
| `chat.approval-list` | Approval mode list | above the approval mode picker, while open | a listbox of the two modes, named "Approval mode", with the focus while open: Up, Down, Home and End move, Enter and Space choose, Escape and Shift+Tab close it; Tab moves the focus on and the list closes as the focus leaves it, without choosing; a click outside closes it. Choosing a mode runs `opencode.session.setApprovalMode` with it (the host compares with the mode the last switch wants, so the mode the picker shows is a switch while a switch to unattended is still being written), which asks first when unattended would approve pending requests; the picker shows the mode only once the host sends it | – |
| `chat.approval-option` | Approval mode option | approval mode list, one per mode | the mode, `aria-selected` for the current one. State: the keyboard or the mouse is on it | `active` |
| `chat.approval-option-mark` | Option mark | approval mode option, first | the column of the check mark, so the texts line up | – |
| `chat.approval-check-icon` | Check mark | option mark, of the current mode | the check mark (`check`), hidden from screen readers | – |
| `chat.approval-option-text` | Option text | approval mode option | the name and the description of the mode | – |
| `chat.approval-option-label` | Option name | option text | "As configured" or "Unattended" | – |
| `chat.approval-option-description` | Option description | option text | what the mode does: "You answer every request OpenCode is configured to ask about." or "Every request OpenCode asks about is approved once, automatically. Deny rules stay." | – |
| `chat.grants` | Session grants | input controls, of a known session with grants | the session grants button; nothing while the chat and its subagents have no grant | – |
| `chat.grants-button` | Session grants button | session grants | "1 session grant" or "N session grants" (from 1,000 grants "999+ session grants"), next to the approval mode picker; the number is that of the list it opens: the grants of this chat's session and of its subagent sessions, one per pattern. The tooltip says what it does. A click runs `opencode.approvals.show` for the chat's session (the saved approvals of the project and the session grants, where they are revoked). It shows only when the host sends a count of at least 1; the count follows every grant added or revoked. The text is its accessible name; at 480 px and less it shows its icon only (#216) | – |
| `chat.grants-icon` | Grants icon | session grants button | the checklist (`checklist`), hidden from screen readers | – |
| `chat.grants-text` | Grants text | session grants button | the count in words; cut with "…" before the toolbar overflows on a narrow editor | – |

### Review mode

The review mode picker of the input toolbar with its list open, between the approval mode picker and the session grants button (SPEC-CHG-11, FR-CHG-12). At 480 px and less it shows its icon only, as the other pickers do (#216).

![A session in the review mode Per task, with the list of review modes open](ui/review.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.review` | Review mode | input controls, of a known session, after the approval mode | the picker and its list; nothing for a host that sends no review mode | – |
| `chat.review-picker` | Review mode picker | review mode | an icon and the mode ("Per change", "Per task" or "No review"); its accessible name and the first line of its tooltip are "Review: Per task", the second the description of the mode; in a subagent's chat editor a third line says "Set by the main session; a change here applies to this subagent and its subagents."; a button that opens the list of the modes (`aria-haspopup="listbox"`, `aria-expanded`); Enter, Space, Down or Up open it too. State: the list is open | `expanded` |
| `chat.review-icon` | Review icon | review mode picker | the open eye (`eye`) per change (the unattended badge has the closed one), the diff (`diff`) per task, the slashed circle (`circle-slash`) none; hidden from screen readers | – |
| `chat.review-text` | Review text | review mode picker | the mode in words; cut with "…" before the toolbar overflows, and hidden in the narrow layout (480 px and less) | – |
| `chat.review-chevron-icon` | Review chevron | review mode picker | the chevron (`chevron-down`) of a drop-down, hidden from screen readers | – |
| `chat.review-list` | Review mode list | above the review mode picker, while open | a listbox of the three modes, the strictest first, named "Review mode", with the focus while open: Up, Down, Home and End move, Enter and Space choose, Escape and Shift+Tab close it; Tab moves the focus on and the list closes as the focus leaves it, without choosing; a click outside closes it. Choosing a mode runs `opencode.session.setReviewMode` with it; the picker shows the mode only once the host sends it, so a mode that was not saved never shows as set | – |
| `chat.review-option` | Review mode option | review mode list, one per mode | the mode, `aria-selected` for the current one. State: the keyboard or the mouse is on it | `active` |
| `chat.review-option-mark` | Option mark | review mode option, first | the column of the check mark, so the texts line up | – |
| `chat.review-check-icon` | Check mark | option mark, of the current mode | the check mark (`check`), hidden from screen readers | – |
| `chat.review-option-text` | Option text | review mode option | the name and the description of the mode | – |
| `chat.review-option-label` | Option name | option text | "Per change", "Per task" or "No review" | – |
| `chat.review-option-description` | Option description | option text | what the mode does: "Every change waits for your review before it is written.", "The changes of a task are offered for review when the task ends." or "No review step: the changes are not offered for review." | – |

### Slash commands

The commands of the input box (SPEC-CHAT-08, #170): `/` at the very start of the text, or the `/` of the toolbar, opens the completion popup with the extension's own commands under "Chat" (`/new`, `/compact`, `/models`, `/agents`) and OpenCode's under "OpenCode", filtered as it is typed. The rest of the line is the command's argument, and the chips go with it. An unknown `/xyz`, a `/` after the start and a text that starts with a space are sent as a message. Before one of OpenCode's commands runs for the first time in a workspace, a modal asks: its template can run shell commands without a permission request.

![The input box with the slash command list open: the extension's commands under Chat, OpenCode's under OpenCode](ui/slash-commands.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.commands-button` | Slash commands | input controls, after the `+`, of a known session of a host that sends the commands | "Slash Commands": runs `opencode.chat.slashCommands`, which puts `/` at the start of the draft (`/ ` before a text; a draft that starts with a command keeps it) and opens the list; inert while the subagent of a subagent's chat editor works (SPEC-SUB-06) | – |
| `chat.commands-button-label` | Slash commands label | slash commands | the `/` it shows; screen readers hear the name of the button, "Slash Commands" | – |

### Completion popup

The popup of the input box for a `/` command or an `@` mention being typed (SPEC-CHAT-02). The slash commands (SPEC-CHAT-08) fill it in this version (see above); the @-mentions (SPEC-CHAT-09) bring theirs. The pictures below show the fake sources of the tests: entries in one list, in groups, and the status line.

![The completion popup with ten commands above the input box](ui/completion.png)

![The completion popup with files and folders and subagents in two groups](ui/completion-groups.png)

![The completion popup saying that nothing matches](ui/completion-status.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.completion` | Completion popup | above the input box, as wide as it, while a token is typed for which there is a source | the entries of the source for the text between the trigger and the caret, and the status line; a press in it leaves the focus in the input box. It opens as typing makes a token (`/` at the start, `@` at the start or after white space or `(`), and closes when the token ends, the caret leaves it, the focus leaves the input box, an entry is accepted, or on Escape | – |
| `chat.completion-list` | Completion list | completion popup, with entries | a listbox named by the source ("Commands", "Mentions"), controlled by the input box: at most ten rows, then it scrolls, the active entry kept in view; at most 100 entries | – |
| `chat.completion-group` | Entry group | completion list, when the source gives groups | entries under a heading (`role="group"`, named by it) | – |
| `chat.completion-group-label` | Group heading | entry group, first | "Chat", "OpenCode" (slash commands), "Files and folders", "Subagents" | – |
| `chat.completion-group-options` | Group entries | entry group | the entries of the group (`role="none"`) | – |
| `chat.completion-option` | Entry | completion list or entry group | one entry, one line: Up, Down, Home, End, Page Up and Page Down move, Enter or Tab accept it, a click accepts it; `aria-selected` on the active one. State: the keyboard or the mouse is on it | `active` |
| `chat.completion-option-mark` | Entry icon column | entry, first | the column of the icon, so the labels line up | – |
| `chat.completion-option-icon` | Entry icon | entry icon column, if the source gives one | a codicon of the kind of entry, hidden from screen readers | – |
| `chat.completion-option-label` | Entry label | entry | the command, the file, the subagent; cut with "…" | – |
| `chat.completion-option-description` | Entry description | entry, if the source gives one | a second, muted text after the label, cut with "…" | – |
| `chat.completion-status` | Status line | completion popup, below the list | "Loading suggestions..." until the source answers (also while newer entries load and none is shown), "No matches", or "N more. Type on to narrow the list." past 100 entries; no live region: the input box says what the popup shows through the polite announcer | `searching`, `no-matches`, `more` |

### Deleted session

Instead of history and input.

![The notice of a deleted session](ui/deleted.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.deleted-notice` | Deleted notice | instead of history and input | "This session was deleted." | – |
| `chat.deleted-text` | Deleted text | deleted notice | the notice in words | – |
| `chat.close` | Close | deleted notice | runs `opencode.chat.close` | – |

### Hidden from the eye

Visually hidden, read by screen readers. Made visible in this picture only.

![The elements only screen readers get, made visible](ui/screen-reader.png)

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `chat.announcer` | Announcer | end of the page, visually hidden | the polite live region of SPEC-PLAT-03 | – |
| `chat.announcement` | Announcement | announcer | the latest announcement: an answer starts, ends or fails, a Stop is under way ("Stopping..."), or the arrow keys recalled a message in the input box ("Message 2 of 5", "Draft"; SPEC-CHAT-18), as a paragraph of its own after the answer's, a moment after the last arrow key | – |
| `chat.pending-announcer` | Pending announcer | end of the page, visually hidden | the assertive live region: a new permission request or question (SPEC-PLAT-03) | – |
| `chat.pending-announcement` | Pending announcement | pending announcer | the latest new card: its name, said at once; a card that grows is said again with its count ("Permission needed: 30 requests: read") once no request has joined it for a second; "N requests are waiting" when more than three cards are new at once (#98) | – |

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
| `view.opencode.status` | Status | OpenCode view container, below Sessions, collapsed at first | the MCP servers and the providers of OpenCode; one action, Log In to MCP Server (SPEC-CFG-08) | – |
| `sessions.row` | Session row | Sessions view | one root session, its description "· <time>" in the short form of the Timeline ("· 4 days", SPEC-SES-01); a click opens its chat editor; an interrupted row has the inline action Continue (SPEC-INST-07); "· Unattended · <time>" as its description, "runs unattended" in its accessible name and tooltip while it runs unattended (SPEC-PERM-04) | `idle`, `working`, `waiting-permission`, `waiting-answer`, `waiting-review`, `done`, `cancelled`, `interrupted`, `error` |
| `sessions.message` | View message | above the rows | a failure reason, a missing provider, or "no folder is open" | – |
| `sessions.badge` | Waiting badge | Activity Bar icon of the Sessions view | the number of sessions (subagents included) that wait for you; none removes it (SPEC-SES-05) | – |

## Status view

Rendered by VS Code (SPEC-CFG-08). A native tree: no `data-oc-id`, the IDs here only name the parts. It reads from OpenCode only while it is shown.

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `status.group` | MCP servers, Providers | Status view, top level | the two groups, with "2 of 3 connected" and "3 providers"; open when they have rows | – |
| `status.mcp-row` | MCP server row | below MCP servers | the server's title or name, its state in words (Connected, Starting, Off, Failed, Needs login) and an icon; the tooltip is plain text with the error (redacted, cut at 500 characters) and, for Needs login, the line "Use "Log In to MCP Server" on this row to sign in from a terminal."; read as "<name>, <state>" | `connected`, `pending`, `disabled`, `failed`, `needs_auth` |
| `status.login-action` | Log In to MCP Server | inline button (`$(sign-in)`) and context-menu entry of a Needs login server row | opens a terminal that runs `opencode mcp auth --server <url> -- <name>` against this OpenCode instance, with the password in its environment only; only while OpenCode runs (SPEC-CFG-08, Q7(a)) | – |
| `status.provider-row` | Provider row | below Providers | the provider's name and "Logged in · API key", "No login needed", "Needs login" or "Not set up"; never a key, a label or an ID; read as "<name>, <login>" | – |
| `status.more-row` | "and 300 more" | end of a group with more than 200 rows | says how many rows are not shown | – |
| `status.loading-row` | "Reading the MCP servers…", "Reading the providers…" | in a group while OpenCode is connected and an empty answer is not believed yet (the first read lists none while OpenCode loads) | replaces the empty row for about a second (providers: up to 7 s) | – |
| `status.empty-row` | "No MCP servers are configured.", "No providers are active." | in a group that was read and is empty | selecting it opens the user guide (`the-status-view`, `provider-login`) | – |
| `status.message` | View message | above the rows | OpenCode is starting or not running, Restricted Mode, or a read that failed with its reason and "Use Refresh to try again." | – |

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
| `statusbar.item` | OpenCode status | Status Bar, left | the connection state; while connected the counts of open, working and waiting sessions and running subagents, with a table of the sessions in the tooltip (a session that runs unattended is listed, ", unattended" after its status) and the warning colour while a session waits; the tooltip has the version and Retry, or in restricted mode the trust action; no error colour in restricted mode; a click opens the Quick Pick of sessions | `connected`, `connecting`, `disconnected`, `error`, `restricted` |

## Commands

Rendered by VS Code: Command Palette, menus and buttons (SPEC-SES-06).

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `command.opencode.showVersion` | OpenCode: Show Version | Command Palette | shows the versions of the extension (with the build commit of a CI build), the OpenCode server and VS Code | – |
| `command.opencode.logs.show` | OpenCode: Show Log | Command Palette, welcome content | opens the "OpenCode" log | – |
| `command.opencode.logs.showServer` | OpenCode: Show Server Log | Command Palette | opens the "OpenCode Server" log | – |
| `command.opencode.instance.retry` | OpenCode: Retry Starting the Server | Command Palette, Status Bar tooltip, welcome content, chat editor header | starts or reconnects the server | – |
| `command.opencode.instance.stop` | OpenCode: Stop Server | Command Palette | stops the server; while sessions work, a modal names how many and asks first ("Stop and cancel their work?"); they end as cancelled (SPEC-INST-08) | – |
| `command.opencode.instance.restart` | OpenCode: Restart Server | Command Palette | stops the server as Stop Server does, then starts it again; the chat editors stay open | – |
| `command.opencode.auth.login` | OpenCode: Log In to a Model Provider | Command Palette, welcome content | opens the login terminal | – |
| `command.opencode.session.new` | OpenCode: New Session | Command Palette, Sessions view title bar, welcome content | creates a session and opens its chat editor | – |
| `command.opencode.session.open` | OpenCode: Open Session | Command Palette, Sessions view row and its context menu, Enter in the Sessions view | opens the chat editor of a session; a click on a row keeps the focus in the list, Enter, a double click and the Command Palette focus the input box (SPEC-SES-01) | – |
| `command.opencode.session.quickPick` | OpenCode: Show Sessions | Command Palette, Status Bar item | a Quick Pick of the sessions, waiting for you first; opens the chosen one, with what waits focused (SPEC-SES-04) | – |
| `command.opencode.guide.open` | OpenCode: Open User Guide | welcome content only | opens a section of the user guide | – |
| `command.opencode.chat.close` | OpenCode: Close Chat Editor | Command Palette in a chat editor, deleted notice | closes a chat editor | – |
| `command.opencode.chat.copyCode` | OpenCode: Copy Code | Command Palette in a chat editor, Copy of a code block, Copy source of a diagram | copies a code block or the source of a diagram; from the Command Palette the one with the focus, else the last | – |
| `command.opencode.chat.toggleDiagramSource` | OpenCode: Switch Between Diagram and Its Source | Command Palette in a chat editor, Show source of a diagram | shows the source of a Mermaid diagram instead of the diagram, or the diagram again; from the Command Palette the diagram with the focus | – |
| `command.opencode.chat.toggleBlock` | OpenCode: Expand or Collapse Block | Command Palette in a chat editor, Thinking, tool and unknown part buttons | expands or collapses a block; from the Command Palette the one with the focus | – |
| `command.opencode.chat.showAll` | OpenCode: Show All Output | Command Palette in a chat editor, Show all | shows the whole output of a tool call; from the Command Palette the one with the focus | – |
| `command.opencode.review.openDiff` | OpenCode: Open Changed File in Diff Editor | Command Palette in a chat editor, Open diff | opens a changed file under an answer in VS Code's diff editor: the content before the agent's change (`opencode-before:`, served from OpenCode's patch) against the file now (SPEC-CHG-04, FR-CHG-02); from the Command Palette the row with the focus. A file outside every workspace folder opens nothing, with a message | – |
| `command.opencode.review.openAll` | OpenCode: Open All Changed Files in Diff Editor | Command Palette in a chat editor, Open all | opens the changed files of an answer in VS Code's multi-file diff editor, at most 500 ("Opened N of M files." when files are left out: past 500, binary, no content before the change, outside the workspace folders; SPEC-CHG-04, FR-CHG-11); from the Command Palette the block with the focus | – |
| `command.opencode.review.accept` | OpenCode: Accept Changed File | Command Palette in a chat editor, Accept | accepts a changed file under an answer: its state becomes "Accepted", no file changes (SPEC-CHG-05, FR-CHG-03); from the Command Palette the row with the focus | – |
| `command.opencode.review.discard` | OpenCode: Discard Changed File | Command Palette in a chat editor, Discard | takes the agent's change to a file back out of it, only while the session is idle, and tells the agent; a message with Undo says how to put it back (SPEC-CHG-05, FR-CHG-03); from the Command Palette the row with the focus | – |
| `command.opencode.review.acceptAll` | OpenCode: Accept All Changes of the Task | Command Palette in a chat editor, Accept all | accepts every file of a task result not reviewed yet, in one write; no file changes (SPEC-CHG-10, FR-CHG-11); from the Command Palette the task result with the focus | – |
| `command.opencode.review.discardAll` | OpenCode: Discard All Changes of the Task | Command Palette in a chat editor, Discard all | takes the agent's changes of a task result back out of its files after a modal that counts the files it can try and says how many more need Revert, only while the session is idle; when none can be tried, a message points to Revert instead; files that changed since, have unsaved changes or need Revert are skipped, one message names the result with Undo (SPEC-CHG-10, FR-CHG-11); from the Command Palette the task result with the focus | – |
| `command.opencode.review.openHeldDiff` | OpenCode: Open Held Change in Diff Editor | not in the Command Palette; Open diff of a file of a review card | opens the workspace file against the content a held edit proposes (SPEC-CHG-04, #358): the argument is the request and the file's index (`{held: {request, index}}`); the host builds both sides from its own pending request, only for a file in a workspace folder, the proposed side as an `opencode-after:` document | – |
| `command.opencode.review.openSubagent` | OpenCode: Open Chat of a Subagent of the Task | not in the Command Palette; Open of a subagent's line in a task result | opens the chat editor of a subagent whose changes a task result took (SPEC-CHG-10, #303): the argument is the task (`{turn, to?}`) and the subagent (`child`); the host opens it only if the subagent is a source of that task in its store, through `opencode.subagent.open` | – |
| `command.opencode.review.showChanges` | OpenCode: Show or Hide the Session's Changes | Command Palette in a chat editor, Changes, Show in Changes, the page buttons of the changes panel | opens or closes the session's changes panel (SPEC-CHG-02 per session, #254); with a turn and a page it opens at that turn's group and page | – |
| `command.opencode.chat.loadOlder` | OpenCode: Load Earlier Messages | Command Palette in a chat editor, Load earlier messages | loads the next older page of the history (SPEC-API-10), as scrolling the history to its top does | – |
| `command.opencode.review.toggleWhole` | OpenCode: Switch Between Whole File and Compact Diff | Command Palette in a chat editor, Whole file | switches an open diff under an answer between the whole file and the compact diff (SPEC-CHG-03); from the Command Palette the one with the focus | – |
| `command.opencode.chat.revealChange` | OpenCode: Show Tool Call in Changed Files | Command Palette in a chat editor, Show in changed files | shows the file of a `write` call, or of an `edit` or `patch` call without a diff of its own, in the answer's list of changed files (SPEC-CHAT-04); from the Command Palette the tool call with the focus | – |
| `command.opencode.chat.jumpToLatest` | OpenCode: Jump to Latest | Command Palette in a chat editor, Jump to latest | follows the newest content of the history again | – |
| `command.opencode.chat.toggleTodo` | OpenCode: Show or Hide the Todo List | Command Palette in a chat editor, the todo line's button | opens or closes the list of the todo line under the header (SPEC-CHAT-13, #392); without a list nothing shows | – |
| `command.opencode.chat.openFile` | OpenCode: Open File Link | Command Palette in a chat editor, file links of answers and tool rows | opens the file of a file link beside the chat editor, if the host finds it in a workspace folder again; from the Command Palette the file link with the focus (SPEC-CHAT-12) | – |
| `command.opencode.chat.send` | OpenCode: Send Message | Command Palette in a chat editor, Enter in the input box, Send | sends the draft of the chat editor; while the session works it goes to the queue, and while messages are held the queue asks first (SPEC-CHAT-05, -07) | – |
| `command.opencode.chat.cancel` | OpenCode: Stop | Command Palette in a chat editor, Escape in the input box, Stop | stops the session and its working subagents (SPEC-SUB-05) | – |
| `command.opencode.chat.focusInput` | OpenCode: Focus Input Box | Command Palette in a chat editor | puts the focus into the input box | – |
| `command.opencode.chat.retry` | OpenCode: Retry Message | Command Palette in a chat editor, Retry of an error block | sends the message of a failed answer again; from the Command Palette the last failed one | – |
| `command.opencode.chat.compactAndRetry` | OpenCode: Compact Session and Retry Message | Command Palette in a chat editor, Compact and retry of an error block | compacts the session, then sends the message again | – |
| `command.opencode.chat.continueInterrupted` | OpenCode: Continue Interrupted Session | Command Palette in a chat editor, Continue of the interrupted notice, inline action of an interrupted row in the Sessions view | opens the chat editor of an interrupted session and sends "Continue where you left off." (SPEC-INST-07) | – |
| `command.opencode.pending.focusNext` | OpenCode: Focus Next Pending Request | Command Palette in a chat editor, Ctrl+Alt+P (Cmd+Alt+P on macOS) | moves the focus to the next permission or form card, after the last to the first (SPEC-PLAT-02) | – |
| `command.opencode.pending.allowOnce` | OpenCode: Allow Once | Command Palette in a chat editor, Allow once and Allow all of a permission card | allows the request, on a card of several requests each of them once (#98); from the Command Palette the one(s) of the focused card, else it focuses the first card | – |
| `command.opencode.pending.allowForSession` | OpenCode: Allow for This Session | Command Palette in a chat editor, Allow for this session of a permission card | allows the request(s) of the card once and grants the patterns the card lists to the session that asks (#86); only where the card offers it; from the Command Palette the focused card's, else it focuses the first card | – |
| `command.opencode.pending.allowAndSave` | OpenCode: Allow and Save for This Project | Command Palette in a chat editor, Save for this project of a permission card | allows the request and saves its patterns in OpenCode for the project; only where the card offers it | – |
| `command.opencode.pending.deny` | OpenCode: Deny Permission Request | Command Palette in a chat editor, Deny and Deny all of a permission card | denies the request; from the Command Palette the one of the focused card, as its Deny does | – |
| `command.opencode.pending.accept` | OpenCode: Accept Held Change | Command Palette in a chat editor, Accept and Accept anyway of a review card | replies `once` to a held edit (SPEC-CHG-09, #358); only a held request pending in the chat editor's session tree, only when the card shows the change in full and no file changed since, unless the card's confirmation said so (only the webview's message passes it); from the Command Palette the focused review card's Accept, as if clicked | – |
| `command.opencode.pending.reject` | OpenCode: Reject Held Change | Command Palette in a chat editor, Reject of a review card | replies `reject` to a held edit with the feedback typed, or "The user rejected this change." without, so the agent goes on; from the Command Palette the focused review card's Reject..., as if clicked (a second run in its step rejects) | – |
| `command.opencode.pending.submitForm` | OpenCode: Submit Answers | Command Palette in a chat editor, Submit of a form card | sends the answers of the form, as its Submit does (checked first); from the Command Palette those of the focused card, else it focuses the first card (SPEC-PERM-05) | – |
| `command.opencode.pending.dismissForm` | OpenCode: Dismiss Question | Command Palette in a chat editor, Dismiss of a form card | dismisses the form with the reason typed, if any, as its Dismiss does; from the Command Palette the focused card's, else it focuses the first card (SPEC-PERM-05) | – |
| `command.opencode.pending.openRequester` | OpenCode: Open Chat of the Subagent that Asks | not in the Command Palette; the "from subagent" link of a permission or question card | opens the chat editor of the subagent that asks: the argument is `{card}`, the ID of a permission request or a form that is pending in the tree of this chat's session. The host reads the subagent from that request in its store and runs `opencode.subagent.open` for this chat's session; an unknown, answered or foreign ID, or the session's own request, opens nothing and says "No subagent of this chat has this request pending." (SPEC-SUB-03) | – |
| `command.opencode.session.rename` | OpenCode: Rename Session | Command Palette, Sessions view row menu, F2 in the Sessions view, the `...` menu of a chat editor, `/rename` alone in a chat editor (`/rename <title>` renames without the input box) | an input box with the title (cleaned: one line, no control or bidi characters; empty and over 200 characters refused as typed); from the Command Palette the active chat editor's session, else a Quick Pick of the sessions (SPEC-SES-02) | – |
| `command.opencode.session.delete` | OpenCode: Delete Session | Command Palette, Sessions view row menu, Delete in the Sessions view, the `...` menu of a chat editor | a modal that names the title and the number of child sessions; "Stop and Delete" while the session works; closes the chat editors of the session and its children (SPEC-SES-02, FR-SES-11) | – |
| `command.opencode.session.compact` | OpenCode: Compact Session | Command Palette, Sessions view row menu, the `...` menu of a chat editor | compacts the session; refused while it works; "Compacting..." in the chat editor and a progress Notification until it ended (SPEC-SES-02, FR-SES-06) | – |
| `command.opencode.session.revert` | OpenCode: Revert Session to Before a Message... | Command Palette in a chat editor, Revert to before this message of a user message, `/undo` and `/redo` in a chat editor | a Quick Pick of the user messages, newest first; reverts the session to before the chosen one, files included, after a check whether files changed that the agent did not change (a modal "Revert anyway") (SPEC-CHG-07, FR-CHG-04); refused while the session or a subagent works | – |
| `command.opencode.session.undoRevert` | OpenCode: Undo Revert | Command Palette in a chat editor, Undo revert of the revert notice | restores what the staged revert undid, after a check whether files changed since the revert (a modal "Undo anyway") (FR-CHG-05); refused while the session or a subagent works | – |
| `command.opencode.session.actions` | OpenCode: Show Session Actions | Command Palette in a chat editor, the `...` button of the header | a Quick Pick of Rename, Compact, Saved approvals..., Client instructions..., Show combined client instructions (SPEC-CFG-03, run without the session) and Delete for the session of a chat editor (SPEC-SES-02, SPEC-PERM-09) | – |
| `command.opencode.session.setApprovalMode` | OpenCode: Set Approval Mode | Command Palette in a chat editor, the approval mode picker | sets the approval mode of the session and its subagents: "As configured" or "Unattended" (SPEC-PERM-04); from the Command Palette a Quick Pick of the modes; asks first when unattended would approve pending requests ("Approve N pending requests now?") | – |
| `command.opencode.session.setReviewMode` | OpenCode: Set Review Mode | Command Palette in a chat editor, the review mode picker | sets the review mode of the session and its subagents: "Per change", "Per task" or "No review" (SPEC-CHG-11, FR-CHG-12); from the Command Palette a Quick Pick of the modes; an argument that is no review mode of this version is refused | – |
| `command.opencode.queue.edit` | OpenCode: Edit Queued Message | Command Palette in a chat editor, Edit of a queued message | removes a queued or held message and puts its text back in the draft (a message with files, subagents or skills is refused); from the Command Palette the newest; an `item` argument that is no valid ID is refused (SPEC-CHAT-05) | – |
| `command.opencode.queue.remove` | OpenCode: Remove Queued Message | Command Palette in a chat editor, Remove of a queued message | removes a queued or held message; from the Command Palette the newest; an `item` argument that is no valid ID is refused (SPEC-CHAT-05) | – |
| `command.opencode.queue.removeAll` | OpenCode: Remove All Queued Messages | Command Palette in a chat editor, Remove all of the queue | removes every queued or held message of the session (SPEC-CHAT-05) | – |
| `command.opencode.queue.sendNow` | OpenCode: Send Queue Now | Command Palette in a chat editor, Send queue now of the queue | OpenCode delivers the held messages, oldest first, one turn each; only while the session does not work (SPEC-CHAT-07) | – |
| `command.opencode.queue.sendAll` | OpenCode: Send Held Messages and Draft | Command Palette in a chat editor, Send all of the held question | sends the held messages, then the draft (SPEC-CHAT-07) | – |
| `command.opencode.queue.removeHeldAndSend` | OpenCode: Remove Held Messages and Send Draft | Command Palette in a chat editor, Remove held and send of the held question | removes the held messages, then sends the draft (SPEC-CHAT-07) | – |
| `command.opencode.session.selectModel` | OpenCode: Select Model | Command Palette in a chat editor, an option of the model list | a Quick Pick of the usable models grouped by provider (name; provider, the current one marked, context limit and price per million tokens; the providers that are not set up last, picking one opens the login), then switches the model of the session; with `{model}` (an option of the model list, #204) switches to that model of the catalog, by provider and ID. Applies from the next model step (SPEC-CFG-07) | – |
| `command.opencode.session.selectAgent` | OpenCode: Select Agent | Command Palette in a chat editor, an option of the agent list | a Quick Pick of the agents (the current one marked, the description as detail; #204: the Command Palette shows a Quick Pick, the page its list); with `{agent}` (an option of the agent list) switches the session to that agent of the list; applies from the next model step (SPEC-CFG-07) | – |
| `command.opencode.session.cycleAgent` | OpenCode: Switch to Next Agent | Command Palette in a chat editor, Ctrl+. / Cmd+. | switches the session to the next agent of the picker's list, Build and Plan by default, wrapping round (SPEC-CFG-07) | – |
| `command.opencode.approvals.show` | OpenCode: Show Saved Approvals and Session Grants | Command Palette, Manage saved approvals of a permission card, "Saved approvals..." in the `...` menu of the chat editor header | a Quick Pick of the saved approvals of the project and the session grants, in groups with their counts: each entry shows its pattern, its tool, a warning for a pattern that allows every request of its tool, and when it was saved; filter, select and press Enter, or the trash button of an entry, or Remove all in the title bar, remove them after a modal that names the count; saved approvals go with progress and Cancel, and the user is told "N removed, M failed" (SPEC-PERM-09) | – |
| `command.opencode.session.showSavedEditApprovals` | OpenCode: Show Saved Edit Approvals | Command Palette in a chat editor, Show of the warning of saved edit approvals | the list of `opencode.approvals.show` with only the saved approvals of the session's project that allow edits (an action that matches `edit`, also as a wildcard), without session grants; removing works as there (SPEC-PERM-06, SPEC-PERM-09) | – |
| `command.opencode.session.removeSavedEditApprovals` | OpenCode: Remove Saved Edit Approvals | Command Palette in a chat editor, Remove of the warning of saved edit approvals | reads the saved approvals of the session's project that allow edits again, asks "Remove n saved edit approvals?" in a modal, then sends one `DELETE` each, at most 4 at a time, with progress and Cancel, and reports "N removed, M failed" (SPEC-PERM-06, SPEC-PERM-09) | – |
| `command.opencode.sendSelection` | OpenCode: Send Selection to OpenCode | Command Palette in a text editor of a file, editor context menu with a selection, Ctrl+Alt+O (Cmd+Alt+O on macOS) | adds the selections of the active editor, else its file, as chips of the most recently active chat editor; without one a new session opens (SPEC-CHAT-09) | – |
| `command.opencode.sendToOpenCode` | OpenCode: Send to OpenCode | Command Palette in a text editor of a file, Explorer context menu, editor tab context menu, editor context menu without a selection | adds the files and folders selected in the Explorer, or the file of the tab or editor, as chips (at most 100) | – |
| `command.opencode.fixWithOpenCode` | OpenCode: Fix with OpenCode | Command Palette in a text editor of a file, quick fix (light bulb) of a diagnostic | adds the lines of the diagnostics as a chip and puts "Fix: " and their messages into the draft; sends nothing (SPEC-CHAT-19) | – |
| `command.opencode.chat.addContext` | OpenCode: Add Context to Message | Command Palette in a chat editor, `+` of the input box | a Quick Pick of "Files and Folders...", "Selection" (of the text editor last active) and "Open Editors..."; the chosen ones become chips of the chat editor | – |
| `command.opencode.chat.removeContext` | OpenCode: Remove Context Item | Command Palette in a chat editor, remove button of a chip | removes a chip; from the Command Palette the one whose remove button has the focus, else the last | – |
| `command.opencode.chat.slashCommands` | OpenCode: Insert Slash Command | Command Palette in a chat editor, `/` of the input box | puts `/` at the start of the draft of the chat editor and opens the list of slash commands (SPEC-CHAT-08); nothing runs until the message is sent | – |
| `command.opencode.slashCommands.resetAllowed` | OpenCode: Reset Allowed Slash Commands | Command Palette | after a modal that names the count, forgets every Run of an OpenCode command kept in this workspace, so each asks again before it runs; with none kept it says so (SPEC-CHAT-08) | – |
| `command.opencode.subagent.open` | OpenCode: Open Subagent Chat | not in the Command Palette; the subagent block, the list of running subagents and the child requests call it (SPEC-SUB-06) | opens the chat editor of a subagent: the argument is `{sessionID, childID}`, and the child opens only if the store knows `sessionID` and holds `childID` below it, at any depth; another tree, an unknown ID, a main session or anything that is no string opens nothing and says "This subagent session is not part of this chat." | – |
| `command.opencode.subagent.openCall` | OpenCode: Open Chat of the Subagent of a Call | not in the Command Palette; Open and the agent link of a subagent block | opens the chat editor of the subagent of a `subagent` call: the argument is `{message, part}`, the IDs of the call in this chat's own history. The host reads the child from that stored tool part and runs `opencode.subagent.open` for this chat's session, which checks that the child is below it; an unknown message or part, a part that is no `subagent` call, a call without a child ("This call has no subagent chat to open.") and a child that is gone ("The subagent's session was deleted.") open nothing (SPEC-SUB-02, FR-SUB-02) | – |
| `command.opencode.subagent.openChild` | OpenCode: Open Chat of a Running Subagent | not in the Command Palette; a row of the pill's list of running subagents | opens the chat editor of a running subagent: the argument is the child's session ID alone. The host checks first that the child is below this chat's session in its own store, at any depth; a forged, unknown or foreign ID opens nothing and the webview message is dropped. It then runs `opencode.subagent.open` for this chat's session (SPEC-SUB-04, SPEC-SUB-06, issue 301) | – |
| `command.opencode.subagents.show` | OpenCode: Show Running Subagents | Command Palette in a chat editor | a Quick Pick of the running subagents of the active chat editor's session (up to 1,000 rows, with the agent, the task and the status; the bell marks one that waits for you); the one picked opens in its chat editor; with none it says "No subagents are working" (SPEC-SUB-04, FR-SUB-02, issue 301) | – |
| `command.opencode.instructions.showCombined` | OpenCode: Show Combined Client Instructions | Command Palette, the `...` menu of the Sessions view's title bar, "Show combined client instructions" in the `...` menu of a chat editor header, the last entry of the levels Quick Pick, the "Show combined" line of a level editor | opens the read-only document `opencode-instructions:/combined.md`: a header with each level (Default, User, Workspace, Project) and its state (on, off, on with no text, left out because the workspace is not trusted, because it is larger than 128 KB, because all levels together are larger than 512 KB, or because it cannot be read), the size and number of lines of the combined text, "Above 100 KB: …" when it passes the large mark, and below a rule exactly the text OpenCode reads; a CodeLens on each level line runs Edit and Turn on/off; the document follows every change of the combined file and cannot be saved (SPEC-CFG-06, FR-CFG-17) | – |
| `command.opencode.session.openParent` | OpenCode: Open Main Session of Subagent | Command Palette in a chat editor, the parent link of a subagent's chat editor | opens the chat editor of the parent of the subagent's chat editor, read from the store; a chat that is no subagent's, or whose parent is gone, says so (SPEC-SUB-06) | – |
| `command.opencode.instructions.edit` | OpenCode: Edit Client Instructions... | Command Palette, the `...` menu of the Sessions view's title bar, "Client instructions..." in the `...` menu of a chat editor header | a Quick Pick of the four client instruction levels (Default, User, Workspace, Project), each with its state ("On · 12 lines", "Off", "On · no file yet", "Not used: the workspace is not trusted", "Too large: more than 128 KB, left out", "Left out: all levels together are larger than 512 KB"), its first line or why it cannot be edited, the token warning from 32 KiB, a Turn off/Turn on button and, on a changed default, Reset, then a separator and "Show combined" (SPEC-CFG-06, #394: Enter on it opens the combined view); Enter on a level opens it in an editor tab (SPEC-CFG-03, #393). With a level as argument (a CodeLens) that level's editor opens at once; any other argument does nothing | – |
| `command.opencode.instructions.setEnabled` | OpenCode: Turn Client Instruction Level On or Off | not in the Command Palette; Turn off/Turn on of the Quick Pick and of the CodeLens line of a level's editor | writes the level's enable setting: the user settings for Default and User, the workspace settings for Workspace and Project (a value that only repeats the one below is removed instead); the arguments are checked: a level and a boolean, never the project level of an untrusted window or a level the window has not (SPEC-CFG-03) | – |
| `command.opencode.instructions.reset` | OpenCode: Reset Default Client Instructions | Command Palette, Reset of the Quick Pick and of the default's CodeLens line | after the modal "Reset the default client instructions? Your changes to them are removed.", removes `opencode.instructions.defaultOverride`: the shipped default applies (SPEC-CFG-03 AC-2) | – |
| `command.opencode.instructions.compareDefault` | OpenCode: Compare Default Client Instructions with the Shipped Default | not in the Command Palette; Compare of "A newer default is available" in the default's CodeLens line | a diff editor of the shipped default (read-only) against your default (SPEC-CFG-03, FR-CFG-08) | – |
| `command.opencode.instructions.dismissNewerDefault` | OpenCode: Dismiss the Notice of a Newer Default | not in the Command Palette; Dismiss notice of the default's CodeLens line | records the shipped default of now as the one your default was made from, until a later update changes it (SPEC-CFG-03) | – |
| `command.opencode.status.refresh` | OpenCode: Refresh Status | Command Palette, the Refresh button in the title bar of the Status view | reads the MCP servers and the providers again; a Status view that is not shown is shown first, which reads (SPEC-CFG-08) | – |
| `command.opencode.status.mcpLogin` | Log In to MCP Server | the inline button and the context menu of a Needs login row in the Status view; not in the Command Palette | `opencode mcp auth --server <url> -- <name>` in a terminal, password in its environment only; says "OpenCode is not running." when no instance runs, and does not start one (SPEC-CFG-08, Q7(a)) | – |
| `command.opencode.status.guide` | OpenCode: Open User Guide: Status | Command Palette, the question mark button in the title bar of the Status view | opens the section "The Status view" of the user guide (SPEC-CFG-08) | – |
| `command.opencode.data.delete` | OpenCode: Delete Data of This Workspace... | Command Palette | a modal names what goes (the database of this workspace with its sessions and provider logins, its workspace and combined client instructions) and what stays (settings, the project file, other workspaces); **Delete** or **Also Delete Data of Windows Without a Folder** (in a window without a folder only **Delete**, for the shared files of those windows); stops the server first (working sessions are cancelled) and deletes while it stays stopped; "Deleted the OpenCode data of …", "There was no OpenCode data to delete.", or an error that names what was deleted and what was not, with **Show log**; nothing is deleted when the server does not stop within 15 s (SPEC-INST-14, #430) | – |

## Settings

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `setting.opencode.binaryPath` | OpenCode: Binary Path | user or remote settings | the `opencode` program to run | – |
| `setting.opencode.reviewMode.default` | OpenCode › Review Mode: Default | user, workspace or folder settings | the review mode new sessions start with, `perChange`, `perTask` (the default) or `none`; sessions without a mode of their own follow it, but follow `perTask` while it is `perChange` (only a switch writes the rules that hold edits); a new session is switched to `perChange` before its chat editor opens; not set by an untrusted workspace; any other value is `perTask` (SPEC-CHG-11, FR-CHG-17.1) | – |
| `setting.opencode.diff.maxTextSizeKB` | OpenCode: Diff: Max Text Size KB | user, remote or workspace settings | the largest changed file, in KB, that the change lists show as a text diff; a larger one is listed with its kind and size only (FR-CHG-18, SPEC-CHG-01) | 1 to 10,240, default 512 |
| `setting.opencode.instructions.default.enabled` | OpenCode › Instructions › Default: Enabled | user or remote settings | the default client instructions on or off; first in the combined file (SPEC-CFG-03, SPEC-CFG-05) | default on |
| `setting.opencode.instructions.user.enabled` | OpenCode › Instructions › User: Enabled | user or remote settings | the user client instructions on or off (SPEC-CFG-03) | default on |
| `setting.opencode.instructions.workspace.enabled` | OpenCode › Instructions › Workspace: Enabled | user, remote, workspace or folder settings | the workspace client instructions (`instructions/workspace.md` in the workspace storage) on or off (SPEC-CFG-03) | default on |
| `setting.opencode.instructions.project.enabled` | OpenCode › Instructions › Project: Enabled | user, remote, workspace or folder settings | the project instructions (`.opencode/vscode-instructions.md` of the session folder) on or off; read only while trusted (SPEC-CFG-03, FR-CFG-16) | default on |
| `setting.opencode.instructions.user` | OpenCode › Instructions: User | user or remote settings | the user client instructions, Markdown, after the default and before the workspace and project levels (SPEC-CFG-03, owner decision 2a on #19) | multi-line text, default empty |
| `setting.opencode.instructions.defaultOverride` | OpenCode › Instructions: Default Override | user or remote settings | a text in place of the shipped default; empty or only white space: the shipped default applies (SPEC-CFG-03) | multi-line text, default empty |
| `setting.opencode.instructions.defaultOverrideBase` | OpenCode › Instructions: Default Override Base | user settings, written by the extension | the SHA-256 of the shipped default your default override was made from, for "A newer default is available" (SPEC-CFG-03, #393) | default empty |

## Context keys

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `context.opencode.sessions.welcome` | Sessions welcome | `when` clauses of the welcome content | which welcome content shows | `untrusted`, `notFound`, `tooOld`, `unusable`, `disconnected`, `connecting`, `noProvider`, `empty`, `none` |
| `context.opencode.chat.inputFocused` | Chat input focused | `when` clauses of the Enter and Escape keybindings | the input box of the active chat editor has the focus | – |
| `context.opencode.chat.pageFocused` | Chat page focused | `when` clauses of the F2 and Delete keybindings of a chat editor | the page of the active chat editor has the focus outside its fields and lists (#202) | – |

## Notifications

Rendered by VS Code.

| ID | Name | Where | What for | States |
| --- | --- | --- | --- | --- |
| `notification.instance-failure` | Server failure | error notification | why the server did not start or stopped, with its fix actions | – |
| `notification.newer-version` | Newer OpenCode | warning notification, once per version | the version is above the tested range | – |
| `notification.untrusted` | Untrusted workspace | information notification | a command needs a trusted workspace; Manage Workspace Trust | – |
| `notification.session-create-failed` | Session not created | error notification | OpenCode's error type and message | – |
| `notification.no-sessions` | No sessions | information notification | Open Session found no session | – |
| `notification.stop-working` | Stop working sessions | modal warning of Stop Server and Restart Server | "N sessions are working. Stop and cancel their work?" with Stop or Restart, and Cancel (SPEC-INST-08) | – |
| `notification.version` | Version | information notification | Show Version: the extension, its build, the OpenCode server and VS Code; Copy copies the line | – |
