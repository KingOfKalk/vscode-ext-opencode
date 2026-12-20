// The protocol between the chat editor controller in the extension host and the webview app
// (overview §3.4, SPEC-CHAT): typed messages, versioned with `PROTOCOL`. Shared by both sides, so
// it holds types and constants only: no VS Code API, no DOM, no Node.
//
// Host to webview: `init`, `patch`, `theme`, `focusInput`, `addDraft`, `addContext`, `run`,
// `result`, `paths`, `mentionResults`, `models`, `diff`, `sessionChanges`.
// Webview to host: `ready`, `send`, `cancel`, `command`, `copy`, `stateSaved`, `openLink`,
// `loadOlder`, `inputFocus`, `pageFocus`, `resolvePaths`, `mentionQuery`, `mentionPick`,
// `modelsQuery`, `diffQuery`, `changesQuery`.
// The host treats every webview message as untrusted (chat/checks.ts).
import { COMMANDS, GUIDE_SECTIONS } from '../ids';
import type { Plural } from '../plural';
import type { DisplayStatus } from '../store/status';

/** `ConnectionState` of api/connection.ts, which the webview cannot import (it uses Node). */
export type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'error';

/**
 * The state the header shows: the connection state, with restricted mode (Workspace Trust,
 * SPEC-INST-10) apart from `error`, because the user chose it and it is no failure.
 */
export type ViewConnectionState = ConnectionState | 'restricted';

/**
 * Raised when a message changes in a way an older webview or an older saved state would misread.
 * A restored chat editor whose saved state has another number is rebuilt from the store
 * (SPEC-CHAT-01, overview §3.4). The webview drops host messages of another number, so it never
 * reads what an extension host of another build meant: a VSIX of the same version installed
 * without reloading the window leaves the old host code running next to the new webview code.
 *
 * 2: `ViewSession.busy` is the session's own status, no longer its tree's; `subagents` and
 * `stopping` are new (SPEC-CHAT-05, -07).
 * Still 2 with `ViewTool.subagent` and `ChatStrings.subagentStatus` (SPEC-SUB-02): nothing is
 * misread. An older webview ignores `subagent` and shows the call as before; an older host never
 * sends `subagent`, so its strings are never looked up without `subagentStatus`.
 * 3: a permission request in `ViewSession.pending` is a card the user answers (SPEC-PERM-02,
 * -08): an older webview would name it read-only and tell the user this version cannot answer
 * it, and an older host would drop the answers of a newer webview. The tool status `waiting`
 * (a call whose permission request is pending, #94) belongs to this version too, and so do the
 * cards of several requests (`ViewPending.group`, `key`) and "Allow all" (`CommandMessage.requests`,
 * #98): no release had 3 without them.
 * Still 3 with the approval mode (`ViewSession.approval`, `ChatStrings.approval`,
 * `CommandMessage.mode`, the note `unattended`; #81), for the same reason: no release had 3
 * without it. A webview whose host sends no `approval` shows no picker and no badge.
 * Still 3 with "Interrupted when OpenCode stopped" and Continue (`ChatStrings.interrupted`,
 * `continueInterrupted`, `ViewSession.continuable`, the result `continue`; SPEC-INST-07): they show
 * only for the status `interrupted`, which no older host sets, and an older webview shows the
 * status in the header as before.
 * Still 3 with the form cards (`ViewPending.fields`, `CommandMessage.form`, `answer`, `reason`, the
 * result `form`, `ChatStrings.form`, `ViewTool.questions`; SPEC-PERM-05, #84): no release had 3
 * without them.
 * Still 3 with "Allow for this session" (`ViewPending.canGrant`, `broad`, the note
 * `session-grant`, the strings of `PermissionStrings` for it; SPEC-PERM-02, #86): no release had 3
 * without it.
 * Still 3 with the whole command of a shell card (`ViewPending.commands`, `ViewCommand`, the
 * strings of `PermissionStrings` for it; SPEC-PERM-02, #138): no release had 3 without it.
 * Still 3 with file links (`resolvePaths`, `paths`, `ViewTool.file`, `CommandMessage.path`, the
 * `run` and `result` action `openFile`, `ChatStrings.openFile`; SPEC-CHAT-12, issue 172): nothing is
 * misread. An older webview drops `paths` (an unknown type) and ignores `file`, so it shows plain
 * text as before; an older host drops `resolvePaths` and the command, so a newer webview links
 * nothing. The saved state is unchanged.
 * Still 3 with the input bar foundation (`ChatStrings.completion`, the typed `ContextItem` of
 * `SavedState.contextItems`; #164): no message changes. The completion popup shows only with a
 * source, which no build of this version has, and the context items stay empty.
 * Still 3 with the link to the saved approvals (`PermissionStrings.saveHint`, `manageSaved`, the
 * action `manageApprovals`; SPEC-PERM-09, #173): both strings are optional, a webview shows the link
 * only when its host sends them, so an older host never gets the command; an older webview ignores
 * them.
 * Still 3 with the message queue (`ViewSession.queue`, `moreQueued`, `held`, `ChatStrings.queue`,
 * `SendMessage.held`, `CommandMessage.item`, the result `queue` and `ResultMessage.held`, `queued`,
 * `item`, `card`, `ViewQueued.length`, the runs `sendAll` and `removeHeldAndSend`; SPEC-CHAT-05, -07,
 * #167): all optional fields and new strings. An older webview shows no queue and sends as before:
 * the host refuses a send while messages are held, naming how many, and the webview shows the
 * error; an older host never sends a queue, so the webview never looks up its strings, and it drops
 * the `held` choice of a send, whose result then says why.
 * Still 3 with the context chips of Send to OpenCode (`ChatStrings.context`, the message
 * `addContext`, `SendMessage.contextItems`, `ResultMessage.contextItems`, the flags `ignored` and
 * `unsaved` of `ContextItem`, the actions `addContext` and `removeContext`; SPEC-CHAT-09, #168):
 * all optional or new. A webview shows the `+` button and the chips only when its host sends
 * `context`, so an older host never gets their commands; an older webview drops `addContext` and
 * sends no items. Only a newer host sends `addContext`, so items reach a send of an older host only
 * from a saved state of a newer build, and that host sends the text alone.
 * Still 3 with the numbered adds of the context chips (`AddContextMessage.seq`,
 * `SavedState.contextSeq`; SPEC-CHAT-09, #168 verification review): both optional. A webview echoes
 * the number of the last `addContext` it applied, and the host then drops the items of that add and
 * earlier that the saved state does not list. An older webview ignores `seq` and echoes none: the host
 * keeps its rule of before (an item goes once a saved state no longer lists it). An older host sends
 * no number, so a newer webview echoes none and the host of before ignores the field.
 * Still 3 with the model and agent pickers (`ViewSession.modelLabel`, `agents`, `moreAgents`, `ChatStrings.pickers`,
 * `CommandMessage.agent`, the actions `selectModel` and `selectAgent`, the run action `selectAgent`, the
 * results `model` and `agent`; SPEC-CFG-07, #165): all of them optional or new strings. A webview whose
 * host sends no `agents` or no `pickers` strings shows no picker and keeps the read-only header; an
 * older webview ignores the new fields and shows the model ID and the agent name as before; an older
 * host drops the new command messages.
 * Still 3 with the compact input toolbar (`ViewSession.provider`, `ChatStrings.toolbar`; SPEC-CHAT-02,
 * SPEC-CFG-07, #202, #193): the provider name and the strings are optional. A webview whose host sends
 * no `toolbar` keeps the placeholder, shows no Queue button and no tooltip on Send; one whose host
 * sends no `provider` shows the model alone; an older webview ignores both. The message `pageFocus`
 * (issue 202) is new: an older host drops it, an older webview never sends it, and either way the
 * context key of F2 and Delete stays false, so the keys do nothing in the chat editor.
 * Still 3 with the metrics, the clock times and the usage indicator (`ViewSession.usage`,
 * `ViewMessage.at` and `step`, `ViewPart.at` and `duration` of a text part, `ViewTool.at`,
 * `ChatStrings.metrics`; SPEC-CHAT-14, -15, #166): every field and string is optional. A webview
 * shows a time, a footer or the indicator only where its host sent the data and the strings, so an
 * older host shows none; an older webview ignores them.
 * Still 3 with the session grants button (`ViewSession.grants`, `ChatStrings.grants`, the element
 * `chat.grants-button` of the action `manageApprovals`; SPEC-PERM-09, #177): the count and the
 * strings are optional, a webview shows the button only with both, so an older host never gets the
 * command from it; an older webview ignores them.
 * Still 3 with the `...` button of the header and "Compacting..." (`WEBVIEW_ACTIONS.sessionActions`,
 * `ViewSession.compacting` and `compaction`, `ChatStrings.sessionActions`, `compacting`, `compacted`,
 * `notCompacted`; SPEC-SES-02): all of them are optional. An older webview ignores the new fields
 * and shows no button, no "Compacting..." and no announcement; an older host sends no string, so
 * the button does not show and the webview never posts the action. A view without `compacting`
 * works as before. Saved state is unchanged.
 * Still 3 with the slash commands (`InitMessage.commands`, `PatchMessage.commands`,
 * `ViewSlashCommand`, `SendMessage.slash`, `ChatStrings.slash`, the action `slashCommands` and its
 * run action; SPEC-CHAT-08, #170): all of them optional or new. The host reads a command from the
 * text of a `send` it gets anyway, so an older webview's `/review src` runs the command too. An older
 * webview ignores the list and the strings: no popup, no `/` button. An older host sends neither, so
 * a newer webview offers no command, never sets `slash` (it comes only from an entry of the list)
 * and never sends while the session works (only a draft that names a listed command may). Saved
 * state is unchanged.
 * Still 3 with the @-mentions (`mentionQuery`, `mentionResults`, `mentionPick`, `ViewMention`,
 * `ChatStrings.mentions`, `ContextStrings.agentHint`; SPEC-CHAT-09, #169): new messages and optional
 * strings. A webview asks only when its host sends `mentions`, so an older host never gets a query;
 * an older webview drops `mentionResults` (an unknown type) and never asks. The saved state is
 * unchanged: a picked mention is a chip like any other.
 * Still 3 with the model list in the page (`modelsQuery`, `models`, `ViewModel`, `ModelKey`,
 * `ViewProviderLogin`, `PickerStrings.models`, `CommandMessage.model`; SPEC-CFG-07, #204): new
 * messages, an optional field and optional strings. A webview opens the list only when its host
 * sends `models` strings, so an older host never gets a query or a `model`; its model button runs
 * the host's Quick Pick as before. An older webview drops `models` (an unknown type) and never
 * asks. The run action `selectAgent` is gone: the Command Palette's Select Agent is a Quick Pick
 * now; a webview ignores a run action it does not know, so an older host's does nothing. The run
 * actions `agentList` and `modelList` (`/agents`, `/models` typed in the chat) are new: an older
 * webview ignores them, and the lists do not open. `models.moreProviders` and its text
 * `PickerStrings.models.moreProviders` are optional: without them the list does not say it.
 * The saved state is unchanged.
 * 4: the changes of a turn (`ViewMessage.changes`, `ViewTurnChanges`, `ViewChange`) and their diffs
 * (`diffQuery`, `diff`; SPEC-CHG-01, -02, -03, FR-CHG-01, -18; v0.5.0, #227): the review of v0.5.0
 * builds on them, and a webview of 3 would show an answer's changed files only as the count of its
 * announcement, with no way to review them.
 * The review mode (`ViewSession.review`, `ChatStrings.review`, `CommandMessage.reviewMode`, the
 * action `setReviewMode`, the result `review`; SPEC-CHG-11, FR-CHG-12, #229) is no change of the
 * number: all of them are optional or new. A webview shows the picker only when its host sends both
 * the mode and the strings, so an older host never gets the command; an older webview ignores them
 * and shows no picker. The saved state is unchanged.
 * Still 4 with the lists under the answers (#228, unreleased 4): `ChatStrings.changes`, the
 * webview action `toggleWhole` and its run action, `MAX_VIEW_CHANGES` 1,000 instead of 200, and the
 * route of `diffQuery`, `ViewTurnChanges.reverted` and `ChangesStrings.headingReverted`. Saved state
 * is unchanged.
 * Still 4 with the revert (`ViewSession.revert`, `ChatStrings.revert`, the actions `revert` and
 * `undoRevert`, the result `revert`, the state `reverted` of the messages; SPEC-CHG-07,
 * FR-CHG-04, -05, #230): all optional or new. A webview shows the revert buttons and the banner only
 * when its host sends `revert` strings, so an older host never gets their commands; an older
 * webview shows no banner and no dimmed messages, and `/undo` and `/redo` still work, as the host
 * reads them from the text of a send. The saved state is unchanged.
 * Still 4 with the agent list outside the session (#188, unreleased 4): `ViewSession.agents` and
 * `moreAgents` are gone; the host sends `InitMessage.agents` and `PatchMessage.agents` (a
 * `ViewAgentList`, whole, when it changed) and `ViewSession.agentPicker` says the session offers
 * the pickers. So a change of the session no longer carries up to 200 agents to every chat editor.
 * Protocol 3 carried them in the session; no peer of 3 takes a message of 4 (the `protocol` check
 * drops it), so no duplicate field is kept. The notes above that name `ViewSession.agents` and
 * `moreAgents` describe 3.
 * Still 4 with the diffs in the rows of `edit` and `patch` calls (#234, unreleased 4):
 * `ViewTool.files`, `moreFiles`, `changed` and `reveal`, `DiffQueryMessage.call`,
 * `ChangesStrings.showInChanges`, the webview action `revealChange` with its run action and the
 * result action of the same name (SPEC-CHAT-04, decision 8 of #16). All of them are optional or
 * new: a webview shows the diffs and the link only where its host sent the data and the strings,
 * so an older host shows neither, and an older webview ignores the fields (its rows stay as they
 * were). A `diffQuery` with a `call` goes out only for a row whose host sent `ViewTool.files`. The
 * saved state is unchanged.
 * Still 4 with Open diff and Open all (#232, unreleased 4): `CommandMessage.change` (`{turn, path}`)
 * and `CommandMessage.turn`, the arguments `change` and `turn` of the actions `openDiff` and
 * `openAll` and their run actions, `ViewChange.noBefore`, and the strings `openDiff`, `openAll`,
 * `binaryNoDiff` and `noBefore` of `ChangesStrings`. The host checks a change and a turn as it
 * checks a `diffQuery` (`hasChange`, and a turn of an answer the chat editor shows). Saved state is
 * unchanged.
 * Still 4 with Accept and Discard per file (#233, unreleased 4): the actions `accept` and `discard`
 * (argument `change`) and their run actions, `ViewTurnChanges.running`, and the strings `accept`,
 * `discard`, `useRevert` and `stopToDiscard` of `ChangesStrings`. All of them are optional or new:
 * a webview shows the buttons only where its host sent the strings, and an older webview ignores
 * `running`. The host checks the change as for Open diff (`hasChange`). Saved state is unchanged.
 * Still 4 with the session's changes panel (#254, unreleased 4): `ViewSession.changes`,
 * `ChangesStrings.panel`, the messages `changesQuery` and `sessionChanges` (`ViewChangesGroup`),
 * the actions `showChanges` (argument `block`, run action `showChanges`) and `loadOlder`, and the
 * elements `chat.changes-group-toggle` (of `toggleBlock`) and `chat.changes-group-open-all` (of
 * `openAll`). All of them are new or optional: a webview shows the button only where its host sent
 * the count and the strings, and an older webview ignores them. The host builds the panel only from
 * the turns of the history the chat editor shows. Saved state is unchanged. Review 1 of #254 added
 * `ChangesGroupQuery.all`, `ViewChangesGroup.unloaded`, `ViewChangesPage.cut`, four panel strings
 * and the element `chat.changes-group-show-all` (of `showAll`), all optional.
 * Still 4 with the task result (#235, unreleased 4): `ViewMessage.taskResult` (`ViewTaskResult`,
 * `ViewUnlistedChange`), `ChangesStrings.task`, the `to` of `CommandMessage`, of its `change`, of
 * `DiffQueryMessage` and of `DiffMessage`, the actions `acceptAll` and `discardAll` and the elements
 * of the block (SPEC-CHG-06, -10, FR-CHG-10, -11, -16). All of them are optional or new: a webview
 * shows the block only where its host sent it and the strings, so an older host never gets a `to`;
 * an older webview ignores `taskResult`, whose message then shows no list of its own. The host
 * takes a `to` only for a task its summary recorded. Saved state is unchanged.
 * Still 4 with the chips of a sent message (`ViewMessage.context`, `ViewChip`; SPEC-CHAT-09,
 * FR-CTX-05, #195, unreleased 4): optional, set only for a user message that went with files,
 * folders, lines or agents. A webview shows the read-only row only where its host sent the field,
 * and an older webview ignores it, so the history shows the text alone. The chips carry no URI and
 * name nothing to act on. Saved state is unchanged.
 * Still 4 with the name-based badge (`ContextItem.sensitive`, `ViewChip.sensitive`,
 * `ContextStrings.sensitive`, `sensitiveHint`; SPEC-CHAT-09, #196, unreleased 4): optional or new.
 * The host sets `sensitive` (only `true`) on a chip whose file name says it may hold secrets; a
 * webview shows the badge for it, an older one ignores the field (the chip shows no badge), and a
 * saved state keeps it like `ignored`.
 * Still 4 with the provider of a step (`ViewStep.provider`; SPEC-CHAT-15, FR-CHAT-17, #191,
 * unreleased 4): optional, set only where the step's model names a provider. A webview reads the
 * models of an answer by provider and ID; a step without it (an older host or record) is a model
 * of its own, and an older webview ignores the field. Saved state is unchanged.
 * Still 4 with Edit of a queued message giving back its chips (`QueueStrings.editTooManyItems`;
 * SPEC-CHAT-05, #194, unreleased 4): a new string; the chips come as an `addContext`.
 * Still 4 with the rows of a task result that changed again after the task (#286, unreleased 4):
 * `ViewChange.changedAgain`, `ViewTaskResult.changedAgain` and the strings `changedAgain`,
 * `changedAgainNote` and `discardTaskOnly` of `TaskResultStrings`. All optional: a webview marks
 * the rows only where its host sent the field and the strings, and an older webview ignores them;
 * the modal of Accept and what Accept all skips are the host's. Saved state is unchanged.
 * Still 4 with the model list filtered by the host (`ModelsQueryMessage.filter`,
 * `ModelsMessage.matched`, `ModelListStrings.count`, `MAX_MODEL_FILTER_LENGTH`; SPEC-CFG-07, #218,
 * unreleased 4): all optional. A `modelsQuery` without `filter` is the opening of the list and the
 * host reads the catalog again; one with a `filter` (also an empty one) does not. The host answers
 * with the first `MAX_SHOWN_MODELS` models that match, the providers that are not set up that
 * match, and `matched`, the number of models that match. A webview that gets an answer without
 * `matched` (an older host: all models, no filter applied) filters the answer itself and sends no
 * further query. An older webview sends no `filter` and ignores `matched`: it gets the first
 * `MAX_SHOWN_MODELS` models and filters those (a host and its page ship in one `.vsix`, so only a
 * page that was open while the extension updated is that). A host drops a `modelsQuery` whose
 * `filter` is no string or has more than `MAX_MODEL_FILTER_LENGTH` characters. Saved state is
 * unchanged.
 * 5: the usage over the session tree (`ViewUsage.split`, `ViewUsagePart`, `MetricsStrings.subagents`;
 * SPEC-CHAT-14, FR-CHAT-08, v0.6.0, #302): `ViewUsage.tokens` and `cost` are now the total of the
 * session and all its subagents, where 4 sent the session's own. A webview of 4 would show that
 * total under the heading "This session", and a host of 4 sends no total a webview of 5 could
 * label as one. `split` (the session's own part and the subagents' part with their count) and the
 * string are optional: a webview of 5 shows the split only where its host sent both. The context
 * fill is still the session's own (decision 6 of #17). Saved state: a state of 4 restores the
 * draft only (the usual cost of a new number).
 * 5 (v0.6.0, #299): the subagent's chat editor (`ViewSession.parent`, `ViewParent`,
 * `ChatStrings.subagent`, `SubagentStrings`, the action `openParent`; SPEC-SUB-06, FR-SUB-02, -03,
 * -07.4): a webview of 4 would draw a subagent's chat with its input box open while the subagent
 * works, and a host of 4 sends no `parent`, so a webview of 5 could not tell a subagent's chat
 * from a main session's and would let the user type into a working subagent. `parent` (the
 * subagent's name, the names of its ancestors, and whether its parent is gone) and the strings are
 * optional: a webview of 5 locks the input box only where its host sent `parent`, and shows the
 * header line only where it also sent `subagent`. The host refuses a send to a working subagent
 * itself (the webview's lock is a courtesy), and takes the parent for `openParent` from the store,
 * never from the webview. Saved state is unchanged.
 * 5 (v0.6.0, #304): the child requests across the tree (`ViewPending.under`, `underMore`,
 * `PermissionStrings.fromSubagentUnder`, `openSubagent`, `CommandMessage.card`, the action
 * `openRequester`; SPEC-SUB-03, FR-SUB-04): "from subagent <name>" on a card is a link, and a
 * grandchild's card says "(under <names>)". A webview of 4 shows the plain label and no link; a host
 * of 4 sends no `under` and no `openSubagent`, so a webview of 5 shows the plain label too. The
 * link names the card, never a session: the host takes the subagent from its own pending request in
 * the store and opens it with `opencode.subagent.open` for the chat's session. Saved state is
 * unchanged.
 * 5 (v0.6.0, #303): the subagents' changes in the task result (`ViewChange.sources`,
 * `ViewUnlistedChange.sources`, `ViewChangeSource`, `ViewTaskResult.subagents`, `bySubagents`,
 * `ViewTaskSubagent`, the `task` of `CommandMessage.change`, `DiffQueryMessage.source` and
 * `DiffMessage.source`, the `task` of `CommandMessage` (Open all), `CommandMessage.subagent` with
 * the action `openTaskSubagent`, `SOURCE_SEPARATOR`, and the strings
 * `bySubagents`, `subagentFiles`, `subagentDeleted`, `subagent`, `mainSession`, `changedBy`,
 * `openSubagent`, `openSubagentLabel`, `moreSubagents` of `TaskResultStrings`, `ViewChangeSource.more`
 * and `noDiff`; SPEC-CHG-10, FR-CHG-11). All optional:
 * a webview shows the sources and the subagents' lines only where its host sent them and the
 * strings; an older webview shows a task result's rows without who changed them, and its Accept,
 * Discard and Open diff of a row act on the root's change alone (no `task` sent). A `source` or a
 * `subagent` names a subagent the host looks up among the task's own sources in its store (a
 * descendant of the chat's session), never taken as it is. Saved state is unchanged.
 * 5 (v0.6.0, #322): a reverted task result keeps its subagents' changes reviewable
 * (`ViewTaskResult.reviewSubagents`; SPEC-CHG-10, FR-CHG-11): with it, the rows a subagent changed
 * keep Accept and Discard, and the bar Accept all and Discard all, while the root's own rows stay
 * dimmed with none; `unresolved` then counts the subagents' changes alone. A deleted subagent's or
 * "N more" source counts only on a row the root did not change too. Absent: the webview shows the
 * reverted result without review, as before (an older host sends none). The actions name the task's
 * row as before; the host looks up the subagents' changes in its store, never takes the root's own,
 * and offers no restore when a Discard conflicts. Saved state is unchanged.
 * 5 (v0.6.0, #332): `ViewChangeSource.restored` (SPEC-CHG-10, FR-CHG-11): in a reverted task
 * result, a subagent whose change of the file the revert took out of it; the row counts it no
 * more, and a row with nothing else of a subagent stays dimmed with the main session's. Optional:
 * an older webview offers Accept and Discard on such a row, which the host then finds nothing to
 * act on for that subagent; an older host sends none, and the row stays to review as before.
 * Saved state is unchanged.
 * 5 (v0.6.0, issue 300): the subagent block (`ViewTool.subagentBlock`, `ViewSubagentBlock`,
 * `ViewSubagentResult`, `ChatStrings.subagentBlock`, `SubagentBlockStrings`, `CommandMessage.call`,
 * the action `openSubagentCall`; SPEC-SUB-02, SPEC-CHAT-04, FR-SUB-01, -02): a `subagent` call is
 * drawn as a block with its agent, task, status, prompt, usage and the results of its child, in
 * place of the generic row. A webview of 4 would draw the generic row, whose `input` the host now
 * leaves empty for such a call (the block carries the prompt), and could not read `results`; a host
 * of 4 sends no `subagentBlock`, so a webview of 5 draws the generic row for its call too. The
 * block's Open names the call by its message and part ID (`call`), never a session or a child: the
 * host takes the child from the stored tool part of the chat's own session, and runs
 * `opencode.subagent.open` for it. The text of a result is outside text: it reaches the page cut
 * (`MAX_SUBAGENT_LINES`, `MAX_SUBAGENT_LENGTH`) with the bidi controls shown as escapes, and is
 * drawn only through the Markdown renderer. Saved state is unchanged.
 * 5 (v0.6.0, issue 301): the "N agents" pill and the list of the running subagents
 * (`ViewSession.runningAgents`, `ViewRunningAgent`, `ViewRunningAgents`, `ChatStrings.agents`,
 * `AgentsStrings`, `CommandMessage.child`, the actions `openAgent` and `showSessions`; SPEC-SUB-04,
 * SPEC-CHAT-02, FR-SUB-01, -02, FR-UI-01): the pill replaces the "N subagents are working" line of
 * the activity row. A webview of 4 would show that line as before and ignore `agents`; a host of 4
 * sends no `agents` and no `ChatStrings.agents`, so a webview of 5 shows the line again. A row's Open
 * names the child by its session ID (`child`): the host checks it is a descendant of the chat's
 * session in its own store (`SenderContext.hasDescendant`, then `opencode.subagent.open`, which checks
 * it again); a forged, unknown or foreign ID opens nothing. The agent and the task of a row are
 * outside text: they reach the page cut (`AGENT_ROW_NAME_LENGTH`, `AGENT_ROW_TASK_LENGTH`) with the
 * bidi controls shown as escapes, and are drawn as text nodes. The list holds `MAX_AGENT_ROWS` rows
 * at most, the rest is counted (`more`). Saved state is unchanged.
 * 5 (v0.6.0, #334): `CommandMessage.change.reverted` and `CommandMessage.reverted` (SPEC-CHG-10,
 * FR-CHG-11): a row's Accept or Discard, Accept all and Discard all of a task result the webview
 * showed reverted say so, and the host does nothing (with a message) once Undo revert brought the
 * task back meanwhile, so that they never take the main session's change the user saw dimmed. Only
 * `true`, `reverted` only with `turn`. Optional: an older webview sends none, and the host acts as
 * before; an older host drops neither (it passes on only the fields it knows). Saved state is
 * unchanged.
 * 5 (v0.6.0, #343; review 3 of #350, N2): `ViewTaskResult.atLeast` and the strings `filesAtLeast`
 * and `moreAtLeast` of `TaskResultStrings` (SPEC-CHG-10, FR-CHG-11): part of a task result's counts
 * stands for subagents a size fold of the task record counted as one file each, so the counts are
 * a lower bound, shown as "at least". Only `true`. Optional: an older webview shows the plain
 * counts; an older host sends none, and a webview of 5 shows the plain counts too. Saved state is
 * unchanged.
 * 6 (v0.7.0, #358; F12 of #18): `ViewPending.kind` `review`, `ViewPending.review` (`ViewReview`,
 * `ViewReviewFile`), `ChatStrings.reviewCard` (`ReviewCardStrings`), the notes `review-waiting`, `accepted`
 * and `rejected` with `ViewTool.permissionFeedback`, `DiffQueryMessage.held`, `CommandMessage.held`
 * and `CommandMessage.overwrite`, the actions `acceptChange`, `rejectChange` and `openHeldDiff`
 * (SPEC-CHG-09, FR-CHG-21, FR-PERM-09): a held edit of review mode "per change" is a review card
 * with its diff, Accept and Reject with feedback. A webview of 5 would draw a held edit as a
 * permission card, whose Allow once accepts without showing the diff: the bump makes it reload. The
 * host refuses every allow of a held request but Accept (`PermissionBroker.accept`), so an older
 * page could not accept one either. Saved state is unchanged.
 * Still 6 (v0.7.0, #360): `ViewReviewMode` `perChange` (the picker's third mode, SPEC-CHG-11,
 * FR-CHG-12), `ViewSession.savedEdits` (`ViewSavedEdits`) with `ChatStrings.savedEdits`
 * (`SavedEditStrings`) and the actions `showSavedEditApprovals` and `removeSavedEditApprovals`
 * (SPEC-PERM-06), and `ApprovalStrings.badgeHintPerChange` (SPEC-PERM-04): all optional or new. A
 * webview of 6 before #360 shows no picker for a session in "per change" (a mode it does not list)
 * and no warning; the host takes `reviewMode` `perChange` only with the picker's action, and the
 * warning's actions take no argument but the chat's session: the host reads the project from its
 * own store and the approval IDs from OpenCode. Saved state is unchanged.
 * Still 6 (v0.8.0, #390; F17 of #19): `ChatStrings.diagram` (`DiagramStrings`) and the action
 * `toggleDiagramSource` (SPEC-CHAT-10): optional and new. A webview of 6 before #390 shows a
 * Mermaid block as a code block, as before; an older host sends no diagram strings, and the
 * webview then does the same. The action's `block` is a key of the page itself, which the host
 * passes back to the same chat editor only. Saved state is unchanged.
 * Still 6 (v0.8.0, #391; F3, F17 of #19): `ViewMessage.role` `notice` with `ViewMessage.notice`
 * `instructions` and `ChatStrings.instructionsUpdated` (SPEC-CFG-04): an update of the client
 * instructions is one quiet line of the history. A webview of 6 before #391 would draw such a
 * message as an empty answer (no parts, no text): harmless, and the page and the host ship in one
 * `.vsix`. A host before #391 sends none. It carries no text and has no action. Saved state is
 * unchanged.
 * Still 6 (v0.8.0, #392; F17 of #19): `ViewSession.todo` (`ViewTodo`), `ViewTool.todoChanges`
 * (`ViewTodoChanges`), `ChatStrings.todo` (`TodoStrings`) and the action `toggleTodo` (SPEC-CHAT-13,
 * FR-CHAT-16.1): all optional or new, and they only show data. A webview of 6 before #392 shows no
 * todo line and no changed items under a `todowrite` row (the row is as before); a host of 6 before
 * #392 sends none, and the webview shows none. `toggleTodo` takes no argument but the chat's
 * session and only opens or closes the line's list in the page. Saved state is unchanged.
 */
