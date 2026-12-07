// The review manager (SPEC-CHG-01, -02 data; FR-CHG-01, -18): what the agent changed, per session
// and turn, read from OpenCode's turn diff (`GET /api/session/{sessionID}/diff`).
//
// - A turn is named by the ID of the user message that started it (`from` of the diff). The store's
//   review index (F5) says which turns of which sessions changed files; for a session with a chat
//   editor its history says it too (`turnsOf`). A synthetic turn (a subagent's result) has no
//   diff: `unavailable` (`probes-review` P4).
// - While a turn runs, every `step.ended` with files reads its diff with 3 lines of context, at
//   most one read per session every 250 ms (a burst of steps is one read, or two if steps come
//   while it runs). When the turn ends it reads it once more, and once the whole files (no
//   `context`, one hunk per file). Eagerly only for root sessions and sessions with a chat editor;
//   any other turn is read when asked for (`changes`). A turn that ended and has both reads is
//   final: snapshots do not change, so nothing reads it again.
// - The cache is bounded: at most `MAX_CACHED_TURNS` turns and `MAX_CACHED_CHARS` characters of
//   patches, the least recently used go first and are read again when asked for.
// - A resync reads again what is not final; a deleted session, a turn that leaves the index (a
//   committed revert, `probes-review` P7) or the cap takes its cache along.
// - No snapshots (no Git, `snapshots: false`): the diff is `[]` and the steps have no snapshot:
//   `snapshotsOff` (F4, P5).
// - Kinds per change (FR-CHG-18): OpenCode's sign of a binary file is an empty patch with 0/0
//   counts; a whole-file patch without a hunk but with counts is past the 10 MB cap of one call
//   (`truncated`: no "before" side, the compact patch stands in); a file larger than
//   `opencode.diff.maxTextSizeKB` gets no text diff (`tooLarge`).
// - The webview asks for a diff by `(sessionID, turn, path)`; the manager answers only for a change
//   it lists (`hasChange`), from the patches OpenCode sent: no path of the webview is ever read.
// - Review states (decision 5 of #16) live in the session's metadata (states.ts).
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
  type ViewChange,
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
import { type IndexedTurn, type StoreChange, UNKNOWN_TURN } from '../store/state';
import {
  type ReviewState,
  reviewOf,
  type ReviewStates,
  type StoredReview,
  stateOf,
} from './states';

/** Steps that end within this time are one read of the running turn (ms). */
export const COALESCE_MS = 250;
/** The lines of context of the compact diff (SPEC-CHG-03). */
export const COMPACT_CONTEXT = 3;
/** The cache keeps at most this many turns ... */
export const MAX_CACHED_TURNS = 100;
/** ... and at most this many characters of patches. */
export const MAX_CACHED_CHARS = 32 * 1024 * 1024;
/** A read that failed is tried again on the next ask after this long (ms). */
export const RETRY_AFTER_MS = 5_000;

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
  reviewTurn(sessionID: string, turnID: string): IndexedTurn | undefined;
  runningTurn(sessionID: string): IndexedTurn | undefined;
  snapshots(sessionID: string): boolean | undefined;
  isOpen(sessionID: string): boolean;
  nameTurn(sessionID: string, turnID: string): void;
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
  /** The last whole-file read. */
  whole?: Map<string, FileDiff>;
  final: boolean;
  /** Read again on the next ask (a resync, a step, the turn's end). */
  stale: boolean;
  state: ViewChangesState;
  failedAt?: number;
  chars: number;
  reading?: Promise<void>;
  /** Asked again while a read ran: one more read after it. */
  again: boolean;
}

const keyOf = (sessionID: string, turn: string) => JSON.stringify([sessionID, turn]);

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

/** A whole-file patch past the 10 MB cap of one call: a header without a hunk, counts kept (P2). */
export const isTruncated = (diff: FileDiff) =>
  !hasHunk(diff.patch) && diff.additions + diff.deletions > 0;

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
 * A patch cut for the webview (SPEC-CHG-03): at most `maxLines` lines and `maxChars` characters,
 * whole lines only, except a first line longer than `maxChars`, which is cut (`cutLine`).
 * `moreLines` counts the lines left out.
 */
