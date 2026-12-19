/** The extension ID, publisher and name of package.json. */
export const EXTENSION_ID = 'KingOfKalk.vscode-ext-opencode';

/** Command IDs; every one is also in `contributes.commands` of package.json. */
export const COMMANDS = {
  showVersion: 'opencode.showVersion',
  /** SPEC-PLAT-04 */
  showLog: 'opencode.logs.show',
  /** SPEC-PLAT-04, SPEC-INST-13 */
  showServerLog: 'opencode.logs.showServer',
  /** SPEC-INST-06: "Restart" and "Retry" after a failure. */
  retry: 'opencode.instance.retry',
  /**
   * SPEC-INST-08: stops the server; while sessions work, a modal asks first, and they are
   * cancelled (children first) before the process ends.
   */
  instanceStop: 'opencode.instance.stop',
  /** SPEC-INST-08: stops the server as `instanceStop` does, then starts it again. */
  instanceRestart: 'opencode.instance.restart',
  /** OS-5: a terminal with `opencode auth login --server <url>` against the own instance. */
  login: 'opencode.auth.login',
  /** SPEC-SES-02, SPEC-SES-06: `POST /api/session`, then the chat editor opens. */
  sessionNew: 'opencode.session.new',
  /** SPEC-SES-02, SPEC-SES-06: a row click, or a Quick Pick without a session ID. */
  sessionOpen: 'opencode.session.open',
  /**
   * SPEC-SUB-06 (FR-SUB-02, #299): opens the chat editor of a subagent (argument: `{sessionID,
   * childID}`). The child opens only if the store has it as a descendant of `sessionID`; anything
   * else is refused with "This subagent session is not part of this chat.". For the subagent
   * block, the list of running subagents and the child requests.
   */
  subagentOpen: 'opencode.subagent.open',
  /**
   * SPEC-SUB-02 (FR-SUB-02, issue 300): the Open of a subagent block (arguments: the chat's session ID
   * and `{message, part}`, the call's message and part ID). The child is read from the stored tool
   * part of that session and opened with `opencode.subagent.open`; an unknown call, a part that is
   * no `subagent` call or a child that is gone opens nothing.
   */
  subagentOpenCall: 'opencode.subagent.openCall',
  /**
   * SPEC-SUB-04, FR-SUB-02 (issue 301): the Open of a row of the "N agents" pill's list (arguments: the
   * chat's session ID and `{child}`, the subagent's session ID). The child opens only if the store has
   * it as a descendant of that session, through `opencode.subagent.open`; a forged, unknown or
   * foreign ID opens nothing.
   */
  subagentOpenChild: 'opencode.subagent.openChild',
  /**
   * SPEC-SUB-04, FR-UI-01 (issue 301): a Quick Pick of the running subagents of a chat (argument: the
   * session ID of a chat editor, else the active one); choosing one opens its chat editor.
   */
  subagentsShow: 'opencode.subagents.show',
  /**
   * SPEC-SUB-06 (FR-SUB-03, #299): opens the chat editor of the parent of a subagent's chat
   * (argument: the session ID of the subagent's chat editor, else the active one). The parent is
   * read from the store, never taken from the caller.
   */
  sessionOpenParent: 'opencode.session.openParent',
  /**
   * SPEC-SES-04, SPEC-SES-06: the Quick Pick of the sessions, waiting ones first; the click on the
   * Status Bar item runs it. Choosing a waiting session opens its chat editor with what waits focused.
   */
  sessionQuickPick: 'opencode.session.quickPick',
  /**
   * SPEC-PERM-01, SPEC-PERM-04: sets the approval mode of a session (arguments: the session ID of
   * a chat editor and `{mode}`, `asConfigured` or `unattended`); without them, a Quick Pick of the
   * modes for the active chat editor. Unattended asks first while requests are pending.
   */
  sessionSetApprovalMode: 'opencode.session.setApprovalMode',
  /**
   * SPEC-CHG-11, FR-CHG-12: sets the review mode of a session (arguments: the session ID of a chat
   * editor and `{reviewMode}`, `perChange`, `perTask` or `none`); without them, a Quick Pick of
   * the modes for the active chat editor. Applies to the session and its subagent sessions.
   */
  sessionSetReviewMode: 'opencode.session.setReviewMode',
  /**
   * SPEC-CFG-07, FR-CFG-01: switches the model of a session from a Quick Pick (grouped by provider,
   * with the context limit and the price); the argument is the session ID of a chat editor, else the
   * active chat editor. Applies from the next model step.
   */
  sessionSelectModel: 'opencode.session.selectModel',
  /**
   * SPEC-CFG-07, FR-CFG-02: switches the agent of a session (arguments: the session ID of a chat
   * editor and `{agent}`, the name of an agent the picker offers); without `{agent}`, the agent
   * picker of the chat editor opens (the active one without a session ID).
   */
  sessionSelectAgent: 'opencode.session.selectAgent',
  /**
   * SPEC-CFG-07 decision 1a.2: the next agent of the picker's list, Build and Plan by default
   * (argument: the session ID of a chat editor, else the active one). Default keybinding Ctrl+. or
   * Cmd+. in a chat editor.
   */
  sessionCycleAgent: 'opencode.session.cycleAgent',
  /** Welcome content of the Sessions view: opens a section of the user guide (argument: its anchor). */
  guideOpen: 'opencode.guide.open',
  /**
   * SPEC-CHAT-01, SPEC-SES-06: closes the chat editor of a session (argument: its ID), else the
   * active one. The "Close" button of a deleted session runs it.
   */
  chatClose: 'opencode.chat.close',
  /**
   * SPEC-CHAT-03, SPEC-SES-06: copies the code of a code block (arguments: the session ID and
   * `{text}`); without them, the code block that has the focus in the active chat editor.
   */
  chatCopyCode: 'opencode.chat.copyCode',
  /**
   * SPEC-CHAT-10: shows the source of a Mermaid diagram instead of the diagram, or the diagram
   * again (arguments: the session ID and `{block}`, the diagram's key in the page); without them,
   * the diagram that has the focus in the active chat editor.
   */
  chatToggleDiagramSource: 'opencode.chat.toggleDiagramSource',
  /**
   * SPEC-CHAT-04, SPEC-SES-06: expands or collapses a block (arguments: the session ID and
   * `{block}`); without them, the block that has the focus in the active chat editor.
   */
  chatToggleBlock: 'opencode.chat.toggleBlock',
  /** SPEC-CHAT-04: shows the whole output of a tool call; arguments as for `chatToggleBlock`. */
  chatShowAll: 'opencode.chat.showAll',
  /**
   * SPEC-CHG-03, FR-CHG-09: switches the diff of a changed file between the compact diff and the
   * whole file (arguments: the session ID and `{block}`); without them, the change that has the
   * focus in the active chat editor.
   */
  reviewToggleWhole: 'opencode.review.toggleWhole',
  /**
   * SPEC-CHAT-04, decision 8 of #16: shows the file of a tool call in the answer's list of changed
   * files (arguments: the session ID and `{block}`, the call's block); without them, the tool call
   * that has the focus in the active chat editor.
   */
  chatRevealChange: 'opencode.chat.revealChange',
  /**
   * SPEC-CHG-04, FR-CHG-02: opens a changed file in VS Code's diff editor, its content before the
   * agent's change against the file now (arguments: the session ID and `{turn, path}`, a change the
   * review manager lists); without them, the change row that has the focus in the active chat
   * editor. A file outside every workspace folder, or behind a link out of one, opens nothing.
   */
  reviewOpenDiff: 'opencode.review.openDiff',
  /**
   * SPEC-CHG-04, FR-CHG-11: opens the changed files of a turn in VS Code's multi-file diff editor
   * (arguments: the session ID and `{turn}`), at most 500; without them, the block of changed
   * files that has the focus in the active chat editor.
   */
  reviewOpenAll: 'opencode.review.openAll',
  /**
   * SPEC-CHG-05, FR-CHG-03: accepts a changed file (arguments: the session ID and `{turn, path}`, a
   * change the review manager lists, in a turn that ended): its state becomes `accepted`, no file
   * changes. Without them, the change row that has the focus in the active chat editor.
   */
  reviewAccept: 'opencode.review.accept',
  /**
   * SPEC-CHG-05, FR-CHG-03, FR-CHG-15.2: discards a changed file (arguments: the session ID and
   * `{turn, path}`): the agent's change is taken back out of the file (an added file deleted, a
   * deleted one created again), only while the session is idle, and the agent is told. Without
   * them, the change row that has the focus in the active chat editor.
   */
  reviewDiscard: 'opencode.review.discard',
  /**
   * SPEC-CHG-10, FR-CHG-11: accepts every file of a task result that is not reviewed yet
   * (arguments: the session ID and `{turn, to?}`, a task the summary recorded), in one metadata
   * write. Without them, the task result that has the focus in the active chat editor.
   */
  reviewAcceptAll: 'opencode.review.acceptAll',
  /**
   * SPEC-CHG-10, FR-CHG-11: discards every file of a task result that can be discarded (arguments:
   * the session ID and `{turn, to?}`), after a modal that names the count; files that conflict,
   * have unsaved changes or that Revert must restore are skipped. Without them, the task result
   * that has the focus in the active chat editor.
   */
  reviewDiscardAll: 'opencode.review.discardAll',
  /**
   * SPEC-CHG-10, FR-CHG-11 (#303): opens the chat editor of a subagent of a task result (arguments:
   * the session ID and `{subagent: {turn, to?, child}}`). Only a subagent that is a source of that
   * task in the store, a descendant of the session; any other ID opens nothing.
   */
  reviewOpenSubagent: 'opencode.review.openSubagent',
  /**
   * SPEC-CHG-04 (#358): Open diff of a file of a held edit (arguments: the session ID and
   * `{held: {request, index}}`): the proposed content (`opencode-after:`) against the workspace
   * file, only for a held request pending in the chat editor's session tree and a file in a
   * workspace folder; "Open diff not available" when the change no longer applies to the file.
   */
  reviewOpenHeldDiff: 'opencode.review.openHeldDiff',
  /**
   * SPEC-CHG-02 (per session), FR-CHG-01: opens or closes the session's changes panel of a chat
   * editor (argument: the session ID, else the active chat editor); with `{block}`
   * (`<turn>/page/<n>`) it opens at that turn's group and page.
   */
  reviewShowChanges: 'opencode.review.showChanges',
  /**
   * SPEC-API-10: loads the next older page of the history of a chat editor (argument: the session
   * ID, else the active chat editor), as scrolling the history to its top does.
   */
  chatLoadOlder: 'opencode.chat.loadOlder',
  /** FR-CHAT-22, SPEC-SES-06: pins the history of a chat editor to the newest content again. */
  chatJumpToLatest: 'opencode.chat.jumpToLatest',
  /**
   * SPEC-CHAT-13, FR-CHAT-16.1 (#392): opens or closes the todo list under the header of a chat
   * editor (argument: the session ID, else the active chat editor).
   */
  chatToggleTodo: 'opencode.chat.toggleTodo',
  /**
   * SPEC-CHAT-12: opens the file of a file link (arguments: the session ID and `{path}`, the path
   * as the answer wrote it), if it is a file in a workspace folder; without them, the file link
   * that has the focus in the active chat editor.
   */
  chatOpenFile: 'opencode.chat.openFile',
  /**
   * SPEC-CHAT-05, SPEC-SES-06: sends the draft of a chat editor (argument: the session ID), else of
   * the active one; the chat editor posts it. Default keybinding Enter in the input box.
   */
  chatSend: 'opencode.chat.send',
  /**
   * SPEC-CHAT-07, SPEC-SUB-05, SPEC-SES-06: stops the session of a chat editor and its running
   * subagents (argument: the session ID), else of the active one. Default keybinding Escape in the
   * input box.
   */
  chatCancel: 'opencode.chat.cancel',
  /** SPEC-SES-06: puts the focus into the input box of the active chat editor. */
  chatFocusInput: 'opencode.chat.focusInput',
  /**
   * SPEC-CHAT-16: sends the user message of a failed answer again (arguments: the session ID and
   * `{message}`, the ID of the failed assistant message); without them, the last failed answer of
   * the active chat editor.
   */
  chatRetry: 'opencode.chat.retry',
  /** SPEC-CHAT-16: compacts the session, then sends the message again; arguments as `chatRetry`. */
  chatCompactAndRetry: 'opencode.chat.compactAndRetry',
  /**
   * SPEC-INST-07: sends "Continue where you left off." to a session marked interrupted (argument:
   * the session ID, or a row of the Sessions view), else to the session of the active chat editor.
   * Its chat editor opens, so the user sees the new turn.
   */
  chatContinueInterrupted: 'opencode.chat.continueInterrupted',
  /**
   * SPEC-PLAT-02, SPEC-SES-06: puts the focus on the next pending card of a chat editor (argument:
   * the session ID, which also reveals its chat editor), else of the active one. Default keybinding
   * Ctrl+Alt+P / Cmd+Alt+P.
   */
  pendingFocusNext: 'opencode.pending.focusNext',
  /**
   * SPEC-PERM-02: replies `once` to a permission request (arguments: the session ID of the chat
   * editor and `{request}`, or `{requests}` of a card of several: "Allow all", #98); without them,
   * the card that has the focus in the active chat editor.
   */
  pendingAllowOnce: 'opencode.pending.allowOnce',
  /** SPEC-PERM-02: replies `always` ("Save for this project"); arguments as `pendingAllowOnce`. */
  pendingAllowAndSave: 'opencode.pending.allowAndSave',
  /**
   * SPEC-PERM-02 (#86): "Allow for this session": replies `once` and grants the patterns the card
   * shows to the requests of the session that asks; arguments as `pendingAllowOnce`.
   */
  pendingAllowForSession: 'opencode.pending.allowForSession',
  /**
   * SPEC-PERM-02, -08: replies `reject` (arguments: the session ID and `{request, feedback?,
   * step?}`, `step` the number of requests of the step the user confirmed); without them, the
   * card that has the focus, with its feedback and its confirmation.
   */
  pendingDeny: 'opencode.pending.deny',
  /**
   * SPEC-CHG-09 (#358): Accept of a review card, `once` to a held edit (arguments: the session ID
   * of the chat editor and `{request}`); without them, the review card that has the focus in the
   * active chat editor. A card that does not show the change in full, or whose file changed since
   * the agent proposed it, asks on the card first: arguments never confirm that.
   */
  pendingAccept: 'opencode.pending.accept',
  /**
   * SPEC-CHG-09 (#358): Reject of a review card (arguments: the session ID and `{request,
   * feedback?, step?}`); without them, the review card that has the focus opens its reject step.
   * Empty feedback sends "The user rejected this change.", so the agent goes on.
   */
  pendingReject: 'opencode.pending.reject',
  /**
   * SPEC-PERM-05: replies the answers of a form (arguments: the session ID of the chat editor and
   * `{form, answer}`); without them, the form card that has the focus in the active chat editor
   * submits what it holds. The answers are never logged.
   */
  pendingSubmitForm: 'opencode.pending.submitForm',
  /**
   * SPEC-PERM-05: dismisses a form (arguments: the session ID and `{form, reason?}`): without a
   * reason the turn stops, with one the agent gets it and goes on; without arguments, the focused
   * form card's Dismiss, with its reason.
   */
  pendingDismissForm: 'opencode.pending.dismissForm',
  /**
   * SPEC-SUB-03, FR-SUB-04 (#304): opens the chat editor of the subagent that asks (arguments: the
   * session ID and `{card}`, the ID of a pending permission request or form in that chat's tree).
   * The subagent is read from that request in the store and opened with `opencode.subagent.open` for
   * the session of the chat; any other ID opens nothing.
   */
  pendingOpenRequester: 'opencode.pending.openRequester',
  /**
   * SPEC-SES-02, SPEC-SES-06: renames a session with an input box (argument: a session ID, a row of
   * the Sessions view, or `{selected: true}` for the selected row; without one, the session of the
   * active chat editor, else a Quick Pick of the sessions). F2 in the Sessions view.
   */
  sessionRename: 'opencode.session.rename',
  /**
   * SPEC-SES-02, SPEC-SES-06: deletes a session and the sessions below it after a modal; one that
   * works is stopped first. Arguments as `sessionRename`. Delete in the Sessions view.
   */
  sessionDelete: 'opencode.session.delete',
  /**
   * SPEC-SES-02, SPEC-SES-06: compacts a session; refused while it works. Arguments as
   * `sessionRename`.
   */
  sessionCompact: 'opencode.session.compact',
  /**
   * SPEC-CHG-07, FR-CHG-04: reverts the session of a chat editor (argument: its ID, and
   * `{message}`, a user message of it) to before that message, after the pre-check (FR-CHG-19);
   * without `{message}`, a Quick Pick of its user messages, newest first; without a session ID, the
   * active chat editor's. Refused while the session or a subagent works (FR-CHG-20).
   */
  sessionRevert: 'opencode.session.revert',
  /**
   * SPEC-CHG-07, FR-CHG-05: undoes the staged revert of a chat editor's session (argument: its ID),
   * else of the active one, after the pre-check of decision 11 of #16.
   */
  sessionUndoRevert: 'opencode.session.undoRevert',
  /**
   * SPEC-SES-02, SPEC-CHAT-02: the `...` button of the chat editor's header: a Quick Pick of the
   * session actions (Rename, Compact, Saved approvals, Client instructions, Delete) for the session of a chat editor (argument: its ID),
   * else the active one.
   */
  sessionActions: 'opencode.session.actions',
  /**
   * SPEC-PERM-09, FR-PERM-13: the saved approvals of the project and the session grants, in a Quick
   * Pick where they are removed (argument: the session ID of a chat editor, for its link; without
   * it, the active chat editor's session, else the workspace). A modal names the count first.
   */
  approvalsShow: 'opencode.approvals.show',
  /**
   * SPEC-PERM-06, SPEC-PERM-09 (#360): the list of `opencode.approvals.show` with the saved
   * approvals of the session's project that allow edits only (argument: the session ID of a chat
   * editor, from Show of the header's warning; without it, the active chat editor's session).
   */
  sessionShowSavedEditApprovals: 'opencode.session.showSavedEditApprovals',
  /**
   * SPEC-PERM-06, SPEC-PERM-09 (#360): removes the saved approvals of the session's project that
   * allow edits, after a modal that names the count, one `DELETE` each, at most 4 at a time
   * (argument: the session ID of a chat editor; without it, the active chat editor's session). The
   * IDs come from OpenCode's list, read again first, never from the caller.
   */
  sessionRemoveSavedEditApprovals: 'opencode.session.removeSavedEditApprovals',
  /**
   * SPEC-CHAT-05: removes a queued or held message and puts its text back in the draft (a message
   * with attachments is refused and can be removed only); arguments: the session ID of the chat
   * editor and `{item}`, its inbox ID; without
   * them, the newest queued message of the active chat editor.
   */
  queueEdit: 'opencode.queue.edit',
  /** SPEC-CHAT-05: removes a queued or held message; arguments as `queueEdit`. */
  queueRemove: 'opencode.queue.remove',
  /** SPEC-CHAT-05: removes every queued or held message of a chat editor (argument: the session ID). */
  queueRemoveAll: 'opencode.queue.removeAll',
  /**
   * SPEC-CHAT-07: "Send queue now": OpenCode delivers the held messages, oldest first, one turn each
   * (argument: the session ID), else those of the active chat editor.
   */
  queueSendNow: 'opencode.queue.sendNow',
  /**
   * SPEC-CHAT-05, -07: sends the draft after the held messages, which go first (argument: the
   * session ID); the chat editor posts its draft.
   */
  queueSendAll: 'opencode.queue.sendAll',
  /** SPEC-CHAT-05, -07: removes the held messages, then sends the draft; arguments as `queueSendAll`. */
  queueRemoveHeldAndSend: 'opencode.queue.removeHeldAndSend',
  /**
   * SPEC-CHAT-09 (FR-CTX-01), SPEC-CHAT-19: the selections of the active text editor as chips of the
   * most recently active chat editor (a new session's without one); without a selection, the file.
   * Default keybinding Ctrl+Alt+O / Cmd+Alt+O in a text editor.
   */
  sendSelection: 'opencode.sendSelection',
  /**
   * SPEC-CHAT-19 (FR-UI-03): files and folders as chips (arguments: the URI the Explorer or an editor
   * tab passes, and the URIs of a multi-selection); without them, the file of the active editor.
   */
  sendToOpenCode: 'opencode.sendToOpenCode',
  /**
   * SPEC-CHAT-19 (FR-UI-03): the quick fix "Fix with OpenCode" of a diagnostic (arguments: the file's
   * URI, the first and last line, the diagnostics' messages): the lines as a chip and "Fix: …" in
   * the draft, not sent; without arguments, the selection of the active editor and its diagnostics.
   */
  fixWithOpenCode: 'opencode.fixWithOpenCode',
  /**
   * SPEC-CHAT-09: the `+` of a chat editor's input box (argument: its session ID), else of the active
   * one: a Quick Pick of files and folders, the selection and the open editors, added as chips.
   */
  chatAddContext: 'opencode.chat.addContext',
  /**
   * SPEC-CHAT-09: removes a chip of a chat editor (arguments: the session ID and `{block}`, the chip's
   * index); without them, the chip that has the focus in the active chat editor, else its last one.
   */
  chatRemoveContext: 'opencode.chat.removeContext',
  /**
   * SPEC-CHAT-08: the `/` of a chat editor's input box (argument: its session ID), else of the active
   * one: puts `/` at the start of the text and opens the list of slash commands.
   */
  chatSlashCommands: 'opencode.chat.slashCommands',
  /**
   * SPEC-CHAT-08 (#170 owner decision 3): after a modal, forgets the Runs of OpenCode's commands kept
   * in this workspace, so each asks again before it runs.
   */
  resetAllowedCommands: 'opencode.slashCommands.resetAllowed',
  /**
   * SPEC-CFG-03, FR-CFG-07 (#393, decision 4a of #19): edits a client instruction level (argument:
   * `level`, one of `LEVELS`; it opens that level's editor at once); without it, a Quick Pick of the
   * four levels with their state, On/Off and, on the default, Reset. Any other argument does nothing.
   */
  instructionsEdit: 'opencode.instructions.edit',
  /**
   * SPEC-CFG-03 (#393): turns a level on or off (arguments: `level` and `enabled`, a boolean), in
   * the scope of its enable setting (`ENABLED_SETTINGS`). Anything else does nothing: a CodeLens or
   * a menu is no trusted source.
   */
  instructionsSetEnabled: 'opencode.instructions.setEnabled',
  /**
   * SPEC-CFG-03, FR-CFG-08 (#393): after a modal, removes the override of the default client
   * instructions: the shipped default applies again.
   */
  instructionsReset: 'opencode.instructions.reset',
  /**
   * SPEC-CFG-03, FR-CFG-08 (#393): "Compare" of "A newer default is available": the shipped default
   * against the override in a diff editor.
   */
  instructionsCompareDefault: 'opencode.instructions.compareDefault',
  /**
   * SPEC-CFG-03 (#393): "Dismiss" of "A newer default is available": the override counts as made
   * from the shipped default of now, until it changes again.
   */
  instructionsDismissNewerDefault: 'opencode.instructions.dismissNewerDefault',
  /**
   * SPEC-CFG-06, FR-CFG-17 (#394): opens the combined client instructions as a read-only document,
   * a header with each level and its state, and below it exactly the text OpenCode reads.
   */
  instructionsShowCombined: 'opencode.instructions.showCombined',
  /** SPEC-CFG-08, FR-CFG-04: Refresh in the title bar of the Status view: reads both lists again. */
  statusRefresh: 'opencode.status.refresh',
  /** SPEC-CFG-08: "Open User Guide: Status" in the title bar of the Status view. */
  statusGuide: 'opencode.status.guide',
  /**
   * SPEC-CFG-08, Q7(a): "Log In" on a "Needs login" MCP server of the Status view: a terminal runs
   * `opencode mcp auth <name> --server <url>` against this instance. Not in the Command Palette.
   */
  statusMcpLogin: 'opencode.status.mcpLogin',
  /**
   * SPEC-INST-14, NFR-REL-07 (#430): after a modal that names what goes, stops the instance and
   * deletes `opencode` and `instructions` of the workspace storage; its second choice also those of
   * the global storage (windows without a folder). Never settings, never the project file.
   */
  dataDelete: 'opencode.data.delete',
} as const;

