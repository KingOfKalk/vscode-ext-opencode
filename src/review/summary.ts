// The result summary at the end of a task, and the session's wait for review (SPEC-CHG-06, -10;
// FR-CHG-10, -11, -16; #235).
//
// - Task end has one source: the task-end detector of the notifier (SPEC-SUB-04) calls `ended` for
//   every task that ended, also one that was stopped or failed. The task's turns are the root's
//   turns of the review index since the previous task end, in index order: user turns and turns a
//   subagent's result started (synthetic). Unnamed turns are named by the review manager first.
//   `from` is the first user turn, `to` the last one if it is not the first; a task without a user
//   turn (the message went straight to a subagent, or the root did not run) has no result.
// - The combined set: one user turn is that turn's changes (the manager's entry, no read of its
//   own); several are one range read `from`..`to` (the manager's range entry). Paths that root turns
//   started by a subagent's result changed after `to` and that no diff lists are rows of their own
//   (`unlisted`: Accept and Open file only). A listed path such a turn changed again (#286, P13: no
//   range can end there) is marked `changedAgain`: Accept all never accepts it and says how many it
//   skipped; the row Accept asks first in a modal (`askAccept`: Open diff, Accept anyway, Cancel).
// - Kept across reloads and windows (states.ts): `vscodeExt.review.tasks = {[from]: {to?, at,
//   again?, done?}}`, written at task end in both review modes (`again`: the paths that changed
//   again, at most `MAX_AGAIN_PATHS`, else `true`; #286 review 1, I1), `done` with the write that
//   resolves the last file (`finish`). At most `MAX_REVIEW_TASKS` per session.
// - Waiting for review (SPEC-CHG-06): in "Per task" the root has the `review` flag while a task of
//   it is not done: not every file resolved (a task's file is resolved when its state under `from`
//   is set, or every turn of the task that lists it has one; states.ts and the manager), not at or
//   before `acceptedBefore`, and its first turn not taken back by a staged revert (Undo revert
//   brings the flag back). At task end the flag comes at once when the index names any path in the
//   task's turns, so the notifier says "waits for review" and never also "finished"; the read
//   clears it if nothing is left to review. After a reload the flags come from the records alone,
//   without a diff read. "None": the block, no flag. A commit drops the records from its boundary
//   on; a deleted session takes its own along.
// - Accept all and Discard all: every file of the task in one burst (one metadata write); Discard
//   all asks first with a modal naming the count (decision 7 of #16) and skips the files that
//   cannot be discarded on their own (discard.ts, `batch`).
// Logs name session IDs and counts, never a path. No VS Code API here: the unit tests drive it with
// a real store, a fake manager and a fake writer.
import type { Json } from '../api/json';
import {
  MAX_VIEW_CHANGES,
  SHOWN_CHANGES,
  rangeKey,
  splitRange,
  type ViewChange,
  type ViewTaskResult,
  type ViewUnlistedChange,
} from '../chat/protocol';
import { plural } from '../plural';
import { exact } from '../webview/format';
import type { ReviewMode } from '../permissions/modes';
import { type HistoryTurn, type Message, type SessionRecord, turnsOf } from '../store/model';
import {
  type CommittedRevert,
  type Flag,
  type IndexedTurn,
  isBefore,
  isUnnamed,
  MAX_INDEXED_PATHS,
  type StoreChange,
} from '../store/state';
import type { Change, TaskLookup, TurnChanges } from './manager';
import {
  joinAgain,
  MAX_REVIEW_TASKS,
  normalAgain,
  type ReviewState,
  reviewOf,
  sameAgain,
  type StoredReview,
  type StoredTask,
  type TaskPatch,
  taskDone,
  withStates,
} from './states';

/**
 * A task end that the detector reports with no task end before it in this window takes the turns
 * that started at most this long before the task's first execution start: a message is delivered
 * around the time its execution starts (both are the events' times).
 */
export const TASK_START_SLACK_MS = 1_000;

/** The rows of this many task results are kept for a view sent again (review 1, I2). */
export const MAX_SEEN_TASKS = 200;

/** The task ends per root that wait for the names of their turns at most (review 2, R2-6). */
export const MAX_PENDING_TASKS = 10;

/** A task end that waits for the names of its turns: its turns' window, and whether it waits. */
interface PendingTask {
  lo: number;
  hi: number;
  waits: boolean;
}

