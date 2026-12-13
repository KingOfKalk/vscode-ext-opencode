// The review manager (SPEC-CHG-01, -02 data; FR-CHG-01, -18): what the agent changed, per session
// and turn, read from OpenCode's turn diff (`GET /api/session/{sessionID}/diff`).
//
// - A turn is named by the ID of the user message that started it (`from` of the diff). The store's
//   review index (F5) says which turns of which sessions changed files (ended and stopped steps);
//   for a session with a chat editor its history says it too (`turnsOf`). A synthetic turn (a
//   subagent's result) has no diff: `unavailable` (`probes-review` P4).
// - While a turn runs, every step with files reads its diff with 3 lines of context, at most one
//   read per session every 250 ms (a burst of steps is one read, or two if steps come while it
//   runs). When the turn ends it reads it once more, and once the whole files (no `context`, one
//   hunk per file). Eagerly only for root sessions and sessions with a chat editor; any other turn
//   is read when asked for (`changes`), and an unnamed turn is named for every session. A turn that
//   ended and has both reads is final: snapshots do not change, so nothing reads it again, unless a
//   revert is committed inside it. A compact read of a turn that is not final drops its whole
//   files, so nothing in the list is older than the list.
// - Once a session is idle, every cached turn of it that is not final is read again (a turn a
//   resync closed, a turn asked for while it ran). A failed read, a whole read that failed after a
//   good compact one (also at idle, X1 of #228), and the naming of an unnamed turn are tried again
//   after `RETRY_AFTER_MS`, never in a loop with a view that asks on every change.
// - An unnamed turn is named from the latest page of the history: by one of its steps, else (the
//   newest, unless a resync closed it) as the newest turn that has not ended. A turn a resync
//   closed is set apart from the next step's turn and merged only by its steps (X3 of #228); an
//   unnamed turn that ended is named once more after the throttle (X2 of #228).
// - The cache is bounded: at most `MAX_CACHED_TURNS` turns and `MAX_CACHED_CHARS` characters of
//   patches, the least recently used go first (their reads are aborted) and are read again when
//   asked for, also by a diff query or review states. The list of a turn is built once per read.
//   At most `MAX_CONCURRENT_READS` reads run at once; a turn being read stays until its read ends,
//   which evicts again. The turn whose read ended last stays too, even if it alone is past the
//   bound: the change its read emits shows it again, which must not read it again (#273); it goes
//   once the next read ends.
// - A resync reads again what is not final; a deleted session, a committed revert (the turns from
//   its boundary on, by ID order for those the index does not have; `probes-review` P7) or the cap
//   takes its cache along.
// - No snapshots (no Git, `snapshots: false`): the diff is `[]` and the steps have no snapshot:
//   `snapshotsOff` (F4, P5).
// - Kinds per change (FR-CHG-18): OpenCode's sign of a binary file is an empty patch with 0/0
//   counts, in the compact read; a whole-file patch without a hunk, while the counts or the compact
//   patch show lines, is past the 10 MB cap of one call (`truncated`: no "before" side, the compact
//   patch stands in); a file larger than `opencode.diff.maxTextSizeKB` gets no text diff
//   (`tooLarge`).
// - The webview asks for a diff by `(sessionID, turn, path)`; the manager answers only for a change
//   it lists, after reading the turn if its list is not in the cache, from the patches OpenCode
//   sent: no path of the webview is ever read. The native diff editor (documents.ts, SPEC-CHG-04)
//   asks for a change's patches uncut (`patches`) by the same rule, with the whole files read.
// - Review states (decision 5 of #16) live in the session's metadata (states.ts).
// - A task of several user turns (SPEC-CHG-10, #235) is one more kind of entry: the range from its
//   first to its last user turn, keyed by `rangeKey(from, to)` and read as one diff
//   (`GET …/diff?from&to`), compact and then whole, in the same cache. Only a range the task
//   summary recorded (`tasks.has`) is known. A task row's state is set in every turn of the range
//   that lists the path (index, cached list), under `from` only if no such turn is known, in one
//   write; it counts as resolved when its entry under `from` is set, or every such turn has one
//   (`stateOf`). Paths no diff lists (`tasks.unlisted`: root turns a subagent's result started after
//   the last user turn) take states under `from`.
// - A subagent's part of a task (#303) is an entry under the subagent's own session: its first user
//   turn in the task, or the range to its last (`tasks.has` of its session), read when the summary
//   asks for it (a few at a time, `MAX_SOURCE_READS` of summary.ts), also for a session that is
//   neither a root nor open. Its turns count as known (`tasks.knows`) after a reload too.
// Logs name session IDs and counts, never a path or a patch. No VS Code API here: the unit tests
// drive it with a real store and a fake client.
import type { DiffQuery } from '../api/client';
import { OpenCodeError } from '../api/errors';
import type { Json } from '../api/json';
import {
  type DiffMessage,
  MAX_DIFF_CHARS,
  MAX_DIFF_LINES,
  MAX_VIEW_CHANGES,
  type DiffView,
  splitRange,
  type ViewChange,
  type ViewChangeMark,
  type ViewChangesState,
  type ViewTurnChanges,
} from '../chat/protocol';
import {
  type FileDiff,
  type HistoryTurn,
  type Message,
  parseFileDiff,
  parseMessage,
  type ServerStatus,
  type SessionRecord,
  turnsOf,
} from '../store/model';
import {
  type CommittedRevert,
  type IndexedTurn,
  isBefore,
  isUnnamed,
  type StoreChange,
  UNKNOWN_TURN,
} from '../store/state';
import {
  type ReviewState,
  reviewOf,
  type ReviewStates,
  type StoredReview,
  type StoredTurn,
  stateOf,
  withAccepted,
} from './states';
import { hasBefore } from './sides';

/** Steps that end within this time are one read of the running turn (ms). */
export const COALESCE_MS = 250;
/** The lines of context of the compact diff (SPEC-CHG-03). */
export const COMPACT_CONTEXT = 3;
/** The cache keeps at most this many turns ... */
export const MAX_CACHED_TURNS = 100;
/** ... and at most this many characters of patches. */
export const MAX_CACHED_CHARS = 32 * 1024 * 1024;
/**
 * A read that failed is tried again on the next ask after this long (ms); so is a whole-file read
 * that failed after a good compact one, and the naming of an unnamed turn.
 */
export const RETRY_AFTER_MS = 5_000;
/** At most this many diff reads run at once; the others wait their turn. */
export const MAX_CONCURRENT_READS = 8;

/** `opencode.diff.maxTextSizeKB`: its default and its range (SPEC-CHG-02, FR-CHG-18). */
export const DEFAULT_MAX_TEXT_SIZE_KB = 512;
export const MIN_MAX_TEXT_SIZE_KB = 1;
export const MAX_MAX_TEXT_SIZE_KB = 10_240;

/** The size limit in bytes of a setting's value: the default for anything but a whole number in range. */
export function maxTextBytes(setting: unknown): number {
  const kb =
    typeof setting === 'number' &&
    Number.isSafeInteger(setting) &&
    setting >= MIN_MAX_TEXT_SIZE_KB &&
    setting <= MAX_MAX_TEXT_SIZE_KB
      ? setting
      : DEFAULT_MAX_TEXT_SIZE_KB;
  return kb * 1024;
}

/** One file's change in a turn. */
export interface Change {
  /** Relative to the Git root (`probes-review` P1, P5). */
  path: string;
  kind: FileDiff['status'];
  added: number;
  removed: number;
  /** OpenCode's sign of a binary file: an empty patch with 0/0 counts (P2). */
  binary: boolean;
  /** The whole-file read gave only a header (past the 10 MB cap of one diff, P2): no "before" side. */
  truncated: boolean;
  /** Bytes of the file after the change (before it, for a deleted file), once the whole file was read. */
  size?: number;
  /**
   * The whole-file read shows that the "before" side cannot be rebuilt for the native diff editor
   * (truncated, not UTF-8, past the bounds; `hasBefore` of sides.ts, SPEC-CHG-04), or does not have
   * the file (first changed after it). Never set for an added file (its "before" side is empty) or
   * a binary one (`binary` says it); in the list not before the whole files were read, in
   * `wholeChanges` also when that read failed.
   */
  noBefore?: true;
}

/** The patches of one change, uncut (`patches`): what the native diff editor shows (SPEC-CHG-04). */
export interface ChangePatches {
  change: Change;
  /** The compact read's patch of the file, if it lists it. */
  compact?: FileDiff;
  /** The whole-file read's patch of the file, if there is one. */
  whole?: FileDiff;
  /** The turn ended and both reads came: the patches do not change any more. */
  final: boolean;
}

/** What the manager knows of a turn's changes. */
export interface TurnChanges {
  sessionID: string;
  turn: string;
  state: ViewChangesState;
  /** In OpenCode's path order. */
  changes: readonly Change[];
  /** The turn ended and both reads came: nothing changes any more. */
  final: boolean;
  /** A read is on its way. */
  reading: boolean;
}

/** The answer to a diff query (`DiffMessage` without the envelope). */
export type DiffAnswer = Omit<DiffMessage, 'type' | 'protocol' | 'seq'>;