/** The webview panels (SPEC-CHAT-01). */
export const VIEW_TYPES = {
  chat: 'opencode.chat',
} as const;

/** The view container and views (SPEC-SES-01). */
export const VIEWS = {
  container: 'opencode',
  sessions: 'opencode.sessions',
  /** SPEC-CFG-08: MCP servers and providers, read-only, collapsed by default. */
  status: 'opencode.status',
} as const;

/** Context keys the `when` clauses of the contributions read. */
export const CONTEXT = {
  /** Which welcome content the Sessions view shows (SPEC-SES-01), see `welcomeState`. */
  sessionsWelcome: 'opencode.sessions.welcome',
  /**
   * The input box of the active chat editor has the focus (SPEC-CHAT-05, SPEC-SES-06): the default
   * keybindings of Send (Enter) and Stop (Escape) apply only then.
   */
  chatInputFocused: 'opencode.chat.inputFocused',
  /**
   * The page of the active chat editor has the focus outside its fields and lists (SPEC-SES-02,
   * issue 202): the keybindings of Rename (F2) and Delete act on its session only then.
   */
  chatPageFocused: 'opencode.chat.pageFocused',
  /**
   * The selected row of the Sessions view is a subagent's (SPEC-SES-01, SPEC-SES-02): the
   * keybinding of Delete does not apply to it; a subagent goes with its main session.
   */
  sessionsSelectedChild: 'opencode.sessions.selectedChild',
} as const;