export const PROTOCOL = 6;

/**
 * The prompt and the text of a result of a subagent block reach the page cut after this many
 * lines or this many characters (UTF-16 units, 1 Mi), whichever comes first, with "N more lines"
 * (SPEC-SUB-02, issue 300): a result of 1 Mi characters or 1,000,000 lines does not make the page draw
 * them all. All the results of one block together stay within `MAX_SUBAGENT_LENGTH` too, and so do
 * all the prompts and results of the blocks of one message (#318): the older ones are cut to what
 * the newer leave, but to `SUBAGENT_PREVIEW_LENGTH` at least.
 */
export const MAX_SUBAGENT_LINES = 5000;
export const MAX_SUBAGENT_LENGTH = 1_048_576;

/** A collapsed result shows this many characters at most (and `SUBAGENT_PREVIEW_LINES` lines). */
export const SUBAGENT_PREVIEW_LENGTH = 1000;

/** A block holds this many results at most (the latest ones); the older are counted (`omitted`). */
export const MAX_SUBAGENT_RESULTS = 50;

/** The agent's name and the task of a block are cut to these lengths (any text can be sent). */
export const SUBAGENT_AGENT_LENGTH = 200;
export const SUBAGENT_TASK_LENGTH = 1000;

/** The latest result of a block shows this many lines collapsed (SPEC-SUB-02). */
export const SUBAGENT_PREVIEW_LINES = 10;

/**
 * The list of the running subagents (the "N agents" pill, issue 301) holds this many rows at most;
 * the others are counted (`ViewRunningAgents.more`) and the list says "and N more".
 */
export const MAX_AGENT_ROWS = 200;

/** The agent's name and the task of a row of that list are cut to these lengths (any text can be sent). */
export const AGENT_ROW_NAME_LENGTH = 100;
export const AGENT_ROW_TASK_LENGTH = 300;

/** A row of that list is indented by its depth below the chat's session, three levels at most. */
export const MAX_AGENT_LEVEL = 3;

/**
 * The key of a task's rows when it spans several user turns (#235): its first and last user turn.
 * The host builds it only for a task its summary recorded; the webview keys its diffs by it. No
 * OpenCode ID holds the separator.
 */
export const RANGE_SEPARATOR = '\u0001';

/** The rows' key of a task: `from` alone, or `from` and `to` (several user turns). */
export const rangeKey = (from: string, to?: string): string =>
  to === undefined ? from : `${from}${RANGE_SEPARATOR}${to}`;

/** The turn and the `to` of a rows' key (`rangeKey`): `to` only for a range. */
export function splitRange(key: string): { turn: string; to?: string } {
  const at = key.indexOf(RANGE_SEPARATOR);
  return at < 0 ? { turn: key } : { turn: key.slice(0, at), to: key.slice(at + 1) };
}

/**
 * The separator of a subagent in the webview's key of a task row's diff (#303): the rows' key, then
 * the subagent's session ID. In no ID, like `RANGE_SEPARATOR`; the webview sends the subagent as
 * the query's `source`, never the key as it is.
 */
export const SOURCE_SEPARATOR = '\u0002';

/** The webview's key of a source's diff of a task row (#303): the rows' key alone for the root. */
export const sourceKey = (key: string, child?: string): string =>
  child === undefined ? key : `${key}${SOURCE_SEPARATOR}${child}`;

/** The rows' key and the subagent of a `sourceKey`. */
export function splitSource(key: string): { key: string; source?: string } {
  const at = key.indexOf(SOURCE_SEPARATOR);
  return at < 0 ? { key } : { key: key.slice(0, at), source: key.slice(at + 1) };
}

/**
 * What happens to the held messages when the user sends while some are held (SPEC-CHAT-07,
 * decision 2.1 of #15): `send` sends them first, in order, then the new one; `remove` removes them,
 * then sends the new one.
 */
export type HeldChoice = 'send' | 'remove';

/** The texts of the queue in the pending area (SPEC-CHAT-05, -07). */
export interface QueueStrings {
  /** "{0} queued message" and "{0} queued messages": the queue's heading and accessible name while the session works. */
  count: Plural;
  /** "{0} held message" and "{0} held messages": the heading and accessible name while the message is held (SPEC-CHAT-07). */
  heldCount: Plural;
  /** What happens to queued messages: one turn each after the current answer, oldest first. */
  queuedHint: string;
  /** What happens to held messages: they wait until the user sends or removes them. */
  heldHint: string;
  /** Held while a subagent of the session works: its result sends them (probe P2). */
  heldBySubagent: string;
  /** "{0} attachment" and "{0} attachments": a message with files or subagents. */
  attachments: Plural;
  /**
   * "Edit": the message goes back to the input box, its files and subagents as chips (#194). A
   * message with skills or with files the chips row cannot take can only be removed.
   */
  edit: string;
  /** "Remove". */
  remove: string;
  /** "Send queue now": the held messages go, oldest first. */
  sendNow: string;
  /** "Remove all". */
  removeAll: string;
  /** "and {0} more": the queue lists the first messages only. */
  more: string;
  /** "{0} held message will be sent first." and "{0} held messages will be sent first.": a send while messages are held asks first. */
  question: Plural;
  /** "Send all": the held messages, then the new one. */
  sendAll: string;
  /** "Remove held and send". */
  removeHeldAndSend: string;
  /** "Cancel": the question closes, the draft stays. */
  cancel: string;
  /** "Message queued.": said once a message went to the queue. */
  queued: string;
  /** "Message removed.": said once a Remove worked. */
  removed: string;
  /** "Queued messages removed.": said once "Remove all" worked. */
  removedAll: string;
  /** "(no text)": the row of a message without text, which has files, subagents or skills only. */
  noText: string;
  /** "The draft would be too long: {0} characters at most.": Edit refuses, nothing is removed. */
  editTooLong: string;
  /**
   * "The input box would have too many context items: {0} at most.": Edit refuses before anything is
   * removed when the chips row and the message's attachments together are more (#194).
   */
  editTooManyItems: string;
  /** "The input box is empty.": a choice of the held question without a draft. */
  emptyDraft: string;
}

/** A queued or held message (SPEC-CHAT-05, -07): a user message of the session's inbox. */
export interface ViewQueued {
  /** The inbox ID, which the delivered message keeps. */
  id: string;
  /** The text, cut to `QUEUE_TEXT_LENGTH`; one line on screen. */
  text: string;
  /**
   * The length of the whole text in UTF-16 units, only set when `text` is cut: Edit checks it
   * against the draft before the message is removed. Never set means `text` is whole.
   */
  length?: number;
  /** How many files, subagents and skills it carries; never set means none. */
  attachments?: number;
}

/** The queue lists this many messages at most, then "and N more" (SPEC-CHAT-05). */
export const QUEUE_LIST_LENGTH = 200;

/** A queued message shows this many characters of its text at most (in UTF-16 units). */
export const QUEUE_TEXT_LENGTH = 200;

/** The approval mode of a session (SPEC-PERM-04): `ApprovalMode` of permissions/modes.ts. */
export type ViewApprovalMode = 'asConfigured' | 'unattended';

/** The review mode of a session (SPEC-CHG-11): `ReviewMode` of permissions/modes.ts. */
export type ViewReviewMode = 'perChange' | 'perTask' | 'none';

/** The texts of the review mode picker (SPEC-CHG-11, FR-CHG-12). */
export interface ReviewStrings {
  /** "Review: {0}": the picker's accessible name and tooltip, {0} the mode. */
  current: string;
  /** "Review mode": the accessible name of the list. */
  label: string;
  /** The name of each mode. */
  modes: Record<ViewReviewMode, string>;
  /** What each mode does, under its name in the list. */
  descriptions: Record<ViewReviewMode, string>;
}

/**
 * Saved approvals of the session's project that allow edits, while the session is in review mode
 * "per change" (SPEC-PERM-06, #360): OpenCode allows such an edit without asking, past the session
 * rules, so it never reaches a review card. `found`: `count` such approvals among the first
 * `MAX_SAVED` the project has (`first`: the project has more, the rest was not read, so there may
 * be more); `failed`: the list could not be read. Never set: none, or not in "per change".
 */
export type ViewSavedEdits =
  { state: 'found'; count: number; first?: number } | { state: 'failed' };

/** The texts of the header's warning of saved edit approvals (SPEC-PERM-06, #360). */
export interface SavedEditStrings {
  /** "Saved edit approvals bypass review ({0})", {0} the count. */
  found: string;
  /** The same when not all were read: {0} the count, {1} how many were read. */
  foundFirst: string;
  /** "Saved approvals could not be read; edits they allow are not held." */
  failed: string;
  /** "Show": the list of those approvals. */
  show: string;
  /** The tooltip of Show. */
  showHint: string;
  /** "Remove": all of them, after a modal of the host. */
  remove: string;
  /** The tooltip of Remove. */
  removeHint: string;
}

/** The texts of the todo line and of the changed items of a `todowrite` row (SPEC-CHAT-13, #392). */
export interface TodoStrings {
  /** "Todo {0}/{1}": the line, {0} the completed items, {1} all items. */
  summary: string;
  /** "Show the todo list" and "Hide the todo list": the button's tooltip. */
  show: string;
  hide: string;
  /** "Todo list": the accessible name of the list. */
  list: string;
  /** The name of each status, read with each item and shown on a changed item. */
  statuses: Record<ViewTodoStatus, string>;
  /** "{0} more items" (`counted`): the items past `MAX_TODO_ITEMS`. */
  more: { one: string; other: string };
  /** "Todo list updated: {0} of {1} done": the polite announcement of a new list. */
  updated: string;
  /** "Todo list cleared": the announcement of a list emptied by the agent. */
  cleared: string;
  /** "Added", "Removed": a changed item of a `todowrite` row. */
  added: string;
  removed: string;
  /** "{0} (was {1})": an item whose status changed, {0} the new status, {1} the old one. */
  changed: string;
  /** "No item changed": a call that wrote the same list again. */
  unchanged: string;
  /** "and {0} more": the changes past `MAX_TODO_CHANGES`. */
  moreChanges: string;
}

/** The texts of the approval mode picker and the header's badge (SPEC-PERM-01, -04). */
export interface ApprovalStrings {
  /** "Approval: {0}": the picker's text, {0} the mode. */
  current: string;
  /** "Approval mode": the accessible name of the picker and of its list. */
  label: string;
  /** The name of each mode. */
  modes: Record<ViewApprovalMode, string>;
  /** What each mode does, under its name in the list. */
  descriptions: Record<ViewApprovalMode, string>;
  /** "Unattended": the badge in the header (SPEC-CHAT-02). */
  badge: string;
  /** What the badge means: its tooltip and its accessible description. */
  badgeHint: string;
  /**
   * The tooltip in review mode "per change" (SPEC-PERM-04 AC-3, #360): unattended approves no held
   * edit, they still wait for review. Optional: without it the badge shows `badgeHint`.
   */
  badgeHintPerChange?: string;
}

/** The context chips of the input box and its `+` button (SPEC-CHAT-09). */
export interface ContextStrings {
  /** "Add Context...": the accessible name and tooltip of the `+` button. */
  add: string;
  /** "Context": the accessible name of the chips row. */
  list: string;
  /**
   * "Arrow keys move between the items; Delete removes one.": the description of the chips row (a
   * toolbar). Optional: an older host sends none.
   */
  keys?: string;
  /** "Remove {0}": the accessible name of a chip's remove button, {0} what the chip names. */
  remove: string;
  /** "{0}, lines {1} to {2}": a selection chip in words; "{0}, line {1}" for one line. */
  lines: string;
  line: string;
  /** "subagent {0}": an agent chip in words. */
  agent: string;
  /**
   * What an agent chip does (#169, probe P5): OpenCode only stores the subagent with the message;
   * the `@name` in the text is what the model reads. The chip's tooltip and the description of its
   * remove button. Optional: an older host sends none.
   */
  agentHint?: string;
  /** "ignored": the badge of a file the repository's ignore rules match (FR-CTX-07). */
  ignored: string;
  /** Its tooltip: why it is sent all the same. */
  ignoredHint: string;
  /** "unsaved": the badge of a file with unsaved changes. */
  unsaved: string;
  /** Its tooltip: the editor's text is sent, not the file on disk. */
  unsavedHint: string;
  /** "sensitive": the badge of a file or folder whose name says it may hold secrets (#196). */
  sensitive: string;
  /** Its tooltip: a hint by the name, not a block; sent because you added it. */
  sensitiveHint: string;
  /**
   * "Context added: {0}": the polite announcement when Send to OpenCode adds up to three chips, {0}
   * what they name; "{0} context items added" for more.
   */
  added: string;
  addedCount: string;
  /**
   * "At most {0} context items go with one message; {1} was not added." and "... {1} were not
   * added.": the form follows {1}, the number not added.
   */
  tooMany: Plural;
}

/**
 * The texts of the compact input toolbar (SPEC-CHAT-02, #202, #193). Optional: a host that sends
 * none keeps the placeholder in every state and has no Queue button.
 */
export interface ToolbarStrings {
  /** "Send (Enter)": the tooltip of Send (the default key; it can be rebound). */
  sendTitle: string;
  /** "Queue": the button next to Stop while the session works. */
  queue: string;
  /** "Queue (Enter)": its tooltip. */
  queueTitle: string;
  /** "Queue a message: it is sent when OpenCode is done": hint and name of the text box while the session works. */
  hintWorking: string;
  /** "Queue a message: it is sent after the held messages": the same while messages are held. */
  hintHeld: string;
  /** "Enter to queue · Shift+Enter for a new line": the key hint while the session works (Enter queues). */
  keyHintQueue: string;
  /** "Provider": the screen reader label of the provider in the header. */
  provider: string;
}

/**
 * The texts of a subagent's chat editor (SPEC-SUB-06, #299). Optional: a host that sends none shows
 * no header line and no special hints, but its webview still locks the input while the subagent
 * works.
 */
export interface SubagentStrings {
  /**
   * "Subagent {0} of": the start of the line under the title, {0} the subagent's name; the page adds
   * the parent's name after it, as a link (or as plain text when it is gone).
   */
  of: string;
  /** "(deleted)": in place of the parent's name when the parent is gone. */
  deleted: string;
  /** "Open {0}": the tooltip of the parent link, {0} the parent's name. */
  openParent: string;
  /**
   * "The subagent is working. You can answer its requests above.": the hint and the accessible name
   * of the locked text box.
   */
  working: string;
  /** "Messages go to this subagent. When it is done, its main session gets the answer too.": the hint while it is idle. */
  idle: string;
  /** "Set by the main session; a change here applies to this subagent and its subagents.": the last line of the mode pickers' tooltips. */
  modes: string;
}

/**
 * The texts of the subagent block (SPEC-SUB-02, issue 300). Optional: a host that sends none has the
 * page draw the generic row for a `subagent` call.
 */
export interface SubagentBlockStrings {
  /** "Starting...": the status while the call has no child yet. */
  starting: string;
  /** "Open": the button that opens the subagent's chat editor. */
  open: string;
  /** "Open the chat of subagent {0}": its tooltip and the agent name's, {0} the agent. */
  openTitle: string;
  /** "The subagent’s session was deleted.": the note, and the tooltip of the disabled Open. */
  deleted: string;
  /** "Show prompt" and "Hide prompt": the button that expands the prompt. */
  showPrompt: string;
  hidePrompt: string;
  /** "Prompt": the label of the expanded prompt. */
  prompt: string;
  /** "No prompt text": the prompt of a call whose prompt is empty. */
  noPrompt: string;
  /** "{0} more line" and "{0} more lines": what a cut left out. */
  moreLines: Plural;
  /** "No result text": a result without text (the child ended without a text response). */
  noResult: string;
  /** "Result": the label of a result. */
  result: string;
  /** "Show the whole result" and "Show less": expands and collapses a result of more than 10 lines. */
  showResult: string;
  hideResult: string;
  /** "Earlier results ({0})": the button that opens the older results of a resumed subagent. */
  earlier: string;
  /** "{0} older result is not shown." and "{0} older results are not shown.": past `MAX_SUBAGENT_RESULTS`. */
  omitted: Plural;
  /** "Used by this subagent and its subagents": the tooltip and the name of the usage. */
  usage: string;
  /** "Subagent {0}: {1}": the polite announcement of an end, {0} the agent, {1} the status. */
  ended: string;
  /** "Subagent: {0}": the same for a call without an agent name, {0} the status. */
  endedUnnamed: string;
  /** "Open the subagent’s chat for the whole result": the note of a result the block cut to fit. */
  trimmed: string;
}

/**
 * The texts of the "N agents" pill and the list of the running subagents (issue 301). Optional: a
 * host that sends none keeps the activity row's "N subagents are working" and has no pill.
 */
export interface AgentsStrings {
  /** "{0} agent" and "{0} agents": the pill's text and accessible name; {0} is a number, or "999+" over 999. */
  count: Plural;
  /** "{0} is waiting for you" and "{0} are waiting for you": added to the pill's name and tooltip while subagents wait; {0} is a number. */
  waiting: Plural;
  /** What the pill does: its tooltip and accessible description. */
  hint: string;
  /** "Running subagents": the accessible name of the list. */
  list: string;
  /** "No subagents are working": the list when none are left. */
  none: string;
  /** "and {0} more": the last entry of a list that holds `MAX_AGENT_ROWS` rows; it opens the Quick Pick of the sessions. */
  more: string;
  /** "Working...": the status of a row that works. */
  working: string;
  /** "Waiting for you": the status of a row that waits. */
  waitingStatus: string;
  /** "Open the chat of subagent {0}": the tooltip of a row, {0} the agent. */
  open: string;
  /** "Level {0}": for screen readers, on a row below another subagent. */
  level: string;
  /** "Subagent": the name of a row without an agent. */
  unnamed: string;
}

/**
 * The texts of the model and agent pickers (SPEC-CFG-07). Optional: a host that sends none has no
 * pickers, and the header stays read-only.
 */
export interface PickerStrings {
  /** "Model: {0}": the toolbar button of the model picker, {0} the model. */
  modelCurrent: string;
  /** "Agent: {0}": the toolbar button of the agent picker, {0} the agent. */
  agentCurrent: string;
  /** "Default model": the session has no model yet, OpenCode uses its default. */
  noModel: string;
  /** "Default agent": the same for the agent. */
  noAgent: string;
  /** "Applies from the next model step.": the tooltip of both buttons, also while a turn runs. */
  appliesLater: string;
  /** "No agents available.": the open list has none. */
  noAgents: string;
  /** "{0} more agent is not listed." and "{0} more agents are not listed.": the list is cut. */
  moreAgents: Plural;
  /**
   * The model list in the page (SPEC-CFG-07, #204). Optional: a host that sends none runs its Quick
   * Pick from the model button, as before.
   */
  models?: ModelListStrings;
}