/** What the manager needs of the session store (`SessionStore` has all of it). */
export interface ReviewStore {
  session(id: string): SessionRecord | undefined;
  serverStatus(id: string): ServerStatus;
  messages(sessionID: string): readonly Message[];
  reviewTurns(sessionID: string): readonly IndexedTurn[];
  reviewTurn(sessionID: string, turnID: string): IndexedTurn | undefined;
  runningTurn(sessionID: string): IndexedTurn | undefined;
  unnamedTurns(sessionID: string): readonly IndexedTurn[];
  snapshots(sessionID: string): boolean | undefined;
  isOpen(sessionID: string): boolean;
  nameTurn(sessionID: string, turnID: string, unnamed?: string): void;
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

/** What the manager needs of the client of the running instance (`ApiClient` has both). */
export interface ReviewClient {
  sessionDiff(sessionID: string, query: DiffQuery, signal?: AbortSignal): Promise<Json[]>;
  messages(sessionID: string, signal?: AbortSignal): Promise<Json[]>;
}

export interface Timers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface ReviewDeps {
  store: ReviewStore;
  client: () => ReviewClient | undefined;
  log: { debug(message: string): void; warn(message: string): void };
  /** `opencode.diff.maxTextSizeKB` in bytes, read on every use (`maxTextBytes`). */
  maxTextBytes: () => number;
  /** Writes the review states to the session's metadata. */
  states?: Pick<ReviewStates, 'set'>;
  timers?: Timers;
  now?: () => number;
  /** The bounds of the cache (the tests make them small). */
  limits?: { turns?: number; chars?: number };
}

interface Entry {
  sessionID: string;
  turn: string;
  /** The index had the turn: when it goes from there, the entry goes too. */
  indexed: boolean;
  /** The last compact read, in OpenCode's path order. */
  compact?: FileDiff[];
  /** The last whole-file read; cleared by a later compact read of a turn that is not final. */
  whole?: Map<string, FileDiff>;
  final: boolean;
  /** Read again on the next ask (a resync, a step, the turn's end). */
  stale: boolean;
  state: ViewChangesState;
  failedAt?: number;
  chars: number;
  reading?: Promise<void>;
  /** The read of the whole files for a `whole` view while the turn runs: one at a time. */
  readingWhole?: Promise<void>;
  /** Asked again while a read ran: one more read after it. */
  again: boolean;
  /** Its list, built once per read (`turnChanges`), and by path. */
  list?: { changes: Change[]; byPath: Map<string, Change> };
  /** Aborts its reads when it goes (eviction, a drop, `dispose`). */
  abort: AbortController;
  /** Dropped (a deleted session, a committed revert, `dispose`), not just evicted: its data is void. */
  gone?: true;
  /**
   * The whole-file read failed after a good compact one: the list stays, the turn is not final,
   * and it is tried again after `RETRY_AFTER_MS` (`failedAt`).
   */
  wholeFailed?: true;
}

const keyOf = (sessionID: string, turn: string) => JSON.stringify([sessionID, turn]);

/** What the manager needs of the task summary (#235; `TaskResults` of summary.ts has both). */
export interface TaskLookup {
  /** Whether the summary recorded the task from `from` to `to` (several user turns). */
  has(sessionID: string, from: string, to: string): boolean;
  /**
   * The paths of the task with this rows' key (`rangeKey`) that no diff of it lists: root turns a
   * subagent's result started after its last user turn (the store's index). Empty for none.
   */
  unlisted(sessionID: string, key: string): ReadonlySet<string>;
  /**
   * Whether a task of the root took `turn` as the first or last user turn of the subagent session
   * `sessionID` (#303): a turn the manager knows, also without the index or the history.
   */
  knows?(sessionID: string, turn: string): boolean;
}

/** What the manager needs of review mode "per change" (#359; `PerChangeReview` has both). */
export interface PerChangeLookup {
  /** The accepted states judged for a session that `review` does not show yet, by turn. */
  overlay(
    sessionID: string,
    review: StoredReview,
  ): ReadonlyMap<string, { at: number; paths: ReadonlySet<string> }> | undefined;
  /** The marks of a turn's or a task range's paths (SPEC-CHG-09). */
  marksOf(sessionID: string, key: string): (path: string) => readonly ViewChangeMark[] | undefined;
}

/** A turn of a task's range, with what says which paths it changed. */
interface RangeTurn {
  id: string;
  at?: number;
  /** The index's paths of the turn, if the index has it. */
  paths?: ReadonlySet<string>;
  /** The cached list of the turn, if the cache has it. */
  listed?: ReadonlyMap<string, Change>;
}

const NO_PATHS: ReadonlySet<string> = new Set();
/** UTF-8 bytes of a text, without encoding it. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

/** Whether a patch has a hunk (`@@` at the start of a line). */
const hasHunk = (patch: string) => patch.startsWith('@@') || patch.includes('\n@@');

/** OpenCode's sign of a binary change (P2). */
export const isBinary = (diff: FileDiff) =>
  diff.patch === '' && diff.additions === 0 && diff.deletions === 0;

/**
 * A whole-file patch past the 10 MB cap of one call (P2): a header without a hunk, while the
 * change has lines, by its counts or by its compact patch (a binary file past the cap has 0/0
 * counts in both, and no hunk in either).
 */
export const isTruncated = (whole: FileDiff, compact?: FileDiff) =>
  !hasHunk(whole.patch) &&
  (whole.additions + whole.deletions > 0 || (compact !== undefined && hasHunk(compact.patch)));

/**
 * The bytes of one side of a whole-file patch: the context and `-` lines before, the context and
 * `+` lines after, each with its newline, less the newline a `\ No newline at end of file` takes.
 */
export function sideBytes(patch: string, side: 'before' | 'after'): number {
  const lines = patch.split('\n');
  const first = lines.findIndex((line) => line.startsWith('@@'));
  if (first < 0) return 0;
  const own = side === 'before' ? '-' : '+';
  let bytes = 0;
  let last = '';
  for (const line of lines.slice(first + 1)) {
    const mark = line[0];
    if (mark === ' ' || mark === own) {
      // The text after the mark, and its newline: as many bytes as the line with its mark.
      bytes += utf8Length(line);
      last = mark;
    } else if (mark === '+' || mark === '-') {
      last = mark;
    } else if (mark === '\\') {
      if (last === ' ' || last === own) bytes -= 1;
    } else if (mark === '@') {
      last = '';
    }
  }
  return Math.max(0, bytes);
}

/**
 * A patch cut for the webview (SPEC-CHG-03): at most `maxLines` lines and `maxChars` characters
 * with their newlines, whole lines only, except a first line longer than that, which is cut
 * (`cutLine`, never inside a surrogate pair). `moreLines` counts the lines left out.
 */
export function cutPatch(
  patch: string,
  maxLines = MAX_DIFF_LINES,
  maxChars = MAX_DIFF_CHARS,
): { patch: string; moreLines?: number; cutLine?: true } {
  const lines = patch.split('\n');
  // The newline after the last line is no line of its own.
  const newlineAtEnd = lines.at(-1) === '';
  if (newlineAtEnd) lines.pop();
  let chars = 0;
  let taken = 0;
  for (const [index, line] of lines.entries()) {
    // The last line has a newline only if the patch ends with one.
    const size = line.length + (index < lines.length - 1 || newlineAtEnd ? 1 : 0);
    if (taken >= maxLines || chars + size > maxChars) break;
    chars += size;
    taken++;
  }
  const cut: { patch: string; moreLines?: number; cutLine?: true } = { patch: '' };
  if (taken === 0 && lines.length > 0 && maxLines > 0) {
    // A first line longer than the whole budget: its start, and its newline.
    const first = lines[0] ?? '';
    let end = Math.max(0, maxChars - 1);
    const last = first.charCodeAt(end - 1);
    if (end > 0 && last >= 0xd800 && last <= 0xdbff) end--;
    cut.patch = `${first.slice(0, end)}\n`;
    cut.cutLine = true;
    taken = 1;
  } else {
    if (taken === lines.length) return { patch };
    cut.patch = taken === 0 ? '' : `${lines.slice(0, taken).join('\n')}\n`;
  }
  if (lines.length > taken) cut.moreLines = lines.length - taken;
  return cut;
}

/** The parsed messages of a page of history, oldest first (as the store orders them). */
function historyOf(raw: readonly Json[]): Message[] {
  return raw
    .map(parseMessage)
    .filter((message): message is Message => message !== undefined)
    .reverse()
    .sort((a, b) => a.time.created - b.time.created);
}

export class ReviewManager {
  private readonly entries = new Map<string, Entry>();
  /** The running turn each session follows, with its timer. */
  private readonly live = new Map<string, { turn: string; timer?: unknown }>();
  private readonly listeners = new Set<(sessionID: string, turn: string) => void>();
  private readonly reviews = new WeakMap<Json, StoredReview>();
  /** The metadata each session had at the last change: new metadata may hold new review states. */
  private readonly metadataSeen = new Map<string, Json>();
  private readonly subscription: { dispose(): void };
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly maxTurns: number;
  private readonly maxChars: number;
  private chars = 0;
  /**
   * The turn whose read ended last: never evicted, even when it alone is over `maxChars`, so that
   * the change its read emits does not read it again and again (#273). At most one such turn: it
   * goes once the next read ends and the bound needs it.
   */
  private lastRead: Entry | undefined;
  private disposed = false;
  /** Reads running now (`MAX_CONCURRENT_READS`), and those waiting for one to end. */
  private readers = 0;
  private readonly waiting: (() => void)[] = [];
  /** When naming a session's unnamed turn last failed: tried again after `RETRY_AFTER_MS`. */
  private readonly namingFailedAt = new Map<string, number>();
  /** The naming of a session's unnamed turn that ended, waiting for `RETRY_AFTER_MS` (X2 of #228). */
  private readonly namingTimers = new Map<string, unknown>();
  /**
   * The idle read of a session's turns whose whole read failed within `RETRY_AFTER_MS`: once the
   * time is up (#249).
   */
  private readonly settleTimers = new Map<string, unknown>();
  /** The sessions whose turns set apart were tried once more since they last went idle (#249). */
  private readonly namedAtIdle = new Set<string>();
  /**
   * The task summary (#235): which ranges of several user turns are known, and the paths of a task
   * that no diff lists. Set once both exist (the summary reads the manager); without it no range is
   * known.
   */
  tasks: TaskLookup | undefined;

  /**
   * Review mode "per change" in the review states (#359, perChangeReview.ts): the edits accepted
   * on their cards that are judged but not in the record yet (read as `accepted`), and the marks of
   * the rows. Set once both exist (it writes through the manager).
   */
  perChange: PerChangeLookup | undefined;