/** What the summary reads of the session store (`SessionStore` has all of it). */
export interface SummaryStore {
  session(id: string): SessionRecord | undefined;
  sessions(): SessionRecord[];
  messages(sessionID: string): readonly Message[];
  reviewTurns(sessionID: string): readonly IndexedTurn[];
  hasFlag(id: string, flag: Flag): boolean;
  setFlag(id: string, flag: Flag, on: boolean): void;
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

/** What the summary needs of the review manager (`ReviewManager` has all of it). */
export interface SummaryReview {
  changes(sessionID: string, turn: string): TurnChanges | undefined;
  cachedChanges(sessionID: string, turn: string): TurnChanges | undefined;
  statesOf(sessionID: string, turn: string, review?: StoredReview): (path: string) => ReviewState;
  /** Whether `turn`'s Accept of `path` resolves the row of the task `key` (the rule of `statesOf`, #293). */
  resolvesTask(sessionID: string, key: string, turn: string, path: string): boolean;
  viewChanges(
    sessionID: string,
    turn: string,
  ): { state: ViewTaskResult['state']; files: ViewChange[]; moreChanges?: number } | undefined;
  /** As `viewChanges`, as far as the cache knows: starts no read (a task result sent again). */
  peekChanges(
    sessionID: string,
    turn: string,
  ): { state: ViewTaskResult['state']; files: ViewChange[]; moreChanges?: number } | undefined;
  /** The task's list after a read (whole files read, so that `noBefore` is known). */
  wholeChanges(sessionID: string, turn: string): Promise<readonly Change[] | undefined>;
  /** The task's list after a read (compact is enough). */
  listed(sessionID: string, turn: string): Promise<readonly Change[] | undefined>;
  nameNow(sessionID: string): Promise<void>;
  onDidChange(listener: (sessionID: string, turn: string) => void): { dispose(): void };
  /** Whether the turn still runs (its Accept waits for the end; the manager has it). */
  running?(sessionID: string, turn: string): boolean;
}

/** Accept and Discard of 1..n changes (`ReviewActions` of discard.ts). */
export interface SummaryActions {
  accept(sessionID: string, changes: readonly { turn: string; path: string }[]): Promise<void>;
  discard(
    sessionID: string,
    changes: readonly { turn: string; path: string }[],
    options?: { batch?: { skipped: readonly string[] } },
  ): Promise<void>;
}

export interface SummaryDeps {
  store: SummaryStore;
  review: SummaryReview;
  states: { setTasks(sessionID: string, tasks: ReadonlyMap<string, TaskPatch>): Promise<void> };
  /** The review mode that counts for a session now (`ReviewModes.mode`). */
  mode(sessionID: string): ReviewMode;
  actions?: SummaryActions;
  /** The modal of Discard all: true if the action was chosen. */
  confirm?: (message: string, detail: string, action: string) => Promise<boolean>;
  /**
   * A modal with several actions (the row Accept of a file that changed again after its task,
   * #286): the action chosen, undefined for Cancel.
   */
  choose?: (
    message: string,
    detail: string,
    actions: readonly string[],
  ) => Promise<string | undefined>;
  /** Whether the session or a subagent of it works (Discard all waits for idle). */
  treeBusy?(sessionID: string): boolean;
  info?(message: string): void;
  log: { debug(message: string): void; warn(message: string): void };
  t: (message: string, ...args: (string | number)[]) => string;
  language?: string;
  now?: () => number;
  /** Runs a flag update after the store change that caused it (default `queueMicrotask`). */
  defer?: (run: () => void) => void;
}

/** A task this window saw end: what its record does not keep. */
interface LiveTask {
  from: string;
  to?: string;
  at: number;
  /** Paths of root turns a subagent's result started after `to`: the task's `unlisted`. */
  unlisted: ReadonlySet<string>;
  /**
   * All paths of those turns, as far as the index names them (#286): a listed path among them
   * changed again after the task, which no diff of the task shows (P13).
   */
  later?: ReadonlySet<string>;
  /** One of those turns changed more paths than the index keeps: any listed path may have. */
  laterUnknown?: true;
  /** Its turns named no path: nothing to review (review 1, B1). */
  done?: true;
}

/** What the row Accept of a path that changed again after its task does (#286). */
export type AcceptAnswer = 'accept' | 'openDiff' | 'cancel';

/** A task as the summary knows it: its record, or one this window wrote and not yet read back. */
export interface TaskRecord {
  from: string;
  to?: string;
  at: number;
  done?: true;
  /** What changed again after it (#286; `StoredTask.again`). */
  again?: true | readonly string[];
}

/** Where a task's result shows: the last assistant message of its turns in the history. */
export interface TaskPlacement {
  task: TaskRecord;
  /** The rows' key (`rangeKey`). */
  key: string;
}

const NO_PATHS: ReadonlySet<string> = new Set();
/** The rows a task result shows before its first read gives any. */
const NOT_READ: { state: ViewTaskResult['state']; files: ViewChange[] } = {
  state: 'loading',
  files: [],
};

/**
 * The task's turns of a history (#235): the turn of `from`, the turns up to `to`, and the turns a
 * subagent's result started right after (up to the next user turn). The result goes under the last
 * assistant message among them; undefined if the history does not hold `from` or no answer.
 * `turns` and `kinds`: the history's turns (`turnsOf`) and its messages' kinds, made once for all
 * the tasks of a history.
 */
export function placementOf(
  turns: readonly HistoryTurn[],
  kinds: ReadonlyMap<string, Message['kind']>,
  task: { from: string; to?: string },
): string | undefined {
  const first = turns.findIndex((turn) => turn.id === task.from && turn.synthetic !== true);
  if (first < 0) return undefined;
  let last = first;
  if (task.to !== undefined) {
    const to = turns.findIndex((turn) => turn.id === task.to && turn.synthetic !== true);
    if (to < first) return undefined;
    last = to;
  }
  while (turns[last + 1]?.synthetic === true) last++;
  for (let index = last; index >= first; index--) {
    const ids = turns[index]?.messages ?? [];
    for (let at = ids.length - 1; at >= 0; at--) {
      const id = ids[at];
      if (id !== undefined && kinds.get(id) === 'assistant') return id;
    }
  }
  return undefined;
}

export class TaskResults implements TaskLookup {
  /** The latest turn start (`at`) that a task end of a root took, by root. */
  private readonly marks = new Map<string, number>();
  /** The tasks this window saw end, by root and `from`: at most `MAX_REVIEW_TASKS` per root. */
  private readonly live = new Map<string, Map<string, LiveTask>>();
  /** The records of each metadata object read (a new object: new records). */
  private readonly reviews = new WeakMap<Json, StoredReview>();
  /** `done` writes on their way, by root and `from`: one at a time. */
  private readonly finishing = new Set<string>();
  /** The roots whose flag is to be looked at again (deferred). */
  private readonly due = new Set<string>();
  /** The roots whose flag a task end in this window sets now: the notifier's news (`reviewNews`). */
  private readonly news = new Set<string>();
  /**
   * Task ends whose turns were not all named yet (the manager's naming waits after a failure):
   * recorded once they are (review 1, M2), each on its own (review 2, R2-6), at most
   * `MAX_PENDING_TASKS` per root. `waits`: the task end set the flag, which stays meanwhile (R2-1).
   */
  private readonly pending = new Map<string, PendingTask[]>();
  /** The metadata each root's task results last saw: new states of another window (R2-3). */
  private readonly metadataSeen = new Map<string, Json | undefined>();
  /** What the listeners last heard of each root: they hear again only of a change (review 1, I2). */
  private readonly told = new Map<string, string>();
  /** The rows each task result showed last, by session and rows' key: at most `MAX_SEEN_TASKS`. */
  private readonly seen = new Map<
    string,
    { state: ViewTaskResult['state']; files: ViewChange[]; moreChanges?: number }
  >();
  private readonly listeners = new Set<(sessionID: string, key?: string) => void>();
  private readonly subscriptions: { dispose(): void }[];
  private readonly now: () => number;
  private readonly defer: (run: () => void) => void;
  private disposed = false;

  constructor(private readonly deps: SummaryDeps) {
    this.now = deps.now ?? Date.now;
    this.defer = deps.defer ?? queueMicrotask;
    this.subscriptions = [
      deps.store.onDidChange((change) => this.storeChanged(change)),
      deps.review.onDidChange((sessionID, turn) => this.reviewChanged(sessionID, turn)),
    ];
    // After a reload the flags come from the records (no diff read).
    this.later(...this.roots());
  }

  dispose(): void {
    this.disposed = true;
    for (const subscription of this.subscriptions) subscription.dispose();
    this.listeners.clear();
  }