/** The texts of the model list in the page (SPEC-CFG-07, #204). */
export interface ModelListStrings {
  /** "Models": the accessible name of the list. */
  list: string;
  /** "Filter models": the placeholder and the accessible name of the filter. */
  filter: string;
  /** "{0}, {1}": an option's accessible name, {0} the model, {1} its provider. */
  option: string;
  /** "{0}, {1}, current": the same for the current model. */
  optionCurrent: string;
  /** "Not set up": the heading of the providers that are not set up. */
  notSetUp: string;
  /** "Log in to use its models": what such a provider's option does. */
  login: string;
  /** "Loading models...": until the host answers. */
  loading: string;
  /** "No models. Log in to a provider, or try again in a moment.": the host lists none. */
  none: string;
  /** "No model matches the filter.". */
  noMatch: string;
  /** "{0} more model matches. Type to narrow the list.": the list shows `MAX_SHOWN_MODELS`. */
  moreMatch: Plural;
  /**
   * "{0} model" and "{0} models": the announcement of the models that match the filter (#218),
   * said with each answer. Absent from an older host: no count is said.
   */
  count?: Plural;
  /** "{0} more model is not listed.": the host cut its list (`moreModels`). */
  moreModels: Plural;
  /**
   * "{0} more provider that is not set up is not listed.": the host cut that list
   * (`moreProviders`). Absent from an older host.
   */
  moreProviders?: Plural;
}

/** The texts of the session grants button in the toolbar (SPEC-PERM-09, #177). */
export interface GrantsStrings {
  /** "{0} session grant" and "{0} session grants": the button's text; {0} is a number, or "999+" over 999. */
  count: Plural;
  /** What the button does: its tooltip and accessible description. */
  hint: string;
}

/** The status line of the completion popup of the input box (SPEC-CHAT-02). */
export interface CompletionStrings {
  /** "Loading suggestions...": the source has not answered yet. */
  loading: string;
  /** "No matches": the source answered with nothing. */
  empty: string;
  /** "{0} more. Type on to narrow the list.": the popup shows the first entries only. */
  more: string;
  /** "{0} suggestion" and "{0} suggestions": the polite announcement of a popup with {0} entries shown (not those cut). */
  count: Plural;
}

/** The @-mentions of the input box (SPEC-CHAT-09, #169). */
export interface MentionStrings {
  /** "Mentions": the accessible name of the popup's list. */
  list: string;
  /** "Files and folders": the heading of the files and folders. */
  files: string;
  /** "Subagents": the heading of the subagents (FR-SUB-06). */
  agents: string;
}

// What the webview shows

/** The texts of the webview, localized by the host (SPEC-PLAT-01, SPEC-CHAT-17). */
export interface ChatStrings {
  /** Accessible name of the history region. */
  history: string;
  /** Shown while the history is empty. */
  empty: string;
  /** Heading of a user message. */
  you: string;
  /** Heading of an assistant message. */
  assistant: string;
  /**
   * "Thinking… {0}", {0} the time since the part started ("12 s"): a reasoning part while it
   * streams, the label of its toggle or, without text, its plain row (SPEC-CHAT-04, issue 476).
   * It replaces `thinking` and `thinkingNow`, removed because the host and the webview ship in one
   * extension and the page is not kept when hidden (`retainContextWhenHidden: false`), so no older
   * webview meets this host.
   */
  thinkingFor: string;
  /** "Thought": a reasoning part that ended, its duration unknown. */
  thought: string;
  /** "Thought for {0}": no longer shown since issue 203 (the duration is at the right end of the row); still sent for an older webview. */
  thoughtFor: string;
  /** A part of a type the chat editor does not know: "Unknown content: {0}" (SPEC-API-08). */
  unknownPart: string;
  /** The raw JSON of an unknown part. */
  rawData: string;
  /** The accessible name of the Copy button of a code block, an icon (SPEC-CHAT-03). */
  copy: string;
  /** "Copied": shown and announced for 2 s after a click on Copy. */
  copied: string;
  /** The language label of a code block without a language. */
  plainText: string;
  /** The status of a tool call in words (SPEC-CHAT-04, SPEC-PLAT-03). */
  toolStatus: Record<ViewToolStatus, string>;
  /** The status of a subagent in its `subagent` row, in words (SPEC-SUB-02). */
  subagentStatus: Record<ViewSubagentStatus, string>;
  /** "{0} s": the duration of a tool call. */
  seconds: string;
  /** Labels of the tool input, its output and its error. */
  toolInput: string;
  toolOutput: string;
  toolError: string;
  /** "Show all {0} lines": the output was cut after 200 lines. */
  showAll: string;
  /** SPEC-API-09: the note of a message the instance never saved. */
  incomplete: string;
  /** SPEC-API-09: a part whose beginning was missed (it shows a leading "…"). */
  gap: string;
  /** FR-CHAT-22: the button that pins the history to the bottom again. */
  jumpToLatest: string;
  /** SPEC-API-10: an older page of the history is on its way. */
  loadingOlder: string;
  /** The accessible name of a task list checkbox. */
  task: string;
  /** The announcements of SPEC-PLAT-03. */
  answering: string;
  answerFinished: string;
  /** "Answer finished, {0} file changed" and "Answer finished, {0} files changed". */
  answerFinishedFiles: Plural;
  answerFailed: string;
  answerStopped: string;
  /** Accessible name of the input box while it does not queue: the text of `placeholder` (#202). */
  input: string;
  /** Placeholder of the input box. */
  placeholder: string;
  /** "Interrupted when OpenCode stopped.": the notice above the input box (SPEC-INST-07). */
  interrupted: string;
  /** Its "Continue" button. */
  continueInterrupted: string;
  /** "This session was deleted." */
  deleted: string;
  /** The "Close" button of a deleted session. */
  close: string;
  /** The "Retry" button of the connection state. */
  retry: string;
  /** Shown before the instance has sent the session. */
  loading: string;
  /** "Folder: {0}". */
  folder: string;
  /** The Send and Stop buttons of the input box (SPEC-CHAT-05, SPEC-CHAT-07). */
  send: string;
  stop: string;
  /** A Stop is under way: the label of the Stop buttons, and its announcement (SPEC-CHAT-07). */
  stopping: string;
  /**
   * "Compacting...": the activity row while the session compacts (SPEC-SES-02), and its
   * announcement. Optional (an older host sends none): without it the row says what it said before.
   */
  compacting?: string;
  /**
   * "Compacted." and "Not compacted.": the announcements of the end of a compaction (SPEC-SES-02,
   * SPEC-PLAT-03). Optional, as `compacting`.
   */
  compacted?: string;
  notCompacted?: string;
  /**
   * The accessible name and the tooltip of the `...` button of the header (SPEC-SES-02). Optional:
   * the button shows only when the host sends it, so an older host never gets the command.
   */
  sessionActions?: string;
  /** "{0} subagent is working" and "{0} subagents are working": the activity row while only they work. */
  subagentsWorking: Plural;
  /** Send is blocked while not connected; the draft is kept (SPEC-CHAT-05). */
  sendBlocked: string;
  /** "The message is too long: {0} characters at most." */
  tooLong: string;
  /** The hint of SPEC-CFG-09 and its two buttons; it never blocks Send. */
  noProvider: string;
  providerGuide: string;
  providerLogin: string;
  /** The end of an answer that was stopped (SPEC-CHAT-07). */
  cancelled: string;
  /** "Compact and retry" of a context overflow (SPEC-CHAT-16). */
  compactAndRetry: string;
  /** "OpenCode reported: {0}": the lead-in of OpenCode's error message (SPEC-CHAT-16). */
  errorDetails: string;
  /** "The answer above is incomplete.": the provider stopped the answer partway (SPEC-CHAT-16). */
  answerIncomplete: string;
  /** "Retrying in {0} s (attempt {1})": OpenCode retries by itself (SPEC-CHAT-16). */
  retrying: string;
  /**
   * "Permission needed: {0}" (a permission card's name and announcement) and "Question waiting:
   * {0}" (a form card's, SPEC-PERM-05).
   */
  pendingPermission: string;
  pendingQuestion: string;
  /** "{0} requests are waiting": the pending area with more than three requests (SPEC-PERM-08). */
  pendingCount: string;
  /** The parts of a permission card (SPEC-PERM-02). */
  permission: PermissionStrings;
  /** The parts of a form card and of a question in the history (SPEC-PERM-05). */
  form: FormStrings;
  /**
   * The note a tool call keeps when its request went without an answer here (SPEC-PERM-08), or
   * was approved automatically (unattended, SPEC-PERM-04).
   */
  permissionNotes: Record<ViewPermissionNote, string>;
  /**
   * The review card of a held edit (review mode "per change", SPEC-CHG-09, #358). Optional: a host
   * that sends none sends no review card either.
   */
  reviewCard?: ReviewCardStrings;
  /** The approval mode picker and the "Unattended" badge (SPEC-PERM-01, -04). */
  approval: ApprovalStrings;
  /**
   * The review mode picker (SPEC-CHG-11, FR-CHG-12, #229). Optional: a webview whose host sends
   * none shows no picker.
   */
  review?: ReviewStrings;
  /**
   * The header's warning of saved edit approvals in review mode "per change" (SPEC-PERM-06, #360).
   * Optional: a webview whose host sends none shows no warning.
   */
  savedEdits?: SavedEditStrings;
  /**
   * The todo line under the header and the changed items of a `todowrite` row (SPEC-CHAT-13, #392).
   * Optional: a webview whose host sends none shows neither.
   */
  todo?: TodoStrings;
  /**
   * The session grants button of the input toolbar (SPEC-PERM-09, #177). Optional: a webview
   * whose host sends none shows no button.
   */
  grants?: GrantsStrings;
  /** The default keys of Send and a new line: the accessible description of the text box (not drawn, #202). */
  keyHint: string;
  /** "Message {0} of {1}": the polite announcement of a recalled message (SPEC-CHAT-18), counted from the newest. */
  recallMessage: string;
  /** "Draft": the announcement when ArrowDown brings the draft back (SPEC-CHAT-18). */
  recallDraft: string;
  /** The completion popup of the input box (SPEC-CHAT-02): its status line. */
  completion: CompletionStrings;
  /**
   * The context chips and the `+` button (SPEC-CHAT-09, #168); optional: without them the input box
   * shows neither.
   */
  context?: ContextStrings;
  /** The model and agent pickers (SPEC-CFG-07); none: no pickers. */
  pickers?: PickerStrings;
  /** The compact toolbar: Send and Queue, the hints of the text box (#202); none: as before. */
  toolbar?: ToolbarStrings;
  /** A subagent's chat editor: the header line and the hints (SPEC-SUB-06); none: as for a main session. */
  subagent?: SubagentStrings;
  /** The subagent block of a `subagent` call (SPEC-SUB-02, issue 300); none: the generic row. */
  subagentBlock?: SubagentBlockStrings;
  /**
   * The "N agents" pill and the list of the running subagents (issue 301); none: the activity row
   * says "N subagents are working", as before.
   */
  agents?: AgentsStrings;
  /** "Working: {0}": the activity row while a tool call runs, {0} its name and target. */
  workingOn: string;
  /** The screen reader labels of the model and the agent in the header. */
  model: string;
  agent: string;
  /** The state in words of an answer text that is being written (its dot is colour only). */
  writing: string;
  /** "Open {0}": the accessible name of a tool row's file link, {0} the file (SPEC-CHAT-12). */
  openFile: string;
  /**
   * The queue of the pending area (SPEC-CHAT-05, -07, #167). An older host sends none, and never a
   * queue either.
   */
  queue?: QueueStrings;
  /**
   * The clock times, the footer of an answer and the usage indicator (SPEC-CHAT-14, -15). Never
   * set (an older host): the webview shows none of them.
   */
  metrics?: MetricsStrings;
  /**
   * The slash commands of the input box (SPEC-CHAT-08, #170). Never set (an older host): no `/`
   * button and no list.
   */
  slash?: SlashStrings;
  /**
   * The @-mentions (SPEC-CHAT-09, #169). Never set (an older host): `@` opens no popup, so the
   * webview never asks a host that does not answer.
   */
  mentions?: MentionStrings;
  /**
   * The changed files under an answer and their diffs (SPEC-CHG-02, -03; #228). Never set (an older
   * host): the webview shows no list of changes.
   */
  changes?: ChangesStrings;
  /**
   * The revert (SPEC-CHG-07, #230). Never set (an older host): no revert button and no banner, so
   * the webview never posts their commands to a host that has none.
   */
  revert?: RevertStrings;
  /**
   * "The agent got updated instructions": the line of a `notice` `instructions` (SPEC-CFG-04, F3
   * of #19; #391). Never set (an older host): such a line is not drawn.
   */
  instructionsUpdated?: string;
  /**
   * The Mermaid diagrams (SPEC-CHAT-10, #390). Never set (an older host): a `mermaid` block is a
   * code block, as before.
   */
  diagram?: DiagramStrings;
}

/** The texts of a Mermaid diagram's block (SPEC-CHAT-10). */
export interface DiagramStrings {
  /** "Mermaid": the language in the block's header. */
  language: string;
  /** "Diagram": the accessible name of a diagram without `accTitle` or `accDescr`. */
  name: string;
  /** "Show source": the toggle between the diagram and its source (`aria-pressed`). */
  showSource: string;
  /** "Copy source": the Copy button, exactly the fenced content. */
  copySource: string;
  /** "Diagram is still being written.": the fence is still open. */
  writing: string;
  /** "Diagram could not be rendered: {0}": the parser's message, as text. */
  invalid: string;
  /** "This diagram is too large to draw.": over Mermaid's limits. */
  tooLarge: string;
  /** "Excluded days (excludes) are not shown.": under a Gantt chart with `excludes`. */
  excludes: string;
  /**
   * "Diagram settings (init) are ignored.": under a diagram with a `%%{init}%%` (or `wrap`)
   * directive or a front matter `config`, which Mermaid draws without them.
   */
  settings: string;
}

/** The texts of the changed files under an answer and of their diffs (SPEC-CHG-02, -03). */
export interface ChangesStrings {
  /** "Changed files ({0})": the heading of the block, {0} the number of files of the turn. */
  heading: string;
  /** "Changed files ({0}), reverted": the heading of a block whose turn a staged revert took back. */
  headingReverted: string;
  /** The kind of a change in words, as the row shows it: "added", "modified", "deleted". */
  kinds: Record<ViewChangeKind, string>;
  /** The review state in words: "Not reviewed", "Accepted", "Discarded". */
  states: Record<ViewReviewState, string>;
  /**
   * The marks of a row in words (#359): "Written without review", "Changed by formatter",
   * "Changed after you accepted it".
   */
  marks: Record<ViewChangeMark, string>;
  /** "+{0}" and "−{0}": the lines added and removed, as the row shows them. */
  added: string;
  removed: string;
  /** "{0} line added, {1} removed" and "{0} lines added, {1} removed": the counts for a screen reader; the form follows {0}. */
  lines: Plural;
  /** "binary": a binary change (FR-CHG-18). */
  binary: string;
  /** "too large for a diff": a change past `opencode.diff.maxTextSizeKB` (FR-CHG-18). */
  tooLarge: string;
  /** "{0} B", "{0} KB", "{0} MB", "{0} GB": a file size, {0} the number in the display language. */
  bytes: string;
  kilobytes: string;
  megabytes: string;
  gigabytes: string;
  /** "Show all {0} files": the block shows 50 rows first. */
  showAll: string;
  /** "{0} more file is not listed here." and "{0} more files are not listed here." The turn changed more files than a message holds. */
  more: Plural;
  /** "Reading the changed files...": the first read of the turn's changes is on its way. */
  loading: string;
  /** "The changed files could not be read.": the read failed (it is tried again). */
  failed: string;
  /** The note in place of the block where OpenCode keeps no snapshots (F4). */
  snapshotsOff: string;
  /**
   * "Show in changed files": the link of a `write` row, and of an `edit` or `patch` row without a
   * diff of its own, to the file's row in the answer's list (`opencode.chat.revealChange`).
   */
  showInChanges: string;
  /** "Whole file" and "Compact diff": the button that switches a diff (`opencode.review.toggleWhole`). */
  wholeFile: string;
  compact: string;
  /** "Diff of {0}": the accessible name of a diff, {0} the path. */
  diff: string;
  /** "Loading the diff...". */
  diffLoading: string;
  /** Why a diff has no patch (`DiffReason`). */
  reasons: Record<DiffReason, string>;
  /** "{0} more line is not shown." and "{0} more lines are not shown.": the diff was cut at 5,000 lines or 1 MiB. */
  moreLines: Plural;
  /** "The last line is cut.": a line longer than 1 MiB. */
  cutLine: string;
  /** "added line {0}", "removed line {0}", "line {0}": each line of a diff for a screen reader. */
  addedLine: string;
  removedLine: string;
  contextLine: string;
  /** "No newline at end of file". */
  noNewline: string;
  /** "Open diff": the change in VS Code's diff editor (`opencode.review.openDiff`, SPEC-CHG-04). */
  openDiff: string;
  /** "Open all": the turn's changes in VS Code's multi-file diff editor (`opencode.review.openAll`). */
  openAll: string;
  /** "Binary file: no diff.": the tooltip of a disabled Open diff of a binary change. */
  binaryNoDiff: string;
  /** "The content before this change is not available.": the tooltip of a disabled Open diff (`noBefore`). */
  noBefore: string;
  /** "Accept": the change is reviewed and kept (`opencode.review.accept`, SPEC-CHG-05, FR-CHG-03). */
  accept?: string;
  /** "Discard": the change is taken back out of its file (`opencode.review.discard`, SPEC-CHG-05). */
  discard?: string;
  /**
   * "Use Revert to before this message": the tooltip of a disabled Discard (a binary change, one
   * without its content before the change; decision 10 of #16).
   */
  useRevert?: string;
  /** "Stop the agent first to discard.": the tooltip of Discard while the session or a subagent works. */
  stopToDiscard?: string;
  /**
   * The session's changes panel (SPEC-CHG-02 per session, #254). Never set (an older host): no
   * "Changes" button and no link from an answer's note.
   */
  panel?: ChangesPanelStrings;
  /**
   * The task result (SPEC-CHG-10, #235). Never set (an older host): no block, and the webview never
   * posts Accept all or Discard all.
   */
  task?: TaskResultStrings;
}

/** The texts of the task result (SPEC-CHG-10, FR-CHG-10, -11; #235). */
export interface TaskResultStrings {
  /** "Task result": the heading while the task's files are read (no count yet). */
  title: string;
  /** "Task result: {0}, {1} to review": the heading, {0} the files (`files`), {1} the unresolved. */
  heading: string;
  /** "Task result: {0}, reverted": the heading of a task a staged revert took back. */
  headingReverted: string;
  /** "{0} file changed" and "{0} files changed". */
  files: Plural;
  /** "No files changed.": a task whose turns changed no file. */
  none: string;
  /** "Accept all": every file of the task not reviewed yet (`opencode.review.acceptAll`). */
  acceptAll: string;
  /** "Discard all": every file of the task that can be discarded (`opencode.review.discardAll`). */
  discardAll: string;
  /**
   * "Changed after a subagent's result: Discard is not offered here. Use Revert to before this
   * message.": the note of the rows no diff lists (a root turn started by a subagent's result).
   */
  unlisted: string;
  /** "Open file": the file of such a row in an editor (`opencode.chat.openFile`). */
  openFile: string;
  /**
   * "Changed again after this task": the mark of a row whose path a root turn started by a
   * subagent's result changed after the task (#286). Never set (an older host): no mark.
   */
  changedAgain?: string;
  /**
   * "{0} changed again after this task. ...": the note under the rows when any is marked, {0} the
   * count of rows still open: Accept asks first, Accept all skips them, Discard takes out only the
   * task's changes (#286, review 1 M2, M4).
   */
  changedAgainNote?: Plural;
  /**
   * "Discard takes out only this task's changes; if they no longer apply, it asks first": the
   * tooltip of Discard on a marked row (#286, review 1 M4).
   */
  discardTaskOnly?: string;
  /**
   * "{0} files by subagents": after the heading's count, {0} the files a subagent changed (#303,
   * review 1 N2: the files, not the subagents, are counted). Never
   * set (an older host): no subagent's line either.
   */
  bySubagents?: Plural;
  /**
   * "at least {0} files changed": the heading's count of a task result whose counts are a lower
   * bound (`ViewTaskResult.atLeast`; #343, review 2 of #350, R2-N5). Never set (an older host): the
   * plain count.
   */
  filesAtLeast?: Plural;
  /** "At least {0} more files are not listed here. ...": the note under the rows then. */
  moreAtLeast?: Plural;
  /** "{0}: {1} file" and "{0}: {1} files": a subagent's line, {0} its name, {1} its files (#303). */
  subagentFiles?: Plural;
  /** "{0} (deleted)": a subagent's name once its session was deleted (#303). */
  subagentDeleted?: string;
  /** "Subagent": the name of a subagent that has none (#303). */
  subagent?: string;
  /** "main session": the root as a source of a row (#303). */
  mainSession?: string;
  /** "Changed by {0}": who changed a row's file, {0} the names joined by ", " (#303). */
  changedBy?: string;
  /** "Open": the subagent's chat, from its line (`opencode.review.openSubagent`, #303). */
  openSubagent?: string;
  /** "Open the chat of subagent {0}": the accessible name of that button (#303). */
  openSubagentLabel?: string;
  /**
   * "{0} more subagent" and "{0} more subagents": the source of a row whose file descendants changed
   * that are no source of the task (`ViewChangeSource.more`; review 1 of #303, M2).
   */
  moreSubagents?: Plural;
}

/** The texts of the session's changes panel (SPEC-CHG-02 per session, FR-CHG-01; #254). */
export interface ChangesPanelStrings {
  /** "Changes ({0})": the header button, {0} the distinct files of the loaded turns. */
  button: string;
  /** "Changes": the panel's heading and accessible name. */
  heading: string;
  /** "{0} file" and "{0} files": the files of a group. */
  files: Plural;
  /** "{0} of {1} reviewed": the reviewed files of a group (accepted or discarded). */
  reviewed: string;
  /** "Reverted": a group a staged revert took back. */
  reverted: string;
  /** "Running": a group whose turn still runs. */
  running: string;
  /** "No changes in the loaded messages.": the panel without a group. */
  empty: string;
  /** "Reading the changes...": the panel's first answer is on its way. */
  loading: string;
  /** "Load earlier messages": the next older page of the history (SPEC-API-10). */
  loadEarlier: string;
  /** "Loading earlier messages...". */
  loadingEarlier: string;
  /** "Show 1 more file" and "Show the next {0} files": the next page of a group of more than 1,000 files. */
  next: Plural;
  /** "Show the previous {0} files". */
  previous: string;
  /** "Files {0} to {1} of {2}": the rows of a group's page. */
  range: string;
  /** "Show in Changes": the link of an answer's note to the panel, at the answer's group. */
  showInPanel: string;
  /** "Message without text": the title of a group whose message has no text (attachments only). */
  untitled: string;
  /** "Open all: {0}": the accessible name of a group's Open all, {0} its title. */
  openAllOf: string;
  /**
   * "These changes did not fit beside the other open groups. Close some of them, then open this one
   * again.": an open group the review manager's cache let go after this query read it.
   */
  evicted: string;
  /** "Too many files are open in this panel. Close some groups to see this one.": past the bound. */
  tooMany: string;
}

/** The texts of the revert (SPEC-CHG-07, FR-CHG-04, -05, -20). */
export interface RevertStrings {
  /** "Revert to before this message": the icon button's accessible name and tooltip. */
  button: string;
  /** "Stop the agent first to revert.": the tooltip while the session or a subagent works. */
  busy: string;
  /** "Reverted to before a message. The later messages are dimmed.": the banner. */
  banner: string;
  /** "Sending a message makes the revert final.": the banner, while no message is held. */
  final: string;
  /** "Sending the held messages makes the revert final.": the banner while messages are held. */
  heldFinal: string;
  /** "Undo revert": the banner's button. */
  undo: string;
  /** "{0}, reverted": the heading of a reverted message for screen readers ({0}: "You", "OpenCode"). */
  reverted: string;
}