  constructor(private readonly deps: ReviewDeps) {
    this.timers = deps.timers ?? {
      set: (run, ms) => setTimeout(run, ms),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.now = deps.now ?? Date.now;
    this.maxTurns = deps.limits?.turns ?? MAX_CACHED_TURNS;
    this.maxChars = deps.limits?.chars ?? MAX_CACHED_CHARS;
    this.subscription = deps.store.onDidChange((change) => this.onStoreChange(change));
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    for (const live of this.live.values()) {
      if (live.timer !== undefined) this.timers.clear(live.timer);
    }
    this.live.clear();
    for (const timer of this.namingTimers.values()) this.timers.clear(timer);
    this.namingTimers.clear();
    for (const timer of this.settleTimers.values()) this.timers.clear(timer);
    this.settleTimers.clear();
    this.namedAtIdle.clear();
    for (const [key, entry] of [...this.entries]) this.drop(key, entry);
    // Reads waiting for a slot end now: their entries are gone.
    const waiting = this.waiting.splice(0);
    this.readers += waiting.length;
    for (const next of waiting) next();
    this.listeners.clear();
    this.namingFailedAt.clear();
    this.metadataSeen.clear();
    this.chars = 0;
  }

  /** Called with the session and turn whose changes changed (a read came, a state, a drop). */
  onDidChange(listener: (sessionID: string, turn: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** How many turns the cache holds, and how many characters of patches: for the tests and the dev dump. */
  get cacheSize(): { turns: number; chars: number } {
    return { turns: this.entries.size, chars: this.chars };
  }

  /**
   * The changes of a turn as far as they are known; starts a read if there is none yet, or it is
   * stale, or it failed a while ago. Undefined for a session the store does not know.
   */
  changes(sessionID: string, turn: string): TurnChanges | undefined {
    if (this.disposed || !this.deps.store.session(sessionID) || isUnnamed(turn)) {
      return undefined;
    }
    const entry = this.entries.get(keyOf(sessionID, turn));
    if (entry) {
      this.use(entry);
      if (entry.stale || this.retry(entry)) void this.ensure(entry);
      return this.turnChanges(entry);
    }
    const info = this.info(sessionID, turn);
    if (info.synthetic) return this.empty(sessionID, turn, 'unavailable');
    // A task's range the summary did not record is no turn (#235).
    if (!info.known && splitRange(turn).to !== undefined) return undefined;
    // A turn that ended without a changed file needs no read.
    if (info.empty === true && !info.running) {
      return this.empty(
        sessionID,
        turn,
        this.deps.store.snapshots(sessionID) === false ? 'snapshotsOff' : 'ready',
      );
    }
    const created = this.entryOf(sessionID, turn);
    void this.ensure(created);
    return this.turnChanges(created);
  }

  /**
   * The changes of a turn for the last message of its answer (SPEC-CHG-02): at most
   * `MAX_VIEW_CHANGES` rows, with their review states. `page` (the session's changes panel, #254):
   * the rows from `page * MAX_VIEW_CHANGES` on; `moreChanges` counts the files after the page.
   */
  viewChanges(sessionID: string, turn: string, page = 0): ViewTurnChanges | undefined {
    const changes = this.changes(sessionID, turn);
    return changes ? this.pageOf(sessionID, turn, changes, page) : undefined;
  }

  /**
   * A page of the turn's rows as far as the cache knows them (the session's changes panel, review 1
   * of #254): starts no read and changes no recency, so that a view sent again on every change
   * never reads a turn the cache let go. Undefined for a turn that is not in the cache (never read,
   * or evicted); a turn being read is `loading`.
   */
  peekChanges(sessionID: string, turn: string, page = 0): ViewTurnChanges | undefined {
    if (this.disposed || !this.deps.store.session(sessionID) || isUnnamed(turn)) return undefined;
    const entry = this.entries.get(keyOf(sessionID, turn));
    let changes: TurnChanges | undefined;
    if (entry) {
      changes = this.turnChanges(entry);
    } else {
      // What `changes()` answers without a read.
      const info = this.info(sessionID, turn);
      if (info.synthetic) changes = this.empty(sessionID, turn, 'unavailable');
      else if (info.empty === true && !info.running) {
        changes = this.empty(
          sessionID,
          turn,
          this.deps.store.snapshots(sessionID) === false ? 'snapshotsOff' : 'ready',
        );
      }
    }
    return changes ? this.pageOf(sessionID, turn, changes, page) : undefined;
  }

  /** A page of a turn's changes as the webview shows it: its rows with their review states. */
  private pageOf(
    sessionID: string,
    turn: string,
    changes: TurnChanges,
    page: number,
  ): ViewTurnChanges {
    const max = this.deps.maxTextBytes();
    const state = this.statesOf(sessionID, turn);
    // #359: why a change of "per change" waits (SPEC-CHG-09).
    const marks = this.perChange?.marksOf(sessionID, turn);
    const from = Number.isSafeInteger(page) && page > 0 ? page * MAX_VIEW_CHANGES : 0;
    const files = changes.changes.slice(from, from + MAX_VIEW_CHANGES).map((change): ViewChange => {
      const view: ViewChange = {
        path: change.path,
        kind: change.kind,
        added: change.added,
        removed: change.removed,
        state: state(change.path),
      };
      if (change.binary) view.binary = true;
      if (change.noBefore) view.noBefore = true;
      if (change.size !== undefined) {
        view.size = change.size;
        if (change.size > max) view.tooLarge = true;
      }
      const marked = marks?.(change.path);
      if (marked !== undefined && marked.length > 0) view.marks = [...marked];
      return view;
    });
    const view: ViewTurnChanges = { turn, state: changes.state, files };
    // No Accept or Discard before the turn ended (SPEC-CHG-05, the refinement of #233).
    if (this.info(sessionID, turn).running) view.running = true;
    if (changes.changes.length > from + MAX_VIEW_CHANGES) {
      view.moreChanges = changes.changes.length - from - MAX_VIEW_CHANGES;
    }
    return view;
  }

  /**
   * The paths of a turn's list as far as the cache holds it (the session's changes panel, #254):
   * undefined for a turn whose list is not in the cache. Starts no read and changes no recency, so
   * the header's count and the panel's closed groups never read a turn.
   */
  cachedPaths(sessionID: string, turn: string): readonly string[] | undefined {
    if (this.disposed || isUnnamed(turn)) return undefined;
    const entry = this.entries.get(keyOf(sessionID, turn));
    if (!entry?.compact) return undefined;
    return this.turnChanges(entry).changes.map((change) => change.path);
  }

  /**
   * How many of these paths of a turn are reviewed, accepted or discarded (decision 5 of #16): the
   * count of a group of the session's changes panel (#254). Reads nothing.
   */
  reviewedOf(sessionID: string, turn: string, paths: Iterable<string>): number {
    if (this.disposed) return 0;
    const review = this.review(sessionID);
    const at = this.info(sessionID, turn).at;
    let reviewed = 0;
    for (const path of paths) if (stateOf(review, turn, path, at) !== 'unreviewed') reviewed++;
    return reviewed;
  }

  /**
   * Whether a webview message may name this change (the check of every message that names one).
   * A turn whose list is in the cache: only a change it lists. A turn the manager knows (the index
   * or the history) but has not read yet, or whose list left the cache: any path, because
   * `diff()` and `setStates()` read the turn first and answer only for what it lists; no path of
   * the webview is ever read.
   */
  hasChange(sessionID: string, turn: string, path: string): boolean {
    if (this.disposed || isUnnamed(turn) || !this.deps.store.session(sessionID)) {
      return false;
    }
    // A task's range only as the summary recorded it (#235).
    if (splitRange(turn).to !== undefined && !this.info(sessionID, turn).known) return false;
    // A path of the task that no diff lists (#235): Accept and Open file only.
    if (this.unlisted(sessionID, turn).has(path)) return true;
    const entry = this.entries.get(keyOf(sessionID, turn));
    if (entry?.compact) return this.find(entry, path) !== undefined;
    const info = this.info(sessionID, turn);
    return !info.synthetic && info.known;
  }

  /**
   * The review state of a change (decision 5 of #16); of a task's row for a range key (#235, #293):
   * the combined state of the turns of the range that changed it (`statesOf`).
   */
  stateOf(sessionID: string, turn: string, path: string): ReviewState {
    return this.statesOf(sessionID, turn)(path);
  }

  /**
   * The states of a turn's or a task's paths, by path (#235: the turns of a range are looked up once
   * per call, not once per path); `review`: the states to read (a write about to go, `finish`).
   *
   * A task's path (#293), by the rule `setStates` writes by: a task-level state (the row's own
   * Accept or Discard, kept under the range key) decides for the whole range, also for turns the
   * extension did not know then; without one, every turn of the range that changed it has a state,
   * `from` one of them (a turn changed it if the index or the cache lists it, or it holds a state
   * for it). A turn's `discarded` wins over a task-level `accepted`. So Accept on one turn's own
   * row does not resolve a change of another turn that no diff of that row showed. A path the
   * summary names as unlisted (#284) belongs to `from` alone.
   */
  statesOf(
    sessionID: string,
    key: string,
    review: StoredReview = this.review(sessionID),
  ): (path: string) => ReviewState {
    const { turn, to } = splitRange(key);
    const at = this.info(sessionID, turn).at;
    if (to === undefined) return (path) => stateOf(review, turn, path, at);
    const inRange = this.rangeTurns(sessionID, turn, to);
    const head = inRange.find((one) => one.id === turn);
    // `from` first: every turn of the range is one of the turns that may have changed the path.
    const turns: RangeTurn[] = [{ id: turn, ...(at === undefined ? {} : { at }), ...head }];
    for (const one of inRange) if (one.id !== turn) turns.push(one);
    // A turn of the range that left the index and the cache still lists the paths it has states
    // for (review 2, R2-4): a row accepted there stays accepted.
    const known = new Set(inRange.map((one) => one.id));
    for (const [id, stored] of Object.entries(review.turns)) {
      if (id === turn || known.has(id) || isUnnamed(id) || id.includes('\u0001')) continue;
      if (isBefore(id, turn) || isBefore(to, id)) continue;
      turns.push({ id, at: stored.at });
    }
    const unlisted = this.unlisted(sessionID, key);
    const stored = (id: string, path: string) => {
      const files = Object.hasOwn(review.turns, id) ? review.turns[id]?.files : undefined;
      return files !== undefined && Object.hasOwn(files, path);
    };
    const taskLevel = Object.hasOwn(review.ranges, key) ? review.ranges[key]?.files : undefined;
    return (path) => {
      const decided =
        taskLevel !== undefined && Object.hasOwn(taskLevel, path) ? taskLevel[path] : undefined;
      if (decided === 'discarded') return 'discarded';
      let discarded = false;
      let listed = false;
      for (const one of turns) {
        // An unlisted path went to `from` alone.
        const indexed =
          !unlisted.has(path) && (one.paths?.has(path) === true || one.listed?.has(path) === true);
        if (!indexed && !stored(one.id, path)) continue;
        listed = true;
        const state = stateOf(review, one.id, path, one.at);
        if (state === 'discarded') discarded = true;
        else if (state === 'unreviewed' && decided === undefined) return state;
      }
      if (discarded) return 'discarded';
      return decided === 'accepted' || listed ? 'accepted' : 'unreviewed';
    };
  }

  /**
   * Whether setting `turn`'s state of `path` makes the row of the task `key` resolved (#293): the
   * states with that entry added, read by `statesOf`, no second rule. The modal of a row Accept
   * (#286) asks only where this holds, so not where another turn's `discarded` would decide the row
   * (the modal says it accepts the later change too). The task's own key resolves it.
   */
  resolvesTask(sessionID: string, key: string, turn: string, path: string): boolean {
    if (this.disposed) return false;
    if (splitRange(turn).to !== undefined) return true;
    const review = this.review(sessionID);
    const entry = Object.hasOwn(review.turns, turn) ? review.turns[turn] : undefined;
    const files = Object.assign(Object.create(null) as StoredTurn['files'], entry?.files);
    files[path] = 'accepted';
    const at = entry?.at ?? this.info(sessionID, turn).at ?? this.now();
    const added: StoredReview = {
      ...review,
      turns: { ...review.turns, [turn]: { ...entry, at, files } },
    };
    // Only a row that the entry resolves: not one already accepted (a task-level state) or
    // discarded (#293, review 2, N2).
    return (
      this.statesOf(sessionID, key, review)(path) === 'unreviewed' &&
      this.statesOf(sessionID, key, added)(path) === 'accepted'
    );
  }

  /**
   * The turns of a range from `from` to `to` (#235) that the index or the cache knows, by ID
   * order, with the paths each changed as far as known: the turns a task row's state goes to.
   */
  private rangeTurns(sessionID: string, from: string, to: string): RangeTurn[] {
    const inRange = (id: string) =>
      !isUnnamed(id) && !id.includes('\u0001') && !isBefore(id, from) && !isBefore(to, id);
    const turns = new Map<string, RangeTurn>();
    for (const indexed of this.deps.store.reviewTurns(sessionID)) {
      if (inRange(indexed.id)) {
        turns.set(indexed.id, { id: indexed.id, at: indexed.at, paths: indexed.paths });
      }
    }
    for (const entry of this.entries.values()) {
      if (entry.sessionID !== sessionID || !entry.compact || !inRange(entry.turn)) continue;
      this.turnChanges(entry);
      const known = turns.get(entry.turn) ?? { id: entry.turn };
      if (entry.list) known.listed = entry.list.byPath;
      turns.set(entry.turn, known);
    }
    return [...turns.values()].sort((a, b) => (isBefore(a.id, b.id) ? -1 : 1));
  }

  /** The paths of a task that no diff lists (#235): none without the summary. */
  private unlisted(sessionID: string, key: string): ReadonlySet<string> {
    return this.tasks?.unlisted(sessionID, key) ?? NO_PATHS;
  }

  /**
   * The turns after `turn` whose changes include `path` (SPEC-CHG-05: a restore of the whole
   * "before" side takes their changes to the file out too, review 2 of #279): a turn whose list
   * was read and has the path, or one of the index whose steps named it. Turns the extension has
   * no record of (before it connected, not read) are not known here.
   */
  laterTurns(sessionID: string, key: string, path: string): string[] {
    // A task's range (#235): the turns after its last user turn.
    const { turn: first, to } = splitRange(key);
    const turn = to ?? first;
    if (this.disposed || isUnnamed(turn)) return [];
    const found = new Set<string>();
    for (const indexed of this.deps.store.reviewTurns(sessionID)) {
      if (indexed.synthetic || isUnnamed(indexed.id) || !isBefore(turn, indexed.id)) continue;
      if (indexed.paths.has(path)) found.add(indexed.id);
    }
    for (const entry of this.entries.values()) {
      if (entry.sessionID !== sessionID || !isBefore(turn, entry.turn) || !entry.compact) continue;
      // Another task's range is no turn of its own.
      if (splitRange(entry.turn).to !== undefined) continue;
      if (this.find(entry, path) !== undefined) found.add(entry.turn);
    }
    return [...found].sort((a, b) => (isBefore(a, b) ? -1 : isBefore(b, a) ? 1 : 0));
  }

  /**
   * The changes of a turn or a task's range as far as the cache holds its list (#235: whether a
   * task is resolved), else undefined. Starts no read and changes no recency.
   */
  cachedChanges(sessionID: string, turn: string): TurnChanges | undefined {
    if (this.disposed || isUnnamed(turn)) return undefined;
    const entry = this.entries.get(keyOf(sessionID, turn));
    return entry?.compact ? this.turnChanges(entry) : undefined;
  }

  /**
   * The list of a turn or a task's range, read if it is not in the cache (#235: Accept all);
   * undefined for one the manager does not know or could not read.
   */
  async listed(sessionID: string, turn: string): Promise<readonly Change[] | undefined> {
    const entry = await this.loaded(sessionID, turn);
    return entry?.compact ? this.turnChanges(entry).changes : undefined;
  }

  /**
   * Names the session's unnamed turns from its history now (#235: a task's turns at its end), unless
   * a naming failed less than `RETRY_AFTER_MS` ago. Resolves once done; never rejects.
   */
  async nameNow(sessionID: string): Promise<void> {
    if (this.disposed || this.namingWait(sessionID) > 0) return;
    if (this.deps.store.unnamedTurns(sessionID).length === 0) return;
    await this.nameTurns(sessionID);
  }

  /** Whether the turn still runs (Accept and Discard wait for its end, SPEC-CHG-05). */
  running(sessionID: string, turn: string): boolean {
    return this.info(sessionID, turn).running;
  }

  /** When the turn started, if the index or the history knows it (the review states keep it). */
  turnStart(sessionID: string, turn: string): number | undefined {
    return this.info(sessionID, splitRange(turn).turn).at;
  }

  /**
   * Sets the review states of changes of a turn (decision 5 of #16), in one metadata write per
   * burst. Reads the turn first if its list is not in the cache (not read yet, evicted); paths it
   * does not list are left out. Resolves once written; rejects if the turn could not be read or
   * the write failed. A task's key (#235): a path its range lists goes to every turn of the range
   * that lists it; a path no turn of it lists, or no diff lists (`tasks.unlisted`), to `from`; all
   * in the same write. An `accepted` for a task's key leaves a turn, and the task, that already
   * holds a state for the path as it is (#293): Accept and Accept all never overwrite a
   * `discarded`, so the task's row reads `discarded` by the precedence of `statesOf`, as the turn's
   * own row does. `restore` (the Undo of a discard) writes every one, as it was.
   */
  async setStates(
    sessionID: string,
    turn: string,
    files: ReadonlyMap<string, ReviewState>,
    options: { restore?: true; ifAbsent?: true } = {},
  ): Promise<void> {
    const { states } = this.deps;
    if (!states || files.size === 0) return;
    const entry = await this.loaded(sessionID, turn);
    if (!entry?.compact) throw new Error('The changes of this turn could not be read.');
    const unlisted = this.unlisted(sessionID, turn);
    const listed = new Map(
      [...files].filter(([path]) => unlisted.has(path) || this.find(entry, path) !== undefined),
    );
    if (listed.size === 0) return;
    const { turn: from, to } = splitRange(turn);
    const at = (id: string) => this.turnStart(sessionID, id) ?? this.now();
    if (to === undefined) {
      // #359 (review 1 of #373, m2): `ifAbsent` keeps a state set meanwhile (a click wins).
      if (options.ifAbsent) await states.set(sessionID, from, at(from), listed, { ifAbsent: true });
      else await states.set(sessionID, from, at(from), listed);
      return;
    }
    const { turns: heldTurns, ranges: heldRanges } = this.review(sessionID);
    const byTurn = new Map<string, { at: number; files: Map<string, ReviewState> }>();
    const add = (id: string, started: number | undefined, path: string, state: ReviewState) => {
      let one = byTurn.get(id);
      if (!one) {
        one = { at: started ?? at(id), files: new Map() };
        byTurn.set(id, one);
      }
      one.files.set(path, state);
    };
    const put = (id: string, started: number | undefined, path: string, state: ReviewState) => {
      const held = id.includes('\u0001') ? heldRanges : heldTurns;
      if (state === 'accepted' && options.restore !== true && Object.hasOwn(held, id)) {
        const files = held[id]?.files;
        if (files !== undefined && Object.hasOwn(files, path)) return;
      }
      add(id, started, path, state);
    };
    const turns = this.rangeTurns(sessionID, from, to);
    for (const [path, state] of listed) {
      // Every turn of the range that lists the path; `from` only for a path no turn lists (review
      // 1, M4: one entry per path and turn, so that 1,000 files do not fill the entries twice).
      let listedBy = false;
      if (!unlisted.has(path)) {
        for (const one of turns) {
          if (one.paths?.has(path) || one.listed?.has(path) === true) {
            put(one.id, one.id === from ? undefined : one.at, path, state);
            listedBy = true;
          }
        }
      }
      if (!listedBy) put(from, undefined, path, state);
      // The task's own state (#293): it decides the row for the whole range, whichever turns the
      // index or the cache know now or later.
      put(turn, undefined, path, state);
    }
    // Set in one go: the writer takes them all into one write.
    await Promise.all([...byTurn].map(([id, one]) => states.set(sessionID, id, one.at, one.files)));
  }

  /**
   * The states a Discard of `path` under `turn` overwrites, to put back exactly (#293, review 2,
   * M1): for a task's key the task's own state and each turn the Discard writes (those of
   * `setStates`), else the turn's own. Reads nothing.
   */
  statesBefore(
    sessionID: string,
    turn: string,
    path: string,
  ): { turn: string; state: ReviewState }[] {
    const review = this.review(sessionID);
    const { turn: from, to } = splitRange(turn);
    const one = (id: string, at: number | undefined) => ({
      turn: id,
      state: stateOf(review, id, path, at),
    });
    if (to === undefined) return [one(turn, this.info(sessionID, turn).at)];
    const own = Object.hasOwn(review.ranges, turn) ? review.ranges[turn]?.files[path] : undefined;
    const before = [{ turn, state: own ?? ('unreviewed' as const) }];
    const unlisted = this.unlisted(sessionID, turn).has(path);
    let listedBy = false;
    if (!unlisted) {
      for (const each of this.rangeTurns(sessionID, from, to)) {
        if (each.paths?.has(path) !== true && each.listed?.has(path) !== true) continue;
        before.push(one(each.id, each.at));
        listedBy = true;
      }
    }
    if (!listedBy) before.push(one(from, this.info(sessionID, from).at));
    return before;
  }

  /**
   * Writes these states as they are, by turn (a turn's or a task's key), in one burst: the Undo of
   * a discard (#293). Reads no list; a state `unreviewed` removes the entry.
   */
  async restoreStates(
    sessionID: string,
    entries: readonly { turn: string; path: string; state: ReviewState }[],
  ): Promise<void> {
    const { states } = this.deps;
    if (!states || entries.length === 0) return;
    const byTurn = new Map<string, Map<string, ReviewState>>();
    for (const { turn, path, state } of entries) {
      let files = byTurn.get(turn);
      if (!files) {
        files = new Map();
        byTurn.set(turn, files);
      }
      files.set(path, state);
    }
    await Promise.all(
      [...byTurn].map(([turn, files]) =>
        states.set(sessionID, turn, this.turnStart(sessionID, turn) ?? this.now(), files),
      ),
    );
  }

  /**
   * The patch of one change for the webview (SPEC-CHG-03), cut to `MAX_DIFF_LINES` lines and
   * `MAX_DIFF_CHARS` characters. Reads the turn first if its list is not in the cache; `whole`
   * reads the whole files once if the turn has no such read yet. Undefined for a change the
   * manager does not list.
   */
  async diff(
    sessionID: string,
    turn: string,
    path: string,
    view: DiffView,
  ): Promise<DiffAnswer | undefined> {
    const entry = await this.loaded(sessionID, turn);
    if (!entry || this.find(entry, path) === undefined) return undefined;
    this.use(entry);
    // A whole read that failed is tried again only after `RETRY_AFTER_MS`.
    if (view === 'whole' && !entry.whole && (!entry.wholeFailed || this.retry(entry))) {
      await this.readWhole(entry);
    }
    if (entry.gone) return { turn, path, view, reason: 'gone' };
    const compact = entry.compact?.find((diff) => diff.file === path);
    const whole = entry.whole?.get(path);
    const any = compact ?? whole;
    if (!any) return { turn, path, view, reason: 'gone' };
    if (isBinary(any)) return { turn, path, view, reason: 'binary' };
    const change = this.find(entry, path);
    if (change?.size !== undefined && change.size > this.deps.maxTextBytes()) {
      return { turn, path, view, reason: 'tooLarge' };
    }
    if (view === 'whole') {
      if (whole && !isTruncated(whole, compact)) {
        return { turn, path, view, ...cutPatch(whole.patch) };
      }
      // The whole files could not be read (P1 of verification 2): no stand-in.
      if (!whole && entry.wholeFailed) return { turn, path, view, reason: 'failed' };
      if (!compact) return { turn, path, view, reason: whole ? 'truncated' : 'failed' };
      return { turn, path, view: 'compact', reason: 'truncated', ...cutPatch(compact.patch) };
    }
    if (!compact) return { turn, path, view, reason: 'failed' };
    return { turn, path, view, ...cutPatch(compact.patch) };
  }

  /**
   * The patches of one change, uncut, for the native diff editor (SPEC-CHG-04): reads the turn
   * first if its list is not in the cache, and its whole files once if it has no such read yet
   * (one read per turn at a time; a failed one only after `RETRY_AFTER_MS`). Undefined for a change
   * the manager does not list: not read, unknown, dropped (a committed revert, a deleted session).
   * Nothing but OpenCode's patches: no path is ever read.
   */
  async patches(sessionID: string, turn: string, path: string): Promise<ChangePatches | undefined> {
    const entry = await this.withWhole(sessionID, turn);
    const change = entry ? this.find(entry, path) : undefined;
    if (!entry || !change) return undefined;
    const patches: ChangePatches = { change, final: entry.final };
    const compact = entry.compact?.find((diff) => diff.file === path);
    const whole = entry.whole?.get(path);
    if (compact) patches.compact = compact;
    if (whole) patches.whole = whole;
    return patches;
  }

  /**
   * Every change of a turn, after its whole files were read as for `patches`, so that `noBefore`
   * is known (Open all, SPEC-CHG-04). If that read failed (and is not due again yet), every change
   * but an added or binary one has `noBefore`: there is nothing to rebuild its "before" side from.
   * Undefined for a turn the manager does not know or no longer has.
   */
  async wholeChanges(sessionID: string, turn: string): Promise<readonly Change[] | undefined> {
    const entry = await this.withWhole(sessionID, turn);
    if (!entry) return undefined;
    const { changes } = this.turnChanges(entry);
    if (entry.whole) return changes;
    // Copies: the list the chat editors show stays as it is (the read is tried again).
    return changes.map((change) =>
      change.binary || change.kind === 'added' ? change : { ...change, noBefore: true as const },
    );
  }

  /**
   * Adds marks of review mode "per change" to a turn's record (#359, `StoredTurn.marks`): other
   * windows mark the turn's unreviewed rows with them.
   */
  async setMarks(sessionID: string, turn: string, marks: readonly ViewChangeMark[]): Promise<void> {
    const { states } = this.deps;
    if (!states || marks.length === 0 || isUnnamed(turn) || turn.includes('\u0001')) return;
    await states.set(sessionID, turn, this.turnStart(sessionID, turn) ?? this.now(), new Map(), {
      marks,
    });
  }

  /**
   * The whole files of an ended turn by path, if the cache holds them (#359: the content proof of
   * review mode "per change"); undefined while the turn runs or before its whole read.
   */
  cachedWhole(sessionID: string, turn: string): ReadonlyMap<string, FileDiff> | undefined {
    if (this.disposed || isUnnamed(turn)) return undefined;
    const entry = this.entries.get(keyOf(sessionID, turn));
    // A turn that runs again under its ID is stale (m-a of review 3 of #373): not its end. So is
    // an eager one before its first read of the new run marks it (#381, N1 of review 4 of #373).
    return entry?.final === true &&
      !entry.stale &&
      !entry.gone &&
      !this.info(sessionID, turn).running
      ? entry.whole
      : undefined;
  }

  /**
   * As `cachedWhole`, read if needed. Only a final whole read counts (MJ1 of review 2 of #373): a
   * whole read while the turn ran (a `whole` view) may lack a later write, so a turn that is not
   * final is read again first; a read that fails gives undefined (the file stays to review).
   */
  async wholeFiles(
    sessionID: string,
    turn: string,
  ): Promise<ReadonlyMap<string, FileDiff> | undefined> {
    const cached = this.cachedWhole(sessionID, turn);
    if (cached) return cached;
    const entry = await this.loaded(sessionID, turn);
    // A read may be on its way (the one the turn's end started, or one asked again meanwhile):
    // wait for it; else read again. A few rounds at most.
    for (let round = 0; round < 3 && entry && (!entry.final || entry.stale); round++) {
      if (entry.gone || this.disposed || this.info(sessionID, turn).running) break;
      if (entry.reading) {
        await entry.reading;
        continue;
      }
      // Not connected: nothing to read, and a final entry keeps what it has (#381, N2 of review 4
      // of #373); `cachedWhole` gives nothing while it is stale.
      if (!this.deps.client()) break;
      // A full read: a final entry that is stale takes its whole files anew too.
      entry.stale = true;
      entry.final = false;
      await this.ensure(entry);
    }
    return this.cachedWhole(sessionID, turn);
  }

  // Internals

  /** The turn's entry with a list (`loaded`), and its whole files read if it has none yet. */
  private async withWhole(sessionID: string, turn: string): Promise<Entry | undefined> {
    const entry = await this.loaded(sessionID, turn);
    if (!entry) return undefined;
    this.use(entry);
    // A whole read that failed is tried again only after `RETRY_AFTER_MS`; a turn no diff names
    // (`unavailable`) has no whole files to read (#381, N3 of review 4 of #373).
    if (
      entry.state !== 'unavailable' &&
      !entry.whole &&
      (!entry.wholeFailed || this.retry(entry))
    ) {
      await this.readWhole(entry);
    }
    return entry.gone || this.disposed ? undefined : entry;
  }

  /**
   * The turn's entry with a list, read if needed (not read yet, evicted, stale); undefined for a
   * turn the manager does not know or cannot have (synthetic, an unknown session) or one dropped
   * meanwhile. An entry evicted while it was read is still good for the caller: its list is the
   * turn's.
   */
  private async loaded(sessionID: string, turn: string): Promise<Entry | undefined> {
    if (this.disposed || isUnnamed(turn) || !this.deps.store.session(sessionID)) {
      return undefined;
    }
    let entry = this.entries.get(keyOf(sessionID, turn));
    if (!entry) {
      const info = this.info(sessionID, turn);
      if (info.synthetic || !info.known) return undefined;
      entry = this.entryOf(sessionID, turn);
    }
    if (!entry.compact || entry.stale) await this.ensure(entry);
    else if (entry.reading) await entry.reading;
    return entry.gone || this.disposed ? undefined : entry;
  }

  /** A failed read, or a failed whole read after a good compact one, is due again. */
  private retry(entry: Entry): boolean {
    return (
      (entry.state === 'failed' || entry.wholeFailed === true) &&
      this.now() - (entry.failedAt ?? 0) >= RETRY_AFTER_MS
    );
  }

  /**
   * Takes one of the `MAX_CONCURRENT_READS` reads: at once if one is free (undefined, so that the
   * read starts in the same tick), else a promise of the next one `release` hands on.
   */
  private acquire(): Promise<void> | undefined {
    if (this.readers < MAX_CONCURRENT_READS) {
      this.readers++;
      return undefined;
    }
    return new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.readers--;
  }

  private emit(sessionID: string, turn: string): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(sessionID, turn);
      } catch (error) {
        this.deps.log.warn(
          `A review listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private review(sessionID: string): StoredReview {
    const metadata = this.deps.store.session(sessionID)?.metadata ?? {};
    let review = this.reviews.get(metadata);
    if (!review) {
      review = reviewOf(metadata, this.now());
      this.reviews.set(metadata, review);
    }
    // #359: edits accepted on their cards whose states are on their way into the record.
    return withAccepted(review, this.perChange?.overlay(sessionID, review));
  }

  /**
   * What the index and the history say of a turn; of a task's range (#235): known only if the
   * summary recorded it and both ends are known, running while either end runs, started when its
   * first turn did.
   */
  private info(
    sessionID: string,
    turn: string,
  ): { at?: number; synthetic: boolean; empty?: boolean; running: boolean; known: boolean } {
    const range = splitRange(turn);
    if (range.to !== undefined) {
      const first = this.info(sessionID, range.turn);
      const last = this.info(sessionID, range.to);
      const recorded = this.tasks?.has(sessionID, range.turn, range.to) === true;
      const info: {
        at?: number;
        synthetic: boolean;
        running: boolean;
        known: boolean;
      } = {
        synthetic: false,
        running: first.running || last.running,
        known:
          recorded &&
          !isUnnamed(range.turn) &&
          !isUnnamed(range.to) &&
          first.known &&
          last.known &&
          !first.synthetic &&
          !last.synthetic,
      };
      if (first.at !== undefined) info.at = first.at;
      return info;
    }
    const { store } = this.deps;
    const indexed = store.reviewTurn(sessionID, turn);
    // Messages reduced from events have no `idle` record: the index says where turns start, so an
    // earlier turn sent since the history was read does not run on into the next one.
    const starts = new Set(store.reviewTurns(sessionID).map((indexedTurn) => indexedTurn.id));
    const history: HistoryTurn | undefined = turnsOf(store.messages(sessionID), starts).find(
      (candidate) => candidate.id === turn,
    );
    const working = store.serverStatus(sessionID) !== 'idle';
    // After a resync the session may work without a current turn (`resyncWorking`): its newest
    // turn may still run, so it is not read as ended until the next turn or the end says.
    const newest = working && !store.runningTurn(sessionID) && store.reviewTurns(sessionID).at(-1);
    const running =
      store.runningTurn(sessionID)?.id === turn ||
      (newest !== false && newest?.id === turn) ||
      (history !== undefined && !history.ended && working);
    const info: {
      at?: number;
      synthetic: boolean;
      empty?: boolean;
      running: boolean;
      known: boolean;
    } = {
      synthetic: indexed?.synthetic === true || history?.synthetic === true,
      running,
      // A subagent's turn a task took (#303): after a reload its index and history are empty.
      known:
        indexed !== undefined ||
        history !== undefined ||
        (store.session(sessionID)?.parentID !== undefined &&
          this.tasks?.knows?.(sessionID, turn) === true),
    };
    const at = indexed?.at ?? history?.at;
    if (at !== undefined) info.at = at;
    if (indexed && !indexed.open) info.empty = indexed.paths.size === 0 && indexed.more === 0;
    else if (history?.ended) info.empty = history.files.length === 0;
    return info;
  }

  private empty(sessionID: string, turn: string, state: ViewChangesState): TurnChanges {
    return { sessionID, turn, state, changes: [], final: true, reading: false };
  }

  private entryOf(sessionID: string, turn: string): Entry {
    const key = keyOf(sessionID, turn);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        sessionID,
        turn,
        indexed: this.deps.store.reviewTurn(sessionID, turn) !== undefined,
        final: false,
        stale: true,
        state: 'loading',
        chars: 0,
        again: false,
        abort: new AbortController(),
      };
      this.entries.set(key, entry);
    }
    this.use(entry);
    return entry;
  }

  /**
   * The most recently used entry goes last. An entry that left the cache (evicted while a caller
   * waited for its read) stays out: put back, it would hold patches the bound does not count, and
   * its reads are aborted (#273).
   */
  private use(entry: Entry): void {
    const key = keyOf(entry.sessionID, entry.turn);
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private find(entry: Entry, path: string): Change | undefined {
    this.turnChanges(entry);
    return entry.list?.byPath.get(path);
  }

  /** The turn's changes; the list is built once per read (`entry.list`), not per call. */
  private turnChanges(entry: Entry): TurnChanges {
    entry.list ??= this.listOf(entry);
    return {
      sessionID: entry.sessionID,
      turn: entry.turn,
      state: entry.state,
      changes: entry.list.changes,
      final: entry.final,
      reading: entry.reading !== undefined,
    };
  }

  private listOf(entry: Entry): { changes: Change[]; byPath: Map<string, Change> } {
    const changes: Change[] = [];
    const byPath = new Map<string, Change>();
    const compactOf = new Map((entry.compact ?? []).map((diff) => [diff.file, diff]));
    const add = (diff: FileDiff) => {
      if (byPath.has(diff.file)) return;
      const compact = compactOf.get(diff.file);
      const whole = entry.whole?.get(diff.file);
      const truncated = whole !== undefined && isTruncated(whole, compact);
      // A truncated whole read keeps its counts, but only the compact read says what it is.
      const counts = whole && !truncated ? whole : (compact ?? diff);
      const change: Change = {
        path: diff.file,
        kind: counts.status,
        added: counts.additions,
        removed: counts.deletions,
        binary: isBinary(compact ?? counts),
        truncated,
      };
      if (whole && !change.binary && !truncated) {
        change.size = sideBytes(whole.patch, whole.status === 'deleted' ? 'before' : 'after');
      }
      // Its "before" side for the native diff editor (SPEC-CHG-04), once the whole files were read:
      // none if the read cut the file or cannot rebuild it, or does not have the file (one first
      // changed after it, in a running turn). An added file's is empty, whatever the read.
      if (
        entry.whole &&
        !change.binary &&
        change.kind !== 'added' &&
        (!whole || truncated || !hasBefore(whole))
      ) {
        change.noBefore = true;
      }
      changes.push(change);
      byPath.set(change.path, change);
    };
    for (const diff of entry.compact ?? []) add(diff);
    for (const diff of entry.whole?.values() ?? []) add(diff);
    return { changes, byPath };
  }

  private setChars(entry: Entry): void {
    const chars =
      (entry.compact ?? []).reduce((n, diff) => n + diff.patch.length, 0) +
      [...(entry.whole?.values() ?? [])].reduce((n, diff) => n + diff.patch.length, 0);
    this.chars += chars - entry.chars;
    entry.chars = chars;
  }

  /**
   * Drops the least recently used turns past the bounds; never one being read, never `keep`, never
   * the turn read last (`lastRead`). Turns whose reads wait for a slot (`MAX_CONCURRENT_READS`) hold
   * no patches yet but count: the cache may hold more turns until those reads end, each of which
   * evicts again.
   */
  private evict(keep?: Entry): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxTurns && this.chars <= this.maxChars) return;
      if (entry === keep || entry === this.lastRead || entry.reading || entry.readingWhole) {
        continue;
      }
      this.remove(key, entry);
    }
  }

  /** The entry's data is void (a deleted session, a committed revert, `dispose`): it goes for good. */
  private drop(key: string, entry: Entry): void {
    entry.gone = true;
    this.remove(key, entry);
  }

  /** The entry leaves the cache (evicted or dropped); its read, if any, stops. */
  private remove(key: string, entry: Entry): void {
    if (this.entries.get(key) === entry) this.entries.delete(key);
    if (this.lastRead === entry) this.lastRead = undefined;
    entry.abort.abort();
    this.chars -= entry.chars;
    entry.chars = 0;
  }

  /** Reads what the entry lacks: the compact diff, then the whole files once the turn ended. */
  private ensure(entry: Entry): Promise<void> {
    if (entry.reading) {
      entry.again = true;
      return entry.reading;
    }
    const reading = this.read(entry).finally(() => {
      entry.reading = undefined;
      if (this.disposed) return;
      if (entry.again && this.entries.get(keyOf(entry.sessionID, entry.turn)) === entry) {
        entry.again = false;
        entry.stale = true;
        void this.ensure(entry);
        return;
      }
      // Turns kept while they were read may go now (N5 of verification 2).
      this.evict();
    });
    entry.reading = reading;
    return reading;
  }

  private async read(entry: Entry): Promise<void> {
    const { sessionID, turn } = entry;
    const running = this.info(sessionID, turn).running;
    entry.stale = false;
    entry.again = false;
    // A turn that runs (again: a resync, a merged unnamed turn) is not final; its whole files are
    // read anew once it ends.
    if (running) {
      entry.final = false;
      entry.wholeFailed = undefined;
    }
    const compact = await this.fetch(entry, COMPACT_CONTEXT);
    if (!compact) return this.done(entry);
    entry.compact = compact;
    // The whole files of an earlier read are older than this one: they go, so that no count or
    // size is older than the list.
    if (!entry.final) entry.whole = undefined;
    entry.list = undefined;
    if (compact.length === 0 && this.deps.store.snapshots(sessionID) === false) {
      entry.state = 'snapshotsOff';
    } else {
      entry.state = 'ready';
    }
    // Asked now too, not only at the start: no whole read goes out while the turn runs again (#381).
    if (!running && !entry.again && !entry.final && !this.info(sessionID, turn).running) {
      const whole = await this.fetch(entry, undefined);
      if (whole) {
        entry.whole = new Map(whole.map((diff) => [diff.file, diff]));
        entry.wholeFailed = undefined;
        entry.list = undefined;
        // Final only if nothing made the entry stale while it was read (#381, MJ-a of review 4 of
        // #373): the turn ran again under its ID, a revert was committed inside it, the session
        // went idle. The read cleared `stale` at its start; the answer may be older than that.
        entry.final = !entry.again && !entry.stale && !this.info(sessionID, turn).running;
      }
    }
    this.done(entry);
  }

  /** The whole files of a turn for a `whole` view while it runs (not final): one read at a time. */
  private readWhole(entry: Entry): Promise<void> {
    entry.readingWhole ??= (async () => {
      const whole = await this.fetch(entry, undefined);
      // A read sent while the turn ran that answers after the turn's final read: older than it,
      // never stored over it (MJ1 of review 3 of #373: the content proof reads the final one).
      if (!whole || entry.final) return;
      entry.whole = new Map(whole.map((diff) => [diff.file, diff]));
      entry.wholeFailed = undefined;
      entry.list = undefined;
      this.done(entry);
    })().finally(() => {
      entry.readingWhole = undefined;
    });
    return entry.readingWhole;
  }

  private done(entry: Entry): void {
    if (this.disposed || this.entries.get(keyOf(entry.sessionID, entry.turn)) !== entry) return;
    this.setChars(entry);
    // It stays until the next read ends, also when it alone is over the bound: the change it emits
    // shows it again, which must not read it again (#273). The turn read before it may go now.
    this.lastRead = entry;
    this.evict(entry);
    this.emit(entry.sessionID, entry.turn);
  }

  /** One read of the turn diff; undefined if it failed (the entry's state says how). */
  private async fetch(entry: Entry, context: number | undefined): Promise<FileDiff[] | undefined> {
    const client = this.deps.client();
    if (!client) {
      // Not connected: the next resync reads it.
      entry.stale = true;
      return undefined;
    }
    // A task's range (#235): from its first to its last user turn, one diff.
    const range = splitRange(entry.turn);
    const query: DiffQuery = { from: range.turn };
    if (range.to !== undefined) query.to = range.to;
    if (context !== undefined) query.context = context;
    const { signal } = entry.abort;
    const slot = this.acquire();
    if (slot) await slot;
    try {
      // The entry went while it waited for a slot (evicted, dropped, disposed).
      if (signal.aborted) return undefined;
      const raw = await client.sessionDiff(entry.sessionID, query, signal);
      if (signal.aborted) return undefined;
      return raw.map(parseFileDiff).filter((diff): diff is FileDiff => diff !== undefined);
    } catch (error) {
      // The entry went (evicted, dropped, disposed): nothing to say.
      if (signal.aborted) return undefined;
      const missing =
        error instanceof OpenCodeError && (error.status === 404 || error.status === 400);
      if (
        context === undefined &&
        entry.compact !== undefined &&
        (entry.state === 'ready' || entry.state === 'snapshotsOff')
      ) {
        // Only the whole read (a revert meanwhile, a server error): the compact read's list stays,
        // the turn is not final, and the whole files are tried again after `RETRY_AFTER_MS`, not on
        // every ask (N2, P1 of verification 2).
        entry.wholeFailed = true;
        entry.failedAt = this.now();
        const text = `Could not read the whole files of a turn of session ${entry.sessionID}: ${
          error instanceof Error ? error.message : String(error)
        }`;
        if (missing) this.deps.log.debug(text);
        else this.deps.log.warn(text);
        return undefined;
      }
      if (error instanceof OpenCodeError && missing) {
        this.deps.log.debug(
          `No diff of a turn of session ${entry.sessionID}: ${String(error.status)} ${error.type}`,
        );
        // An unknown or reverted message, or no user message: no diff names this turn. Not final,
        // also if it was (#381, N3 of review 4 of #373): a resync reads it again.
        entry.state = 'unavailable';
        entry.final = false;
        entry.compact = [];
        entry.whole = undefined;
        entry.list = undefined;
        return undefined;
      }
      // Tried again on an ask after `RETRY_AFTER_MS`, or after the next resync.
      entry.state = 'failed';
      entry.failedAt = this.now();
      this.deps.log.warn(
        `Could not read the changes of a turn of session ${entry.sessionID}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    } finally {
      this.release();
    }
  }

  /** Whether the manager reads a session's running turn by itself: roots and open sessions. */
  private eager(sessionID: string): boolean {
    const { store } = this.deps;
    return store.session(sessionID)?.parentID === undefined || store.isOpen(sessionID);
  }

  private onStoreChange(change: StoreChange): void {
    if (this.disposed) return;
    for (const commit of change.committed) this.committed(commit);
    if (change.reset) {
      // Only a final turn is sure not to have changed while the stream was down.
      for (const entry of this.entries.values()) if (!entry.final) entry.stale = true;
      const sessions = new Set([
        ...[...this.entries.values()].map((entry) => entry.sessionID),
        ...this.live.keys(),
        ...change.sessionIDs,
      ]);
      for (const sessionID of sessions) this.follow(sessionID, true);
      // The views ask again, which reads what is stale.
      for (const entry of [...this.entries.values()]) this.emit(entry.sessionID, entry.turn);
      return;
    }
    const steps = change.kinds.has('changes');
    if (!steps && !change.kinds.has('sessions')) return;
    for (const sessionID of change.sessionIDs) this.follow(sessionID, steps);
  }

  /**
   * A revert was committed (SPEC-CHG-07): the turns from its boundary on go, also those the index
   * does not have (read from the history, older than the index), by ID order (`isBefore`); the
   * turn that held the boundary (the store's `holder`, else, or for an unnamed holder, the last
   * cached turn before it) is read again on the next ask, as its diff changed.
   */
  private committed({ sessionID, to, holder, known }: CommittedRevert): void {
    const { store } = this.deps;
    let before: Entry | undefined;
    for (const [key, entry] of [...this.entries]) {
      if (entry.sessionID !== sessionID) continue;
      // A task's range (#235) goes once its last user turn goes; else its diff may have changed (a
      // turn inside or after it held the boundary): it is read again on the next ask.
      const range = splitRange(entry.turn).to;
      if (range !== undefined) {
        if (!isBefore(range, to)) this.drop(key, entry);
        else {
          entry.final = false;
          entry.stale = true;
        }
        this.emit(sessionID, entry.turn);
        continue;
      }
      const gone = entry.indexed
        ? store.reviewTurn(sessionID, entry.turn) === undefined
        : !isBefore(entry.turn, to);
      if (gone) {
        this.drop(key, entry);
        this.emit(sessionID, entry.turn);
      } else if (!before || isBefore(before.turn, entry.turn)) {
        before = entry;
      }
    }
    // An unnamed or set-apart holder has no entry (it is never read): the boundary was in the
    // middle of a turn the extension saw only in part, so the last cached turn before it, whose
    // continuation it may be, is read again (#249).
    const held =
      holder !== undefined
        ? isUnnamed(holder)
          ? before
          : this.entries.get(keyOf(sessionID, holder))
        : known
          ? undefined
          : before;
    if (held) {
      held.final = false;
      held.stale = true;
      this.emit(sessionID, held.turn);
    }
  }

  /**
   * The session's index or record changed: drops what is gone, tells of new review states, and,
   * if the index changed (`steps`), follows the running turn.
   */
  private follow(sessionID: string, steps: boolean): void {
    const { store } = this.deps;
    if (!store.session(sessionID)) {
      this.dropSession(sessionID);
      return;
    }
    // New metadata may hold new review states (another window, another client).
    const metadata = store.session(sessionID)?.metadata;
    const statesChanged = this.metadataSeen.get(sessionID) !== metadata;
    if (metadata) this.metadataSeen.set(sessionID, metadata);
    for (const [key, entry] of [...this.entries]) {
      if (entry.sessionID !== sessionID) continue;
      if (!entry.indexed || store.reviewTurn(sessionID, entry.turn)) {
        if (statesChanged) this.emit(sessionID, entry.turn);
        continue;
      }
      // The turn left the index: a committed revert dropped it, or the index's cap.
      this.drop(key, entry);
      this.emit(sessionID, entry.turn);
    }
    if (!steps) return;
    const running = store.runningTurn(sessionID);
    const live = this.live.get(sessionID);
    const finished = live && live.turn !== running?.id ? this.finish(sessionID) : undefined;
    if (!running && !this.live.has(sessionID) && store.serverStatus(sessionID) === 'idle') {
      this.settle(sessionID, finished);
    }
    if (!running) return;
    // The session works again: at its next idle, turns set apart are named once more (#249).
    this.namedAtIdle.delete(sessionID);
    if (running.synthetic) return;
    // A turn of a session the manager does not read by itself, asked for while it runs: the next
    // ask reads it again (P2 of verification 2).
    const asked = this.entries.get(keyOf(sessionID, running.id));
    // Not final either (m-a of review 3 of #373): its next read takes its whole files anew.
    if (asked && !this.eager(sessionID)) {
      asked.stale = true;
      asked.final = false;
    }
    if (running.paths.size === 0 && running.more === 0) return;
    // An unnamed turn is named for every session (the index keeps it right); its diff is read
    // eagerly only for roots and open sessions.
    if (running.id === UNKNOWN_TURN || this.eager(sessionID)) this.schedule(sessionID, running.id);
  }

  /**
   * The session is idle: none of its turns runs any more. Every turn of it in the cache that is not
   * final is read again (N1 of verification 2): one a resync closed while the session worked, whose
   * later steps went to an unnamed turn, or one asked for while it ran. Roots and open sessions
   * read it now, the others on the next ask. `finished` is the turn `finish` reads already.
   * A turn whose whole read failed less than `RETRY_AFTER_MS` ago is read once the time is up,
   * by a timer, not at once (X1 of #228) and not never (#249). Turns set apart (X3 of #228) are
   * named once more, once per idle (#249), so that they do not pile up unnamed.
   */
  private settle(sessionID: string, finished: Entry | undefined, timed = false): void {
    const eager = this.eager(sessionID);
    let wait: number | undefined;
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionID !== sessionID || entry.final || entry === finished) continue;
      // A failed or unavailable read has its own retry.
      if (entry.state === 'failed' || entry.state === 'unavailable') continue;
      if (entry.wholeFailed && !this.retry(entry)) {
        const left = (entry.failedAt ?? 0) + RETRY_AFTER_MS - this.now();
        // The timer waits for the latest of them: the run it makes is not re-armed.
        wait = Math.max(wait ?? left, left);
        continue;
      }
      entry.stale = true;
      if (eager) void this.ensure(entry);
    }
    // Armed by an idle only, not by its own run: turns whose whole reads keep failing at
    // different times do not keep a timer going between idles. A timer that is pending moves to
    // the latest due time of this idle, so that no turn waits for a run that never comes.
    if (wait !== undefined && !timed) {
      const pending = this.settleTimers.get(sessionID);
      if (pending !== undefined) this.timers.clear(pending);
      this.settleTimers.set(
        sessionID,
        this.timers.set(
          () => {
            this.settleTimers.delete(sessionID);
            const { store } = this.deps;
            if (this.disposed || !store.session(sessionID) || this.live.has(sessionID)) return;
            if (store.runningTurn(sessionID) || store.serverStatus(sessionID) !== 'idle') return;
            this.settle(sessionID, undefined, true);
          },
          Math.max(0, wait),
        ),
      );
    }
    if (
      !this.namedAtIdle.has(sessionID) &&
      this.deps.store.unnamedTurns(sessionID).some((turn) => turn.id !== UNKNOWN_TURN)
    ) {
      this.namedAtIdle.add(sessionID);
      if (!this.namingTimers.has(sessionID)) this.nameEnded(sessionID);
    }
  }

