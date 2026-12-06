---
title: "Spec: Chat editor"
doc_type: spec
spec_id: SPEC-CHAT
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-06
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [FR-CHAT-01, FR-CHAT-02, FR-CHAT-03, FR-CHAT-04, FR-CHAT-05, FR-CHAT-06, FR-CHAT-07, FR-CHAT-08, FR-CHAT-10, FR-CHAT-11, FR-CHAT-12, FR-CHAT-13, FR-CHAT-16, FR-CHAT-17, FR-CHAT-20, FR-CHAT-21, FR-CHAT-22, FR-CHAT-23, FR-CHAT-24, FR-CTX-01, FR-CTX-02, FR-CTX-05, FR-CTX-07, FR-SES-10, FR-UI-02, FR-UI-03, FR-UI-04, FR-CON-05, NFR-SEC-06]
extension_points: [FR-CHAT-09, FR-CHAT-15, FR-CHAT-18, FR-CHAT-19, FR-CTX-03, FR-CTX-04, FR-CTX-06]
relates_to: [overview.md, api-client-state.md, changes-review.md, permissions-modes.md, subagents.md, adr/webview-stack.md, state-machines.md]
---

# Spec: Chat editor

The chat editor is one `WebviewPanel` per session in an editor tab. The webview app renders the session from store snapshots and patches (SPEC-API-10) and sends user actions back to the extension host. It never talks to OpenCode.