/** The texts of the slash commands (SPEC-CHAT-08). */
export interface SlashStrings {
  /** "Commands": the accessible name of the popup's list. */
  list: string;
  /** "Slash Commands": the `/` button's accessible name and tooltip. */
  button: string;
  /** "Chat": the heading of the extension's own commands (`/new`, `/compact`, `/models`, `/agents`). */
  client: string;
  /** "OpenCode": the heading of OpenCode's commands. */
  opencode: string;
}

/** A command of the slash command list (SPEC-CHAT-08), as the host sends it. */
export interface ViewSlashCommand {
  /** Without the slash: one word without hidden characters, at most `MAX_LISTED_COMMAND_NAME`. */
  name: string;
  /** What it does; of OpenCode's commands their description, escaped and cut by the host. */
  description?: string;
  /** `client`: one of the extension's own; `opencode`: one of OpenCode's (`GET /api/command`). */
  source: 'client' | 'opencode';
}

/**
 * The list names OpenCode's commands up to this long: the token being typed is at most
 * `MAX_QUERY_LENGTH` (256, webview/input/completion.ts), so a longer one is never completed. The host
 * still runs one typed or pasted whole (SPEC-CHAT-08).
 */
export const MAX_LISTED_COMMAND_NAME = 256;

/** The texts of the metrics (SPEC-CHAT-14, -15). `{0}` and on are filled in by the webview. */
export interface MetricsStrings {
  /** "at {0}": how a screen reader reads a clock time ("at 09:41"); the visible text is "09:41". */
  at: string;
  /** "on {0}": the date a screen reader reads before a time that is not today ("on Dec 5, 2026"); the visible text shows the time only. */
  on: string;
  /** "{0} min {1} s": a duration from one minute, and "{0} h {1} min": from one hour. */
  minutesSeconds: string;
  hoursMinutes: string;
  /** "{0} %": a share of the context window. */
  percent: string;
  /** "{0} token" and "{0} tokens": the tokens of the session, {0} the count ("12.6k"). */
  tokens: Plural;
  /** "context {0}": the context fill ("context 34 %"), and "context n/a" while the limit is unknown. */
  context: string;
  contextUnknown: string;
  /** "Session usage": the accessible name of the usage indicator. */
  usage: string;
  /** "This session": its own part of the usage, in the split of the tree total (#302). */
  thisSession: string;
  /** "Subagents ({0})": the subagents' part of the usage, {0} their count. Never set: no split is shown. */
  subagents?: string;
  /** The labels of the token kinds and of the cost in a breakdown. */
  input: string;
  output: string;
  reasoning: string;
  cacheRead: string;
  cacheWrite: string;
  cost: string;
  /** "{0} of {1} tokens": the context used and the context window of the model. */
  contextOf: string;
  /** "{0} in" and "{0} out": no longer shown since issue 203 (the details panel lists the token kinds); still sent for an older webview. */
  tokensIn: string;
  tokensOut: string;
  /** "Answer metrics": the accessible name of the footer and its toggle. */
  footer: string;
  /** "Model" and "Models": the model or models of an answer (switched in the middle of a turn). */
  model: string;
  models: string;
  /** "Time to first output" and "Total response time". */
  firstOutput: string;
  totalTime: string;
  /** "{0} answer step" and "{0} answer steps": how many steps the answer took. */
  steps: Plural;
}

/** The texts of a review card (SPEC-CHG-09, #358). */
export interface ReviewCardStrings {
  /** "Review needed: {0}": the card's name and its announcement, `{0}` the tool and its first file. */
  name: string;
  /** The heading next to the tool: "Review this change". */
  heading: string;
  /** "{0} file" / "{0} files": the count in the heading. */
  fileCount: Plural;
  /** The label of the file list. */
  files: string;
  /** "and {0} more" after the files. */
  more: string;
  /** "This file has unsaved changes in the editor." (FR-CHG-07, the hold note). */
  unsaved: string;
  /** "This file changed since the agent proposed this edit." (the data-loss guard), on its row. */
  changedFile: string;
  /** "Accepting overwrites your change." / "… your changes.": after the guard's text. */
  changed: Plural;
  /** "This file cannot be checked for changes of yours." (the data-loss guard), on its row. */
  unknownFile: string;
  /**
   * "{0} file cannot be checked for changes of yours. Accepting may overwrite them." / "{0} files
   * …": files the guard cannot check (outside the workspace, a link, unreadable, not read yet).
   */
  unknown: Plural;
  /** "Moved from {0}": the path a moved file leaves (Accept deletes it). */
  movedFrom: string;
  /** "This file is not UTF-8: accepting replaces bytes this card cannot show." */
  lossy: string;
  /** "Its diff is too large to show here. Open diff shows it.": a file whose diff box is cut. */
  cut: string;
  /** "This change cannot be shown." */
  missing: string;
  /** "Checking whether this agent may edit files...": Accept waits (the race, F5). */
  checking: string;
  /** "This edit could not be checked against the agent’s rules: only Reject is possible." */
  checkFailed: string;
  /** "Checking the files of this change...": the guard's first read is on its way; Accept waits. */
  reading: string;
  /** "Its input is not available.": with `missing`, when the store has no input of the call. */
  missingInput: string;
  /** "Open diff" of a file's row (SPEC-CHG-04). */
  openDiff: string;
  /** "Open diff of {0}": its accessible name. */
  openDiffOf: string;
  accept: string;
  /** "Reject...": opens the reject step. */
  reject: string;
  /** "Reject this change". */
  rejectHeading: string;
  /** "Reject this change and {0} other request of this step" / "… requests …" (SPEC-PERM-08). */
  rejectHeadingStep: Plural;
  /** "Feedback for the agent (optional)". */
  feedback: string;
  /** "The agent gets your feedback and goes on." */
  rejectHint: string;
  /** The reject step's button: "Reject". */
  rejectSend: string;
  cancel: string;
  /** "{0} file is not shown in full." / "{0} files are not shown in full." */
  unshown: Plural;
  /** "Accept anyway?" */
  acceptAnyway: string;
  /** The confirmation's button: "Accept anyway". */
  acceptConfirmed: string;
  /** "Your feedback: {0}": a rejected call's row, with the feedback the user gave. */
  feedbackNote: string;
}

/** The texts of a permission card (SPEC-PERM-02, -08). `{0}` is filled in by the webview. */
export interface PermissionStrings {
  /** "from subagent {0}" (SPEC-SUB-03). */
  fromSubagent: string;
  /**
   * "from subagent {0} (under {1})": a subagent of a subagent (#304), {1} the names between the
   * chat's session and it. Optional: a host that sends none shows `fromSubagent`.
   */
  fromSubagentUnder?: string;
  /**
   * "Open the chat of subagent {0}": the tooltip of the link on a subagent's card (#304). The link
   * shows only where the host sends it.
   */
  openSubagent?: string;
  /** The label of the list of targets: what the tool asks for. */
  targets: string;
  /** "Runs": the label of the whole commands of a shell card (#138). */
  commands: string;
  /**
   * "OpenCode asks only about: {0}. Also runs: {1}", {0} the parts of a command OpenCode asks
   * about, {1} those it does not (#138). Says it in words, not by the underline.
   */
  alsoRuns: string;
  /** "OpenCode asks about no part of it. It runs: {0}": nothing of the command is asked about. */
  alsoRunsOnly: string;
  /** "Also has: {0}": the keys of the input OpenCode's shell tool does not have, `key=value`. */
  otherInput: string;
  /**
   * "Full command not available. It may run more than OpenCode asks about: {0}", {0} the
   * request's resources.
   */
  commandMissing: string;
  /** "Long command: {0} more character is not shown." and "... {0} more characters are not shown.": a command cut after 4000. */
  commandCut: Plural;
  /** "In folder: {0}": the working directory a shell call names. */
  workdir: string;
  /** "runs more than OpenCode asks about": added to the name of such a shell card. */
  nameAlso: string;
  /** "full command not available": added to the name of such a shell card. */
  nameMissing: string;
  /** "Commands that run more than OpenCode asks about: {0}", on a card of several (#138). */
  commandsAlso: string;
  /** "Commands not available in full: {0}", on a card of several (#138). */
  commandsMissing: string;
  /** "Saved for the project as:": the label of the patterns of "Save for this project". */
  patterns: string;
  /** The label of the patterns of "Allow for this session", where Save is not offered (#86). */
  sessionPatterns: string;
  /** The label of the patterns where both "Allow for this session" and Save are offered (#86). */
  bothPatterns: string;
  allowOnce: string;
  /** "Allow for this session": `once`, and a grant of the patterns for the session (#86). */
  allowForSession: string;
  /** "Allow for this session ({0} patterns)": its label with more than one pattern. */
  allowForSessionCount: string;
  /** Its tooltip: what the grant covers, and for how long. */
  sessionTooltip: string;
  /** The visible hint of "Allow for this session": for how long, and who still asks. */
  sessionHint: string;
  /**
   * The hint on a subagent's card (#145): the grant is of the subagent's own session, `{0}` its
   * name; its parent and other sessions still ask.
   */
  sessionHintSubagent: string;
  /** Added to the hint where a shell pattern ends in ` *`: the command with any arguments. */
  sessionArguments: string;
  /**
   * The warning of a pattern that covers every request of the tool (`*`, owner decision 5 of #14):
   * "The pattern {0} allows every {1} request of this session", {0} the patterns, {1} the tool.
   */
  broad: string;
  /** The same for several patterns: "The patterns {0} allow every {1} request of this session". */
  broadSeveral: string;
  /** Allow for this session from the Command Palette on a card that does not offer it. */
  sessionNotOffered: string;
  /** "Allowed for this session: {0}": the note of a tool call a grant allowed, {0} its target. */
  allowedForSession: string;
  /** "Allow all ({0})": `once` to every request of a card of several requests (#98). */
  allowAll: string;
  /** "{0} requests: {1}", {1} the tool: what a card of several requests is about (#98). */
  group: string;
  /** "{0} requests": the count in the heading of a card of several requests (#98). */
  requestCount: string;
  /** "and {0} more": the last line of a list of targets or patterns that is cut (#98). */
  more: string;
  /** A deny of a step of more than {0} (`MAX_STEP`) requests: it cannot go at once (#98). */
  stepTooLarge: string;
  /** "Save for this project": `always`. */
  allowAndSave: string;
  /** The tooltip of "Save for this project": OpenCode saves the patterns for the whole project. */
  saveTooltip: string;
  /** "Deny...": the last button of the card's row; it opens the deny step in the card (#135). */
  deny: string;
  /** The heading of the deny step of a card of one request: "Deny this request". */
  denyHeading: string;
  /** The same of a card of several requests: "Deny these {0} requests". */
  denyHeadingCard: string;
  /**
   * The same where the step has pending requests on other cards too, which one `reject` denies
   * with it (SPEC-PERM-08): "Deny all {0} requests of this step", above their list.
   */
  denyHeadingStep: string;
  /** The label of the feedback field of the deny step. */
  feedback: string;
  /** Deny without feedback: the turn stops (decision 18). */
  denyAndStop: string;
  /** Deny with feedback: the agent gets it and goes on. */
  denySend: string;
  /** The hint below the feedback field while it is empty: "Without feedback the turn stops." */
  denyHintStop: string;
  /** The hint once feedback is typed: "The agent gets your feedback and goes on." */
  denyHintGoOn: string;
  /** The same two on the card of a subagent's request: the subagent's turn. */
  denyHintStopSubagent: string;
  denyHintGoOnSubagent: string;
  /** Allow and save from the Command Palette on a card that offers no Save. */
  saveNotOffered: string;
  /**
   * The confirmations of "Allow all" and Save on a card that does not show all it answers (issue
   * 135): "{0} commands are not shown." (a shell card), "{0} requests are not shown." (another
   * card), "{0} patterns are not shown." (Save), and on a card of one request "{0} targets are not
   * shown.", each with its form for one; then "Allow all anyway?" ("Allow anyway?" on a card of one
   * request) or "Save anyway?". Whole sentences, joined with a space.
   */
  unlistedCommands: Plural;
  unlistedRequests: Plural;
  unlistedPatterns: Plural;
  unlistedTargets: Plural;
  allowAnyway: string;
  allowOneAnyway: string;
  saveAnyway: string;
  /**
   * "Allow all {0}", "Save all {0}": the buttons of those confirmations on a card of several, with
   * the number of requests they answer.
   */
  allowAllConfirmed: string;
  saveAllConfirmed: string;
  /** Cancel of a step in the card: the deny step, the confirmations of "Allow all" and Save. */
  cancel: string;
  /**
   * An answer of the Command Palette (or a keybinding) on a card whose step is open, which the step
   * does not offer: "Finish or cancel the open step of this card first." (#135).
   */
  stepOpen: string;
  /** "Sending...": a reply is on its way. */
  sending: string;
  /** "{0}: {1}": a note said in the polite live region, {1} the tool call it is about. */
  noteAnnouncement: string;
  /**
   * The hint under the buttons of a card that offers Save for this project (SPEC-PERM-09, #173):
   * saved approvals apply to every session of the project. Optional, as `manageSaved`.
   */
  saveHint?: string;
  /**
   * "Manage saved approvals": the link in the save hint and in the confirmation of Save that opens
   * the list of saved approvals (`opencode.approvals.show`, SPEC-PERM-09). Optional: a host that
   * sends none has no such command, and the card shows neither the hint nor the link.
   */
  manageSaved?: string;
}

/** The texts of a form card (SPEC-PERM-05). `{0}` is filled in by the webview. */
export interface FormStrings {
  /** "Questions": the heading of the form of the `question` tool, whatever OpenCode titles it. */
  questions: string;
  /** "Submit": sends the answers. */
  submit: string;
  /** "Dismiss...": the last button of the card's row; it opens the dismiss step in the card (#135). */
  dismissOpen: string;
  /** The heading of the dismiss step of the `question` tool's card: "Dismiss these questions". */
  dismissHeading: string;
  /** The same of a form an MCP server asks for: "Dismiss this form". */
  dismissHeadingForm: string;
  /** Dismiss with a reason: the agent gets it and goes on. */
  dismiss: string;
  /** Dismiss without a reason: the turn stops (decision 19). */
  dismissAndStop: string;
  /** The label of the reason field of the dismiss step. */
  reason: string;
  /** The hint below the reason field while it is empty: "Without a reason the turn stops." */
  dismissHintStop: string;
  /** The hint once a reason is typed: "The agent gets your reason and goes on." */
  dismissHintGoOn: string;
  /** The same two on the card of a subagent's form: the subagent's turn. */
  dismissHintStopSubagent: string;
  dismissHintGoOnSubagent: string;
  /** "Own answer": the choice and the text field of a field that takes one (`custom`). */
  ownAnswer: string;
  /** "(required)" after the title of a required field. */
  required: string;
  /** Why an answer cannot go, shown at its field: a required field without an answer. */
  requiredError: string;
  /** Not a number. */
  numberError: string;
  /** Not a whole number. */
  integerError: string;
  /** "At least {0}." and "At most {0}.": outside the field's range. */
  minimumError: string;
  maximumError: string;
  /** "At least {0} character." / "At least {0} characters." and "At most {0} character." / "At most {0} characters.". */
  minLengthError: Plural;
  maxLengthError: Plural;
  /** "Choose at least {0}." and "Choose at most {0}.". */
  minItemsError: string;
  maxItemsError: string;
  /** "The answers are too long: {0} characters at most." */
  tooLong: string;
  /** A field of type `external`: it is answered outside the chat editor. */
  external: string;
  /** "Unanswered": a question of the history the user left empty. */
  unanswered: string;
  /** "Your answer": the label of the answer to a question in the history. */
  answer: string;
  /** "Question: {0}": a note said in the polite live region, {0} the note. */
  noteAnnouncement: string;
  /** Submit or Dismiss from the Command Palette on a permission card, or Allow or Deny on a form. */
  notOffered: string;
}

/**
 * The notes of SPEC-PERM-08, of unattended mode (SPEC-PERM-04) and of session grants (SPEC-PERM-02,
 * #86): `PermissionNote` of the store.
 */
export type ViewPermissionNote =
  | 'answered-elsewhere'
  | 'withdrawn'
  | 'saved-approval'
  | 'unattended'
  | 'session-grant'
  // A held edit (review mode "per change", #358): waiting for the user's review on its card, then
  // accepted or rejected there; or rejected by this window as its agent's rules deny it (#357).
  | 'review-waiting'
  | 'accepted'
  | 'rejected'
  | 'rejected-by-rules';

/** An agent of the agent picker (SPEC-CFG-07). */
export interface ViewAgent {
  /** What `POST .../agent` takes: the agent's ID, at most `MAX_AGENT_NAME_LENGTH` characters. */
  name: string;
  /** Its description, cut to 300 characters. */
  description?: string;
}

/**
 * The agents the agent picker offers (primary or all, not hidden; SPEC-CFG-07, #188): the host sends
 * it once per chat editor, in `init`, and whole in a `patch` when the catalog's agents change, so a
 * change of the session never carries it. `list` is at most `MAX_AGENTS` long; an empty list is an
 * empty picker (the catalog has not loaded, or OpenCode has no agent to offer).
 */
export interface ViewAgentList {
  list: ViewAgent[];
  /** How many more agents there are than `list` has; never set means none. */
  more?: number;
}

/** An agent name is at most this long (`MAX_NAME_LENGTH` of api/pickers.ts); the switch refuses more. */
export const MAX_AGENT_NAME_LENGTH = 256;

/**
 * A model as a switch names it (SPEC-CFG-07): its provider's ID and its own, each 1 to
 * `MAX_MODEL_ID_LENGTH` characters. The same model ID under two providers is two models (#191).
 */
export interface ModelKey {
  providerID: string;
  id: string;
}

/** A provider or model ID is at most this long (`MAX_NAME_LENGTH` of api/pickers.ts). */
export const MAX_MODEL_ID_LENGTH = 256;

/**
 * The key of a model: its provider and its ID. The same model ID under two providers is two models
 * (issue 191); the provider's ID is no longer than `MAX_MODEL_ID_LENGTH`, so the length in front keeps
 * two keys apart whatever the IDs hold.
 */
export const modelKey = (model: ModelKey): string =>
  `${String(model.providerID.length)}:${model.providerID}/${model.id}`;

/** A model of the model list in the page (SPEC-CFG-07, #204). */
export interface ViewModel extends ModelKey {
  /** The catalog's name, else its ID, at most 200 characters. */
  name: string;
  /** The provider's name, at most 200 characters: the group heading, and on every entry. */
  provider: string;
  /** "200K context · $3 in, $15 out per 1M tokens" where OpenCode gives them. */
  detail?: string;
}

/** A provider whose models cannot be used until the user logs in (SPEC-CFG-09). */
export interface ViewProviderLogin {
  providerID: string;
  name: string;
}

/**
 * The model list shows at most this many models that match the filter, then says how many more
 * match: typing narrows it. The host answers with at most this many (#218); `matched` says how
 * many match in all.
 */
export const MAX_SHOWN_MODELS = 500;

/** The filter of the model list is at most this long: the host drops a query with a longer one. */
export const MAX_MODEL_FILTER_LENGTH = 200;

/** One running subagent in the list of the "N agents" pill (issue 301). */
export interface ViewRunningAgent {
  /**
   * The subagent's session ID: the row's Open sends it back. The host never takes it as it is: it
   * must be a descendant of the chat's session in its own store (`opencode.subagent.open`).
   */
  id: string;
  /**
   * Its agent (the call's `agent`, else the session's own), cut to `AGENT_ROW_NAME_LENGTH` with the
   * bidi controls shown as escapes: outside text, drawn as a text node. Never set means none known.
   */
  agent?: string;
  /**
   * Its task: the call's `description` where the parent's messages are loaded, else the session's
   * title; cut to `AGENT_ROW_TASK_LENGTH`, escaped like `agent`. Never set means none known.
   */
  task?: string;
  /** `waiting`: it waits for a permission, an answer or a review; else `working`. */
  status: 'working' | 'waiting';
  /** How deep it is below the chat's session, 1 to `MAX_AGENT_LEVEL` (a deeper one shows as the last). */
  level: number;
  /** When its run began (epoch ms): the page counts the running time up from it. Never set means unknown. */
  since?: number;
}

/** The running subagents of a chat's session (issue 301). */
export interface ViewRunningAgents {
  /** At most `MAX_AGENT_ROWS`, in tree order. */
  rows: ViewRunningAgent[];
  /** How many more run than `rows` holds; never set means none. */
  more?: number;
  /** How many of all of them wait for the user (also those past `rows`); never set means none. */
  waiting?: number;
}

/** The session as the header shows it (SPEC-CHAT-02). */
export interface ViewSession {
  id: string;
  /** The title, or "Untitled session". */
  title: string;
  /** The folder name, in multi-root workspaces only (SPEC-INST-12). */
  folder?: string;
  status: DisplayStatus;
  /** The status in words. */
  statusText: string;
  /** The codicon of the status as in the Sessions view (SPEC-SES-01), with `~spin` while working. */
  icon: string;
  /**
   * The model the session uses (its ID), shown in the header and switched by the model picker
   * (SPEC-CFG-07): the session's selection, else the model of its latest answer. Never set means
   * unknown.
   */
  model?: string;
  /** The agent the session uses (`build`, `plan`, ...), from the same sources as `model`. */
  agent?: string;
  /**
   * The provider of the model as it reads (SPEC-CFG-07): the catalog's name of its provider, for
   * example "Anthropic". Never set means unknown (the model is not in the catalog): the header and
   * the tooltip name the model alone.
   */
  provider?: string;
  /**
   * How the model reads (SPEC-CFG-07): the catalog's name of `model`, else its ID, and its variant in
   * brackets unless it is `default`. Never set means `model` is shown as it is.
   */
  modelLabel?: string;
  /**
   * The session offers the model and agent pickers (SPEC-CFG-07): a known session of a host with
   * the pickers that is no subagent's. The agents the picker lists are not part of the session: they
   * come in `InitMessage.agents` and `PatchMessage.agents` (#188). Never set means no pickers.
   */
  agentPicker?: true;
  /** `known`: in the store; `deleted`: gone (SPEC-CHAT-01); `loading`: not known yet. */
  presence: 'known' | 'deleted' | 'loading';
  /**
   * The session itself works (server status `busy` or `retry`): Queue stands in place of Send,
   * Stop is at the right end of the toolbar, and Retry waits (SPEC-CHAT-05, -07). Never set means
   * idle.
   */
  busy?: true;
  /**
   * How many of its subagent sessions work (server status `busy` or `retry`), at any depth. While
   * only they work, Send stays, the activity row says so, and Stop is at the right end of the
   * toolbar as always (SPEC-CHAT-07, issue 219). Never set means 0.
   */
  subagents?: number;
  /**
   * The running subagents the pill's list shows (issue 301): the same ones `subagents` counts, in
   * the order of the tree (a subagent, then those below it), at most `MAX_AGENT_ROWS` rows, the rest
   * counted. Never set means none work.
   */
  runningAgents?: ViewRunningAgents;
  /**
   * The session is interrupted (SPEC-INST-07) and a main session: the notice offers Continue. A
   * subagent's notice has no Continue: its parent is continued. Never set means false.
   */
  continuable?: true;
  /**
   * A Stop is under way, until its watch and re-check are over: every Stop says "Stopping..." and
   * does nothing (SPEC-CHAT-07). Never set means no Stop is under way.
   */
  stopping?: true;
  /**
   * The session compacts (`session.compaction.started` until it ends, by Compact, the TUI or
   * OpenCode itself): the activity row says "Compacting..." (SPEC-SES-02). Never set means no.
   */
  compacting?: true;
  /**
   * How the last compaction of the running or last execution went, once it is over (`ended` or
   * `failed`); the announcer says it when `compacting` ends (SPEC-SES-02). Absent before one.
   */
  compaction?: 'ended' | 'failed';
  /** OpenCode retries a failed request by itself (SPEC-CHAT-16). */
  retry?: ViewRetry;
  /**
   * Permission requests and forms the session or one of its subagents waits for, oldest first: a
   * card per permission request (SPEC-PERM-02) and per form or set of questions (SPEC-PERM-05).
   */
  pending?: ViewPending[];
  /**
   * The messages waiting in the session's inbox (SPEC-CHAT-05, -07), oldest first: the user's, sent
   * while the session worked, from here or another client. At most `QUEUE_LIST_LENGTH`; never set
   * means none.
   */
  queue?: ViewQueued[];
  /** How many queued messages there are beyond `queue`; never set means none. */
  moreQueued?: number;
  /**
   * The queued messages are held (SPEC-CHAT-07): the session itself is idle (after a Stop), or a
   * Stop is under way. A message sent now would release them first, so the user chooses
   * (decision 2.1 of #15). Never set means they go on their own after the running turn.
   */
  held?: true;
  /**
   * The approval mode of the session (SPEC-PERM-01, -04): the picker in the input toolbar shows
   * it, and `unattended` the badge in the header. Never set (a session not known yet, or a host
   * without approval modes) means no picker and no badge.
   */
  approval?: ViewApprovalMode;
  /**
   * The review mode of the session (SPEC-CHG-11, FR-CHG-12): the picker in the input toolbar shows
   * it. Never set (a session not known yet, or a host without review modes) means no picker.
   */
  review?: ViewReviewMode;
  /**
   * Saved approvals of the session's project that allow edits, while the session is in review mode
   * "per change" (SPEC-PERM-06, #360): the header's warning line, with Show and Remove. Never set:
   * no warning.
   */
  savedEdits?: ViewSavedEdits;
  /**
   * How many session grants (patterns, as the list of `opencode.approvals.show` counts them) the
   * session and its subagent sessions have (SPEC-PERM-09, #177): the toolbar's button shows it.
   * Never set means 0: no button.
   */
  grants?: number;
  /**
   * What the session used so far, for the usage indicator in the input toolbar (SPEC-CHAT-14).
   * Never set means nothing to show: no answer yet.
   */
  usage?: ViewUsage;
  /**
   * A staged revert (SPEC-CHG-07): the messages from `messageID` on are reverted, shown dimmed,
   * and the banner offers "Undo revert" until the next message makes it final. From
   * `Session.Info.revert` and the `session.revert.*` events, so also after a reload and for a
   * revert made by another client. Never set means none.
   */
  revert?: ViewRevert;
  /**
   * The session is a subagent's (SPEC-SUB-06, #299): the header says "Subagent <agent> of <parent>",
   * and the input box is locked while it works. Never set: a main session.
   */
  parent?: ViewParent;
  /**
   * The distinct files the turns of the loaded history changed (SPEC-CHG-02 per session, #254):
   * the header's "Changes (n)". From a turn's list where it was read, else from its steps' files; a
   * file changed in 5 turns counts once. Never set means 0: no button.
   */
  changes?: number;
  /**
   * The session's latest todo list (SPEC-CHAT-13, FR-CHAT-16.1, #392): of its newest completed
   * `todowrite` call before a staged revert, else of one the host found in older pages. The line
   * under the header shows it while it has an item. Never set means none: no line.
   */
  todo?: ViewTodo;
}