  private dropSession(sessionID: string): void {
    this.metadataSeen.delete(sessionID);
    this.namingFailedAt.delete(sessionID);
    const naming = this.namingTimers.get(sessionID);
    if (naming !== undefined) this.timers.clear(naming);
    this.namingTimers.delete(sessionID);
    const settling = this.settleTimers.get(sessionID);
    if (settling !== undefined) this.timers.clear(settling);
    this.settleTimers.delete(sessionID);
    this.namedAtIdle.delete(sessionID);
    const live = this.live.get(sessionID);
    if (live?.timer !== undefined) this.timers.clear(live.timer);
    this.live.delete(sessionID);
    for (const [key, entry] of [...this.entries]) {
      if (entry.sessionID !== sessionID) continue;
      this.drop(key, entry);
      this.emit(sessionID, entry.turn);
    }
  }

  /** A step of the running turn named files: one read within `COALESCE_MS`. */
  private schedule(sessionID: string, turn: string): void {
    const live = this.live.get(sessionID) ?? { turn };
    live.turn = turn;
    this.live.set(sessionID, live);
    if (live.timer !== undefined) return;
    live.timer = this.timers.set(() => {
      live.timer = undefined;
      void this.readLive(sessionID);
    }, COALESCE_MS);
  }

  private async readLive(sessionID: string): Promise<void> {
    const live = this.live.get(sessionID);
    if (!live || this.disposed) return;
    if (live.turn === UNKNOWN_TURN) {
      // One history read per `RETRY_AFTER_MS` while the turn has no name (its user message is not
      // on the latest page), not one per step (N1 of verification 2). A throttled read is tried
      // again once the time is up, while the turn runs (X2 of #228).
      const wait = this.namingWait(sessionID);
      if (wait > 0) {
        live.timer ??= this.timers.set(() => {
          live.timer = undefined;
          void this.readLive(sessionID);
        }, wait);
        return;
      }
      await this.nameTurns(sessionID);
      if (this.disposed || !this.deps.store.session(sessionID)) return;
      if (this.live.get(sessionID) !== live || live.turn === UNKNOWN_TURN) return;
    }
    const turn = live.turn;
    if (!this.eager(sessionID)) {
      // Named only: the turn is read when asked for.
      this.live.delete(sessionID);
      return;
    }
    const entry = this.entryOf(sessionID, turn);
    entry.indexed = this.deps.store.reviewTurn(sessionID, turn) !== undefined;
    entry.stale = true;
    await this.ensure(entry);
  }