/** Anchors of docs/user-guide.md that the extension opens. */
export const GUIDE_SECTIONS = {
  install: 'install',
  setUp: 'set-up-opencode',
  providerLogin: 'provider-login',
  /** The Status view (SPEC-CFG-08). */
  status: 'the-status-view',
} as const;

/** Settings; every one is also in `contributes.configuration` of package.json. */
export const SETTINGS = {
  /** SPEC-INST-01, SPEC-INST-11 */
  binaryPath: 'opencode.binaryPath',
  /** SPEC-CHG-11, FR-CHG-17.1: the review mode of new sessions, `perChange`, `perTask` or `none`. */
  reviewModeDefault: 'opencode.reviewMode.default',
  /** SPEC-CHG-02, FR-CHG-18: the largest file shown as a text diff, in KB. */
  diffMaxTextSizeKB: 'opencode.diff.maxTextSizeKB',
  /** SPEC-CFG-03, FR-CFG-08: the default client instructions on or off (application scope). */
  instructionsDefaultEnabled: 'opencode.instructions.default.enabled',
  /** SPEC-CFG-03, FR-CFG-07: the user level on or off (application scope). */
  instructionsUserEnabled: 'opencode.instructions.user.enabled',
  /** SPEC-CFG-03, FR-CFG-07: the workspace level on or off. */
  instructionsWorkspaceEnabled: 'opencode.instructions.workspace.enabled',
  /** SPEC-CFG-03, FR-CFG-07, FR-CFG-16: the project level on or off. */
  instructionsProjectEnabled: 'opencode.instructions.project.enabled',
  /** SPEC-CFG-03, decision 2a of #19: the text of the user level (application scope). */
  instructionsUser: 'opencode.instructions.user',
  /** SPEC-CFG-03, decision 2a of #19: the user's override of the default (application scope). */
  instructionsDefaultOverride: 'opencode.instructions.defaultOverride',
  /**
   * SPEC-CFG-03 (#393): the SHA-256 of the shipped default the override was made from, written by
   * the extension with the override, so its editor says "A newer default is available" (application
   * scope, like the override, so it travels with it).
   */
  instructionsDefaultOverrideBase: 'opencode.instructions.defaultOverrideBase',
} as const;