/** The status of a todo item (SPEC-CHAT-13); one OpenCode does not name shows as `pending`. */
export type ViewTodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';

/** One item of a todo list: its text, cut to `TODO_TEXT_LENGTH`, bidi controls as escapes. */
export interface ViewTodoItem {
  content: string;
  status: ViewTodoStatus;
}

/** At most this many items of a todo list are sent; the rest are counted (`ViewTodo.more`). */
export const MAX_TODO_ITEMS = 500;

/** A todo item's text is cut to this many characters (UTF-16 units, the last one "…"). */
export const TODO_TEXT_LENGTH = 1000;

/** At most this many changed items of a `todowrite` call are sent (`ViewTodoChanges.more`). */
export const MAX_TODO_CHANGES = 50;

/**
 * A session's latest todo list (SPEC-CHAT-13): what the line under the header shows. `total` and
 * `counts` are over the whole list, `items` are its first `MAX_TODO_ITEMS`.
 */
export interface ViewTodo {
  /** The message and the call it comes from: another call is another update (the announcement). */
  message: string;
  call: string;
  /** Found by the host in older pages than the loaded history: no update seen live. */
  found?: true;
  /**
   * The call ended after the chat editor opened: an update the page announces ("Todo list updated:
   * 3 of 7 done"). Never set: written before (the history, a read-back), not announced.
   */
  live?: true;
  items: ViewTodoItem[];
  /** How many more items the list has than `items`; never set means none. */
  more?: number;
  total: number;
  counts: Record<ViewTodoStatus, number>;
  /** The text of the first item in progress (cut as the items are); never set means none. */
  current?: string;
}

/** An item a `todowrite` call added or removed, or whose status it changed (SPEC-CHAT-13). */
export interface ViewTodoChange {
  change: 'added' | 'removed' | 'changed';
  content: string;
  /** Its status after the call; for a removed item its last one. */
  status: ViewTodoStatus;
  /** With `status`: the status before the call. */
  before?: ViewTodoStatus;
}

/**
 * What a completed `todowrite` call changed against the session's list before it (SPEC-CHAT-13):
 * items match by their text, in order; an item whose text changed is removed plus added.
 */
export interface ViewTodoChanges {
  items: ViewTodoChange[];
  /** How many more changes there are than `items`; never set means none. */
  more?: number;
}

/**
 * What the header of a subagent's chat editor shows (SPEC-SUB-06, FR-SUB-03, #299). The host reads
 * the names from the store; `openParent` takes the parent from the store too, never from here.
 */
export interface ViewParent {
  /** The subagent's name: its agent, else its title, else its ID; cut to `PARENT_NAME_LENGTH`. */
  agent: string;
  /**
   * The names of the chain from the main session to the parent, the parent last, at most
   * `PARENT_CHAIN_NAMES`; each cut to `PARENT_NAME_LENGTH`. Empty when the parent is `deleted`.
   * The parent is the link; the names before it are plain text.
   */
  chain: string[];
  /** Ancestors between the first name and the rest are left out: the header shows "…". Never set means none. */
  more?: true;
  /** The parent is gone (not in the store): "(deleted)", no link. Never set means it is there. */
  deleted?: true;
}

/** A staged revert (SPEC-CHG-07). */
export interface ViewRevert {
  /**
   * The boundary: this message and every later one are reverted (OpenCode's IDs ascend). A user
   * message, or an assistant message for a revert another client made to part of an answer.
   */
  messageID: string;
}