  /** How long naming must wait after it last failed (ms); 0: it may run now. */
  private namingWait(sessionID: string): number {
    const failedAt = this.namingFailedAt.get(sessionID);
    return failedAt === undefined ? 0 : Math.max(0, failedAt + RETRY_AFTER_MS - this.now());
  }

  /** The turn ended: one more compact read, and the whole files; returns the entry it reads. */
  private finish(sessionID: string): Entry | undefined {
    const live = this.live.get(sessionID);
    if (!live) return undefined;
    if (live.timer !== undefined) this.timers.clear(live.timer);
    this.live.delete(sessionID);
    if (live.turn === UNKNOWN_TURN) {
      this.nameEnded(sessionID);
      return undefined;
    }
    if (!this.eager(sessionID)) return undefined;
    const entry = this.entryOf(sessionID, live.turn);
    entry.final = false;
    entry.stale = true;
    void this.ensure(entry);
    return entry;
  }

  /**
   * An unnamed turn ended (X2 of #228): naming is tried once more, when the throttle allows, so
   * that a turn whose naming failed once does not stay unnamed for good. Once named, a root or an
   * open session reads it; a failure leaves it to the next naming (another unnamed turn).
   */
  private nameEnded(sessionID: string): void {
    const pending = this.namingTimers.get(sessionID);
    if (pending !== undefined) this.timers.clear(pending);
    this.namingTimers.set(
      sessionID,
      this.timers.set(() => {
        this.namingTimers.delete(sessionID);
        void (async () => {
          const named = await this.nameTurns(sessionID);
          if (named === undefined || this.disposed || !this.eager(sessionID)) return;
          // A turn named while it runs again is the live read's.
          if (this.live.has(sessionID) || !this.deps.store.reviewTurn(sessionID, named)) return;
          const entry = this.entryOf(sessionID, named);
          entry.indexed = true;
          entry.final = false;
          entry.stale = true;
          await this.ensure(entry);
        })();
      }, this.namingWait(sessionID)),
    );
  }