The states of the chat editor tab, of an answer and its parts, of the history, of Send and Stop and of Retry as the code builds them, with what the user sees in each: [state-machines.md](state-machines.md#9-answer-step).

## SPEC-CHAT-01 Panel lifecycle

**Traces:** FR-CHAT-01, FR-SES-10, FR-CON-11

- View type `opencode.chat`. Opening a session reveals its existing panel if one is open, else creates a panel in the active editor group. Any number of panels can be open at once; each shows exactly one session.
- Tab title: session title (truncated to 40 characters); tab icon: the icon of the session's display status (SPEC-API-06), falling back to the OpenCode icon.
- `retainContextWhenHidden: false`. A hidden panel keeps no DOM; when it becomes visible again, the host sends a fresh `init` from the store and the webview restores scroll position and draft from its saved state (SPEC-CHAT-06).
- `registerWebviewPanelSerializer("opencode.chat")` restores panels after reload; the saved state contains `{protocol, sessionID, draft, contextItems, scrollAnchor}`.
- If the session no longer exists (deleted elsewhere), the panel shows "This session was deleted." and offers "Close".
- **How v0.2.0 builds it** (`src/chat/`, `src/webview/`):
  - The controller (`editors.ts`) registers the `SessionOpeners` opener, the serializer and the command `opencode.chat.close` ("Close" of a deleted session, or the active chat editor). Restoring reads only `sessionID` from the saved state; the webview keeps the draft of an older `protocol` and drops the rest.
  - VS Code revives a restored tab only when it is shown (the visible tab of each editor group at once, background tabs when clicked), and `window.tabGroups` names a webview tab by view type and title only, so the controller cannot tell which session an unrevived tab holds. Opening that session meanwhile (Sessions view) opens a second tab. When the old tab is revived later, it is merged: the open chat editor stays, gets the old draft appended (`addDraft`) and is revealed; the old tab closes. No typed text is lost, but the old tab's position is.
  - The webview asks for `init` with a `ready` message when it has loaded (also after it was hidden), because a message posted before its listener exists is lost. Links post `openLink`; the host opens only http(s) (SPEC-CHAT-11).
  - A session is "deleted" when it was in the store and is gone, when a full snapshot lacks it, or when its history answers 404; until then an unknown session (a new one whose `session.created` has not arrived) shows "Loading the session...".
  - Tab icons are images built from the codicons of SPEC-SES-01 (`dist/icons`, a light and a dark variant each): a webview tab cannot show a theme icon. The VS Code API has no tooltip for webview panel tabs; the tab shows the title only.
  - Tab title and icon follow the store at once; the webview gets `patch` messages (SPEC-API-10).

**Acceptance criteria**

- AC-1 Given session A is open in a chat editor, when the user opens A again from the Sessions view, then the existing tab is focused and no second tab opens.
- AC-2 Given sessions A and B, then both can be open side by side in two editor groups and stream at the same time.
- AC-3 No terminal is created and no TUI process is started for any of this.

## SPEC-CHAT-02 Layout

**Traces:** FR-CHAT-10, FR-PERM-06, FR-CHAT-08, FR-CHAT-16.1

From top to bottom:

1. **Header bar** (fixed): session title, status, "model · agent" (read-only until the pickers of v0.4.0), folder (multi-root only, SPEC-INST-12), connection state when not `connected`, an "unattended" marker when active (SPEC-PERM-04), and at the right edge the `...` button "Session actions" (Rename, Compact, Saved approvals..., Delete; SPEC-SES-02, SPEC-PERM-09, v0.4.0). While the session compacts, the activity row says "Compacting...". The controls and the usage summary are not in the header; they sit in the toolbar of the input box (item 5).
2. **Todo panel** (fixed, collapsible, only when the session has a todo list): SPEC-CHAT-13.
3. **History** (scrolls): messages, parts, tool blocks, subagent blocks, prompts, result summaries.
4. **Pending area** (fixed above the input, only when needed): permission requests, questions, review holds (SPEC-PERM), queued messages (SPEC-CHAT-05).
5. **Input box** (fixed at the bottom): context chips, text area, Send/Stop button, mention and slash command popups, and a toolbar with slots for the controls: approval mode (v0.3.0), review mode (next to the approval mode), model and agent pickers (SPEC-CFG-07: the buttons "Agent" and "Model", in the order `+` `/` Agent Model Approval), context, commands and the usage summary (SPEC-CHAT-14) (v0.4.0), running subagents (v0.6.0); see SPEC-PERM-01 and SPEC-CFG-07.

- **How v0.2.0 builds it** (`src/webview/app.tsx`, `src/chat/view.ts`; the look of issue #38):
  - Header: the session title on the left, then the status, and "model · agent" on the right, read-only until the pickers of v0.4.0. The host sends them with the session: its selected model and agent (`session.model.selected`, `session.agent.selected`), else those of its latest assistant message; unknown ones are left out. On a narrow editor the model and agent are cut before the title; a screen reader reads them as "Model …, Agent …".
  - An activity row above the input box while the session or a subagent works: a running dot and "Working: tool target" while a tool call runs, the waiting status while it waits, else "OpenCode is answering"; while only subagents work, "1 subagent is working" or "N subagents are working" with a Stop at its end (SPEC-CHAT-07). It sits in the input area, outside the virtualized history, and is cut to one line. It is no live region; the announcers of SPEC-PLAT-03 speak.
  - The input box is one box: the text area (one line high, it grows with its content up to ten lines, at most 30% of the window's height so the pending area keeps room in a short window (#98), then scrolls; it shrinks again when text is removed or sent), and below it a toolbar row with two empty slots for later controls (approval mode, model, agent, context and commands on the left; usage and running subagents on the right), the key hint "Enter to send · Shift+Enter for a new line" (the default keys; it describes the text area), and Send or Stop at the right.
- **How v0.3.0 builds it** (`src/webview/approval.tsx`; #81): the "unattended" marker is a badge "Unattended" with the closed eye after the status, in the warning colour, its tooltip says that every permission request is approved once, automatically; it shows while the session runs unattended (SPEC-PERM-04). The left slot of the input toolbar holds the approval mode picker of a known session (SPEC-PERM-01); its list opens above it, over the input box.
- **The input box of v0.4.0** (the pickers, context, slash commands, @-mentions and the queue plug into it):

  ```
  ┌ pending area: cards, queued and held messages (2) ─────────────────────────┐
  ┌ input ─────────────────────────────────────────────────────────────────────┐
  │   ┌ popup above the box (≤10 rows, groups): @ files/subagents, / commands  │
  │ [src/a.ts:3-10 ×] [src/ ×] [reviewer ×]          ← chips (SPEC-CHAT-09)    │
  │ Fix the bug in @src/a.ts …                       ← text (SPEC-CHAT-18)     │
  │ [+] [/]  Build▾  claude-sonnet▾  Approval▾   hint   12.6k · $0.01 · 34%  [Send] │
  └────────────────────────────────────────────────────────────────────────────┘
  ```

  - **Toolbar:** on the left the controls in this order: context `[+]`, commands `[/]`, agent, model, approval mode (review mode next to it); then the key hint, the usage summary (SPEC-CHAT-14) and Send or Stop at the right. A control that is not there takes no room.
  - **Narrow layout (≤ 480 px):** the key hint goes first; the model name is cut with "…"; the usage shrinks to "34 %". Nothing wraps above 320 px.
  - **Popup** (the `/` and `@` lists, SPEC-CHAT-08, SPEC-CHAT-09): opens above the input box over the history, as wide as the box, at most 10 rows high (and at most 40 % of the window) before it scrolls; entries may come in groups with a heading. It opens when the user types a token: `/` at the very start of the text, `@` (or the full-width `＠`) at the start, after a space or after `(` (or `（`), up to the caret, with no space in it and at most 256 characters after the trigger. A source may decline a token (`/usr/lib` typed as text): no popup opens. Moving the caret into an old token does not open it; typing does. It closes when the token ends, the caret leaves it, the focus leaves the text area, on Escape or when an entry is accepted; an accepted entry that leaves a new token (a folder, `@src/`) opens it again, one that changes nothing does not. While it waits for its source it says "Loading suggestions..."; while newer entries load it keeps showing the last ones; with nothing found, "No matches"; it shows at most 100 entries, every group at least its first five, and then "N more. Type on to narrow the list." A screen reader hears "12 suggestions", "1 suggestion", "No matches" or "Loading suggestions..." through the polite announcer once typing rests (150 ms, as the recall), each only when it changes. Only a real pointer move over an entry makes it the active one. The focus stays in the text area: the text area is an ARIA 1.2 combobox of the list while it is open (`aria-expanded`, `aria-controls`, `aria-activedescendant`), a plain text box otherwise.
  - **Key order** of the text area (the first match wins):

    | # | State | Keys | Effect |
    | --- | --- | --- | --- |
    | 1 | IME composing | all | Left to the IME |
    | 2 | Popup open | Up/Down/Home/End/PageUp/PageDown | Move in the list (no modifier); with no entry, as in rows 3 and 4 |
    | | | Enter, Tab | Accept the active entry (no send, no newline); with no entry, as in row 4 |
    | | | Enter while the entries load | Nothing: no send, no accept ("Loading suggestions...", or older entries while newer load; owner decision of #169, so a fast "@src/a" and Enter never sends a half-typed mention; Tab still accepts an entry shown) |
    | | | Escape | Close the popup only (no Stop) |
    | 3 | Recall (SPEC-CHAT-18) | Up on the first line, Down on the last line | Previous / next own message |
    | 4 | Plain | Enter | Send, or queue while the agent works (SPEC-CHAT-05) |
    | | | Shift/Alt/Ctrl/Meta+Enter | Newline (Ctrl+Enter stays free for steer) |
    | | | Escape | Stop while working (SPEC-CHAT-07) |
    | | | Tab | Moves the focus (never trapped) |
    | 5 | Anywhere in the chat editor | Ctrl+. / Cmd+. | Cycle the agent |

    The keys of rows 1 and 2 never reach VS Code: the webview forwards a key that bubbles up to its window to VS Code's keybindings (Enter sends, Escape stops), so the text area stops their propagation and prevents their default. The popups need no context key in the keybindings' `when` clauses.
- **How v0.4.0 builds it** (the foundation, #164; `src/webview/input/`): `inputBox.tsx` is the input box (text area, popup, toolbar); `keys.ts` decides a key press by the table above (pure); `completion.ts` finds the token at the caret, caps the entries and inserts an accepted one (pure); `popup.tsx` is the popup, on the shared `listbox.tsx` that the approval picker uses too; `slots.tsx` names the toolbar slots (`context`, `commands`, `agent`, `model`, `approval`), the status slot before Send and the chips slot above the text, and the completion sources (`CompletionSource`: a trigger, a label, `results(query)`, cheap and asked once per query, which may answer `none`, `loading` or the entries, `pending` while newer ones load; `accepted(entry, token, inserted)`; `closed()`). Only the approval slot is filled, and no source exists yet: the release shows no popup. The view state keeps the context items of the chips (`ContextItem`: a file, a folder, a selection or an agent; at most 100, each validated when it is read back, by the host as by the webview: `src/chat/contextItems.ts`). The narrow layout drops the key hint (`--oc-key-hint-display` in `tokens.css`), and the approval mode is cut with "…" before the toolbar overflows (at 320 px with a 16 px font); the model and usage rules come with those controls.

**Acceptance criteria**

- AC-1 Given a session with 200 messages, when the user scrolls the history, then the header and the input box stay visible.
- AC-2 Given an open popup, when the user presses Enter, Tab or Escape, then the entry is accepted or the popup closes, and nothing is sent, no line is added and no run is stopped.
- AC-3 Given no popup, or a popup with no entry, when the user presses Tab, then the focus moves on: the input box never traps it.
- AC-4 Given 0, 1, 10 and 500 entries, then the popup says "No matches", shows 1 and 10 rows, and shows 100 with "400 more. Type on to narrow the list."; axe finds no violation in the four themes.
- AC-5 Given an IME composition, then no key opens, moves, accepts in or closes the popup.
- AC-6 Given an editor 320 px wide, then the toolbar does not wrap; at 480 px and below the key hint is gone.

## SPEC-CHAT-03 History rendering

**Traces:** FR-CHAT-03, FR-CHAT-22, NFR-PERF-02 (guideline)

- Markdown: CommonMark plus GFM tables, task lists and strikethrough, rendered in the webview by a bundled renderer (ADR-3). Raw HTML in model output is escaped, not rendered.
- Code blocks: syntax highlighting with token colors mapped to VSCode theme variables (ADR-3); each block has a Copy icon button (copies the raw code, no line numbers), shown while the pointer is over the block or the button has keyboard focus, and shows the language name. Every code block, also one that still streams, shows line numbers in a gutter left of the code, right-aligned, in `--vscode-descriptionForeground` (VS Code's line number colour is below 4.5:1 on a code block, issue #99); they are never part of copied text, however it is copied (issue #69). Tool output and diffs are out of scope.
- User messages show their text, context chips (read-only) and mentioned agents.
- Virtualized list: only messages near the viewport are in the DOM; older pages load when the top is reached (SPEC-API-10).
- **Follow newest (FR-CHAT-22):** while the history is scrolled to within 40 px of the bottom, new content keeps it pinned to the bottom. Following ends only on the user's intent: when the user scrolls up by input (wheel, keys, scroll bar or touch), also by less than 40 px, or scrolls further than 40 px from the bottom by other means, pinning stops and a "Jump to latest" button appears at the bottom right, below the history, so that it covers no content. The history's own scroll events never end following, also when the page changes size meanwhile; restoring a scrolled-up position (SPEC-CHAT-06) starts without following. Clicking "Jump to latest", or sending a message, pins again; the focus Jump to latest had goes to the history.
- **How v0.2.0 builds it** (`src/webview/markdown.tsx`, `highlight.ts`, `parts.tsx`, `history.tsx`, `virtual.ts`):
  - markdown-it (default preset, `html: false`, no linkify) with `@mdit/plugin-tasklist`; its token stream is turned into Preact elements, every text a text node, nothing set as HTML. Only http(s) URLs become links (images too, as a link to their URL: the CSP loads no remote image); other URLs stay text. Model headings start at level 3, below the message heading.
  - highlight.js with its "common" languages (`highlight.js/lib/common`); its output is read into text and token spans, and anything but escaped text and `<span class="hljs-…">` falls back to the plain code. Token colours map to the `--vscode-symbolIcon-*`, `--vscode-debugTokenExpression-*` and `--vscode-gitDecoration-*` colours (`src/webview/styles/code.css`); where one of them is below 4.5:1 on a code block, the token takes another colour VS Code uses for text, for that theme kind (issue #99; not always of the same hue): in light themes classes and types `--vscode-list-warningForeground` (else `--vscode-editorWarning-foreground`), variables, parameters and properties `--vscode-editorInfo-foreground`, numbers `--vscode-gitDecoration-untrackedResourceForeground` (without the Git extension `--vscode-debugTokenExpression-number`); in dark themes deletions `--vscode-list-errorForeground`. Code above 100,000 characters is not highlighted.
  - Copy runs `opencode.chat.copyCode` with the code through the host (FR-UI-01); the language label is the fence's first word, else "Text".
  - Copy (issue #44) is the codicon `copy`, named "Copy code" (`aria-label`, also its tooltip). It is visible while the pointer is over the code block or the focus is in it (`:hover`, `:focus-within`) and hidden by `opacity` only, so Tab still reaches it and the focus shows it. After a click it shows the codicon `check` (`data-oc-state="copied"`) in green and "Copied" for 2 s. The check takes `--vscode-testing-iconPassed`, VS Code's colour for passed tests (without it the git colour of untracked files); light themes take `--vscode-gitDecoration-untrackedResourceForeground` (without the Git extension `--vscode-debugTokenExpression-number`), because Light Modern sets passed tests to #73c991, 1.9:1 on a code block, and an icon needs 3:1 (WCAG 1.4.11; the E2E tests measure it in Dark Modern, Light Modern and both high contrast themes). "Copied" keeps the text colour of the header, and each code block has its own state and its own 2 s. "Copied" is the text of a polite live region (`role="status"`) left of the button, there before it is filled, so a screen reader says it once; the button keeps its name. Another click starts the 2 s again.
  - Line numbers (issue #69): `chat.code-gutter`, a `div` beside the scrolling `pre`, holds the numbers 1 to the number of lines, one per line (a final line break ends the last line and adds none; no code, no numbers). It is `aria-hidden="true"` and `user-select: none`: in Chromium, the webview engine, an element like that is left out of a copied selection that spans it, so a selection copied with Ctrl+C or Cmd+C, the context menu, or Copy (which copies the raw code, as does **OpenCode: Copy Code**) never holds a number, and a screen reader does not read them. The `code` element holds exactly the code and its token spans stay whole, so a token over several lines (a block comment) keeps its colour on every line. The gutter is outside the scrolling area, so it stays in place on horizontal scrolling, and shares font and line height with the code. Minimum width and padding are tokens in `styles/tokens.css`.
  - Each text part renders again only when its source changes, each message only when the patch replaced it: a delta re-renders the streaming part.
  - The virtualizer measures each rendered message (the distance to the next one, to the fraction of a pixel with `getBoundingClientRect`: `offsetTop` rounds, and the difference of two rounded offsets changed by 1 px with the spacer above, which made the history render without end, issue #115) and counts the others with the average; two spacers stand in for them. A message never takes its height from what is rendered next to it (issue #115). Scroll anchoring keeps the first visible message in place when content above it changes, including an older page coming in. Without layout (a hidden webview) every message is rendered.
  - At 200 px from the top, the webview asks for the next older page (`loadOlder`, SPEC-API-10).
  - Only the user ends following: the history notes the positions it scrolls to itself (following, Jump to latest, scroll anchoring, a restored position), and the scroll event of such a position keeps following, even when the page changed size before it came (a font loading, the input area or the header growing). A `wheel` up, ArrowUp, Page Up or Home in the history, a `pointerdown` on its scroll bar or a `touchmove` notes where the user starts; until the scroll event of it (at most 500 ms) the history does not pin the view, and a scroll up from there ends following. A position it did not set and has had no scroll event for yet (the user scrolled, then output came) stays where it is until that event decides; the resize observations of the frame end the wait. Every layout renders the messages for the current position when the rendered ones were laid out for another viewport. A restored position follows when it is within 40 px of the bottom. "Jump to latest" has a row of its own below the history.

**Acceptance criteria**

- AC-1 Given an answer with a fenced `ts` block, then it is highlighted and Copy ("Copy code") puts exactly the block's code on the clipboard and shows a green check mark and "Copied" for 2 s (the check at least 3:1 on the code block in Dark Modern, Light Modern, High Contrast Dark and High Contrast Light, issue #107).
- AC-2 Given streaming output and the user scrolled up 300 px, then the view does not move and "Jump to latest" is visible.
- AC-3 Given model output `<img src=x onerror=alert(1)>` as plain text, then it is shown as text.
- AC-4 Given an answer with a three-line code block, then the block shows the numbers 1 to 3 left of the code, and a selection over the block, copied with Ctrl+C or Cmd+C, is the code only, without numbers (the copy check is an owner check until the E2E job covers it).
- AC-5 Given a quote (also one with a heading, a list, a code block or another quote inside), a loose list item with several paragraphs, or a table cell, then its first block has no top margin and its last no bottom margin, so a quote has the same space above its first and below its last block (issue #97; `tests/webview/markdown-spacing.test.tsx`, the `quotes` fixture of the E2E tests).

## SPEC-CHAT-04 Streaming parts and tool blocks

**Traces:** FR-CHAT-02, FR-CHAT-04, NFR-COMP-02

- Text parts stream character deltas as they arrive. Reasoning parts stream into a "Thinking" block, expanded while streaming and collapsed when the step ends; once the reasoning ended, the block says how long it took ("Thought for N s"). A reasoning part without text has nothing to open: it is a plain row without toggle, "Thinking..." while it streams, then "Thought for N s".
- Each tool call is one block: icon, tool name, target, status (running, done, failed; "Waiting for you" while a permission request of the call is pending, SPEC-PERM-08), duration. Collapsed by default; expanded it shows input and output (output truncated after 200 lines with "Show all"). A Stop or a failed step always closes the calls it leaves open (`session.tool.failed` comes before `session.step.failed`, 2.4.1–2.4.3, `probes-tools`): the block shows "Failed", not "Running" or "Preparing", live and after a resync.
- Target per known tool (v2.4.x names; unknown tools use the generic rule):

| Tool | Target shown |
| --- | --- |
| `read`, `edit`, `write` | path (a file link, SPEC-CHAT-12) |
| `list` | path |
| `patch` | number of files and first path |
| `shell` / `bash` | command (first line) |
| `grep`, `glob` | pattern and path |
| `webfetch` | URL |
| `websearch` | query |
| `skill` | skill name |
| `todowrite` | "Todo list updated" (renders SPEC-CHAT-13) |
| `subagent` | subagent block instead (SPEC-SUB-01) |
| `question` | its questions, and once answered the answers, read-only; the form card in the pending area answers them (SPEC-PERM-05) |
| generic | tool name; target = first string field of the input named `path`, `file`, `url`, `command` or `query`, else none |

- Edit, write and patch blocks show the compact diff of their change inline (SPEC-CHG-03).
- **How v0.2.0 builds it** (`src/chat/tools.ts`, `src/webview/parts.tsx`):
  - The host builds the block (icon, target, input as JSON, output as text, duration from `ran` to `completed`); the webview cuts the output at 200 lines.
  - Blocks are disclosure buttons with `aria-expanded` and the stable IDs of docs/ui-elements.md; a click runs `opencode.chat.toggleBlock` through the host, which has the chat editor carry it out (`run`); from the Command Palette it acts on the focused block. "Show all" is `opencode.chat.showAll`.
  - "Thinking" is expanded while its message (the step) is not complete; the user's own choice wins. `subagent` uses the generic rule until v0.6.0, but its row already shows the status and duration of its child (SPEC-SUB-02); targets become file links in v0.4.0 (SPEC-CHAT-12).
  - Reasoning (issue #44): the label is "Thinking" while the part streams, then "Thought for N s" (N with two significant digits, as tool durations), from the part's `time.created` to `time.completed`; without both, "Thought". The record's times are those of the part's `.started` and `.ended` events, so the store takes the event times while it streams (contract test `store`, 2.4.1–2.4.3). A part whose text is empty or white space only is a plain row (`chat.reasoning-row`): no button, no disclosure, no body, no `data-block`. An empty `text` in `session.reasoning.ended` (or `.text.ended`) never replaces streamed deltas. A reasoning part still streaming when its step ends or fails (its `.ended` missed; on a Stop 2.4.3 sends `.ended` first) takes the step's time as its end.
  - Providers that deliver empty reasoning text: current Anthropic Claude models think by default but return their thinking blocks with empty text and a signature (OpenCode 2.4.3, Claude Sonnet, recorded 2026-12-03): `session.reasoning.started` and `.ended` carry `native.signature`, no `.delta` comes, and `.ended` has `text: ""`; the stored part is the same. With `thinking: {"type": "adaptive", "display": "summarized"}` in the model's options they stream a summary. Simple prompts may have no reasoning part at all. The OpenAI-compatible mock LLM of the contract tests cannot produce an empty reasoning part (an empty `reasoning_content` gives none), so a store unit test replays the recorded sequence.
  - Unknown parts show their type and their JSON, collapsed (SPEC-API-08). A part marked `gap` starts with "…" until it ends; an incomplete message ends with the note of SPEC-API-09.
  - The timeline look (issue #38): the user's message is a box; the parts of the assistant messages, their notes and error blocks are steps on a vertical line, each with a dot for its state (`chat.step-dot`: `thinking`, `done`, `running`, `error`, `interrupted`, none for a finished text), by colour and shape and hidden from screen readers; the step says its state in words. A tool call is a compact row; expanded, its input, output and error are one panel with the labels on the left.
  - The space between the steps (issue #109, on the layout grid of SPEC-CHAT-17 since #132; tokens `--oc-block-gap` and `--oc-inner-gap`, `message.css`): one line (2u) between a text, Thinking, a note, the error block or an unknown part and the step before or after it; one unit (u, half a line) between two tool calls in a row, a `subagent` row included, like a list; also across the messages of one turn, where the space sits inside the message so the line stays unbroken; whether the next message is an answer, and whether it starts with a tool call, comes from the message list, not from the element after it, which may be a spacer of the virtualizer (issue #115). A paragraph inside a step keeps one unit, and a step with nothing to show (an empty text) adds none. An answer ends with a tail of one unit; the user's message of the next turn starts one line below it, its box one line above the answer: one and a half lines from the last step to the next user message.

**Acceptance criteria**

- AC-1 Given the agent reads a file, then a collapsed block "read src/a.ts" appears; expanding it shows the tool input and the result.
- AC-2 Given reasoning is streamed, then the "Thinking" block is expanded during the step and collapsed afterwards, labelled "Thought for N s" once the reasoning ended.
- AC-3 Given a reasoning part without text (a provider that does not share it), then it shows a plain row without toggle: "Thinking..." while it streams, "Thought for N s" after.
- AC-4 Given an answer with text, Thinking and tool calls, then one line separates a text or Thinking step from its neighbours and half a line (one unit of the grid) separates two tool calls in a row (issue #109, #132).

## SPEC-CHAT-05 Sending and queueing

**Traces:** FR-CHAT-06, FR-CTX-05

- Enter sends; Shift+Enter inserts a newline (keybindings via `when` clause `activeWebviewPanelId == 'opencode.chat'` and focus in the input, rebindable, FR-UI-01).
- Send = `POST /api/session/{sessionID}/prompt` with `text`, `files` (context items, SPEC-CHAT-09) and `agents` (mentioned subagents, SPEC-CHAT-09).
- While the session is working, the input stays enabled. Sending then uses `delivery: "queue"`; the message appears as a queued chip in the pending area with "Edit" and "Remove" (`DELETE .../inbox/{inboxID}`), and moves into the history when `session.inbox.delivered` arrives. "Edit" is no `PATCH`: `PATCH .../inbox/{inboxID}` takes only `{delivery: "steer" | "queue"}` (SPEC-CHAT-07, `baseline`); Edit deletes the item and puts its text, files and agents back in the draft (F3 of the v0.4.0 plan, #15).
- Before sending, all attached context items are visible as chips (FR-CTX-05); nothing is attached that is not shown.
- Sending is blocked with a hint when the connection is not `connected`; the draft is kept. "No model provider is set up" (SPEC-CFG-09) is a hint above the input only: it never blocks Send (owner decision 2026-12-02).
- **How v0.2.0 builds it** (`src/chat/actions.ts`, `checks.ts`, `editors.ts`, `src/webview/app.tsx`):
  - Plain Enter in the input: the webview calls `preventDefault` (no newline) and lets the key reach VS Code, whose keybinding runs `opencode.chat.send`. Enter with Shift, Alt, Ctrl or Meta inserts a newline; Enter during an IME composition stays in the webview. The context key `opencode.chat.inputFocused` follows the focus of the input (`inputFocus` message). If the user rebinds Send, plain Enter still inserts no newline; Shift+Enter does.
  - The command posts `run {action: "send"}` to the webview, which answers with `send {sessionID, text}`; the Send button goes through the command too. The host checks the message (its own session, a string, not empty after trimming, at most `MAX_PROMPT_LENGTH` = 262,144 UTF-16 code units) and refuses the send when not connected, when the session was deleted, and while the session itself works (server status `busy` or `retry`). Descendants that work do not block it: in 2.4.1–2.4.3 the `subagent` tool returns at once, so a parent whose turn has ended is idle while its subagents run in the background (SPEC-SUB-04), and a prompt to it is accepted, starts a parent turn, the subagents run on, and each result arrives afterwards as a `<background-result>` that starts another parent turn (`probes-session` "SPEC-CHAT-05: a prompt to an idle parent whose background subagent works starts a parent turn; ...", `chat.test.ts` "SPEC-CHAT-05: sends to an idle parent while its background subagent works; ..."). It sends `text` unchanged and answers `result {action: "send", ok, error?}`. The text is never logged, only the action and OpenCode's error type.
  - **What a held item is, and what removing it does (v0.4.0 probes P1 and P3, #163; 2.4.1–2.4.3, `probes-session` "SPEC-CHAT-05 (P3): ..." two tests):**
    - The item (`GET .../inbox`, the response of the prompt and `session.inbox.enqueued`, `data.item`) is `{type: "user", payload: {text, files?, agents?}, delivery}`. `payload.files[]` holds each file as OpenCode read it at the send: `{data (the whole content, base64), mime, name, source: {type: "uri", uri}, mention?}`, and `payload.agents[]` as sent, with `mention`. So a held item with a large file is as large as the file, and the draft can be rebuilt from the item (Edit) without the extension keeping its own copy. The delivered message in `GET .../message` keeps the same `files` and `agents`.
    - `DELETE .../inbox/{inboxID}` of a held item is 204 and sends `session.inbox.cancelled` with `{sessionID, inboxID}` only, no payload: the extension keeps the item from `enqueued` or the list before it deletes. The item is never delivered. `DELETE` of an item that was delivered already, or that never existed, is 204 as well, with no event at all; a malformed ID (not `msg_…`) is 400. The extension therefore cannot tell from the response whether a removal came too late: it watches `session.inbox.delivered` of the item.
    - `PATCH .../inbox/{inboxID}` `{delivery}`: 204 and `session.inbox.delivery.changed` `{sessionID, inboxID, delivery}`; 409 for an item that is not held (delivered, never existed) and for one that is steered already; 400 for a bad ID or value.
  - Queueing (`delivery: "queue"`), files and agents follow in v0.4.0 and later. Until then Stop replaces Send while the session works (its own turn, also one a subagent result started), and the draft stays. While only its subagents work, Send stays and the activity row offers Stop (SPEC-CHAT-07).
  - Known race: a Send while subagents work can meet the parent turn that a background result starts at the same moment. OpenCode then refuses the prompt as busy; the draft stays and the error shows, and the user sends again once the turn is over.
  - One message at a time per session: while a send, Retry or "Compact and retry" is on its way, the host refuses another one ("A message to this session is already on its way."), and the webview keeps Retry disabled until its result. A `send` the checks drop is answered with a failed result, so the webview never waits for one.

**Acceptance criteria**

- AC-1 Given the agent is working, when the user sends "also add tests", then a queued chip appears, and after the current turn the message is delivered and answered.
- AC-2 Given a queued message, when the user removes it, then it is never delivered.

## SPEC-CHAT-06 Draft and view state

**Traces:** FR-CON-05, NFR-REL-01

- The webview saves `{draft, contextItems, scrollAnchor, expandedBlocks}` with `vscode.setState` on every change (`setState` is cheap and local, so a reload right after a keystroke keeps it), and reports it to the host (`stateSaved`) 300 ms after the last change and on `visibilitychange`.
- The draft is restored after a hide/show, a reconnect and a window reload; it is cleared only on a successful send.
- The scroll anchor is the first message in the viewport and how far it is scrolled; it is saved only while the history does not follow the newest content (FR-CHAT-22), or while a restored anchor is still waiting for its message (it is saved again as it came). A chat editor that followed opens at the newest content again, following.
- **How v0.2.0 builds it:** the host's `result {action: "send"}` names the text sent. On success the webview takes that text out of the draft: an unchanged draft is cleared, text typed after it stays, a changed draft stays whole; then it saves at once. Because the result names the text, this works also when the result comes after a hide or a reload: the host keeps a result for a hidden chat editor and posts it after the next `init`, and posts none to a closed one.

**Acceptance criteria**

- AC-1 Given a draft and two context chips, when the window reloads, then the restored chat editor shows the same draft and chips.

## SPEC-CHAT-07 Cancel

**Traces:** FR-CHAT-05, FR-CHAT-21

- While the session works, the Send button turns into "Stop"; while only its child sessions work (in the background, SPEC-SUB-04), Send stays and Stop is offered in the activity row. Command `opencode.chat.cancel`, default keybinding Escape in the input (when nothing popup-like is open); it stops the whole tree either way (SPEC-SUB-05).
- After a click or Escape, Stop says "Stopping..." and does nothing until the cancel is over (its 2 s watch and re-check included) or failed; the start is announced once in the polite live region (SPEC-PLAT-03). Stop does nothing while the connection is not `connected`. Stop is a neutral button with the stop icon and a red border (`--vscode-debugIcon-stopForeground`; high contrast keeps `--vscode-contrastBorder`).
- Cancel runs SPEC-SUB-05 (interrupt running child sessions, then the session), then:
  - pending forms are cancelled by OpenCode (`form.cancelled`); pending permission requests are re-listed and prompts for requests that are gone are withdrawn, because an interrupt emits no `permission.replied`;
  - changes already written stay listed in the review manager (SPEC-CHG-01);
  - the turn shows "Cancelled" and the session status becomes `cancelled`.
- Queued messages must not restart the agent on their own after a cancel. OpenCode does not deliver the inbox after an interrupt: queued items (`delivery: "queue"`) stay in the inbox in the order they were sent and no turn starts (2.4.1–2.4.3, `probes-session` "SPEC-CHAT-07: N queued messages stay in the inbox after an interrupt and do not start a turn", for 0, 1, 3 and 30 items). The interrupt drops the wake-ups recorded so far, and `POST .../interrupt` without `resume` wakes nothing; with `resume=true` only steered and control items are resumed, queued ones stay parked ([`run-coordinator.ts`](https://github.com/sst/opencode/blob/v2.4.1/packages/core/src/session/run-coordinator.ts#L146-L166), [`execution.ts`](https://github.com/sst/opencode/blob/v2.4.1/packages/core/src/session/execution.ts#L185-L201), the same in 2.4.3). The extension leaves them there; the pending area shows "2 queued messages held" with "Send now" and "Remove all" (`DELETE /api/session/{sessionID}/inbox/{inboxID}`). "Send now" is a steer (below).
  - Held means: until the next wake-up of the session. A queued prompt sent after the interrupt starts one execution that delivers the held items first, oldest first, one turn each, then itself. That holds whether it reaches OpenCode before the stopped turn has settled (a new wake-up: the execution starts at settle, same `interrupt`: "Wakes arriving during cleanup are new admissions and restart normally at settle") or after it (2.4.1–2.4.3, `probes-session` "SPEC-CHAT-07: a queued prompt after an interrupt starts one execution that delivers the N held messages first, in order, then itself", for 0, 1, 3 and 30 held items). A steered prompt or a subagent result wakes the session the same way: steered items first, then one queued item per idle boundary, the oldest first ([`inbox.ts` `promote`](https://github.com/sst/opencode/blob/v2.4.1/packages/core/src/session/inbox.ts#L567-L589)); probed, see "Send now" below. So any later message, also one sent during "Stopping...", sends the held items too unless the extension removes them first; v0.4.0 decides which (#15).
  - **"Send now" on an idle session (v0.4.0 probe P1, #163; 2.4.1–2.4.3, `probes-session` "SPEC-CHAT-07 (P1): PATCH {delivery: "steer"} on the last of N held items ..." for 0, 1, 3 and 30 items, and "... steering the item at position ..."):** `PATCH .../inbox/{inboxID}` `{delivery: "steer"}` on one of N held items of an idle (stopped) session is 204, sends `session.inbox.delivery.changed`, wakes the session and starts one execution. That execution delivers the steered item first, then all the other held items, oldest first, one turn each, and ends `succeeded`, whichever of the N was steered (first, middle, last). So "Send now" for one item sends all of them unless the extension removes the others first, or accepts that all go. For 0 held items nothing starts: an ID that is not held is 409.
  - **Steering during a running turn (P1; `probes-session` "SPEC-CHAT-07 (P1): a held item patched to steer during a running turn ..."):** a held item steered while the turn runs (also one sent with `delivery: "steer"`; a command sent while the session works is steered by default, SPEC-CHAT-08) joins that turn at its next model step: the next request has the tool results, then the item as a user message, in the same execution. An item that stays `queue` waits until the turn has ended and runs as its own turn afterwards, in the same execution. A Stop leaves steered items held too (`probes-session` "SPEC-CHAT-08 (P4): POST .../command while the session works ...").
  - **A subagent result reaching a stopped parent (P2; `probes-session` "SPEC-CHAT-07 (P2): the result of a subagent that reaches a stopped parent ..."):** an interrupt of the parent alone leaves its children running (`GET /api/session/active` lists the child). When the child ends, its result (a `synthetic` item, steered) wakes the parent: one execution delivers the result first, then the held items in their order, one turn each. So a result releases the held items without the user sending anything; the extension must not leave items held across a Stop it wants kept held while a child still works.
  - The event stream is not ordered with the API responses or the model's requests: the `session.execution.started` of the running turn can arrive after the model got the prompt and after later API calls returned (#41). So the extension tells turns apart by the order of the events on the stream (a `started` after the `interrupted`), never by the time of its own calls.
- **How v0.2.0 builds it** (`src/chat/actions.ts`, `cancel.ts`, `src/webview/app.tsx`):
  - Stop shows in the input toolbar while the session has server status `busy` or `retry` (`ViewSession.busy`; protocol 2, before it meant the tree, so a webview drops the messages of an older host), and in the activity row while only descendants do (`ViewSession.subagents`, their number: "2 subagents are working"); `opencode.chat.cancel` runs the cascade of SPEC-SUB-05. Every Stop (toolbar, activity row) is the same button; in the toolbar it is the same element as Send, so the focus stays on it when the one turns into the other, and when the activity row's Stop goes while it has the focus, the input box takes it.
  - "Stopping...": the host's `ChatActionRunner.stopping` holds from the Stop until the cascade, its 2 s watch and its re-check are over, the cancel failed, or a message was sent (`CancelCascade.cancelling`); `ViewSession.stopping` passes it on as it is, also while the tree is idle for a moment (between the interrupts and a parent turn that a cancelled subagent's result starts), so "Stopping..." is said once and no Stop flickers; no Stop shows while nothing works. "Stopping..." and a status change in the same patch are said together ("Stopping... The answer was stopped"). The flag belongs to the session the Stop was started in: a restored chat editor of a subagent shows no stopping state during its parent's cascade. A message sent during the cascade ends the watch, but the working subagents of the stopped turn are interrupted all the same. The host decides, so Escape and the Command Palette show it too. Inert means `aria-disabled="true"` (not `disabled`), so the button keeps the focus and is read as dimmed; the element has the state `stopping`. If the tree still works after the re-check, Stop works again.
  - An interrupt ends the step with error type `aborted` (2.4.1–2.4.3); such an answer shows "Cancelled" instead of an error block, and the display status is `cancelled`.
  - The pending area above the input shows a card per permission request of the session and its descendants (SPEC-PERM-02, -08, #79; protocol 3: the pending items carry the card model and the commands a request, so a webview drops the messages of an older host) and a form card per pending form (the questions of the `question` tool, SPEC-PERM-05, #84); a new request or form is announced in an assertive live region. Nothing is queued before v0.4.0, so there are no held items. The changed-files list follows in v0.5.0.

**Acceptance criteria**

- AC-1 Given a parent working with one running subagent and a pending permission, when the user presses Stop, then both sessions end, the permission prompt disappears, the turn shows "Cancelled", and files changed before stay in the changed-files list.

## SPEC-CHAT-08 Slash commands

**Traces:** FR-CHAT-07.1, FR-CHAT-07.2

- Typing `/` at the start of the input opens a filtered list. Entries:
  - **Client built-ins** (implemented by the extension, FR-CHAT-07.2):

| Command | Action |
| --- | --- |
| `/new` | New session (SPEC-SES-02), opened in a new chat editor |
| `/undo` | Revert the session to before the last user message (SPEC-CHG-07) |
| `/redo` | Undo the last revert (SPEC-CHG-07) |
| `/compact` | Compact the session (`POST .../compact`) |
| `/models` | Model picker (SPEC-CFG-07) |
| `/agents` | Agent picker (SPEC-CFG-07) |

  - **OpenCode commands** from `GET /api/command` (built-in server commands, config and plugin commands), with their description where they have one; run with `POST /api/session/{sessionID}/command` `{name, text, files?, agents?, skills?, delivery?}` where `name` is the command without the slash and `text` is the rest of the input line (F4 of the v0.4.0 plan, #15; the first version of this spec had `{command, arguments}`).
- If an OpenCode command has the same name as a client built-in, the built-in wins and the OpenCode command is listed as `/<name>` under "OpenCode", selectable only from the list.
- **What OpenCode does (v0.4.0 probe P4, #163; 2.4.1–2.4.3, `probes-session` "SPEC-CHAT-08 (P4): commands", six tests):**
  - **The list** (F5): `GET /api/command` gives `{location, data: [{name, description?}]}` and nothing else, so no source label and no note on what a command does; a command without a description has none. At the start it is `[]`; the catalog loads in the background on the first call, and `command.updated` (`data: {}`) comes once it has: the picker refetches on it. Then: the built-ins `init`, `review`, `goal` and `automation`, then the commands of `.opencode/commands/*.md` (the file name is the name, `description` from its front matter). A project command with a built-in's name replaces it: one entry, the project's description. Without `location` the instance's folder is used.
  - **`text`** is the arguments of the template: `$ARGUMENTS` is `text` whole, `$1`, `$2` its words (the last placeholder takes the rest). The user message OpenCode stores and sends to the model is the rendered template, without the command name or the slash; the events are those of a prompt (`session.inbox.enqueued` with `delivery: "steer"`, `session.inbox.delivered`), nothing names the command. `text` may be empty (`$ARGUMENTS` is empty), but must be there (400). The response is 204 without a body: the extension learns the message from the events.
  - **While the session works:** `delivery: "queue"` holds the rendered text as a queued item (like a prompt); without `delivery` it is steered and joins the running turn; `files` and `agents` are kept in the item.
  - **Errors:** an unknown name, also `/review` with the slash and an empty name, is 404 `{_tag: "CommandNotFoundError", command, message: "Command not found: <name>"}`; a missing `name` or `text`, or a `delivery` that is neither value, is 400; an unknown session 404. Nothing reaches the model.
  - **A template that runs a shell command (`` !`cmd` ``) raises no permission request**, under `shell: ask` and also under `shell: deny`: OpenCode runs it while it renders the template, and the output is part of the message. The same rule holds back, or refuses, a `shell` call of the model (`probes-session` "SPEC-CHAT-08 (P4): ... raises no permission request under `shell: %s`", with the control). A project command is therefore a way to run shell commands that the permission rules do not see: the extension cannot show a card for it, and the decision on whether to offer project commands (v0.4.0, #170 decision 5.2) rests on that.
- Tab or Enter completes; unknown `/xyz` is sent as plain text.

**Acceptance criteria**

- AC-1 Given a custom command `review` in `.opencode/commands`, when the user types `/rev`, then `/review` is offered with its description, and selecting it plus "src" runs the command with argument `src`.
- AC-2 `/undo`, `/redo`, `/compact`, `/models`, `/agents`, `/new` work without OpenCode handling them as commands.

## SPEC-CHAT-09 Context items and mentions

**Traces:** FR-CTX-01, FR-CTX-02, FR-CTX-05, FR-CTX-07, FR-SUB-06

- **Kinds:** file, folder, selection (file plus line range), subagent.
- **@-mention:** typing `@` opens a popup with two groups, "Files and folders" and "Subagents" (agent icon, FR-SUB-06). Files come from `workspace.findFiles` with a fuzzy match on the typed text (max 50 results, respecting `files.exclude`); folders are derived from the matched paths. Subagents come from `GET /api/agent` with mode `subagent` or `all`, not hidden.
- Choosing a file or folder inserts `@path` into the text and adds a chip; choosing a subagent inserts `@name` and adds an agent chip, sent in `agents` of the prompt (does not switch the session's agent). OpenCode only stores it (P5 below): the chip says so, and the `@name` in the text is what the model reads. Deleting the `@text` keeps the chip; the chip's remove button removes it.
- **Send to OpenCode (FR-CTX-01):** command `opencode.sendSelection` on an editor selection adds a selection chip (path, lines `start-end`, content) to the input of the most recently active chat editor and focuses it. IF no chat editor is open, THEN it creates a new session, opens its chat editor and adds the chip there. Without a selection, it adds the whole file as a file chip.
- **Prompt encoding:** file = `files: [{uri: "file://<abs path>"}]` (the field is `uri`; `url` is refused with 400); selection = its lines as a fenced block with path and line range in the prompt text, taken from the document (#168 security review: measured by its lines, not by the file); with unsaved changes the chip says "unsaved". IF a file chip's document has unsaved changes, THEN the file is sent the same way (OpenCode reads the disk); Retry of an older message sends a selection URI `file://<abs path>?start=<line>&end=<line>` as stored; folder = `file://<abs dir>`. OpenCode attaches a folder as `application/x-directory` with a listing ("Attached directory: <path>") and a line range as just those lines (2.4.1–2.4.3, `probes-session` "SPEC-CHAT-09: attaches folders and line ranges given as file:// URIs in `files[].uri`").
- **What `agents` and `mention` do (F6; v0.4.0 probe P5, #163; 2.4.1–2.4.3, `probes-session` "SPEC-CHAT-09 (P5): mentions", two tests):**
  - **A subagent is not called.** `agents: [{name}]`, with or without `mention`, is stored on the user message (`GET .../message` has `agents` as sent) and nothing else: the request to the model has only the text, no hint about the agent in the messages, the system prompt or the tools; no child session starts. An unknown name, or a primary agent's, is accepted without an error. So choosing `@reviewer` only has an effect if the text itself tells the model to use it (the `subagent` tool lists the available subagents), and the chip has to say what it does and does not do (#169).
  - **`files[].mention {start, end, text}` is stored, not used.** The offsets are not checked (past the end, reversed, negative), the text goes to the model as sent, then the file as "Attached file: <name>" with its content (a folder as in the line above). The stored message keeps the mention exactly as sent, so a client can tie the `@text` in the history to its file; a file without `mention` has none. Nothing on the server needs the offsets to be right.
  - **The finder** (`GET /api/fs/find`, P9; `probes-instance` "SPEC-CHAT-09 (P9): GET /api/fs/find", four tests) is a fallback for `workspace.findFiles`, and differs from it: query = a fuzzy (subsequence) match on the whole relative path, case-insensitive, no glob; best match first (the exact name `src/app.ts` before `src/application.ts` before `src/Zapp.ts`); entries are `{path, type}`, relative to the folder, directories end with `/` and appear only while a file below them is found (an empty folder never); `type=file|directory` filters; `limit` is a positive integer, default 50, no maximum (1,200 files answered with 1,000 on request); an empty query gives `[]`, a glob or a path leaving the folder too; a query of 1,000 characters is answered (nothing found), one of 100,000 is refused by the server with 431 (cap the query in the client); an unknown `location` folder is 404. **It ignores `.gitignore`, `files.exclude` and hidden files:** `ignored.txt`, `build/`, `.env`, `.hidden/` and `node_modules/` are found like any other file, so the extension must filter or mark them itself (FR-CTX-07).
- **Ignored files (FR-CTX-07):** the extension never adds context on its own in v1 (FR-CTX-03 is Should). When the user references a file matched by the repository's ignore rules, the chip and the popup entry show an "ignored" badge with the tooltip "Ignored by the ignore rules of the repository; sent because you added it." Check via the built-in Git extension API `Repository.checkIgnore()` only, no check outside a Git repository. There is no `git check-ignore` fallback (#168): a `git` process of the extension's own in an untrusted repository could run commands its configuration names (`core.fsmonitor`), while the Git extension honours Workspace Trust. Without the Git extension, or after 3 s, the chips go without the badge.
- Each chip has a remove button and an accessible name ("Remove src/a.ts, lines 3 to 10", with its badges: "Remove .env, ignored").
- **How v0.4.0 builds it (#168)** (`src/chat/context.ts` the checks, `contextCommands.ts` the VS Code glue, `contextItems.ts` the items both sides read, `src/webview/input/chips.tsx` the chips row):
  - **Where chips go:** to the chat editor named (the `+`), else the most recently active one that is still open (`ChatEditors.recentSessionID`), else a new session's (`sessionCreator`: a second call while one is on its way joins it, so two quick Send to OpenCode open one session). The chat editor comes to the front with the focus in its input box; a chat editor that is not ready yet gets them after its `init`. Nothing is sent: the user sends.
  - **Checked twice:** when added and again at send (the webview is untrusted, overview §3.4, and a file may have changed). An item goes only if its URI is a `file:` URI of this computer, the resolver of the clickable file paths (`FileResolver.check` of `src/chat/files.ts`, SPEC-CHAT-12: walked one segment at a time from the real path of a workspace folder, a link followed only to a target in a workspace folder, no UNC or device path, never `realpath` on the path) finds it in a workspace folder as a file or a folder (a workspace folder itself is a folder), and it fits the caps below. A refused item at send refuses the whole message, and the error names it; the draft and the chips stay. The kind of a URI the Explorer or another caller passes (file or folder) comes from the resolver too, never from a `stat` of the URI: nothing outside the workspace, no UNC path and no link to a share is touched.
  - **The host picks the paths, not the webview:** the host keeps, per session, the items it added itself (`src/chat/contextGrants.ts`, by `contextKey`, with the checked path in the URI). A send carries only those, by the host's copy; any other item (one a script in the webview made up) refuses the send with "The message was not sent: <label> was not added in this chat editor. Remove it and add it again." The set lives in the workspace state (`opencode.chat.contextGrants`), so the chips a chat editor restores after a reload still send; the restored view state alone grants nothing. It shrinks with the row: a send that worked takes out what it sent. Each add has a rising number (`AddContextMessage.seq`, rising across reloads too); the webview echoes the last one it applied in its saved view state (`SavedState.contextSeq`), and the host then takes out every item that state does not list and that it listed before (a removed chip) or that came with an add at or before the echoed number (a chip removed before its first saved state, or one the full row did not take: of 90 chips and 30 more, the 20 left out are refused at send). An item of a later add is on its way and stays. A saved state of an older webview, without the number, takes out only items it listed before. A saved state never adds one. A chat editor closed takes out the items it never listed (those still waiting for its `init`, and those of the last 300 ms). At most 200 items per session (twice the row, so a chip added before the host heard of a removal still fits; trimming drops the oldest items the row never listed, never one it lists) and 50 sessions. Agent chips name no path and pass as they are.
  - **Limits of the boundary (by design):** the boundary is "files the user added in this chat editor in this session and has not sent". A compromised webview (a script in rendered model output) can keep a chip the user removed: it only has to keep listing it in its saved state, and it can send it. It cannot add a file the user did not add. Retry and "Compact and retry" (SPEC-CHAT-16) send the stored files of an earlier message again; they are checked again for confinement (the resolver) and the caps, not against the items the host added, because the store has them from a message that was sent.
  - **Left open (time of check to time of use):** OpenCode reads a file by its URI after the check, so a path swapped for a symbolic link between the check and OpenCode's read is read where the link points; a hard link in the workspace to a file outside it is a file in the workspace to any path check (only the file system knows it is shared). Both need write access to a workspace folder, which can change the files sent anyway.
  - **Caps:** at most 100 chips (`MAX_CONTEXT_ITEMS`; one more is refused with "At most 100 context items go with one message; N were not added."), a file at most 1 MiB (`MAX_CONTEXT_FILE_BYTES`), the lines of a selection at most 1 MiB as text (only those lines count, whatever the size of the file), a folder at most 10,000 entries (`MAX_FOLDER_ENTRIES`, counted with `opendir`), lines or an unsaved file as a block of at most `MAX_INLINE_LENGTH` characters (`MAX_PROMPT_LENGTH` less 1,024 for the user's text; a chip that could never be sent is not made, with the error a send gives: "The message with the lines and unsaved files as text is too long: 262144 characters at most."), lines of a file that is not open read only if the file is at most 1 MiB on disk (checked with `stat` before VS Code opens it as a document; else "<file> is larger than 1 MB and not open in an editor. Open it to send lines of it."), and the files, lines and folder listings of one message at most 4 MiB together (`MAX_CONTEXT_BYTES`; a listing counts as the UTF-8 names of its entries plus a line break each, so 100 folders of 10,000 entries do not go in one message). OpenCode caps none of them (`probes-session` "SPEC-CHAT-09 (#168)", 2.4.1–2.4.3): it attaches a file whole, its base64 in the inbox event and in the stored message (a file past 24 MB makes them larger than the event stream takes, `MAX_SSE_BYTES` = 32 MiB, and a 5 MB file already made the mock's context overflow), and a folder as the list of all its direct entries (10,000 entries: about 150 KB of text).
  - **URIs:** the checked path as `pathToFileURL` writes it (lines as `?start=&end=` only when Retry sends an older message again). OpenCode reads names with spaces, non-ASCII, `#`, `%` and `?` and keeps `source.uri` exactly as sent (probe "sends file URIs ..."). Lines and an unsaved file go as text after the user's text, in a fenced block (the fence one backtick longer than the longest run in the text) headed `From path:start-end:`, with ` (unsaved)` for unsaved changes (the fixed first word keeps a name such as "```x" or "~~~x" from opening a fence of its own), the path with hidden characters escaped (`\n`, `\u{202E}`); the lines come from the open document, else the file opened as a document (after the check); the caps count that text, and the whole prompt stays within `MAX_PROMPT_LENGTH`.
  - **The store** keeps the files (`source.uri`, name, type, never the content) and agents of a user message (F11), at most 100 each; Retry sends them again (SPEC-CHAT-16).
  - **Logs** name counts, never a path or a text.
  - **Chips row:** a toolbar named "Context" (`role="toolbar"`), described by its keys ("Arrow keys move between the items; Delete removes one."), inside the input box above the text; each chip has its kind's icon (`file`, `folder`, `list-selection`, `hubot`), its label (a selection `src/a.ts:3-10`, one line `src/a.ts:7`, a subagent `@name`), the badges "ignored" and "unsaved" with their meaning as the tooltip, and a remove button. The remove buttons are one tab stop (roving tabindex): the arrow keys move between them, Home and End go to the first and last, Delete or Backspace removes the chip. A remove button is named with the badges ("Remove .env, ignored") and described by what they mean (`aria-describedby`), so the meaning is heard without hovering. A remove runs `opencode.chat.removeContext` naming the chip by a digest of its key (what it names), not by its place, so a row that changed during the round trip still loses the chip meant; the host hands it back as a `run`, the chip goes, and the focus moves to the next chip's remove button, else the one before, else the input box. Adding announces "Context added: a.ts; .env, ignored" (up to three, with their badges) or "N context items added". A sent message takes its chips along: they leave the row after the send worked, a chip added meanwhile stays. The chips are kept in the view state (SPEC-CHAT-06).
  - `PROTOCOL` stays 3: the message `addContext`, the action `removeContext`, `SendMessage.contextItems`, `ResultMessage.contextItems`, `ChatStrings.context` and the flags `ignored`/`unsaved`, `AddContextMessage.seq` and `SavedState.contextSeq` are optional or new and change nothing an older webview reads.
- **How v0.4.0 builds the @-mentions (#169)** (`src/chat/mentions.ts` the index and ranking without VS Code, `mentionHost.ts` the VS Code glue, `src/webview/input/mentions.ts` the completion source of SPEC-CHAT-02):
  - **The index:** the host lists the workspace folders' files with `workspace.findFiles` on the first `@`, at most 50,000 (`MAX_INDEX_FILES`), without hidden paths (a segment starting with `.`) and without the `search.exclude` patterns, as Quick Open does, so `node_modules` does not fill it. A file watcher keeps it current (created, deleted, a folder deleted with all below it); a change of the workspace folders, `files.exclude` or `search.exclude` drops it, and the next `@` lists again. Folders come from the paths of the files.
  - **Beyond the cap:** a workspace with more files asks the finder (`GET /api/fs/find`, P9) for a typed query, at most 200 entries; the index answers an empty query, or any query while OpenCode is not connected. The finder ignores `.gitignore`, `files.exclude` and hidden files, so its entries pass the same filters as the index's: absolute paths, `..` and hidden entries are dropped, then `files.exclude` and `search.exclude`.
  - **Ignored and hidden files are not offered:** of the best 200 candidates, those the Git extension's `checkIgnore` names are dropped (asked once per path, again after a `.gitignore` changed; IF the Git extension fails or does not answer in 3 s, THEN nothing counts as ignored, as for the chips' badge). Hidden files are never listed. A file is still sent when the user adds it with `+` or Send to OpenCode, with its badge (FR-CTX-07).
  - **Ranking:** a fuzzy subsequence match on the relative path (consecutive characters and word starts count more; the exact name, then a name starting with the query, then the query as one run, first); ties go to the shorter path. Subagents are ranked the same way on their name. At most 50 entries (`MAX_MENTION_RESULTS`): files and folders first, subagents after them, each group at least 25 when the other has more.
  - **Confined:** every path the popup offers passed the resolver of the chips (`FileResolver.check`, SPEC-CHAT-12) before the webview sees it; a refused one is replaced by the next candidate.
  - **The webview names keys, never paths:** it asks with `mentionQuery {sessionID, seq, query}` 50 ms after the last keystroke (`MENTION_DEBOUNCE_MS`); `seq` rises with every keystroke. The host answers `mentionResults {seq, entries}`, each entry with a short key (`[0-9a-z]{1,16}`), its kind, label and the subagent's description; an answer is applied only if its `seq` is the newest asked, and a newer query cancels the older search on the host. A pick is `mentionPick {sessionID, seq, key}`: the host looks the key up in what it offered for that `seq` (the last 4 answers per chat editor) and adds the file or folder through the same checks and grants as the `+` button (above), the subagent as an agent chip. A key the host never offered adds nothing.
  - **Caps on both sides:** a query of more than 256 characters (`MAX_MENTION_QUERY_LENGTH`) opens no popup and asks nothing; the host refuses one longer (`checks.ts`) and cuts what it searches to 256. At most 50 entries are applied; an entry with an unknown kind, a key that is not one, or an empty label is dropped.
  - **Enter while the entries load does nothing** (no send, no accept, nothing goes on to VS Code); once they are there, Enter accepts (SPEC-CHAT-02, key order). Typed on, the older entries show while the newer load, and Enter waits for them; Tab accepts the one shown.
  - **Logs** name counts, never a query or a path.
  - `PROTOCOL` stays 3: the messages `mentionQuery`, `mentionResults` and `mentionPick` are new, `ChatStrings.mentions` and `ContextStrings.agentHint` optional; a webview without the mention strings offers no `@` popup.

**Acceptance criteria**

- AC-1 Given lines 3-10 of `src/a.ts` selected and chat editor B was last active, when the user runs "Send to OpenCode", then B shows a chip `src/a.ts:3-10` and has focus.
- AC-2 Given no chat editor open, when the user runs "Send to OpenCode", then a new session opens with the chip.
- AC-3 Given `build/out.js` is in `.gitignore` and `.env` is hidden, when the user types `@out` or `@env`, then neither is offered; given the user adds `.env` with `+` or Send to OpenCode, then the chip shows the "ignored" badge (#169: ignored and hidden files are not offered in the popup).
- AC-4 Given subagent `reviewer`, when the user types `@rev`, then `reviewer` appears in the "Subagents" group, visibly distinct from files.

## SPEC-CHAT-10 Mermaid diagrams

**Traces:** FR-CHAT-11, FR-CHAT-12, FR-CHAT-13, NFR-SEC-06

- Mermaid is bundled, version pinned (11.x, tested with 11.17.2 in the spike), `mermaid.initialize({startOnLoad: false, securityLevel: "strict", theme: "base", themeVariables})`.
- `themeVariables` are computed from VSCode CSS variables (`--vscode-editor-background`, `--vscode-editor-foreground`, `--vscode-focusBorder`, `--vscode-editorWidget-background`, `--vscode-charts-*`). On a theme change (body class `vscode-light`, `vscode-dark`, `vscode-high-contrast`, `vscode-high-contrast-light` changes) all visible diagrams re-render.
- A fenced block with language `mermaid`:
  - still open (no closing fence yet): source shown as code with the notice "Diagram is still being written."
  - closed: `mermaid.parse()`; valid: rendered SVG; invalid: source shown with "Diagram could not be rendered: <parser message>."
- Every diagram block has "Show source" (toggles SVG and source) and "Copy source".
- Diagrams render lazily when they come into view.

**Acceptance criteria**

- AC-1 Given an answer with a valid flowchart, then a rendered SVG in theme colors appears; switching to a light theme re-renders it in light colors.
- AC-2 Given the diagram is streaming, then the source and notice are shown until the closing fence arrives, then the SVG.
- AC-3 Given invalid syntax, then source and error notice are shown, no empty box.
- AC-4 Given a rendered diagram, "Copy source" copies the exact fenced content.
- AC-5 Given a label `<img src=x onerror=...>`, then no script runs (spike F3 probe as automated test).

## SPEC-CHAT-11 Content security policy

**Traces:** NFR-SEC-06

- Policy (meta tag, per panel nonce):

```
default-src 'none';
script-src 'nonce-{nonce}';
style-src {cspSource} 'unsafe-inline';
img-src {cspSource} data:;
font-src {cspSource};
connect-src 'none';
```

- `'unsafe-inline'` for styles only, because Mermaid injects inline styles (spike F3); scripts stay nonce-only, never `'unsafe-inline'` or `'unsafe-eval'`.
- **Accepted deviation from NFR-SEC-06 wording:** CSP cannot limit inline styles to diagram elements, so the allowance applies to the whole chat editor page. The risk is CSS injection only (no script execution), mitigated by escaped HTML (SPEC-CHAT-03), Mermaid strict mode and DOMPurify. Decided 2026-11-29 (OS-6): accepted; no sandboxed iframe per diagram. Recorded as an erratum to NFR-SEC-06 in [traceability.md](traceability.md#errata).
- `localResourceRoots`: the extension's `dist/webview` folder only. `enableScripts: true`, `enableCommandUris: false`, `enableForms: false`.
- Links in rendered content are intercepted: `http(s)` links open with `env.openExternal` after VSCode's own link confirmation; file links per SPEC-CHAT-12; all other schemes are inert text.

**Acceptance criteria**

- AC-1 An automated test loads the webview HTML in a browser with the policy and checks: no CSP violation for scripts during a normal session render, and a violation (blocked) for an injected inline script.

## SPEC-CHAT-12 Clickable file paths

**Traces:** FR-UI-04

- Candidates: in rendered text and inline code (not in code blocks, not inside a link), relative or absolute paths with a slash or a file extension, optionally followed by `:line`, `:line:col`, `#Lline` or `#LlineCcol`; the target of a Markdown link that is a path, not a URL; and the file of a tool row (`read`, `edit`, `write`, the first file of `patch`; `list` names a folder). An inline code span is one candidate, spaces included; in running text white space ends a candidate. A candidate is at most 4,096 characters; a message asks for at most its first 500.
- The webview asks the host in one batch per message (`resolvePaths`), once the message has ended, and the answers of the latest turn again when that turn ends (busy to idle), so a file the agent writes later in the turn gets its link (decision 8.2 of issue 172). Otherwise it asks again only when its candidates changed. The host checks one batch at a time per chat editor and keeps only the newest batch per message, of at most the 50 newest messages; the answer (`paths`) names the candidates that are files, and replaces the earlier answer for that message.
- The host decides what is a file, never the webview (decision 8.1 of issue 172):
  1. Refused before any file system access: `~` paths, UNC and device paths (`\\server`, `//server`, `\\?\`, `\??\`), URLs, control characters and, on Windows, a colon after the drive (an alternate data stream, a drive-relative path) and a reserved device name in any segment (`CON`, `PRN`, `AUX`, `NUL`, `COM1` to `COM9`, `LPT1` to `LPT9`, with any extension).
  2. A relative path is tried against the session folder, then each workspace folder; an absolute path as it is. Each try must lie inside a workspace folder (or its real path) by path, not by text, before it is looked up; `..` that leaves the folders is never looked up.
  3. The path is walked one segment at a time from the real path of its workspace folder with `lstat`; the file system never follows a link. A symbolic link is read (`readlink`) and its target joined by text; the walk follows it only if that target lies in the real path of a workspace folder and is no UNC or device path (rule 1). The last segment must be a file (not a folder). A link out of the workspace, also out and back in, is no file of it; an existing path outside the workspace folders stays plain text.
  - Guaranteed: the check calls the file system only for the real paths of the workspace folders and for paths in them whose every parent is a real folder in them. Nothing outside the workspace folders is touched, so a link to a network share or a mount cannot make the host reach the network.
  4. Without a workspace folder nothing is a file.
- Only those paths become links (`chat.file-link`, `chat.tool-file-link`); no broken links. A link is a real link: focusable, Enter opens it. The path never goes into an `href`; the link carries no URL.
- Click, Enter, or `opencode.chat.openFile` from the Command Palette (the file link with the focus): the host checks the path again by the same rules, then opens the checked path in its workspace folder, as VS Code shows the folder (not its real path, which may be a network path of a mapped drive or outside a linked workspace folder), with `vscode.open`, as a preview, with `selection` at the line (and column); in the last active text editor group if it is not the chat editor's and still exists, else beside the chat editor. A path that is no file any more shows an error ("This file is not in a workspace folder, or it no longer exists."), as does a path over 4,096 characters and a file VS Code cannot open; the log names no path.
- The webview is an untrusted sender (overview §3.4): `resolvePaths` only for a message of its own session, 1 to 500 strings of 1 to 4,096 characters; `command` carries a `path` only for `opencode.chat.openFile`.
- Accepted: the file may change between the check and the open (it is checked on each click).

**Acceptance criteria**

- AC-1 Given the answer contains `src/app.ts:42`, when the user clicks it, then `src/app.ts` opens with the cursor on line 42.
- AC-2 Given the answer contains `src/missing.ts`, which does not exist, then it is plain text.
- AC-3 Given the answer contains `../../etc/passwd`, `~/.ssh/id_rsa`, or a link in the workspace to a file outside it, then each is plain text, and the first two are never looked up.
- AC-4 Given the answer names `src/new.ts` before the agent writes it in the same turn, when the turn ends, then `src/new.ts` is a link.
- AC-5 Given a file link whose file was deleted, when the user clicks it, then nothing opens and an error says so.
- AC-6 Given `docs/x.md` in the workspace is a symbolic link to `\\server\share\x.md` or to a file outside the workspace, when the answer names it, then it is plain text and the target is never accessed.

## SPEC-CHAT-13 Todo list

**Traces:** FR-CHAT-16.1

Enabling the tool is specified in SPEC-CFG-01 and SPEC-CFG-02.

- Source: `todowrite` tool results (`metadata.todos`, items `{content, status, priority?}`; statuses `pending`, `in_progress`, `completed`, `cancelled`).
- In the stream, each `todowrite` call renders as a compact block "Todo list updated" with the changed items.
- The todo panel under the header always shows the latest list: collapsed it shows "Todo 3/7" and the current in-progress item; expanded it lists all items with status icons (pending, in progress, done, cancelled). It is visible without scrolling the history (FR-CHAT-16.1). It updates live on each new `todowrite` result.

**Acceptance criteria**

- AC-1 Given the agent writes a list of 5 items and later marks 2 completed, then the panel shows "Todo 2/5" without the user scrolling, and the stream shows both updates.

## SPEC-CHAT-14 Session usage

**Traces:** FR-CHAT-08

- **This session only (owner decision, v0.4.0):** the usage indicator shows `Session.tokens` (per token kind) and `Session.cost` of the session in the chat editor, as OpenCode reports them (not re-summed from messages; spike F4), and updates on `session.usage.updated` for that session. The totals including subagents, `tokens(s) = s.tokens + sum(tokens(c) for every child c of s)` (summed per token kind) and `cost(s) = s.cost + sum(cost(c) for every child c of s)`, are the tree total of the subagents block (v0.6.0, SPEC-SUB-02); the tooltip's "this session" vs "subagents (n)" split comes with it.
- **Displayed tokens:** input, output, reasoning, cache read, cache write; the usage indicator in the status slot of the input toolbar (before Send or Stop, placement per SPEC-CHAT-02) shows the sum as "12.6k tokens" (compact: `k`, `M`, `B`, `T`; above 999T ">999T") and the cost as "$0.0116" (US dollars, two to four decimals; a cost of 0 shows "$0.00", below $0.0001 "<$0.0001"). The indicator shows once the session has tokens, a cost or a context fill; before the first answer the slot is empty.
- **Context fill (own session only):** tokens of the session's last assistant message that has tokens (input + output + reasoning + cache read + cache write) divided by `limit.context` of that message's model (`GET /api/model`, read with the provider check, SPEC-CFG-09, and keyed by provider and model ID), shown as "context 34 %" (a whole percent, ">999 %" beyond). Unknown limit (model not in the catalog, the catalog not read yet, no positive `limit.context`): "context n/a". The fill reads the latest message that has tokens, so a step that failed before it reported any does not empty it.
- **Hover and description:** the title of the indicator and a visually hidden text in it (read once; the group has no `aria-describedby` for it) list the breakdown by token kind in full ("Input tokens: 10,000" and so on), the cost, and the fill as "context 34,000 of 100,000 tokens".
- **Narrow layout** (480 px and less, SPEC-CHAT-02): the indicator keeps the context fill only ("34 %"), or the tokens while the limit is unknown, so Send keeps its room; nothing wraps above 320 px.
- **How v0.4.0 builds it** (`src/chat/view.ts`, `src/webview/metrics.tsx`): the host sends `ViewSession.usage` (`tokens`, `cost`, `context {used, limit?}`) in the patch of the session; the numbers are written in the webview with `Intl` in the display language of VS Code. The limits come from `Model.Info` (`limit.context`) of the catalog the provider check reads, kept in the store (`setModelLimits`); an empty catalog never clears known limits, and a change of the limits repaints every open chat editor. An older host sends no usage and no strings, and the webview shows no indicator.
- Extension points: FR-CHAT-18 (Should) warns at a threshold from the same fill value; FR-CHAT-19 (Could) uses `/api/experimental/session/stats`.

**Acceptance criteria**

- AC-1 Given a session with own totals 8600/393 tokens, then the indicator shows the tokens and cost of that session, and a child's usage is not added (spike F4 numbers as a fixture test).
- AC-2 Given a latest answer of 34,000 tokens and a model with `limit.context` 100,000, then the indicator shows "context 34 %"; given a model without a limit, "context n/a".
- AC-3 Given no answer yet, then the slot is empty; given 10⁹ tokens, a cost of 0 or an unknown cost, then the indicator shows "1B tokens", "$0.00" or no cost, and never throws.

## SPEC-CHAT-15 Metrics per answer

**Traces:** FR-CHAT-17, FR-CHAT-23

- One "answer" = all assistant messages and steps of one user message (a turn).
- Footer under each answer (owner decision, v0.4.0: a muted line, expandable), under its last step, collapsed to one line ("mistral-large · 2.1k in · 380 out · $0.004 · 1.2 s / 9.8 s"), expandable to:
  - model(s) used (more than one if switched mid-turn, in the order they answered),
  - input, output, reasoning, cache read, cache write tokens (sums of the turn's steps),
  - cost (sum),
  - time to first output = first `time.firstToken` of the turn minus the user message's `time.created`,
  - total response time = last `time.completed` of the turn minus the user message's `time.created`,
  - the number of steps.
- **When it shows:** once the answer is done: not under a step that still streams, and the newest answer only while the session does not work. A cost of 0 shows beside tokens (a free model); a cost that is unknown is left out; without tokens a cost of 0 is left out; times are never negative (a clock that went back shows 0); without the user message (an older page not loaded) the times are left out. A turn that crosses midnight is a difference of two times and needs no special case.
- **Clock times (FR-CHAT-23, owner decision: `HH:MM` only):** every user message and every answer step shows its time as `HH:MM` in the display language of VS Code ("09:41", in English "09:41 AM"), right of the message or step, next to its duration: in the empty line above the box of a user message, at the end of the row of a tool call or Thinking, and in a line below an answer text with its duration. The full date and time with seconds is the hover text (`title`); the element is a `time` with a `datetime`, and a screen reader reads "at 09:41" (the visible text is hidden from it), with the date before it ("on Dec 5, 2026 at 09:41") when the time is not today. A tool call's accessible name ends with the clock as it is written ("read a.ts, Done, 0.12 s, 09:41 AM"; the name holds the visible text, WCAG 2.5.3; the date follows it when the time is not today), as does the name of a Thinking button; the footer is a group named "Answer metrics" and its button's name starts with its visible line, without the group's name again.
- **Where the times come from:** the user message's `time.created`; the `time` of reasoning and tool parts as OpenCode saves them; the text parts' times from the live events (`session.text.started` and `.ended`) of this window. OpenCode 2.4.1 to 2.4.3 save no `time` with a text part, so a text part this window did not see stream (a session opened later) shows the clock time of its step (`time.created`) and no duration; a resync keeps the times its events gave it, and fills in the start or the end the record lacks.
- **How v0.4.0 builds it** (`src/chat/metrics.ts`, `src/webview/metrics.tsx`, `src/webview/history.tsx`): the host sends the times with each message (`at`, `step`) and no sums; the webview computes the footers from the messages it holds (`turnFooters`), keeps one object per unchanged footer, and passes it to the one message it belongs to, so a step that changes renders its own message and no other. The first-output and end times of a step are sent when the step is complete, so a first token costs no extra patch.

**Acceptance criteria**

- AC-1 Given a turn with three steps, then the footer sums their tokens and cost, and both times are computed as above (fixture test).
- AC-2 Given a turn with 1 step, 50 steps, a model switched mid-turn, 10⁹ tokens, a cost of 0 or an unknown cost, then the footer shows each as above; given no answer yet, then there is no footer.
- AC-3 Given a user message at 09:41 and an answer step at 09:42, then each shows its time next to it in the display language ("09:41 AM" in English, "09:41" in German), with the full date and seconds on hover; a turn across midnight shows the times of both days.
- AC-4 Given 500 messages, when the last step gets its tokens, then only its message renders again.

## SPEC-CHAT-16 Errors and retry

**Traces:** FR-CHAT-20

- On `session.step.failed` or `session.execution.failed`, the turn shows an error block with a readable cause and OpenCode's message:

| OpenCode error type | Cause shown |
| --- | --- |
| `provider.auth` | Authentication with the provider failed |
| `provider.rate-limit` | Rate limit reached |
| `provider.quota`, and its variants `provider.free-limit`, `provider.go-limit`, `provider.budget-limit`, `provider.model-budget-limit`, `provider.chatgpt-limit`, `provider.chatgpt-workspace-limit` (OpenCode's message says which limit) | Quota exceeded |
| `provider.transport`, `provider.timeout` | Network failure or timeout |
| `provider.content-filter` | The provider blocked the answer (content filter) |
| context overflow: `provider.invalid-request` after a `session.compaction.failed` in the same execution | Context window exceeded; compaction suggested |
| other | "OpenCode reported an error" plus the type |

- When the provider stopped the answer partway, the block also says "The answer above is incomplete.": the error type starts with `provider.` and the failed step shows text, Thinking or a tool call before the error (a part that has only started and is still empty does not count). An error before any output, and an error that is not the provider's (`tool.*`, `permission.rejected`), has no such note. A content-filter block is the usual case; the other `provider.*` errors that end a stream (`provider.transport`, `provider.internal`, `provider.invalid-output`) get the note when the step already showed output.

- The `provider.*` error types 2.4.1–2.4.3 can emit (read from the binaries; identical in all three): `provider.auth`, `provider.rate-limit`, `provider.quota`, `provider.content-filter`, `provider.transport`, `provider.timeout`, `provider.invalid-request`, `provider.invalid-output`, `provider.internal`, `provider.unsupported-operation`, `provider.unknown`, `provider.no-route`, and the quota variants (shown as "Quota exceeded") `provider.free-limit`, `provider.go-limit`, `provider.budget-limit`, `provider.model-budget-limit`, `provider.chatgpt-limit`, `provider.chatgpt-workspace-limit`. There is no type for an overloaded provider: the `overloaded` reason of `ProviderRequestError` in `src/api/schema.d.ts` belongs to the generate endpoints, not to session errors, so such an error arrives as another type (for example `provider.internal`) and is "other". `provider.content-filter` is OpenCode's mapping of the provider's content-policy error; the provider's own text (for example Anthropic's `invalid_request_error: Output blocked by content filtering policy`) is OpenCode's message.
- What 2.4.1–2.4.3 report (`probes-errors`): an invalid key fails at once with `provider.auth` (status 401); a rate limit is retried by OpenCode (`session.retry.scheduled` with `provider.rate-limit` and `retryAfterMs`); an exhausted quota fails at once with `provider.quota` (status 429); a stalled stream is retried as `provider.transport` "Timed out waiting for response data". A context overflow has no own type (OS-3): OpenCode first compacts (`session.compaction.started` with `reason: "auto"`), and when that fails (`session.compaction.failed`) the execution fails with `provider.invalid-request` (status 400) and the provider's message ("OS-3: a context overflow first tries compaction, then fails with provider.invalid-request"). The extension shows the overflow cause only for that sequence; a `provider.invalid-request` without it is "other".
- The block offers "Retry": the same user message (text, files, agents) is sent again as a new prompt. For context overflow it also offers "Compact and retry".
- While OpenCode retries by itself (`retry` status), the turn shows "Retrying in N s (attempt n)".
- **How v0.2.0 builds it** (`src/chat/errors.ts`, `actions.ts`, `src/store/`):
  - Overflow: live, the store marks a `step.failed` with `provider.invalid-request` that follows a `session.compaction.failed` of the same execution. In a fetched history OpenCode stores the failed compaction after the failed answer, so the store marks every `provider.invalid-request` answer of an execution (from the user message to the idle marker) that has a compaction record with an error.
  - Retry sends the user message before the failed answer again, its text, files and agents (v0.4.0, #168: the files by their stored URIs, checked again as a send's are, an unsaved editor not inlined: OpenCode reads the file as it is now; a file that is gone or too large now refuses the Retry and says why; "Compact and retry" checks them before it compacts and again after); it does not look past the end of a turn (`idle`) or a subagent result (`synthetic`): such an answer has no message to send again. From the Command Palette it takes the last failed answer. Retry hides while the session works and, like Send, does not wait for subagents in the background (SPEC-CHAT-05). "Compact and retry" hides, and the host refuses it, while the session or one of its subagents works (`SessionStore.treeBusy`): no probe covers a compaction while subagents run.
  - "Compact and retry" calls `POST /api/session/{sessionID}/compact` (in 2.4.1 `Session.compact` admits the compaction, wakes the session and returns; the compaction runs in an execution of its own), waits until that execution has ended, and sends the text only if it succeeded and no `session.compaction.failed` came (`SessionStore.compactionOf`). A failed manual compaction does not fail its execution: a summary outside OpenCode's template gives `session.compaction.failed` ("Compaction summary did not match the required template"), then `session.execution.succeeded` (`chat.test.ts` "when the compaction of Compact and retry fails ..."). A failed or stopped compaction sends nothing and says "The session was not compacted, so the message was not sent again."; the wait also ends after 10 minutes, on a lost connection and on a deleted session. Sending only after the end, instead of queueing behind the compaction, means a failed compaction never leaves the message waiting in the inbox.
  - `session.retry.scheduled` gives `attempt` and `at` (else the event time plus `retryAfterMs`). The host sends the time left by its own clock (`remainingMs`, the server runs on the same machine), and the webview counts down from when it got it; the countdown shows in the pending area above the input and ends with the next step or the end of the execution.

**Acceptance criteria**

- AC-1 Given an invalid API key, when the user sends a message, then the chat editor shows "Authentication with the provider failed" with OpenCode's message and a Retry button.

## SPEC-CHAT-17 Theme, font and language

**Traces:** FR-UI-02, NFR-UX-02

- All colors come from `--vscode-*` CSS variables; no hard-coded colors except Mermaid fallbacks. Font family and size follow `--vscode-font-family`, `--vscode-font-size`, code uses `--vscode-editor-font-family` and `--vscode-editor-font-size`.
- UI strings in the webview come from the `init` message, localized by the host with `vscode.l10n` (SPEC-PLAT-01).
- The layout grid (issue #132, owner design of 2026-12-05): every edge and every gap of the chat editor lies on one grid of half a line, in both directions, left and right alike.
  - The unit `u` (`--oc-grid`) is half a line of the UI font, `--vscode-font-size` × 1.5 / 2 (0.5lh of the base text; 9.75 px at 13 px, 12 px at 16 px): one line of text is 2u, so lines and boxes keep one rhythm, and the grid scales with VS Code's font size.
  - Columns, as offsets from the side of the page, mirrored on the right: the *edge* column 2u in (`--oc-page-margin`): the header title, the borders of the boxes (the user's message, the input box, the pending area), the timeline with its dots and the dot of the activity row; the *text* column one unit further in (`--oc-indent`): all running text (the user's message, the answer, the rows of tool calls, the input placeholder and the toolbar, card text, hints, the empty history); the *inside* column one more unit in: the content of a block in the text (a code block's language and line numbers, a quote, the panel of a tool call, the error block, a card's code and its steps, the text of a text field). Nested blocks (a quote in a quote, list items two units in for their numbers) stay on the grid. On the right the header's last item and the boxes end on the edge column; the answer, the tool status and its duration, Send, Stop and "Jump to latest" on the text column.
  - Every box has one unit of padding on all four sides (`--oc-box-padding`), its 1px border or 3px bar inside it (`--oc-box-padding-in-border`, `--oc-box-padding-beside-bar`). Between blocks one empty line (`--oc-block-gap`, 2u): two steps, the user's message and the answer, two cards, two questions of a form; inside a block one unit (`--oc-inner-gap`): paragraphs, two tool calls in a row, the parts of a card, the rows of the input area; the lines of a question, a label and its list one after the other. A table row is three units high.
  - VS Code's control sizes stay (#132): buttons (2px 12px of padding, a 22 px row at least), text fields, checkboxes (16 px), rows of lists and tool calls (22 px), the picker; the grid places them and the gaps around them. Inside a control and a line of text the sizes are off the grid: the gap between an icon and its text (`--oc-control-gap`, 4 px), the hover of a row reaching 4 px past its content on both sides (`--oc-row-reach`; the content stays on the text column). A button that starts with an icon (Jump to latest, Stop) takes the icon's side bearing (`--oc-icon-bearing`, 2 px) off its left padding, so both sides look the same.
  - The focus ring of a pending card hugs the card on the grid: the card reaches the pending area's bar and right edge and has one unit of padding, its ring is drawn on its edge (offset -1px), so with the area's bar it reads as one frame, and between two cards it lies half way in their gap of one line. The card has the focus, never its first control (`focusCard`).
  - The history's scroll bar lies inside the page margin on the right (issue #150): the history keeps its room always (`scrollbar-gutter: stable`) and pads its right side by the page margin less its width, so its columns are the window's, the same as the input area's, with or without a scroll bar: the box of the user's message ends on the right edge column with the input box, the answer and its boxes (code block, quote, tool panel, error block) on the right text column with Send, Stop and "Jump to latest". The width is the chat editor's own, `--oc-scrollbar-width`, 10 px, the `::-webkit-scrollbar` width of VS Code's default styles of a webview (VS Code 1.149.0, `src/vs/workbench/contrib/webview/browser/pre/index.html`). Those styles also set `scrollbar-color` on the page, and with it Chromium (121 and later) ignores `::-webkit-scrollbar` and draws its own scroll bar, 15 px wide on Windows and Linux and an overlay on macOS; the history sets `scrollbar-color: auto`, which turns the `::-webkit-scrollbar` styles back on (VS Code's slider colours with them, also for the code blocks in it), and its own width.
  - Other scroll bars take their width from the region they scroll (the list of cards): the right columns there are counted from the scroll bar.
  - The E2E check `tests/e2e/grid.spec.ts` measures it at font size 13 and 16, at 800 px, and some states at 320 and 1600 px, against the columns of the window, with the scroll bars of VS Code's default styles drawn (the harness adds them, and Chromium runs without `--hide-scrollbars`); one state scrolls the history up over a quote, a code block and a tool panel while the session works.
- The list of the pending cards (permission and form cards) scrolls and clips at its edge, so a focus ring in it needs room inside it on all four sides (`--oc-focus-room`, the ring's line and the button's 2px offset): the cards' own padding of one unit gives it, and the list scrolls what gets the focus in with that room (`scroll-padding`; `revealFocus` for what the browser leaves, a text field, a control taller than the list): no focus ring in it is ever cut (WCAG 2.4.7, 2.4.11, issue #117).
- High contrast themes: focus outlines and borders use `--vscode-contrastBorder` and `--vscode-focusBorder`. Their hover backgrounds are unset or equal the normal ones, so every button that is not disabled or inert shows VS Code's hover line on hover, as its toolbars and lists do (`toolbar.hoverOutline`, `list.hoverOutline`): its 1px border dashed in `--vscode-contrastActiveBorder`, the page in the gaps of the line; buttons that look like a link are underlined (issue #108). The outline stays the focus ring: hovered and focused, a button shows both, its solid ring and the dashed line (outside a button in button colours, with the line on its edge; on icon buttons and toggles one line in from the edge, offset -2px instead of -1px, so the ring never covers the line, inside the button where a code block that clips cannot cut it, on the button's own background). A theme that leaves `--vscode-contrastActiveBorder` unset gets `--vscode-focusBorder`, its default in high contrast.
- Text reaches 4.5:1 on its background in Dark Modern, Light Modern, Dark High Contrast and Light High Contrast (SPEC-PLAT-03 AC-1, issue #99). Error and warning text (the cause of an error block, the error and the status "Failed" of a tool call, why an action failed, the connection line) takes VS Code's list error and warning colours, `--vscode-list-errorForeground` and `--vscode-list-warningForeground`, its error and warning text colours that are readable on the editor background in light themes too; high contrast themes leave them unset, and the sheets fall back to `--vscode-errorForeground` and `--vscode-editorWarning-foreground`. The cause of an error block, on the error background, takes `--vscode-inputValidation-errorForeground` first, VS Code's text colour for that background (only Light High Contrast sets it). The line numbers of code blocks take `--vscode-descriptionForeground` (owner decision): VS Code's own line number colour is below 4.5:1 on a code block in Dark Modern and Light Modern. Focus rings of buttons reach 3:1 to the background next to them; buttons in VS Code's button colours draw theirs outside the button, as VS Code does, since the focus border colour is their background in Dark Modern and Light Modern. Icons reach 3:1 to their background (WCAG 1.4.11, issue #108): the shield of a permission card takes `--vscode-list-warningForeground` first, as the ring of an interrupted step, since Light Modern's editor warning colour is 2.93:1 on the pending area. Left for the owner: Dark Modern's focus border next to the input box (2.87:1) and the error background (2.85:1), as on VS Code's own input box, and on Copy hovered and focused at once (2.49:1 on the toolbar hover background), as on VS Code's toolbar buttons (`KNOWN_FOCUS_RINGS` in `tests/e2e/known-axe.ts`).
- **How v0.2.0 builds it** (`src/webview/styles/`, `stylelint.config.mjs`):
  - Plain CSS with native nesting, one file per component (header, history, message, Markdown, code, tool, input, button), bundled by esbuild through `index.css`. No Sass: theme colours must stay runtime `--vscode-*` variables. No `@vscode/webview-ui-toolkit` (deprecated).
  - Design tokens in `tokens.css`: the layout grid (`--oc-grid` and the columns, paddings and gaps built on it, issue #132), the sizes inside controls (`--oc-control-gap`, `--oc-control-padding-block`, `--oc-button-padding-inline`, `--oc-row-reach`, `--oc-icon-bearing`), `--oc-radius`, `--oc-row-height` (22 px, as VS Code's lists), and `--oc-font-*` from `--vscode-font-family`, `--vscode-font-size`, `--vscode-editor-font-family` and `--vscode-editor-font-size`. Colours are no tokens: each is a `--vscode-*` variable where it is used.
  - Stylelint (in `npm run lint`): no px value but the tokens, `1px` borders and focus outlines; colours only from `--vscode-*` (no hex, named or functional colours); classes `oc-*`, no rule on `data-oc-id`; a fixed order of properties (stylelint-order). `tests/webview/styles.test.ts` scans every sheet for colours as well.

**Acceptance criteria**

- AC-1 Given the user changes the color theme or editor font size, then open chat editors update without reopening.
- AC-2 Given any state of the chat editor at font size 13 or 16, in a narrow or a wide window, then the edges of its text and blocks lie on the columns of the grid and its vertical gaps are multiples of the unit (± 1 px), and its controls keep their native sizes (issue #132, `tests/e2e/grid.spec.ts`).

## SPEC-CHAT-18 Recalling earlier messages

**Traces:** FR-CHAT-24

- ArrowUp in the input box shows the previous message of the session, ArrowUp again the one before it; ArrowDown goes forward and, past the newest, brings back the draft the user had. The source is the text of the session's user messages, newest first. A message without text is skipped. Only loaded messages count: the newest page and the older pages the user scrolled to (SPEC-API-10). A key press never asks the host for an older page; recall reaches back as far as the history shows.
- The keys are the recall's only when all of these hold; otherwise they keep their default, the caret moves:
  - no modifier key is down (Shift, Alt, Ctrl, Meta) and the text has no selection;
  - no IME composes (`isComposing`, keyCode 229): its keys belong to it;
  - no list of the input box is open: the slash command and @-mention lists (SPEC-CHAT-08, SPEC-CHAT-09) take the arrow keys while open (`ChatState.listOpen`, which the popup of SPEC-CHAT-02 sets while it is open);
  - ArrowUp: the caret is on the first line, ArrowDown: on the last, and only while a recalled message shows. The first line and the last are those the user sees: a line that wraps counts as several, and a line break is a line break. How it is measured is described below;
  - there is an earlier message in that direction: at the oldest, ArrowUp moves the caret; with the draft showing, ArrowDown does.
- The caret goes to the start of the recalled text after ArrowUp and to its end after ArrowDown, so that the same key goes on through a message of several lines and then to the next message.
- The draft is kept in the first recall and restored, text and all, past the newest message. A text typed into a recalled message makes the whole text the draft (the recall starts again from it); so does any change of the field the recall did not make. The recalled text is the draft as far as the view state goes: it is saved and restored with the draft (SPEC-CHAT-06) and sent as it stands by Send. What else keeps or loses the kept draft:
  - **Hide and reload:** the kept draft, the shown text and its position are in the view state the webview keeps with `setState` (`recall`, validated when it is read back, not reported to the host); after a restore, ArrowDown on a field that still holds the shown text brings the draft back.
  - **A message arrives** while an unedited recalled message shows: the draft stays, and the shown message is looked up in the list again (a shown text that is no longer in the list is left by ArrowDown to the draft).
  - **The recalled message is sent unchanged:** the kept draft comes back into the field. An edited one, once sent, leaves the field empty: the edited text was the draft.
  - **Text is added** (`addDraft`, SPEC-CHAT-01) while an unedited recalled message shows: it goes after the kept draft, separated by an empty line, and the recall ends; to an edited text it is added as to any draft.
  - **Undo:** the text is put into the field the way typing does (`insertText`, a deletion for an empty text; the value is set if the browser refuses), so Ctrl+Z brings back what the field held: ArrowUp by mistake and one keystroke do not lose the draft.
- A message sent again and again shows once in the list: messages with the same text that follow one another among the user messages are one entry (the count in the announcement is of entries).
- Announcement (SPEC-PLAT-03, the polite announcer): "Message 2 of 5", counted from 1 at the newest, and "Draft" when the draft comes back, said 150 ms after the last arrow key, so a key held down says only where it stopped. It is a paragraph of its own in the announcer, next to the answer's, so it never replaces an answer announcement that is not read yet. The text of the message is not read: the text area holds it.
- **How v0.4.0 builds it** (`src/webview/input/`, wired into the input box in `src/webview/input/inputBox.tsx` with one call in its `keydown` handler, by the key order of SPEC-CHAT-02): `recall.ts` is pure (the state, `recallTexts`, `recallKey`: the key, the field and two questions about the lines in, a decision out; no DOM); `recallField.ts` reads the key and the field, measures the lines and writes the result back. The state `ChatState.recall` is kept in the view state (above). The key order of the input box is: IME composing, an open list, recall, the plain keys; the popups of v0.4.0 take the second place.
  - **Measuring** is done only when no line break is in the way, and never at the very start (up) or the very end (down), which are the first and the last line. The hidden copy (`.oc-measure` in `input.css`: out of the flow, hidden; the script adds the field's font, wrapping and padding properties and its content width) holds only the logical line that has the caret: the first one for ArrowUp, the last one for ArrowDown. The caret's marker wraps the character after it, so a caret at a wrap point counts for the line it is drawn on, the next one. At 262,144 characters on one line a press takes under 20 ms (E2E, Chromium).
  - After a recall the text area shows the end the caret is at: at the top after ArrowUp, scrolled down after ArrowDown, also for a text of more than ten lines.

**Acceptance criteria**

- AC-1 Given 0 earlier messages, when the user presses ArrowUp or ArrowDown, then the caret moves as usual.
- AC-2 Given 5 earlier messages and the draft "my draft", when the user presses ArrowUp, then the input shows the newest message and a screen reader hears "Message 1 of 5"; when the user presses ArrowDown, then the draft "my draft" is back.
- AC-3 Given a draft of several lines and the caret on its second line, when the user presses ArrowUp, then the caret moves up and nothing is recalled; on its first line, the newest message is recalled.
- AC-4 Given a draft that wraps over several lines, when the user presses ArrowUp with the caret on its last line, then the caret moves up a line; from its first line the newest message is recalled.
- AC-5 Given a recalled message the user edited, when the user presses ArrowUp and then ArrowDown, then the edited text comes back, not the first draft.
- AC-6 Given an IME composition, or a modifier key, or a selection, then no key is the recall's.
- AC-7 Given 1000 earlier messages, or a message of 262,144 characters, then ArrowUp and ArrowDown recall and restore as with one.
- AC-8 Given a recalled message and the draft "my draft", when the window reloads, then the restored chat editor shows the recalled message, and ArrowDown brings "my draft" back.
- AC-9 Given a recalled message that the user sends unchanged, then the draft the recall kept is in the input box again.
- AC-10 Given ArrowUp by mistake and one keystroke, when the user presses Ctrl+Z, then the draft is back.
- AC-11 Given the same message sent three times in a row, then ArrowUp shows it once.

## SPEC-CHAT-19 Send to OpenCode and Fix with OpenCode in VS Code's menus

**Traces:** FR-UI-03, FR-CTX-01

- **Commands** (category "OpenCode", all rebindable, SPEC-SES-06):
  - `opencode.sendSelection` "Send Selection to OpenCode": the selections of the active text editor as selection chips (a selection that ends at the start of a line leaves that line out); without a selection, its file. Default keybinding Ctrl+Alt+O / Cmd+Alt+O while a text editor of a file has the focus. In the editor context menu with a selection.
  - `opencode.sendToOpenCode` "Send to OpenCode": the files and folders the Explorer passes (the clicked one and a multi-selection) or the file of an editor tab; without them, the file of the active editor. In the Explorer context menu, the editor tab context menu and the editor context menu without a selection, for `file` resources only. Of a multi-selection the first 100 are checked; the rest are counted in a warning.
  - `opencode.fixWithOpenCode` "Fix with OpenCode": a quick fix (`CodeActionProvider`, kind QuickFix, `file` documents) on the diagnostics under the cursor or the selection. It adds the lines the diagnostics cover as a chip and puts "Fix: <message>" into the draft, or "Fix:" and a list of the messages for several (at most 20, then "and N more", each cut after 1,000 characters); it never sends (decision 3.2 of #15). The text is English, as "Continue where you left off." (SPEC-INST-07): it goes to the model, and the user edits it first. From the Command Palette: the selection of the active editor and the diagnostics on its lines. Its arguments (URI, first and last line, messages) are checked as any caller's.
  - `opencode.chat.addContext` "Add Context to Message": the `+` of the input box (decision 3.1 of #15), a Quick Pick of "Files and Folders..." (the files of the workspace `files.exclude` does not hide, at most 10,000, and the folders they are in, several picks), "Selection" (of the text editor last active, while it is shown and has a selection, named `src/a.ts:3-10`) and "Open Editors..." (the files of the text tabs, each once, several picks). The chips go to that chat editor. A workspace without files says "The workspace has no files to add." instead of an empty Quick Pick.
  - `opencode.chat.removeContext` "Remove Context Item": the remove button of a chip; from the Command Palette the chip whose remove button has the focus, else the last.
- Every chip goes through the checks of SPEC-CHAT-09 when it is added and again at send. A refused one is named in a warning ("big.bin is larger than 1 MB. Send some lines of it instead."; of several, how many and the first); a URI that is not `file:` says "Only files on disk can be sent to OpenCode. Save this one first."; without an editor, "Open a file to send it to OpenCode.". Names in a notification or a Quick Pick are cut and their hidden characters escaped (`src/ui/safeText.ts`: `notifyText`, `pickText`).
- Multi-root: a label names its workspace folder first (`api/src/a.ts`); a workspace folder itself is its name.

**Acceptance criteria**

- AC-1 Given a diagnostic on lines 3–4 of `src/a.ts`, when the user chooses the quick fix "Fix with OpenCode", then the most recently active chat editor shows a chip `src/a.ts:3-4` and the draft "Fix: <message>", and nothing is sent.
- AC-2 Given 3 files and a folder selected in the Explorer, when the user runs "Send to OpenCode", then 4 chips show; given 150, then 100 show and a warning says 50 were not added.
- AC-3 Given a link in the workspace to a file outside it, a file of 50 MB, or a folder of more than 10,000 entries, when the user sends it to OpenCode, then no chip is added and a warning names it.
- AC-4 Given a chat editor with focus on its `+`, when the user chooses "Open Editors..." and two tabs, then two chips show.