export function cutPatch(
  patch: string,
  maxLines = MAX_DIFF_LINES,
  maxChars = MAX_DIFF_CHARS,
): { patch: string; moreLines?: number; cutLine?: true } {
  const lines = patch.split('\n');
  // The newline after the last line is no line of its own.
  if (lines.at(-1) === '') lines.pop();
  let chars = 0;
  let taken = 0;
  let cutLine: true | undefined;
  for (const line of lines) {
    if (taken >= maxLines) break;
    if (chars + line.length + 1 > maxChars) {
      if (taken === 0) {
        taken = 1;
        cutLine = true;
      }
      break;
    }
    chars += line.length + 1;
    taken++;
  }
  if (taken === lines.length) return { patch };
  const kept = lines.slice(0, taken);
  if (cutLine) kept[0] = (kept[0] ?? '').slice(0, maxChars);
  const cut: { patch: string; moreLines?: number; cutLine?: true } = {
    patch: `${kept.join('\n')}\n`,
  };
  if (lines.length > taken) cut.moreLines = lines.length - taken;
  if (cutLine) cut.cutLine = true;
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
  /** The running turn each session reads eagerly, with its timer. */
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
  private disposed = false;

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
    this.entries.clear();
    this.listeners.clear();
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
    if (this.disposed || !this.deps.store.session(sessionID) || turn === UNKNOWN_TURN) {
      return undefined;
    }
    const entry = this.entries.get(keyOf(sessionID, turn));
    if (entry) {
      this.use(entry);
      const retry =
        entry.state === 'failed' && this.now() - (entry.failedAt ?? 0) >= RETRY_AFTER_MS;
      if (entry.stale || retry) void this.ensure(entry);
      return this.turnChanges(entry);
    }
    const info = this.info(sessionID, turn);
    if (info.synthetic) return this.empty(sessionID, turn, 'unavailable');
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
   * `MAX_VIEW_CHANGES` rows, with their review states.
   */
  viewChanges(sessionID: string, turn: string): ViewTurnChanges | undefined {
    const changes = this.changes(sessionID, turn);
    if (!changes) return undefined;
    const max = this.deps.maxTextBytes();
    const review = this.review(sessionID);
    const at = this.info(sessionID, turn).at;
    const files = changes.changes.slice(0, MAX_VIEW_CHANGES).map((change): ViewChange => {
      const view: ViewChange = {
        path: change.path,
        kind: change.kind,
        added: change.added,
        removed: change.removed,
        state: stateOf(review, turn, change.path, at),
      };
      if (change.binary) view.binary = true;
      if (change.size !== undefined) {
        view.size = change.size;
        if (change.size > max) view.tooLarge = true;
      }
      return view;
    });
    const view: ViewTurnChanges = { turn, state: changes.state, files };
    if (changes.changes.length > MAX_VIEW_CHANGES) {
      view.moreChanges = changes.changes.length - MAX_VIEW_CHANGES;
    }
    return view;
  }

  /** Whether the manager lists this change (the check of every webview message that names one). */
  hasChange(sessionID: string, turn: string, path: string): boolean {
    const entry = this.entries.get(keyOf(sessionID, turn));
    return entry !== undefined && this.find(entry, path) !== undefined;
  }

  /** The review state of a change (decision 5 of #16). */
  stateOf(sessionID: string, turn: string, path: string): ReviewState {
    return stateOf(this.review(sessionID), turn, path, this.info(sessionID, turn).at);
  }

  /** When the turn started, if the index or the history knows it (the review states keep it). */
  turnStart(sessionID: string, turn: string): number | undefined {
    return this.info(sessionID, turn).at;
  }

  /**
   * Sets the review states of changes of a turn (decision 5 of #16), in one metadata write per
   * burst; paths the manager does not list are left out. Resolves once written; rejects if the
   * write failed.
   */
  async setStates(
    sessionID: string,
    turn: string,
    files: ReadonlyMap<string, ReviewState>,
  ): Promise<void> {
    const { states } = this.deps;
    const listed = new Map([...files].filter(([path]) => this.hasChange(sessionID, turn, path)));
    if (!states || listed.size === 0) return;
    await states.set(sessionID, turn, this.turnStart(sessionID, turn) ?? this.now(), listed);
  }

  /**
   * The patch of one change for the webview (SPEC-CHG-03), cut to `MAX_DIFF_LINES` lines and
   * `MAX_DIFF_CHARS` characters. `whole` reads the whole files once if the turn has no such read
   * yet. Undefined for a change the manager does not list.
   */
  async diff(
    sessionID: string,
    turn: string,
    path: string,
    view: DiffView,
  ): Promise<DiffAnswer | undefined> {
    const entry = this.entries.get(keyOf(sessionID, turn));
    if (!entry || this.find(entry, path) === undefined) return undefined;
    this.use(entry);
    if (view === 'whole' && !entry.whole) await this.readWhole(entry);
    if (this.entries.get(keyOf(sessionID, turn)) !== entry)
      return { turn, path, view, reason: 'gone' };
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
      if (whole && !isTruncated(whole)) return { turn, path, view, ...cutPatch(whole.patch) };
      if (!compact) return { turn, path, view, reason: whole ? 'truncated' : 'failed' };
      return { turn, path, view: 'compact', reason: 'truncated', ...cutPatch(compact.patch) };
    }
    if (!compact) return { turn, path, view, reason: 'failed' };
    return { turn, path, view, ...cutPatch(compact.patch) };
  }

  // Internals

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
      review = reviewOf(metadata);
      this.reviews.set(metadata, review);
    }
    return review;
  }

  /** What the index and the history say of a turn. */
  private info(
    sessionID: string,
    turn: string,
  ): { at?: number; synthetic: boolean; empty?: boolean; running: boolean } {
    const { store } = this.deps;
    const indexed = store.reviewTurn(sessionID, turn);
    const history: HistoryTurn | undefined = turnsOf(store.messages(sessionID)).find(
      (candidate) => candidate.id === turn,
    );
    const running =
      store.runningTurn(sessionID)?.id === turn ||
      (history !== undefined && !history.ended && store.serverStatus(sessionID) !== 'idle');
    const info: { at?: number; synthetic: boolean; empty?: boolean; running: boolean } = {
      synthetic: indexed?.synthetic === true || history?.synthetic === true,
      running,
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
      };
      this.entries.set(key, entry);
    }
    this.use(entry);
    return entry;
  }

  /** The most recently used entry goes last. */
  private use(entry: Entry): void {
    const key = keyOf(entry.sessionID, entry.turn);
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private find(entry: Entry, path: string): Change | undefined {
    return this.turnChanges(entry).changes.find((change) => change.path === path);
  }

  private turnChanges(entry: Entry): TurnChanges {
    const changes: Change[] = [];
    const seen = new Set<string>();
    const add = (diff: FileDiff) => {
      if (seen.has(diff.file)) return;
      seen.add(diff.file);
      const whole = entry.whole?.get(diff.file);
      const counts = whole ?? diff;
      const change: Change = {
        path: diff.file,
        kind: counts.status,
        added: counts.additions,
        removed: counts.deletions,
        binary: isBinary(counts),
        truncated: whole !== undefined && isTruncated(whole),
      };
      if (whole && !change.binary && !change.truncated) {
        change.size = sideBytes(whole.patch, whole.status === 'deleted' ? 'before' : 'after');
      }
      changes.push(change);
    };
    for (const diff of entry.compact ?? []) add(diff);
    for (const diff of entry.whole?.values() ?? []) add(diff);
    return {
      sessionID: entry.sessionID,
      turn: entry.turn,
      state: entry.state,
      changes,
      final: entry.final,
      reading: entry.reading !== undefined,
    };
  }

  private setChars(entry: Entry): void {
    const chars =
      (entry.compact ?? []).reduce((n, diff) => n + diff.patch.length, 0) +
      [...(entry.whole?.values() ?? [])].reduce((n, diff) => n + diff.patch.length, 0);
    this.chars += chars - entry.chars;
    entry.chars = chars;
  }

  /** Drops the least recently used turns past the bounds; never one being read, never `keep`. */
  private evict(keep: Entry): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxTurns && this.chars <= this.maxChars) return;
      if (entry === keep || entry.reading) continue;
      this.remove(key, entry);
    }
  }

  private remove(key: string, entry: Entry): void {
    this.entries.delete(key);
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
      if (entry.again && this.entries.get(keyOf(entry.sessionID, entry.turn)) === entry) {
        entry.again = false;
        entry.stale = true;
        void this.ensure(entry);
      }
    });
    entry.reading = reading;
    return reading;
  }

  private async read(entry: Entry): Promise<void> {
    const { sessionID, turn } = entry;
    const running = this.info(sessionID, turn).running;
    entry.stale = false;
    entry.again = false;
    const compact = await this.fetch(entry, COMPACT_CONTEXT);
    if (!compact) return this.done(entry);
    entry.compact = compact;
    if (compact.length === 0 && this.deps.store.snapshots(sessionID) === false) {
      entry.state = 'snapshotsOff';
    } else {
      entry.state = 'ready';
    }
    if (!running && !entry.again) {
      const whole = await this.fetch(entry, undefined);
      if (whole) {
        entry.whole = new Map(whole.map((diff) => [diff.file, diff]));
        entry.final = !entry.again && !this.info(sessionID, turn).running;
      }
    }
    this.done(entry);
  }

  /** The whole files of a turn for a `whole` view while it runs (not final). */
  private async readWhole(entry: Entry): Promise<void> {
    const whole = await this.fetch(entry, undefined);
    if (!whole) return;
    entry.whole = new Map(whole.map((diff) => [diff.file, diff]));
    this.done(entry);
  }

  private done(entry: Entry): void {
    if (this.disposed || this.entries.get(keyOf(entry.sessionID, entry.turn)) !== entry) return;
    this.setChars(entry);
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
    const query: DiffQuery = { from: entry.turn };
    if (context !== undefined) query.context = context;
    try {
      const raw = await client.sessionDiff(entry.sessionID, query);
      return raw.map(parseFileDiff).filter((diff): diff is FileDiff => diff !== undefined);
    } catch (error) {
      if (error instanceof OpenCodeError && (error.status === 404 || error.status === 400)) {
        // An unknown or reverted message, or no user message: no diff names this turn.
        entry.state = 'unavailable';
        entry.final = true;
        entry.compact = [];
        entry.whole = undefined;
        this.deps.log.debug(
          `No diff of a turn of session ${entry.sessionID}: ${String(error.status)} ${error.type}`,
        );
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
    }
  }

  /** Whether the manager reads a session's running turn by itself: roots and open sessions. */
  private eager(sessionID: string): boolean {
    const { store } = this.deps;
    return store.session(sessionID)?.parentID === undefined || store.isOpen(sessionID);
  }

  private onStoreChange(change: StoreChange): void {
    if (this.disposed) return;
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
      this.remove(key, entry);
      this.emit(sessionID, entry.turn);
    }
    if (!steps) return;
    const running = store.runningTurn(sessionID);
    const live = this.live.get(sessionID);
    if (live && live.turn !== running?.id) this.finish(sessionID);
    if (
      running &&
      !running.synthetic &&
      (running.paths.size > 0 || running.more > 0) &&
      this.eager(sessionID)
    ) {
      this.schedule(sessionID, running.id);
    }
  }

  private dropSession(sessionID: string): void {
    this.metadataSeen.delete(sessionID);
    const live = this.live.get(sessionID);
    if (live?.timer !== undefined) this.timers.clear(live.timer);
    this.live.delete(sessionID);
    for (const [key, entry] of [...this.entries]) {
      if (entry.sessionID !== sessionID) continue;
      this.remove(key, entry);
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
    let turn = live.turn;
    if (turn === UNKNOWN_TURN) {
      const named = await this.nameRunningTurn(sessionID);
      if (named === undefined || this.live.get(sessionID) !== live) return;
      live.turn = named;
      turn = named;
      this.deps.store.nameTurn(sessionID, named);
    }
    const entry = this.entryOf(sessionID, turn);
    entry.indexed = this.deps.store.reviewTurn(sessionID, turn) !== undefined;
    entry.stale = true;
    await this.ensure(entry);
  }

  /** The turn ended: one more compact read, and the whole files. */
  private finish(sessionID: string): void {
    const live = this.live.get(sessionID);
    if (!live) return;
    if (live.timer !== undefined) this.timers.clear(live.timer);
    this.live.delete(sessionID);
    if (live.turn === UNKNOWN_TURN) return;
    const entry = this.entryOf(sessionID, live.turn);
    entry.stale = true;
    void this.ensure(entry);
  }

  /**
   * The user message of a running turn the extension saw only in the middle (it connected then):
   * the latest page of the history names it.
   */
  private async nameRunningTurn(sessionID: string): Promise<string | undefined> {
    const client = this.deps.client();
    if (!client) return undefined;
    try {
      const turns = turnsOf(historyOf(await client.messages(sessionID)));
      return turns.findLast((turn) => !turn.synthetic && !turn.ended)?.id;
    } catch (error) {
      this.deps.log.debug(
        `Could not name the running turn of session ${sessionID}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }
}