  /**
   * Names the session's unnamed turns from the latest page of its history (it connected in the
   * middle of a turn, or a resync found the session working), in one read:
   * - a turn whose step is on the page is that step's turn (X3 of #228): a turn set apart is
   *   named only so, and merged only into the turn its steps belong to;
   * - else `UNKNOWN_TURN`, if it is the newest turn of the index and no resync closed it, is the
   *   newest turn of the page that has not ended.
   * Returns the name `UNKNOWN_TURN` got, if any; a failed read, or no name for it, is remembered
   * (`namingFailedAt`) and tried again after `RETRY_AFTER_MS`.
   */
  private async nameTurns(sessionID: string): Promise<string | undefined> {
    const { store } = this.deps;
    const client = this.deps.client();
    const unnamed = store.unnamedTurns(sessionID);
    if (!client || unnamed.length === 0) return undefined;
    let history: HistoryTurn[];
    try {
      history = turnsOf(historyOf(await client.messages(sessionID)));
    } catch (error) {
      this.deps.log.debug(
        `Could not name the running turn of session ${sessionID}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.namingFailedAt.set(sessionID, this.now());
      return undefined;
    }
    if (this.disposed || !store.session(sessionID)) return undefined;
    const turnOf = new Map<string, string>();
    for (const turn of history) {
      if (turn.synthetic) continue;
      for (const message of turn.messages) turnOf.set(message, turn.id);
    }
    let named: string | undefined;
    for (const turn of unnamed) {
      const id = turn.id;
      // Named, replaced or gone while the history was read.
      if (store.reviewTurn(sessionID, id) !== turn) continue;
      let name: string | undefined;
      for (const step of turn.steps) {
        name = turnOf.get(step);
        if (name !== undefined) break;
      }
      // Without a step on the page, only the newest unnamed turn is named after the newest turn
      // that has not ended, and not one a resync closed: the session may have begun another turn
      // while the stream was down (X3 of #228).
      if (
        name === undefined &&
        id === UNKNOWN_TURN &&
        turn.resynced !== true &&
        store.reviewTurns(sessionID).at(-1) === turn
      ) {
        name = history.findLast((candidate) => !candidate.synthetic && !candidate.ended)?.id;
      }
      if (name === undefined) continue;
      if (id === UNKNOWN_TURN) {
        named = name;
        // The live read follows the turn under its name, so that the store's change does not end it.
        const live = this.live.get(sessionID);
        if (live?.turn === UNKNOWN_TURN) live.turn = name;
      }
      store.nameTurn(sessionID, name, id);
    }
    if (named === undefined) this.namingFailedAt.set(sessionID, this.now());
    else this.namingFailedAt.delete(sessionID);
    return named;
  }
}
