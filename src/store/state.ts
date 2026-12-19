// The mutable state behind the session store, and the operations on it that events and snapshots
// share. Views never touch it: they read through `SessionStore` (store.ts).
import {
  type AssistantMessage,
  type CompactedContext,
  type FormRequest,
  type FormSettlement,
  type InboxItem,
  type Message,
  type Part,
  type PermissionNote,
  type PermissionRequest,
  type PermissionSettlement,
  type RetryInfo,
  type SettledForm,
  type SettledPermission,
  type ServerStatus,
  type SessionRecord,
  subagentChild,
  type TextPart,
  type ToolPart,
} from './model';
import type { Overlap } from './overlap';

/** State of a session that only the extension knows; a resync keeps it (SPEC-API-05 step 4). */
export type Flag = 'unseen' | 'interrupted' | 'unattended' | 'review';

export type ChangeKind =
  | 'sessions'
  | 'status'
  | 'messages'
  | 'inbox'
  | 'permissions'
  | 'forms'
  | 'flags'
  /** Providers, models or credentials changed: the catalog of OpenCode has to be read again. */
  | 'catalog'
  /** The commands of OpenCode changed (`command.updated`): the slash commands read them again (SPEC-CHAT-08). */
  | 'commands'
  /** The context limits of the models changed (`SessionStore.setModelLimits`, SPEC-CHAT-14). */
  | 'models'
  /**
   * The review index of a session changed (F5, SPEC-CHG-01): a turn started or ended, or a step
   * named changed files. The review manager fetches the turn's diff.
   */
  | 'changes'
  /** OpenCode reported changed files (`filesystem.changed`, `StoreChange.filesystem`). */
  | 'filesystem'
  /** The agents changed (`agent.updated`): their rules are read again (SPEC-PERM-06). */
  | 'agents'
  /** The user config changed (`config.updated`): `agent.updated` follows (SPEC-PERM-06). */
  | 'config'
  /** An MCP server changed its state (`mcp.status.changed`): the Status view reads the list again (SPEC-CFG-08). */
  | 'mcp';

/**
 * A file OpenCode saw change (`filesystem.changed`, SPEC-CHG-08): only for files watched with
 * `fs/watch` (2.4.1–2.4.3, `probes-review` P10). `file` is absolute.
 */
export interface FilesystemChange {
  file: string;
  event: 'add' | 'change' | 'unlink';
}

/**
 * A committed revert (`session.revert.committed`, SPEC-CHG-07): OpenCode dropped the messages of
 * the session from `to` on (`probes-review` P7). `holder` is the turn that kept the part before
 * the boundary, when the boundary was inside a turn (a step, a steered message, or a message the
 * index does not know): its diff changed, so it is read again.
 */
export interface CommittedRevert {
  sessionID: string;
  to: string;
  holder?: string;
  /** The index placed `to` (a turn or one of its steps): `holder` is exact, also when absent. */
  known?: true;
}

/**
 * A step that ended or failed with changed files (`session.step.ended`, `.failed`): the paths its
 * `files` named, relative to the Git root (`probes-review` P1).
 */
export interface SteppedFiles {
  sessionID: string;
  /** The step: its assistant message (`assistantMessageID`). */
  stepID: string;
  files: readonly string[];
}

/**
 * Whether message ID `a` comes before `b`. OpenCode's IDs ascend (`msg_` and a time-based hex
 * part), so the order of two IDs is the order of their messages; the contract test
 * `review.test.ts` checks it.
 */
export const isBefore = (a: string, b: string) => a < b;

/**
 * One turn of a session in the review index (F5, SPEC-CHG-01): the work on one user message, from
 * its delivery to the end of the session's execution, with the paths its steps changed. The index
 * covers every session, also those without a chat editor, from the events since the extension
 * connected.
 */
export interface IndexedTurn {
  /**
   * The ID of the user message that started it, which `GET …/diff?from=` takes; `UNKNOWN_TURN`
   * while the extension has not seen that message (it connected in the middle of the turn).
   */
  id: string;
  /**
   * Started by a synthetic message (a subagent's result) on an idle session: no diff names such a
   * turn, `from` takes user messages only (`probes-review` P4).
   */
  synthetic?: true;
  /** When it started (epoch ms). */
  at: number;
  /** The turn still runs: the session's execution has not ended. */
  open: boolean;
  /** The paths its steps changed (`step.ended.files`), relative to the Git root, at most `MAX_INDEXED_PATHS`. */
  paths: Set<string>;
  /** How many more paths it changed past the cap. */
  more: number;
  /** Its steps (assistant message IDs), at most `MAX_INDEXED_STEPS`, for a revert's boundary. */
  steps: Set<string>;
  /**
   * A resync closed it while the session worked (`resyncWorking`), not the end of the execution:
   * an unnamed turn closed so is set apart by the next step instead of being replaced, as that
   * step may be another turn's (X3 of #228).
   */
  resynced?: true;
  /**
   * The index may miss a turn start after this turn (#295): a resync happened after it was indexed
   * (`resyncSession`, the stream was down for a while), or a step arrived with no turn open, which
   * made an unnamed turn (`indexStep`). A turn indexed after the last such event of its session has
   * none; the index is gap-free from such a turn on.
   */
  gapAfter?: true;
  /**
   * The files the user saved in VS Code while it ran (SPEC-CHG-07), relative to the Git root, at
   * most `MAX_SAVED_PATHS`: a step's snapshot takes in such a save made while a tool runs, so the
   * turn diff counts it as the agent's, and a revert would restore it without a word (C1b). A save
   * it took from `StoreState.idleSaves` when it opened is absolute (#266): readers convert it with
   * `fromRoot`.
   */
  saved?: Set<string>;
  /** How many more files the user saved past `MAX_SAVED_PATHS`. */
  savedMore?: number;
  /**
   * Naming merged it into this turn (`nameTurn`): a save whose Git root was looked up meanwhile
   * goes there (V3 of verify 2).
   */
  mergedInto?: IndexedTurn;
}

/** Files the user saved, as a turn keeps them (`IndexedTurn.saved`, `.savedMore`). */
export type SavedFiles = Pick<IndexedTurn, 'saved' | 'savedMore'>;

/**
 * Files the user saved while the session worked but no turn of it was open (`ReviewIndex`
 * `.pendingSaves`). `into`: the turn that opened and took them (`takePending`); a save whose Git
 * root was looked up meanwhile goes there too (W6 of verify 3 of #247).
 */
export interface PendingSaves extends SavedFiles {
  into?: IndexedTurn;
}

/**
 * Where a save the user makes now goes (`runningTurns`, `recordSave`): a running turn, or, for a
 * session that works with no turn open, its pending saves. Taken when the save is made, before its
 * Git root is looked up.
 */
export interface RunningTurn {
  sessionID: string;
  turn?: IndexedTurn;
  /** Without a turn: the session's pending saves (`ReviewIndex.pendingSaves`). */
  pending?: PendingSaves;
  /** The store's count of resyncs then (`StoreState.resyncs`): a resync meanwhile moves the save. */
  resyncs: number;
  /**
   * The session's events were held then (a chat editor loads its history, #266): a turn may have
   * begun or ended in them, so the save goes to the session's `resyncSaves`.
   */
  held?: true;
}

/** The review index of one session: its turns, oldest first. */
export interface ReviewIndex {
  turns: Map<string, IndexedTurn>;
  /**
   * Files the user saved while the session worked but no turn of it was open (after a resync, an
   * activation or an execution that started again without a delivered message, verify 2): the
   * next turn that opens takes them; the end of the execution drops them, a resync moves them to
   * `resyncSaves`.
   */
  pendingSaves?: PendingSaves;
  /**
   * Files the user saved before a resync while the session worked (W7 of verify 3 of #247): while
   * the stream was down, the turn the index had open may have ended and others begun and ended,
   * so a save kept with it may be a later turn's. The resync moves the saves of the turn it closes
   * and the pending saves here, and the revert pre-checks count them, as they count the saves of
   * unnamed turns: a file the user saved in an earlier turn may be named too, but none is missed.
   * So does a save made while the session's events were held (`RunningTurn.held`, #266). Counted
   * for a revert to a message at or before the newest one known at the last resync or held window
   * (`StoreState.newest`): a later turn started after the saves. At most `MAX_SAVED_PATHS`; kept
   * until the session goes.
   */
  resyncSaves?: SavedFiles;
  /**
   * Files the user saved in a turn that left the index (`moveSaves`, review 1 of #263): an unnamed
   * turn the next one replaced, or a turn the index no longer holds when a save's Git root lookup
   * ends. Every revert pre-check counts them. At most `MAX_SAVED_PATHS`; kept until the session goes.
   */
  orphanSaves?: SavedFiles;
  /** The turn that runs or ran last, until the session's execution ends. */
  current?: IndexedTurn;
  /** Whether the last step that ended had a snapshot (F4); never set means no step ended yet. */
  snapshots?: boolean;
}

