// The chat editor controller (SPEC-CHAT-01, overview §3.2): one webview panel per session in an
// editor tab, the serializer that brings them back after a reload (SPEC-INST-09), and the host
// side of the protocol. The decisions live in the modules next to this one: checks.ts (untrusted
// sender), html.ts (content security policy), view.ts (what the webview shows), strings.ts.
import { lstat } from 'node:fs/promises';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import type { Connection } from '../api/connection';
import { OpenCodeError } from '../api/errors';
import { isRecord } from '../api/json';
import type { CommandCatalog, CommandState } from '../api/commands';
import type { PickerCatalog, PickerState } from '../api/pickers';
import type { ProviderCheck } from '../api/providers';
import { COMMANDS, CONTEXT, VIEW_TYPES } from '../ids';
import type { Logger } from '../log/logger';
import { plural } from '../plural';
import type { OpenTarget, SessionOpeners } from '../sessions/actions';
import { type Message, subagentChild, type ToolPart, turnsOf } from '../store/model';
import type { SessionStore, StoreChange } from '../store/store';
import { signalLabel } from '../notify/signals';
import { notifyText } from '../ui/safeText';
import { viewDescription } from '../ui/sessionsWelcome';
import { Throttle } from '../ui/throttle';
import type { Decision, ReplyAllOptions, ReplyOptions } from '../permissions/broker';
import type { FormOutcome } from '../permissions/forms';
import type { ActionOutcome, EditOutcome, QueueOutcome, SendOutcome } from './actions';
import {
  actionOf,
  checkWebviewMessage,
  externalUrl,
  heldFileRefOf,
  isId,
  parseAnswer,
  parseSavedState,
  savedDraft,
  savedSessionID,
} from './checks';
import {
  ChangeSizes,
  changeCount,
  type PanelAsks,
  type PanelSource,
  type PanelTurn,
  panelGroups,
  panelTurns,
  shownChanges,
  type TurnEnd,
  turnEnds,
} from './changes';
import { type ContextRecheck, relativeLabel, stayedWarning } from './contextCommands';
import { ContextGrants, type GrantPersistence } from './contextGrants';
import { contextKey } from './contextItems';
import { MentionSession, type MentionTarget } from './mentions';
import { FileResolver, type FileRoots, resolvedCandidates } from './files';
import { findGitRoot } from '../review/openEditors';
import { fromRoot } from '../review/revert';
import { chatPage, newNonce, WEBVIEW_DIR, WEBVIEW_SCRIPT, WEBVIEW_STYLE } from './html';
import { MAX_PATH_LENGTH } from './paths';
import { viewModels } from './pickerCommands';
import {
  type AddContextMessage,
  type AddDraftMessage,
  type ChangesGroupQuery,
  type ContextItem,
  type DiffMessage,
  type DiffQueryMessage,
  type DiffView,
  type FormValue,
  type HeldChoice,
  type HostMessage,
  MAX_CONTEXT_ITEMS,
  PROTOCOL,
  RANGE_SEPARATOR,
  rangeKey,
  type ResultAction,
  type ResultMessage,
  type RunMessage,
  SHOWN_CHANGES,
  type ThemeKind,
  type ToolDiffCall,
  type ViewAgentList,
  type ViewApprovalMode,
  type ViewMessage,
  type ViewReviewMode,
  type ViewSavedEdits,
  type ViewSlashCommand,
  type ViewTaskResult,
  type ViewTurnChanges,
  type WebviewMessage,
  type WebviewRunAction,
} from './protocol';
import { queuedItems } from './queue';
import { showRunningAgents } from './runningAgentsPick';
import { toolDiff } from './toolDiffs';
import { toolFile } from './tools';
import {
  findTodo,
  latestTodo,
  TODO_TOOL,
  todoBefore,
  type TodoList,
  viewTodoChanges,
} from './todo';
import { type ClientCommand, slashCall, viewCommands } from './slash';
import type { CommandRun, Confirmation } from './slashCommands';
import type { RevertControl } from '../review/revertCommands';
import type { AcceptAnswer, TaskPlacement } from '../review/summary';
import { chatStrings } from './strings';
import icons from './tab-icons.json';
import {
  type HeldView,
  PatchTracker,
  sessionChoice,
  tabTitle,
  type ViewState,
  viewAgents,
  viewConnection,
  viewHistory,
  viewMessage,
  viewSession,
} from './view';

const t = vscode.l10n.t;

/** SPEC-API-10: store changes reach a chat editor at most every 50 ms. */
export const PATCH_INTERVAL_MS = 50;

/**
 * Send, Stop, Retry, "Compact and retry" and the queue (actions.ts, `ChatActionRunner`). Without
 * them the host answers each with a failed `result`.
 */
export interface ChatActions {
  /**
   * Sends or queues a message (SPEC-CHAT-05) with the context items of the chips row (SPEC-CHAT-09),
   * checked again before they go; `held`: what happens to held messages (SPEC-CHAT-07).
   */
  send(
    sessionID: string,
    text: string,
    items?: readonly ContextItem[],
    held?: HeldChoice,
  ): Promise<SendOutcome>;
  cancel(sessionID: string): Promise<ActionOutcome>;
  retry(sessionID: string, messageID: string | undefined): Promise<ActionOutcome>;
  compactAndRetry(sessionID: string, messageID: string | undefined): Promise<ActionOutcome>;
  /** "Continue" of an interrupted session (SPEC-INST-07). */
  continueInterrupted(sessionID: string): Promise<ActionOutcome>;
  /**
   * One of OpenCode's commands with its argument and the context items (SPEC-CHAT-08), queued as a
   * send is (SPEC-CHAT-05, -07).
   */
  command?(
    sessionID: string,
    name: string,
    text: string,
    items?: readonly ContextItem[],
    held?: HeldChoice,
  ): Promise<SendOutcome>;
  /** A Stop of the session is under way: its Stop buttons say "Stopping..." (SPEC-CHAT-07). */
  stopping?(sessionID: string): boolean;
  onDidChangeStopping?(listener: (sessionID: string) => void): { dispose(): void };
  /**
   * Edit of a queued message (SPEC-CHAT-05): removed, its text for the draft and its chips for the
   * row (#194); `room`: how many chips the row can still take.
   */
  editQueued?(
    sessionID: string,
    inboxID: string | undefined,
    room?: () => number,
  ): Promise<EditOutcome>;
  /** Remove of a queued message (SPEC-CHAT-05). */
  removeQueued?(sessionID: string, inboxID: string | undefined): Promise<QueueOutcome>;
  /** "Remove all" of the queue (SPEC-CHAT-05). */
  removeAllQueued?(sessionID: string): Promise<ActionOutcome>;
  /** "Send queue now" of the held messages (SPEC-CHAT-07). */
  sendQueueNow?(sessionID: string): Promise<ActionOutcome>;
}

/**
 * Answers to permission requests (permissions/broker.ts, `PermissionBroker`). Without it the host
 * answers each with a failed `result`.
 */
export interface PermissionReplies {
  /** The request if it is pending in the session tree of `rootID`, else undefined. */
  pendingIn(rootID: string, requestID: string): { sessionID: string } | undefined;
  reply(
    rootID: string,
    requestID: string,
    decision: Decision,
    options?: ReplyOptions,
  ): Promise<ActionOutcome>;
  /**
   * "Allow all" and Save of a card of several requests: each that is still pending (#98).
   * `unlisted`: the user confirmed an "Allow all" of more commands than the card lists (#135).
   */
  replyAll(
    rootID: string,
    requestIDs: readonly string[],
    decision: Exclude<Decision, 'reject'>,
    options?: ReplyAllOptions,
  ): Promise<ActionOutcome>;
  /**
   * "Allow for this session" of a card (#86): `once` to each request that is still pending, and a
   * grant of their patterns. Without it, it is never offered.
   */
  allowForSession?(rootID: string, requestIDs: readonly string[]): Promise<ActionOutcome>;
  /**
   * Accept of a review card (#358, `PermissionBroker.accept`): `once` to a held edit, with the
   * confirmations of the card (only the webview's message passes them). Without it, never offered.
   */
  accept?(
    rootID: string,
    requestID: string,
    options?: { unlisted?: true; overwrite?: readonly number[] },
  ): Promise<ActionOutcome>;
  /** A reply to the request is on its way: its card waits. */
  replying(requestID: string): boolean;
  onDidChangeReplying(listener: (requestID: string) => void): { dispose(): void };
}

/**
 * Answers to forms (permissions/forms.ts, `FormBroker`, SPEC-PERM-05). Without it the host answers
 * each with a failed `result`.
 */
export interface FormReplies {
  /** The form if it is pending in the session tree of `rootID`, else undefined. */
  pendingIn(rootID: string, formID: string): { sessionID: string } | undefined;
  submit(rootID: string, formID: string, answer: Record<string, FormValue>): Promise<FormOutcome>;
  dismiss(rootID: string, formID: string, reason?: string): Promise<FormOutcome>;
  /** An answer to the form is on its way: its card waits. */
  replying(formID: string): boolean;
  onDidChangeReplying(listener: (formID: string) => void): { dispose(): void };
}

/** What the chat editors need of the held edits (#358). */
export interface HeldEdits extends HeldView {
  /** What the guard knows of a request's files changed. */
  onDidChange?(listener: () => void): { dispose(): void };
  /**
   * The diff of file `index` of a held request pending in the tree of `rootID` (`DiffMessage`
   * without the envelope), cut like any diff; `gone` for anything else.
   */
  diff(
    rootID: string,
    requestID: string,
    index: number,
  ): Omit<DiffMessage, 'type' | 'protocol' | 'seq' | 'turn' | 'path'>;
  /** Open diff of file `index` of a held request pending in the tree of `rootID` (SPEC-CHG-04). */
  openDiff(rootID: string, requestID: string, index: number): Promise<void>;
}

/** The approval modes of the sessions (permissions/modes.ts, `ApprovalModes`). */
export interface ApprovalControl {
  mode(sessionID: string): ViewApprovalMode;
  /** The mode the last switch wants, while its writes are on their way: a switch to it is none. */
  intent(sessionID: string): ViewApprovalMode;
  /** The pending requests a switch to unattended approves. */
  pendingAt(sessionID: string): number;
  set(
    sessionID: string,
    mode: ViewApprovalMode,
  ): Promise<{ ok: true } | { ok: false; error: string; failed: number }>;
  /** Sessions made unattended outside this workspace: not honoured until the user allows it. */
  onDidWidenElsewhere?(listener: (sessionIDs: readonly string[]) => void): { dispose(): void };
  /** OpenCode has the session unattended, not by a choice of this workspace: not honoured. */
  setElsewhere?(sessionID: string): boolean;
  /** It probably came from a switch of this window whose failure was reported. */
  widenedAfterError?(sessionID: string): boolean;
}

/** The review modes of the sessions (permissions/reviewModes.ts, `ReviewModes`). */
export interface ReviewControl {
  mode(sessionID: string): ViewReviewMode;
  /** The mode a switch in progress wants, else the one that counts (the Quick Pick marks it). */
  intent(sessionID: string): ViewReviewMode;
  /**
   * Whether a switch to the mode writes anything: not when the session has it of its own already
   * (or is about to) and so do its subagent sessions. A session that follows the default has none.
   */
  needsWrite(sessionID: string, mode: ViewReviewMode): boolean;
  set(
    sessionID: string,
    mode: ViewReviewMode,
  ): Promise<{ ok: true } | { ok: false; error: string; failed: number }>;
  /** The mode of sessions without one of their own changed (the setting `opencode.reviewMode.default`). */
  onDidChange?(listener: () => void): { dispose(): void };
}

/** The warnings of saved edit approvals (permissions/savedEdits.ts, `SavedEdits`; #360). */
export interface SavedEditWarnings {
  /** What the header of a session's chat editor shows; none: no warning. */
  view(sessionID: string): ViewSavedEdits | undefined;
  /** What a warning shows may have changed (a read or a lookup of a project ended). */
  onDidChange(listener: () => void): { dispose(): void };
  /** A session's chat editor became visible: its project is read again, within the limits. */
  shown?(sessionID: string): void;
}

/** What the chat editors need of the session grants (permissions/grants.ts, `SessionGrants`). */
export interface SessionGrantCounts {
  /** How many patterns the session has grants for. */
  count(sessionID: string): { patterns: number };
  /** A session's grants changed. */
  onDidChange(listener: (sessionID: string) => void): { dispose(): void };
}

/** More sessions widened elsewhere at once than this become one notification. */
export const MAX_WIDENED_NOTICES = 3;

/**
 * File link batches waiting per chat editor (SPEC-CHAT-12): those of the newest messages. The batch
 * of an older message is dropped, so it stays plain text until it asks again (after the next turn).
 */
export const MAX_PENDING_BATCHES = 50;

/**
 * Diff queries of one chat editor answered at once (SPEC-CHG-03, #249): each may read a turn, so a
 * page that asks for many (or a script in it) costs at most this many reads at a time.
 */
export const MAX_DIFF_QUERIES_RUNNING = 4;
/**
 * Diff queries of one chat editor that wait, one per row (`turn`, `path`: the newest query of a
 * row replaces the one waiting). Past it the oldest is answered `failed` without a read.
 */
export const MAX_DIFF_QUERIES_WAITING = 1_000;

/** The end of the key of a turn's changed-files block (`blockKey(message, 'changes', 0)`). */
const CHANGES_BLOCK = '/changes/0';

/** Between the message and the path in the key of a change's row (`blockKey(message, 'change', path)`). */
const CHANGE_BLOCK = '/change/';

/** Why a send with a chip the host did not add to the chat editor is refused. */
const notAddedError = (item: ContextItem) =>
  t(
    'The message was not sent: {0} was not added in this chat editor. Remove it and add it again.',
    notifyText(item.label),
  );

/**
 * The warning of a `/new` for chips the host did not add to the chat editor (#206): they do not go
 * along and stay in the row, named by their label (one, or the count and the first).
 */
const ungrantedWarning = (items: readonly ContextItem[]): string | undefined => {
  const [first] = items;
  if (first === undefined) return undefined;
  return items.length === 1
    ? t(
        '{0} was not added in this chat editor and does not go along. It stays here.',
        notifyText(first.label),
      )
    : t(
        '{0} items were not added in this chat editor and do not go along. They stay here. The first: {1}',
        items.length.toLocaleString(),
        notifyText(first.label),
      );
};

/** An answer of a permission card: a decision, or "Allow for this session" (`session`, #86). */
type CardDecision = Decision | 'session';

/** The `run` action of each answer, for the commands run without a request. */
const ANSWER_RUNS: Record<CardDecision, WebviewRunAction> = {
  once: 'allowOnce',
  session: 'allowForSession',
  always: 'allowAndSave',
  reject: 'deny',
};

export interface ChatEditorDeps {
  extensionUri: vscode.Uri;
  store: SessionStore;
  /** `historyPage`: the read-back of the latest todo list (#392); without it, none. */
  connection: Pick<Connection, 'status' | 'onDidChangeState' | 'loadHistory' | 'loadOlder'> &
    Partial<Pick<Connection, 'historyPage'>>;
  logger: Pick<Logger, 'debug' | 'info' | 'warn'>;
  openers: SessionOpeners;
  /** The lazy start (SPEC-INST-02), without a Notification for a state the editor shows. */
  start(): void;
  actions?: ChatActions;
  /** The provider check (SPEC-CFG-09): its hint shows above the input box; it never blocks Send. */
  providers?: Pick<ProviderCheck, 'state' | 'onDidChange'>;
  /** The permission broker (SPEC-PERM-02, -08). */
  permissions?: PermissionReplies;
  /** The form broker (SPEC-PERM-05). */
  forms?: FormReplies;
  /**
   * The held edits of review mode "per change" (#358): which requests are review cards, what the
   * guard knows of their files, and the diffs of their files (from the pending request only).
   */
  held?: HeldEdits;
  /** The approval modes (SPEC-PERM-04): the picker and the badge show only with them. */
  approval?: ApprovalControl;
  /** The review modes (SPEC-CHG-11): the picker shows only with them. */
  reviewMode?: ReviewControl;
  /**
   * The saved approvals that let edits past review mode "per change" (SPEC-PERM-06, #360,
   * savedEdits.ts): the header's warning shows only with them.
   */
  savedEdits?: SavedEditWarnings;
  /**
   * The models and agents the pickers offer (SPEC-CFG-07): without it, no pickers. The model list
   * of the page reads it again when it opens (`refresh`, #204).
   */
  pickers?: Pick<PickerCatalog, 'state' | 'onDidChange' | 'refresh'>;
  /** The session grants (SPEC-PERM-09, #177): the toolbar's button shows how many a chat has. */
  grants?: SessionGrantCounts;
  /** Sees every message in both directions; only the dev build has one (SPEC-DIST-06). */
  tap?: ChatTap;
  /**
   * Where the context items the host added are kept (SPEC-CHAT-09, chat/contextGrants.ts): the
   * workspace state. Without it, in memory.
   */
  contextGrants?: GrantPersistence;
  /**
   * The check of chips that are in a row already (SPEC-CHAT-09, #206; `recheckContext` of
   * chat/contextCommands.ts): `/new` takes the chips along through it. Without it they stay.
   */
  recheckContext?: (items: readonly ContextItem[]) => Promise<ContextRecheck>;
  /** The slash commands (SPEC-CHAT-08): without them, none are offered or run. */
  commands?: SlashCommands;
  /**
   * `/rename <title>` (SPEC-CHAT-08, #222): renames a session without the input box, as Rename does
   * (`SessionManager.rename`: the same checks and messages). Without it the command says OpenCode is
   * not connected.
   */
  rename?: (sessionID: string, title: string) => Promise<ActionOutcome>;
  /**
   * The revert (SPEC-CHG-07, review/revertCommands.ts): "Revert to before this message", Undo
   * revert, `/undo` and `/redo`. Without it the webview gets no revert strings (no buttons), and the
   * commands say OpenCode is not connected.
   */
  revert?: RevertControl;
  /**
   * The @-mentions (SPEC-CHAT-09, #169; chat/mentionHost.ts): what the popup offers, and the file or
   * folder a pick adds through the checks of the `+`. Without it the webview gets no strings for
   * them and opens no popup for `@`.
   */
  mentions?: MentionProvider;
  /**
   * The review manager (SPEC-CHG-02, -03; #228): the changed files under each answer and their
   * diffs. Without it, no lists and no diffs.
   */
  review?: ChangesSource;
  /**
   * Open diff and Open all (SPEC-CHG-04, #232; review/documents.ts): a change in VS Code's diff
   * editor, a turn's changes in the multi-file diff editor. Without it the commands do nothing.
   */
  diffs?: DiffOpening;
  /**
   * Accept and Discard per file (SPEC-CHG-05, #233; review/discard.ts). Without it the rows show
   * neither button and the commands do nothing.
   */
  reviewActions?: ChangeReview;
  /**
   * The task results (SPEC-CHG-10, #235; review/summary.ts): a task's combined changes under its
   * last answer, with Accept all and Discard all. Without it, no task results.
   */
  tasks?: TaskResultSource;
}

/**
 * A change a row's Accept or Discard takes (#303): `session` a subagent's; `reverted` (#322) and
 * `subagentToo` (#333) as the task results name them (`RowRef`).
 */
export interface RowChange {
  session?: string;
  turn: string;
  path: string;
  reverted?: true;
  subagentToo?: true;
}

/** What the chat editors need of the task results (`TaskResults` has all of it; #235). */
export interface TaskResultSource {
  placements(
    sessionID: string,
    messages: readonly Message[],
    starts: ReadonlySet<string>,
  ): ReadonlyMap<string, TaskPlacement>;
  view(
    sessionID: string,
    placement: TaskPlacement,
    size?: (path: string) => number | undefined,
    options?: { again?: boolean; all?: boolean },
  ): ViewTaskResult;
  has(sessionID: string, from: string, to: string): boolean;
  acceptAll(sessionID: string, from: string, to?: string): Promise<void>;
  discardAll(sessionID: string, from: string, to?: string): Promise<void>;
  /**
   * The row Accept of a change (#286): `accept` at once, unless its path changed again after its
   * task, which a modal asks about first (Open diff, Accept anyway, Cancel); `cancel` without one.
   */
  askAccept?(sessionID: string, turn: string, path: string): Promise<AcceptAnswer>;
  onDidChange(listener: (sessionID: string, key?: string) => void): { dispose(): void };
  /** A chat editor of the session closed: what its task results showed may go (review 2). */
  forget?(sessionID: string): void;
  /**
   * The changes behind a task row (#303): each source of the task (the root, its subagents) whose
   * set has the path; `listedOnly`: only those a diff lists. Undefined: the row's own change (no such
   * task); empty: nothing to act on (#322: a task a revert took back never takes the root's own).
   * `reverted` (#322): a Discard that conflicts writes nothing. `subagentToo` (#333): a subagent
   * with no change of its own here (deleted since, or one of "N more") changed the path too; a
   * Discard leaves its change, and its message says so.
   */
  rowRefs?(
    rootID: string,
    key: string,
    path: string,
    options?: { listedOnly?: boolean },
  ): Promise<readonly RowChange[] | undefined>;
  /**
   * The row Accept of a task row (#333): the parts of subagents with no change of their own here
   * (deleted since, or one of "N more") that changed the path count as accepted, also where the
   * main session's Discard left them open.
   */
  acceptParts?(rootID: string, key: string, path: string): void;
  /**
   * Whether a Discard of the main session's own change of a path in a turn (an answer's row,
   * outside the task result) leaves a subagent's part of it under the main session open (#334,
   * review 1 of #335, N3): its message then says so (`subagentToo`).
   */
  subagentToo?(rootID: string, turn: string, path: string): boolean;
  /**
   * Whether a revert takes the task `key` back now (#334, review 2 of #322, N-e): an action the
   * webview sent from a reverted task result is refused once Undo revert brought the task back.
   * Undefined for no such task.
   */
  takenBack?(rootID: string, key: string): boolean | undefined;
  /**
   * Whether the turn of the subagent session lies in a source of a task its root's revert took back
   * (#322, review 2 R2-M1): its own row's Discard then offers no restore.
   */
  revertedSource?(childID: string, turn: string): boolean;
  /** Whether a task row of the root names the path (#303), its own or a subagent's. */
  hasRow?(
    rootID: string,
    key: string,
    path: string,
    hasChange: (sessionID: string, key: string, path: string) => boolean,
  ): boolean;
  /** The sources of a task by its rows' key, the root first (#303: Open all). */
  sources?(rootID: string, key: string): readonly { sessionID: string; key: string }[];
  /** The source of the task `key` whose session is `childID` (#303), if the task has it. */
  sourceOf?(
    rootID: string,
    key: string,
    childID: string,
  ): { sessionID: string; key: string } | undefined;
}

