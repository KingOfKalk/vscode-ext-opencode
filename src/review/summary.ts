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
//   (`unlisted`: Accept and Open file only).
// - Kept across reloads and windows (states.ts): `vscodeExt.review.tasks = {[from]: {to?, at,
//   done?}}`, written at task end in both review modes, `done` with the write that resolves the
//   last file (`finish`). At most `MAX_REVIEW_TASKS` per session.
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
  rangeKey,
  splitRange,
  type ViewChange,
  type ViewTaskResult,
  type ViewUnlistedChange,
} from '../chat/protocol';
import { plural } from '../plural';
import type { ReviewMode } from '../permissions/modes';
import { type HistoryTurn, type Message, type SessionRecord, turnsOf } from '../store/model';
import { type Flag, type IndexedTurn, isBefore, isUnnamed, type StoreChange } from '../store/state';
import type { Change, TaskLookup, TurnChanges } from './manager';
import {
  MAX_REVIEW_TASKS,
  type ReviewState,
  reviewOf,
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
  viewChanges(
    sessionID: string,
    turn: string,
  ): { state: ViewTaskResult['state']; files: ViewChange[]; moreChanges?: number } | undefined;
  /** The task's list after a read (whole files read, so that `noBefore` is known). */
  wholeChanges(sessionID: string, turn: string): Promise<readonly Change[] | undefined>;
  /** The task's list after a read (compact is enough). */
  listed(sessionID: string, turn: string): Promise<readonly Change[] | undefined>;
  nameNow(sessionID: string): Promise<void>;
  onDidChange(listener: (sessionID: string, turn: string) => void): { dispose(): void };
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
}

/** A task as the summary knows it: its record, or one this window wrote and not yet read back. */
export interface TaskRecord {
  from: string;
  to?: string;
  at: number;
  done?: true;
}

/** Where a task's result shows: the last assistant message of its turns in the history. */
export interface TaskPlacement {
  task: TaskRecord;
  /** The rows' key (`rangeKey`). */
  key: string;
}