/** The ID of a turn whose user message the extension did not see (`IndexedTurn.id`). */
export const UNKNOWN_TURN = '';

/**
 * The start of the ID of an unnamed turn that a resync closed and the next step set apart (X3 of
 * #228): it keeps its steps and paths, and is named only by one of its steps in the history. No
 * OpenCode ID starts with it.
 */
export const SET_APART = '\u0000';

/** Whether a turn's ID is no user message's: `UNKNOWN_TURN`, or a turn set apart. */
export const isUnnamed = (id: string): boolean => id === UNKNOWN_TURN || id.startsWith(SET_APART);

/** The index keeps this many turns per session; the oldest go first. */
export const MAX_INDEXED_TURNS = 500;

/** The index keeps `MAX_INDEXED_TURNS` turns per session; the oldest go first. */
function capTurns(index: ReviewIndex): void {
  while (index.turns.size > MAX_INDEXED_TURNS) {
    const oldest = index.turns.keys().next().value;
    if (oldest === undefined) break;
    index.turns.delete(oldest);
  }
}
/** A turn of the index keeps this many paths; `IndexedTurn.more` counts the rest. */
export const MAX_INDEXED_PATHS = 2_000;
/** A turn of the index keeps this many step IDs. */
export const MAX_INDEXED_STEPS = 1_000;
/** A turn of the index keeps this many files the user saved; `IndexedTurn.savedMore` counts the rest. */
export const MAX_SAVED_PATHS = 1_000;

/** Adds a file the user saved to a turn (`IndexedTurn.saved`), within `MAX_SAVED_PATHS`. */
function addSaved(turn: SavedFiles, path: string): void {
  turn.saved ??= new Set();
  if (turn.saved.has(path)) return;
  if (turn.saved.size < MAX_SAVED_PATHS) turn.saved.add(path);
  else turn.savedMore = (turn.savedMore ?? 0) + 1;
}

/** Adds the files of `from` to `to`, within `MAX_SAVED_PATHS`. */
function mergeSaved(to: SavedFiles, from: SavedFiles): void {
  for (const path of from.saved ?? []) addSaved(to, path);
  if (from.savedMore) to.savedMore = (to.savedMore ?? 0) + from.savedMore;
}

/** Two records of files the user saved as one (a new object), within `MAX_SAVED_PATHS`. */
export function unionSaved(
  a: SavedFiles | undefined,
  b: SavedFiles | undefined,
): SavedFiles | undefined {
  if (!a || !b) return a ?? b;
  const both: SavedFiles = {};
  mergeSaved(both, a);
  mergeSaved(both, b);
  return both;
}

const hasSaves = (files: SavedFiles | undefined): boolean =>
  (files?.saved?.size ?? 0) > 0 || (files?.savedMore ?? 0) > 0;

/**
 * Moves files the user saved to the session's `orphanSaves`, which every revert pre-check counts:
 * those of a turn that leaves the index unnamed (no pre-check would name them), or of a turn the
 * index no longer holds when a save's Git root lookup ends (review 1 of #263).
 */
function moveSaves(index: ReviewIndex, from: SavedFiles): void {
  if (!hasSaves(from)) return;
  index.orphanSaves ??= {};
  mergeSaved(index.orphanSaves, from);
}

/**
 * A turn that opens takes the saves made while no turn was open (`pendingSaves`), and a save of
 * them whose Git root is still looked up follows them (`PendingSaves.into`, W6). A session the
 * store had working kept its saves so; one it had idle takes the saves no data of the stream has
 * shown to be outside a turn yet (`idle`, #266; none for a replayed event): its start may have been
 * on its way when the user saved.
 */
function takePending(index: ReviewIndex, turn: IndexedTurn, idle: SavedFiles | undefined): void {
  const pending = index.pendingSaves;
  if (!pending) {
    if (idle) mergeSaved(turn, idle);
    return;
  }
  mergeSaved(turn, pending);
  pending.into = turn;
  delete index.pendingSaves;
}

/**
 * The saves the user made in VS Code since the store last applied data of the stream
 * (`StoreState.idleSaves`, #266): absolute paths, as no session is known for them.
 */
interface IdleSaves extends SavedFiles {
  /**
   * The stream (`StoreState.stream`) whose next data drops them; undefined: none was known when a
   * save was made (an activation before the first snapshot, saves of two streams), so only a
   * resync moves them.
   */
  stream: number | undefined;
}

/** What changed, for the views: a batch of changes is reported once. */
export interface StoreChange {
  kinds: ReadonlySet<ChangeKind>;
  /** The sessions concerned. */
  sessionIDs: ReadonlySet<string>;
  /** A resync replaced the server state: read everything again. */
  reset: boolean;
  /** Permission requests and forms that a resync found gone (FR-PERM-10): withdraw their prompts. */
  withdrawn: { permissions: readonly string[]; forms: readonly string[] };
  /**
   * The permission requests that stopped being pending, and how: replied (`permission.replied`,
   * by anyone) or withdrawn. The permission broker tells its own replies from the others'
   * (SPEC-PERM-08).
   */
  settled: readonly SettledPermission[];
  /**
   * The forms that stopped being pending, and how: answered, dismissed or withdrawn. The form
   * broker tells its own answers from the others' (SPEC-PERM-05, -08).
   */
  settledForms: readonly SettledForm[];
  /** The files OpenCode reported changed (`filesystem.changed`), in order; empty for none. */
  filesystem: readonly FilesystemChange[];
  /** The reverts committed (`session.revert.committed`), in order; empty for none. */
  committed: readonly CommittedRevert[];
  /**
   * The steps that ended or failed with changed files, in order; empty for none. The guard of
   * open editors (SPEC-CHG-08) tells the agent's writes from others' by them: the index of a turn
   * keeps its paths, not when each step wrote them.
   */
  stepped: readonly SteppedFiles[];
}

/** Who asked: a permission request or a form, with the tool call that asked, if known. */
export interface Asker {
  sessionID: string;
  source?: { messageID: string; toolID: string };
}

/** How many permission notes are kept; the oldest go first. */
const MAX_NOTES = 1000;

/** The last version handed out: versions grow across all logs, so a new log has new ones. */
let lastVersion = 0;

/** The changes of a child session that its `subagent` row in the parent shows (SPEC-SUB-02). */
const SUBAGENT_ROW_KINDS: ReadonlySet<ChangeKind> = new Set([
  'status',
  'permissions',
  'forms',
  'flags',
]);

/**
 * The messages of one session in the order they happened, each with a version that changes with
 * every change of the message: a view compares only the messages whose version it has not seen
 * (SPEC-API-10).
 */
export class MessageLog {
  private readonly byId = new Map<string, Message>();
  private readonly versions = new Map<string, number>();

  get(id: string): Message | undefined {
    return this.byId.get(id);
  }

  /** Adds a message at the end, or replaces the one with the same ID where it is. */
  set(message: Message): void {
    this.byId.set(message.id, message);
    this.versions.set(message.id, ++lastVersion);
  }

  /** The message changed in place. */
  touch(id: string): void {
    if (this.byId.has(id)) this.versions.set(id, ++lastVersion);
  }

  /** The version of a message; 0 for none. */
  version(id: string): number {
    return this.versions.get(id) ?? 0;
  }

  remove(id: string): void {
    this.byId.delete(id);
    this.versions.delete(id);
  }

  /** Puts messages it does not have before the others; those keep their versions. */
  prepend(messages: Message[]): void {
    const rest = [...this.byId.values()];
    this.byId.clear();
    for (const message of messages) {
      if (this.versions.has(message.id)) continue;
      this.byId.set(message.id, message);
      this.versions.set(message.id, ++lastVersion);
    }
    for (const message of rest) this.byId.set(message.id, message);
  }

  list(): Message[] {
    return [...this.byId.values()];
  }

  get size(): number {
    return this.byId.size;
  }
}

/** The key of a message in the loaded tool calls (`StoreState.calls`, #145): its session and ID. */
export const callKey = (sessionID: string, messageID: string): string =>
  JSON.stringify([sessionID, messageID]);