/** What the chat editors need for Accept and Discard (`ReviewActions` has both; #233). */
export interface ChangeReview {
  /** `session` (#303): a subagent's change of a task row, in its own session. */
  accept(sessionID: string, changes: readonly RowChange[]): Promise<void>;
  discard(sessionID: string, changes: readonly RowChange[]): Promise<void>;
}

/** What the chat editors need for Open diff and Open all (`DiffOpener` has both; #232). */
export interface DiffOpening {
  openDiff(
    sessionID: string,
    turn: string,
    path: string,
    viewColumn?: vscode.ViewColumn,
  ): Promise<void>;
  /** `more` (#303): the sets of a task's subagents, each in its own session, opened along. */
  openAll(
    sessionID: string,
    turn: string,
    more?: readonly { sessionID: string; key: string }[],
  ): Promise<void>;
}

/** What the chat editors need of the review manager (`ReviewManager` has all of it; #228). */
export interface ChangesSource {
  viewChanges(sessionID: string, turn: string, page?: number): ViewTurnChanges | undefined;
  hasChange(sessionID: string, turn: string, path: string): boolean;
  diff(
    sessionID: string,
    turn: string,
    path: string,
    view: DiffView,
  ): Promise<Omit<DiffMessage, 'type' | 'protocol' | 'seq'> | undefined>;
  onDidChange(listener: (sessionID: string, turn: string) => void): { dispose(): void };
  /**
   * The session's changes panel (SPEC-CHG-02 per session, #254; `PanelSource` of changes.ts).
   * Without them no "Changes" button and no panel.
   */
  cachedPaths?: PanelSource['cachedPaths'];
  reviewedOf?: PanelSource['reviewedOf'];
  running?: PanelSource['running'];
  peekChanges?: PanelSource['peekChanges'];
}

/** What the chat editors need of the @-mentions (SPEC-CHAT-09, #169). */
export interface MentionProvider {
  search(query: string, signal: AbortSignal): Promise<MentionTarget[]>;
  /** Adds a picked file or folder to the chips of the chat editor of `sessionID`, checked. */
  add(sessionID: string, candidate: { kind: 'file' | 'folder'; path: string }): Promise<void>;
}

/** What the chat editors need for the slash commands (SPEC-CHAT-08). */
export interface SlashCommands {
  /** OpenCode's commands (`CommandCatalog`). */
  catalog: Pick<CommandCatalog, 'state' | 'has' | 'onDidChange'>;
  /**
   * Whether OpenCode's command may run now with its argument, in the session's folder: refused
   * (an argument with `` !` ``, another question open), allowed before, or allowed in the modal now
   * (#170: a command's template can run shell commands without a permission request, the argument
   * included). `done()` once it was delivered keeps a Run of the modal.
   */
  confirm: (run: CommandRun) => Promise<Confirmation>;
}

/**
 * Looks at the messages between the host and the chat editors (SPEC-DIST-06: the protocol log of
 * the dev build). It may not change a message or keep it. `sessionID` is the session of the chat
 * editor.
 */
export interface ChatTap {
  toWebview(sessionID: string, message: unknown): void;
  fromWebview(sessionID: string, message: unknown): void;
}

const TYPES = new Set([
  'ready',
  'send',
  'cancel',
  'command',
  'copy',
  'openLink',
  'stateSaved',
  'loadOlder',
  'inputFocus',
  'pageFocus',
  'resolvePaths',
  'mentionQuery',
  'mentionPick',
  'modelsQuery',
  'diffQuery',
  'changesQuery',
]);

function themeKind(kind: vscode.ColorThemeKind): ThemeKind {
  switch (kind) {
    case vscode.ColorThemeKind.Light:
      return 'light';
    case vscode.ColorThemeKind.HighContrast:
      return 'highContrast';
    case vscode.ColorThemeKind.HighContrastLight:
      return 'highContrastLight';
    default:
      return 'dark';
  }
}

/** One open chat editor. */
class ChatPanel {
  /** The webview loaded and asked for `init`; false again while the panel is hidden. */
  ready = false;
  /** A `/new` with chips is running (it creates a session and moves the chips, `moveContext`). */
  newRunning = false;
  /** Focus the input box once the webview is ready. */
  focusPending = false;
  /**
   * Focus a pending card once the webview is ready: the next (`opencode.pending.focusNext`) or the
   * first (`focusPending`: the Quick Pick, a notification's "Open").
   */
  cardFocusPending: 'next' | 'first' | undefined = undefined;
  /** Drafts of merged chat editors and of edited queued messages, for the webview once it is ready. */
  readonly draftsPending: AddDraftMessage[] = [];
  /** Chips of Send to OpenCode (SPEC-CHAT-09), for the webview once it is ready. */
  readonly contextPending: AddContextMessage[] = [];
  /** The number of the last `addContext` posted to the page, live or after its `init` (#215). */
  postedSeq = 0;
  /**
   * `postedSeq` when the page last said `ready` (#215): a page that loads again (a hidden tab shown)
   * has applied every add posted before or lost it with its teardown, so its saved states take out
   * the items of those adds they do not list.
   */
  coveredSeq = 0;
  /**
   * The chips of the row as its last saved state listed them (agents included), and the number of
   * the last add it applied (review 1 of #194): what Edit of a queued message may still add.
   */
  savedChips = 0;
  savedSeq = 0;
  /** The adds made since, with how many items each brought: not in a saved state yet. */
  readonly chipAdds: { seq: number; count: number }[] = [];
  /** The panel was closed: nothing is posted to it any more. */
  disposed = false;
  /** Results that came while the webview was hidden: it gets them after its next `init`. */
  readonly resultsPending: ResultMessage[] = [];
  /** The input box has the focus (the webview says so): the context key of Enter and Escape. */
  inputFocused = false;
  /**
   * The page has the focus outside its fields and lists (the webview says so, `pageFocus`): the
   * context key of F2 and Delete (issue 202).
   */
  pageFocused = false;
  /** The store had the session once: when it is gone, it was deleted. */
  seen = false;
  deleted = false;
  /** An older page of the history is on its way (SPEC-API-10). */
  loadingOlder = false;
  /**
   * The read-back of the latest todo list (SPEC-CHAT-13, #392): started once per chat editor, when
   * its history first has messages and none of them holds a list; aborted when the panel closes.
   * `todoFound` is what it found, shown while the loaded messages have no list of their own.
   */
  todoLookback: AbortController | undefined;
  todoLooked = false;
  todoFound: TodoList | undefined;
  /** The first message of the loaded history with a completed `todowrite` call (`versionOf`). */
  todoFirst: string | undefined;
  /** When the panel opened: a todo list written since is an update the page announces. */
  readonly openedAt = Date.now();
  /**
   * Candidates of file links waiting to be checked, by message (SPEC-CHAT-12): a newer batch of a
   * message replaces the one waiting, so there is at most one per message, and at most
   * `MAX_PENDING_BATCHES` (the newest) in all.
   */
  readonly pathsPending = new Map<string, string[]>();
  /** A batch is being checked: one at a time per chat editor. */
  checkingPaths = false;
  /** The newest @-mention query and what the newest answers offered (SPEC-CHAT-09, #169). */
  readonly mentions = new MentionSession();
  /** The newest query of the model list (SPEC-CFG-07, #204): only it is answered. */
  modelsSeq = -1;
  /**
   * The filter of the newest query ('' for none, #218): what every answer to it, also one that a
   * change of the lists sends later, is filtered by. It goes with `modelsSeq`, never alone.
   */
  modelsFilter = '';
  /**
   * The read of the catalog that the newest query that opened the list started, while it runs (#218):
   * a query of the open list waits for it, so its answer is never made of the catalog before it.
   */
  modelsReading: Promise<void> | undefined;
  /**
   * What the newest answer was made of: its query, the lists (`PickerCatalog.state`) and the
   * current model. The answer is sent again when the lists or the current model change.
   */
  modelsSent: { seq: number; lists: unknown; current: string } | undefined;
  /**
   * How often each turn's changes changed (a read came, a review state, a size; #228): part of the
   * version of the message that ends the turn, so that a patch sends it again.
   */
  readonly changesRevision = new Map<string, number>();
  /**
   * The turns whose changes the chat editor shows (the turns of its history that end in an answer):
   * a diff query names one of them, or none (#249).
   */
  turns: ReadonlySet<string> = new Set();
  /**
   * The messages that end a turn of its history (the keys of `turnEnds`): "Show all" names one of
   * them, or none; `changesAll` keeps only these (#249).
   */
  turnEndIDs: ReadonlySet<string> = new Set();
  /**
   * Where the tasks' results show (SPEC-CHG-10, #235): the placement by the ID of the answer it goes
   * under, made at every patch; how often the session's tasks changed (a record, the flag); how
   * often each task's rows changed (by rows' key; review 1, I2); and the results shown once (by
   * message and key): those are sent again without a read.
   */
  placements: ReadonlyMap<string, TaskPlacement> = new Map();
  tasksRevision = 0;
  readonly taskRevision = new Map<string, number>();
  readonly tasksShown = new Set<string>();
  /** Diff queries waiting, the newest per row (`MAX_DIFF_QUERIES_WAITING`), and the rows running. */
  readonly diffsWaiting = new Map<string, DiffQueryMessage>();
  readonly diffsRunning = new Set<string>();
  /**
   * The answers (by message ID) whose changed-files block "Show all" opened: their binary files'
   * sizes are read for every row, not only the first `SHOWN_CHANGES` (#249). Only messages that end
   * a turn (`turnEndIDs`), pruned at every patch: at most one per turn of the history.
   */
  readonly changesAll = new Set<string>();
  /**
   * The session's changes panel (SPEC-CHG-02 per session, #254): the turns it lists and the
   * header's count, made again only when `changesKey` changes (a turn, a read, a review state).
   */
  panelTurns: readonly PanelTurn[] = [];
  changeCount = 0;
  changesKey = '';
  /** The page's panel is open: its newest query (`changesQuery`), and what was sent for it last. */
  panelQuery: { seq: number; groups: readonly ChangesGroupQuery[] } | undefined;
  panelKey = '';
  /**
   * What the newest query read and asked for (review 1 of #254): each turn once, each size once;
   * a new query starts anew.
   */
  panelAsks: PanelAsks = { read: new Set(), sized: new Map() };
  /**
   * The last paths the cache listed for each turn of the history (review 1 of #254): the header's
   * count and a group's files stay as they were when the cache lets a turn go.
   */
  readonly knownPaths = new Map<string, readonly string[]>();
  readonly tracker = new PatchTracker();
  readonly throttle: Throttle;
  readonly disposables: vscode.Disposable[] = [];
  private icon = '';

  constructor(
    readonly sessionID: string,
    readonly panel: vscode.WebviewPanel,
    flush: (chat: ChatPanel) => void,
    private readonly tap?: ChatTap,
  ) {
    this.throttle = new Throttle(() => flush(this), PATCH_INTERVAL_MS);
  }

  /** Nothing of the page has the focus: it (re)loaded, was hidden or closed (issue 202). */
  unfocused(): void {
    this.inputFocused = false;
    this.pageFocused = false;
  }

  /** Tab title and icon (SPEC-CHAT-01); set only when they change. */
  setTab(title: string, icon: string, extensionUri: vscode.Uri): void {
    const cut = tabTitle(title);
    if (this.panel.title !== cut) this.panel.title = cut;
    if (this.icon === icon) return;
    this.icon = icon;
    this.panel.iconPath = {
      light: vscode.Uri.joinPath(extensionUri, 'dist', 'icons', `${icon}-light.svg`),
      dark: vscode.Uri.joinPath(extensionUri, 'dist', 'icons', `${icon}-dark.svg`),
    };
  }

  post(message: HostMessage): void {
    this.tapped('toWebview', message);
    void this.panel.webview.postMessage(message);
  }

  /** An add of chips (SPEC-CHAT-09), with its number kept as the last one posted (#215). */
  postContext(message: AddContextMessage): void {
    this.post(message);
    this.postedSeq = Math.max(this.postedSeq, message.seq ?? 0);
  }

  /** A message that is none of the protocol's, for the dev tools (SPEC-DIST-06). */
  postRaw(message: object): void {
    this.tapped('toWebview', message);
    void this.panel.webview.postMessage(message);
  }

  /** Shows the tap a message; a tap that throws never costs a message (SPEC-DIST-06). */
  tapped(direction: keyof ChatTap, message: unknown): void {
    try {
      this.tap?.[direction](this.sessionID, message);
    } catch {
      // The tap is a debugging aid; the message goes on.
    }
  }
}

export class ChatEditors implements vscode.Disposable {
  private readonly panels = new Map<string, ChatPanel>();
  private readonly disposables: { dispose(): void }[] = [];
  /**
   * The list of slash commands the chat editors got, and the catalog state it was made from: made
   * again only when that changes, so a patch sends it only then (compared by identity).
   */
  private commandList: { from: CommandState; list: ViewSlashCommand[] } | undefined;
  /**
   * The agent list the chat editors got (#188), the picker state it was made from, and its JSON: a
   * new object only when the agents changed, so a patch sends it only then (compared by identity)
   * and a change of the models alone sends nothing.
   */
  private agentCache: { from: PickerState; json: string; list: ViewAgentList } | undefined;
  /** The value of the context key `opencode.chat.inputFocused` last set. */
  private inputContext = false;
  /** The value of the context key `opencode.chat.pageFocused` last set. */
  private pageContext = false;
  private readonly activeEmitter = new vscode.EventEmitter<string | undefined>();
  private active: string | undefined;
  /**
   * The sessions of the open chat editors, the most recently active first (SPEC-CHAT-09): where Send
   * to OpenCode adds its chips.
   */
  private readonly recent: string[] = [];
  /** The session of the active chat editor changed (undefined: no chat editor is active). */
  readonly onDidChangeActiveSession = this.activeEmitter.event;
  private readonly openEmitter = new vscode.EventEmitter<void>();
  /** A chat editor opened or closed: the Status Bar counts the open ones (SPEC-SES-03). */
  readonly onDidChangeOpenSessions = this.openEmitter.event;
  /** The column of the text editor that was active last: file links open there (SPEC-CHAT-12). */
  private lastTextColumn: vscode.ViewColumn | undefined;
  /** The context items the host added to each session's chips row: all a send may carry (SPEC-CHAT-09). */
  private readonly grants: ContextGrants;
  /** The sizes of binary changed files (FR-CHG-18, #228), read on the host. */
  private readonly sizes: ChangeSizes;