/** Tokens by kind (SPEC-CHAT-14, -15). */
export interface ViewTokens {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Tokens by kind and the cost of one part of a session tree (`ViewUsage.split`). */
export interface ViewUsagePart {
  tokens: ViewTokens;
  /** In US dollars. */
  cost: number;
}

/**
 * What the session and its subagents used (SPEC-CHAT-14, FR-CHAT-08): the totals as OpenCode
 * reports them (`Session.tokens`, `Session.cost`) of the session plus those of every subagent
 * session below it, at any depth. A subagent's chat editor shows its own subtree.
 */
export interface ViewUsage {
  /** The tree total by token kind. */
  tokens: ViewTokens;
  /** The tree total, in US dollars. */
  cost: number;
  /**
   * The total split into the session's own part and its subagents' part (`count`: how many
   * subagent sessions, at any depth). Never set means no subagents: the tooltip has no "Subagents"
   * line.
   */
  split?: { own: ViewUsagePart; subagents: ViewUsagePart & { count: number } };
  /**
   * The context fill: the tokens of the session's latest answer step that has any, and the
   * context window of its model; `limit` unknown while the catalog does not list the model. Never
   * set means no answer step with tokens yet.
   */
  context?: { used: number; limit?: number };
}

/** A retry OpenCode scheduled (`session.retry.scheduled`). */
export interface ViewRetry {
  /** The number of the attempt that comes next. */
  attempt: number;
  /**
   * How long until it starts (ms), as the host computed it when it sent the view (the server runs on
   * the host's machine): the webview counts down from when it got it, whatever its own clock says.
   */
  remainingMs: number;
}

/** A permission request, or a form (the questions of the `question` tool), that waits for the user. */
export interface ViewPending {
  /** The request, or the first request of a card of several (#98), or the form. */
  id: string;
  kind: 'permission' | 'question' | 'review';
  /**
   * What it is about, cut to 200 characters: the action and its resources (of all the requests of
   * the card); of a form its title, of the questions of the `question` tool the first question.
   * The name of a card of one request and its announcement.
   */
  text: string;
  /**
   * A permission request: the key of its card, which stays while requests of the card come and go
   * (its session, step and action, #98); the webview keys the card with it. Never set means `id`.
   */
  key?: string;
  /**
   * A card of several requests (#98): the other pending requests of the same session, step and
   * action, oldest first, at most `MAX_STEP` with `id`. "Allow all" replies `once` to each. Never
   * set means one request.
   */
  group?: string[];
  /** A permission request: the tool or action that asks (`shell`, `read`, ...). */
  action?: string;
  /**
   * What the requests of the card ask for (`resources`: commands, paths, URLs), in order: the
   * first 200 (#98).
   */
  targets?: string[];
  /** How many targets there are after `targets` ("and 4800 more"); never set means none. */
  moreTargets?: number;
  /**
   * A shell card (SPEC-PERM-02, #138): the whole command of each of its requests, in order, the
   * first 200; the card shows them in place of `targets`. Never set means not a shell card.
   */
  commands?: ViewCommand[];
  /** How many commands there are after `commands`; never set means none. */
  moreCommands?: number;
  /**
   * Of all the requests of a shell card, also those after the first 200: how many run more than
   * OpenCode asks about (`ViewCommandPart` `also`), and how many commands are not available.
   * Never set means none.
   */
  commandsAlso?: number;
  commandsMissing?: number;
  /**
   * How many requests of the card it does not show in full (issue 135): of a shell card those after
   * the first 200 commands, of another card those with a target after the first 200 targets.
   * "Allow all" and Save confirm them in the card first; "Allow for this session" is not offered.
   * Never set means none.
   */
  unlisted?: number;
  /**
   * "Save for this project" is offered (not for edits, not for `*`, SPEC-PERM-02; on a shell card
   * not when a command runs more than OpenCode asks about or is not available, #138): on a card of
   * several requests only if every one of them offers it.
   */
  canSave?: true;
  /**
   * "Allow for this session" is offered (SPEC-PERM-02, #86): on a card of several requests only if
   * every one of them offers it, and only where `patterns` lists every pattern it grants, in full,
   * and the card shows every request (no `unlisted`, issue 135).
   */
  canGrant?: true;
  /**
   * The exact patterns "Allow for this session" grants and "Save for this project" saves (`save`,
   * for a grant `resources` where `save` is empty), when one of them is offered; on a card of
   * several requests those of all of them, each once; the first 200 (with `canGrant` all of them).
   */
  patterns?: string[];
  /** How many patterns there are after `patterns`; never set means none. */
  morePatterns?: number;
  /**
   * With `canGrant`: the patterns that cover every request of the tool (`*`, wildcards and blanks
   * only): the card warns with them (owner decision 5 of #14). Never set means none.
   */
  broad?: string[];
  /** The subagent that asks, when it is not the session itself (SPEC-SUB-03). */
  subagent?: string;
  /**
   * With `subagent`, when the subagent is a subagent's (depth 2 or more): the names of the sessions
   * between the chat's session and the subagent, the one nearest the chat's session first, at most
   * `PARENT_CHAIN_NAMES`; each cut to `PARENT_NAME_LENGTH`. "from subagent general (under explore)".
   * Never set means the subagent is a direct child of the chat's session (#304).
   */
  under?: string[];
  /** Ancestors between the first name of `under` and the rest are left out ("…"). Never set means none. */
  underMore?: true;
  /**
   * The other pending requests of the same step that are not on this card (another tool, SPEC-
   * PERM-08): a deny rejects them too. The confirmation names them and sends their IDs. Never set
   * means the card has the whole step.
   */
  step?: ViewStepRequest[];
  /** A reply to a request of the card, or the answer to the form, is on its way: the card waits. */
  sending?: true;
  /**
   * A form: the questions of the `question` tool (`metadata.kind` `question`), headed "Questions"
   * whatever OpenCode titles them. Never set means another form (MCP elicitation).
   */
  questions?: true;
  /** A form: its fields in order, the first `MAX_FORM_FIELDS` (SPEC-PERM-05). */
  fields?: ViewFormField[];
  /** How many fields there are after `fields`; never set means none. */
  moreFields?: number;
  /**
   * A review card (`kind` `review`, review mode "per change", SPEC-CHG-09, #358): one held edit
   * request, never grouped (one decision per call, SPEC-PERM-06). Its `step` names the other pending
   * requests of the step that a reject rejects too.
   */
  review?: ViewReview;
}

/**
 * What a review card shows of a held edit (SPEC-CHG-09, #358), as `reviewListingOf` of
 * permissions/held.ts decides it: the tool, the first `REVIEW_LIST_LENGTH` files of the call, each
 * with its counts (its diff comes on request: `DiffQueryMessage.held`), how many files follow, and
 * how many the card does not show in full. Paths are untrusted text.
 */
export interface ViewReview {
  /** The tool of the call: `edit`, `write` or `patch`. */
  tool: string;
  /** The first files of the call, in its order. Empty with `missing`. */
  files: ViewReviewFile[];
  /** How many files follow `files` ("and N more"); never set means none. */
  moreFiles?: number;
  /**
   * How many files the card does not show in full (those after `files`, a cut diff, a cut path);
   * with `missing` 1. Accept asks first ("N files are not shown in full. Accept anyway?"), and the
   * host refuses Accept without that confirmation. Never set means none.
   */
  unshown?: number;
  /**
   * The request carries no change (an `edit` whose `oldString` is missing or found twice): "This
   * change cannot be shown"; `input` holds the call's input where the store has it.
   */
  missing?: true;
  /** With `missing`: the call's input (`filePath`, `oldString`, `newString`, ...), each cut. */
  input?: { key: string; value: string }[];
  /**
   * How many files changed since the agent proposed the edit (the data-loss guard): Accept says
   * "This file changed since the agent proposed this edit. Accepting overwrites your change." and
   * asks first; the host checks again and refuses Accept without that confirmation. Never set
   * means none known.
   */
  changed?: number;
  /**
   * How many files the guard cannot check (outside the workspace folders, a link, unreadable, read
   * for the first time after a reload, after the first 1000): Accept asks first, as for `changed`.
   * Never set means none.
   */
  unknown?: number;
  /**
   * The indexes (in the call's files) of the files that changed, cannot be checked or are not
   * UTF-8 as read, ascending: the confirmation of Accept sends exactly these
   * (`CommandMessage.overwrite`), and the host refuses Accept when its fresh read finds another.
   * Never set means none.
   */
  overwrite?: number[];
  /**
   * Its agent's rules are still being checked (the race, F5 of #18): the card says so, Accept waits
   * and the host refuses it; Reject stays possible. Never set means checked.
   */
  checking?: true;
  /**
   * With `checking`: the check keeps failing or cannot pass as things are (#357): the card says
   * only Reject goes, and the host refuses Accept.
   */
  checkFailed?: true;
  /**
   * With `checking`: the data-loss guard's first read of the files is on its way (no rule check
   * waits): the card says so and Accept waits until the card says what it found.
   */
  reading?: true;
}

/** A file of a review card. */
export interface ViewReviewFile {
  /** The path, relative to the session's folder where it is inside it, cut to `REVIEW_PATH_LENGTH`. */
  path: string;
  kind: ViewChangeKind;
  added: number;
  removed: number;
  /** The card does not show its diff in full (cut, or none to show). */
  cut?: true;
  /** An editor has unsaved changes to it: "This file has unsaved changes in the editor." */
  unsaved?: true;
  /** It changed since the agent proposed the edit (the data-loss guard). */
  changed?: true;
  /** The guard cannot check it (outside the workspace folders, a link, unreadable, no first read). */
  unknown?: true;
  /** A move: the path it leaves, as shown (relative to the session's folder), cut like `path`. */
  from?: string;
  /** It is not UTF-8: Accept replaces bytes the card cannot show (not shown in full). */
  lossy?: true;
}
/**
 * The whole command of a shell request (SPEC-PERM-02, #138), from its tool call's input: OpenCode's
 * `resources` leave parts of it out (`cd`, `export X=1;`). Untrusted text: the webview shows
 * control and format characters as escapes.
 */
export interface ViewCommand {
  /**
   * The command in pieces (`commandParts` of permissions/command.ts), cut after 4000 characters.
   * Never set: the command is not available (its input is still streaming, the tool call is not in
   * the store, as for a subagent's request, or the call is not one of the shell tool); the card
   * says so and shows `resources`.
   */
  parts?: ViewCommandPart[];
  /** How many characters of the command are cut off; never set means none. */
  more?: number;
  /**
   * With `parts`, of the whole command, also what is cut off: the parts that run besides what
   * OpenCode asks about (`also`) and those it asks about (`asked`), the first 50, each cut after
   * 400 characters, and how many more there are. The card's warning names them: it never depends
   * on what of the command is shown. Never set means none.
   */
  also?: string[];
  moreAlso?: number;
  asked?: string[];
  moreAsked?: number;
  /**
   * The keys of the input OpenCode's shell tool does not have, as `key=value` (the value as JSON
   * unless it is text), the first 20, each cut after 200 characters: the card names them.
   */
  other?: string[];
  moreOther?: number;
  /** The folder the call names (`workdir`), as text, cut after 4000; `cwd` is in `other`. */
  workdir?: string;
  /** Without `parts`: what OpenCode asks about (`resources`), the first 200, each cut. */
  resources?: string[];
  /** How many resources there are after `resources`; never set means none. */
  moreResources?: number;
}

/**
 * A piece of a command: `asked` what OpenCode asks about, `also` what runs besides without being
 * asked about; without a kind the blanks and operators between commands.
 */
export interface ViewCommandPart {
  text: string;
  kind?: 'asked' | 'also';
}

/** A choice of a form field (SPEC-PERM-05): `value` is what the answer sends, `label` what shows. */
export interface ViewFormOption {
  value: string;
  label: string;
  description?: string;
}

/** A condition of a field (`when`): the answer of the field `key` is (`eq`) or is not (`neq`) `value`. */
export interface ViewFormWhen {
  key: string;
  op: 'eq' | 'neq';
  value: string | number | boolean;
}

/** What every field but `external` has. */
interface ViewFormFieldBase {
  /** The key of its answer (`q0`, `q1`, ... for questions). */
  key: string;
  /** Its label: of a question, the question's header. */
  title?: string;
  /** What it asks: of a question, the question itself. */
  description?: string;
  required?: true;
  /** Never shown; its default goes with the answer. */
  hidden?: true;
  /** It shows, and is answered, only while all of these hold; never set means always. */
  when?: ViewFormWhen[];
}

/** The choices of a field: the first `MAX_FORM_OPTIONS`, and how many more there are. */
interface ViewFormChoices {
  options?: ViewFormOption[];
  moreOptions?: number;
  /** An own answer besides the choices (a question always takes one). */
  custom?: true;
}

/**
 * A field of a form (SPEC-PERM-05, the `Form` schema of 2.4.x): `string` (a text, multi-line; with
 * `options` a single choice, plus an own answer if `custom`), `number` and `integer` (checked as
 * typed), `boolean` (a checkbox), `multiselect` (checkboxes; a single choice if `maxItems` is 1),
 * `external` (answered outside: its description and an http(s) link).
 */
export type ViewFormField =
  | (ViewFormFieldBase &
      ViewFormChoices & {
        type: 'string';
        placeholder?: string;
        minLength?: number;
        maxLength?: number;
        default?: string;
      })
  | (ViewFormFieldBase & {
      type: 'number' | 'integer';
      minimum?: number;
      maximum?: number;
      default?: number;
    })
  | (ViewFormFieldBase & { type: 'boolean'; default?: boolean })
  | (ViewFormFieldBase &
      ViewFormChoices & {
        type: 'multiselect';
        minItems?: number;
        maxItems?: number;
        default?: string[];
      })
  | {
      type: 'external';
      key: string;
      title?: string;
      description?: string;
      /** The link, if it is http(s). */
      url?: string;
    };

/** The answer to one field, as OpenCode takes it. */
export type FormValue = string | number | boolean | string[];

/** A question of the `question` tool as its block in the history shows it (SPEC-PERM-05). */
export interface ViewQuestion {
  /** Its header. */
  title?: string;
  /** The question. */
  text: string;
  /** The answer, once the call completed (`metadata.answers`): empty when left unanswered. */
  answers?: string[];
}

/** Another pending request of a card's step. */
export interface ViewStepRequest {
  id: string;
  /** Its tool or action: the deny confirmation counts the others per tool ("30 requests: read"). */
  action: string;
  /** Its action and resources, cut to 200 characters. */
  text: string;
}

/** Why an answer failed (SPEC-CHAT-16). */
export interface ViewError {
  /** The cause in words, from the error type: "Authentication with the provider failed". */
  cause: string;
  /** OpenCode's message, as it sent it. */
  message: string;
  /** OpenCode's error type (`provider.auth`, ...). */
  type: string;
  /** A context overflow (OS-3): "Compact and retry" is offered too. */
  overflow?: true;
  /** The provider stopped the answer partway: the block says the answer above is incomplete. */
  incomplete?: true;
}

/** The connection state, shown in the header when it is not `connected` (SPEC-CHAT-02, SPEC-API-04). */
export interface ViewConnection {
  state: ViewConnectionState;
  /** The state in words; empty when connected. */
  text: string;
  /** Whether "Retry" is offered. */
  retry: boolean;
  /**
   * The provider check found no model provider set up (SPEC-CFG-09): a hint above the input box
   * with "How to set one up" and "Log in". It never blocks Send.
   */
  noProvider?: true;
}

/**
 * `interrupted`: the call never ended, the instance stopped first (SPEC-API-09). `waiting`: the
 * call runs but its permission request is pending: "Waiting for you" (SPEC-PERM-08, #94).
 */
export type ViewToolStatus =
  'streaming' | 'running' | 'waiting' | 'completed' | 'error' | 'interrupted';

/**
 * The status of the child session a `subagent` call started (SPEC-SUB-02, the status line of
 * v0.2.0): `working` while it works, `waiting` while it waits for a permission, an answer or a
 * review, then how it ended; `interrupted`: the instance ended while it worked (SPEC-INST-07).
 */
export type ViewSubagentStatus =
  'working' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'interrupted';

/**
 * The status of a subagent block (SPEC-SUB-02, issue 300): `starting` while the call has no child yet
 * (or its child has not run), then the status of the child as `ViewSubagentStatus` says it.
 */
export type ViewSubagentBlockStatus = 'starting' | ViewSubagentStatus;

/**
 * One result of a subagent (SPEC-SUB-02, issue 300): the `synthetic` message its child sent to its
 * parent when it went idle. `state` is OpenCode's own (`completed`, `error`, `cancelled`).
 */
export interface ViewSubagentResult {
  /** The ID of the durable message (the key of its block). */
  id: string;
  state: 'completed' | 'error' | 'cancelled';
  /**
   * The answer as Markdown source, without OpenCode's wrapper, cut after `MAX_SUBAGENT_LINES` lines
   * or `MAX_SUBAGENT_LENGTH` characters; outside text: the page draws it only through its Markdown
   * renderer, never as HTML. Empty with `empty`.
   */
  text: string;
  /** How many lines the cut left out ("N more lines"); never set means none. */
  more?: number;
  /** The child ended without a text response: the block says "No result text". */
  empty?: true;
  /**
   * The block's budget cut this result to fewer characters than the host made of it (all the results
   * of a block together stay within `MAX_SUBAGENT_LENGTH`): the block says the whole result is in the
   * subagent's chat. Never set means the text is what the host has.
   */
  trimmed?: true;
}

/**
 * What the block of a `subagent` call shows beyond its row (SPEC-SUB-02, FR-SUB-01, FR-SUB-02,
 * issue 300). The call's own `input` and `output` are left empty: the block has the prompt and the
 * results. The child is never named: Open names the call (`CommandMessage.call`) and the host reads
 * the child from the stored tool part.
 */
export interface ViewSubagentBlock {
  status: ViewSubagentBlockStatus;
  /** The `agent` of the call's input, cut to `SUBAGENT_AGENT_LENGTH`; never set means none. */
  agent?: string;
  /** The `description` of the call's input, cut to `SUBAGENT_TASK_LENGTH`; never set means none. */
  task?: string;
  /**
   * The `prompt` of the call's input, cut like a result; never set means the call has none. An
   * empty prompt is the empty text.
   */
  prompt?: string;
  /** How many lines the cut of the prompt left out; never set means none. */
  promptMore?: number;
  /** The child session is known, in this chat's tree, and still there: Open works. */
  open?: true;
  /** The child was known and is gone from the store: "The subagent's session was deleted.". */
  deleted?: true;
  /**
   * While the latest run works or waits: when it began (epoch ms, the child's `time.busy`), for the
   * live duration; the finished duration is `ViewTool.duration`.
   */
  since?: number;
  /**
   * The block owns the child's newest results: no later call names the child. Only this block of a
   * resumed child has the live time (`since`) and is announced when it ends; the earlier blocks show
   * their own results and the finished duration.
   */
  current?: true;
  /** The usage of the child's tree (`treeUsage`, SPEC-CHAT-14), once it is above 0. */
  usage?: ViewUsagePart;
  /** The call failed without a child (an unknown agent, a bad input): its message, cut. */
  error?: string;
  /** The results after this call and before the next call that names the same child, oldest first. */
  results?: ViewSubagentResult[];
  /** How many older results than `results` there are, past `MAX_SUBAGENT_RESULTS`. */
  omitted?: number;
}

/** A tool call as its block shows it (SPEC-CHAT-04). */
export interface ViewTool {
  kind: 'tool';
  id: string;
  name: string;
  status: ViewToolStatus;
  /** The codicon of the tool. */
  icon: string;
  /** What the call works on, per the table of SPEC-CHAT-04; none for some tools. */
  target?: string;
  /** The input: the streamed text, or the decoded object as JSON. */
  input: string;
  /** The result as text, once there is one. */
  output?: string;
  /** The error message of a failed call. */
  error?: string;
  /**
   * Milliseconds from start to end, once it ended. With `subagent`: the child's run, from its
   * busy to its idle time, once the child ended.
   */
  duration?: number;
  /** When the call began (epoch ms), for its clock time (FR-CHAT-23). Never set means unknown. */
  at?: number;
  /** The streamed input lacks its beginning (SPEC-API-09). */
  gap?: true;
  /**
   * A `subagent` call whose child session is known: the row shows the child's status, not the
   * call's own, which ends at once (SPEC-SUB-02, SPEC-SUB-04).
   */
  subagent?: ViewSubagentStatus;
  /**
   * A `subagent` call: its block (SPEC-SUB-02, issue 300), which the page draws in place of the generic
   * row (the call's `input` and `output` are then empty). Never set means any other call.
   */
  subagentBlock?: ViewSubagentBlock;
  /**
   * Its permission request or form went without an answer from this window (SPEC-PERM-08). On a
   * `subagent` row: the latest such note of its child session (SPEC-SUB-03).
   */
  permissionNote?: ViewPermissionNote;
  /**
   * With the note `rejected`: the feedback the user rejected the held edit with (#358), cut to
   * `MAX_FEEDBACK_LENGTH`; in the webview only, never logged. Never set means none.
   */
  permissionFeedback?: string;
  /**
   * A `question` call: its questions, the first `MAX_FORM_FIELDS`, with the answers once it
   * completed (SPEC-PERM-05). The block shows them below its row.
   */
  questions?: ViewQuestion[];
  /** How many questions there are after `questions`; never set means none. */
  moreQuestions?: number;
  /**
   * The file the call works on, as its input names it (`read`, `edit`, `write`, the first file of
   * `patch`): a candidate for a file link (SPEC-CHAT-12). The row links it only once the host said
   * it is a file in a workspace folder (`paths`).
   */
  file?: string;
  /**
   * A completed `edit` or `patch` call with a diff of its own (probe P11: `metadata.files`): its
   * files, at most `MAX_VIEW_CHANGES`, each with its counts. The row shows a diff box for each
   * (`diffQuery` with a `call` asks for the patch; SPEC-CHAT-04, decision 8 of #16).
   */
  files?: ViewToolFile[];
  /** How many more files the call changed than `files` lists; never set means none. */
  moreFiles?: number;
  /** The lines the call added and removed in all its files, for the row ("+3 −1"). */
  changed?: { added: number; removed: number };
  /**
   * A completed `write` call, or an `edit` or `patch` call without a diff of its own (no
   * `metadata.files`, or cut: `truncated`): the row links to the file's row in the answer's list
   * (`opencode.chat.revealChange`). The host maps the call's path to the list's path.
   */
  reveal?: true;
  /**
   * A completed `todowrite` call (SPEC-CHAT-13, #392): the items it changed, shown below its row.
   * Never set: not known (the list before it is in a page that is not loaded).
   */
  todoChanges?: ViewTodoChanges;
}

/** One file of an `edit` or `patch` call, as its row lists it (`ViewTool.files`). */
export interface ViewToolFile {
  /** Relative to the session's folder when it is inside it, else as the call named it. */
  path: string;
  kind: ViewChangeKind;
  added: number;
  removed: number;
}

/**
 * A part of an assistant message: text and reasoning as Markdown source, tool calls, and parts
 * of unknown types with their JSON (SPEC-API-08).
 */
export type ViewPart =
  | {
      kind: 'text' | 'reasoning';
      text: string;
      /** Still streaming, ended, or ended with the instance (SPEC-API-09). */
      state: 'streaming' | 'done' | 'incomplete';
      /** The text lacks its beginning (SPEC-API-09): it shows a leading "…". */
      gap?: true;
      /** Milliseconds from its start to its end, once it ended and both are known. */
      duration?: number;
      /** When it started (epoch ms), for its clock time (FR-CHAT-23). Never set means unknown. */
      at?: number;
    }
  | ViewTool
  | { kind: 'unknown'; type: string; json: string };

/**
 * A chip of a sent message, display only (SPEC-CHAT-09, #195): no URI, nothing to act on. `label`
 * is what the chip says (a path as the host's `relative` gives it, a folder ending with `/`, an
 * agent's name without `@`); `start` and `end` (both, `end >= start`, from 1) name the lines of a
 * `selection`, which the webview appends to the label. `sensitive`: the file's name says it may hold
 * secrets (`chat/sensitive.ts`, #196); only `true`.
 */
export interface ViewChip {
  kind: 'file' | 'folder' | 'selection' | 'agent';
  label: string;
  start?: number;
  end?: number;
  sensitive?: true;
}

/** A message shows at most this many chips: 100 files and 100 agents (`MAX_CONTEXT_ITEMS` each). */
export const MAX_VIEW_CHIPS = 200;

export interface ViewMessage {
  id: string;
  /**
   * `notice`: a line of the history that is neither the user's nor the agent's (v0.8.0, #391):
   * what it says is `notice`. It ends no answer and starts no turn.
   */
  role: 'user' | 'assistant' | 'notice';
  /**
   * The kind of a `notice` (SPEC-CFG-04, F3 of #19): `instructions`, the agent got updated client
   * instructions; the page shows `ChatStrings.instructionsUpdated`, never the text the agent got.
   */
  notice?: 'instructions';
  /** The text of a user message. */
  text?: string;
  /**
   * A user message that went with files, folders, lines or agents (SPEC-CHAT-09, FR-CTX-05): its
   * chips, files first, then agents, as the store keeps them; at most `MAX_VIEW_CHIPS`. Never set
   * when it carried none, never an empty list.
   */
  context?: ViewChip[];
  /** The parts of an assistant message. */
  parts?: ViewPart[];
  /** The message is not complete yet and still streams; never with `incomplete`. */
  streaming?: true;
  /** The instance ended before the message was saved (SPEC-API-09). */
  incomplete?: true;
  /** Files the step changed (`step.ended.files`), for the end-of-answer announcement. */
  files?: string[];
  /** The step failed: the error block with Retry (SPEC-CHAT-16). */
  error?: ViewError;
  /** The step was stopped (an interrupt, SPEC-CHAT-07): "Cancelled". Never with `error`. */
  cancelled?: true;
  /**
   * A user message: when it was sent (epoch ms), for its clock time (FR-CHAT-23) and as the start
   * of the answer's times (SPEC-CHAT-15). Never set means unknown.
   */
  at?: number;
  /** An assistant message: what its step used and took, which the footer of the answer sums up. */
  step?: ViewStep;
  /** The last message of an answer whose turn changed files: the turn's changes (SPEC-CHG-02). */
  changes?: ViewTurnChanges;
  /**
   * The last assistant message of a task of the root session: the task result (SPEC-CHG-10,
   * #235). It takes the place of the message's own `changes`: no file is listed twice.
   */
  taskResult?: ViewTaskResult;
}

/**
 * The result of a task (SPEC-CHG-10, FR-CHG-10, -11; #235): the combined changes of its root turns,
 * in OpenCode's path order. One user turn: that turn's changes (`from`); several: the range from the
 * first to the last user turn (`to`), read as one diff. Rows key their diffs and commands by
 * `rangeKey(from, to)`.
 */
export interface ViewTaskResult {
  /** The first user turn of the task. */
  from: string;
  /** The last user turn, if the task has more than one. */
  to?: string;
  state: ViewChangesState;
  /** At most `MAX_VIEW_CHANGES`, with their review states as the task counts them. */
  files: ViewChange[];
  /** How many more files the task changed. */
  moreChanges?: number;
  /**
   * Files a root turn started by a subagent's result changed after `to` (the store's index), that
   * no diff of the task lists: Accept and Open file only. With `files` at most `MAX_VIEW_CHANGES`.
   */
  unlisted?: ViewUnlistedChange[];
  /** How many files of the task are not reviewed yet, also those past the rows. */
  unresolved: number;
  /**
   * How many listed files not reviewed yet changed again after the task (#286; review 1, M2), also
   * those past the rows: a root turn started by a subagent's result after `to` changed them, which
   * no diff of the task shows (`probes-review` P13). Never set for none.
   */
  changedAgain?: number;
  /** A staged revert took the task's first turn back (SPEC-CHG-07): shown dimmed, no review. */
  reverted?: true;
  /**
   * Part of `moreChanges` (so of the heading's count) stands for subagents a size fold of the task
   * record counted as one file each (#343, review 2 of #350, R2-N5): the counts are a lower bound,
   * shown as "at least". Never set otherwise.
   */
  atLeast?: true;
  /**
   * A reverted task whose subagents changed files (#322): the revert of the root does not take
   * their changes back, so the rows a subagent changed keep Accept, Discard and Open diff, and the
   * bar Accept all and Discard all, all acting on the subagents' changes alone; `unresolved`
   * counts those. The root's own rows stay dimmed without review, and so does a row the root changed
   * whose other sources are deleted subagents or "N more" (their states are the root's). Only with
   * `reverted`.
   */
  reviewSubagents?: true;
  /**
   * The subagents whose changes the task took (#303), in the order they started, with the files
   * each changed; at most `MAX_TASK_SUBAGENTS` of review/states.ts. Never set for none.
   */
  subagents?: ViewTaskSubagent[];
  /** How many of the task's files a subagent changed (#303). Never set for none. */
  bySubagents?: number;
}

/** A subagent of a task result's head (#303): "explore: 3 files" with Open. */
export interface ViewTaskSubagent {
  /** Its session ID: Open names it, the host checks it is a source of the task. */
  id: string;
  /** Its agent, else its title (untrusted text). */
  name?: string;
  /** The files it changed in the task. */
  files: number;
  /** Its session was deleted: its rows have Accept and Open file only, no Open. */
  deleted?: true;
}

/**
 * Who changed the file of a task row (#303, decision 1 of #17): the main session (`{}`) or a
 * subagent (`child`); the row's inline diff shows each source's diff.
 */
export interface ViewChangeSource {
  /** The subagent's session ID; not set for the main session. */
  child?: string;
  /** The subagent's agent, else its title (untrusted text). */
  name?: string;
  /** The subagent's session was deleted: it has no diff to show. */
  deleted?: true;
  /**
   * Not a subagent but this many descendants of the main session that are no source of the task
   * (review 1 of #303, M2: past the cap, no user turn in it): no diff, no actions of their own.
   */
  more?: number;
  /** This source has no diff of the file (review 1 of #303, N3): a row no diff of it lists. */
  noDiff?: true;
  /**
   * A reverted task's subagent whose change of the file is no longer in it (#332): the revert of
   * the main session restored the file. Nothing of it to review on this row.
   */
  restored?: true;
}

/** A file of a task that no diff lists (`ViewTaskResult.unlisted`). */
export interface ViewUnlistedChange {
  /** Relative to the Git root, as OpenCode names it. */
  path: string;
  state: ViewReviewState;
  /** Who changed it (#303), where the task has subagents. */
  sources?: ViewChangeSource[];
}

/** What a change did to its file (`FileDiff.status`); a rename is a `deleted` plus an `added`. */
export type ViewChangeKind = 'added' | 'deleted' | 'modified';

/** The review state of a change after the write (SPEC-CHG-05, decision 5 of #16). */
export type ViewReviewState = 'unreviewed' | 'accepted' | 'discarded';

/** One changed file of a turn (SPEC-CHG-02, FR-CHG-01, -18). */
export interface ViewChange {
  /** Relative to the Git root, as OpenCode names it (not to the workspace folder). */
  path: string;
  kind: ViewChangeKind;
  /** Lines added and removed. */
  added: number;
  removed: number;
  /** A binary file: no text diff (FR-CHG-18). */
  binary?: true;
  /** Bytes of the file after the change, or before it for a deleted file, once known. */
  size?: number;
  /** Larger than `opencode.diff.maxTextSizeKB`: no text diff (FR-CHG-18). */
  tooLarge?: true;
  /**
   * A row of a task result whose path changed again after the task (#286): marked while not reviewed
   * (review 1, M2); its Accept asks first (the host), Accept all skips it, its Discard takes out
   * only the task's changes. Set on reviewed rows too (the Discard tooltip). Only in
   * `ViewTaskResult.files`.
   */
  changedAgain?: true;
  /**
   * The content before the change cannot be rebuilt (truncated, not UTF-8; SPEC-CHG-04): Open diff
   * is disabled. Known once the host read the whole files.
   */
  noBefore?: true;
  state: ViewReviewState;
  /**
   * Who changed the file (#303, decision 1 of #17): set on every row of a task result whose task
   * has subagents, the main session first. Its kind, counts and Open diff are the first source's.
   */
  sources?: ViewChangeSource[];
  /**
   * Why a change of review mode "per change" waits for review (SPEC-CHG-09, #359), in this order:
   * written without a card answered `once` (`withoutReview`), an accepted edit whose result differs
   * from its card (`formatter`), another writer of a file accepted on its card (`afterAccept`). The
   * row shows them while it is not reviewed. A webview of protocol 6 without this field shows none.
   */
  marks?: ViewChangeMark[];
}

/** A mark of a change row (`ViewChange.marks`, #359). */
export type ViewChangeMark = 'withoutReview' | 'formatter' | 'afterAccept';

/**
 * How far the host knows a turn's changes: `loading` before the first diff came, `ready`,
 * `failed` (the diff could not be read; the rows of an earlier read may stay), `snapshotsOff`
 * (OpenCode keeps no snapshots here, F4: nothing is listed), `unavailable` (no diff names the turn:
 * a subagent's result, a reverted turn).
 */
export type ViewChangesState = 'loading' | 'ready' | 'failed' | 'snapshotsOff' | 'unavailable';

/** The changes of one turn (SPEC-CHG-02), in OpenCode's path order. */
export interface ViewTurnChanges {
  /** The ID of the user message that started the turn: `diffQuery` names it. */
  turn: string;
  state: ViewChangesState;
  /** At most `MAX_VIEW_CHANGES`. */
  files: ViewChange[];
  /** How many more files the turn changed. */
  moreChanges?: number;
  /**
   * A staged revert took the turn back (SPEC-CHG-07): its answer is from the boundary on (OpenCode's
   * message IDs ascend), so the block is shown dimmed until the revert is undone or committed.
   */
  reverted?: true;
  /** The turn still runs: its rows offer no Accept or Discard yet (SPEC-CHG-05). */
  running?: true;
}

/** A turn lists at most this many changed files in a message; `moreChanges` counts the rest. */
export const MAX_VIEW_CHANGES = 1_000;
/**
 * The block of a turn shows this many rows until "Show all" (SPEC-CHG-02); until then the host
 * reads the sizes of binary files for these rows only (#249).
 */
export const SHOWN_CHANGES = 50;

/** A `diff` holds at most this many lines of a patch, and at most `MAX_DIFF_CHARS` characters. */
export const MAX_DIFF_LINES = 5_000;
export const MAX_DIFF_CHARS = 1_048_576;

/**
 * One group of the session's changes panel (SPEC-CHG-02 per session, #254): the changes of one
 * turn of the loaded history, by the user message that started it.
 */
export interface ViewChangesGroup {
  /** The turn: the ID of its user message, as `ViewTurnChanges.turn`. */
  turn: string;
  /** The last message of its answer, which carries the turn's block of changed files. */
  messageID: string;
  /** The first line of the user message, cut to `MAX_GROUP_TITLE` characters. */
  title: string;
  /** When the user message was sent (epoch ms); never set means unknown. */
  at?: number;
  /** The files of the turn: its list where it was read, else its steps' files. */
  files: number;
  /** How many of them are reviewed (accepted or discarded). */
  reviewed: number;
  /** A staged revert took the turn back (SPEC-CHG-07). */
  reverted?: true;
  /** The turn still runs. */
  running?: true;
  /**
   * The rows of an open group (the webview's `changesQuery` names it open, or it is one of the first
   * `OPEN_GROUPS`): the page it asked for, at most `MAX_VIEW_CHANGES` rows. Absent for a closed one:
   * nothing of it is read.
   */
  rows?: ViewChangesPage;
  /**
   * An open group without rows (review 1 of #254): `evicted`, the review manager's cache let its
   * list go after this query read it (it is read again only by the next query); `tooMany`, past
   * `MAX_OPEN_GROUPS` open groups or `MAX_PANEL_ROWS` rows.
   */
  unloaded?: 'evicted' | 'tooMany';
}

/** The rows of a page of an open group. */
export interface ViewChangesPage {
  /** The page, from 0: rows `page * MAX_VIEW_CHANGES` and on. */
  page: number;
  /**
   * The turn's changes on the page, as `viewChanges` gives them (state, rows, `moreChanges`): the
   * first `SHOWN_CHANGES` rows, or the whole page once the group shows all.
   */
  changes: ViewTurnChanges;
  /** The rows of the page left out until "Show all" (`ChangesGroupQuery.all`); never set means none. */
  cut?: number;
}

/** The panel opens the first this many groups (the newest); the others are closed until opened. */
export const OPEN_GROUPS = 20;
/** A group's title is cut to this many characters. */
export const MAX_GROUP_TITLE = 200;
/** A `changesQuery` names at most this many groups the user opened or closed. */
export const MAX_QUERY_GROUPS = 1_000;
/** The host sends the rows of at most this many open groups at once; the others say their counts. */
export const MAX_OPEN_GROUPS = 50;
/** A group's page in a `changesQuery` is at most this (10 million files: no turn has more). */
export const MAX_GROUP_PAGE = 10_000;
/**
 * The host sends at most this many rows in one answer of the panel, over all its groups (review 1 of
 * #254): an open group whose rows do not fit says so (`unloaded: 'tooMany'`). Well below
 * `MAX_KEPT_SIZES` (5,000) of the binary sizes, so that the sizes it asks for stay kept.
 */
export const MAX_PANEL_ROWS = 2_000;

/**
 * What one step of an answer used and took (SPEC-CHAT-15): the data the footer of the answer sums
 * up; the webview does it, so a step that changes never leaves a stale footer in another message.
 */
export interface ViewStep {
  /** The ID of the model that answered. */
  model?: string;
  /**
   * The ID of the model's provider (#191); unset when the step names none. The same model ID under
   * two providers is two models.
   */
  provider?: string;
  /** When the step began,when its first output came and when it ended (epoch ms). */
  created?: number;
  firstToken?: number;
  completed?: number;
  /** Known once the step ended. */
  tokens?: ViewTokens;
  /** In US dollars, known once the step ended. */
  cost?: number;
}

/** The paging of the history (SPEC-API-10). */
export interface ViewHistory {
  /** The session has older messages than the webview got. */
  older: boolean;
  /** An older page is on its way. */
  loadingOlder: boolean;
}

/** `ColorThemeKind` of VS Code, in words. */
export type ThemeKind = 'light' | 'dark' | 'highContrast' | 'highContrastLight';

// Host to webview

export interface InitMessage {
  type: 'init';
  protocol: number;
  sessionID: string;
  /** VS Code's display language (`env.language`), for `lang` and `Intl`. */
  language: string;
  strings: ChatStrings;
  theme: ThemeKind;
  session: ViewSession;
  connection: ViewConnection;
  history: ViewHistory;
  /** Oldest first. */
  messages: ViewMessage[];
  /** The slash commands (SPEC-CHAT-08): the extension's first, then OpenCode's. None: no list. */
  commands?: ViewSlashCommand[];
  /**
   * The agents of the agent picker (SPEC-CFG-07, #188): only for a session with `agentPicker`.
   * None: no picker.
   */
  agents?: ViewAgentList;
}

/** Store deltas, coalesced to at most one message every 50 ms (SPEC-API-10). */
export interface PatchMessage {
  type: 'patch';
  protocol: number;
  session?: ViewSession;
  connection?: ViewConnection;
  history?: ViewHistory;
  /** New or changed messages. */
  messages?: ViewMessage[];
  /** The IDs of all messages, oldest first, when a message came, went or moved. */
  order?: string[];
  /** The slash commands, whole, when they changed (SPEC-CHAT-08). */
  commands?: ViewSlashCommand[];
  /**
   * The agents of the agent picker, whole, when they changed or when the session got the picker
   * (SPEC-CFG-07, #188). Never sent for a session without `agentPicker`.
   */
  agents?: ViewAgentList;
}

export interface ThemeMessage {
  type: 'theme';
  protocol: number;
  theme: ThemeKind;
}

export interface FocusInputMessage {
  type: 'focusInput';
  protocol: number;
}

/**
 * Text for the draft: that of a second chat editor of the same session, which VS Code restored late
 * (it revives background tabs only when they are shown), and the text of a queued message that was
 * edited (SPEC-CHAT-05): appended to this draft, so no typed text is lost.
 */
export interface AddDraftMessage {
  type: 'addDraft';
  protocol: number;
  text: string;
}

/**
 * What a command of the webview does in it (FR-UI-01). `send`: the webview posts its draft as a
 * `send` message (SPEC-CHAT-05), unless sending is not possible now. `focusNext`: the focus goes
 * to the next pending card (SPEC-PLAT-02). `allowOnce`, `allowForSession`, `allowAndSave`, `deny`,
 * `submitForm`,
 * `dismissForm`: the card that has the focus answers as if its button was clicked; without a
 * focused card, the first card gets the focus and nothing is answered. `sendAll`,
 * `removeHeldAndSend`: the webview posts its draft as `send` with the `held` choice `send` or
 * `remove` (SPEC-CHAT-07, decision 2.1 of #15). `removeContext`: the chip `block` names (its
 * `chipID`, a digest of its `contextKey`) goes from the chips row; without it the chip that has the
 * focus, else the last one (SPEC-CHAT-09). `slashCommands`: `/` goes to the start of the text and
 * the list of slash commands opens (SPEC-CHAT-08). `agentList`, `modelList`: the agent list or the
 * model list of the toolbar opens, for `/agents` and `/models` typed in the chat (SPEC-CFG-07,
 * #204: what starts in the chat opens the list in the chat; the Command Palette a Quick Pick).
 * `toggleWhole`: the diff of the changed file `block` names (else the one that has the focus)
 * switches between the compact diff and the whole file (SPEC-CHG-03, #228). `revealChange`: the
 * tool call `block` names (else the one that has the focus) shows its file in the answer's list of
 * changed files. From the webview the command posts the call's block to the host, which maps the
 * path of the call to the list's path and runs this action again with the key of the change's row
 * (`<message>/change/<path>`): the webview opens that row and takes the focus to it (#234).
 * `openDiff`, `openAll`: the change row or the changed-files block that has the focus posts its
 * command with its change or its turn (SPEC-CHG-04, #232); nothing has the focus, nothing opens.
 * `showChanges`: the session's changes panel opens, or closes if it is open; with `block`
 * (`<turn>/page/<n>`) it opens, or stays open, at that turn's group and page (SPEC-CHG-02, #254).
 * `acceptAll`, `discardAll`: the task result that has the focus posts its command with its task
 * (SPEC-CHG-10, #235); nothing has the focus, nothing happens.
 * `acceptChange`, `rejectChange`: the review card that has the focus answers as if its Accept or
 * Reject... was clicked (#358); without a focused card, the first card gets the focus.
 * `toggleTodo`: the todo line under the header opens or closes its list (SPEC-CHAT-13, #392).
 */
export type WebviewRunAction =
  | 'copyCode'
  | 'toggleDiagramSource'
  | 'toggleBlock'
  | 'jumpToLatest'
  | 'showAll'
  | 'send'
  | 'focusNext'
  | 'allowOnce'
  | 'allowForSession'
  | 'allowAndSave'
  | 'deny'
  | 'submitForm'
  | 'dismissForm'
  | 'removeContext'
  | 'openFile'
  | 'sendAll'
  | 'removeHeldAndSend'
  | 'slashCommands'
  | 'agentList'
  | 'modelList'
  | 'toggleWhole'
  | 'revealChange'
  | 'openDiff'
  | 'openAll'
  | 'accept'
  | 'discard'
  | 'showChanges'
  | 'acceptAll'
  | 'discardAll'
  | 'acceptChange'
  | 'rejectChange'
  | 'toggleTodo';

/**
 * A command of the webview ran (`opencode.chat.*`, `opencode.pending.*`, from a button, the
 * Command Palette or a keybinding): the webview carries it out. Without `block`, on the block that
 * has the focus.
 */
export interface RunMessage {
  type: 'run';
  protocol: number;
  action: WebviewRunAction;
  block?: string;
  /**
   * `focusNext`: the first card, whatever has the focus (the Quick Pick, a notification's "Open");
   * without a card, the input box (SPEC-SES-04 AC-1).
   */
  first?: true;
}

/** What a `result` reports on. */
export type ResultAction =
  | 'send'
  | 'cancel'
  | 'retry'
  | 'continue'
  | 'reply'
  | 'approval'
  | 'review'
  | 'form'
  | 'model'
  | 'agent'
  | 'openFile'
  | 'queue'
  | 'revert'
  | 'revealChange';

/**
 * How a send, a cancel, a retry, a reply to a permission request or a switch of the approval mode
 * ended (SPEC-CHAT-05, -07, -16, SPEC-PERM-02, -04). After a send that worked the webview clears
 * the draft (SPEC-CHAT-06) and follows the history; a failure shows `error`, and the draft stays.
 */
export interface ResultMessage {
  type: 'result';
  protocol: number;
  action: ResultAction;
  ok: boolean;
  /** Why it failed, in words, with OpenCode's message where it sent one. */
  error?: string;
  /**
   * Of a send: the text that was sent, so that a chat editor that was hidden or reloaded meanwhile
   * still clears it from its draft (SPEC-CHAT-06).
   */
  text?: string;
  /**
   * Of a send: the context items that went with it (SPEC-CHAT-09), so that the chat editor takes
   * them from its chips row, also one that was hidden or reloaded meanwhile. For `/new` (#206):
   * the chips that went to the new chat editor, which may be fewer than the chips row holds; an
   * empty list says none went, and the row stays.
   */
  contextItems?: ContextItem[];
  /** Of a form answer (`form`): the form (SPEC-PERM-05). */
  form?: string;
  /** Of a form answer OpenCode refused: the field it named; the card shows `error` there. */
  field?: string;
  /**
   * Of a send that was not sent because messages are held (SPEC-CHAT-07): how many. The webview
   * asks what happens to them (decision 2.1 of #15) instead of showing `error`.
   */
  held?: number;
  /** Of a send that worked: the message waits in the queue (SPEC-CHAT-05); the webview says so. */
  queued?: true;
  /**
   * Of a `queue` result about one message (Edit, Remove): its inbox ID, so the webview ends the
   * wait of that message only. Without it the result is about the whole queue ("Remove all",
   * "Send queue now").
   */
  item?: string;
  /**
   * Of a `queue` result about the queue card's own action ("Remove all", "Send queue now"): the
   * webview ends the card's wait on this result only, not on a result that names no item because
   * an Edit or Remove was refused before it knew one.
   */
  card?: true;
}

/**
 * Send to OpenCode (SPEC-CHAT-09, #168): context items for the chips row, checked by the host, and
 * for Fix with OpenCode a text for the draft (appended as `addDraft` does). Items the chips row has
 * already are not added twice; past `MAX_CONTEXT_ITEMS` none are added, and the webview says so.
 */
export interface AddContextMessage {
  type: 'addContext';
  protocol: number;
  items: ContextItem[];
  text?: string;
  /**
   * The number of this add (rising): the webview echoes the last one it applied in
   * `SavedState.contextSeq`. Optional: an older host sends none.
   */
  seq?: number;
}

/**
 * The answer to `resolvePaths` (SPEC-CHAT-12): of the candidates the webview sent for a message,
 * those that name a file in a workspace folder, as sent. The webview links these and no others; a
 * later answer for the same message replaces this one.
 */
export interface PathsMessage {
  type: 'paths';
  protocol: number;
  messageID: string;
  paths: string[];
}

/** An entry of the @-mention popup (SPEC-CHAT-09, #169): a file, a folder or a subagent. */
export interface ViewMention {
  /**
   * What `mentionPick` names it by: unique in its answer, 1 to `MAX_MENTION_KEY_LENGTH` of `0-9`
   * and `a-z`. It names no path: the host keeps what it offered.
   */
  key: string;
  kind: 'file' | 'folder' | 'agent';
  /**
   * The path relative to its workspace folder (the folder's name first in a multi-root workspace),
   * a folder's ending with `/`; a subagent's name. What the entry shows and `@` inserts.
   */
  label: string;
  /** A subagent's description, cut to `MAX_MENTION_DESCRIPTION_LENGTH` characters. */
  description?: string;
}

/**
 * The answer to the `mentionQuery` with the same `seq` (SPEC-CHAT-09, #169): at most
 * `MAX_MENTION_RESULTS` entries, the files and folders first, best match first. The host answers
 * only the newest query of a chat editor; the webview applies only the answer to its newest one.
 */
export interface MentionResultsMessage {
  type: 'mentionResults';
  protocol: number;
  seq: number;
  entries: ViewMention[];
}

/** An @-mention popup answers with at most this many entries (SPEC-CHAT-09). */
export const MAX_MENTION_RESULTS = 50;

/** The text after `@` that the host searches for is at most this long (the server refuses more). */
export const MAX_MENTION_QUERY_LENGTH = 256;

/** A `ViewMention.key` is at most this long. */
export const MAX_MENTION_KEY_LENGTH = 16;

/** A subagent's description in the popup is cut to this many characters. */
export const MAX_MENTION_DESCRIPTION_LENGTH = 300;

/**
 * The answer to the `modelsQuery` with the same `seq` (SPEC-CFG-07, #204, #218): the models the
 * picker offers that match the query's filter (the first `MAX_SHOWN_MODELS`, by provider name, then
 * model name), and the providers that are not set up and match. The host reads the catalog again
 * first for the query that opens the list (`PickerCatalog.refresh`) and answers only the newest
 * query; the webview applies only an answer to a query of its open list.
 */
export interface ModelsMessage {
  type: 'models';
  protocol: number;
  seq: number;
  models: ViewModel[];
  notSetUp: ViewProviderLogin[];
  /**
   * How many models match the query's filter (`models.length` or more: the list is cut at
   * `MAX_SHOWN_MODELS`). Absent from an older host, whose `models` are all models, unfiltered.
   */
  matched?: number;
  /** The model of the session, if it has one: it has the check mark. */
  current?: ModelKey;
  /** Models the host left out (more than 20,000). */
  moreModels: number;
  /** Providers that are not set up the host left out (more than 50); absent: none. */
  moreProviders?: number;
}

/** The view of a change's diff (SPEC-CHG-03): only the changed hunks, or the whole file. */
export type DiffView = 'compact' | 'whole';

/**
 * Why a `diff` has no patch, or not the one asked for (SPEC-CHG-02, FR-CHG-18): `binary`,
 * `tooLarge`; `truncated` (past OpenCode's 10 MB cap of one diff: the compact patch instead of the
 * whole file); `gone` (the host no longer has the change); `failed` (OpenCode could not be read).
 */
export type DiffReason = 'binary' | 'tooLarge' | 'truncated' | 'gone' | 'failed';

/**
 * The answer to the `diffQuery` with the same `seq` (SPEC-CHG-03): the change's git patch as
 * OpenCode sent it, cut after `MAX_DIFF_LINES` lines or `MAX_DIFF_CHARS` characters. The webview
 * applies only the answer to its newest query of that change.
 */
export interface DiffMessage {
  type: 'diff';
  protocol: number;
  seq: number;
  turn: string;
  /** The task's last user turn, as the query named it (#235). */
  to?: string;
  /** The subagent of a task row whose diff this is, as the query named it (#303). */
  source?: string;
  path: string;
  /** The view of the patch: `compact` also when the whole file was asked for but is `truncated`. */
  view: DiffView;
  patch?: string;
  /** The lines of the patch left out after the cut: "N more lines". */
  moreLines?: number;
  /** The last line was longer than `MAX_DIFF_CHARS` and is cut. */
  cutLine?: true;
  reason?: DiffReason;
}

/**
 * The answer to the newest `changesQuery` (same `seq`) while the panel is open, and again whenever
 * what it shows changed (a read, a review state, a turn, a page of the history): the groups of the
 * loaded history, newest first, with the rows of the open ones (SPEC-CHG-02 per session, #254).
 */
export interface SessionChangesMessage {
  type: 'sessionChanges';
  protocol: number;
  seq: number;
  groups: ViewChangesGroup[];
  /** The paging of the history: "Load earlier messages" while it has older messages. */
  history: ViewHistory;
}

export type HostMessage =
  | InitMessage
  | PatchMessage
  | ThemeMessage
  | FocusInputMessage
  | AddDraftMessage
  | AddContextMessage
  | RunMessage
  | ResultMessage
  | PathsMessage
  | MentionResultsMessage
  | ModelsMessage
  | DiffMessage
  | SessionChangesMessage;

// Webview to host

/** The webview has loaded and listens: the host answers with `init`. */
export interface ReadyMessage {
  type: 'ready';
}

/**
 * Send a message (SPEC-CHAT-05): not empty, at most `MAX_PROMPT_LENGTH` long, with the context items
 * of the chips row (SPEC-CHAT-09), at most `MAX_CONTEXT_ITEMS`; the host checks each again. While
 * the session works it is queued, with its items (SPEC-CHAT-05, -09).
 */
export interface SendMessage {
  type: 'send';
  sessionID: string;
  text: string;
  /** What happens to the held messages, if there are any (SPEC-CHAT-07, decision 2.1 of #15). */
  held?: HeldChoice;
  contextItems?: ContextItem[];
  /**
   * The `/name` the text starts with is OpenCode's command of that name, chosen from the list, not
   * the extension's own one of the same name (a clash, SPEC-CHAT-08). Optional: without it a name
   * of the extension's own runs that.
   */
  slash?: 'opencode';
}

export interface CancelMessage {
  type: 'cancel';
  sessionID: string;
}

/**
 * A webview button runs a contributed command (FR-UI-01, SPEC-SES-06), with the argument its
 * action takes (`WebviewAction.arg`).
 */
export interface CommandMessage {
  type: 'command';
  command: string;
  sessionID: string;
  /** The code to copy. */
  text?: string;
  /** The block to toggle or show in full. */
  block?: string;
  /** The failed assistant message to retry; it must be one of the session in the store. */
  message?: string;
  /**
   * The permission request to answer (SPEC-PERM-02); it must be pending in the session tree of
   * the chat editor.
   */
  request?: string;
  /**
   * "Allow all" and "Save for this project" of a card of several requests (#98): the IDs of its
   * requests, at most `MAX_STEP`, instead of `request`. At least one must be pending in the session
   * tree of the chat editor; the host answers those that still are.
   */
  requests?: string[];
  /**
   * "Allow all" or Save of `requests` of a card that does not show all it answers (`ViewPending`
   * `unlisted`, `morePatterns`): the user confirmed it in the card (issue 135). Without it the
   * broker refuses such an answer.
   */
  unlisted?: true;
  /**
   * Accept of a review card (#358): `once` to a held edit, with the confirmations the user gave on
   * the card (`unlisted`: not shown in full; `overwrite`: the indexes of the files the card showed
   * as changed or not to be checked, `ViewReview.overwrite`, ascending, at most
   * `MAX_OVERWRITE_FILES`). Only the webview's message passes them, never the command's arguments.
   */
  overwrite?: number[];
  /**
   * Open diff of a file of a review card (#358, SPEC-CHG-04): the held request and the index of the
   * file in its `metadata.files`. The host builds both sides from its own pending request.
   */
  held?: HeldFileRef;
  /** Deny: feedback for the agent (it goes on), at most `MAX_FEEDBACK_LENGTH` long. */
  feedback?: string;
  /**
   * Deny: the IDs of the requests of the step the user confirmed to deny, the answered one
   * included, at most `MAX_STEP` (SPEC-PERM-08).
   */
  step?: string[];
  /** The approval mode the user chose in the picker (SPEC-PERM-04). */
  mode?: ViewApprovalMode;
  /** The review mode the user chose in the picker (SPEC-CHG-11). */
  reviewMode?: ViewReviewMode;
  /**
   * The agent the user chose in the picker (SPEC-CFG-07): its name, at most `MAX_AGENT_NAME_LENGTH`
   * characters; the host switches only to an agent of its list.
   */
  agent?: string;
  /**
   * The model the user chose in the model list (SPEC-CFG-07, #204); the host switches only to a
   * model of its list.
   */
  model?: ModelKey;
  /** The form to answer or dismiss (SPEC-PERM-05); it must be pending in the session tree. */
  form?: string;
  /**
   * The card of a subagent's request whose chat to open (#304): the ID of a permission request or a
   * form that is pending in the session tree of the chat editor. The host takes the subagent from
   * that request in its store; the webview names no session.
   */
  card?: string;
  /**
   * The `subagent` call whose child's chat to open (SPEC-SUB-02, issue 300): its message and part ID.
   * The host takes the child from that stored tool part, which must be a `subagent` call of the
   * chat editor's own session; the webview names no session and no child.
   */
  call?: { message: string; part: string };
  /**
   * The running subagent whose chat to open, from a row of the pill's list (issue 301): its session
   * ID. The host checks it is a descendant of the chat editor's session in its own store before it
   * runs `opencode.subagent.open`; a forged, unknown or foreign ID opens nothing.
   */
  child?: string;
  /**
   * Submit: the answer per field key, at most `MAX_FORM_FIELDS` keys and `MAX_ANSWER_LENGTH`
   * characters in all. User content: never logged (SPEC-PLAT-04).
   */
  answer?: Record<string, FormValue>;
  /** Dismiss: the reason for the agent (it goes on), at most `MAX_FEEDBACK_LENGTH` long. */
  reason?: string;
  /**
   * The file link to open (SPEC-CHAT-12): the candidate as the text has it (`src/a.ts:42`), at most
   * `MAX_PATH_LENGTH` long. The host checks it again; it never takes the webview's word for it.
   */
  path?: string;
  /**
   * Edit or Remove of a queued message (SPEC-CHAT-05): its inbox ID; it must be queued in the
   * chat editor's session.
   */
  item?: string;
  /**
   * Open diff (SPEC-CHG-04): the change by its turn and its path; the review manager must list it
   * for the chat editor's session, in a turn of an answer the chat editor shows (as a `diffQuery`).
   * `task` (#303): the row of a task result, whose Accept, Discard and Open diff act on every source
   * of the task that changed the file (the host looks them up; no session goes along).
   * `reverted` (#334): the row of a task result the webview showed reverted (`ViewTaskResult.reverted`):
   * the host does nothing once Undo revert brought the task back meanwhile.
   */
  change?: { turn: string; path: string; to?: string; task?: true; reverted?: true };
  /** Open all (SPEC-CHG-04): the turn of an answer the chat editor shows. */
  turn?: string;
  /**
   * Open all, Accept all and Discard all of a task result, and its rows' `change` (#235): the
   * task's last user turn, `turn` its first. The host takes it only for a task its summary recorded.
   */
  to?: string;
  /** Open all of a task result (#303): its subagents' sets too. Only with `turn`. */
  task?: true;
  /**
   * Accept all and Discard all of a task result the webview showed reverted (#334): the host does
   * nothing once Undo revert brought the task back meanwhile. Only with `turn`.
   */
  reverted?: true;
  /**
   * Open of a subagent's line in a task result (#303): the task (`turn`, `to`) and the subagent's
   * session; the host opens it only if it is a source of that task in its store.
   */
  subagent?: { turn: string; to?: string; child: string };
}

/**
 * The input box got or lost the focus: the host sets the context key of the keybindings of Send
 * and Stop (SPEC-CHAT-05, SPEC-SES-06).
 */
export interface InputFocusMessage {
  type: 'inputFocus';
  focused: boolean;
}

/**
 * The page got or lost the focus outside its fields and lists (webview/page-keys.ts): the host sets
 * the context key of the keybindings of Rename (F2) and Delete (SPEC-SES-02, issue 202).
 */
export interface PageFocusMessage {
  type: 'pageFocus';
  focused: boolean;
}

/** The history was scrolled to the top: the host loads the next older page (SPEC-API-10). */
export interface LoadOlderMessage {
  type: 'loadOlder';
  sessionID: string;
}

/** Put text on the clipboard through the host. */
export interface CopyMessage {
  type: 'copy';
  text: string;
}

/** A link was clicked: only http(s) opens, with `env.openExternal` (SPEC-CHAT-11). */
export interface OpenLinkMessage {
  type: 'openLink';
  url: string;
}

/** Where the history was scrolled to: the first visible message and how far it is scrolled. */
export interface ScrollAnchor {
  messageID: string;
  offset: number;
}

/**
 * A context item of the input box (SPEC-CHAT-09): what a chip shows and the prompt carries. A
 * file, a folder or a line range of a file by its `file:` URI, or a subagent by name; `label` is
 * what the chip says (a selection's lines follow it). The chips row of the input box shows them
 * (SPEC-CHAT-02); Send to OpenCode (#168) and the @-mentions add them. `ignored`: the repository's
 * ignore rules match the file (FR-CTX-07); `unsaved`: its editor had unsaved changes when it was
 * added; `sensitive`: its name, or its link target's, says it may hold secrets (`.env`, `*.pem`;
 * `chat/sensitive.ts`, #196), with or without Git. All three are what the host found then, for the
 * chip's badge; the host checks again at send. `sensitive` is a hint, never a block.
 */
export type ContextItem =
  | {
      kind: 'file' | 'folder';
      uri: string;
      label: string;
      ignored?: true;
      unsaved?: true;
      sensitive?: true;
    }
  | {
      kind: 'selection';
      uri: string;
      label: string;
      start: number;
      end: number;
      ignored?: true;
      unsaved?: true;
      sensitive?: true;
    }
  | { kind: 'agent'; name: string; label: string };

/** At most this many context items go with one message (SPEC-CHAT-09). */
export const MAX_CONTEXT_ITEMS = 100;

/** What the webview keeps with `setState` and the serializer gets back (SPEC-CHAT-01, -06). */
export interface SavedState {
  protocol: number;
  sessionID: string;
  draft: string;
  /** The context chips (SPEC-CHAT-09); empty until a sub-issue of v0.4.0 adds them. */
  contextItems: ContextItem[];
  /**
   * The `seq` of the last `addContext` the webview applied (SPEC-CHAT-09): the host drops the items
   * of that add and earlier that `contextItems` does not list. Absent before the first numbered add.
   */
  contextSeq?: number;
  scrollAnchor?: ScrollAnchor;
}

/** The webview saved its state. */
export interface StateSavedMessage {
  type: 'stateSaved';
  state: SavedState;
}

/**
 * Which of these candidates of a message are files (SPEC-CHAT-12): sent when the message is shown
 * and has ended, and again when the turn ends. 1 to `MAX_PATH_CANDIDATES` candidates, each at most
 * `MAX_PATH_LENGTH` long. The host answers with `paths`.
 */
export interface ResolvePathsMessage {
  type: 'resolvePaths';
  sessionID: string;
  messageID: string;
  paths: string[];
}

/**
 * The text typed after `@` changed (SPEC-CHAT-09, #169), 50 ms after the last keystroke: the host
 * answers with `mentionResults` of the same `seq` (rising). At most `MAX_MENTION_QUERY_LENGTH`
 * characters; the host refuses a longer one.
 */
export interface MentionQueryMessage {
  type: 'mentionQuery';
  sessionID: string;
  seq: number;
  query: string;
}

/**
 * An entry of the @-mention popup was accepted (SPEC-CHAT-09, #169): the entry `key` of the answer
 * `seq`. The host adds what it offered there as a chip (`addContext`), after the checks of the `+`
 * button; a key it did not offer adds nothing.
 */
export interface MentionPickMessage {
  type: 'mentionPick';
  sessionID: string;
  seq: number;
  key: string;
}

/**
 * The model list opened or its filter changed (SPEC-CFG-07, #204, #218): the host answers with
 * `models` of the same `seq` (rising). Without `filter` the list opened, and the host reads the
 * catalog again first; with a `filter` (also `''`) the list is open and it does not. A `filter` is
 * at most `MAX_MODEL_FILTER_LENGTH` characters: the host drops a query with a longer one.
 */
export interface ModelsQueryMessage {
  type: 'modelsQuery';
  sessionID: string;
  seq: number;
  filter?: string;
}

/**
 * A row of a turn's changes opened, or switched between compact and whole (SPEC-CHG-03): the host
 * answers with `diff` of the same `seq` (rising). The host answers only a `(sessionID, turn, path)`
 * that its review manager lists (#16, the rule for every webview message): never a path the
 * webview made up.
 */
export interface DiffQueryMessage {
  type: 'diffQuery';
  sessionID: string;
  turn: string;
  /**
   * A task result's row (#235): the task's last user turn, `turn` its first. The host answers only
   * for a task its summary recorded and a path its combined set lists.
   */
  to?: string;
  /**
   * A task row's subagent (#303): the diff of that subagent's own change to the file. The host
   * answers only for a subagent that is a source of the task in its store, and a path its set lists.
   */
  source?: string;
  path: string;
  view: DiffView;
  seq: number;
  /**
   * The diff of file `index` of the `edit` or `patch` call `callID` of message `messageID` (#234),
   * not of a turn's change. The host answers it from that call's part in its store, never from
   * `turn` and `path`, which then only name the answer for the webview (`messageID` and a key of
   * the call and the file); a call or index it does not have is answered `gone`. Compact view only.
   */
  call?: ToolDiffCall;
  /**
   * The diff of a file of a held edit (#358): the request and the file's index. The host answers
   * only for a held request pending in the chat editor's session tree, from the request itself.
   */
  held?: HeldFileRef;
}

/** A file of a tool call whose diff a `diffQuery` asks for (#234). */
export interface ToolDiffCall {
  messageID: string;
  callID: string;
  index: number;
}

/** A file of a held edit request (#358): the request and the file's index in its `metadata.files`. */
export interface HeldFileRef {
  request: string;
  index: number;
}

/**
 * The session's changes panel opened, closed, or the user opened, closed or paged a group
 * (SPEC-CHG-02 per session, #254): the host answers with `sessionChanges` of the same `seq`
 * (rising) and sends it again while the panel is open; once closed (`open` false) nothing more.
 * `groups` names the groups the user opened or closed and their pages, at most `MAX_QUERY_GROUPS`;
 * the others are open among the first `OPEN_GROUPS`, on their first page. The host builds groups
 * only of the turns of its own history: a turn it does not show is ignored.
 */
export interface ChangesQueryMessage {
  type: 'changesQuery';
  sessionID: string;
  seq: number;
  open: boolean;
  groups: ChangesGroupQuery[];
}

/** A group of the panel the user opened or closed, and the page it shows. */
export interface ChangesGroupQuery {
  turn: string;
  open: boolean;
  page: number;
  /** The group shows its whole page ("Show all"), not only its first `SHOWN_CHANGES` rows. */
  all?: boolean;
}

export type WebviewMessage =
  | ReadyMessage
  | SendMessage
  | CancelMessage
  | CommandMessage
  | CopyMessage
  | OpenLinkMessage
  | StateSavedMessage
  | LoadOlderMessage
  | InputFocusMessage
  | PageFocusMessage
  | ResolvePathsMessage
  | MentionQueryMessage
  | MentionPickMessage
  | ModelsQueryMessage
  | DiffQueryMessage
  | ChangesQueryMessage;

/** A button of the webview: the command it runs and the element IDs of its buttons. */
export interface WebviewAction {
  command: string;
  /** `data-oc-id` of the buttons (docs/ui-elements.md). */
  elements: readonly string[];
  /**
   * Whether the session must exist in the store. Instance and editor actions work without it:
   * Retry is offered exactly when the session is not loaded, Close when it was deleted, the
   * provider hint is about the instance, and the actions on the rendered history touch no session.
   */
  needsSession: boolean;
  /**
   * The argument of the command message: the code to copy, the block it acts on, the failed
   * message to retry, or the permission request to answer (`request`, or the `requests` of a card
   * of several; `denial`: one `request` with the feedback and the confirmed step), or the approval
   * mode chosen (`mode`), or the review mode chosen (`reviewMode`), or a form (`answer`: the `form` and its `answer`; `dismissal`: the `form`
   * and an optional `reason`), or the file link to open (`path`), or a queued message (`item`), or
   * the model chosen (`model`), or a turn's changed file (`change`) or the turn (`turn`).
   */
  arg?:
    | 'text'
    | 'block'
    | 'message'
    | 'request'
    | 'denial'
    | 'mode'
    | 'reviewMode'
    | 'agent'
    | 'model'
    | 'answer'
    | 'dismissal'
    | 'path'
    | 'item'
    | 'change'
    | 'turn'
    | 'card'
    | 'subagent'
    | 'call'
    | 'child'
    | 'held';
  /**
   * The arguments the host runs the command with instead of the session ID, for commands that are
   * not about a chat editor (the user guide section, the login).
   */
  args?: readonly string[];
  /** What the webview does when the command runs (`run`), for the actions it carries out. */
  run?: WebviewRunAction;
}

/**
 * Every button of the webview and the command it runs (FR-UI-01): the host accepts `command`
 * messages for these commands only.
 */
export const WEBVIEW_ACTIONS = {
  /** Closes the chat editor of a deleted session. */
  close: { command: COMMANDS.chatClose, elements: ['chat.close'], needsSession: false },
  /** Starts or reconnects the instance (SPEC-API-04). */
  retry: { command: COMMANDS.retry, elements: ['chat.retry'], needsSession: false },
  /** Copies the code of a code block (SPEC-CHAT-03 AC-1). */
  copyCode: {
    command: COMMANDS.chatCopyCode,
    elements: ['chat.copy-code', 'chat.diagram-copy'],
    needsSession: false,
    arg: 'text',
    run: 'copyCode',
  },
  /**
   * Shows the source of a Mermaid diagram instead of the diagram, or the diagram again
   * (SPEC-CHAT-10): the diagram `block` names (a key of the page), else the focused one.
   */
  toggleDiagramSource: {
    command: COMMANDS.chatToggleDiagramSource,
    elements: ['chat.diagram-toggle'],
    needsSession: false,
    arg: 'block',
    run: 'toggleDiagramSource',
  },
  /** Expands or collapses a thinking, tool or generic block (SPEC-CHAT-04). */
  toggleBlock: {
    command: COMMANDS.chatToggleBlock,
    elements: [
      'chat.reasoning-toggle',
      'chat.tool-toggle',
      'chat.tool-diff-toggle',
      'chat.unknown-toggle',
      'chat.change-toggle',
      'chat.changes-group-toggle',
      'chat.review-file-toggle',
      'chat.subagent-prompt-toggle',
      'chat.subagent-result-toggle',
      'chat.subagent-earlier',
    ],
    needsSession: false,
    arg: 'block',
    run: 'toggleBlock',
  },
  /** Shows the whole output of a tool call that was cut after 200 lines (SPEC-CHAT-04). */
  showAll: {
    command: COMMANDS.chatShowAll,
    elements: [
      'chat.tool-show-all',
      'chat.changes-show-all',
      'chat.tool-diffs-show-all',
      'chat.changes-group-show-all',
    ],
    needsSession: false,
    arg: 'block',
    run: 'showAll',
  },
  /** Switches the diff of a changed file between compact and the whole file (SPEC-CHG-03). */
  toggleWhole: {
    command: COMMANDS.reviewToggleWhole,
    elements: ['chat.diff-whole-toggle'],
    needsSession: false,
    arg: 'block',
    run: 'toggleWhole',
  },
  /**
   * "Show in changed files" of a `write` row, and of an `edit` or `patch` row without a diff of its
   * own (SPEC-CHAT-04, decision 8 of #16): the host maps the call's path to the answer's list and the
   * chat editor opens the file's row there. From the Command Palette: the focused tool row.
   */
  revealChange: {
    command: COMMANDS.chatRevealChange,
    elements: ['chat.tool-reveal'],
    needsSession: false,
    arg: 'block',
    run: 'revealChange',
  },
  /**
   * Open diff of a change row and of an open diff's bar (SPEC-CHG-04, FR-CHG-02): the change goes
   * along; the host opens only a change its review manager lists. From the Command Palette: the
   * focused row.
   */
  openDiff: {
    command: COMMANDS.reviewOpenDiff,
    elements: ['chat.change-open-diff', 'chat.diff-open-diff'],
    needsSession: true,
    arg: 'change',
    run: 'openDiff',
  },
  /**
   * Open all of a changed-files block (SPEC-CHG-04, FR-CHG-11): the turn goes along. From the
   * Command Palette: the focused block.
   */
  openAll: {
    command: COMMANDS.reviewOpenAll,
    elements: ['chat.changes-open-all', 'chat.changes-group-open-all', 'chat.task-open-all'],
    needsSession: true,
    arg: 'turn',
    run: 'openAll',
  },
  /**
   * Accept all of a task result (SPEC-CHG-10, FR-CHG-11, #235): the task goes along (`turn`, and
   * `to` for several user turns); the host accepts only for a task its summary recorded.
   */
  acceptAll: {
    command: COMMANDS.reviewAcceptAll,
    elements: ['chat.task-accept-all'],
    needsSession: true,
    arg: 'turn',
    run: 'acceptAll',
  },
  /**
   * Discard all of a task result (SPEC-CHG-10, FR-CHG-11, decision 7 of #16): a modal names the
   * count first; files that conflict, have unsaved changes or that Revert must restore are skipped.
   */
  discardAll: {
    command: COMMANDS.reviewDiscardAll,
    elements: ['chat.task-discard-all'],
    needsSession: true,
    arg: 'turn',
    run: 'discardAll',
  },
  /**
   * Accept of a change row (SPEC-CHG-05, FR-CHG-03): the change goes along; the host sets the state
   * only for a change its review manager lists, in a turn that ended. From the Command Palette: the
   * focused row.
   */
  accept: {
    command: COMMANDS.reviewAccept,
    elements: ['chat.change-accept'],
    needsSession: true,
    arg: 'change',
    run: 'accept',
  },
  /**
   * Discard of a change row (SPEC-CHG-05, FR-CHG-03): the change goes along; the host takes it out of
   * the file only for a change its review manager lists, while the session is idle. From the
   * Command Palette: the focused row.
   */
  discard: {
    command: COMMANDS.reviewDiscard,
    elements: ['chat.change-discard'],
    needsSession: true,
    arg: 'change',
    run: 'discard',
  },
  /**
   * The session's changes panel (SPEC-CHG-02 per session, FR-CHG-01, #254): "Changes (n)" of the
   * header opens or closes it; the link of an answer's note and a group's page buttons open it at
   * a turn's group and page (`block`: `<turn>/page/<n>`). The chat editor carries it out (`run`).
   */
  showChanges: {
    command: COMMANDS.reviewShowChanges,
    elements: ['chat.changes-button', 'chat.changes-panel-link', 'chat.changes-group-page'],
    needsSession: false,
    arg: 'block',
    run: 'showChanges',
  },
  /**
   * "Load earlier messages" at the end of the changes panel (SPEC-API-10, #254): the next older
   * page of the history, as when the history is scrolled to its top.
   */
  loadOlder: {
    command: COMMANDS.chatLoadOlder,
    elements: ['chat.changes-load-earlier'],
    needsSession: true,
  },
  /** Pins the history to the newest content again (FR-CHAT-22). */
  jumpToLatest: {
    command: COMMANDS.chatJumpToLatest,
    elements: ['chat.jump-to-latest'],
    needsSession: false,
    run: 'jumpToLatest',
  },
  /**
   * The todo line under the header (SPEC-CHAT-13, FR-CHAT-16.1, #392): opens or closes the list of
   * the session's latest todo list. The chat editor carries it out (`run`).
   */
  toggleTodo: {
    command: COMMANDS.chatToggleTodo,
    elements: ['chat.todo-button'],
    needsSession: false,
    run: 'toggleTodo',
  },
  /** Sends the draft (SPEC-CHAT-05): the host has the webview post it (`run`). */
  send: {
    command: COMMANDS.chatSend,
    // Queue (#193) is the same command: while the session works, Send queues the draft.
    elements: ['chat.send', 'chat.queue-button'],
    needsSession: true,
    run: 'send',
  },
  /** Stops the session and its running subagents (SPEC-CHAT-07, SPEC-SUB-05). */
  cancel: {
    command: COMMANDS.chatCancel,
    elements: ['chat.stop'],
    needsSession: true,
  },
  /** Sends the user message of a failed answer again (SPEC-CHAT-16). */
  retryMessage: {
    command: COMMANDS.chatRetry,
    elements: ['chat.retry-message'],
    needsSession: true,
    arg: 'message',
  },
  /** "Continue" of a session interrupted by an instance end (SPEC-INST-07). */
  continueInterrupted: {
    command: COMMANDS.chatContinueInterrupted,
    elements: ['chat.continue'],
    needsSession: true,
  },
  /** Compacts the session, then sends the message of a failed answer again (SPEC-CHAT-16). */
  compactAndRetry: {
    command: COMMANDS.chatCompactAndRetry,
    elements: ['chat.compact-and-retry'],
    needsSession: true,
    arg: 'message',
  },
  /**
   * "Revert to before this message" of a user message (SPEC-CHG-07, FR-CHG-04): its ID goes along;
   * the host reverts only to a user message the store lists, after the pre-check (FR-CHG-19).
   */
  revert: {
    command: COMMANDS.sessionRevert,
    elements: ['chat.revert'],
    needsSession: true,
    arg: 'message',
  },
  /** "Undo revert" of the banner (SPEC-CHG-07, FR-CHG-05). */
  undoRevert: {
    command: COMMANDS.sessionUndoRevert,
    elements: ['chat.undo-revert'],
    needsSession: true,
  },
  /** "How to set one up" of the provider hint: the user guide section (SPEC-CFG-09). */
  providerGuide: {
    command: COMMANDS.guideOpen,
    elements: ['chat.provider-guide'],
    needsSession: false,
    args: [GUIDE_SECTIONS.providerLogin],
  },
  /**
   * "Log in" of the provider hint, and a provider that is not set up in the model list (as its entry
   * in the Quick Pick; SPEC-CFG-07, #204): the login terminal (SPEC-CFG-09, OS-5).
   */
  providerLogin: {
    command: COMMANDS.login,
    elements: ['chat.provider-login', 'chat.model-login-option'],
    needsSession: false,
    args: [],
  },
  /**
   * Allow once: reply `once` to a permission request (SPEC-PERM-02); "Allow all (n)" of a card of
   * several requests: `once` to each (#98).
   */
  allowOnce: {
    command: COMMANDS.pendingAllowOnce,
    elements: [
      'chat.permission-allow-once',
      'chat.permission-allow-all',
      'chat.permission-allow-confirmed',
    ],
    needsSession: true,
    arg: 'request',
    run: 'allowOnce',
  },
  /**
   * Allow for this session: reply `once` and grant the card's patterns to the requests of the
   * session that asks (SPEC-PERM-02, #86). On a card of several requests `once` to each, if every
   * one offers it.
   */
  allowForSession: {
    command: COMMANDS.pendingAllowForSession,
    elements: ['chat.permission-allow-session'],
    needsSession: true,
    arg: 'request',
    run: 'allowForSession',
  },
  /**
   * Save for this project: reply `always` (SPEC-PERM-02); not for edits and `*`. On a card of
   * several requests `always` to each, if every one offers it (#98).
   */
  allowAndSave: {
    command: COMMANDS.pendingAllowAndSave,
    elements: ['chat.permission-save'],
    needsSession: true,
    arg: 'request',
    run: 'allowAndSave',
  },
  /**
   * Deny: reply `reject`, with the feedback if there is one (SPEC-PERM-02), from the deny step of
   * the card (#135), which names the other pending requests of the step that it denies too
   * (SPEC-PERM-08).
   */
  deny: {
    command: COMMANDS.pendingDeny,
    elements: ['chat.permission-deny-send'],
    needsSession: true,
    arg: 'denial',
    run: 'deny',
  },
  /**
   * Accept of a review card (SPEC-CHG-09, #358): `once` to a held edit. Where the card does not
   * show the change in full, or a file changed since the agent proposed it, the card asks first and
   * its confirmation's button sends it (`unlisted`, `overwrite`; checks.ts: with Accept only).
   */
  acceptChange: {
    command: COMMANDS.pendingAccept,
    elements: ['chat.review-accept', 'chat.review-confirm-accept'],
    needsSession: true,
    arg: 'request',
    run: 'acceptChange',
  },
  /**
   * Reject of a review card, from its reject step (#358): `reject` with the feedback, else "The
   * user rejected this change." (F2), so the agent goes on; the other pending requests of the step
   * go with it, as with a deny (SPEC-PERM-08).
   */
  rejectChange: {
    command: COMMANDS.pendingReject,
    elements: ['chat.review-reject-send'],
    needsSession: true,
    arg: 'denial',
    run: 'rejectChange',
  },
  /**
   * Open diff of a file of a review card (SPEC-CHG-04, #358): the proposed content
   * (`opencode-after:`) against the workspace file, built by the host from its pending request.
   */
  openHeldDiff: {
    command: COMMANDS.reviewOpenHeldDiff,
    elements: ['chat.review-open-diff'],
    needsSession: true,
    arg: 'held',
  },
  /** Submit of a form card: replies its answers (SPEC-PERM-05). */
  submitForm: {
    command: COMMANDS.pendingSubmitForm,
    elements: ['chat.form-submit'],
    needsSession: true,
    arg: 'answer',
    run: 'submitForm',
  },
  /**
   * Dismiss of a form card, from its dismiss step (#135): "Dismiss and stop" without a reason (the
   * turn ends), "Dismiss" with one (the agent gets it and goes on; SPEC-PERM-05, decision 19).
   */
  dismissForm: {
    command: COMMANDS.pendingDismissForm,
    elements: ['chat.form-dismiss-send'],
    needsSession: true,
    arg: 'dismissal',
    run: 'dismissForm',
  },
  /**
   * An option of the approval mode picker (SPEC-PERM-01, -04): sets the mode of the session; the
   * host asks first when unattended would approve pending requests.
   */
  setApprovalMode: {
    command: COMMANDS.sessionSetApprovalMode,
    elements: ['chat.approval-option'],
    needsSession: true,
    arg: 'mode',
  },
  /**
   * An option of the review mode picker (SPEC-CHG-11, FR-CHG-12): sets the review mode of the
   * session and its subagent sessions.
   */
  setReviewMode: {
    command: COMMANDS.sessionSetReviewMode,
    elements: ['chat.review-option'],
    needsSession: true,
    arg: 'reviewMode',
  },
  /**
   * Show of the header's warning of saved edit approvals (SPEC-PERM-06, #360): the list of
   * `opencode.approvals.show` with the saved approvals of the session's project that allow edits.
   * The host reads the project from its own store, never from the webview.
   */
  showSavedEditApprovals: {
    command: COMMANDS.sessionShowSavedEditApprovals,
    elements: ['chat.saved-edit-show'],
    needsSession: true,
  },
  /**
   * Remove of that warning (#360): a modal that names the count, then one `DELETE` each, at most 4
   * at a time (SPEC-PERM-09). The host reads the IDs from OpenCode's list again, never from the
   * webview.
   */
  removeSavedEditApprovals: {
    command: COMMANDS.sessionRemoveSavedEditApprovals,
    elements: ['chat.saved-edit-remove'],
    needsSession: true,
  },
  /**
   * The `...` button of the header (SPEC-SES-02, decision 7.1): a Quick Pick of the session
   * actions, which runs the commands Rename, Compact, Delete and Saved approvals
   * (`opencode.approvals.show`, SPEC-PERM-09).
   */
  sessionActions: {
    command: COMMANDS.sessionActions,
    elements: ['chat.session-actions'],
    needsSession: true,
  },
  /**
   * The parent in the header of a subagent's chat editor (SPEC-SUB-06, FR-SUB-03, #299): opens the
   * chat editor of the parent. The host reads the parent from the store, so no ID goes along.
   */
  openParent: {
    command: COMMANDS.sessionOpenParent,
    elements: ['chat.parent-link'],
    needsSession: true,
  },
  /**
   * "from subagent <name>" on a permission or question card (SPEC-SUB-03, FR-SUB-04, #304): opens the
   * chat editor of the subagent that asks. The message names the card; the host takes the subagent
   * from its own pending request, never an ID from the webview.
   */
  openRequester: {
    command: COMMANDS.pendingOpenRequester,
    elements: ['chat.permission-subagent-link', 'chat.form-subagent-link'],
    needsSession: true,
    arg: 'card',
  },
  /**
   * Open of a subagent's line in a task result (SPEC-CHG-10, FR-CHG-11, #303): opens the chat
   * editor of that subagent. The host opens it only if it is a source of the task in its store.
   */
  openTaskSubagent: {
    command: COMMANDS.reviewOpenSubagent,
    elements: ['chat.task-subagent-open'],
    needsSession: true,
    arg: 'subagent',
  },
  /**
   * Open of a subagent block, and its agent name (SPEC-SUB-02, FR-SUB-02, issue 300): opens the chat
   * editor of the call's child. The message names the call (its message and part ID); the host
   * takes the child from the stored tool part, never an ID from the webview.
   */
  openSubagentCall: {
    command: COMMANDS.subagentOpenCall,
    elements: ['chat.subagent-open', 'chat.subagent-agent'],
    needsSession: true,
    arg: 'call',
  },
  /**
   * A row of the list of the "N agents" pill (SPEC-SUB-04, FR-SUB-02, issue 301): opens the chat
   * editor of that running subagent. The message names the child by its session ID; the host checks
   * it is a descendant of the chat's session in its own store before it opens anything.
   */
  openAgent: {
    command: COMMANDS.subagentOpenChild,
    elements: ['chat.agents-option'],
    needsSession: true,
    arg: 'child',
  },
  /**
   * "and N more" at the end of that list (issue 301): the Status Bar's Quick Pick of the sessions
   * (`opencode.session.quickPick`), where every session is, the subagents too.
   */
  showSessions: {
    command: COMMANDS.sessionQuickPick,
    elements: ['chat.agents-more'],
    needsSession: false,
    args: [],
  },
  /**
   * A file link of an answer or a tool row (SPEC-CHAT-12): the host checks the path again and
   * opens the file beside the chat editor. Open file of a task result's row no diff lists sends its
   * `change` instead: the host opens that path under the Git root (#235). From the Command
   * Palette: the focused file link.
   */
  openFile: {
    command: COMMANDS.chatOpenFile,
    elements: ['chat.file-link', 'chat.tool-file-link', 'chat.task-open-file'],
    needsSession: false,
    arg: 'path',
    run: 'openFile',
  },
  /**
   * "Manage saved approvals" of a permission card (SPEC-PERM-09, #173) and the session grants
   * button of the toolbar (#177): the list of the saved approvals of the project and the session
   * grants, for the chat editor's session.
   */
  manageApprovals: {
    command: COMMANDS.approvalsShow,
    elements: [
      'chat.permission-manage-saved',
      'chat.permission-save-confirm-manage',
      'chat.grants-button',
    ],
    needsSession: true,
  },
  /** Edit of a queued message: removed, its text back in the draft (SPEC-CHAT-05, #167). */
  editQueued: {
    command: COMMANDS.queueEdit,
    elements: ['chat.queue-edit'],
    needsSession: true,
    arg: 'item',
  },
  /** Remove of a queued message (SPEC-CHAT-05). */
  removeQueued: {
    command: COMMANDS.queueRemove,
    elements: ['chat.queue-remove'],
    needsSession: true,
    arg: 'item',
  },
  /** "Remove all" of the queue (SPEC-CHAT-05). */
  removeAllQueued: {
    command: COMMANDS.queueRemoveAll,
    elements: ['chat.queue-remove-all'],
    needsSession: true,
  },
  /** "Send queue now" of held messages: the oldest is steered, all go (SPEC-CHAT-07, probe P1). */
  sendQueueNow: {
    command: COMMANDS.queueSendNow,
    elements: ['chat.queue-send-now'],
    needsSession: true,
  },
  /** "Send all" of the question: the held messages first, then the draft (decision 2.1). */
  sendAll: {
    command: COMMANDS.queueSendAll,
    elements: ['chat.queue-send-all'],
    needsSession: true,
    run: 'sendAll',
  },
  /** "Remove held and send" of the question (decision 2.1). */
  removeHeldAndSend: {
    command: COMMANDS.queueRemoveHeldAndSend,
    elements: ['chat.queue-remove-held'],
    needsSession: true,
    run: 'removeHeldAndSend',
  },
  /**
   * The `+` of the input toolbar (SPEC-CHAT-09, #168): a Quick Pick of "Files and Folders...",
   * "Selection" and "Open Editors..." whose choice the host adds to the chat editor's chips.
   */
  addContext: {
    command: COMMANDS.chatAddContext,
    elements: ['chat.context-add'],
    needsSession: true,
  },
  /** The remove button of a chip (SPEC-CHAT-09): the chat editor drops the chip (`run`). */
  removeContext: {
    command: COMMANDS.chatRemoveContext,
    elements: ['chat.context-chip-remove'],
    needsSession: false,
    arg: 'block',
    run: 'removeContext',
  },
  /**
   * The model picker (SPEC-CFG-07, #204): an option of its list switches the model (`model`); the
   * toolbar button and the model in the header open the list in the page. From the Command Palette
   * the command shows a Quick Pick of the same entries.
   */
  selectModel: {
    command: COMMANDS.sessionSelectModel,
    elements: ['chat.model-picker', 'chat.model', 'chat.model-option'],
    needsSession: true,
    arg: 'model',
  },
  /**
   * The agent picker (SPEC-CFG-07): an option of its list switches the agent (`agent`); the toolbar
   * button and the agent in the header open the list in the page. From the Command Palette the
   * command shows a Quick Pick of the same entries (#204).
   */
  selectAgent: {
    command: COMMANDS.sessionSelectAgent,
    elements: ['chat.agent-picker', 'chat.agent', 'chat.agent-option'],
    needsSession: true,
    arg: 'agent',
  },
  /**
   * The `/` of the input toolbar (SPEC-CHAT-08): `/` goes to the start of the text and the list of
   * slash commands opens (`run`).
   */
  slashCommands: {
    command: COMMANDS.chatSlashCommands,
    elements: ['chat.commands-button'],
    needsSession: true,
    run: 'slashCommands',
  },
} as const satisfies Record<string, WebviewAction>;

/**
 * A subagent's header names at most this many sessions of its chain (SPEC-SUB-06, #299): the first
 * ("main"), then "…" if some are left out, then the last ones, the parent at the end.
 */
export const PARENT_CHAIN_NAMES = 3;

/** A name of the header's subagent line is cut to this many characters (a title can be any length). */
export const PARENT_NAME_LENGTH = 200;

/** Longer block keys are no keys of the webview. */
export const MAX_BLOCK_LENGTH = 1024;

/** Texts longer than this (in UTF-16 units) are dropped: a draft, a message, a copy. */
export const MAX_TEXT_LENGTH = 1_048_576;

/**
 * A message to send is at most this long (in UTF-16 units, 256 Ki): far more than anyone types,
 * enough for a pasted log, and a bound on what untrusted webview input can make the host send.
 * The webview says so and keeps a longer draft; the host drops a longer `send`.
 */
export const MAX_PROMPT_LENGTH = 262_144;

/**
 * A card lists this many targets, patterns and commands at most, then "and 4800 more" (#98): a card
 * of 1000 requests with many resources each stays small to post and to draw. "Allow all" of a shell
 * card of more requests asks first (#135).
 */
export const PENDING_LIST_LENGTH = 200;

/** Feedback for the agent with a deny is at most this long (in UTF-16 units). */
export const MAX_FEEDBACK_LENGTH = 10_000;

/**
 * A deny confirms at most this many requests of a step, and a card holds at most this many
 * requests ("Allow all", #98; a larger group goes on on the next card): more is no step of a real
 * turn.
 */
export const MAX_STEP = 1000;

/**
 * A form card shows at most this many fields, and a question's block in the history this many
 * questions: more is no form a person fills in. An answer names no more keys.
 */
export const MAX_FORM_FIELDS = 100;

/** A field shows at most this many choices, then "and N more". */
export const MAX_FORM_OPTIONS = 1000;

/**
 * The texts of an answer are at most this long in all (in UTF-16 units, as a message to send): a
 * bound on what untrusted webview input can make the host send. The card says so.
 */
export const MAX_ANSWER_LENGTH = MAX_PROMPT_LENGTH;