/** The key of a tool call in the permission notes: its message and its call ID. */
export const noteKey = (messageID: string, toolID: string): string => `${messageID}/${toolID}`;

const partKey = (part: Part): string =>
  part.kind === 'tool'
    ? `tool:${part.id}`
    : part.kind === 'unknown'
      ? ''
      : `${part.kind}:${String(part.ordinal)}`;

/** The key of a text part in `StoreState.overlaps`: its message, kind and ordinal. */
export const overlapKey = (messageID: string, kind: TextPart['kind'], ordinal: number): string =>
  `${messageID}/${kind}:${String(ordinal)}`;

/** The text part of `kind` and `ordinal` in a message, if it has one. */
const textPartOf = (
  message: AssistantMessage,
  kind: TextPart['kind'],
  ordinal: number,
): TextPart | undefined =>
  message.parts.find(
    (part): part is TextPart =>
      (part.kind === 'text' || part.kind === 'reasoning') &&
      part.kind === kind &&
      part.ordinal === ordinal,
  );

export class StoreState {
  readonly sessions = new Map<string, SessionRecord>();
  readonly status = new Map<string, ServerStatus>();
  readonly messages = new Map<string, MessageLog>();
  readonly inbox = new Map<string, Map<string, InboxItem>>();
  readonly permissions = new Map<string, PermissionRequest>();
  /**
   * The pending requests first learned from a live `permission.asked`, not from a snapshot or
   * resync (#368): the held-edit guard takes a baseline only for these. A request a snapshot
   * listed first stays out, also when its event comes after; an entry goes with its request.
   */
  readonly liveRequests = new Set<string>();
  /** An event that waited (a resync's buffer, a history load) is being reduced: it is not live. */
  replaying = false;
  /**
   * Per session, the parts that still stream with the text the last history read or snapshot held
   * (OpenCode 2.4.5+), by `overlapKey`: the replay after it skips the deltas they hold (#444).
   * Set by `replaceMessages`, emptied by the replay (`SessionStore.replay`).
   */
  readonly overlaps = new Map<string, Map<string, Overlap>>();
  /**
   * Per session (every one the stream brings, not only those with a chat editor), how many
   * characters each text or reasoning part that streams has brought since its `.started`, by
   * `overlapKey`: where a history read's replay begins (#444). One number per part in flight, no
   * text; a part whose `.started` was not seen has none. Its `.ended`, the end of the execution, the
   * removal of the session, the end of the instance and a resync (deltas were missed) drop it.
   */
  readonly streamed = new Map<string, Map<string, number>>();
  readonly forms = new Map<string, FormRequest>();
  readonly flags = new Map<string, Set<Flag>>();
  /** The session of the active chat editor: its turns do not end as "done" (SPEC-API-06 AC-2). */
  activeSession: string | undefined;
  /** Sessions whose history may lack a message (a `delivered` for an unknown inbox item). */
  readonly stale = new Set<string>();
  /** The cursor of the next older page of a session's history, while there is one (SPEC-API-10). */
  readonly older = new Map<string, string>();
  /** The context limits of the models (`GET /api/model`), by `modelKey` (SPEC-CHAT-14). */
  limits: ReadonlyMap<string, number> = new Map();
  /** The retry OpenCode scheduled for a session, until the next step or the end (SPEC-CHAT-16). */
  readonly retries = new Map<string, RetryInfo>();
  /** Sessions whose running execution had a compaction fail (OS-3: a context overflow follows). */
  readonly compactionFailed = new Set<string>();
  /** How the last compaction of a session's last execution ended ("Compact and retry" waits for it). */
  readonly compactions = new Map<string, 'ended' | 'failed'>();
  /**
   * What is left of a session's context after its latest compaction that ended well, until a later
   * answer step says more (#192, SPEC-CHAT-14). Kept across executions, unlike `compactions`.
   */
  readonly compacted = new Map<string, CompactedContext>();
  /** Sessions whose compaction runs now (`session.compaction.started` until its end): "Compacting...". */
  readonly compacting = new Set<string>();
  /**
   * Whether the messages of a session are kept (it has an open chat editor). Events of other
   * sessions update their record and status only, so memory does not grow with every session
   * that ever ran. Replaced by the store.
   */
  isOpen: (sessionID: string) => boolean = () => true;

  private kinds = new Set<ChangeKind>();
  private touched = new Set<string>();
  private reset = false;
  private withdrawn = { permissions: [] as string[], forms: [] as string[] };
  private settled: SettledPermission[] = [];
  private settledForms: SettledForm[] = [];
  /** The permission notes of tool calls, by message and call (`noteKey`), oldest first. */
  readonly notes = new Map<string, PermissionNote>();
  /**
   * The feedback of a held edit the user rejected with feedback (`rejected`, #358), by `noteKey`:
   * the call's row shows it, in the webview only. Never logged.
   */
  readonly noteFeedback = new Map<string, string>();
  /**
   * The latest permission note of each child session, oldest first: its parent's `subagent` row
   * shows it, as the child's own history is not in the parent's chat editor (SPEC-SUB-03).
   */
  readonly childNotes = new Map<string, PermissionNote>();
  /**
   * The shell calls loaded for pending shell requests of sessions whose messages the store does
   * not keep (#145, permissions/calls.ts): by message (`callKey`), then by call ID. Kept only while
   * a request of that message is pending: a request that settles takes its call along (`settle`,
   * `withdraw`), and a message no pending request names goes at the next change (`pruneCalls`).
   */
  readonly calls = new Map<string, Map<string, ToolPart>>();
  /**
   * The review index of every session (F5, SPEC-CHG-01): its turns and the paths their steps
   * changed. From the events, so a resync keeps it; a deleted session takes it along.
   */
  readonly review = new Map<string, ReviewIndex>();
  /** How many unnamed turns were set apart: the number in the next one's ID (`SET_APART`). */
  private setApartCount = 0;
  /**
   * How many resyncs began (`beginResync`): a save whose Git root lookup outlasts one goes to the
   * session's `resyncSaves`, as the turn it was taken for may no longer be the one that ran (W7).
   */
  resyncs = 0;
  /**
   * The stream whose data the store applies (`streamData`, `endResync`; the connection's count of
   * its runs): the next data of it drops the saves made meanwhile from `idleSaves` (#266).
   */
  private stream: number | undefined;
  /**
   * The files the user saved in VS Code (absolute) that no data of the stream has shown yet to be
   * outside every turn (#266): while the stream is silent (it may have died; the watchdog waits
   * 45 s) or a resync runs, a session the store has idle may run a turn that takes such a save into
   * its snapshots. The next data of the same stream, applied with no resync running, drops them; a
   * turn that opens before takes them (`takePending`); a resync moves them to `outageSaves`. Until
   * then the revert pre-check of every session counts them (`looseSaves`). At most
   * `MAX_SAVED_PATHS`.
   */
  private idleSaves: IdleSaves | undefined;
  /**
   * The saves a resync took from `idleSaves` (#266): the session that may have run a turn over them
   * is not known, so the revert pre-check of every session counts them (`looseSaves`). Absolute
   * paths, at most `MAX_SAVED_PATHS`, kept until a reload.
   */
  private outageSaves: SavedFiles | undefined;
  /**
   * Per session, the newest message it knew at the end of the last resync, or of a held window that
   * a save was made in (#266, `looseSaves`). A turn of a later message started after those saves,
   * so its snapshots have them: `resyncSaves` and `outageSaves` count only for a revert to a
   * message at or before it. A session not listed (its history was not read) counts them always.
   */
  private readonly newest = new Map<string, string>();
  /** The sessions whose events wait while a chat editor loads their history (#266). */
  private readonly held = new Set<string>();
  /** Held sessions a save was made for meanwhile: their `newest` moves on at the release. */
  private readonly heldSaved = new Set<string>();
  private filesystem: FilesystemChange[] = [];
  private committed: CommittedRevert[] = [];
  private stepped: SteppedFiles[] = [];

  touch(kind: ChangeKind, sessionID?: string): void {
    this.kinds.add(kind);
    if (sessionID === undefined) return;
    this.touched.add(sessionID);
    if (SUBAGENT_ROW_KINDS.has(kind)) this.touchSubagentRows(sessionID);
  }

  /**
   * The `subagent` row of a child shows its status and duration (SPEC-SUB-02): a change of the
   * child's status, requests or flags, or its removal, is a change of the parent's messages that
   * have a `subagent` call naming it, so a view builds them again (their version changes). The
   * outcome and the busy and idle times the row reads change only with a `status` touch (the
   * execution events; a snapshot resets everything).
   */
  private touchSubagentRows(childID: string): void {
    const parentID = this.sessions.get(childID)?.parentID;
    if (parentID !== undefined) this.touchCalls(parentID, childID);
  }