/** Keys in `globalState`. */
export const STATE = {
  /** The versions above the tested range that were warned about once (SPEC-INST-01 AC-3). */
  warnedVersions: 'opencode.warnedVersions',
} as const;

/** Keys in `workspaceState`. */
export const WORKSPACE_STATE = {
  /**
   * The sessions a switch back to "as configured" keeps so while OpenCode does not have it yet
   * (SPEC-PERM-04, permissions/modes.ts).
   */
  narrowedSessions: 'opencode.approval.narrowed',
  /** The sessions the user made unattended in this workspace (the local opt-in, SPEC-PERM-04). */
  optedInSessions: 'opencode.approval.optedIn',
  /**
   * The session grants this VS Code made ("Allow for this session", SPEC-PERM-02, #86): the only
   * ones that count. `{sessionID, action, patterns}` entries, capped (permissions/grants.ts).
   */
  sessionGrants: 'opencode.permissions.sessionGrants',
  /**
   * The sessions with server status `busy` or `retry` (SPEC-INST-07): after an instance end, those
   * not running again are marked interrupted. Session IDs only.
   */
  runningSessions: 'opencode.runningSessions',
  /**
   * The sessions a Stop or Restart cancelled whose turn had not ended when the process ended
   * (SPEC-INST-08), with the time of the stop: the fallback check of SPEC-INST-07 skips them until
   * their next turn. Session IDs and times only.
   */
  stoppedSessions: 'opencode.stoppedSessions',
  /**
   * The sessions marked interrupted (SPEC-INST-07) and not continued yet, each with the `time.busy`
   * of its cut-off turn: marked again after a reload or restart while that turn is still the last.
   * Session IDs and times only.
   */
  interruptedSessions: 'opencode.interruptedSessions',
  /**
   * The context items the host added to the chips row of each chat editor (SPEC-CHAT-09,
   * chat/contextGrants.ts): all a send may carry, so the chips restored after a reload still send.
   * Session IDs and items (checked paths as `file:` URIs), capped.
   */
  contextGrants: 'opencode.chat.contextGrants',
  /**
   * The custom commands the user allowed to run in this workspace (SPEC-CHAT-08, #170): a SHA-256 of
   * each name, at most 500 (chat/slash.ts).
   */
  allowedCommands: 'opencode.chat.allowedCommands',
  /**
   * The review task records not known to be written (SPEC-CHG-06, #352, review/states.ts): by
   * session and task, retried and replayed after a reload. Session and message IDs, counts and
   * the paths of `again` lists, at most `MAX_PENDING_CHARS`.
   */
  reviewRecords: 'opencode.review.pendingRecords',
  /**
   * Review mode "per change" in the review states (SPEC-CHG-09, #359, review/perChangeReview.ts):
   * the held edits accepted on their cards in this window until their turn's states are written
   * (session, request, message and call IDs, per file its path and a hash of its patch), the calls
   * answered `once`, and the marks of the rows (paths). Capped.
   */
  perChangeReview: 'opencode.review.perChange',
} as const;

/** The user guide in the .vsix (SPEC-DIST-03). */
export const USER_GUIDE = 'docs/user-guide.md';

/** Commands of VS Code itself. */
export const BUILTIN_COMMANDS = {
  markdownPreview: 'markdown.showPreview',
  openSettings: 'workbench.action.openSettings',
  manageTrust: 'workbench.trust.manage',
  /** VS Code's Enter in a list: selects the row with the keyboard focus and opens it. */
  listSelect: 'list.select',
} as const;