  constructor(private readonly deps: ChatEditorDeps) {
    this.grants = new ContextGrants(deps.contextGrants);
    this.sizes = new ChangeSizes(
      (sessionID, paths) => this.changeSizes(sessionID, paths),
      (sessionID, turn) => this.changesChanged(sessionID, turn),
    );
    this.disposables.push(this.sizes);
    if (deps.review) {
      this.disposables.push(
        deps.review.onDidChange((sessionID, turn) => this.changesChanged(sessionID, turn)),
      );
    }
    if (deps.tasks) {
      this.disposables.push(
        deps.tasks.onDidChange((sessionID, key) => this.tasksChanged(sessionID, key)),
      );
    }
    this.disposables.push(
      this.activeEmitter,
      this.openEmitter,
      deps.openers.register((sessionID, target) => this.open(sessionID, target)),
      // SPEC-API-05 step 3: every resync fetches the history of the open chat editors.
      deps.store.registerOpenSessions(() => this.panels.keys()),
      vscode.window.registerWebviewPanelSerializer(VIEW_TYPES.chat, {
        deserializeWebviewPanel: (panel, state) => this.restore(panel, state),
      }),
      vscode.commands.registerCommand(COMMANDS.chatClose, (sessionID?: unknown) =>
        this.close(sessionID),
      ),
      vscode.commands.registerCommand(
        COMMANDS.chatCopyCode,
        (sessionID?: unknown, args?: unknown) => this.copyCode(sessionID, args),
      ),
      // SPEC-CHAT-10 (#390): the diagram named in `{block}`, else the focused one, shows its source.
      vscode.commands.registerCommand(
        COMMANDS.chatToggleDiagramSource,
        (sessionID?: unknown, args?: unknown) => this.run('toggleDiagramSource', sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.chatToggleBlock,
        (sessionID?: unknown, args?: unknown) => this.run('toggleBlock', sessionID, args),
      ),
      vscode.commands.registerCommand(COMMANDS.chatShowAll, (sessionID?: unknown, args?: unknown) =>
        this.run('showAll', sessionID, args),
      ),
      // SPEC-CHG-03 (#228): the diff named in `{block}`, else the focused one, switches between the
      // whole file and the compact diff.
      vscode.commands.registerCommand(
        COMMANDS.reviewToggleWhole,
        (sessionID?: unknown, args?: unknown) => this.run('toggleWhole', sessionID, args),
      ),
      // SPEC-CHAT-04 (#234): the file of the tool call named in `{block}`, else the focused one, in the
      // answer's list of changed files.
      vscode.commands.registerCommand(
        COMMANDS.chatRevealChange,
        (sessionID?: unknown, args?: unknown) => this.revealChange(sessionID, args),
      ),
      // SPEC-CHG-04 (#232): the change `{turn, path}` or the turn `{turn}` of a session, else the
      // focused row or block of the active chat editor. What opens, the review manager decides: only
      // a change it lists, a file in a workspace folder (review/documents.ts).
      vscode.commands.registerCommand(
        COMMANDS.reviewOpenDiff,
        (sessionID?: unknown, args?: unknown) => this.openDiff(sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.reviewOpenAll,
        (sessionID?: unknown, args?: unknown) => this.openAll(sessionID, args),
      ),
      // SPEC-CHG-05 (#233): the change `{turn, path}` of a session, else the focused row of the
      // active chat editor. What is accepted or discarded, review/discard.ts decides: only a change
      // the review manager lists.
      vscode.commands.registerCommand(
        COMMANDS.reviewAccept,
        (sessionID?: unknown, args?: unknown) => this.review('accept', sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.reviewDiscard,
        (sessionID?: unknown, args?: unknown) => this.review('discard', sessionID, args),
      ),
      // SPEC-CHG-10, FR-CHG-11 (#235): Accept all and Discard all of the task `{turn, to}` of a
      // session, else of the focused task result of the active chat editor. Only a task the summary
      // recorded (review/summary.ts).
      // SPEC-CHG-10 (#303): the chat editor of a subagent of a task, from its line in the result.
      vscode.commands.registerCommand(
        COMMANDS.reviewOpenSubagent,
        (sessionID?: unknown, args?: unknown) => this.openTaskSubagent(sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.reviewAcceptAll,
        (sessionID?: unknown, args?: unknown) => this.taskAll('acceptAll', sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.reviewDiscardAll,
        (sessionID?: unknown, args?: unknown) => this.taskAll('discardAll', sessionID, args),
      ),
      // SPEC-CHG-02 per session (#254): the chat editor opens or closes its changes panel, at the
      // group and page `{block}` names. The page asks for what it shows (`changesQuery`).
      vscode.commands.registerCommand(
        COMMANDS.reviewShowChanges,
        (sessionID?: unknown, args?: unknown) => this.run('showChanges', sessionID, args),
      ),
      // SPEC-API-10: the next older page of the history ("Load earlier messages" of the panel).
      vscode.commands.registerCommand(COMMANDS.chatLoadOlder, (sessionID?: unknown) => {
        const chat = this.target(sessionID);
        if (chat) this.loadOlder(chat);
      }),
      vscode.commands.registerCommand(COMMANDS.chatJumpToLatest, (sessionID?: unknown) =>
        this.run('jumpToLatest', sessionID, undefined),
      ),
      // SPEC-CHAT-13 (#392): the chat editor opens or closes the list of its todo line.
      vscode.commands.registerCommand(COMMANDS.chatToggleTodo, (sessionID?: unknown) =>
        this.run('toggleTodo', sessionID, undefined),
      ),
      // SPEC-CHAT-09: the chat editor drops the chip named in `{block}`, else the focused or last one.
      vscode.commands.registerCommand(
        COMMANDS.chatRemoveContext,
        (sessionID?: unknown, args?: unknown) => this.run('removeContext', sessionID, args),
      ),
      // SPEC-CHAT-08: the chat editor puts `/` at the start of its text and opens the list.
      vscode.commands.registerCommand(COMMANDS.chatSlashCommands, (sessionID?: unknown) =>
        this.run('slashCommands', sessionID, undefined),
      ),
      // SPEC-CHAT-12: any caller's path is checked again (files.ts); without one, the focused link.
      vscode.commands.registerCommand(
        COMMANDS.chatOpenFile,
        (sessionID?: unknown, args?: unknown) => this.openFile(sessionID, args),
      ),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor?.viewColumn !== undefined) this.lastTextColumn = editor.viewColumn;
      }),
      // SPEC-CHAT-05: the chat editor posts its draft (`send`), unless it cannot be sent now.
      vscode.commands.registerCommand(COMMANDS.chatSend, (sessionID?: unknown) =>
        this.run('send', sessionID, undefined),
      ),
      vscode.commands.registerCommand(COMMANDS.chatCancel, (sessionID?: unknown) =>
        this.cancel(sessionID),
      ),
      // SPEC-SUB-06 (#299): a subagent's chat editor, only for a descendant of the session named, and
      // its parent link, read from the store.
      vscode.commands.registerCommand(COMMANDS.subagentOpen, (args?: unknown) =>
        this.openSubagent(args),
      ),
      vscode.commands.registerCommand(COMMANDS.sessionOpenParent, (sessionID?: unknown) =>
        this.openParent(sessionID),
      ),
      vscode.commands.registerCommand(COMMANDS.chatFocusInput, (sessionID?: unknown) => {
        const chat = this.target(sessionID);
        if (!chat) return;
        // The page takes the focus only once it has it (#457): VS Code gives it to the chat editor.
        chat.panel.reveal(undefined, false);
        this.focusInput(chat);
      }),
      vscode.commands.registerCommand(COMMANDS.chatRetry, (sessionID?: unknown, args?: unknown) =>
        this.retry(sessionID, args, false),
      ),
      vscode.commands.registerCommand(
        COMMANDS.chatCompactAndRetry,
        (sessionID?: unknown, args?: unknown) => this.retry(sessionID, args, true),
      ),
      vscode.commands.registerCommand(
        COMMANDS.sessionRevert,
        (sessionID?: unknown, args?: unknown) => this.revert(sessionID, args),
      ),
      vscode.commands.registerCommand(COMMANDS.sessionUndoRevert, (sessionID?: unknown) =>
        this.undoRevert(sessionID),
      ),
      // A session ID (the chat editor's button), a row of the Sessions view (`{id}`), or nothing:
      // the active chat editor.
      vscode.commands.registerCommand(COMMANDS.chatContinueInterrupted, (target?: unknown) =>
        this.continueInterrupted(target),
      ),
      vscode.commands.registerCommand(COMMANDS.pendingFocusNext, (sessionID?: unknown) =>
        this.focusNextCard(sessionID),
      ),
      vscode.commands.registerCommand(
        COMMANDS.pendingAllowOnce,
        (sessionID?: unknown, args?: unknown) => this.answer('once', sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.pendingAllowForSession,
        (sessionID?: unknown, args?: unknown) => this.answer('session', sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.pendingAllowAndSave,
        (sessionID?: unknown, args?: unknown) => this.answer('always', sessionID, args),
      ),
      vscode.commands.registerCommand(COMMANDS.pendingDeny, (sessionID?: unknown, args?: unknown) =>
        this.answer('reject', sessionID, args),
      ),
      // SPEC-CHG-09 (#358): Accept and Reject of a review card; Open diff of one of its files.
      vscode.commands.registerCommand(
        COMMANDS.pendingAccept,
        (sessionID?: unknown, args?: unknown) => this.acceptHeld(sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.pendingReject,
        (sessionID?: unknown, args?: unknown) => this.rejectHeld(sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.reviewOpenHeldDiff,
        (sessionID?: unknown, args?: unknown) => this.openHeldDiff(sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.pendingSubmitForm,
        (sessionID?: unknown, args?: unknown) => this.answerForm('submit', sessionID, args),
      ),
      vscode.commands.registerCommand(
        COMMANDS.pendingDismissForm,
        (sessionID?: unknown, args?: unknown) => this.answerForm('dismiss', sessionID, args),
      ),
      // SPEC-SUB-03 (#304): the link on a subagent's card; the card is named, never a session.
      vscode.commands.registerCommand(
        COMMANDS.pendingOpenRequester,
        (sessionID?: unknown, args?: unknown) => this.openRequester(sessionID, args),
      ),
      // SPEC-SUB-02 (issue 300): the Open of a subagent block; the call is named, never a child.
      vscode.commands.registerCommand(
        COMMANDS.subagentOpenCall,
        (sessionID?: unknown, args?: unknown) => this.openCall(sessionID, args),
      ),
      // SPEC-SUB-04 (issue 301): a row of the list of the running subagents names its child by ID;
      // the host checks it is a descendant of the chat's session before it opens anything.
      vscode.commands.registerCommand(
        COMMANDS.subagentOpenChild,
        (sessionID?: unknown, args?: unknown) => this.openChild(sessionID, args),
      ),
      // SPEC-SUB-04 (issue 301): the Quick Pick of the running subagents of a chat.
      vscode.commands.registerCommand(COMMANDS.subagentsShow, (sessionID?: unknown) =>
        this.showAgents(sessionID),
      ),
      // A session ID and `{mode}` are taken from any caller, as for the other session commands:
      // other extensions run in the same extension host and are inside its trust boundary (they
      // could call OpenCode themselves), and only a session with an open chat editor is set.
      vscode.commands.registerCommand(
        COMMANDS.sessionSetApprovalMode,
        (sessionID?: unknown, args?: unknown) => this.setApprovalMode(sessionID, args),
      ),
      // SPEC-CHG-11: the review mode, with the same trust as the approval mode above.
      vscode.commands.registerCommand(
        COMMANDS.sessionSetReviewMode,
        (sessionID?: unknown, args?: unknown) => this.setReviewMode(sessionID, args),
      ),
      // SPEC-CHAT-05, -07: the queue. A session ID and `{item}` from any caller, as above: only a
      // session with an open chat editor, and only a message queued in it.
      vscode.commands.registerCommand(COMMANDS.queueEdit, (sessionID?: unknown, args?: unknown) =>
        this.editQueued(sessionID, args),
      ),
      vscode.commands.registerCommand(COMMANDS.queueRemove, (sessionID?: unknown, args?: unknown) =>
        this.removeQueued(sessionID, args),
      ),
      vscode.commands.registerCommand(COMMANDS.queueRemoveAll, (sessionID?: unknown) =>
        this.queueAction(sessionID, (a, id) => a.removeAllQueued?.(id)),
      ),
      vscode.commands.registerCommand(COMMANDS.queueSendNow, (sessionID?: unknown) =>
        this.queueAction(sessionID, (a, id) => a.sendQueueNow?.(id)),
      ),
      // The chat editor posts its draft with the choice for the held messages (decision 2.1).
      vscode.commands.registerCommand(COMMANDS.queueSendAll, (sessionID?: unknown) =>
        this.run('sendAll', sessionID, undefined),
      ),
      vscode.commands.registerCommand(COMMANDS.queueRemoveHeldAndSend, (sessionID?: unknown) =>
        this.run('removeHeldAndSend', sessionID, undefined),
      ),
      deps.store.onDidChange((change) => this.storeChanged(change)),
      ...(deps.approval?.onDidWidenElsewhere
        ? [deps.approval.onDidWidenElsewhere((ids) => this.widenedElsewhere(ids))]
        : []),
      ...(deps.actions?.onDidChangeStopping
        ? [
            deps.actions.onDidChangeStopping((sessionID) => {
              const chat = this.panels.get(sessionID);
              if (chat) this.refresh(chat);
            }),
          ]
        : []),
      // A reply on its way, or no longer: the card waits, or not.
      ...(deps.permissions ? [deps.permissions.onDidChangeReplying(() => this.refreshAll())] : []),
      ...(deps.forms ? [deps.forms.onDidChangeReplying(() => this.refreshAll())] : []),
      ...(deps.held?.onDidChange ? [deps.held.onDidChange(() => this.refreshAll())] : []),
      // A grant added or revoked: the button of the chat and of its parents counts it (#177).
      ...(deps.grants ? [deps.grants.onDidChange(() => this.refreshAll())] : []),
      // A project's saved edit approvals read again: the warnings of its chats (#360).
      ...(deps.savedEdits ? [deps.savedEdits.onDidChange(() => this.refreshAll())] : []),
      // The default review mode changed: sessions without a mode of their own follow it.
      ...(deps.reviewMode?.onDidChange
        ? [deps.reviewMode.onDidChange(() => this.refreshAll())]
        : []),
      deps.connection.onDidChangeState(() => this.refreshAll()),
      ...(deps.providers ? [deps.providers.onDidChange(() => this.refreshAll())] : []),
      // The agent list and the model names of the pickers and the header (SPEC-CFG-07).
      ...(deps.pickers ? [deps.pickers.onDidChange(() => this.refreshAll())] : []),
      // OpenCode's commands of the slash command list (SPEC-CHAT-08).
      ...(deps.commands ? [deps.commands.catalog.onDidChange(() => this.refreshAll())] : []),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshAll()),
      vscode.window.onDidChangeActiveColorTheme((theme) => {
        for (const chat of this.panels.values()) {
          if (chat.ready)
            chat.post({ type: 'theme', protocol: PROTOCOL, theme: themeKind(theme.kind) });
        }
      }),
    );
  }

  /** The sessions with an open chat editor. */
  get sessionIDs(): string[] {
    return [...this.panels.keys()];
  }

  /**
   * Whether the chat editor of a session is on screen (SPEC-PERM-07: no Notification for what the
   * user sees). False for a hidden tab and for a session without a chat editor.
   */
  isVisible(sessionID: string): boolean {
    return this.panels.get(sessionID)?.panel.visible ?? false;
  }

  /**
   * Opens the chat editor of a session (SPEC-CHAT-01): reveals the one that is open (AC-1), else
   * opens a new one in the active editor group. Either way the input box gets the focus
   * (SPEC-SES-02 AC-1), or, for the target `pending` (the Quick Pick and the Notifications,
   * SPEC-SES-04, SPEC-PERM-07), what waits for the user. The target `keep` (a click on a row of
   * the Sessions view, SPEC-SES-01) shows the chat editor and leaves the focus where it is.
   */
  open(sessionID: string, target?: OpenTarget): void {
    const existing = this.panels.get(sessionID);
    if (existing) {
      existing.panel.reveal(undefined, target === 'keep');
      this.focusTarget(existing, target);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPES.chat,
      tabTitle(this.deps.store.session(sessionID)?.title?.trim() || t('Untitled session')),
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: target === 'keep' },
      {
        ...this.webviewOptions(),
        // No DOM while hidden: a fresh `init` comes when it shows again.
        retainContextWhenHidden: false,
        enableFindWidget: true,
      },
    );
    // SPEC-CHAT-09 (#215, review 1): a fresh page shows no chips. A session without a chat editor
    // holds only items of before a reload (an add needs an open chat editor, a close takes out
    // its items), whose tab VS Code has not restored yet (a background tab is revived only when
    // shown): none of them may go from this page, not even before its first saved state. That
    // tab, shown later, merges into this one and drops its chips.
    this.grants.closed(sessionID);
    const chat = this.attach(sessionID, panel);
    this.focusTarget(chat, target);
  }

  /**
   * `opencode.subagent.open` (SPEC-SUB-06, FR-SUB-02, #299): opens the chat editor of `childID`, but
   * only if the store knows `sessionID` and holds `childID` as a descendant of it, at any depth. Any
   * other ID (another tree, an unknown one, a main session, the session itself, a value that is no
   * string) is refused with a message and opens nothing: the caller's IDs are never taken as they
   * are. Resolves to whether the chat editor opened.
   */
  private openSubagent(args: unknown): boolean {
    const { store } = this.deps;
    const sessionID = isRecord(args) ? args.sessionID : undefined;
    const childID = isRecord(args) ? args.childID : undefined;
    if (
      typeof sessionID !== 'string' ||
      typeof childID !== 'string' ||
      store.session(sessionID) === undefined ||
      !store.descendants(sessionID).some((descendant) => descendant.id === childID)
    ) {
      this.deps.logger.debug('A subagent chat was not opened: it is no subagent of that session.');
      void vscode.window.showWarningMessage(t('This subagent session is not part of this chat.'));
      return false;
    }
    this.open(childID);
    return true;
  }

  /**
   * `opencode.pending.openRequester` (SPEC-SUB-03, FR-SUB-04, #304): opens the chat editor of the
   * subagent that asks, from the link on its card. `{card}` names a permission request or a form;
   * the host takes the session from that request in its store, only while it is pending in the tree
   * of the chat editor's session and is a subagent's, and opens it with `opencode.subagent.open`
   * for the session of this chat. An unknown, answered or foreign ID, or a request of the session
   * itself, opens nothing: no session or child ID of the caller is ever taken as it is. Resolves to
   * whether the chat editor opened.
   */
  private async openRequester(sessionID: unknown, args: unknown): Promise<boolean> {
    const chat = this.target(sessionID);
    const card = isRecord(args) && typeof args.card === 'string' ? args.card : undefined;
    if (!chat || card === undefined) return false;
    const asking =
      this.deps.permissions?.pendingIn(chat.sessionID, card) ??
      this.deps.forms?.pendingIn(chat.sessionID, card);
    if (asking === undefined || asking.sessionID === chat.sessionID) {
      this.deps.logger.debug('A subagent chat was not opened: no subagent of this chat asks that.');
      void vscode.window.showWarningMessage(
        t('No subagent of this chat has this request pending.'),
      );
      return false;
    }
    const opened: unknown = await vscode.commands.executeCommand(COMMANDS.subagentOpen, {
      sessionID: chat.sessionID,
      childID: asking.sessionID,
    });
    return opened === true;
  }

  /**
   * `opencode.subagent.openCall` (SPEC-SUB-02, FR-SUB-02, issue 300): opens the chat editor of the child
   * of a `subagent` call, from the Open of its block. `{message, part}` name the call; the host
   * takes the child from that stored tool part of the chat editor's own session (`metadata.sessionID`)
   * and opens it with `opencode.subagent.open` for that session, which checks it is a descendant.
   * An unknown message or part, a part that is no `subagent` call, a call that has no child yet, and
   * a child that is gone open nothing: no session or child ID of the caller is ever taken as it is.
   * Resolves to whether the chat editor opened.
   */
  private async openCall(sessionID: unknown, args: unknown): Promise<boolean> {
    const chat = this.target(sessionID);
    const messageID = isRecord(args) && typeof args.message === 'string' ? args.message : undefined;
    const partID = isRecord(args) && typeof args.part === 'string' ? args.part : undefined;
    if (!chat || messageID === undefined || partID === undefined) return false;
    const call = this.subagentCall(chat.sessionID, messageID, partID);
    const childID = call === undefined ? undefined : subagentChild(call);
    if (childID === undefined) {
      this.deps.logger.debug('A subagent chat was not opened: the call has no subagent.');
      void vscode.window.showWarningMessage(t('This call has no subagent chat to open.'));
      return false;
    }
    if (this.deps.store.session(childID) === undefined) {
      void vscode.window.showWarningMessage(t('The subagent’s session was deleted.'));
      return false;
    }
    const opened: unknown = await vscode.commands.executeCommand(COMMANDS.subagentOpen, {
      sessionID: chat.sessionID,
      childID,
    });
    return opened === true;
  }

  /**
   * `opencode.subagent.openChild` (SPEC-SUB-04, FR-SUB-02, issue 301): opens the chat editor of a
   * running subagent, from a row of the pill's list. `{child}` is its session ID, which the webview
   * names: it is never taken as it is. The chat's session is the one named (else the active chat
   * editor's), and `opencode.subagent.open` opens the child only if the store holds it as a
   * descendant of that session; a forged, unknown or foreign ID, a main session and the chat's own
   * session are refused with a message and open nothing. Resolves to whether the chat editor opened.
   */
  private async openChild(sessionID: unknown, args: unknown): Promise<boolean> {
    const chat = this.target(sessionID);
    const childID = isRecord(args) && typeof args.child === 'string' ? args.child : undefined;
    if (!chat || childID === undefined) return false;
    const opened: unknown = await vscode.commands.executeCommand(COMMANDS.subagentOpen, {
      sessionID: chat.sessionID,
      childID,
    });
    return opened === true;
  }

  /**
   * `opencode.subagents.show` (SPEC-SUB-04, issue 301): a Quick Pick of the running subagents of
   * the chat editor named (else the active one), from the Command Palette; choosing one opens its
   * chat editor. Says so when none work.
   */
  private async showAgents(sessionID: unknown): Promise<boolean> {
    const chat = this.target(sessionID);
    if (!chat) return false;
    return showRunningAgents(this.deps.store, chat.sessionID);
  }

  /** The `subagent` call `partID` of message `messageID` in the session's own history, if there is one. */
  private subagentCall(sessionID: string, messageID: string, partID: string): ToolPart | undefined {
    const message = this.deps.store.messages(sessionID).find((entry) => entry.id === messageID);
    if (message?.kind !== 'assistant') return undefined;
    const part = message.parts.find((entry) => entry.kind === 'tool' && entry.id === partID);
    return part?.kind === 'tool' && part.name === 'subagent' ? part : undefined;
  }

  /**
   * `opencode.session.openParent` (SPEC-SUB-06, FR-SUB-03, #299): opens the chat editor of the
   * parent of a subagent's chat editor (the one named, else the active one). The parent is read from
   * the store (`parentID`); a chat that is no subagent's, or whose parent is gone, says so.
   */
  private openParent(sessionID: unknown): boolean {
    const chat = this.target(sessionID);
    if (!chat) return false;
    const parentID = this.deps.store.session(chat.sessionID)?.parentID;
    if (parentID === undefined) {
      void vscode.window.showInformationMessage(t('This session is not a subagent.'));
      return false;
    }
    if (this.deps.store.session(parentID) === undefined) {
      void vscode.window.showWarningMessage(t('The main session of this subagent was deleted.'));
      return false;
    }
    this.open(parentID);
    return true;
  }

  /**
   * Stops listening. The panels stay open: on a reload or an update VS Code keeps them and the
   * serializer of the next extension host restores them (SPEC-INST-09); closing them here would
   * close the tabs.
   */
  dispose(): void {
    for (const chat of this.panels.values()) {
      for (const disposable of chat.disposables.splice(0)) disposable.dispose();
    }
    this.panels.clear();
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
  }

  /** The session of the active chat editor, if one is active. */
  get activeSessionID(): string | undefined {
    return this.active;
  }

  /**
   * The session of the most recently active chat editor that is still open (SPEC-CHAT-09 AC-1); of
   * one never active (restored in the background), the one opened last; undefined without one.
   */
  get recentSessionID(): string | undefined {
    return this.recent.find((id) => this.panels.has(id)) ?? [...this.panels.keys()].at(-1);
  }

  /**
   * Send to OpenCode (SPEC-CHAT-09): adds checked context items, and for Fix with OpenCode a text,
   * to the input box of the chat editor of `sessionID`, brings it to the front and focuses its input
   * box. A chat editor that is not ready gets them after its `init`. False if it is not open.
   */
  addContext(sessionID: string, items: readonly ContextItem[], text?: string): boolean {
    const chat = this.panels.get(sessionID);
    if (!chat) return false;
    // Only what the host adds here may go with a send of this chat editor. The webview echoes the
    // number of the add in its saved state: then the host knows which items it did not keep.
    const seq = this.grants.add(sessionID, items);
    // Counted until a saved state says it was applied; past 100 adds, the last one takes the rest.
    const last = chat.chipAdds.at(-1);
    if (items.length === 0) {
      // Nothing to count.
    } else if (last && chat.chipAdds.length >= MAX_CONTEXT_ITEMS) {
      last.count += items.length;
      last.seq = Math.max(last.seq, seq);
    } else chat.chipAdds.push({ seq, count: items.length });
    const message: AddContextMessage = {
      type: 'addContext',
      protocol: PROTOCOL,
      items: [...items],
      ...(text === undefined ? {} : { text }),
      seq,
    };
    if (chat.ready) chat.postContext(message);
    else chat.contextPending.push(message);
    chat.panel.reveal(undefined, false);
    this.focusInput(chat);
    return true;
  }

  private webviewOptions(): vscode.WebviewOptions {
    return {
      enableScripts: true,
      enableCommandUris: false,
      enableForms: false,
      localResourceRoots: [vscode.Uri.joinPath(this.deps.extensionUri, ...WEBVIEW_DIR)],
    };
  }

  /**
   * The serializer (SPEC-CHAT-01, SPEC-INST-09): the saved state names the session. Its ID is read,
   * and its chips narrow what the tab may send (SPEC-CHAT-09, #215): with another `protocol` the
   * rest of the view is rebuilt from the store. Restoring starts the instance.
   */
  private restore(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
    const sessionID = savedSessionID(state);
    if (sessionID === undefined) {
      this.deps.logger.info('Closed a restored chat editor without a session to show');
      panel.dispose();
      return Promise.resolve();
    }
    const live = this.panels.get(sessionID);
    if (live) {
      // VS Code revives a background tab only when it is shown, so the session may have opened
      // in a new tab meanwhile. One tab per session stays (SPEC-CHAT-01 AC-1): the open one,
      // with the draft of the restored one appended, so no typed text is lost. Its chips are not
      // (SPEC-CHAT-09): `open` took out the items of before the reload (#215, review 1).
      const draft = savedDraft(state);
      if (draft !== undefined) this.addDraft(live, draft);
      this.deps.logger.info('Merged a restored chat editor into the open one of its session');
      panel.dispose();
      live.panel.reveal(undefined, false);
      this.focusInput(live);
      return Promise.resolve();
    }
    // SPEC-CHAT-09 (#215): the chips this tab restores are all it can send. Its saved state goes
    // through the check of a `stateSaved` now, before its page loads, so an add it lost with the
    // reload no longer sends meanwhile. A state the check refuses, or of another protocol (the
    // page restores no chips from it), counts as no chips. It never adds an item.
    const saved = parseSavedState(state);
    if (saved?.protocol === PROTOCOL) {
      this.grants.listed(sessionID, saved.contextItems, saved.contextSeq);
    } else {
      this.grants.listed(sessionID, []);
    }
    panel.webview.options = this.webviewOptions();
    const restored = this.attach(sessionID, panel);
    // The row it restores, until its first saved state (#194): what Edit may still add.
    if (saved?.protocol === PROTOCOL) restored.savedChips = saved.contextItems.length;
    this.deps.start();
    return Promise.resolve();
  }

  private attach(sessionID: string, panel: vscode.WebviewPanel): ChatPanel {
    const chat = new ChatPanel(sessionID, panel, (target) => this.flush(target), this.deps.tap);
    this.panels.set(sessionID, chat);
    this.openEmitter.fire();
    const { webview } = panel;
    const base = vscode.Uri.joinPath(this.deps.extensionUri, ...WEBVIEW_DIR);
    webview.html = chatPage({
      cspSource: webview.cspSource,
      nonce: newNonce(),
      scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(base, WEBVIEW_SCRIPT)).toString(),
      styleUri: webview.asWebviewUri(vscode.Uri.joinPath(base, WEBVIEW_STYLE)).toString(),
      language: vscode.env.language,
    });
    chat.disposables.push(
      chat.throttle,
      webview.onDidReceiveMessage((raw: unknown) => this.received(chat, raw)),
      panel.onDidChangeViewState(() => {
        // A hidden panel has no DOM; it says `ready` again when it shows. Nothing in it has the
        // focus (issue 202): no blur of its page may come.
        if (!panel.visible) {
          chat.ready = false;
          // Its queries that wait are the page's that was hidden: not read (#249).
          chat.diffsWaiting.clear();
          chat.unfocused();
        } else {
          // Saved edit approvals another client made show at the next read (#360).
          this.deps.savedEdits?.shown?.(sessionID);
        }
        this.activeChanged();
      }),
      panel.onDidDispose(() => {
        // A result that comes after the close is posted nowhere.
        chat.ready = false;
        // The queries that wait are not read for a page that is gone (#249).
        chat.diffsWaiting.clear();
        chat.disposed = true;
        chat.unfocused();
        if (this.panels.get(sessionID) === chat) {
          this.panels.delete(sessionID);
          // SPEC-CHAT-09: its chips went with the tab, listed or not (#197).
          chat.contextPending.length = 0;
          this.grants.closed(sessionID);
          this.sizes.forget(sessionID);
          this.deps.tasks?.forget?.(sessionID);
        }
        for (const disposable of chat.disposables.splice(0)) disposable.dispose();
        // SPEC-CHAT-09 (#169): a search on its way is dropped, and nothing it offered can be picked.
        chat.mentions.dispose();
        // SPEC-CHAT-13 (#392): a read-back of the todo list on its way stops.
        chat.todoLookback?.abort();
        this.activeChanged();
        this.openEmitter.fire();
      }),
    );
    this.updateTab(chat);
    this.activeChanged();
    if (panel.visible) this.deps.savedEdits?.shown?.(sessionID);
    this.loadHistory(chat);
    return chat;
  }

  /** The history of a session that was not open; a resync loads it if there is no connection yet. */
  private loadHistory(chat: ChatPanel): void {
    this.deps.connection.loadHistory(chat.sessionID).catch((error: unknown) => {
      if (error instanceof OpenCodeError && error.status === 404) {
        chat.deleted = true;
        this.refresh(chat);
        return;
      }
      this.deps.logger.warn(
        `Loading the history of a chat editor failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  /**
   * `/new` takes the chips along (SPEC-CHAT-09, #206): `items` are the host's copies from the
   * grants of the chat editor `old`, checked on disk again (`recheckContext`: a file may have
   * changed since the add, and the grants are per session, so the new chat editor needs its own).
   * Each one that passes is added to the chat editor of `to` (new grants, a numbered add) and leaves
   * the grants of `old`; the answer names the chips of `old` that moved, which leave its row. One
   * that fails stays in the old row, with a warning. Nothing moves if the new chat editor is gone
   * (no warning then: nothing was checked for the user). A chip the user removed from the old row
   * meanwhile (it left the grants of `old`) does not move, before the check and after it. If `old`
   * itself is closed, its grants are gone and the snapshot of the check before the creation is all
   * there is: the chips still move (their result goes nowhere).
   */
  private async moveContext(
    old: ChatPanel,
    to: string,
    items: readonly ContextItem[],
  ): Promise<ContextItem[]> {
    const { recheckContext } = this.deps;
    const from = old.sessionID;
    const still = (list: readonly ContextItem[]) =>
      this.panels.get(from) === old ? this.grants.held(from, list) : list;
    const wanted = still(items);
    if (wanted.length === 0 || !recheckContext) return [];
    let checked: ContextRecheck;
    try {
      checked = await recheckContext(wanted);
    } catch {
      this.deps.logger.warn('The context items could not be checked for /new');
      return [];
    }
    const keys = new Set(still(checked.moved.map((one) => one.from)).map(contextKey));
    const moved = checked.moved.filter((one) => keys.has(contextKey(one.from)));
    this.deps.logger.debug(
      `Context: /new moved ${String(moved.length)}, kept ${String(checked.failed.length)}`,
    );
    // False once the new chat editor is closed: nothing was granted, so nothing leaves the old one.
    if (
      moved.length > 0 &&
      !this.addContext(
        to,
        moved.map((one) => one.item),
      )
    )
      return [];
    const warning = stayedWarning(checked.failed.map((one) => one.error));
    if (warning !== undefined) void vscode.window.showWarningMessage(warning);
    const went = moved.map((one) => one.from);
    this.grants.sent(from, went);
    return went;
  }

  /**
   * A saved state of the chat editor listed `count` chips and applied the adds up to `applied`
   * (review 1 of #194): the adds it covers no longer count on their own.
   */
  private savedChips(chat: ChatPanel, count: number, applied: number | undefined): void {
    chat.savedChips = count;
    if (applied !== undefined) chat.savedSeq = Math.max(chat.savedSeq, applied);
    const pending = chat.chipAdds.filter((add) => add.seq > chat.savedSeq);
    chat.chipAdds.splice(0, chat.chipAdds.length, ...pending);
  }

  /**
   * How many chips the row of the session's chat editor can still take (review 1 of #194): 100 less
   * those its last saved state listed and those of the adds since. Duplicates count, so it is on
   * the safe side. Without a chat editor (closed meanwhile; it opens again with an empty row): 100.
   */
  private chipRoom(sessionID: string): number {
    const chat = this.panels.get(sessionID);
    if (!chat) return MAX_CONTEXT_ITEMS;
    const pending = chat.chipAdds.reduce((sum, add) => sum + add.count, 0);
    return Math.max(0, MAX_CONTEXT_ITEMS - chat.savedChips - pending);
  }

  /** Hands a draft to a chat editor; one that is hidden gets it after its next `init`. */
  private addDraft(chat: ChatPanel, text: string): void {
    const message: AddDraftMessage = { type: 'addDraft', protocol: PROTOCOL, text };
    if (chat.ready) chat.post(message);
    else chat.draftsPending.push(message);
  }

  private focusTarget(chat: ChatPanel, target: OpenTarget | undefined): void {
    if (target === 'keep') return;
    if (target === 'pending') this.focusPending(chat);
    else this.focusInput(chat);
  }

  /**
   * What waits for the user gets the focus (SPEC-SES-04 AC-1, SPEC-PLAT-02): the first permission
   * card; without one (a question until #84), the input box. The webview decides, as it knows the
   * cards; one that is not ready yet does it after `init`.
   */
  private focusPending(chat: ChatPanel): void {
    this.focusCard(chat, 'first');
  }

  private focusCard(chat: ChatPanel, which: 'next' | 'first'): void {
    if (chat.ready) chat.post(cardFocus(which));
    else chat.cardFocusPending = which;
  }

  private focusInput(chat: ChatPanel): void {
    if (chat.ready) chat.post({ type: 'focusInput', protocol: PROTOCOL });
    else chat.focusPending = true;
  }

  /** The chat editor of a session (a command's argument), else the active one. */
  private target(sessionID: unknown): ChatPanel | undefined {
    return typeof sessionID === 'string'
      ? this.panels.get(sessionID)
      : [...this.panels.values()].find((candidate) => candidate.panel.active);
  }

  /**
   * Posts a message that is none of the protocol's to the active chat editor, for the dev tools
   * (SPEC-DIST-06); false if no chat editor is active or its page is not ready.
   */
  postToActive(message: object): boolean {
    const chat = this.target(undefined);
    if (!chat?.ready) return false;
    chat.postRaw(message);
    return true;
  }

  /**
   * The session of the chat editor a command's argument names, else of the active one (the
   * model and agent commands, pickerCommands.ts).
   */
  chatSession(sessionID: unknown): string | undefined {
    return this.target(sessionID)?.sessionID;
  }

  /** The chat editor of a session shows how a model or agent switch ended (SPEC-CFG-07). */
  reportResult(sessionID: string, action: 'model' | 'agent', outcome: ActionOutcome): void {
    const chat = this.panels.get(sessionID);
    if (chat) this.postResult(chat, action, outcome);
  }

  private close(sessionID: unknown): void {
    this.target(sessionID)?.panel.dispose();
  }

  /**
   * Closes the chat editors of these sessions (SPEC-SES-02: a Delete closes those of the session
   * and of every session below it); sessions without a chat editor are skipped.
   */
  closeSessions(sessionIDs: readonly string[]): void {
    for (const sessionID of sessionIDs) this.panels.get(sessionID)?.panel.dispose();
  }

  /**
   * `opencode.chat.copyCode` (SPEC-CHAT-03 AC-1): the code the Copy button sends goes to the
   * clipboard. From the Command Palette or a keybinding, the chat editor copies the code block
   * that has the focus (it sends the code back with this command).
   */
  private async copyCode(sessionID: unknown, args: unknown): Promise<void> {
    if (isRecord(args) && typeof args.text === 'string') {
      await vscode.env.clipboard.writeText(args.text);
      return;
    }
    this.run('copyCode', sessionID, undefined);
  }

  /**
   * Where relative paths of a session are tried and where its files must be (SPEC-CHAT-12): the
   * session's folder, and the workspace folders on the file system (a virtual workspace has none).
   */
  private fileRoots(sessionID: string): FileRoots {
    const folders = (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => folder.uri.scheme === 'file')
      .map((folder) => folder.uri.fsPath);
    const session = this.deps.store.session(sessionID)?.directory;
    return session === undefined ? { folders } : { session, folders };
  }

  /**
   * The sizes of changed binary files of a session (FR-CHG-18, #228), one batch: `workspace.fs.stat`
   * of the file each path leads to, only if the file resolver finds it in a workspace folder
   * (SPEC-CHAT-12 rules 1 to 4); undefined for none. OpenCode's paths are relative to the Git root
   * of the session's folder (`probes-review` P1, P5), which is looked up once per batch, as is the
   * resolver made once (#249); without a Git root, the session's folder and the workspace folders
   * are tried.
   */
  private async changeSizes(
    sessionID: string,
    paths: readonly string[],
  ): Promise<(number | undefined)[]> {
    const roots = this.fileRoots(sessionID);
    const resolver = new FileResolver(roots);
    const gitRoot =
      roots.session !== undefined && nodePath.isAbsolute(roots.session)
        ? await findGitRoot(
            roots.session,
            (path) =>
              lstat(path).then(
                () => true,
                () => false,
              ),
            nodePath.dirname,
          ).catch(() => undefined)
        : undefined;
    const bases = gitRoot !== undefined ? [gitRoot] : [roots.session, ...roots.folders];
    const sizes: (number | undefined)[] = [];
    for (const path of paths) {
      const candidates = nodePath.isAbsolute(path)
        ? [path]
        : bases
            .filter((base): base is string => base !== undefined && nodePath.isAbsolute(base))
            .map((base) => nodePath.resolve(base, path));
      let size: number | undefined;
      for (const candidate of new Set(candidates)) {
        const file = await resolver.check(candidate, 'file').catch(() => undefined);
        if (file === undefined) continue;
        size = await vscode.workspace.fs.stat(vscode.Uri.file(file)).then(
          (stat) => stat.size,
          () => undefined,
        );
        break;
      }
      sizes.push(size);
    }
    return sizes;
  }

  /**
   * Starts the diff queries that wait, up to `MAX_DIFF_QUERIES_RUNNING` at once, the oldest first,
   * one at a time per row (#249).
   */
  private nextDiffs(chat: ChatPanel): void {
    const review = this.deps.review;
    // A closed or hidden chat editor reads nothing more: its page is gone (#249).
    while (chat.ready && !chat.disposed && chat.diffsRunning.size < MAX_DIFF_QUERIES_RUNNING) {
      let next: [string, DiffQueryMessage] | undefined;
      for (const entry of chat.diffsWaiting) {
        if (chat.diffsRunning.has(entry[0])) continue;
        next = entry;
        break;
      }
      if (!next) return;
      const [row, query] = next;
      chat.diffsWaiting.delete(row);
      chat.diffsRunning.add(row);
      const { turn, path, view, seq, call, to, source, held } = query;
      // A tool call's diff comes from the call's part in the store (#234), the others from the review
      // manager; only a change the manager lists is read. A task result's row (#235) reads the
      // task's combined set; its answer names the row as the query did.
      // A task row's subagent (#303): that source's set, looked up again in the summary.
      const named = {
        ...(to === undefined ? {} : { to }),
        ...(source === undefined ? {} : { source }),
      };
      const owner =
        source === undefined
          ? { sessionID: chat.sessionID, key: rangeKey(turn, to) }
          : this.deps.tasks?.sourceOf?.(chat.sessionID, rangeKey(turn, to), source);
      // A held file's diff (#358) comes from the pending request itself, only for a held request
      // of this chat editor's tree.
      const heldDiffs = this.deps.held;
      const read = held
        ? Promise.resolve(
            heldDiffs
              ? { turn, path, ...heldDiffs.diff(chat.sessionID, held.request, held.index) }
              : undefined,
          )
        : call
          ? Promise.resolve(this.toolDiff(chat.sessionID, query, call))
          : owner
            ? (review?.diff(owner.sessionID, owner.key, path, view) ?? Promise.resolve(undefined))
            : Promise.resolve(undefined);
      void read
        .then(
          (answer) =>
            answer
              ? { ...answer, turn, ...named }
              : { turn, path, view, ...named, reason: 'gone' as const },
          () => ({ turn, path, view, ...named, reason: 'failed' as const }),
        )
        .then((answer) => {
          chat.diffsRunning.delete(row);
          // A newer query of the row waits: only its answer counts.
          if (chat.ready && !chat.diffsWaiting.has(row)) {
            chat.post({ type: 'diff', protocol: PROTOCOL, seq, ...answer });
          }
          this.nextDiffs(chat);
        });
    }
  }

  /**
   * The answer to a `diffQuery` for a file of a tool call (#234): the patch in the result of the
   * call in the store (`metadata.files`), cut like any diff. A message, call or index the store
   * does not have is `gone`; nothing of the query but these three is read.
   */
  private toolDiff(
    sessionID: string,
    query: DiffQueryMessage,
    call: ToolDiffCall,
  ): Omit<DiffMessage, 'type' | 'protocol' | 'seq'> {
    const message = this.deps.store.messages(sessionID).find((one) => one.id === call.messageID);
    const part =
      message?.kind === 'assistant'
        ? message.parts.find((one) => one.kind === 'tool' && one.id === call.callID)
        : undefined;
    const { turn, path } = query;
    return { turn, path, ...toolDiff(part?.kind === 'tool' ? part : undefined, call.index) };
  }

  /** A turn's changes changed (a read, a review state, a size): its answer shows them anew. */
  private changesChanged(sessionID: string, turn: string): void {
    const chat = this.panels.get(sessionID);
    if (!chat) return;
    chat.changesRevision.set(turn, (chat.changesRevision.get(turn) ?? 0) + 1);
    if (chat.ready) chat.throttle.trigger();
  }

  /**
   * A session's tasks changed (a record, the flag, a revert; #235): its task results show anew; or
   * (`key`) one task's rows did (a read, a state): only that result shows anew (review 1, I2).
   */
  private tasksChanged(sessionID: string, key?: string): void {
    const chat = this.panels.get(sessionID);
    if (!chat) return;
    if (key === undefined) chat.tasksRevision++;
    else chat.taskRevision.set(key, (chat.taskRevision.get(key) ?? 0) + 1);
    if (chat.ready) chat.throttle.trigger();
  }

  /**
   * The store version of a message for the patch (SPEC-API-10), with what its turn's changes are at
   * for the message that ends a turn (#228): a new read, state or size sends it again. The answer a
   * task result goes under (#235) adds the task's rows' key, their changes and the session's tasks.
   */
  private versionOf(
    chat: ChatPanel,
    ends: ReadonlyMap<string, TurnEnd>,
    id: string,
  ): number | string {
    const version = this.deps.store.messageVersion(chat.sessionID, id);
    const end = this.deps.review ? ends.get(id) : undefined;
    const placement = chat.placements.get(id);
    const task = placement
      ? `:task:${placement.key}:${String(chat.changesRevision.get(placement.key) ?? 0)}:${String(chat.taskRevision.get(placement.key) ?? 0)}:${String(chat.tasksRevision)}:${chat.changesAll.has(id) ? 1 : 0}`
      : '';
    // #392: what the first `todowrite` call of the history changed depends on the list read back
    // and on whether older pages are left.
    const todo =
      id === chat.todoFirst
        ? `:todo:${chat.todoFound?.call ?? ''}:${this.deps.store.olderCursor(chat.sessionID) === undefined ? 1 : 0}`
        : '';
    if (!end) {
      return task === '' && todo === '' ? version : `${String(version)}${task}${todo}`;
    }
    const all = chat.changesAll.has(id) ? 1 : 0;
    const flags = `${end.files ? 1 : 0}${end.tools ? 1 : 0}${end.reverted ? 1 : 0}${all}`;
    return `${version}:${end.turn}:${flags}:${chat.changesRevision.get(end.turn) ?? 0}${task}${todo}`;
  }

  /**
   * SPEC-CHAT-13 (#392): the items each completed `todowrite` call of the message changed, against
   * the list before it; none where that list is in a page that is not loaded.
   */
  private addTodoChanges(chat: ChatPanel, message: Message, view: ViewMessage): void {
    if (message.kind !== 'assistant') return;
    const messages = this.deps.store.messages(chat.sessionID);
    const complete = this.deps.store.olderCursor(chat.sessionID) === undefined;
    message.parts.forEach((part, index) => {
      if (part.kind !== 'tool' || part.name !== TODO_TOOL || part.status !== 'completed') return;
      const shown = view.parts?.[index];
      if (shown?.kind !== 'tool') return;
      const before = todoBefore(messages, message.id, part.id, chat.todoFound, complete);
      const changes = viewTodoChanges(part, before);
      if (changes) shown.todoChanges = changes;
    });
  }

  /** The first message of the loaded history with a completed `todowrite` call (#392). */
  private firstTodoMessage(messages: readonly Message[]): string | undefined {
    return messages.find(
      (message) =>
        message.kind === 'assistant' &&
        message.parts.some(
          (part) => part.kind === 'tool' && part.name === TODO_TOOL && part.status === 'completed',
        ),
    )?.id;
  }

  /** The message a staged revert of the chat editor's session goes back to (SPEC-CHG-07), if any. */
  private revertBoundary(chat: ChatPanel): string | undefined {
    return this.deps.store.session(chat.sessionID)?.revert?.messageID;
  }

  /** Where the review index says turns start: two live turns without `idle` stay two (turnsOf). */
  private turnStarts(chat: ChatPanel): Set<string> {
    return new Set(this.deps.store.reviewTurns(chat.sessionID).map((turn) => turn.id));
  }

  /** The review manager with what the session's changes panel needs (#254), if it has that. */
  private panelSource(): PanelSource | undefined {
    const review = this.deps.review;
    if (!review?.cachedPaths || !review.reviewedOf || !review.running || !review.peekChanges) {
      return undefined;
    }
    const { cachedPaths, reviewedOf, running, peekChanges } = review;
    return {
      cachedPaths: (id, turn) => cachedPaths.call(review, id, turn),
      reviewedOf: (id, turn, paths) => reviewedOf.call(review, id, turn, paths),
      running: (id, turn) => running.call(review, id, turn),
      viewChanges: (id, turn, page) => review.viewChanges(id, turn, page),
      peekChanges: (id, turn, page) => peekChanges.call(review, id, turn, page),
    };
  }

  /**
   * The turns of the session's changes panel and the header's count (SPEC-CHG-02 per session,
   * #254), made again only when what they depend on changed: the turns of the history and their
   * ends, how often each turn's changes changed (a read, a review state, a size), the session's
   * status. Reads nothing. A turn the cache let go keeps the paths it listed last (`knownPaths`,
   * review 1): the count does not drift back to the steps' files.
   */
  private refreshChanges(
    chat: ChatPanel,
    messages: readonly Message[],
    ends: ReadonlyMap<string, TurnEnd>,
  ): void {
    const source = this.panelSource();
    if (!source) return;
    const parts: string[] = [String(messages.length), this.deps.store.serverStatus(chat.sessionID)];
    for (const [id, end] of ends) {
      const flags = `${end.files ? 1 : 0}${end.reverted ? 1 : 0}`;
      parts.push(`${id}:${end.turn}:${flags}:${String(chat.changesRevision.get(end.turn) ?? 0)}`);
    }
    const key = parts.join('|');
    if (key === chat.changesKey) return;
    chat.changesKey = key;
    const known = chat.knownPaths;
    const kept = {
      cachedPaths: (sessionID: string, turn: string) => {
        const paths = source.cachedPaths(sessionID, turn);
        if (paths) known.set(turn, paths);
        return paths ?? known.get(turn);
      },
    };
    chat.panelTurns = panelTurns(chat.sessionID, messages, ends, this.turnStarts(chat), kept);
    // Only the turns of the history are kept.
    const listed = new Set(chat.panelTurns.map((turn) => turn.turn));
    for (const turn of known.keys()) if (!listed.has(turn)) known.delete(turn);
    chat.changeCount = changeCount(chat.panelTurns);
  }

  /**
   * The answer to the panel's query (`sessionChanges`, #254), while the page's panel is open: sent
   * again only when the panel's turns, the query or the history's paging changed. Only the open
   * groups are read, each at most once per query (`panelGroups`, `panelAsks`): an answer sent again
   * looks only into the caches (review 1).
   */
  private postPanel(chat: ChatPanel): void {
    const source = this.panelSource();
    const query = chat.panelQuery;
    if (!source || !query || !chat.ready) return;
    const history = viewHistory(
      this.deps.store.olderCursor(chat.sessionID) !== undefined,
      chat.loadingOlder,
    );
    const key = `${String(query.seq)}#${chat.changesKey}#${JSON.stringify(history)}`;
    if (key === chat.panelKey) return;
    chat.panelKey = key;
    const { sessionID } = chat;
    const sizes = {
      get: (turn: string, path: string) => this.sizes.get(sessionID, turn, path),
      peek: (turn: string, path: string) => this.sizes.peek(sessionID, turn, path),
    };
    const groups = panelGroups(
      sessionID,
      chat.panelTurns,
      query.groups,
      source,
      sizes,
      chat.panelAsks,
    );
    chat.post({ type: 'sessionChanges', protocol: PROTOCOL, seq: query.seq, groups, history });
  }

  /** The message as the webview shows it, with its turn's changes if it ends one (SPEC-CHG-02). */
  private viewWithChanges(
    chat: ChatPanel,
    ends: ReadonlyMap<string, TurnEnd>,
    message: Message,
  ): ViewMessage | undefined {
    const view = viewMessage(
      message,
      t,
      this.deps.store,
      this.deps.store.session(chat.sessionID)?.directory,
      relativeLabel,
    );
    if (view) this.addTodoChanges(chat, message, view);
    const end = ends.get(message.id);
    const review = this.deps.review;
    if (!view || !review) return view;
    const { sessionID } = chat;
    // The task result (SPEC-CHG-10, #235) takes the place of the answer's own list.
    const placement = chat.placements.get(message.id);
    if (placement && this.deps.tasks) {
      // Only its first view may read the task's set; sent again, it shows what the cache has
      // (review 1, I2). Sizes for the first `SHOWN_CHANGES` rows until Show all (#249).
      const shown = `${message.id}\u0000${placement.key}`;
      view.taskResult = this.deps.tasks.view(
        sessionID,
        placement,
        (path) => this.sizes.get(sessionID, placement.key, path),
        { again: chat.tasksShown.has(shown), all: chat.changesAll.has(message.id) },
      );
      chat.tasksShown.add(shown);
      return view;
    }
    if (!end) return view;
    const changes = shownChanges(
      review.viewChanges(sessionID, end.turn),
      end,
      (path) => this.sizes.get(sessionID, end.turn, path),
      chat.changesAll.has(message.id),
    );
    if (changes) view.changes = changes;
    return view;
  }

  /**
   * SPEC-CHAT-12: checks the candidates waiting for the chat editor, one message after the other,
   * and posts each message's files (`paths`). One batch at a time per chat editor.
   */
  private async checkPaths(chat: ChatPanel): Promise<void> {
    if (chat.checkingPaths) return;
    chat.checkingPaths = true;
    try {
      for (;;) {
        const next = chat.pathsPending.entries().next();
        if (next.done === true || chat.disposed) break;
        const [messageID, candidates] = next.value;
        chat.pathsPending.delete(messageID);
        const resolver = new FileResolver(this.fileRoots(chat.sessionID));
        const paths = await resolvedCandidates(candidates, resolver);
        // A hidden chat editor asks again when it is shown: it loads anew.
        if (chat.ready) chat.post({ type: 'paths', protocol: PROTOCOL, messageID, paths });
      }
    } finally {
      chat.checkingPaths = false;
    }
  }

  /**
   * `opencode.chat.openFile` (SPEC-CHAT-12): opens the file of a file link, `{path}` as the answer
   * wrote it, after checking it again (files.ts): only a file in a workspace folder opens, at the
   * line and column the link names. It opens beside the chat editor, or in the group of the text
   * editor that was active last if that is another group. Without a path, the chat editor sends
   * the file link that has the focus. `{turn, to?, path}` (a task result's row of a file no diff
   * lists, #235): a change the review manager lists, its path relative to the Git root (review 1,
   * I4), opened at its start.
   */
  private async openFile(sessionID: unknown, args: unknown): Promise<void> {
    const given = isRecord(args) ? args.path : undefined;
    if (given === undefined) {
      this.run('openFile', sessionID, undefined);
      return;
    }
    const chat = this.target(sessionID);
    if (!chat) return;
    if (isRecord(args) && args.turn !== undefined) {
      await this.openChangedFile(chat, args);
      return;
    }
    // A path that is no string or too long opens nothing; it is never the focused link instead.
    const path = typeof given === 'string' && given.length <= MAX_PATH_LENGTH ? given : '';
    const file =
      path === ''
        ? undefined
        : await new FileResolver(this.fileRoots(chat.sessionID)).resolve(path);
    const notOpened = (why: string) => {
      // The path is model output: it never goes into the log (SPEC-PLAT-04).
      this.deps.logger.debug(`A file link was not opened: ${why}.`);
      this.postResult(chat, 'openFile', {
        ok: false,
        error: t('This file is not in a workspace folder, or it no longer exists.'),
      });
    };
    if (!file) {
      notOpened('no file in a workspace folder');
      return;
    }
    const line = (file.line ?? 1) - 1;
    const column = (file.column ?? 1) - 1;
    try {
      // The checked path in the workspace folder, not its real path (a mapped drive, a linked folder).
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file.file), {
        viewColumn: this.fileColumn(chat),
        preview: true,
        ...(file.line === undefined
          ? {}
          : { selection: new vscode.Range(line, column, line, column) }),
      });
    } catch {
      // VS Code's error names the path: not logged.
      notOpened('VS Code could not open it');
      return;
    }
    this.postResult(chat, 'openFile', { ok: true });
  }

  /**
   * Open file of a task result's row of a file no diff lists (#235): only a change the review
   * manager lists for a task the summary recorded. OpenCode's path is relative to the Git root of
   * the session's folder (`probes-review` P1, P5), not a link: it is resolved there (review 1, I4),
   * without a line or column, and opens only if the file resolver finds it in a workspace folder.
   */
  private async openChangedFile(chat: ChatPanel, args: Record<string, unknown>): Promise<void> {
    const change = this.changeOf(chat.sessionID, args);
    const notOpened = (why: string) => {
      this.deps.logger.debug(`A changed file was not opened: ${why}.`);
      this.postResult(chat, 'openFile', {
        ok: false,
        error: t('This file is not in a workspace folder, or it no longer exists.'),
      });
    };
    if (change === undefined || change === 'focused' || !this.listsRow(change)) {
      notOpened('no change of a task result');
      return;
    }
    const file = await this.changedFile(chat.sessionID, change.path);
    if (file === undefined) {
      notOpened('no file in a workspace folder');
      return;
    }
    try {
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file), {
        viewColumn: this.fileColumn(chat),
        preview: true,
      });
    } catch {
      notOpened('VS Code could not open it');
      return;
    }
    this.postResult(chat, 'openFile', { ok: true });
  }

  /** Whether the review manager lists the row's change; of a task row (#303), any source's. */
  private listsRow(change: {
    sessionID: string;
    turn: string;
    path: string;
    task?: true;
  }): boolean {
    const { review, tasks } = this.deps;
    if (!review) return false;
    if (change.task === true && tasks?.hasRow) {
      return tasks.hasRow(change.sessionID, change.turn, change.path, (id, key, path) =>
        review.hasChange(id, key, path),
      );
    }
    return review.hasChange(change.sessionID, change.turn, change.path);
  }

  /**
   * The file a changed path leads to (FR-CHG-18, #228, #235): OpenCode's paths are relative to the
   * Git root of the session's folder; without one, the session's folder and the workspace folders
   * are tried. Only a file the file resolver finds in a workspace folder (SPEC-CHAT-12 rules 1 to
   * 4); undefined for none.
   */
  private async changedFile(sessionID: string, path: string): Promise<string | undefined> {
    const roots = this.fileRoots(sessionID);
    const resolver = new FileResolver(roots);
    const root = roots.session !== undefined ? await this.gitRootOf(roots.session) : undefined;
    const bases = root !== undefined ? [root] : [roots.session, ...roots.folders];
    const candidates = nodePath.isAbsolute(path)
      ? [path]
      : bases
          .filter((base): base is string => base !== undefined && nodePath.isAbsolute(base))
          .map((base) => nodePath.resolve(base, path));
    for (const candidate of new Set(candidates)) {
      const file = await resolver.check(candidate, 'file').catch(() => undefined);
      if (file !== undefined) return file;
    }
    return undefined;
  }

  /**
   * `opencode.chat.revealChange` (SPEC-CHAT-04, decision 8 of #16, #234): shows the file of the tool
   * call `{block}` names in the list of changed files under the answer. The call comes from the
   * store (the block names a message and a call it has), and so does its path; the host maps that
   * path to the one OpenCode's turn diff lists (relative to the Git root) and has the chat editor
   * open that row (`run` with the row's key). Without a block, the chat editor sends the focused
   * tool call. A call the list does not name says so.
   */
  private async revealChange(sessionID: unknown, args: unknown): Promise<void> {
    const block = isRecord(args) && typeof args.block === 'string' ? args.block : undefined;
    if (block === undefined) {
      this.run('revealChange', sessionID, undefined);
      return;
    }
    const chat = this.target(sessionID);
    const review = this.deps.review;
    if (!chat?.ready) return;
    const notListed = () =>
      this.postResult(chat, 'revealChange', {
        ok: false,
        error: t('This call’s file is not in the changed files of its answer.'),
      });
    const messages = this.deps.store.messages(chat.sessionID);
    let call: { messageID: string; path: string } | undefined;
    for (const message of messages) {
      if (message.kind !== 'assistant' || !block.startsWith(`${message.id}/tool/`)) continue;
      for (const part of message.parts) {
        if (part.kind !== 'tool' || block !== `${message.id}/tool/${part.id}`) continue;
        const path = toolFile(part.name, part.input);
        if (path !== undefined && path !== '') call = { messageID: message.id, path };
      }
    }
    if (!call || !review) {
      notListed();
      return;
    }
    // The turn the call belongs to, and the message that ends it: the list is under that one.
    const starts = this.turnStarts(chat);
    const turn = turnsOf(messages, starts).find((one) => one.messages.includes(call.messageID));
    const end = [...turnEnds(messages, this.revertBoundary(chat), starts)].find(
      ([, one]) => one.turn === turn?.id,
    )?.[0];
    const directory = this.deps.store.session(chat.sessionID)?.directory;
    if (!turn || end === undefined || directory === undefined) {
      notListed();
      return;
    }
    const root = await this.gitRootOf(directory);
    const relative = fromRoot(root ?? directory, directory, call.path);
    const files = review.viewChanges(chat.sessionID, turn.id)?.files ?? [];
    const index = nodePath.isAbsolute(relative)
      ? -1
      : files.findIndex((file) => file.path === relative);
    if (index < 0) {
      notListed();
      return;
    }
    // A row past the first `SHOWN_CHANGES` shows only after "Show all": the sizes of all its rows
    // are read from now on, and the chat editor shows all.
    if (index >= SHOWN_CHANGES && chat.turnEndIDs.has(end) && !chat.changesAll.has(end)) {
      chat.changesAll.add(end);
      chat.throttle.trigger();
    }
    chat.post({
      type: 'run',
      protocol: PROTOCOL,
      action: 'revealChange',
      block: `${end}${CHANGE_BLOCK}${relative}`,
    });
  }

  /** The Git root of a folder, if it is in a repository (`.git` entry). */
  private gitRootOf(directory: string): Promise<string | undefined> {
    return nodePath.isAbsolute(directory)
      ? findGitRoot(
          directory,
          (path) =>
            lstat(path).then(
              () => true,
              () => false,
            ),
          nodePath.dirname,
        ).catch(() => undefined)
      : Promise.resolve(undefined);
  }

  /**
   * Where a file link opens (SPEC-CHAT-12): the group of the text editor that was active last, if
   * that is another group than the chat editor's, else beside the chat editor.
   */
  private fileColumn(chat: ChatPanel): vscode.ViewColumn {
    const last = this.lastTextColumn;
    const groups = vscode.window.tabGroups.all;
    if (
      last !== undefined &&
      last !== chat.panel.viewColumn &&
      groups.some((group) => group.viewColumn === last)
    ) {
      return last;
    }
    return vscode.ViewColumn.Beside;
  }

  /**
   * SPEC-CHG-04, -05 (#232, #233): the change `{turn, path}` of a session, else the focused row of
   * the active chat editor posts it. A task result's row (#235) adds the task's last user turn
   * (`to`): its key is the task's combined set (`rangeKey`), only for a task the summary recorded.
   * Undefined for anything else.
   */
  private changeOf(
    sessionID: unknown,
    args: unknown,
  ):
    | { sessionID: string; turn: string; path: string; task?: true; reverted?: true }
    | 'focused'
    | undefined {
    const turn = isRecord(args) ? args.turn : undefined;
    const path = isRecord(args) ? args.path : undefined;
    if (turn === undefined && path === undefined) return 'focused';
    if (
      typeof sessionID !== 'string' ||
      typeof path !== 'string' ||
      path === '' ||
      path.length > MAX_PATH_LENGTH
    ) {
      return undefined;
    }
    const key = this.taskKey(sessionID, turn, isRecord(args) ? args.to : undefined);
    if (key === undefined) return undefined;
    // A task row (#303): its actions take the changes of every source of the task. One of a result
    // the webview showed reverted (#334, N-e) says so.
    if (!isRecord(args) || args.task !== true) return { sessionID, turn: key, path };
    return args.reverted === true
      ? { sessionID, turn: key, path, task: true, reverted: true }
      : { sessionID, turn: key, path, task: true };
  }

  /**
   * Whether an action the webview sent from a task result it showed reverted (`reverted`) comes
   * after Undo revert brought the task back (#334, review 2 of #322, N-e): the user saw the main
   * session's rows dimmed, so Accept or Discard of a row, Accept all and Discard all must not take
   * the main session's change now. Says so; nothing is done. So too where the task is no longer
   * known (its record went meanwhile; review 1 of #340, Nit 6): a row's own change would be the
   * main session's.
   */
  private undoneMeanwhile(sessionID: string, key: string, reverted: boolean): boolean {
    if (!reverted) return false;
    const back = this.deps.tasks?.takenBack?.(sessionID, key);
    if (back === true) return false;
    void vscode.window.showInformationMessage(
      back === false
        ? t('The revert of this task was undone meanwhile, so nothing was done. Look at it again.')
        : t('This task result changed meanwhile, so nothing was done. Look at it again.'),
    );
    return true;
  }

  /**
   * The changes a row's action takes (#303): of a task row (`task`), each source's of the task
   * that has the path (the summary looks them up in its store), else the row's own; a subagent's
   * named by its session. `listedOnly`: only changes a diff lists (Discard, Open diff).
   */
  private async refsOf(
    change: { sessionID: string; turn: string; path: string; task?: true },
    listedOnly: boolean,
  ): Promise<RowChange[]> {
    const { tasks } = this.deps;
    // #322 (review 2 R2-M1): a subagent's own change inside a source of a task its root's revert took
    // back: a Discard that conflicts writes nothing (no restore of the root's reverted change).
    const mine: RowChange =
      tasks?.revertedSource?.(change.sessionID, change.turn) === true
        ? { turn: change.turn, path: change.path, reverted: true }
        : { turn: change.turn, path: change.path };
    const own = [mine];
    if (change.task !== true || !tasks?.rowRefs) {
      // #334 (review 1 of #335, N3): an answer's row of a file a subagent with no change of its own
      // here changed too: a Discard's message says its change is not known, as on the task row.
      if (
        change.task !== true &&
        tasks?.subagentToo?.(change.sessionID, change.turn, change.path)
      ) {
        mine.subagentToo = true;
      }
      return own;
    }
    const found = await tasks.rowRefs(change.sessionID, change.turn, change.path, { listedOnly });
    // #322 (review 1 M1): empty is nothing to act on (a task a revert took back), not the row's own.
    if (found === undefined) return own;
    return found.map(({ session, turn, path, reverted, subagentToo }) => {
      const ref: RowChange =
        session === undefined || session === change.sessionID
          ? { turn, path }
          : { session, turn, path };
      if (reverted === true) ref.reverted = true;
      // #333: a subagent with no change of its own here (deleted since, or one of "N more") changed
      // it too; a Discard's message says its change stays.
      if (subagentToo === true) ref.subagentToo = true;
      return ref;
    });
  }

  /**
   * The rows' key of the turn `turn`, or of the task from `turn` to `to` if `to` is given (#235):
   * only an ID, and only a task the summary recorded.
   */
  private taskKey(sessionID: string, turn: unknown, to: unknown): string | undefined {
    // The separator of a rows' key is in no ID: a caller never names a key itself (review 1).
    if (!isId(turn) || turn.includes(RANGE_SEPARATOR)) return undefined;
    if (to === undefined) return turn;
    return isId(to) &&
      !to.includes(RANGE_SEPARATOR) &&
      this.deps.tasks?.has(sessionID, turn, to) === true
      ? rangeKey(turn, to)
      : undefined;
  }

  /**
   * SPEC-CHG-04, FR-CHG-02: Open diff of the change `{turn, path}` (or `{turn, to, path}`) of a
   * session (any caller: the review manager opens only a change it lists); without them, the change
   * row that has the focus in the active chat editor posts it. The diff opens beside the chat
   * editor, as a file link does.
   */
  private async openDiff(sessionID: unknown, args: unknown): Promise<void> {
    const change = this.changeOf(sessionID, args);
    if (change === 'focused') {
      this.run('openDiff', sessionID, undefined);
      return;
    }
    const { diffs } = this.deps;
    if (!diffs || !change) return;
    const chat = this.panels.get(change.sessionID);
    // A task row (#303): the diff of its first source, the main session's if it changed the file.
    const [first] = await this.refsOf(change, true);
    await diffs.openDiff(
      first?.session ?? change.sessionID,
      first?.turn ?? change.turn,
      change.path,
      chat ? this.fileColumn(chat) : undefined,
    );
  }

  /**
   * SPEC-CHG-05, FR-CHG-03: Accept or Discard of the change `{turn, path}` (or `{turn, to, path}`)
   * of a session (any caller: review/discard.ts acts only on a change the review manager lists);
   * without them, the change row that has the focus in the active chat editor posts it.
   */
  private async review(
    action: 'accept' | 'discard',
    sessionID: unknown,
    args: unknown,
  ): Promise<void> {
    const change = this.changeOf(sessionID, args);
    if (change === 'focused') {
      this.run(action, sessionID, undefined);
      return;
    }
    const { reviewActions, tasks } = this.deps;
    if (!reviewActions || !change) return;
    // #334 (N-e): the row of a result shown reverted, whose revert Undo revert took back meanwhile.
    const reverted = change.reverted === true;
    if (this.undoneMeanwhile(change.sessionID, change.turn, reverted)) return;
    // #286: a path that changed again after its task: a modal names the later change first, with
    // Open diff (the file before this row's changes against the file now) and Accept anyway.
    if (action === 'accept' && tasks?.askAccept) {
      const answer = await tasks.askAccept(change.sessionID, change.turn, change.path);
      if (answer === 'openDiff') {
        await this.openDiff(sessionID, args);
        return;
      }
      if (answer === 'cancel') return;
    }
    // A task row (#303): every source's change; Discard only what a diff lists.
    const refs = await this.refsOf(change, action === 'discard');
    // Also while the modal or the look-up waited.
    if (this.undoneMeanwhile(change.sessionID, change.turn, reverted)) return;
    // #333: a part of a subagent with no change of its own here (deleted since, or one of "N more")
    // has no change to write; the summary takes it as accepted.
    if (action === 'accept' && change.task === true) {
      tasks?.acceptParts?.(change.sessionID, change.turn, change.path);
    }
    await reviewActions[action](change.sessionID, refs);
  }

  /**
   * SPEC-CHG-04, FR-CHG-11: Open all of the turn `{turn}` or the task `{turn, to}` (#235); without
   * them, the focused block's.
   */
  private async openAll(sessionID: unknown, args: unknown): Promise<void> {
    const turn = isRecord(args) ? args.turn : undefined;
    if (turn === undefined) {
      this.run('openAll', sessionID, undefined);
      return;
    }
    const { diffs } = this.deps;
    if (!diffs || typeof sessionID !== 'string') return;
    const key = this.taskKey(sessionID, turn, isRecord(args) ? args.to : undefined);
    if (key === undefined) return;
    // A task result (#303): its subagents' sets too, each in its own session.
    const more =
      isRecord(args) && args.task === true
        ? (this.deps.tasks?.sources?.(sessionID, key) ?? []).filter(
            (source) => source.sessionID !== sessionID,
          )
        : [];
    if (more.length > 0) await diffs.openAll(sessionID, key, more);
    else await diffs.openAll(sessionID, key);
  }

  /**
   * `opencode.review.openSubagent` (SPEC-CHG-10, #303): opens the chat editor of a subagent from
   * its line in a task result, `{turn, to?, child}`: only a subagent that is a source of that task
   * of the session in the summary's store, through `opencode.subagent.open` (which checks the
   * tree again). Any other ID opens nothing. Resolves to whether the chat editor opened.
   */
  private async openTaskSubagent(sessionID: unknown, args: unknown): Promise<boolean> {
    const child = isRecord(args) ? args.child : undefined;
    const key =
      typeof sessionID === 'string' && isRecord(args)
        ? this.taskKey(sessionID, args.turn, args.to)
        : undefined;
    const found =
      typeof sessionID === 'string' && key !== undefined && isId(child)
        ? this.deps.tasks?.sourceOf?.(sessionID, key, child)
        : undefined;
    if (typeof sessionID !== 'string' || !found) {
      this.deps.logger.debug('A subagent chat was not opened: it is no source of that task.');
      void vscode.window.showWarningMessage(t('This subagent session is not part of this chat.'));
      return false;
    }
    const opened: unknown = await vscode.commands.executeCommand(COMMANDS.subagentOpen, {
      sessionID,
      childID: found.sessionID,
    });
    return opened === true;
  }

  /**
   * SPEC-CHG-10, FR-CHG-11 (#235): Accept all or Discard all of the task `{turn, to}` of a session
   * (`to` only for a task of several user turns); without them, the focused task result's. The
   * summary acts only on a task it recorded.
   */
  private async taskAll(
    action: 'acceptAll' | 'discardAll',
    sessionID: unknown,
    args: unknown,
  ): Promise<void> {
    const turn = isRecord(args) ? args.turn : undefined;
    if (turn === undefined) {
      this.run(action, sessionID, undefined);
      return;
    }
    const { tasks } = this.deps;
    const to = isRecord(args) ? args.to : undefined;
    if (!tasks || typeof sessionID !== 'string' || !isId(turn) || turn.includes(RANGE_SEPARATOR)) {
      return;
    }
    if (to !== undefined && (!isId(to) || to.includes(RANGE_SEPARATOR))) return;
    // #334 (N-e): the bar of a result shown reverted, whose revert Undo revert took back meanwhile.
    // The summary decides once, when it starts, whether the task is taken back.
    const reverted = isRecord(args) && args.reverted === true;
    if (this.undoneMeanwhile(sessionID, rangeKey(turn, to), reverted)) return;
    await tasks[action](sessionID, turn, to);
  }

  /**
   * The commands that act in the history (FR-UI-01): the chat editor carries them out, on the
   * block named in `args`, else on the block that has the focus.
   */
  private run(action: WebviewRunAction, sessionID: unknown, args: unknown): void {
    const chat = this.target(sessionID);
    if (!chat?.ready) return;
    const block = isRecord(args) && typeof args.block === 'string' ? args.block : undefined;
    // "Show all" of a turn's changed files (`<message>/changes/0`): the sizes of all its rows are
    // read from now on, not only those of the first `SHOWN_CHANGES` (#249).
    const all =
      block?.endsWith(CHANGES_BLOCK) === true ? block.slice(0, -CHANGES_BLOCK.length) : '';
    if (
      action === 'showAll' &&
      (chat.turnEndIDs.has(all) || chat.placements.has(all)) &&
      !chat.changesAll.has(all)
    ) {
      chat.changesAll.add(all);
      chat.throttle.trigger();
    }
    chat.post(
      block === undefined
        ? { type: 'run', protocol: PROTOCOL, action }
        : { type: 'run', protocol: PROTOCOL, action, block },
    );
  }

  /**
   * SPEC-CHAT-08 (FR-CHAT-07.2): one of the extension's own commands, sent from the input box.
   * `/new` opens a new session in a new chat editor, the text after it its draft; `/compact`
   * compacts the session (refused while it or a subagent works); `/models` and `/agents` open the
   * pickers; `/rename` alone opens the Rename input box, with a text it renames the session of this
   * chat editor to it (the checks and messages of Rename). The others take no text after them. The command leaves the draft once it ran; the
   * chips stay, for the next message, except those `/new` takes along (`moveContext`, #206).
   */
  private async clientCommand(
    chat: ChatPanel,
    name: ClientCommand,
    rest: string,
    text: string,
    items: readonly ContextItem[],
  ): Promise<void> {
    // `moved`: the chips that left this chat editor with the command; the others stay in its row.
    const done = (outcome: ActionOutcome, moved: ContextItem[] = []) =>
      this.postResult(
        chat,
        'send',
        outcome,
        outcome.ok ? text : undefined,
        undefined,
        undefined,
        moved,
      );
    if (name !== 'new' && name !== 'rename' && rest !== '') {
      done({
        ok: false,
        error: t(
          '/{0} takes no text after it. To send the text as a message, start it with a space.',
          name,
        ),
      });
      return;
    }
    const { sessionID } = chat;
    switch (name) {
      case 'new': {
        // SPEC-CHAT-09 (#206): the chips go along, but only those the host added to this chat
        // editor, as for any send; `/new` is never refused for a chip (owner decision): one the
        // host did not add (a restored tab, a chip the webview made up) stays in this row, with a
        // warning that names it, and the session is created all the same.
        const granted = this.grants.held(sessionID, items);
        const grantedKeys = new Set(granted.map(contextKey));
        const ungranted = items.filter((item) => !grantedKeys.has(contextKey(item)));
        // One /new with chips at a time per chat editor: a second one would move the same grants
        // into a second session while the first is still checking them (handle() is not serial).
        if (granted.length > 0 && chat.newRunning) {
          done({ ok: false, error: t('/new is still running. Wait for it to finish.') });
          return;
        }
        if (granted.length > 0) chat.newRunning = true;
        try {
          const created: unknown = await vscode.commands.executeCommand(COMMANDS.sessionNew);
          if (typeof created !== 'string') {
            done({ ok: false, error: t('No new session was created.') });
            return;
          }
          const opened = this.panels.get(created);
          if (rest !== '' && opened) this.addDraft(opened, rest);
          const warning = ungrantedWarning(ungranted);
          if (warning !== undefined) void vscode.window.showWarningMessage(warning);
          const moved = opened ? await this.moveContext(chat, created, granted) : [];
          done({ ok: true }, moved);
        } finally {
          if (granted.length > 0) chat.newRunning = false;
        }
        return;
      }
      case 'compact':
        if (this.deps.store.treeBusy(sessionID)) {
          done({
            ok: false,
            error: t('OpenCode is still working on this session. Wait for it or stop it.'),
          });
          return;
        }
        done({ ok: true });
        // Its progress Notification and the chat editor's "Compacting..." say how it goes.
        void vscode.commands.executeCommand(COMMANDS.sessionCompact, sessionID);
        return;
      // Alone, it is the Rename of F2 and the `...` menu: its input box (not awaited, so the send is
      // answered at once). With a text, no input box: the checks and messages of Rename without it.
      // Any session may be renamed, a subagent's and a working one too, as the Sessions view allows.
      case 'rename': {
        if (rest === '') {
          done({ ok: true });
          void vscode.commands.executeCommand(COMMANDS.sessionRename, sessionID);
          return;
        }
        const { rename } = this.deps;
        done(
          rename
            ? await rename(sessionID, rest)
            : { ok: false, error: t('Not connected to OpenCode.') },
        );
        return;
      }
      // Typed in the chat, they open the lists in the chat (issue 204); the Command Palette's
      // commands show a Quick Pick. A subagent's chat has no pickers: its parent chose its model
      // and agent (SPEC-CFG-07), so the command is refused there, not dropped without a word.
      case 'models':
      case 'agents':
        if (this.deps.store.session(sessionID)?.parentID !== undefined) {
          done({
            ok: false,
            error: t('The model and the agent cannot be changed in the chat of a subagent.'),
          });
          return;
        }
        done({ ok: true });
        this.run(name === 'models' ? 'modelList' : 'agentList', sessionID, undefined);
        return;
      // SPEC-CHG-07 (decision 3 of #16): one message back or forward, with the pre-check's modal.
      case 'undo':
      case 'redo': {
        const { revert } = this.deps;
        if (!revert) {
          done({ ok: false, error: t('Not connected to OpenCode.') });
          return;
        }
        done(await (name === 'undo' ? revert.undo(sessionID) : revert.redo(sessionID)));
        return;
      }
    }
  }

  /**
   * SPEC-CHG-07, FR-CHG-04: "Revert to before this message" (`{message}`, a user message of the
   * session; the revert checks the store lists it), else a Quick Pick of the user messages. Without
   * a session ID, the active chat editor's; with none open, it says so. The outcome shows in the
   * chat editor; the button waits for it.
   */
  private async revert(sessionID: unknown, args: unknown): Promise<void> {
    const chat = this.target(sessionID);
    if (!chat) {
      if (sessionID === undefined) {
        void vscode.window.showInformationMessage(
          t('Open the chat editor of the session to revert it.'),
        );
      }
      return;
    }
    const message = isRecord(args) && typeof args.message === 'string' ? args.message : undefined;
    const { revert } = this.deps;
    this.postResult(
      chat,
      'revert',
      revert
        ? await revert.revert(chat.sessionID, message)
        : { ok: false, error: t('Not connected to OpenCode.') },
    );
  }

  /** SPEC-CHG-07, FR-CHG-05: "Undo revert" of the banner, or from the Command Palette. */
  private async undoRevert(sessionID: unknown): Promise<void> {
    const chat = this.target(sessionID);
    if (!chat) {
      if (sessionID === undefined) {
        void vscode.window.showInformationMessage(
          t('Open the chat editor of the session to revert it.'),
        );
      }
      return;
    }
    const { revert } = this.deps;
    this.postResult(
      chat,
      'revert',
      revert
        ? await revert.undoRevert(chat.sessionID)
        : { ok: false, error: t('Not connected to OpenCode.') },
    );
  }

  /** SPEC-CHAT-07: Stop, from the button, Escape or the Command Palette. */
  private async cancel(sessionID: unknown): Promise<void> {
    const chat = this.target(sessionID);
    if (!chat) return;
    this.postResult(chat, 'cancel', await this.act((a) => a.cancel(chat.sessionID)));
  }

  /**
   * SPEC-CHAT-16: Retry and "Compact and retry" of the failed answer named in `args` (`{message}`,
   * from its error block), else of the last failed answer of the chat editor.
   */
  private async retry(sessionID: unknown, args: unknown, compact: boolean): Promise<void> {
    const chat = this.target(sessionID);
    if (!chat) return;
    const message = isRecord(args) && typeof args.message === 'string' ? args.message : undefined;
    const outcome = await this.act((a) =>
      compact ? a.compactAndRetry(chat.sessionID, message) : a.retry(chat.sessionID, message),
    );
    this.postResult(chat, 'retry', outcome);
  }

  /**
   * SPEC-CHAT-05 "Edit" of a queued message (`{item}`, else the newest): once it is removed, its
   * text is added to the draft, its files and subagents (`context`, the copies the host checked
   * before the removal, #194) to the chips row as an add (new grants, a numbered add), and the input
   * box gets the focus. A message whose attachments cannot all come back is refused and stays (it
   * can be removed). An error shows below the input box; an outcome that is not certain (the message
   * may have been sent) is also a warning, with text and chips back all the same. The chat editor
   * may have been closed while Edit waited: it opens again, so neither is lost.
   */
  private async editQueued(sessionID: unknown, args: unknown): Promise<void> {
    const chat = this.target(sessionID);
    const { actions } = this.deps;
    if (!chat) return;
    const asked = itemOf(args);
    // The room of the row as of the DELETE, also for an Edit from the Command Palette (review 1).
    const room = () => this.chipRoom(chat.sessionID);
    const outcome: EditOutcome = !asked.ok
      ? { ok: false, error: t('This message is no longer queued.') }
      : actions?.editQueued
        ? await actions.editQueued(chat.sessionID, asked.item, room)
        : { ok: false, error: t('Not connected to OpenCode.'), ...named(asked.item) };
    const editor = outcome.ok ? this.editorOf(chat) : chat;
    if (outcome.ok && !editor) {
      // Removed, but no chat editor took it back: counts only, never the text or a path.
      this.deps.logger.warn(
        `An edited queued message was lost: its chat editor did not open again (${String(outcome.context?.length ?? 0)} chips)`,
      );
    }
    if (outcome.ok && editor) {
      this.addDraft(editor, outcome.text);
      if (outcome.context && outcome.context.length > 0) {
        this.addContext(editor.sessionID, outcome.context);
      }
      // Revealed with the focus first, also from the Command Palette while the focus is in another
      // part of VS Code: the page takes the focus only once it has it (#457).
      editor.panel.reveal(undefined, false);
      this.focusInput(editor);
      if (outcome.warning !== undefined) void vscode.window.showWarningMessage(outcome.warning);
    }
    this.postResult(editor ?? chat, 'queue', outcome);
  }

  /** The chat editor of the session of `chat`, which opens again if it was closed meanwhile. */
  private editorOf(chat: ChatPanel): ChatPanel | undefined {
    if (!chat.disposed) return chat;
    if (!this.panels.has(chat.sessionID)) this.open(chat.sessionID);
    return this.panels.get(chat.sessionID);
  }

  /**
   * SPEC-CHAT-05 "Remove" of a queued message (`{item}`, else the newest); an error shows below the
   * input box.
   */
  private async removeQueued(sessionID: unknown, args: unknown): Promise<void> {
    const chat = this.target(sessionID);
    const { actions } = this.deps;
    if (!chat) return;
    const asked = itemOf(args);
    const outcome: QueueOutcome = !asked.ok
      ? { ok: false, error: t('This message is no longer queued.') }
      : actions?.removeQueued
        ? await actions.removeQueued(chat.sessionID, asked.item)
        : { ok: false, error: t('Not connected to OpenCode.'), ...named(asked.item) };
    this.postResult(chat, 'queue', outcome);
  }

  /** SPEC-CHAT-05, -07: "Remove all" and "Send queue now"; an error shows below the input box. */
  private async queueAction(
    sessionID: unknown,
    run: (actions: ChatActions, sessionID: string) => Promise<ActionOutcome> | undefined,
  ): Promise<void> {
    const chat = this.target(sessionID);
    if (!chat) return;
    const outcome = await this.act(
      (actions) =>
        run(actions, chat.sessionID) ??
        Promise.resolve({ ok: false, error: t('Not connected to OpenCode.') }),
    );
    this.postResult(chat, 'queue', outcome, undefined, undefined, true);
  }

  /**
   * SPEC-INST-07 "Continue": the session's chat editor opens (or comes to the front), so the new
   * turn shows, and "Continue where you left off." goes out. An error shows below its input box.
   */
  private async continueInterrupted(target: unknown): Promise<void> {
    const sessionID =
      typeof target === 'string'
        ? target
        : isRecord(target) && typeof target.id === 'string'
          ? target.id
          : this.target(undefined)?.sessionID;
    if (sessionID === undefined || !this.deps.store.session(sessionID)) return;
    this.open(sessionID);
    const chat = this.panels.get(sessionID);
    const outcome = await this.act((a) => a.continueInterrupted(sessionID));
    if (chat) this.postResult(chat, 'continue', outcome);
  }

  /**
   * SPEC-PLAT-02: the focus goes to the next pending card. With a session ID (a notification's
   * "Open", #80), that session's chat editor; else the active chat editor's. The chat editor is
   * revealed with the focus first: the page takes the focus only once it has it (#457), also when
   * the key was pressed in another part of VS Code.
   */
  private focusNextCard(sessionID: unknown): void {
    const chat = this.target(sessionID);
    if (!chat) return;
    chat.panel.reveal(undefined, false);
    this.focusCard(chat, 'next');
  }

  /**
   * SPEC-PERM-02, -08: answers a permission request of the chat editor of `sessionID`. The
   * arguments come from the webview (checked, checks.ts) or from anyone who runs the command: the
   * broker answers only a request pending in that chat editor's session tree. `{requests}` of a
   * card of several (#98) allows or saves each that is still pending, never denies. "Allow for this
   * session" (#86) takes `{request}` or `{requests}` and grants only what the card offers. Without a
   * request (the Command Palette, a keybinding), the chat editor answers with the card that has the
   * focus. `confirmed`: the user confirmed in the card an "Allow all" or Save of what it does not show
   * (issue 135); only the webview's message passes it, never the arguments of the command, so a
   * keybinding or another extension cannot.
   */
  private async answer(
    decision: CardDecision,
    sessionID: unknown,
    args: unknown,
    confirmed: ReplyAllOptions = {},
  ): Promise<void> {
    const chat = this.target(sessionID);
    if (!chat) return;
    const request = isRecord(args) && typeof args.request === 'string' ? args.request : undefined;
    const requests =
      isRecord(args) &&
      Array.isArray(args.requests) &&
      args.requests.every((id): id is string => typeof id === 'string')
        ? args.requests
        : undefined;
    // A caller that names requests in a form that is none answers nothing, not the focused card.
    if (
      isRecord(args) &&
      ((args.request !== undefined && request === undefined) ||
        (args.requests !== undefined && requests === undefined))
    ) {
      this.deps.logger.debug('Ignored an answer to permission requests that are not request IDs');
      return;
    }
    if (request === undefined && requests === undefined) {
      if (chat.ready) chat.post({ type: 'run', protocol: PROTOCOL, action: ANSWER_RUNS[decision] });
      return;
    }
    // A deny names one request and the step it confirmed.
    if (request === undefined && decision === 'reject') return;
    const { permissions } = this.deps;
    if (!permissions) {
      this.postResult(chat, 'reply', { ok: false, error: t('Not connected to OpenCode.') });
      return;
    }
    // Allow for this session (#86): the request, or the requests of a card of several.
    if (decision === 'session') {
      const outcome = permissions.allowForSession
        ? await permissions.allowForSession(chat.sessionID, requests ?? [request ?? ''])
        : {
            ok: false as const,
            error: t('Allow for this session is not offered for this request.'),
          };
      this.postResult(chat, 'reply', outcome);
      return;
    }
    if (request === undefined) {
      if (requests === undefined || decision === 'reject') return;
      // "Allow all" or Save of what the card does not show: only as the user confirmed it (issue 135).
      this.postResult(
        chat,
        'reply',
        await permissions.replyAll(
          chat.sessionID,
          requests,
          decision,
          confirmed.unlisted === true ? { unlisted: true } : {},
        ),
      );
      return;
    }
    const options: ReplyOptions = {};
    if (decision === 'reject' && isRecord(args)) {
      if (typeof args.feedback === 'string') options.message = args.feedback;
      const { step } = args;
      if (Array.isArray(step) && step.every((id): id is string => typeof id === 'string')) {
        options.step = step;
      }
    }
    const outcome = await permissions.reply(chat.sessionID, request, decision, options);
    this.postResult(chat, 'reply', outcome);
  }

  /**
   * SPEC-CHG-09 (#358): Accept of a review card of the chat editor of `sessionID`: `once` to a held
   * edit (`PermissionBroker.accept`). The arguments come from the webview (checked, checks.ts) or
   * from anyone who runs the command: the broker answers only a held request pending in that chat
   * editor's session tree. `confirmed`: what the user confirmed on the card (not shown in full, a
   * file changed); only the webview's message passes it, never the command's arguments. Without a
   * request (the Command Palette, a keybinding), the focused review card answers as if clicked.
   */
  private async acceptHeld(
    sessionID: unknown,
    args: unknown,
    confirmed: { unlisted?: true; overwrite?: readonly number[] } = {},
  ): Promise<void> {
    const chat = this.target(sessionID);
    if (!chat) return;
    if (!isRecord(args) || args.request === undefined) {
      if (chat.ready) chat.post({ type: 'run', protocol: PROTOCOL, action: 'acceptChange' });
      return;
    }
    if (typeof args.request !== 'string') {
      this.deps.logger.debug('Ignored an Accept of a request that is no request ID');
      return;
    }
    const accept = this.deps.permissions?.accept?.bind(this.deps.permissions);
    if (!accept) {
      this.postResult(chat, 'reply', { ok: false, error: t('Not connected to OpenCode.') });
      return;
    }
    this.postResult(chat, 'reply', await accept(chat.sessionID, args.request, confirmed));
  }

  /**
   * SPEC-CHG-09 (#358): Reject of a review card: `reject` with the feedback (empty: "The user
   * rejected this change.", so the agent goes on), and the step the user confirmed, as a deny. Without
   * a request, the focused review card opens its reject step (a second run there sends).
   */
  private async rejectHeld(sessionID: unknown, args: unknown): Promise<void> {
    const chat = this.target(sessionID);
    if (!chat) return;
    if (!isRecord(args) || args.request === undefined) {
      if (chat.ready) chat.post({ type: 'run', protocol: PROTOCOL, action: 'rejectChange' });
      return;
    }
    await this.answer('reject', sessionID, args);
  }

  /**
   * SPEC-CHG-04 (#358): Open diff of a file of a held edit: `{held: {request, index}}`, a request
   * pending in the chat editor's session tree; the host builds both sides from its own request.
   */
  private async openHeldDiff(sessionID: unknown, args: unknown): Promise<void> {
    const chat = this.target(sessionID);
    const held = isRecord(args) ? heldFileRefOf(args.held) : undefined;
    if (!chat || !held || !this.deps.held) return;
    await this.deps.held.openDiff(chat.sessionID, held.request, held.index);
  }
  /**
   * SPEC-PERM-05: Submit or Dismiss of a form of the chat editor of `sessionID`. The arguments come
   * from the webview (checked, checks.ts) or from anyone who runs the command: the broker answers
   * only a form pending in that chat editor's session tree, with an answer that fits it. Without a
   * form (the Command Palette, a keybinding), the focused form card answers as if clicked. The
   * answer and the reason are never logged; a caller's malformed answer is dropped with a line that
   * names no value.
   */
  private async answerForm(
    what: 'submit' | 'dismiss',
    sessionID: unknown,
    args: unknown,
  ): Promise<void> {
    const chat = this.target(sessionID);
    if (!chat) return;
    const form = isRecord(args) && typeof args.form === 'string' ? args.form : undefined;
    if (form === undefined) {
      if (isRecord(args) && args.form !== undefined) {
        this.deps.logger.debug('Ignored an answer to a form that is no form ID');
        return;
      }
      const run: WebviewRunAction = what === 'submit' ? 'submitForm' : 'dismissForm';
      if (chat.ready) chat.post({ type: 'run', protocol: PROTOCOL, action: run });
      return;
    }
    const { forms } = this.deps;
    if (!forms) {
      this.postResult(
        chat,
        'form',
        { ok: false, error: t('Not connected to OpenCode.') },
        undefined,
        form,
      );
      return;
    }
    let outcome: FormOutcome;
    if (what === 'submit') {
      const answer = isRecord(args) ? parseAnswer(args.answer) : undefined;
      if (!answer) {
        this.deps.logger.debug('Ignored an answer to a form that is no answer');
        return;
      }
      outcome = await forms.submit(chat.sessionID, form, answer);
    } else {
      const reason = isRecord(args) && typeof args.reason === 'string' ? args.reason : undefined;
      outcome = await forms.dismiss(chat.sessionID, form, reason);
    }
    this.postResult(chat, 'form', outcome, undefined, form);
  }

  /**
   * SPEC-PERM-01, -04: sets the approval mode of the session of a chat editor, from the picker
   * (`{mode}`) or the Command Palette (a Quick Pick of the modes, for the active chat editor).
   * Going unattended while requests are pending asks first ("Approve 2 pending requests now?");
   * Cancel keeps the mode. The mode goes to the session and its children (`ApprovalModes.set`).
   */
  private async setApprovalMode(sessionID: unknown, args: unknown): Promise<void> {
    const chat = this.target(sessionID);
    const { approval, store } = this.deps;
    if (!chat || !approval || store.session(chat.sessionID) === undefined) {
      if (sessionID === undefined) {
        void vscode.window.showInformationMessage(
          t('Open the chat editor of a session to set its approval mode.'),
        );
      }
      return;
    }
    const given = isRecord(args) ? args.mode : undefined;
    // A caller that names something that is no mode sets nothing.
    if (given !== undefined && given !== 'asConfigured' && given !== 'unattended') {
      this.deps.logger.debug('Ignored an approval mode that is none');
      return;
    }
    // Compared with what the last switch wants, not with the mode that counts: a switch back while
    // the write of a switch to unattended is on its way is a switch.
    const mode = given ?? (await this.pickApprovalMode(approval.intent(chat.sessionID)));
    if (mode === undefined) return;
    // "As configured" for a session made unattended elsewhere writes it to OpenCode.
    const elsewhere = mode === 'asConfigured' && approval.setElsewhere?.(chat.sessionID) === true;
    if (mode === approval.intent(chat.sessionID) && !elsewhere) return;
    if (mode === 'unattended' && !(await this.confirmUnattended(chat.sessionID))) return;
    const outcome = await approval.set(chat.sessionID, mode);
    this.refresh(chat);
    if (outcome.ok) {
      this.postResult(chat, 'approval', { ok: true });
      return;
    }
    this.postResult(chat, 'approval', {
      ok: false,
      error: this.approvalError(mode, outcome.error),
    });
  }

  /**
   * Going unattended while requests are pending asks first ("Approve 2 pending requests now?");
   * true: go on.
   */
  private async confirmUnattended(sessionID: string): Promise<boolean> {
    const pending = this.deps.approval?.pendingAt(sessionID) ?? 0;
    if (pending === 0) return true;
    const approve = t('Approve and run unattended');
    const answer = await vscode.window.showWarningMessage(
      plural(
        pending,
        {
          one: t('Approve {0} pending request now?', pending),
          other: t('Approve {0} pending requests now?', pending),
        },
        vscode.env.language,
      ),
      {
        modal: true,
        detail: t(
          'Unattended approves every permission request of this session and its subagents once, automatically: the pending ones, and new ones that arrive while this dialog is open. Deny rules of OpenCode stay.',
        ),
      },
      approve,
    );
    return answer === approve;
  }

  /** What a failed switch means for the session, in the words of the connection. */
  private approvalError(mode: ViewApprovalMode, error: string): string {
    // Without a connection the error is the client's, in English: say it in the user's language.
    const reason =
      this.deps.connection.status.state === 'connected' ? error : t('Not connected to OpenCode.');
    return mode === 'unattended'
      ? t('The approval mode was not saved, the session stays as configured: {0}', reason)
      : t(
          'This window approves nothing of this session automatically, also after a reload. It is not saved in OpenCode yet and is written again when the window reconnects: {0}',
          reason,
        );
  }

  /**
   * SPEC-PERM-04: sessions made unattended outside this workspace (another window or client) are
   * not honoured: one warning each, with "Allow unattended" (the confirmation when requests are
   * pending, then the switch, which opts in) and "Set as configured" (written to OpenCode).
   * Dismissing it changes nothing. More than a few at once become one warning without actions.
   */
  private widenedElsewhere(sessionIDs: readonly string[]): void {
    const { approval, store } = this.deps;
    if (!approval) return;
    if (sessionIDs.length > MAX_WIDENED_NOTICES) {
      void vscode.window.showWarningMessage(
        t(
          '{0} sessions were set to unattended outside this window. Their requests are not approved automatically; set a session to unattended here to allow it.',
          sessionIDs.length,
        ),
      );
      return;
    }
    for (const sessionID of sessionIDs) {
      const rootID = store.ancestry(sessionID).at(-1) ?? sessionID;
      const label = signalLabel(store, { kind: 'approval', sessionID, rootID }, t);
      const allow = t('Allow unattended');
      const reset = t('Set as configured');
      void Promise.resolve(
        vscode.window.showWarningMessage(
          approval.widenedAfterError?.(sessionID) === true
            ? t(
                '"{0}" was set to unattended after the switch reported an error, probably by that switch. Its requests are not approved automatically.',
                label,
              )
            : t(
                '"{0}" was set to unattended outside this window. Its requests are not approved automatically.',
                label,
              ),
          allow,
          reset,
        ),
      ).then(async (answer) => {
        if (answer !== allow && answer !== reset) return;
        if (store.session(sessionID) === undefined) return;
        // Checked again when clicked: switched back meanwhile, or allowed in another way.
        if (answer === allow && approval.setElsewhere?.(sessionID) === false) return;
        const mode: ViewApprovalMode = answer === allow ? 'unattended' : 'asConfigured';
        if (mode === 'unattended' && !(await this.confirmUnattended(sessionID))) return;
        const outcome = await approval.set(sessionID, mode);
        this.refreshAll();
        if (!outcome.ok) {
          void vscode.window.showErrorMessage(this.approvalError(mode, outcome.error));
        }
      });
    }
  }

  /**
   * SPEC-CHG-11, FR-CHG-12: sets the review mode of the session of a chat editor, from the picker
   * (`{reviewMode}`) or the Command Palette (a Quick Pick of the modes, for the active chat editor).
   * The mode goes to the session and its subagent sessions (`ReviewModes.set`). A switch away
   * from "Per change" does widen (its `edit * ask` rule goes, issue 360): edits then run as the
   * rules of the agent and the config allow, without a review card. That is the user's choice in
   * the picker and widens nothing past their own rules, so nothing is asked first.
   * A failed write is reported and the picker keeps showing the mode OpenCode has.
   */
  private async setReviewMode(sessionID: unknown, args: unknown): Promise<void> {
    const chat = this.target(sessionID);
    const { reviewMode: review, store } = this.deps;
    if (!chat || !review || store.session(chat.sessionID) === undefined) {
      if (sessionID === undefined) {
        void vscode.window.showInformationMessage(
          t('Open the chat editor of a session to set its review mode.'),
        );
      }
      return;
    }
    const given = isRecord(args) ? args.reviewMode : undefined;
    // A caller that names something that is no review mode of this version sets nothing.
    if (given !== undefined && given !== 'perChange' && given !== 'perTask' && given !== 'none') {
      this.deps.logger.debug('Ignored a review mode that is none');
      return;
    }
    const mode = given ?? (await this.pickReviewMode(review.intent(chat.sessionID)));
    if (mode === undefined || !review.needsWrite(chat.sessionID, mode)) return;
    const outcome = await review.set(chat.sessionID, mode);
    this.refresh(chat);
    if (outcome.ok) {
      this.postResult(chat, 'review', { ok: true });
      return;
    }
    // Without a connection the error is the client's, in English: say it in the user's language.
    const reason =
      this.deps.connection.status.state === 'connected'
        ? outcome.error
        : t('Not connected to OpenCode.');
    this.postResult(chat, 'review', {
      ok: false,
      error: t('The review mode was not saved: {0}', reason),
    });
  }

  /** The Quick Pick of the review modes, the strictest first (#360), the current one marked. */
  private async pickReviewMode(current: ViewReviewMode): Promise<ViewReviewMode | undefined> {
    const items: (vscode.QuickPickItem & { mode: ViewReviewMode })[] = [
      {
        mode: 'perChange',
        label: t('Per change'),
        detail: t('Every change waits for your review before it is written.'),
      },
      {
        mode: 'perTask',
        label: t('Per task'),
        detail: t('The changes of a task are offered for review when the task ends.'),
      },
      {
        mode: 'none',
        label: t('No review'),
        detail: t('No review step: the changes are not offered for review.'),
      },
    ];
    for (const item of items) if (item.mode === current) item.description = t('current');
    const picked = await vscode.window.showQuickPick(items, { placeHolder: t('Review mode') });
    return picked?.mode;
  }

  /** The Quick Pick of the approval modes, the current one marked. */
  private async pickApprovalMode(current: ViewApprovalMode): Promise<ViewApprovalMode | undefined> {
    const items: (vscode.QuickPickItem & { mode: ViewApprovalMode })[] = [
      {
        mode: 'asConfigured',
        label: t('As configured'),
        detail: t('You answer every request OpenCode is configured to ask about.'),
      },
      {
        mode: 'unattended',
        label: t('Unattended'),
        detail: t(
          'Every request OpenCode asks about is approved once, automatically. Deny rules stay.',
        ),
      },
    ];
    for (const item of items) if (item.mode === current) item.description = t('current');
    const picked = await vscode.window.showQuickPick(items, { placeHolder: t('Approval mode') });
    return picked?.mode;
  }

  private async act(run: (actions: ChatActions) => Promise<ActionOutcome>): Promise<ActionOutcome> {
    const { actions } = this.deps;
    if (!actions) return { ok: false, error: t('Not connected to OpenCode.') };
    return run(actions);
  }

  /**
   * How a send, a cancel or a retry ended; a hidden chat editor gets it after its next `init`, a
   * closed one never. A send names its text: the webview takes it out of the draft (SPEC-CHAT-06).
   */
  private postResult(
    chat: ChatPanel,
    action: ResultAction,
    outcome: ActionOutcome | FormOutcome | SendOutcome | EditOutcome | QueueOutcome,
    text?: string,
    form?: string,
    card?: true,
    contextItems?: ContextItem[],
  ): void {
    if (chat.disposed) return;
    const result: ResultMessage = outcome.ok
      ? { type: 'result', protocol: PROTOCOL, action, ok: true }
      : { type: 'result', protocol: PROTOCOL, action, ok: false, error: outcome.error };
    if (text !== undefined) result.text = text;
    // SPEC-CHAT-09: the chips that went with the send leave the chips row with its text. An empty
    // list says none went (one of the extension's own slash commands, SPEC-CHAT-08): the row stays.
    if (contextItems !== undefined) result.contextItems = contextItems;
    // SPEC-PERM-05: the card of the form shows OpenCode's error at the field it named.
    if (form !== undefined) result.form = form;
    if (!outcome.ok && 'field' in outcome && outcome.field !== undefined) {
      result.field = outcome.field;
    }
    // SPEC-CHAT-05, -07: a send that went to the queue, or one that waits for the choice about the
    // held messages.
    if (outcome.ok && 'queued' in outcome && outcome.queued) result.queued = true;
    if (!outcome.ok && 'held' in outcome && outcome.held !== undefined) result.held = outcome.held;
    // SPEC-CHAT-05: the message an Edit or Remove was about, so the webview ends its wait only.
    if ('item' in outcome && outcome.item !== undefined) result.item = outcome.item;
    // The result of a card action of the queue ("Remove all", "Send queue now").
    if (card) result.card = true;
    if (chat.ready) chat.post(result);
    else chat.resultsPending.push(result);
  }

  /**
   * The context keys of the focus in the active chat editor: its input box has it (Enter and
   * Escape), its page has it outside its fields and lists (F2 and Delete, issue 202). Each is set
   * only when it changes.
   */
  private updateFocusContext(): void {
    const active = [...this.panels.values()].find((chat) => chat.panel.active);
    const input = active?.inputFocused ?? false;
    if (input !== this.inputContext) {
      this.inputContext = input;
      void vscode.commands.executeCommand('setContext', CONTEXT.chatInputFocused, input);
    }
    const page = active?.pageFocused ?? false;
    if (page !== this.pageContext) {
      this.pageContext = page;
      void vscode.commands.executeCommand('setContext', CONTEXT.chatPageFocused, page);
    }
  }

  /** SPEC-API-10: the webview reached the top of the history; one page at a time. */
  private loadOlder(chat: ChatPanel): void {
    if (chat.loadingOlder || this.deps.store.olderCursor(chat.sessionID) === undefined) return;
    chat.loadingOlder = true;
    this.refresh(chat);
    this.deps.connection
      .loadOlder(chat.sessionID)
      .catch((error: unknown) => {
        this.deps.logger.warn(
          `Loading older messages failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        chat.loadingOlder = false;
        this.refresh(chat);
      });
  }

  /** "done" ends when the user looks at the session (SPEC-API-06 AC-2). */
  private activeChanged(): void {
    const active = [...this.panels.values()].find((chat) => chat.panel.active);
    this.deps.store.setActiveSession(active?.sessionID);
    // The most recently active first; a closed one leaves the list (SPEC-CHAT-09).
    for (let index = this.recent.length - 1; index >= 0; index--) {
      const id = this.recent[index];
      if (id === undefined || !this.panels.has(id) || id === active?.sessionID) {
        this.recent.splice(index, 1);
      }
    }
    if (active) this.recent.unshift(active.sessionID);
    this.updateFocusContext();
    if (active?.sessionID !== this.active) {
      this.active = active?.sessionID;
      this.activeEmitter.fire(this.active);
    }
  }

  private storeChanged(change: StoreChange): void {
    // A chat editor shows its subagents' status and requests too (Stop, the pending notice).
    const concerned = new Set<string>();
    for (const id of change.sessionIDs) {
      for (const above of this.deps.store.ancestry(id)) concerned.add(above);
    }
    // SPEC-SUB-06 (#299): a subagent's header names its ancestors, so a rename or a removal of one
    // (also one the store no longer holds: `ancestry` lists its ID) changes the header.
    if (change.kinds.has('sessions')) {
      for (const chat of this.panels.values()) {
        const above = this.deps.store.ancestry(chat.sessionID).slice(1);
        if (above.some((id) => change.sessionIDs.has(id))) concerned.add(chat.sessionID);
      }
    }
    // The context limits of the models show in every chat editor's usage indicator (SPEC-CHAT-14).
    if (
      change.withdrawn.permissions.length > 0 ||
      change.withdrawn.forms.length > 0 ||
      change.kinds.has('models')
    ) {
      for (const id of this.panels.keys()) concerned.add(id);
    }
    for (const chat of this.panels.values()) {
      if (!change.reset && !concerned.has(chat.sessionID)) continue;
      const exists = this.deps.store.session(chat.sessionID) !== undefined;
      // Gone after it was there, or not in a full snapshot: deleted (SPEC-CHAT-01).
      chat.deleted = !exists && (chat.deleted || chat.seen || change.reset);
      if (exists) chat.seen = true;
      this.updateTab(chat);
      if (!chat.ready) continue;
      if (chat.tracker.hasFirstToken(this.deps.store.messages(chat.sessionID)))
        chat.throttle.flush();
      else chat.throttle.trigger();
    }
  }

  private refreshAll(): void {
    for (const chat of this.panels.values()) this.refresh(chat);
  }

  private refresh(chat: ChatPanel): void {
    this.updateTab(chat);
    if (chat.ready) chat.throttle.trigger();
  }

  private updateTab(chat: ChatPanel): void {
    const record = this.deps.store.session(chat.sessionID);
    if (record) chat.seen = true;
    const status = record ? this.deps.store.displayStatus(chat.sessionID) : undefined;
    chat.setTab(
      record?.title?.trim() || t('Untitled session'),
      status && !chat.deleted ? icons.statuses[status] : icons.fallback,
      this.deps.extensionUri,
    );
  }

  /** Everything of the view but the messages: the header, the connection and the paging. */
  private viewHead(chat: ChatPanel): Omit<ViewState, 'messages'> {
    const { store, connection } = this.deps;
    const session = viewSession(store, {
      sessionID: chat.sessionID,
      deleted: chat.deleted,
      folder: viewDescription(
        vscode.workspace.workspaceFolders?.map((folder) => ({
          name: folder.name,
          scheme: folder.uri.scheme,
        })),
      ),
      t,
      stopping: this.deps.actions?.stopping?.(chat.sessionID) ?? false,
      replying: (id) =>
        (this.deps.permissions?.replying(id) ?? false) || (this.deps.forms?.replying(id) ?? false),
      ...(this.deps.held ? { held: this.deps.held } : {}),
      ...(this.deps.approval
        ? { approval: (id: string) => this.deps.approval?.mode(id) ?? 'asConfigured' }
        : {}),
      ...(this.deps.reviewMode
        ? { review: (id: string) => this.deps.reviewMode?.mode(id) ?? 'perTask' }
        : {}),
      ...(this.deps.pickers
        ? {
            pickers: {
              models: this.deps.pickers.state.models.models,
              agents: this.deps.pickers.state.agents,
            },
          }
        : {}),
      ...(this.deps.grants
        ? { grants: (id: string) => this.deps.grants?.count(id).patterns ?? 0 }
        : {}),
      ...(this.deps.savedEdits
        ? { savedEdits: (id: string) => this.deps.savedEdits?.view(id) }
        : {}),
      ...(chat.todoFound ? { foundTodo: chat.todoFound } : {}),
      todoSince: chat.openedAt,
    });
    // SPEC-CHG-02 per session (#254): "Changes (n)" in the header; 0 or no panel: no button.
    if (chat.changeCount > 0 && session.presence === 'known' && this.panelSource()) {
      session.changes = chat.changeCount;
    }
    return {
      session,
      connection: viewConnection(connection.status, t, this.deps.providers?.state === 'none'),
      history: viewHistory(store.olderCursor(chat.sessionID) !== undefined, chat.loadingOlder),
      ...(this.deps.commands ? { commands: this.slashList(this.deps.commands) } : {}),
      // The agent list rides in `init` and when the agents change, not in the session (#188): only
      // for a session with the pickers (a subagent's chat, a loading or deleted one has none).
      ...(session.agentPicker && this.deps.pickers
        ? { agents: this.agentList(this.deps.pickers) }
        : {}),
    };
  }

  /**
   * The agent list (#188): the same object while the agents (and how many more there are) are the
   * same, whatever else the catalog read changed (the models).
   */
  private agentList(pickers: Pick<PickerCatalog, 'state'>): ViewAgentList {
    const from = pickers.state;
    if (this.agentCache?.from === from) return this.agentCache.list;
    const list = viewAgents(from.agents, from.moreAgents);
    const json = JSON.stringify(list);
    if (this.agentCache?.json === json) this.agentCache = { ...this.agentCache, from };
    else this.agentCache = { from, json, list };
    return this.agentCache.list;
  }

  /** The list of slash commands (SPEC-CHAT-08): made again only when the catalog changed. */
  private slashList(commands: SlashCommands): ViewSlashCommand[] {
    const from = commands.catalog.state;
    if (this.commandList?.from !== from) {
      this.commandList = { from, list: viewCommands(from.commands, t) };
    }
    return this.commandList.list;
  }

  /** Everything the webview shows, with the turns' changes under their answers (#228). */
  private viewState(chat: ChatPanel, ends: ReadonlyMap<string, TurnEnd>): ViewState {
    const messages: ViewMessage[] = [];
    for (const message of this.deps.store.messages(chat.sessionID)) {
      const view = this.viewWithChanges(chat, ends, message);
      if (view) messages.push(view);
    }
    return { ...this.viewHead(chat), messages };
  }

  /**
   * The turns of the history the chat editor shows and the messages that end them (#249): what a
   * diff query or "Show all" may name. A "Show all" of a message that ends no turn any more goes.
   */
  private setTurns(chat: ChatPanel, ends: ReadonlyMap<string, TurnEnd>): void {
    chat.turns = new Set([...ends.values()].map((end) => end.turn));
    chat.turnEndIDs = new Set(ends.keys());
    for (const id of chat.changesAll) if (!ends.has(id)) chat.changesAll.delete(id);
  }

  /** Where the session's task results show (SPEC-CHG-10, #235); reads nothing. */
  private setPlacements(chat: ChatPanel, messages: readonly Message[]): void {
    const { tasks } = this.deps;
    chat.placements =
      tasks && this.deps.review
        ? tasks.placements(chat.sessionID, messages, this.turnStarts(chat))
        : new Map<string, TaskPlacement>();
    for (const shown of chat.tasksShown) {
      const [id = '', key] = shown.split('\u0000');
      if (chat.placements.get(id)?.key !== key) chat.tasksShown.delete(shown);
    }
    // The revisions of rows' keys no result of this editor shows any more go (review 2).
    const keys = new Set([...chat.placements.values()].map((placement) => placement.key));
    for (const key of chat.taskRevision.keys()) if (!keys.has(key)) chat.taskRevision.delete(key);
  }

  /** The patch: the head anew, and of the messages only those that changed (SPEC-API-10). */
  private flush(chat: ChatPanel): void {
    if (!chat.ready) return;
    const messages = this.deps.store.messages(chat.sessionID);
    this.lookBackTodo(chat, messages);
    chat.todoFirst = this.firstTodoMessage(messages);
    const ends = this.deps.review
      ? turnEnds(messages, this.revertBoundary(chat), this.turnStarts(chat))
      : new Map<string, TurnEnd>();
    this.setTurns(chat, ends);
    this.setPlacements(chat, messages);
    this.refreshChanges(chat, messages, ends);
    const patch = chat.tracker.patch(this.viewHead(chat), {
      messages,
      version: (id) => this.versionOf(chat, ends, id),
      view: (message) => this.viewWithChanges(chat, ends, message),
    });
    if (patch) chat.post(patch);
    // The session's changes panel, while the page shows it (#254).
    this.postPanel(chat);
    // The lists or the current model changed (a catalog read late, a login, a switch elsewhere):
    // the open model list shows them too (SPEC-CFG-07, #204).
    this.postModels(chat);
  }

  /**
   * SPEC-CHAT-13 (#392): once per chat editor, when its history first has messages and none of them
   * holds a todo list (before a staged revert), reads back up to `TODO_LOOKBACK_PAGES` older pages
   * for the latest one. The pages are not put into the store: only the list is kept, in the chat
   * editor. Nothing found shows no line. Logs name counts, never todo text.
   */
  private lookBackTodo(chat: ChatPanel, messages: readonly Message[]): void {
    const read = this.deps.connection.historyPage?.bind(this.deps.connection);
    if (chat.todoLooked || !read || messages.length === 0) return;
    chat.todoLooked = true;
    const { sessionID } = chat;
    const boundary = this.revertBoundary(chat);
    const cursor = this.deps.store.olderCursor(sessionID);
    if (cursor === undefined || latestTodo(messages, boundary)) return;
    const controller = new AbortController();
    chat.todoLookback = controller;
    findTodo((at, signal) => read(sessionID, at, signal), cursor, boundary, controller.signal)
      .then((found) => {
        if (controller.signal.aborted || chat.disposed) return;
        this.deps.logger.debug(
          found
            ? `Todo list read back from older pages: ${String(found.todos.length)} items`
            : 'No todo list in the older pages read back',
        );
        if (!found) return;
        chat.todoFound = found;
        this.refresh(chat);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.deps.logger.debug(
          `Reading back the todo list failed: ${error instanceof Error ? error.name : 'error'}`,
        );
      })
      .finally(() => {
        if (chat.todoLookback === controller) chat.todoLookback = undefined;
      });
  }

  /**
   * The answer to the chat editor's newest model list query (SPEC-CFG-07, #204, #218): the models
   * that match that query's filter (the chat editor's `modelsFilter`, also when a change of the
   * lists sends it again), the providers that are not set up, and the current model. Sent again
   * only when the lists or the current model changed since the last answer to that query; the
   * webview takes it only while its list is open. None for a subagent's chat (no pickers), before
   * the first query, and while the read of the catalog that the opening started runs (the answer
   * comes when it ends, from the catalog after it).
   */
  private postModels(chat: ChatPanel): void {
    const pickers = this.deps.pickers;
    if (!pickers || !chat.ready || chat.modelsSeq < 0 || chat.modelsReading) return;
    if (this.deps.store.session(chat.sessionID)?.parentID !== undefined) return;
    const lists = pickers.state;
    const model = sessionChoice(this.deps.store, chat.sessionID, lists.agents).model;
    const current = model ? JSON.stringify([model.providerID, model.id]) : '';
    const sent = chat.modelsSent;
    if (sent?.seq === chat.modelsSeq && sent.lists === lists && sent.current === current) return;
    chat.modelsSent = { seq: chat.modelsSeq, lists, current };
    chat.post({
      type: 'models',
      protocol: PROTOCOL,
      seq: chat.modelsSeq,
      ...viewModels(lists.models, model, vscode.env.language, chat.modelsFilter),
    });
  }

  /** A message of the webview: checked first (checks.ts), dropped with a debug line if it fails. */
  private received(chat: ChatPanel, raw: unknown): void {
    chat.tapped('fromWebview', raw);
    const checked = checkWebviewMessage(raw, {
      sessionID: chat.sessionID,
      exists: (id) => this.deps.store.session(id) !== undefined,
      hasMessage: (id, messageID) =>
        this.deps.store.messages(id).some((message) => message.id === messageID),
      hasRequest: (id, requestID) => this.deps.permissions?.pendingIn(id, requestID) !== undefined,
      hasForm: (id, formID) => this.deps.forms?.pendingIn(id, formID) !== undefined,
      hasQueued: (id, inboxID) =>
        queuedItems(this.deps.store.inbox(id)).some((item) => item.id === inboxID),
      hasSubagentCall: (id, messageID, partID) =>
        this.subagentCall(id, messageID, partID) !== undefined,
      // Issue 301: a row of the running subagents' list names a descendant of the chat's session.
      hasDescendant: (id, childID) =>
        this.deps.store.descendants(id).some((descendant) => descendant.id === childID),
      // SPEC-CHG-03 (#228): only a change the review manager lists, of a turn the chat editor
      // shows (#249: a page cannot make the manager read any turn it knows).
      // A task row (#303, `task`): any source's change; a subagent's diff (`source`): that
      // source's, a source of the task in the summary's store.
      hasChange: (id, turn, path, to, row) => {
        const review = this.deps.review;
        if (!review || !chat.turns.has(turn)) return false;
        if (to !== undefined && this.deps.tasks?.has(id, turn, to) !== true) return false;
        const key = rangeKey(turn, to);
        if (row?.source !== undefined) {
          const found = this.deps.tasks?.sourceOf?.(id, key, row.source);
          return found !== undefined && review.hasChange(found.sessionID, found.key, path);
        }
        if (row?.task === true)
          return this.listsRow({ sessionID: id, turn: key, path, task: true });
        return review.hasChange(id, key, path);
      },
      // #303: Open of a subagent's line, a source of a task the summary recorded.
      hasSubagent: (id, turn, to, child) =>
        chat.turns.has(turn) &&
        (to === undefined || this.deps.tasks?.has(id, turn, to) === true) &&
        this.deps.tasks?.sourceOf?.(id, rangeKey(turn, to), child) !== undefined,
      // SPEC-CHG-04 (#232): Open all of a turn of an answer the chat editor shows; of a task (#235),
      // only one the summary recorded.
      hasTurn: (id, turn, to) =>
        this.deps.review !== undefined &&
        chat.turns.has(turn) &&
        (to === undefined || this.deps.tasks?.has(id, turn, to) === true),
    });
    if (!checked.ok) {
      const type =
        isRecord(raw) && typeof raw.type === 'string' && TYPES.has(raw.type) ? raw.type : 'unknown';
      this.deps.logger.debug(`Dropped a chat editor message of type ${type}: ${checked.reason}`);
      // A send always gets an answer, or the webview would wait for it for good.
      if (type === 'send') {
        this.postResult(chat, 'send', { ok: false, error: t('The message could not be sent.') });
      }
      // So does a diff query of the chat editor's session (#249): its row would read "Loading the
      // diff..." for good. Nothing is read for it.
      const { query } = checked;
      if (query && this.deps.review && chat.ready) {
        const { turn, path, view, seq, to, source } = query;
        chat.post({
          type: 'diff',
          protocol: PROTOCOL,
          seq,
          turn,
          path,
          view,
          ...(to === undefined ? {} : { to }),
          ...(source === undefined ? {} : { source }),
          reason: 'gone',
        });
      }
      return;
    }
    void this.handle(chat, checked.message).catch((error: unknown) => {
      this.deps.logger.warn(
        `A chat editor action failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private async handle(chat: ChatPanel, message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case 'ready':
        // A page that (re)loaded has the focus nowhere yet; it reports where it gets it.
        chat.unfocused();
        this.updateFocusContext();
        // SPEC-CHAT-09 (#215): a page that (re)loaded applied every add posted to it before, or
        // lost it with its teardown (a hidden tab has no DOM); those `init` posts below come later.
        // Their items no saved state listed go now (review 1), not with the page's next saved
        // state: a script in the page decides when that comes.
        chat.coveredSeq = chat.postedSeq;
        this.grants.reloaded(chat.sessionID, chat.coveredSeq);
        this.init(chat);
        return;
      case 'send': {
        const { sessionID, text, held, contextItems } = message;
        // SPEC-CHAT-08: a text that starts with a command's `/name` runs it; any other is a message.
        const { commands } = this.deps;
        const call = commands
          ? slashCall(text, (name) => commands.catalog.has(name), message.slash)
          : undefined;
        if (call?.kind === 'client') {
          await this.clientCommand(chat, call.name, call.text, text, contextItems ?? []);
          return;
        }
        // SPEC-CHAT-09: only items the host added to this chat editor go, by the host's copy; any
        // other refuses the send (the webview renders model output and cannot pick paths).
        const granted = this.grants.check(sessionID, contextItems ?? []);
        if (!granted.ok) {
          this.deps.logger.debug('Refused a send with a context item the host did not add');
          this.postResult(chat, 'send', { ok: false, error: notAddedError(granted.item) });
          return;
        }
        // A queued send (SPEC-CHAT-05) carries its items too: OpenCode keeps them with the inbox item
        // and delivers them with it, so they count as sent once it is queued.
        const { actions } = this.deps;
        let outcome: SendOutcome;
        if (call?.kind === 'opencode' && commands) {
          // #170: a command may run shell commands without a permission request, its argument in
          // them; the modal decides. A no runs nothing, and the draft stays. OpenCode runs it in the
          // session's folder, so its files are looked up there.
          const confirmation = await commands.confirm({
            name: call.name,
            argument: call.text,
            folder: this.deps.store.session(sessionID)?.directory,
          });
          if (!confirmation.ok) {
            this.postResult(chat, 'send', { ok: false, error: confirmation.error });
            return;
          }
          outcome = !actions?.command
            ? { ok: false, error: t('Not connected to OpenCode.') }
            : held === undefined
              ? await actions.command(sessionID, call.name, call.text, granted.items)
              : await actions.command(sessionID, call.name, call.text, granted.items, held);
          // A Run is kept only once the command went to OpenCode (queued counts).
          if (outcome.ok) confirmation.done();
        } else {
          outcome = !actions
            ? { ok: false, error: t('Not connected to OpenCode.') }
            : held === undefined
              ? await actions.send(sessionID, text, granted.items)
              : await actions.send(sessionID, text, granted.items, held);
        }
        if (outcome.ok) this.grants.sent(sessionID, granted.items);
        this.postResult(chat, 'send', outcome, text, undefined, undefined, contextItems);
        return;
      }
      case 'cancel':
        await this.cancel(message.sessionID);
        return;
      case 'inputFocus':
        chat.inputFocused = message.focused;
        this.updateFocusContext();
        return;
      case 'pageFocus':
        chat.pageFocused = message.focused;
        this.updateFocusContext();
        return;
      case 'command': {
        const { command, sessionID, text, block, request } = message;
        const fixed = actionOf(command)?.args;
        // Commands not about a chat editor (the guide, the login) get their own fixed arguments.
        if (fixed !== undefined) await vscode.commands.executeCommand(command, ...fixed);
        else if (text !== undefined)
          await vscode.commands.executeCommand(command, sessionID, { text });
        else if (block !== undefined)
          await vscode.commands.executeCommand(command, sessionID, { block });
        else if (message.item !== undefined)
          await vscode.commands.executeCommand(command, sessionID, { item: message.item });
        else if (message.message !== undefined)
          await vscode.commands.executeCommand(command, sessionID, { message: message.message });
        else if (request !== undefined && command === COMMANDS.pendingAccept) {
          // Accept of a review card (#358) with what the user confirmed on it (checks.ts: with
          // Accept only): not through the command, whose arguments anyone can pass.
          await this.acceptHeld(
            sessionID,
            { request },
            {
              ...(message.unlisted === true ? { unlisted: true as const } : {}),
              ...(message.overwrite !== undefined ? { overwrite: message.overwrite } : {}),
            },
          );
        } else if (message.held !== undefined) {
          // Open diff of a held file (#358): the request and index only (checked above).
          await vscode.commands.executeCommand(command, sessionID, { held: message.held });
        } else if (request !== undefined) {
          const { feedback, step } = message;
          await vscode.commands.executeCommand(command, sessionID, {
            request,
            ...(feedback === undefined ? {} : { feedback }),
            ...(step === undefined ? {} : { step }),
          });
        } else if (
          message.unlisted === true &&
          message.requests !== undefined &&
          (command === COMMANDS.pendingAllowOnce || command === COMMANDS.pendingAllowAndSave)
        ) {
          // The confirmed "Allow all" or Save of the card (issue 135; checks.ts: those two only): not
          // through the command, whose arguments anyone can pass.
          await this.answer(
            command === COMMANDS.pendingAllowOnce ? 'once' : 'always',
            sessionID,
            { requests: message.requests },
            { unlisted: true },
          );
        } else if (message.requests !== undefined) {
          await vscode.commands.executeCommand(command, sessionID, { requests: message.requests });
        } else if (message.form !== undefined) {
          // SPEC-PERM-05: the answer and the reason go on as they are; never logged.
          const { form, answer, reason } = message;
          await vscode.commands.executeCommand(command, sessionID, {
            form,
            ...(answer === undefined ? {} : { answer }),
            ...(reason === undefined ? {} : { reason }),
          });
        } else if (message.card !== undefined) {
          // #304: the card only (checked above); the host reads the subagent from its own request.
          await vscode.commands.executeCommand(command, sessionID, { card: message.card });
        } else if (message.child !== undefined) {
          // Issue 301: the subagent's session ID only (checked above: a descendant of this chat's session).
          await vscode.commands.executeCommand(command, sessionID, { child: message.child });
        } else if (message.call !== undefined) {
          // issue 300: the call only (checked above); the host reads the child from the stored part.
          await vscode.commands.executeCommand(command, sessionID, {
            message: message.call.message,
            part: message.call.part,
          });
        } else if (message.path !== undefined) {
          await vscode.commands.executeCommand(command, sessionID, { path: message.path });
        } else if (message.reviewMode !== undefined) {
          await vscode.commands.executeCommand(command, sessionID, {
            reviewMode: message.reviewMode,
          });
        } else if (message.mode !== undefined)
          await vscode.commands.executeCommand(command, sessionID, { mode: message.mode });
        else if (message.agent !== undefined)
          await vscode.commands.executeCommand(command, sessionID, { agent: message.agent });
        else if (message.model !== undefined)
          await vscode.commands.executeCommand(command, sessionID, { model: message.model });
        // SPEC-CHG-04 (#232): the change or the turn, checked above (`hasChange`, `hasTurn`).
        else if (message.change !== undefined)
          await vscode.commands.executeCommand(command, sessionID, {
            turn: message.change.turn,
            path: message.change.path,
            ...(message.change.to === undefined ? {} : { to: message.change.to }),
            ...(message.change.task === true ? { task: true } : {}),
            ...(message.change.reverted === true ? { reverted: true } : {}),
          });
        else if (message.subagent !== undefined)
          // #303: checked above (`hasSubagent`); the host looks the subagent up again.
          await vscode.commands.executeCommand(command, sessionID, {
            turn: message.subagent.turn,
            ...(message.subagent.to === undefined ? {} : { to: message.subagent.to }),
            child: message.subagent.child,
          });
        else if (message.turn !== undefined)
          await vscode.commands.executeCommand(command, sessionID, {
            turn: message.turn,
            ...(message.to === undefined ? {} : { to: message.to }),
            ...(message.task === true ? { task: true } : {}),
            ...(message.reverted === true ? { reverted: true } : {}),
          });
        else await vscode.commands.executeCommand(command, sessionID);
        return;
      }
      case 'loadOlder':
        this.loadOlder(chat);
        return;
      case 'copy':
        await vscode.env.clipboard.writeText(message.text);
        return;
      case 'openLink': {
        const url = externalUrl(message.url);
        // VS Code asks before it opens a site the user has not trusted.
        if (url) await vscode.env.openExternal(vscode.Uri.parse(url, true));
        return;
      }
      case 'stateSaved':
        // Checked, not kept (VS Code keeps it for the serializer). Its chips only tell which of the
        // items the host added are still in the row, and the number of the last add it applied
        // (SPEC-CHAT-09): it never adds one. The adds posted before the page last loaded count as
        // applied (#215).
        this.grants.listed(
          chat.sessionID,
          message.state.contextItems,
          message.state.contextSeq,
          chat.coveredSeq,
        );
        this.savedChips(chat, message.state.contextItems.length, message.state.contextSeq);
        return;
      case 'resolvePaths':
        // The newest batch of a message goes last, replacing one that waits (SPEC-CHAT-12).
        chat.pathsPending.delete(message.messageID);
        chat.pathsPending.set(message.messageID, message.paths);
        for (const oldest of chat.pathsPending.keys()) {
          if (chat.pathsPending.size <= MAX_PENDING_BATCHES) break;
          chat.pathsPending.delete(oldest);
        }
        await this.checkPaths(chat);
        return;
      case 'mentionQuery': {
        // SPEC-CHAT-09 (#169): only the newest query of the chat editor is answered.
        const mentions = this.deps.mentions;
        if (!mentions) return;
        const entries = await chat.mentions.query(message.seq, message.query, (query, signal) =>
          mentions.search(query, signal),
        );
        if (entries && chat.ready) {
          chat.post({ type: 'mentionResults', protocol: PROTOCOL, seq: message.seq, entries });
        }
        return;
      }
      case 'mentionPick': {
        // What the host offered under that key, never a path of the webview's.
        const target = chat.mentions.offered(message.seq, message.key);
        if (!target || !this.deps.mentions) {
          this.deps.logger.debug('Dropped a mention pick of an entry the host did not offer');
          return;
        }
        if (target.kind === 'agent') {
          this.addContext(chat.sessionID, [
            { kind: 'agent', name: target.name, label: target.name },
          ]);
        } else {
          await this.deps.mentions.add(chat.sessionID, { kind: target.kind, path: target.path });
        }
        return;
      }
      case 'changesQuery':
        // SPEC-CHG-02 per session (#254): the panel opened, closed, or a group opened, closed or
        // paged. Open: answered at the next flush and again whenever what it shows changes;
        // closed: nothing more. Its turns are only those of the history (`panelTurns`); any other
        // the query names is ignored, so it cannot make the manager read a turn the chat editor
        // does not show.
        if (!message.open) {
          chat.panelQuery = undefined;
          chat.panelKey = '';
          return;
        }
        chat.panelQuery = { seq: message.seq, groups: message.groups };
        chat.panelAsks = { read: new Set(), sized: new Map() };
        chat.panelKey = '';
        // Through the throttle of the patches (review 1 of #254): a burst of queries is one answer.
        chat.throttle.trigger();
        return;
      case 'diffQuery': {
        // SPEC-CHG-03 (#228): the patch of a change the review manager lists (checked above, and
        // again by `diff`, which answers only for what the turn's read lists), cut to
        // `MAX_DIFF_LINES` lines and `MAX_DIFF_CHARS` characters. A change it no longer has is
        // `gone`; a read that throws is `failed`. The webview takes only its newest query's answer.
        // At most `MAX_DIFF_QUERIES_RUNNING` run at once; the others wait, the newest per row
        // (#249). A query with a `call` (#234) asks for the diff of a file of a tool call: the store
        // answers it, so it needs no review manager.
        const { call } = message;
        if (!this.deps.review && call === undefined) return;
        const row = JSON.stringify(
          call === undefined
            ? [message.turn, message.path, message.to ?? null, message.source ?? null]
            : ['call', call.messageID, call.callID, call.index],
        );
        chat.diffsWaiting.delete(row);
        chat.diffsWaiting.set(row, message);
        for (const [oldest, query] of chat.diffsWaiting) {
          if (chat.diffsWaiting.size <= MAX_DIFF_QUERIES_WAITING) break;
          chat.diffsWaiting.delete(oldest);
          const { turn, path, view, seq, to, source } = query;
          if (chat.ready) {
            chat.post({
              type: 'diff',
              protocol: PROTOCOL,
              seq,
              turn,
              path,
              ...(to === undefined ? {} : { to }),
              ...(source === undefined ? {} : { source }),
              view,
              reason: 'failed',
            });
          }
        }
        this.nextDiffs(chat);
        return;
      }
      case 'modelsQuery': {
        // SPEC-CFG-07 (#204, #218): the lists as they are now (a login or a new model since the last
        // event counts, #210), for the newest query of the chat editor only. A subagent's session has
        // no pickers (its chat editor gets no lists), so it gets no answer either.
        const pickers = this.deps.pickers;
        if (!pickers || this.deps.store.session(chat.sessionID)?.parentID !== undefined) return;
        // The query and its filter are the newest from here on: an older one that ends later finds
        // them changed and answers nothing. The filter is remembered per chat editor, so that an
        // answer a change of the lists sends later is filtered the same way.
        chat.modelsSeq = message.seq;
        chat.modelsFilter = message.filter ?? '';
        // Only the query that opens the list (no filter) reads the catalog again; a query of the open
        // list waits for that read, if one runs, so its answer is never made of the catalog before it.
        let reading = chat.modelsReading;
        if (message.filter === undefined) {
          reading = pickers.refresh().catch(() => undefined);
          chat.modelsReading = reading;
        }
        await reading;
        if (chat.modelsReading === reading) chat.modelsReading = undefined;
        if (chat.modelsSeq !== message.seq) return;
        this.postModels(chat);
        return;
      }
    }
  }

  /** The webview (re)loaded: everything from the store, then the focus if it was asked for. */
  private init(chat: ChatPanel): void {
    const ends = this.deps.review
      ? turnEnds(
          this.deps.store.messages(chat.sessionID),
          this.revertBoundary(chat),
          this.turnStarts(chat),
        )
      : new Map<string, TurnEnd>();
    this.setTurns(chat, ends);
    this.setPlacements(chat, this.deps.store.messages(chat.sessionID));
    // #392: a history loaded before the page was ready is looked back from here, once.
    this.lookBackTodo(chat, this.deps.store.messages(chat.sessionID));
    chat.todoFirst = this.firstTodoMessage(this.deps.store.messages(chat.sessionID));
    // A page that (re)loaded shows each task result anew: its first view may read (review 1, I2).
    chat.tasksShown.clear();
    // A page that (re)loaded has its panel closed (#254); the count is made anew.
    chat.panelQuery = undefined;
    chat.panelKey = '';
    chat.panelAsks = { read: new Set(), sized: new Map() };
    chat.changesKey = '';
    this.refreshChanges(chat, this.deps.store.messages(chat.sessionID), ends);
    const state = this.viewState(chat, ends);
    chat.tracker.reset(state, (id) => this.versionOf(chat, ends, id));
    chat.ready = true;
    // A (re)loaded webview counts its mention queries from the start (SPEC-CHAT-09, #169), and
    // those of its model list (#204).
    chat.mentions.reset();
    chat.modelsSeq = -1;
    chat.modelsFilter = '';
    chat.modelsReading = undefined;
    chat.modelsSent = undefined;
    // The queries of the page before wait no more (#249): its rows are gone.
    chat.diffsWaiting.clear();
    const { mentions, revert, ...rest } = chatStrings(t);
    // Without Accept and Discard the rows show neither button (SPEC-CHG-05, #233).
    if (!this.deps.reviewActions && rest.changes) {
      const changes = { ...rest.changes };
      delete changes.accept;
      delete changes.discard;
      delete changes.useRevert;
      delete changes.stopToDiscard;
      rest.changes = changes;
    }
    // Without the task results, no task strings (#235): the webview shows no task result.
    if (!this.deps.tasks && rest.changes?.task) {
      const changes = { ...rest.changes };
      delete changes.task;
      rest.changes = changes;
    }
    // Without what the panel needs, no "Changes" button and no link to it (#254).
    if (!this.panelSource() && rest.changes?.panel) {
      const changes = { ...rest.changes };
      delete changes.panel;
      rest.changes = changes;
    }
    // Without the revert the webview shows no revert button and no banner (SPEC-CHG-07).
    const strings = this.deps.revert && revert ? { ...rest, revert } : rest;
    chat.post({
      type: 'init',
      protocol: PROTOCOL,
      sessionID: chat.sessionID,
      language: vscode.env.language,
      // Without the @-mentions the webview opens no popup for `@` (it would wait for no answer).
      strings: this.deps.mentions && mentions ? { ...strings, mentions } : strings,
      theme: themeKind(vscode.window.activeColorTheme.kind),
      ...state,
    });
    for (const draft of chat.draftsPending.splice(0)) chat.post(draft);
    for (const context of chat.contextPending.splice(0)) chat.postContext(context);
    for (const result of chat.resultsPending.splice(0)) chat.post(result);
    if (chat.focusPending) {
      chat.focusPending = false;
      chat.post({ type: 'focusInput', protocol: PROTOCOL });
    }
    if (chat.cardFocusPending) {
      chat.post(cardFocus(chat.cardFocusPending));
      chat.cardFocusPending = undefined;
    }
  }
}

/** `focusNext` of the webview: the next card, or the first one (else the input box). */
function cardFocus(which: 'next' | 'first'): RunMessage {
  return which === 'first'
    ? { type: 'run', protocol: PROTOCOL, action: 'focusNext', first: true }
    : { type: 'run', protocol: PROTOCOL, action: 'focusNext' };
}

/**
 * The `{item}` argument of the queue commands, the inbox ID of a queued message: none (the newest
 * message acts), an ID, or invalid. Only no argument at all (`undefined`), or a record without an
 * `item` key, means the newest message. Any other argument that is no record (a bare string, a
 * number, an array, `null`) and any `item` that is no ID is refused: a caller that names something
 * never falls back to the newest message, it would edit or remove one the caller did not mean.
 */
function itemOf(args: unknown): { ok: true; item: string | undefined } | { ok: false } {
  if (args === undefined) return { ok: true, item: undefined };
  if (!isRecord(args)) return { ok: false };
  if (!Object.hasOwn(args, 'item')) return { ok: true, item: undefined };
  return isId(args.item) ? { ok: true, item: args.item } : { ok: false };
}

/** `{item}` of an outcome about the message `id` the caller named, if it named one. */
const named = (id: string | undefined): { item?: string } => (id === undefined ? {} : { item: id });