  /**
   * The messages of `parentID` that have a `subagent` call naming `childID` change (their version
   * moves), so a view builds their blocks again: a result arrived, or the child's usage moved
   * (SPEC-SUB-02, issue 300). The parent's messages are kept only while it has an open chat editor.
   */
  touchCalls(parentID: string, childID: string): void {
    const log = this.messages.get(parentID);
    if (!log) return;
    for (const message of log.list()) {
      if (
        message.kind === 'assistant' &&
        message.parts.some((part) => part.kind === 'tool' && subagentChild(part) === childID)
      ) {
        log.touch(message.id);
        this.kinds.add('messages');
        this.touched.add(parentID);
      }
    }
  }

  /**
   * The usage of a session moved: the block of every call along its way up shows the usage of its
   * child's tree, so the blocks of the session's own call, and of each ancestor's call below the
   * root, are built again (SPEC-SUB-02, issue 300). A loop of parents ends the walk.
   */
  touchUsageRows(sessionID: string): void {
    const seen = new Set<string>();
    let current: string | undefined = sessionID;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      this.touchSubagentRows(current);
      current = this.sessions.get(current)?.parentID;
    }
  }

  markReset(): void {
    this.reset = true;
  }

  /**
   * The tool call that asked `request` says "Waiting for you" while the request is pending (#94):
   * its message is built again when the request comes or goes.
   */
  touchRequestRow(request: Asker): void {
    const { source } = request;
    const log = this.messages.get(request.sessionID);
    if (!source || !log?.get(source.messageID)) return;
    log.touch(source.messageID);
    this.touch('messages', request.sessionID);
  }

  /** Call before the requests are deleted: their records go with the change (`settled`). */
  withdraw(permissions: string[], forms: string[]): void {
    this.withdrawn.permissions.push(...permissions);
    this.withdrawn.forms.push(...forms);
    for (const id of permissions) {
      this.liveRequests.delete(id);
      const request = this.permissions.get(id);
      if (!request) continue;
      this.dropCall(request);
      this.settled.push({ request, how: 'withdrawn' });
      this.touchRequestRow(request);
    }
    for (const id of forms) {
      const form = this.forms.get(id);
      if (!form) continue;
      this.settledForms.push({ form, how: 'withdrawn' });
      this.touchRequestRow(form);
    }
  }

  /** A pending form was answered or dismissed (`form.replied`, `.cancelled`): delete it and report how. */
  settleForm(id: string, how: FormSettlement): void {
    const form = this.forms.get(id);
    if (!form) return;
    this.forms.delete(id);
    this.settledForms.push({ form, how });
    this.touchRequestRow(form);
  }

  /** A pending request was replied to (`permission.replied`): delete it and report how. */
  settle(id: string, how: PermissionSettlement): void {
    const request = this.permissions.get(id);
    if (!request) return;
    this.permissions.delete(id);
    this.liveRequests.delete(id);
    this.dropCall(request);
    this.settled.push({ request, how });
    this.touchRequestRow(request);
  }

  /**
   * The note of the tool call that asked `request` (SPEC-PERM-08), client-only: a resync keeps it.
   * Its message is built again, so the history shows it.
   */
  setNote(request: Asker, note: PermissionNote, feedback?: string): void {
    // A subagent's request: the `subagent` row of its parent shows the latest note.
    if (this.sessions.get(request.sessionID)?.parentID !== undefined) {
      remember(this.childNotes, request.sessionID, note);
      this.touchSubagentRows(request.sessionID);
    }
    const { source } = request;
    if (!source) return;
    const key = noteKey(source.messageID, source.toolID);
    const sameFeedback = this.noteFeedback.get(key) === feedback;
    if (feedback === undefined) this.noteFeedback.delete(key);
    else remember(this.noteFeedback, key, feedback);
    if (this.notes.get(key) === note && sameFeedback) return;
    remember(this.notes, key, note);
    this.messages.get(request.sessionID)?.touch(source.messageID);
    this.touch('messages', request.sessionID);
  }

  /** The loaded call of a request that settles goes with it (#145). */
  private dropCall(request: PermissionRequest): void {
    const { source } = request;
    if (!source) return;
    const key = callKey(request.sessionID, source.messageID);
    const calls = this.calls.get(key);
    if (!calls) return;
    calls.delete(source.toolID);
    if (calls.size === 0) this.calls.delete(key);
  }

  /**
   * Forgets the loaded calls of messages no pending request names (#145): also those of requests
   * that went with their session or a resync. Linear in the pending requests.
   */
  private pruneCalls(): void {
    if (this.calls.size === 0) return;
    const named = new Set<string>();
    for (const request of this.permissions.values()) {
      if (request.source) named.add(callKey(request.sessionID, request.source.messageID));
    }
    for (const key of this.calls.keys()) if (!named.has(key)) this.calls.delete(key);
  }

  /** The changes since the last call, or undefined if there are none. */
  takeChange(): StoreChange | undefined {
    this.pruneCalls();
    if (this.kinds.size === 0 && !this.reset) return undefined;
    const change: StoreChange = {
      kinds: this.kinds,
      sessionIDs: this.touched,
      reset: this.reset,
      withdrawn: this.withdrawn,
      settled: this.settled,
      settledForms: this.settledForms,
      filesystem: this.filesystem,
      committed: this.committed,
      stepped: this.stepped,
    };
    this.kinds = new Set();
    this.touched = new Set();
    this.reset = false;
    this.withdrawn = { permissions: [], forms: [] };
    this.settled = [];
    this.settledForms = [];
    this.filesystem = [];
    this.committed = [];
    this.stepped = [];
    return change;
  }

  /** A file OpenCode saw change (`filesystem.changed`): reported with the next change. */
  fileChanged(change: FilesystemChange): void {
    this.filesystem.push(change);
    this.touch('filesystem');
  }

  /** The review index of a session, created if missing. */
  reviewIndex(sessionID: string): ReviewIndex {
    let index = this.review.get(sessionID);
    if (!index) {
      index = { turns: new Map() };
      this.review.set(sessionID, index);
    }
    return index;
  }

  /**
   * A message was delivered (`session.inbox.delivered`, SPEC-CHG-01): a user message starts a turn
   * unless one runs (a prompt steered into a running turn belongs to it, `probes-review` P3), and
   * so does a synthetic message on an idle session (a subagent's result, P4), as a turn no diff
   * names. A user message also starts a turn after a synthetic one: `from` takes the first user
   * message after the session was idle. A type the store does not know counts as a user message.
   * A message steered into a turn the extension saw only in the middle (`UNKNOWN_TURN`) does not
   * name it: the turn is its first user message's, which the review manager reads from the history.
   */
  deliver(sessionID: string, messageID: string, synthetic: boolean, at: number): void {
    const index = this.reviewIndex(sessionID);
    const current = index.current;
    if (current && (synthetic || !current.synthetic)) return;
    // The steps of a synthetic turn's execution after this message are the user turn's.
    if (current) current.open = false;
    // A turn of the same ID (a replayed event) goes on with what it has.
    const turn: IndexedTurn = index.turns.get(messageID) ?? {
      id: messageID,
      at,
      open: true,
      paths: new Set(),
      more: 0,
      steps: new Set(),
    };
    turn.open = true;
    if (synthetic) turn.synthetic = true;
    index.turns.set(messageID, turn);
    index.current = turn;
    takePending(index, turn, this.replaying ? undefined : this.idleSaves);
    capTurns(index);
    this.touch('changes', sessionID);
  }

  /**
   * The session's execution ended (SPEC-CHG-01): its turn ends with it, and saves no turn took
   * (`pendingSaves`) are dropped.
   */
  endTurn(sessionID: string): void {
    const index = this.review.get(sessionID);
    if (!index) return;
    delete index.pendingSaves;
    // Also without a current turn (a resync closed it): the review manager reads the turns that
    // are not final again.
    this.touch('changes', sessionID);
    // The execution ended: a later step is another turn's, also after a resync.
    const unnamed = index.turns.get(UNKNOWN_TURN);
    if (unnamed) delete unnamed.resynced;
    const current = index.current;
    if (!current) return;
    current.open = false;
    delete current.resynced;
    delete index.current;
  }

  /**
   * A resync found the session working (SPEC-CHG-01): its turn may have ended and another begun
   * while the stream was down, so the turn the index had is closed and the next step goes to an
   * unnamed turn (`UNKNOWN_TURN`), which the review manager names from the history. If it is the
   * same turn, naming merges them again. An unnamed turn closed so (`resynced`) is set apart by the
   * next step (X3 of #228): its paths and steps stay in the index, and naming merges it only into
   * the turn its steps belong to.
   */
  resyncWorking(sessionID: string): void {
    const current = this.review.get(sessionID)?.current;
    this.endTurn(sessionID);
    if (current?.id === UNKNOWN_TURN) current.resynced = true;
  }

  /**
   * A resync begins (SPEC-API-05 step 4): a save whose Git root is looked up now goes to
   * `resyncSaves`, and the saves no data showed outside every turn go to `outageSaves` (#266).
   * Until `endResync` says what each session knows now, those count for every revert.
   */
  beginResync(): void {
    this.resyncs++;
    if (this.idleSaves) {
      this.outageSaves ??= {};
      mergeSaved(this.outageSaves, this.idleSaves);
      this.idleSaves = undefined;
    }
    this.newest.clear();
  }

  /**
   * A resync ended (SPEC-API-05): the snapshot and the events that waited for it are applied, and
   * the data of stream `stream` comes next (#266). Each session's `newest` is what it knows now.
   */
  endResync(stream: number): void {
    this.stream = stream;
    for (const sessionID of this.sessions.keys()) this.raiseNewest(sessionID, true);
  }

  /**
   * The user saved a file in VS Code (`path` absolute, in a workspace folder): kept in
   * `idleSaves` until data of the stream shows that no turn the store did not see took it (#266).
   * Every session whose events are held now is marked (`heldSaved`): a turn may begin or end in the
   * held events, so its `newest` moves on at the release (`releaseEvents`). A session marked for a
   * save that no turn of it keeps only counts saves for more reverts (over-mark, never under-mark).
   */
  noteSave(path: string): void {
    for (const sessionID of this.held) this.heldSaved.add(sessionID);
    let idle = this.idleSaves;
    if (!idle) {
      idle = { stream: this.stream };
      this.idleSaves = idle;
    } else if (idle.stream !== this.stream) {
      // Saves of two streams: only a resync moves them.
      idle.stream = undefined;
    }
    addSaved(idle, path);
  }

  /**
   * Data of stream `stream` was applied with no resync running (#266): an event, or bytes with no
   * event begun and not ended (a heartbeat). Every save in `idleSaves` noted while that stream ran
   * was handled before it; OpenCode sends a turn's start before its later data, so a turn that ran
   * over one of them would have opened already (`takePending`): they go. This assumes the host
   * handles saves and data in the order they happened; a blocked host may not (SPEC-CHG-07,
   * "Limit, the order of a save and the data").
   */
  streamData(stream: number): void {
    this.stream = stream;
    if (this.idleSaves?.stream === stream) this.idleSaves = undefined;
  }

  /** A chat editor loads the session's history: its events wait until the history is in (#266). */
  holdEvents(sessionID: string): void {
    this.held.add(sessionID);
  }

  /**
   * The session's held events were applied, or dropped for a resync (#266). A save made meanwhile
   * went to its `resyncSaves`: they count for a revert to a message at or before the newest one it
   * knows now. Without such a save, a session whose `newest` was not known gets it.
   */
  releaseEvents(sessionID: string): void {
    if (!this.held.delete(sessionID)) return;
    this.raiseNewest(sessionID, this.heldSaved.delete(sessionID));
  }

  /**
   * Sets the session's `newest` (`force`: after a resync or a held window with a save) to the
   * newest message it knows, never lower; unknown (no history read): not listed, its saves count
   * for every revert. Without `force` only a session not listed gets one.
   */
  private raiseNewest(sessionID: string, force: boolean): void {
    const previous = this.newest.get(sessionID);
    if (!force && previous !== undefined) return;
    const known = this.newestKnown(sessionID);
    if (known === undefined) {
      if (force) this.newest.delete(sessionID);
    } else if (previous === undefined || isBefore(previous, known)) {
      this.newest.set(sessionID, known);
    }
  }

  /**
   * The newest message ID the store knows of a session whose history it keeps (its messages and the
   * turns of its review index; `''` for none), undefined for a session whose history it does not
   * keep: messages may exist that it never saw.
   */
  private newestKnown(sessionID: string): string | undefined {
    const log = this.messages.get(sessionID);
    if (!log) return undefined;
    let newest = '';
    for (const message of log.list()) if (isBefore(newest, message.id)) newest = message.id;
    for (const id of this.review.get(sessionID)?.turns.keys() ?? []) {
      if (!isUnnamed(id) && isBefore(newest, id)) newest = id;
    }
    return newest;
  }

  /**
   * The saves a revert to before `target` may lose whose turn is not known (SPEC-CHG-07, #266): the
   * session's `orphanSaves`; the store's `idleSaves`, which no data has cleared yet (a silent stream
   * may be dead while the state still says connected, and a history read may show a turn that ran
   * over them; no `newest` bounds them, they are not older than any message the store knows); and,
   * while `target` is at or before the newest message known at the last resync or held window with
   * a save (`newest`), its `resyncSaves` and the store's `outageSaves`. Live objects: read them, do
   * not change them.
   */
  looseSaves(sessionID: string, target: string): SavedFiles[] {
    const index = this.review.get(sessionID);
    const found: SavedFiles[] = [];
    if (index?.orphanSaves) found.push(index.orphanSaves);
    if (this.idleSaves) found.push(this.idleSaves);
    const newest = this.newest.get(sessionID);
    if (newest !== undefined && isBefore(newest, target)) return found;
    if (index?.resyncSaves) found.push(index.resyncSaves);
    if (this.outageSaves) found.push(this.outageSaves);
    return found;
  }

  /**
   * A resync found the session idle (`working` false: its turn ends, `endTurn`) or working
   * (`resyncWorking`). While the stream was down, the turn the index had open may have ended and
   * others begun (W7 of verify 3 of #247): a save kept with it, or pending, may be a later turn's,
   * so they move to the session's `resyncSaves`, which every revert pre-check counts. Call
   * `beginResync` once before the sessions of a resync.
   */
  resyncSession(sessionID: string, working: boolean): void {
    const index = this.review.get(sessionID);
    if (index) {
      // The stream was down: turns may have run that the index never saw (#295).
      for (const turn of index.turns.values()) turn.gapAfter = true;
      const moved: SavedFiles = {};
      const current = index.current;
      if (current) {
        mergeSaved(moved, current);
        delete current.saved;
        delete current.savedMore;
      }
      if (index.pendingSaves) mergeSaved(moved, index.pendingSaves);
      delete index.pendingSaves;
      if ((moved.saved?.size ?? 0) > 0 || (moved.savedMore ?? 0) > 0) {
        index.resyncSaves ??= {};
        mergeSaved(index.resyncSaves, moved);
      }
    }
    if (working) this.resyncWorking(sessionID);
    else this.endTurn(sessionID);
  }

  /**
   * A step ended or failed (`session.step.ended`, `.failed`): its changed files go to the
   * session's current turn, and whether it had a snapshot (F4; `undefined`: the event does not
   * say). Without a current turn (the extension connected in the middle of one, or a resync), the
   * files go to a new turn of `UNKNOWN_TURN`, which the review manager names later (`nameTurn`);
   * an unnamed turn that already ended is replaced, as it is another turn's, unless a resync
   * closed it (`resynced`): that one is set apart under an ID of its own (`SET_APART`), so that no
   * path of it is lost (N4 of verification 2) and no step of the next turn goes to it (X3 of #228).
   */
  indexStep(
    sessionID: string,
    stepID: string,
    files: readonly string[],
    snapshot: boolean | undefined,
    at: number,
  ): void {
    const index = this.reviewIndex(sessionID);
    const changed = snapshot !== undefined && index.snapshots !== snapshot;
    if (snapshot !== undefined) index.snapshots = snapshot;
    let turn = index.current;
    if (!turn) {
      if (files.length === 0) {
        if (changed) this.touch('changes', sessionID);
        return;
      }
      turn = index.turns.get(UNKNOWN_TURN);
      if (turn?.resynced) {
        this.setApartCount++;
        this.renameInPlace(index, turn, `${SET_APART}${String(this.setApartCount)}`);
        turn = undefined;
      }
      if (!turn?.open) {
        // The saves of a replaced turn go to the session, which every revert pre-check counts:
        // the files are in that turn's snapshots (review 1 of #263).
        if (turn) moveSaves(index, turn);
        index.turns.delete(UNKNOWN_TURN);
        // The index missed this turn's start, so it is not continuous before it (#295).
        for (const earlier of index.turns.values()) earlier.gapAfter = true;
        turn = { id: UNKNOWN_TURN, at, open: true, paths: new Set(), more: 0, steps: new Set() };
        index.turns.set(UNKNOWN_TURN, turn);
        capTurns(index);
      }
      index.current = turn;
      takePending(index, turn, this.replaying ? undefined : this.idleSaves);
    }
    if (turn.steps.size < MAX_INDEXED_STEPS) turn.steps.add(stepID);
    for (const file of files) {
      if (turn.paths.has(file)) continue;
      if (turn.paths.size >= MAX_INDEXED_PATHS) turn.more++;
      else turn.paths.add(file);
    }
    // All of the step's files, also past the turn's cap: the guard of open editors (SPEC-CHG-08).
    if (files.length > 0) this.stepped.push({ sessionID, stepID, files });
    // A step without files changes nothing the review manager reads; one with files does, also
    // when it changed a file again that an earlier step changed.
    if (files.length > 0 || changed) this.touch('changes', sessionID);
  }

  /**
   * Names a turn the extension saw only in the middle (`unnamed`: `UNKNOWN_TURN` or a turn set
   * apart): the review manager read the user message that started it. A turn of that ID already
   * there takes its paths and steps; else the turn keeps its place in the index (a revert's
   * boundary goes by that order).
   */
  nameTurn(sessionID: string, id: string, unnamed = UNKNOWN_TURN): void {
    if (isUnnamed(id) || !isUnnamed(unnamed)) return;
    const turn = this.review.get(sessionID)?.turns.get(unnamed);
    if (!turn) return;
    this.rename(sessionID, turn, id);
  }

  /**
   * The turns that run now, one per session at most (the sessions' `current` turns still open),
   * and the sessions that work with no turn open, with their pending saves (created here, so that
   * a save made now follows them into the turn that takes them, W6 of verify 3 of #247). A
   * session whose events are held (a chat editor loads its history) is listed as `held`, working
   * or not: a turn may begin or end in the held events (#266). A query apart from the pending saves
   * it creates: `noteSave` marks the held sessions for their release.
   */
  runningTurns(): RunningTurn[] {
    const running: RunningTurn[] = [];
    const { resyncs } = this;
    const ids = new Set([...this.review.keys(), ...this.status.keys(), ...this.held]);
    for (const sessionID of ids) {
      if (this.held.has(sessionID)) {
        if (!this.sessions.has(sessionID)) continue;
        running.push({ sessionID, held: true, resyncs });
        continue;
      }
      const current = this.review.get(sessionID)?.current;
      if (current?.open) {
        running.push({ sessionID, turn: current, resyncs });
      } else if (
        // It works, but no turn is open (a resync, an activation in the middle of one).
        (this.status.get(sessionID) ?? 'idle') !== 'idle' &&
        this.sessions.has(sessionID)
      ) {
        const index = this.reviewIndex(sessionID);
        index.pendingSaves ??= {};
        running.push({ sessionID, pending: index.pendingSaves, resyncs });
      }
    }
    return running;
  }

  /**
   * The user saved a file while `at` ran (SPEC-CHG-07; `at` is from `runningTurns` when the save
   * was made, before its Git root was looked up):
   * - after a resync since (W7): to the session's `resyncSaves`, as the turn may have ended and
   *   another begun while the stream was down; so too a save made while the session's events were
   *   held (`held`, #266);
   * - a turn: kept with it, also when it ended since, or with the turn naming merged it into
   *   meanwhile (`mergedInto`); a turn the index dropped since: to the session's `orphanSaves`;
   * - pending saves: with them while no turn took them, else with the turn that took them (W6),
   *   also when that turn ended since (or, dropped since, to `orphanSaves`);
   * - pending saves the end of the execution dropped (no turn took them, so no step changed a file
   *   since the save), or neither: the turn open now, else, while the session works, its pending
   *   saves; an idle session keeps nothing. At most a file is named that a revert would not lose.
   */
  recordSave(at: RunningTurn, path: string): void {
    const { sessionID } = at;
    if (!this.sessions.has(sessionID)) return;
    if (at.held || at.resyncs !== this.resyncs) {
      const index = this.reviewIndex(sessionID);
      index.resyncSaves ??= {};
      addSaved(index.resyncSaves, path);
      return;
    }
    let into = at.turn ?? at.pending?.into;
    if (into) {
      while (into.mergedInto) into = into.mergedInto;
      const index = this.reviewIndex(sessionID);
      // The index dropped the turn meanwhile (the next execution replaced it unnamed, the cap, a
      // revert): the session keeps the save, so that no pre-check misses it (review 1 of #263).
      if (index.turns.get(into.id) === into) addSaved(into, path);
      else moveSaves(index, { saved: new Set([path]) });
      return;
    }
    const index = this.review.get(sessionID);
    if (at.pending && index?.pendingSaves === at.pending) {
      addSaved(at.pending, path);
      return;
    }
    const current = index?.current;
    if (current?.open) addSaved(current, path);
    else if ((this.status.get(sessionID) ?? 'idle') !== 'idle') {
      const working = this.reviewIndex(sessionID);
      working.pendingSaves ??= {};
      addSaved(working.pendingSaves, path);
    }
  }

  /** Gives a turn another ID at its place in the index. */
  private renameInPlace(index: ReviewIndex, turn: IndexedTurn, id: string): void {
    const turns = [...index.turns];
    index.turns.clear();
    for (const [key, value] of turns) index.turns.set(value === turn ? id : key, value);
    turn.id = id;
    delete turn.resynced;
  }

  private rename(sessionID: string, turn: IndexedTurn, id: string): void {
    const index = this.reviewIndex(sessionID);
    const existing = index.turns.get(id);
    delete turn.resynced;
    if (existing && existing !== turn) {
      index.turns.delete(turn.id);
      for (const path of turn.paths) {
        if (existing.paths.size < MAX_INDEXED_PATHS) existing.paths.add(path);
        else if (!existing.paths.has(path)) existing.more++;
      }
      existing.more += turn.more;
      for (const step of turn.steps) {
        if (existing.steps.size < MAX_INDEXED_STEPS) existing.steps.add(step);
      }
      mergeSaved(existing, turn);
      turn.mergedInto = existing;
      existing.open ||= turn.open;
      if (index.current === turn) index.current = existing;
    } else {
      this.renameInPlace(index, turn, id);
    }
    this.touch('changes', sessionID);
  }

  /**
   * A revert was committed (SPEC-CHG-07): OpenCode dropped the messages from `to` on
   * (`probes-review` P7), and so does a session's history here. A history that does not have `to`
   * (an older page that is not loaded, a missed event) is read again (`stale`).
   */
  dropMessagesFrom(sessionID: string, to: string): void {
    const log = this.messages.get(sessionID);
    if (!log) return;
    const messages = log.list();
    const start = messages.findIndex((message) => message.id === to);
    if (start < 0) {
      if (this.isOpen(sessionID)) this.stale.add(sessionID);
      return;
    }
    for (const message of messages.slice(start)) log.remove(message.id);
    this.touch('messages', sessionID);
  }

  /**
   * A revert was committed (`session.revert.committed {to}`, SPEC-CHG-07): OpenCode dropped the
   * messages from `to` on (`probes-review` P7), so their turns go from the index too, and the
   * review manager hears of it (`StoreChange.committed`):
   * - `to` started a turn: that turn and every later one go;
   * - `to` is a step of a turn: every later turn goes, and that turn (the holder) loses its steps
   *   from `to` on. Its paths stay as they were (the index does not know which step changed
   *   which), so they may name a file the turn no longer changed; its diff says.
   * - `to` is a message the index does not know (a steered prompt, a turn older than the index,
   *   a step past the step cap): every turn from `to` on in ID order goes (`isBefore`), and so do
   *   the unnamed turns, whose place is not known; the last turn before `to` is the holder.
   */
  commitRevert(sessionID: string, to: string): void {
    const commit: CommittedRevert = { sessionID, to };
    this.committed.push(commit);
    this.touch('changes', sessionID);
    const index = this.review.get(sessionID);
    if (!index) return;
    const turns = [...index.turns.values()];
    let gone: IndexedTurn[];
    let holder: IndexedTurn | undefined;
    const start = turns.findIndex((turn) => turn.id === to);
    const owner = start < 0 ? turns.findIndex((turn) => turn.steps.has(to)) : -1;
    if (start >= 0) {
      gone = turns.slice(start);
    } else if (owner >= 0) {
      gone = turns.slice(owner + 1);
      holder = turns[owner];
      if (holder) {
        let cut = false;
        for (const step of [...holder.steps]) {
          cut ||= step === to;
          if (cut) holder.steps.delete(step);
        }
      }
    } else {
      gone = turns.filter((turn) => isUnnamed(turn.id) || !isBefore(turn.id, to));
      holder = turns.filter((turn) => !gone.includes(turn)).at(-1);
    }
    for (const turn of gone) {
      index.turns.delete(turn.id);
      if (index.current === turn) delete index.current;
    }
    if (holder) commit.holder = holder.id;
    if (start >= 0 || owner >= 0) commit.known = true;
  }

  messageLog(sessionID: string): MessageLog {
    let log = this.messages.get(sessionID);
    if (!log) {
      log = new MessageLog();
      this.messages.set(sessionID, log);
    }
    return log;
  }

  inboxOf(sessionID: string): Map<string, InboxItem> {
    let items = this.inbox.get(sessionID);
    if (!items) {
      items = new Map();
      this.inbox.set(sessionID, items);
    }
    return items;
  }

  /** The assistant message `id`, created (from events that arrive without its `step.started`) if missing. */
  assistant(sessionID: string, id: string, now: number): AssistantMessage {
    const log = this.messageLog(sessionID);
    const existing = log.get(id);
    if (existing?.kind === 'assistant') return existing;
    const created: AssistantMessage = {
      kind: 'assistant',
      id,
      parts: [],
      time: { created: now },
      complete: false,
      incomplete: false,
    };
    log.set(created);
    return created;
  }

  /** The text part, created if missing; `gapIfNew`: a delta created it, so earlier ones were missed. */
  textPart(
    message: AssistantMessage,
    kind: TextPart['kind'],
    ordinal: number,
    gapIfNew = false,
  ): TextPart {
    for (const part of message.parts) {
      if (part.kind === kind && part.ordinal === ordinal) return part;
    }
    const created: TextPart = { kind, ordinal, text: '', state: 'streaming' };
    if (gapIfNew) created.gap = true;
    message.parts.push(created);
    return created;
  }

  toolPart(message: AssistantMessage, id: string, name = 'unknown', gapIfNew = false): ToolPart {
    for (const part of message.parts) if (part.kind === 'tool' && part.id === id) return part;
    const created: ToolPart = {
      kind: 'tool',
      id,
      name,
      status: 'streaming',
      state: 'streaming',
      input: '',
      time: {},
    };
    if (gapIfNew) created.gap = true;
    message.parts.push(created);
    return created;
  }

  removeSession(sessionID: string): void {
    // While the record still names the parent.
    this.touchSubagentRows(sessionID);
    // The usage of the parent's tree lost the session's share (SPEC-CHAT-14, #302): the chat
    // editors of the parent and of the sessions above it paint it again. A touch of the removed
    // session alone would reach none of them, as the chain of its ancestors is gone with it.
    const parentID = this.sessions.get(sessionID)?.parentID;
    if (parentID !== undefined) this.touch('sessions', parentID);
    this.sessions.delete(sessionID);
    this.status.delete(sessionID);
    this.messages.delete(sessionID);
    this.inbox.delete(sessionID);
    this.flags.delete(sessionID);
    this.stale.delete(sessionID);
    this.older.delete(sessionID);
    this.retries.delete(sessionID);
    this.compactionFailed.delete(sessionID);
    this.compactions.delete(sessionID);
    this.compacted.delete(sessionID);
    this.compacting.delete(sessionID);
    this.streamed.delete(sessionID);
    this.newest.delete(sessionID);
    this.heldSaved.delete(sessionID);
    if (this.review.delete(sessionID)) this.touch('changes', sessionID);
    for (const [id, request] of this.permissions) {
      if (request.sessionID !== sessionID) continue;
      this.permissions.delete(id);
      this.liveRequests.delete(id);
    }
    for (const [id, form] of this.forms) if (form.sessionID === sessionID) this.forms.delete(id);
    this.touch('sessions', sessionID);
  }

  /**
   * The instance ended (SPEC-API-09): text that was still streaming stays, marked `incomplete`;
   * nothing runs any more.
   */
  endInstance(): void {
    this.streamed.clear();
    for (const [sessionID, log] of this.messages) {
      for (const message of log.list()) {
        if (message.kind !== 'assistant') continue;
        let open = !message.complete;
        let changed = false;
        for (const part of message.parts) {
          if ('state' in part && part.state === 'streaming') {
            part.state = 'incomplete';
            open = true;
            changed = true;
          }
        }
        // An answer that ended before keeps its ended state; its note does not come back.
        if (open && !message.incomplete && !message.ended) {
          message.incomplete = true;
          message.ended = true;
          changed = true;
        }
        if (changed) {
          log.touch(message.id);
          this.touch('messages', sessionID);
        }
      }
    }
    for (const [sessionID, status] of this.status) {
      if (status !== 'idle') {
        this.status.set(sessionID, 'idle');
        this.touch('status', sessionID);
      }
    }
    this.retries.clear();
    this.compactionFailed.clear();
    this.compactions.clear();
    this.compacting.clear();
  }

  /**
   * A new message or turn: the session is no longer interrupted (SPEC-INST-07), nor are its
   * subagents: the new turn of the parent takes over from the turn they were part of.
   */
  clearInterrupted(sessionID: string): void {
    if (this.flags.get(sessionID)?.delete('interrupted')) this.touch('flags', sessionID);
    for (const [id, flags] of this.flags) {
      if (!flags.has('interrupted') || !this.descendsFrom(id, sessionID)) continue;
      flags.delete('interrupted');
      this.touch('flags', id);
    }
  }

  /** Whether `id` is a subagent session of `ancestor`, at any depth. */
  private descendsFrom(id: string, ancestor: string): boolean {
    const seen = new Set<string>();
    for (let parent = this.sessions.get(id)?.parentID; parent !== undefined;) {
      if (parent === ancestor) return true;
      if (seen.has(parent)) return false;
      seen.add(parent);
      parent = this.sessions.get(parent)?.parentID;
    }
    return false;
  }

  /**
   * A new message arrived: the "incomplete" note of the session's earlier answers ends
   * (SPEC-API-09). The answers stay `ended`: they do not stream again.
   */
  clearIncomplete(sessionID: string): void {
    const log = this.messages.get(sessionID);
    if (!log) return;
    for (const message of log.list()) {
      if (message.kind === 'assistant' && message.incomplete) {
        message.incomplete = false;
        log.touch(message.id);
        this.touch('messages', sessionID);
      }
    }
  }

  /**
   * Replaces the messages of a session with the durable ones of a snapshot, oldest first
   * (SPEC-API-05 step 4). OpenCode saves a part only when it ends, so the text of a step in flight
   * exists only in the deltas, and what happens to it depends on why we read the snapshot:
   * - `lost`, the event stream dropped and came back to the same instance: deltas were missed, so
   *   text that was streaming is dropped (appending the later deltas would glue text) and the
   *   part is marked `gap` until its `.ended` brings the whole text; from OpenCode 2.4.5 on the
   *   snapshot holds the text streamed so far, which then stays, without a gap (#444);
   * - text marked `incomplete` (the instance ended, SPEC-API-09) stays, the longer of the two;
   * - otherwise (a history fetched for a chat editor) streamed text is complete and stays.
   * `running` is whether the instance still executes the session. A part that still streams with
   * the text of the snapshot is noted in `overlaps`, for the replay that follows.
   */
  replaceMessages(
    sessionID: string,
    durable: Message[],
    running: boolean,
    lost: boolean,
    old = this.messages.get(sessionID),
  ): void {
    const next = new MessageLog();
    const overlaps = new Map<string, Overlap>();
    for (const message of durable) {
      const local = old?.get(message.id);
      // The text of the parts in flight as the snapshot has it, before the merge.
      const held =
        message.kind === 'assistant' && !message.complete
          ? message.parts.flatMap((part) =>
              (part.kind === 'text' || part.kind === 'reasoning') &&
              part.state === 'streaming' &&
              part.text !== ''
                ? [{ kind: part.kind, ordinal: part.ordinal, text: part.text }]
                : [],
            )
          : [];
      const merged =
        message.kind === 'assistant' && local?.kind === 'assistant'
          ? mergeAssistant(local, message, running, lost)
          : message.kind === 'assistant'
            ? settle(message, running)
            : message;
      next.set(merged);
      if (merged.kind !== 'assistant') continue;
      for (const { kind, ordinal, text } of held) {
        const shown = textPartOf(merged, kind, ordinal);
        if (shown?.state !== 'streaming' || shown.gap || shown.text !== text) continue;
        // The replay begins after what the stream brought of the part from its start, if it was
        // seen (any session); after missed deltas (`lost`) that is not known.
        const key = overlapKey(message.id, kind, ordinal);
        const from = lost ? undefined : this.streamed.get(sessionID)?.get(key);
        overlaps.set(key, from === undefined ? { text } : { text, from });
      }
    }
    if (overlaps.size > 0) this.overlaps.set(sessionID, overlaps);
    else this.overlaps.delete(sessionID);
    // A half answer the instance never saved is not in the snapshot; it stays, also after its note ended.
    for (const local of old?.list() ?? []) {
      if (local.kind === 'assistant' && (local.ended || local.incomplete) && !next.get(local.id)) {
        next.set(local);
      }
    }
    this.messages.set(sessionID, next);
    this.touch('messages', sessionID);
  }

  /**
   * Counts what the stream brought of a text or reasoning part (`streamed`, #444): `.started` sets
   * it to 0, a delta adds its length to a part whose start was seen, `.ended` drops it.
   */
  countStreamed(
    sessionID: string,
    key: string,
    stage: 'started' | 'delta' | 'ended',
    length = 0,
  ): void {
    const parts = this.streamed.get(sessionID);
    if (stage === 'started') {
      if (parts) parts.set(key, 0);
      else this.streamed.set(sessionID, new Map([[key, 0]]));
      return;
    }
    const count = parts?.get(key);
    if (!parts || count === undefined) return;
    if (stage === 'delta') {
      parts.set(key, count + length);
      return;
    }
    parts.delete(key);
    if (parts.size === 0) this.streamed.delete(sessionID);
  }

  /**
   * The replay cannot tell which of its deltas the snapshot holds (#444): the part's text goes and
   * it is marked `gap`, as up to OpenCode 2.4.4, until its `.ended` brings the whole text.
   */
  dropHeldText(
    sessionID: string,
    messageID: string,
    kind: TextPart['kind'],
    ordinal: number,
  ): void {
    const log = this.messages.get(sessionID);
    const message = log?.get(messageID);
    const part = message?.kind === 'assistant' ? textPartOf(message, kind, ordinal) : undefined;
    if (part?.state !== 'streaming') return;
    part.text = '';
    part.gap = true;
    log?.touch(messageID);
    this.touch('messages', sessionID);
  }

  /**
   * Puts an older page of the history before the messages a session has (SPEC-API-10). Messages
   * it has already are kept as they are; an older message that never ended is incomplete.
   */
  prependMessages(sessionID: string, older: Message[]): void {
    const log = this.messages.get(sessionID);
    const added = older
      .filter((message) => !log?.get(message.id))
      .map((message) => (message.kind === 'assistant' ? settle(message, false) : message));
    if (!log || added.length === 0) return;
    log.prepend(added);
    this.touch('messages', sessionID);
  }
}