  /**
   * Called with a session whose task results changed (a record, the flag, a revert), or with the
   * rows' key of the one task whose rows changed (a read, a state).
   */
  onDidChange(listener: (sessionID: string, key?: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  // The task end (SPEC-SUB-04, SPEC-CHG-10)

  /**
   * A task of `rootID` ended (the task-end detector, before it decides "finished"): its record is
   * written, its combined set read, and in "Per task" the flag set at once when the index names a
   * path in its turns. `taskStart` is the execution start the task began with. True if this task
   * waits for review (the detector then says "waits for review", also when an earlier task set
   * the flag already; review 1, I3), false if not ("finished").
   */
  ended(rootID: string, taskStart: number): boolean {
    if (this.disposed) return false;
    const root = this.deps.store.session(rootID);
    if (!root || root.parentID !== undefined) return false;
    const mark = this.marks.get(rootID);
    const since = mark ?? (taskStart > 0 ? taskStart - TASK_START_SLACK_MS : -Infinity);
    const turns = this.deps.store
      .reviewTurns(rootID)
      .filter((turn) => (mark === undefined ? turn.at >= since : turn.at > since));
    if (turns.length === 0) return false;
    const window = {
      lo: Math.min(...turns.map((turn) => turn.at)),
      hi: Math.max(...turns.map((turn) => turn.at)),
    };
    this.marks.set(rootID, Math.max(mark ?? -Infinity, window.hi));
    const waits =
      turns.some((turn) => turn.paths.size > 0 || turn.more > 0) &&
      this.deps.mode(rootID) === 'perTask' &&
      !this.reverted(rootID, turns[0]?.id ?? '');
    if (turns.some((turn) => isUnnamed(turn.id))) {
      // The flag first (the notifier decides right after this), the record once the turns have
      // names; the flag stays meanwhile (review 2, R2-1).
      this.wait(rootID, { ...window, waits });
      if (waits) this.announce(rootID, () => this.deps.store.setFlag(rootID, 'review', true));
      void this.deps.review.nameNow(rootID).then(
        () => this.retry(rootID),
        () => this.retry(rootID),
      );
      return waits;
    }
    const from = this.record(rootID, window, true);
    if (!waits || from === undefined) return false;
    // Whether this task still waits once its record is in: its set may be resolved already, so
    // that no flag was set (review 2, R2-5).
    const task = this.tasksOf(rootID).find((one) => one.from === from);
    return task !== undefined && this.taskOpen(rootID, task, this.reviewOf(rootID));
  }

  /**
   * Keeps a task end whose turns have no names yet, apart from those that wait already (R2-6):
   * past `MAX_PENDING_TASKS`, the newest two become one.
   */
  private wait(rootID: string, task: PendingTask): void {
    const tasks = this.pending.get(rootID) ?? [];
    tasks.push(task);
    if (tasks.length > MAX_PENDING_TASKS) {
      const last = tasks.pop();
      const before = tasks.at(-1);
      if (last && before) {
        before.lo = Math.min(before.lo, last.lo);
        before.hi = Math.max(before.hi, last.hi);
        before.waits ||= last.waits;
      }
    }
    this.pending.set(rootID, tasks);
  }

  /** Records each task end that waited for names, once every turn of its window has one. */
  private retry(rootID: string): void {
    const tasks = this.pending.get(rootID);
    if (!tasks || this.disposed) return;
    if (!this.deps.store.session(rootID)) {
      this.pending.delete(rootID);
      return;
    }
    const turns = this.deps.store.reviewTurns(rootID);
    // The naming waits (a failure a moment ago): tried again with the next change of the root.
    const named = tasks.filter(
      (task) =>
        !turns.some((turn) => turn.at >= task.lo && turn.at <= task.hi && isUnnamed(turn.id)),
    );
    if (named.length === 0) return;
    const left = tasks.filter((task) => !named.includes(task));
    if (left.length > 0) this.pending.set(rootID, left);
    else this.pending.delete(rootID);
    // The notifier heard of these task ends already: no news.
    for (const task of named) this.record(rootID, task, false);
  }

  /**
   * The task of the root's index turns in the window: its record, the read, the flag (`announce`:
   * as news of a task end). Its `from`, if it has a user turn.
   */
  private record(
    rootID: string,
    window: { lo: number; hi: number },
    announce: boolean,
  ): string | undefined {
    if (this.disposed || !this.deps.store.session(rootID)) return undefined;
    const turns = this.deps.store
      .reviewTurns(rootID)
      .filter((turn) => turn.at >= window.lo && turn.at <= window.hi && !isUnnamed(turn.id));
    const user = turns.filter((turn) => turn.synthetic !== true);
    const first = user[0];
    const last = user.at(-1);
    if (!first || !last) {
      this.refresh(rootID);
      return undefined;
    }
    const to = last.id === first.id ? undefined : last.id;
    // Root turns a subagent's result started after the last user turn: no diff of the task names
    // them (P4), so their paths are rows of their own.
    // A path the range lists among them changed again after the task (#286, P13): no range can end
    // at such a turn, so the row is marked and Accept asks first.
    const { unlisted, later, laterUnknown } = laterAfter(turns.slice(turns.indexOf(last) + 1));
    const at = this.now();
    const named = turns.some((turn) => turn.paths.size > 0 || turn.more > 0);
    const task: LiveTask = { from: first.id, at, unlisted };
    if (later.size > 0) task.later = later;
    if (laterUnknown) task.laterUnknown = true;
    if (to !== undefined) task.to = to;
    // A task whose turns named no path is done at once, also before its record is read back: no
    // flag, not even for a moment, and the notifier says "finished" (review 1, B1).
    if (!named) task.done = true;
    this.keepLive(rootID, task);
    // Written in both modes. `again` (#286, review 1, I1): what changed again, so that a reload or
    // another window still marks the rows and asks; past `MAX_AGAIN_PATHS` paths, `true`.
    // `mergeAgain` (#295): another window that saw the same task end joins its paths with these.
    const patch: Exclude<TaskPatch, null> = { at, mergeAgain: true };
    if (to !== undefined) patch.to = to;
    if (!named) patch.done = true;
    const again = againRecord(task);
    if (again !== undefined) patch.again = again;
    void this.deps.states.setTasks(rootID, new Map([[first.id, patch]])).catch((error: unknown) => {
      this.deps.log.warn(
        `Could not save a task result of session ${rootID}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    this.deps.log.debug(
      `A task of session ${rootID} ended: ${String(user.length)} user turns, ${String(turns.length - user.length)} others`,
    );
    // The combined set: the turn's entry, or the range read.
    this.deps.review.changes(rootID, rangeKey(first.id, to));
    if (named && announce) this.announce(rootID, () => this.refresh(rootID, true));
    else if (named) this.refresh(rootID, true);
    else this.refresh(rootID);
    this.emit(rootID);
    return first.id;
  }

  /** Runs `set`, a flag a task end sets: the notifier tells of it (`reviewNews`). */
  private announce(rootID: string, set: () => void): void {
    this.news.add(rootID);
    try {
      set();
    } finally {
      this.news.delete(rootID);
    }
  }

  /** Whether the `review` flag of a session is news to the notifier: a task end sets it now. */
  reviewNews(sessionID: string): boolean {
    return this.news.has(sessionID);
  }

  private keepLive(rootID: string, task: LiveTask): void {
    let tasks = this.live.get(rootID);
    if (!tasks) {
      tasks = new Map();
      this.live.set(rootID, tasks);
    }
    tasks.delete(task.from);
    tasks.set(task.from, task);
    while (tasks.size > MAX_REVIEW_TASKS) {
      const oldest = tasks.keys().next().value;
      if (oldest === undefined) break;
      tasks.delete(oldest);
    }
  }

  // What the chat editors and the manager read

  /** The tasks of a session: its records, and those this window wrote that are not read back yet. */
  tasksOf(sessionID: string): TaskRecord[] {
    const review = this.reviewOf(sessionID);
    const tasks = new Map<string, TaskRecord>();
    for (const [from, stored] of Object.entries(review.tasks))
      tasks.set(from, recordOf(from, stored));
    for (const task of this.live.get(sessionID)?.values() ?? []) {
      const stored = tasks.get(task.from);
      if (stored) {
        // The record read back may still lack the `done` this window knows (B1).
        if (task.done && stored.to === task.to) stored.done = true;
        continue;
      }
      const record: TaskRecord = { from: task.from, at: task.at };
      if (task.to !== undefined) record.to = task.to;
      if (task.done) record.done = true;
      const again = againRecord(task);
      if (again !== undefined) record.again = again;
      tasks.set(task.from, record);
    }
    return [...tasks.values()];
  }

  /** TaskLookup: whether the session has the task from `from` to `to`. */
  has(sessionID: string, from: string, to: string): boolean {
    return this.tasksOf(sessionID).some((task) => task.from === from && task.to === to);
  }

  /** TaskLookup: the task's paths no diff lists, by its rows' key. */
  unlisted(sessionID: string, key: string): ReadonlySet<string> {
    const { turn, to } = splitRange(key);
    const task = this.live.get(sessionID)?.get(turn);
    return task && task.to === to ? task.unlisted : NO_PATHS;
  }

  /**
   * Whether a path the task's diff lists changed again after the task (#286): a root turn a
   * subagent's result started after its last user turn named it, or named more paths than are kept.
   * From the task this window saw end, else from its record (review 1, I1: after a reload, in
   * another window; `again: true` there counts every listed path, which over-marks, never under).
   */
  changedAgain(sessionID: string, key: string): (path: string) => boolean {
    const { turn, to } = splitRange(key);
    return this.againOf(sessionID, { from: turn, ...(to === undefined ? {} : { to }) });
  }

  /**
   * What changed again after the task `{from, to}`: what its live task says or what its record
   * says (#295: both; the record of another window may know more, and the other way round).
   */
  private againOf(
    sessionID: string,
    task: { from: string; to?: string },
  ): (path: string) => boolean {
    const live = this.live.get(sessionID)?.get(task.from);
    const seen = live && live.to === task.to ? laterOf(live) : () => false;
    const stored = this.reviewOf(sessionID).tasks[task.from];
    if (!stored || stored.to !== task.to || stored.again === undefined) return seen;
    const again = stored.again;
    if (again === true) return () => true;
    const paths = new Set(again);
    return (path) => paths.has(path) || seen(path);
  }

  /**
   * The row Accept of `path` under `turn` (a task's key, or a user turn of a task; #286): when the
   * path changed again after that task, a modal names the later change first, with Open diff (left
   * out where the row has no diff to open: binary, no content before; review 1, M3) and Accept
   * anyway; closing it is Cancel. Without a modal to ask, nothing is accepted (fail closed). A turn
   * that still runs, and any other change, `accept` at once (Accept itself waits for the turn).
   */
  async askAccept(sessionID: string, turn: string, path: string): Promise<AcceptAnswer> {
    const { choose, t } = this.deps;
    if (this.deps.review.running?.(sessionID, turn) === true) return 'accept';
    const change = await this.changedAgainFor(sessionID, turn, path);
    if (!change) return 'accept';
    if (change === 'unknown') {
      // #295: a later change may be there and the list cannot be read: nothing is accepted. Accept
      // would fail on the same read anyway; this keeps it from passing on a transient one.
      this.deps.info?.(t('The changes of this file could not be read. Try again.'));
      return 'cancel';
    }
    if (!choose) return 'cancel';
    const name = path.slice(path.lastIndexOf('/') + 1);
    const openDiff = t('Open diff');
    const anyway = t('Accept anyway');
    // Open diff only where the diff editor has both sides (review 1, M3): the whole read knows
    // `noBefore`; the compact list does not.
    // A row known to be binary or truncated has no diff to open: no whole read for it (#295).
    const whole =
      change.binary || change.truncated || change.noBefore === true
        ? undefined
        : (await this.deps.review.wholeChanges(sessionID, turn))?.find((one) => one.path === path);
    const diffs = [change, whole].every(
      (one) => one === undefined || (!one.binary && one.noBefore !== true && !one.truncated),
    );
    this.deps.log.debug(
      `Accept of a file that changed again after its task in session ${sessionID}`,
    );
    const answer = await choose(
      t('{0} changed again after this task.', name),
      [
        t(
          '{0}: a later change to it is not in this row’s diff. Accept anyway accepts it too.',
          path,
        ),
        ...(diffs
          ? [
              t(
                'Open diff shows the file before this row’s changes against the file now, the later change included.',
              ),
            ]
          : []),
      ].join(' '),
      diffs ? [openDiff, anyway] : [anyway],
    );
    return answer === anyway ? 'accept' : diffs && answer === openDiff ? 'openDiff' : 'cancel';
  }

  /**
   * The change the row Accept of `path` under `turn` would accept with a later change unseen:
   * `turn` is the key of a task of the session (seen ending here, or recorded), or a user turn
   * inside one; the path changed again after it, the turn's list has it, and it is not reviewed.
   * A user turn's row asks only when its Accept resolves the task's file (#293: a turn of the task
   * that changed it and is still unreviewed leaves it open, so nothing later is accepted yet).
   */
  private async changedAgainFor(
    sessionID: string,
    turn: string,
    path: string,
  ): Promise<Change | 'unknown' | undefined> {
    const { turn: first, to } = splitRange(turn);
    const tasks = this.tasksOf(sessionID).filter((task) => {
      if (!this.againOf(sessionID, task)(path)) return false;
      if (to !== undefined) return task.from === first && task.to === to;
      // A user turn of the task, whose own row's state resolves the task's path too, if no other
      // turn that changed it is left.
      if (isBefore(first, task.from) || isBefore(task.to ?? task.from, first)) return false;
      return this.deps.review.resolvesTask(sessionID, rangeKey(task.from, task.to), turn, path);
    });
    if (tasks.length === 0 && !this.pendingAgain(sessionID, turn, path)) return undefined;
    if (this.deps.review.statesOf(sessionID, turn)(path) !== 'unreviewed') return undefined;
    const list = await this.deps.review.listed(sessionID, turn);
    // #295: the path is marked but its list cannot be read now: unknown, never "no change".
    return list === undefined ? 'unknown' : list.find((change) => change.path === path);
  }

  /**
   * Whether a task end that waits for the names of its turns (#295; no record yet, so no mark)
   * has a turn after the user turn `turn` that may have changed `path` again: a result turn or an
   * unnamed one of its window that names it or changed more than the index keeps. Over-asks, never
   * under: a user turn's row inside such a window asks without knowing the rest of its task.
   */
  private pendingAgain(sessionID: string, turn: string, path: string): boolean {
    const windows = this.pending.get(sessionID);
    if (!windows || windows.length === 0) return false;
    const turns = this.deps.store.reviewTurns(sessionID);
    const index = turns.findIndex((one) => one.id === turn);
    const user = turns[index];
    if (!user || user.synthetic === true) return false;
    const inside = windows.filter((window) => user.at >= window.lo && user.at <= window.hi);
    return turns
      .slice(index + 1)
      .some(
        (one) =>
          (one.synthetic === true || isUnnamed(one.id)) &&
          inside.some((window) => one.at >= window.lo && one.at <= window.hi) &&
          (one.more > 0 || one.paths.has(path)),
      );
  }

  /**
   * Where the tasks of a root show in its history (`starts`: the index's turn starts): the message
   * each result goes under, by message ID. Reads nothing.
   */
  placements(
    sessionID: string,
    messages: readonly Message[],
    starts: ReadonlySet<string>,
  ): Map<string, TaskPlacement> {
    const placed = new Map<string, TaskPlacement>();
    if (this.deps.store.session(sessionID)?.parentID !== undefined) return placed;
    const tasks = this.tasksOf(sessionID);
    if (tasks.length === 0) return placed;
    const turns = turnsOf(messages, starts);
    const kinds = new Map(messages.map((message) => [message.id, message.kind]));
    for (const task of tasks) {
      const messageID = placementOf(turns, kinds, task);
      if (messageID === undefined) continue;
      const before = placed.get(messageID);
      // Two records end at one answer (a record of another window): the later one shows.
      if (before && before.task.at >= task.at) continue;
      placed.set(messageID, { task, key: rangeKey(task.from, task.to) });
    }
    return placed;
  }

  /**
   * The task result as the webview shows it (SPEC-CHG-10): the combined set's first
   * `MAX_VIEW_CHANGES` rows with their states, the paths no diff lists, the count to review.
   * `size`: the size of a binary file, if known; asked for the first `SHOWN_CHANGES` rows only,
   * unless `all` (Show all; #249). The first view starts the read of the set if it is not in the
   * manager's cache; a view sent `again` reads nothing (review 1, I2: two task results larger than
   * the cache would otherwise evict each other without end): if the cache let the set go, the rows
   * last seen stay, with their states as they are now.
   */
  view(
    sessionID: string,
    placement: TaskPlacement,
    size: (path: string) => number | undefined = () => undefined,
    options: { again?: boolean; all?: boolean } = {},
  ): ViewTaskResult {
    const { task, key } = placement;
    const { review } = this.deps;
    const seen = `${sessionID}\u0000${key}`;
    const read = options.again === true ? review.peekChanges(sessionID, key) : undefined;
    const view =
      options.again === true ? (read ?? this.seen.get(seen)) : review.viewChanges(sessionID, key);
    // Kept from the first show on, also before a read gives rows: a read that ends updates it
    // (review 2, R2-2). A result sent again keeps only what it has, so that it lets no other go.
    const kept = view ?? this.seen.get(seen) ?? (options.again === true ? undefined : NOT_READ);
    if (kept && kept !== this.seen.get(seen)) {
      this.seen.delete(seen);
      this.seen.set(seen, kept);
      while (this.seen.size > MAX_SEEN_TASKS) {
        const oldest = this.seen.keys().next().value;
        if (oldest === undefined) break;
        this.seen.delete(oldest);
      }
    }
    const showAll = options.all === true;
    const stateNow = review.statesOf(sessionID, key);
    // A listed path that changed again after the task (#286): marked, Accept asks first.
    const again = this.changedAgain(sessionID, key);
    const result: ViewTaskResult = {
      from: task.from,
      state: view?.state ?? 'loading',
      files: (view?.files ?? []).map((file, index) => {
        const now = stateNow(file.path);
        const marked = again(file.path);
        const row =
          file.state === now && !marked
            ? file
            : { ...file, state: now, ...(marked ? { changedAgain: true as const } : {}) };
        if (!row.binary || row.size !== undefined || row.kind === 'deleted') return row;
        if (!showAll && index >= SHOWN_CHANGES) return row;
        const bytes = size(row.path);
        return bytes === undefined ? row : { ...row, size: bytes };
      }),
      unresolved: 0,
    };
    if (task.to !== undefined) result.to = task.to;
    if (view?.moreChanges !== undefined) result.moreChanges = view.moreChanges;
    const state = stateNow;
    const all = review.cachedChanges(sessionID, key)?.changes;
    const listed = new Set((all ?? result.files).map((change) => change.path));
    const unlisted: ViewUnlistedChange[] = [];
    let more = 0;
    for (const path of this.unlisted(sessionID, key)) {
      if (listed.has(path)) continue;
      if (result.files.length + unlisted.length >= MAX_VIEW_CHANGES) more++;
      else unlisted.push({ path, state: state(path) });
    }
    if (unlisted.length > 0) result.unlisted = unlisted;
    if (more > 0) result.moreChanges = (result.moreChanges ?? 0) + more;
    let unresolved = more;
    let changedAgain = 0;
    for (const change of all ?? result.files) {
      if (state(change.path) === 'unreviewed') unresolved++;
      // Only rows still open (review 1, M2): Accept anyway or Discard resolves the mark.
      if (state(change.path) === 'unreviewed' && again(change.path)) changedAgain++;
    }
    for (const row of unlisted) if (row.state === 'unreviewed') unresolved++;
    result.unresolved = unresolved;
    if (changedAgain > 0) result.changedAgain = changedAgain;
    if (this.reverted(sessionID, task.from)) result.reverted = true;
    return result;
  }

  // Accept all and Discard all (SPEC-CHG-10, FR-CHG-11)

  /** Accept all: every file of the task not reviewed yet, in one burst (one metadata write). */
  async acceptAll(sessionID: string, from: string, to?: string): Promise<void> {
    const { actions } = this.deps;
    if (!actions || !this.known(sessionID, from, to) || this.reverted(sessionID, from)) return;
    const key = rangeKey(from, to);
    const list = await this.deps.review.listed(sessionID, key);
    if (!list) return;
    const state = this.deps.review.statesOf(sessionID, key);
    // A listed path that changed again after the task is never accepted here (#286): no diff of
    // the task shows its later change; its row's Accept asks first.
    const again = this.changedAgain(sessionID, key);
    const listedPaths = new Set(list.map((change) => change.path));
    const open = list.map((change) => change.path).filter((path) => state(path) === 'unreviewed');
    const skipped = open.filter((path) => again(path));
    const paths = [
      ...open.filter((path) => !again(path)),
      ...[...this.unlisted(sessionID, key)].filter(
        (path) => !listedPaths.has(path) && state(path) === 'unreviewed',
      ),
    ];
    if (paths.length === 0 && skipped.length === 0) return;
    this.deps.log.debug(
      `Accept all in session ${sessionID}: ${String(paths.length)} files, ${String(skipped.length)} changed again`,
    );
    if (paths.length > 0) {
      await actions.accept(
        sessionID,
        paths.map((path) => ({ turn: key, path })),
      );
    }
    if (skipped.length > 0) {
      const { t } = this.deps;
      const language = this.deps.language ?? 'en';
      // Formatted like the note's count (review 1, nit): 1,000 in English, 1.000 in German; a
      // language `Intl` rejects gives the number as the default language writes it (#295).
      const count = exact(skipped.length, language);
      this.deps.info?.(
        plural(
          skipped.length,
          {
            one: t(
              'Accept all skipped {0} file that changed again after this task. Accept it on its row.',
              count,
            ),
            other: t(
              'Accept all skipped {0} files that changed again after this task. Accept each on its row.',
              count,
            ),
          },
          language,
        ),
      );
    }
  }

  /**
   * Discard all: a modal names the count first (decision 7 of #16): the files it tries, and those
   * Revert must restore (binary, no content before), which it does not try (review 1, M3); then the
   * tried ones in one burst, where those that conflict or have unsaved changes are skipped, not
   * asked about one by one. A task a staged revert took back offers no review.
   */
  async discardAll(sessionID: string, from: string, to?: string): Promise<void> {
    const { actions, confirm, t } = this.deps;
    if (!actions || !confirm || !this.known(sessionID, from, to)) return;
    if (this.reverted(sessionID, from)) return;
    if (this.deps.treeBusy?.(sessionID) === true) {
      this.deps.info?.(t('Stop the agent first to discard.'));
      return;
    }
    const key = rangeKey(from, to);
    const list = await this.deps.review.wholeChanges(sessionID, key);
    if (!list) return;
    const state = this.deps.review.statesOf(sessionID, key);
    const open = list.filter((change) => state(change.path) !== 'discarded');
    const skipped = open
      .filter((change) => change.binary || change.noBefore === true)
      .map((change) => change.path);
    const tried = open.filter((change) => !change.binary && change.noBefore !== true);
    if (open.length === 0) return;
    if (tried.length === 0) {
      this.deps.info?.(
        t('No file of this task can be discarded on its own. Use Revert to before this message.'),
      );
      return;
    }
    const language = this.deps.language ?? 'en';
    const detail = [
      t(
        'Each file goes back to its content before the task. Files that changed since or have unsaved changes are skipped.',
      ),
    ];
    if (skipped.length > 0) {
      detail.push(
        plural(
          skipped.length,
          {
            one: t(
              '{0} more file needs Revert to before this message and is not discarded.',
              skipped.length,
            ),
            other: t(
              '{0} more files need Revert to before this message and are not discarded.',
              skipped.length,
            ),
          },
          language,
        ),
      );
    }
    const go = await confirm(
      plural(
        tried.length,
        {
          one: t('Discard the changes to {0} file of this task?', tried.length),
          other: t('Discard the changes to {0} files of this task?', tried.length),
        },
        language,
      ),
      detail.join(' '),
      t('Discard All'),
    );
    if (!go) return;
    this.deps.log.debug(
      `Discard all in session ${sessionID}: ${String(tried.length)} files, ${String(skipped.length)} skipped`,
    );
    await actions.discard(
      sessionID,
      tried.map((change) => ({ turn: key, path: change.path })),
      { batch: { skipped } },
    );
  }

  /** A task the session has: recorded with this `to`. */
  private known(sessionID: string, from: string, to?: string): boolean {
    return this.tasksOf(sessionID).some((task) => task.from === from && task.to === to);
  }

  // The flag (SPEC-CHG-06)

  /**
   * The write a states write is about to send (ReviewStates.finish): every task of the session
   * whose combined set the cache holds and whose last file it resolves gets `done` in the same
   * write. Undefined if none.
   */
  finish(sessionID: string, metadata: Json): Json | undefined {
    const review = reviewOf(metadata, this.now());
    const done = new Map<string, TaskPatch>();
    for (const [from, stored] of Object.entries(review.tasks)) {
      if (taskDone(review, stored)) continue;
      const record = recordOf(from, stored);
      if (this.resolved(sessionID, record, review) !== true) continue;
      done.set(from, { ...patchOf(record), done: true });
    }
    return done.size === 0 ? undefined : withStates(metadata, new Map(), this.now(), done);
  }

  /** Looks at every root's flag again (the default review mode changed). */
  refreshAll(): void {
    this.later(...this.roots());
  }

  /**
   * Sets or clears the root's `review` flag: in "Per task" while a task of it is open. A task whose
   * set is known to be resolved gets `done` written. Deferred unless `now` (task end).
   */
  private refresh(rootID: string, now = false): void {
    if (!now) {
      this.later(rootID);
      return;
    }
    const { store } = this.deps;
    const root = store.session(rootID);
    if (!root || root.parentID !== undefined) return;
    const want = this.deps.mode(rootID) === 'perTask' && this.open(rootID);
    if (store.hasFlag(rootID, 'review') !== want) {
      store.setFlag(rootID, 'review', want);
      this.emit(rootID);
    }
  }

  /** Whether a task of the root waits for review; writes `done` for those found resolved. */
  private open(rootID: string): boolean {
    const review = this.reviewOf(rootID);
    // A task end that set the flag and waits for the names of its turns (review 2, R2-1).
    let open = this.pending.get(rootID)?.some((task) => task.waits) === true;
    for (const task of this.tasksOf(rootID)) if (this.taskOpen(rootID, task, review)) open = true;
    return open;
  }

  /** Whether one task of the root waits for review; writes `done` if it is found resolved. */
  private taskOpen(rootID: string, task: TaskRecord, review: StoredReview): boolean {
    const stored = review.tasks[task.from];
    if (task.done || (stored && taskDone(review, stored))) return false;
    if (
      stored === undefined &&
      review.acceptedBefore !== undefined &&
      task.at <= review.acceptedBefore
    )
      return false;
    if (this.reverted(rootID, task.from)) return false;
    if (this.resolved(rootID, task, review) === true) {
      this.writeDone(rootID, task);
      return false;
    }
    return true;
  }

  /**
   * Whether every file of the task is resolved, as far as the cache knows its set: undefined if it
   * does not hold it (no diff read for the flag).
   */
  private resolved(sessionID: string, task: TaskRecord, review: StoredReview): boolean | undefined {
    const key = rangeKey(task.from, task.to);
    const changes = this.deps.review.cachedChanges(sessionID, key);
    if (
      !changes ||
      changes.reading ||
      (changes.state !== 'ready' && changes.state !== 'snapshotsOff')
    ) {
      return undefined;
    }
    const state = this.deps.review.statesOf(sessionID, key, review);
    for (const change of changes.changes) if (state(change.path) === 'unreviewed') return false;
    for (const path of this.unlisted(sessionID, key))
      if (state(path) === 'unreviewed') return false;
    return true;
  }

  private writeDone(rootID: string, task: TaskRecord): void {
    const id = `${rootID}\u0000${task.from}`;
    if (this.finishing.has(id)) return;
    this.finishing.add(id);
    void this.deps.states
      .setTasks(rootID, new Map([[task.from, { ...patchOf(task), done: true }]]))
      .catch((error: unknown) => {
        this.deps.log.warn(
          `Could not save a task result of session ${rootID}: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => this.finishing.delete(id));
  }

  /** A staged revert took the task's first turn back (SPEC-CHG-07). */
  private reverted(sessionID: string, from: string): boolean {
    const boundary = this.deps.store.session(sessionID)?.revert?.messageID;
    return boundary !== undefined && !isBefore(from, boundary);
  }

  private later(...rootIDs: string[]): void {
    if (this.disposed) return;
    const first = this.due.size === 0;
    for (const id of rootIDs) this.due.add(id);
    if (!first || this.due.size === 0) return;
    this.defer(() => {
      const ids = [...this.due];
      this.due.clear();
      if (this.disposed) return;
      for (const id of ids) {
        this.retry(id);
        this.refresh(id, true);
        // New metadata may hold states another window set (review 2, R2-3): the results shown
        // from the rows last seen hear of it, as the manager tells only of the sets it holds.
        const metadata = this.deps.store.session(id)?.metadata;
        if (this.metadataSeen.get(id) !== metadata) {
          this.metadataSeen.set(id, metadata);
          for (const key of this.seenKeys(id)) this.emit(id, key);
        }
        // The listeners hear only of a change of the tasks or the flag (review 1, I2): a read or a
        // state of one task tells that task's result alone (`reviewChanged`).
        const now = this.told.get(id);
        const next = this.signature(id);
        if (now === next) continue;
        this.told.set(id, next);
        this.emit(id);
      }
    });
  }

  /** What the task results of a root show besides their rows: the tasks, the flag, a revert. */
  private signature(rootID: string): string {
    const tasks = this.tasksOf(rootID)
      .map(
        (task) =>
          `${task.from}\u0001${task.to ?? ''}\u0001${String(task.at)}\u0001${task.done ? 1 : 0}`,
      )
      .join('\u0000');
    const revert = this.deps.store.session(rootID)?.revert?.messageID ?? '';
    return `${this.deps.store.hasFlag(rootID, 'review') ? 1 : 0}\u0002${revert}\u0002${tasks}`;
  }

  /**
   * The manager read a turn or set its states: the task results whose turns hold it show anew (only
   * those), and the flag is looked at again.
   */
  private reviewChanged(sessionID: string, turn: string): void {
    if (this.disposed) return;
    const { turn: first, to: last } = splitRange(turn);
    for (const task of this.tasksOf(sessionID)) {
      const inside =
        task.to === undefined
          ? first === task.from && last === undefined
          : last === undefined
            ? !isBefore(first, task.from) && !isBefore(task.to, first)
            : first === task.from && last === task.to;
      if (!inside) continue;
      const key = rangeKey(task.from, task.to);
      // The rows a result shows keep up with each read while the cache holds them: a re-send after
      // the cache let them go shows these, not the view of the first show (review 2, R2-2).
      const seen = `${sessionID}\u0000${key}`;
      const read = this.seen.has(seen) ? this.deps.review.peekChanges(sessionID, key) : undefined;
      if (read) this.seen.set(seen, read);
      this.emit(sessionID, key);
    }
    this.later(sessionID);
  }

  /** The rows' keys of the root's task results seen (`view`). */
  private seenKeys(sessionID: string): string[] {
    const prefix = `${sessionID}\u0000`;
    return [...this.seen.keys()]
      .filter((seen) => seen.startsWith(prefix))
      .map((seen) => seen.slice(prefix.length));
  }

  /** A chat editor of the session closed: the rows its task results showed go (review 2). */
  forget(sessionID: string): void {
    for (const key of this.seenKeys(sessionID)) this.seen.delete(`${sessionID}\u0000${key}`);
  }

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    for (const commit of change.committed) this.committed(commit);
    if (change.reset) {
      this.later(...this.roots());
      return;
    }
    // A task end waits for the names of its turns (M2): any change of its root may bring them.
    for (const id of change.sessionIDs) if (this.pending.has(id)) this.later(id);
    if (!change.kinds.has('sessions')) return;
    for (const id of change.sessionIDs) {
      if (!this.deps.store.session(id)) {
        this.marks.delete(id);
        this.live.delete(id);
        this.pending.delete(id);
        this.told.delete(id);
        this.metadataSeen.delete(id);
        this.forget(id);
        continue;
      }
      this.later(id);
    }
  }

  /**
   * A commit dropped the messages from `to` on: the records of tasks from there on go. A task whose
   * range the boundary cuts keeps its turns before it (review 1, I1): its last user turn before the
   * boundary becomes its `to`, or it has none left after `from`; the turns a subagent's result
   * started after it are gone with the commit. Those between the new last user turn and the
   * boundary now follow it, and mark it (#316).
   */
  private committed(commit: CommittedRevert): void {
    const { sessionID, to } = commit;
    const patches = new Map<string, TaskPatch>();
    const touched: string[] = [];
    const live = this.live.get(sessionID);
    const users = this.deps.store
      .reviewTurns(sessionID)
      .filter((turn) => turn.synthetic !== true && !isUnnamed(turn.id) && isBefore(turn.id, to));
    for (const task of this.tasksOf(sessionID)) {
      if (!isBefore(task.from, to)) {
        patches.set(task.from, null);
        live?.delete(task.from);
        this.seen.delete(`${sessionID}\u0000${rangeKey(task.from, task.to)}`);
        continue;
      }
      if (task.to === undefined || isBefore(task.to, to)) {
        // The boundary is after the task's last user turn, so it may cut the result turns after it.
        const lastUser = task.to ?? task.from;
        const shrunk = this.shrinkLater(sessionID, task, {
          // No user turn of the index between the task's last one and the boundary: the commit cut
          // this task's result turns, if any (IDs ascend), not those of an earlier task only.
          cut: !users.some((turn) => isBefore(lastUser, turn.id)),
          // The boundary is a step of that user turn: every later turn is gone, whatever the index.
          all: commit.known === true && commit.holder === lastUser,
        });
        if (shrunk === undefined) continue;
        touched.push(rangeKey(task.from, task.to));
        if (shrunk !== null) patches.set(task.from, shrunk);
        continue;
      }
      // Its rows' key changes with its `to`: the rows seen under the old one go (review 2).
      this.seen.delete(`${sessionID}\u0000${rangeKey(task.from, task.to)}`);
      const last = users.filter((turn) => isBefore(task.from, turn.id)).at(-1)?.id;
      // The result turns between the new last user turn and the boundary (#316): they follow the
      // task's last user turn now, so their paths mark it (over-mark, never under-mark).
      const turns = this.deps.store.reviewTurns(sessionID);
      const at = turns.findIndex((turn) => turn.id === (last ?? task.from));
      const left = laterAfter(at < 0 ? [] : resultTurns(turns, at));
      // Proven as for `shrinkLater`: the index has that turn, no gap since it, no unnamed turn
      // after it. Otherwise a result turn may be one the index does not name: `true`.
      const proven =
        at >= 0 &&
        turns[at]?.gapAfter !== true &&
        !turns.slice(at + 1).some((turn) => isUnnamed(turn.id));
      const unknown = left.laterUnknown || !proven;
      const patch: Exclude<TaskPatch, null> = { at: task.at };
      if (last !== undefined) patch.to = last;
      if (task.done) patch.done = true;
      const again = unknown ? true : normalAgain(left.later);
      if (again !== undefined) patch.again = again;
      patches.set(task.from, patch);
      const seen = live?.get(task.from);
      if (seen) {
        const kept: LiveTask = { from: seen.from, at: seen.at, unlisted: left.unlisted };
        if (left.later.size > 0) kept.later = left.later;
        if (unknown) kept.laterUnknown = true;
        if (last !== undefined) kept.to = last;
        if (seen.done) kept.done = true;
        live?.set(task.from, kept);
      }
    }
    for (const key of touched) this.emit(sessionID, key);
    if (patches.size === 0 && touched.length === 0) return;
    if (patches.size > 0) {
      void this.deps.states.setTasks(sessionID, patches).catch(() => undefined);
    }
    this.later(sessionID);
  }

  /**
   * A commit after the task's last user turn (#295): the result turns after it that the commit
   * took away no longer mark paths. Over-mark, never under-mark:
   * - This window's own task (`later`, `laterUnknown`, `unlisted`, from its index) shrinks to what
   *   the turns left in the index name, unless an unnamed turn comes after the last user turn (its
   *   place is not known) or the index has no such user turn.
   * - The record's `again` (another window may know more than this index) is written only where
   *   it is proven: every later turn is gone (`all`: the boundary is a step of the last user
   *   turn), or the commit cut this task (`cut`) and the index has had no gap since its last user
   *   turn (`IndexedTurn.gapAfter`: a resync). Then it shrinks to what the turns left name (a
   *   `true` is computed again); with `again: []` for none. Otherwise the record stays.
   * Undefined if nothing changed; else null (this window's task changed, the record did not) or
   * the record to write.
   */
  private shrinkLater(
    sessionID: string,
    task: TaskRecord,
    commit: { cut: boolean; all: boolean },
  ): Exclude<TaskPatch, null> | null | undefined {
    const turns = this.deps.store.reviewTurns(sessionID);
    const at = turns.findIndex((turn) => turn.id === (task.to ?? task.from));
    if (at < 0) return undefined;
    // A turn whose user message the index did not see may be one of the task's result turns.
    if (turns.slice(at + 1).some((turn) => isUnnamed(turn.id))) return undefined;
    const left = laterAfter(resultTurns(turns, at));
    let touched = false;
    const live = this.live.get(sessionID);
    const seen = live?.get(task.from);
    const mine = seen !== undefined && seen.to === task.to ? seen : undefined;
    if (mine !== undefined) {
      // `left` covers every result turn up to the next user turn, also one that ended after the
      // task's end: it can over-show unlisted rows of such a result, never under-mark.
      const kept: LiveTask = { from: mine.from, at: mine.at, unlisted: left.unlisted };
      const later = new Set([...(mine.later ?? [])].filter((path) => left.later.has(path)));
      if (later.size > 0) kept.later = later;
      if (mine.laterUnknown === true && left.laterUnknown) kept.laterUnknown = true;
      if (mine.to !== undefined) kept.to = mine.to;
      if (mine.done) kept.done = true;
      touched =
        !sameSet(kept.unlisted, mine.unlisted) ||
        later.size !== (mine.later?.size ?? 0) ||
        kept.laterUnknown !== mine.laterUnknown;
      if (touched) live?.set(task.from, kept);
    }
    const proven = commit.all || (commit.cut && turns[at]?.gapAfter !== true);
    const stored = this.reviewOf(sessionID).tasks[task.from];
    const was = stored !== undefined && stored.to === task.to ? stored.again : undefined;
    // What this window and the record know now, before the commit.
    const known = joinAgain(was, mine === undefined ? undefined : againRecord(mine));
    if (!proven || known === undefined) return touched ? null : undefined;
    // `true` is computed again from the turns left; a list keeps what they still name (it stays
    // as it is if one of them changed more than the index keeps).
    const next = commit.all
      ? undefined
      : known === true
        ? left.laterUnknown
          ? true
          : normalAgain(left.later)
        : left.laterUnknown
          ? known
          : normalAgain(known.filter((path) => left.later.has(path)));
    // Against the record, not against what this window knows: a path the record lacks and the
    // index confirms is written back.
    if (sameAgain(next, was)) return touched ? null : undefined;
    const patch: Exclude<TaskPatch, null> = { at: task.at, again: next ?? [] };
    if (task.to !== undefined) patch.to = task.to;
    if (task.done) patch.done = true;
    return patch;
  }

  /** The roots with a record, a task seen, or the flag. */
  private roots(): string[] {
    const { store } = this.deps;
    return store
      .sessions()
      .filter(
        (session) =>
          session.parentID === undefined &&
          (this.live.has(session.id) ||
            store.hasFlag(session.id, 'review') ||
            Object.keys(this.reviewOf(session.id).tasks).length > 0),
      )
      .map((session) => session.id);
  }

  private reviewOf(sessionID: string): StoredReview {
    const metadata = this.deps.store.session(sessionID)?.metadata ?? {};
    let review = this.reviews.get(metadata);
    if (!review) {
      review = reviewOf(metadata, this.now());
      this.reviews.set(metadata, review);
    }
    return review;
  }

  /** Tells the listeners: of a root's tasks, or (`key`) of one task's rows. */
  private emit(sessionID: string, key?: string): void {
    for (const listener of [...this.listeners]) listener(sessionID, key);
  }
}

const recordOf = (from: string, stored: StoredTask): TaskRecord => {
  const record: TaskRecord = { from, at: stored.at };
  if (stored.to !== undefined) record.to = stored.to;
  if (stored.done) record.done = true;
  // A raw `again` this version cannot read (#295) is not named again: a write keeps it as it came.
  if (stored.again !== undefined && stored.otherAgain === undefined) record.again = stored.again;
  return record;
};

/**
 * The patch that writes `task` again (a `done` write): it joins the `again` of the record
 * (`mergeAgain`, #295), so a stale one never takes back what another window named.
 */
const patchOf = (task: TaskRecord): Exclude<TaskPatch, null> => {
  const patch: Exclude<TaskPatch, null> = { at: task.at, mergeAgain: true };
  if (task.to !== undefined) patch.to = task.to;
  if (task.again !== undefined) patch.again = task.again;
  return patch;
};

/** Whether a path changed again after the task (#286): never for no task. */
const laterOf =
  (task: LiveTask | undefined) =>
  (path: string): boolean =>
    task !== undefined && (task.laterUnknown === true || task.later?.has(path) === true);

/**
 * A task's `again` for its record (#286, review 1, I1): the paths that changed again after it, or
 * `true` past `MAX_AGAIN_PATHS` or when not all are known.
 */
const againRecord = (task: LiveTask): true | readonly string[] | undefined => {
  if (task.laterUnknown === true) return true;
  return task.later === undefined ? undefined : normalAgain(task.later);
};

/** The result turns right after the turn `at`, up to the next turn that is not one. */
function resultTurns(turns: readonly IndexedTurn[], at: number): IndexedTurn[] {
  const after = turns.slice(at + 1);
  const end = after.findIndex((turn) => turn.synthetic !== true);
  return end >= 0 ? after.slice(0, end) : after;
}

/**
 * The root turns a subagent's result started after a task's last user turn (`turns` after it):
 * their paths as the task's `unlisted` rows, the paths they changed (`later`, #286; bounded: past
 * `MAX_INDEXED_PATHS` every listed path counts) and whether one changed more than the index keeps.
 */
function laterAfter(turns: readonly IndexedTurn[]): {
  unlisted: Set<string>;
  later: Set<string>;
  laterUnknown: boolean;
} {
  const unlisted = new Set<string>();
  const later = new Set<string>();
  let laterUnknown = false;
  for (const turn of turns) {
    if (turn.synthetic !== true) continue;
    if (turn.more > 0) laterUnknown = true;
    for (const path of turn.paths) {
      // Bounded (review 1, M1): past the cap, every listed path counts as changed again.
      if (later.size < MAX_INDEXED_PATHS) later.add(path);
      else if (!later.has(path)) laterUnknown = true;
      if (unlisted.size < MAX_VIEW_CHANGES) unlisted.add(path);
    }
  }
  return { unlisted, later, laterUnknown };
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((path) => b.has(path));