const NO_PATHS: ReadonlySet<string> = new Set();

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
  private readonly listeners = new Set<(sessionID: string) => void>();
  private readonly subscriptions: { dispose(): void }[];
  private readonly now: () => number;
  private readonly defer: (run: () => void) => void;
  private disposed = false;

  constructor(private readonly deps: SummaryDeps) {
    this.now = deps.now ?? Date.now;
    this.defer = deps.defer ?? queueMicrotask;
    this.subscriptions = [
      deps.store.onDidChange((change) => this.storeChanged(change)),
      deps.review.onDidChange((sessionID) => this.later(sessionID)),
    ];
    // After a reload the flags come from the records (no diff read).
    this.later(...this.roots());
  }

  dispose(): void {
    this.disposed = true;
    for (const subscription of this.subscriptions) subscription.dispose();
    this.listeners.clear();
  }

  /** Called with a session whose task results changed (a record, a flag, a read). */
  onDidChange(listener: (sessionID: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  // The task end (SPEC-SUB-04, SPEC-CHG-10)

  /**
   * A task of `rootID` ended (the task-end detector, before it decides "finished"): its record is
   * written, its combined set read, and in "Per task" the flag set at once when the index names a
   * path in its turns. `taskStart` is the execution start the task began with.
   */
  ended(rootID: string, taskStart: number): void {
    if (this.disposed) return;
    const root = this.deps.store.session(rootID);
    if (!root || root.parentID !== undefined) return;
    const mark = this.marks.get(rootID);
    const since = mark ?? (taskStart > 0 ? taskStart - TASK_START_SLACK_MS : -Infinity);
    const turns = this.deps.store
      .reviewTurns(rootID)
      .filter((turn) => (mark === undefined ? turn.at >= since : turn.at > since));
    if (turns.length === 0) return;
    const window = {
      lo: Math.min(...turns.map((turn) => turn.at)),
      hi: Math.max(...turns.map((turn) => turn.at)),
    };
    this.marks.set(rootID, Math.max(mark ?? -Infinity, window.hi));
    const paths = turns.some((turn) => turn.paths.size > 0 || turn.more > 0);
    if (turns.some((turn) => isUnnamed(turn.id))) {
      // The flag first (the notifier decides right after this), the record once the turns have names.
      if (
        paths &&
        this.deps.mode(rootID) === 'perTask' &&
        !this.reverted(rootID, turns[0]?.id ?? '')
      ) {
        this.announce(rootID, () => this.deps.store.setFlag(rootID, 'review', true));
      }
      void this.deps.review.nameNow(rootID).then(
        () => this.record(rootID, window),
        () => this.record(rootID, window),
      );
      return;
    }
    this.record(rootID, window);
  }

  /** The task of the root's index turns in the window: its record, the read, the flag. */
  private record(rootID: string, window: { lo: number; hi: number }): void {
    if (this.disposed || !this.deps.store.session(rootID)) return;
    const turns = this.deps.store
      .reviewTurns(rootID)
      .filter((turn) => turn.at >= window.lo && turn.at <= window.hi && !isUnnamed(turn.id));
    const user = turns.filter((turn) => turn.synthetic !== true);
    const first = user[0];
    const last = user.at(-1);
    if (!first || !last) {
      this.refresh(rootID);
      return;
    }
    const to = last.id === first.id ? undefined : last.id;
    // Root turns a subagent's result started after the last user turn: no diff of the task names
    // them (P4), so their paths are rows of their own.
    const unlisted = new Set<string>();
    for (const turn of turns.slice(turns.indexOf(last) + 1)) {
      if (turn.synthetic !== true) continue;
      for (const path of turn.paths) {
        if (unlisted.size >= MAX_VIEW_CHANGES) break;
        unlisted.add(path);
      }
    }
    const at = this.now();
    const task: LiveTask = { from: first.id, at, unlisted };
    if (to !== undefined) task.to = to;
    this.keepLive(rootID, task);
    const named = turns.some((turn) => turn.paths.size > 0 || turn.more > 0);
    // Written in both modes; a task whose turns named no path is done at once.
    const patch: TaskPatch = { at };
    if (to !== undefined) patch.to = to;
    if (!named) patch.done = true;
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
    this.announce(rootID, () => this.refresh(rootID, true));
    this.emit(rootID);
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
      if (tasks.has(task.from)) continue;
      const record: TaskRecord = { from: task.from, at: task.at };
      if (task.to !== undefined) record.to = task.to;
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
   * Starts the read of the set if it is not in the manager's cache. `size`: the size of a binary
   * file, if known.
   */
  view(
    sessionID: string,
    placement: TaskPlacement,
    size: (path: string) => number | undefined = () => undefined,
  ): ViewTaskResult {
    const { task, key } = placement;
    const { review } = this.deps;
    const view = review.viewChanges(sessionID, key);
    const result: ViewTaskResult = {
      from: task.from,
      state: view?.state ?? 'loading',
      files: (view?.files ?? []).map((file) => {
        if (!file.binary || file.size !== undefined || file.kind === 'deleted') return file;
        const bytes = size(file.path);
        return bytes === undefined ? file : { ...file, size: bytes };
      }),
      unresolved: 0,
    };
    if (task.to !== undefined) result.to = task.to;
    if (view?.moreChanges !== undefined) result.moreChanges = view.moreChanges;
    const state = review.statesOf(sessionID, key);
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
    for (const change of all ?? result.files) if (state(change.path) === 'unreviewed') unresolved++;
    for (const row of unlisted) if (row.state === 'unreviewed') unresolved++;
    result.unresolved = unresolved;
    if (this.reverted(sessionID, task.from)) result.reverted = true;
    return result;
  }

  // Accept all and Discard all (SPEC-CHG-10, FR-CHG-11)

  /** Accept all: every file of the task not reviewed yet, in one burst (one metadata write). */
  async acceptAll(sessionID: string, from: string, to?: string): Promise<void> {
    const { actions } = this.deps;
    if (!actions || !this.known(sessionID, from, to)) return;
    const key = rangeKey(from, to);
    const list = await this.deps.review.listed(sessionID, key);
    if (!list) return;
    const state = this.deps.review.statesOf(sessionID, key);
    const paths = [
      ...list.map((change) => change.path),
      ...[...this.unlisted(sessionID, key)].filter(
        (path) => !list.some((change) => change.path === path),
      ),
    ].filter((path) => state(path) === 'unreviewed');
    if (paths.length === 0) return;
    this.deps.log.debug(`Accept all in session ${sessionID}: ${String(paths.length)} files`);
    await actions.accept(
      sessionID,
      paths.map((path) => ({ turn: key, path })),
    );
  }

  /**
   * Discard all: a modal names the count first (decision 7 of #16); then every file of the task that
   * is not discarded, in one burst: files Revert must restore (binary, no content before) are not
   * tried, and those that conflict or have unsaved changes are skipped, not asked about one by one.
   */
  async discardAll(sessionID: string, from: string, to?: string): Promise<void> {
    const { actions, confirm, t } = this.deps;
    if (!actions || !confirm || !this.known(sessionID, from, to)) return;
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
    const language = this.deps.language ?? 'en';
    const go = await confirm(
      plural(
        open.length,
        {
          one: t('Discard the changes to {0} file of this task?', open.length),
          other: t('Discard the changes to {0} files of this task?', open.length),
        },
        language,
      ),
      t(
        'Each file goes back to its content before the task. Files that changed since, have unsaved changes or need Revert to before this message are skipped.',
      ),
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
    let open = false;
    for (const task of this.tasksOf(rootID)) {
      const stored = review.tasks[task.from];
      if (task.done || (stored && taskDone(review, stored))) continue;
      if (
        stored === undefined &&
        review.acceptedBefore !== undefined &&
        task.at <= review.acceptedBefore
      ) {
        continue;
      }
      if (this.reverted(rootID, task.from)) continue;
      const resolved = this.resolved(rootID, task, review);
      if (resolved === true) {
        this.writeDone(rootID, task);
        continue;
      }
      open = true;
    }
    return open;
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
        this.refresh(id, true);
        this.emit(id);
      }
    });
  }

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    for (const commit of change.committed) this.committed(commit.sessionID, commit.to);
    if (change.reset) {
      this.later(...this.roots());
      return;
    }
    if (!change.kinds.has('sessions')) return;
    for (const id of change.sessionIDs) {
      if (!this.deps.store.session(id)) {
        this.marks.delete(id);
        this.live.delete(id);
        continue;
      }
      this.later(id);
    }
  }

  /** A commit dropped the messages from `to` on: the records of tasks from there on go. */
  private committed(sessionID: string, to: string): void {
    const gone = new Map<string, TaskPatch>();
    for (const task of this.tasksOf(sessionID))
      if (!isBefore(task.from, to)) gone.set(task.from, null);
    const live = this.live.get(sessionID);
    for (const from of gone.keys()) live?.delete(from);
    if (gone.size === 0) return;
    void this.deps.states.setTasks(sessionID, gone).catch(() => undefined);
    this.later(sessionID);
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

  private emit(sessionID: string): void {
    for (const listener of [...this.listeners]) listener(sessionID);
  }
}

const recordOf = (from: string, stored: StoredTask): TaskRecord => {
  const record: TaskRecord = { from, at: stored.at };
  if (stored.to !== undefined) record.to = stored.to;
  if (stored.done) record.done = true;
  return record;
};

const patchOf = (task: TaskRecord): Exclude<TaskPatch, null> => {
  const patch: Exclude<TaskPatch, null> = { at: task.at };
  if (task.to !== undefined) patch.to = task.to;
  return patch;
};