/**
 * A part that streams in a message we only know from a snapshot: its deltas so far were not seen
 * (OpenCode saves a part when it ends), so what arrives later is only the rest.
 */
function unseen(part: Part): Part {
  if (part.kind === 'tool') {
    return part.state === 'streaming' && part.status === 'streaming'
      ? { ...part, gap: true }
      : part;
  }
  if (part.kind === 'unknown') return part;
  return part.state === 'streaming' && part.text === '' ? { ...part, gap: true } : part;
}

/** A snapshot message in flight: streaming while the instance runs it, else incomplete. */
function settle(message: AssistantMessage, running: boolean): AssistantMessage {
  if (message.complete) return message;
  if (running) return { ...message, parts: message.parts.map(unseen) };
  for (const part of message.parts) {
    if ('state' in part && part.state === 'streaming') part.state = 'incomplete';
  }
  message.incomplete = true;
  message.ended = true;
  return message;
}

/**
 * OpenCode saves no time with a text part (2.4.1-2.4.3), so the durable part of a text this window
 * saw stream takes the times of its events (SPEC-CHAT-15): a resync or a reload of the history
 * keeps the clock time and the duration of the step. A text it did not see has none. A time the
 * durable part has wins (it is the record's); the kept time fills in what it lacks, so a part that
 * the record has only started still gets the end its events saw, and one the window saw only start
 * gets the end of the record.
 */
function inheritTime(part: Part, kept: Part | undefined): void {
  if (part.kind === 'tool' || part.kind === 'unknown') return;
  if (kept?.kind !== part.kind || !kept.time) return;
  part.time = { ...kept.time, ...part.time };
}

/**
 * The durable message wins once it is complete. While it is not, each part is merged with the
 * local one as described at `replaceMessages`.
 */
function mergeAssistant(
  local: AssistantMessage,
  durable: AssistantMessage,
  running: boolean,
  lost: boolean,
): AssistantMessage {
  const localParts = new Map(local.parts.map((part) => [partKey(part), part]));
  if (durable.complete) {
    for (const part of durable.parts) inheritTime(part, localParts.get(partKey(part)));
    return durable;
  }
  const used = new Set<string>();
  const parts: Part[] = durable.parts.map((part) => {
    const key = partKey(part);
    const kept = key === '' ? undefined : localParts.get(key);
    if (!kept) return unseen(part);
    used.add(key);
    if (part.kind === 'tool' && kept.kind === 'tool') return mergeTool(part, kept, lost);
    if (part.kind !== 'tool' && part.kind !== 'unknown' && kept.kind === part.kind) {
      const merged = mergeText(part, kept, lost);
      inheritTime(merged, kept);
      return merged;
    }
    return part;
  });
  for (const part of local.parts) {
    const key = partKey(part);
    if (key === '' || used.has(key)) continue;
    // Not saved yet: what streamed locally stays, unless we missed deltas.
    if (lost && 'state' in part && part.state === 'streaming') {
      parts.push(
        part.kind === 'tool' ? { ...part, input: '', gap: true } : { ...part, text: '', gap: true },
      );
    } else {
      parts.push(part);
    }
  }
  const merged: AssistantMessage = { ...durable, parts, incomplete: local.incomplete };
  if (!local.ended) return settle(merged, running);
  // The answer ended with the instance before: nothing resumes it, so it is not running, and the
  // note it may have lost with a new message does not come back.
  const settled = settle(merged, false);
  settled.incomplete = local.incomplete;
  return settled;
}

function mergeText(durable: TextPart, local: TextPart, lost: boolean): TextPart {
  if (durable.state === 'done') return durable;
  if (local.state === 'done') return local;
  const longer = local.text.length > durable.text.length;
  if (local.state === 'incomplete') {
    const merged: TextPart = {
      ...durable,
      text: longer ? local.text : durable.text,
      state: 'incomplete',
    };
    if (local.gap) merged.gap = true;
    return merged;
  }
  // The local part is still streaming. Deltas were missed; from OpenCode 2.4.5 on the snapshot holds
  // the text broadcast so far, so nothing before it is missing (#444); up to 2.4.4 it is empty.
  if (lost) {
    return durable.text === ''
      ? { ...durable, state: 'streaming', gap: true }
      : { ...durable, state: 'streaming' };
  }
  const merged: TextPart = {
    ...durable,
    text: longer ? local.text : durable.text,
    state: 'streaming',
  };
  if (longer && local.gap) merged.gap = true;
  return merged;
}

const RANK: Record<ToolPart['status'], number> = {
  streaming: 0,
  running: 1,
  completed: 2,
  error: 2,
};

/** The part that is further along: the durable record saves a tool only when it moves on. */
function mergeTool(durable: ToolPart, local: ToolPart, lost: boolean): ToolPart {
  if (RANK[local.status] > RANK[durable.status]) return { ...local };
  if (RANK[durable.status] > RANK[local.status] || durable.status !== 'streaming') return durable;
  // Both still stream their input.
  if (lost) return { ...durable, gap: true };
  const merged: ToolPart = { ...durable };
  if (typeof local.input === 'string' && local.input.length > String(durable.input).length) {
    merged.input = local.input;
    if (local.gap) merged.gap = true;
  }
  return merged;
}

/** Sets a note as the newest, and forgets the oldest past `MAX_NOTES`. */
function remember<V>(notes: Map<string, V>, key: string, note: V): void {
  notes.delete(key);
  notes.set(key, note);
  if (notes.size > MAX_NOTES) {
    const oldest = notes.keys().next().value;
    if (oldest !== undefined) notes.delete(oldest);
  }
}
