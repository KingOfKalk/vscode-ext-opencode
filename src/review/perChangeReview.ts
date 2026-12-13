// Review mode "per change" in the review states (SPEC-CHG-06, SPEC-CHG-09, SPEC-CHG-10; FR-CHG-16,
// FR-CHG-11, FR-CHG-21; #359, decision 1 of the v0.7.0 plan on #18): which held edits the user
// accepted on their cards count as reviewed in the task result, and why the other rows wait.
//
// - Accepted calls: an edit request held for review that the user accepted on its card in this
//   window (`PermissionBroker.accept`) is recorded with its call and, per file, the request's path
//   and a hash of its patch. The records of a running turn are kept in the workspace state until the
//   turn's states are written, so a reload keeps them; another window has none and over-marks.
//   At most `MAX_ACCEPTED_CALLS` (the oldest go: those edits stay to review).
// - The judgement (`judgeTurn`, pure): once a turn of a session has ended, a (turn, path) is
//   `accepted` only if every write to it in the turn came through a card accepted in this window,
//   each such call's result equals its request (F8: a formatter changes the result of `edit` and
//   `patch`; a `write` has no result to compare and never counts), and no other step wrote it: a
//   step whose `files` name it without such a call, a step with a shell call or any tool that is not
//   known to only read (also a subagent call), a write by another session of the chat's tree while
//   the turn ran, or a save of the user's while it ran. Anything uncertain stays unreviewed
//   (over-mark, never under-mark). The `accepted` states go through the review manager
//   (`setStates`, one write per turn), only for paths the turn's diff lists and that have no state.
// - Marks on the rows (`ViewChange.marks`): "Written without review" (an edit, write or patch call
//   that ran in a "per change" session, or a session below one, without a held request answered
//   `once`: a saved edit approval, the switch window, the child race; M5 of review 1 of #365),
//   "Changed by formatter" (an accepted `edit` or `patch` whose result differs from its request),
//   "Changed after you accepted it" (another writer of a file a card was accepted for). They are
//   built for every session of the tree from the turn's history (the store's, else read from
//   OpenCode, also for a turn that started before this window), and kept with the accepted calls
//   in the workspace state: a reload keeps them; another window, which did not see the `once`
//   answers, marks more.
// - Waiting at the task end: the task-end check of the summary asks `settle` first, which judges
//   the turns that ended in sessions whose history the store holds right then, so a task whose
//   edits were all accepted on their cards says "finished" without a flag. Until their write is in
//   the record, those states are an overlay (`overlay`) of the review states the manager and the
//   summary read; no `done` is written on the strength of an overlay (summary.ts), and a write that
//   fails drops it (the rows wait again).
// Logs name session, request and call IDs and counts, never a path or a patch. No VS Code API here:
// the unit tests drive it with a real store and fakes.
import { createHash } from 'node:crypto';
import { isRecord, type Json, str } from '../api/json';
import { comparablePath, heldFilesOf } from '../permissions/held';
import {
  type AssistantMessage,
  type Message,
  parseMessage,
  type PermissionRequest,
  type ServerStatus,
  type SessionRecord,
  type ToolPart,
  turnsOf,
} from '../store/model';
import { type IndexedTurn, isBefore, isUnnamed, type StoreChange } from '../store/state';
import { splitRange, type ViewChangeMark } from '../chat/protocol';
import { type ReviewState, reviewOf, type StoredReview } from './states';

/** A mark of a row (SPEC-CHG-09): why a change of a "per change" session waits for review. */
export type ReviewMark = ViewChangeMark;

/** The marks in the order a row shows them. */
export const REVIEW_MARKS: readonly ReviewMark[] = ['withoutReview', 'formatter', 'afterAccept'];

/** At most this many accepted calls are kept; the oldest go first (their edits stay to review). */
export const MAX_ACCEPTED_CALLS = 2000;

/** At most this many files of one accepted call are kept; a call with more never counts whole. */
export const MAX_CALL_FILES = 1000;

/** At most this many calls answered `once` are kept (for "Written without review"). */
export const MAX_ONCE_CALLS = 4000;

/** At most this many turns keep their marks, and this many marked paths in all; the oldest go. */
export const MAX_MARKED_TURNS = 500;
export const MAX_MARKED_PATHS = 20_000;

/** At most this many pages of a history are read to find a turn's start (50 messages each). */
export const MAX_HISTORY_PAGES = 20;

/** At most this many other sessions of a tree are read after a reload; past them, nothing counts. */
export const MAX_OTHER_SESSIONS = 100;

/** At most this many judgements read histories at once. */
export const MAX_JUDGING = 4;

/** A judged write that never shows in the record leaves the overlay after this long (ms). */
export const OVERLAY_TTL_MS = 30_000;

/** The edit tools (all ask as action `edit`, P1). */
const EDIT_TOOLS: ReadonlySet<string> = new Set(['edit', 'write', 'patch']);

/**
 * Tools that only read or ask (they never write a file): a step with any other tool besides an
 * accepted edit (a shell call, a subagent, an MCP tool, a tool this version does not know) may have
 * written anything its `files` name.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'list',
  'glob',
  'grep',
  'webfetch',
  'websearch',
  'codesearch',
  'todoread',
  'todowrite',
  'question',
  'skill',
]);

/** The error types of an edit call that never ran: nothing was written. */
const NEVER_RAN: ReadonlySet<string> = new Set(['permission.rejected']);

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);

const callKey = (sessionID: string, callID: string) => `${sessionID}\u0000${callID}`;
const turnKey = (sessionID: string, turnID: string) => `${sessionID}\u0000${turnID}`;

/** One file of an accepted call: the path the request names, its patch's hash, a move's old path. */
export interface AcceptedFile {
  path: string;
  hash: string;
  from?: string;
}

/** A held edit the user accepted on its card in this window. */
export interface AcceptedCall {
  sessionID: string;
  requestID: string;
  /** The step (assistant message) and the call that asked. */
  messageID: string;
  callID: string;
  at: number;
  /** As the request named them, comparable (`comparablePath` with the session's folder). */
  files: AcceptedFile[];
  /** The request had files this record does not keep (past `MAX_CALL_FILES`, no path or patch). */
  partial?: true;
}

/** What the judgement of one turn needs (`judgeTurn`). */
export interface JudgeInput {
  /** The turn's steps (assistant messages), in order. */
  steps: readonly AssistantMessage[];
  /** The accepted calls of the session, by call ID. */
  accepted: ReadonlyMap<string, AcceptedCall>;
  /** Whether a request of this call was answered `once` (by anyone, as this window saw it). */
  once(callID: string): boolean;
  /** The session's folder, to compare the calls' paths with the steps' files. */
  directory: string | undefined;
  /** What other sessions of the tree changed while the turn ran; `all`: not known. */
  others: ReadonlySet<string> | 'all';
  /** What the user saved while the turn ran; `all`: more than the index kept. */
  saved: ReadonlySet<string> | 'all';
  /** The session (or one above it) is in "per change": its unreviewed writes are marked. */
  perChange: boolean;
}

/** What a turn's judgement found. */
export interface Judgement {
  /** The paths that count as `accepted` (decision 1). */
  accepted: Set<string>;
  /** The marks of the turn's paths. */
  marks: Map<string, Set<ReviewMark>>;
  /** Every step of the turn had ended: without that, nothing is accepted. */
  complete: boolean;
}

const addMark = (marks: Map<string, Set<ReviewMark>>, path: string, mark: ReviewMark) => {
  let set = marks.get(path);
  if (!set) {
    set = new Set();
    marks.set(path, set);
  }
  set.add(mark);
};

/** The paths a completed edit tool call wrote: its result's files (with a move's old path), else its input's path. */
function writtenPaths(part: ToolPart, directory: string | undefined): string[] {
  const paths: string[] = [];
  const metadata = isRecord(part.metadata) ? part.metadata : undefined;
  if (metadata && Array.isArray(metadata.files)) {
    const fake: PermissionRequest = {
      id: part.id,
      sessionID: '',
      action: 'edit',
      resources: [],
      save: [],
      raw: { metadata },
    };
    for (const file of heldFilesOf(fake, directory) ?? []) {
      if (file.path !== '') paths.push(comparablePath(file.path, directory));
      if (file.from !== undefined) paths.push(comparablePath(file.from, directory));
    }
  }
  if (paths.length > 0) return paths;
  const input = isRecord(part.input) ? part.input : {};
  const path = str(input.filePath) ?? str(input.path);
  return path === undefined || path === '' ? [] : [comparablePath(path, directory)];
}

/** The files of a completed call's result, by comparable path, with their patches' hashes. */
function resultFiles(
  part: ToolPart,
  directory: string | undefined,
): Map<string, string> | undefined {
  const metadata = isRecord(part.metadata) ? part.metadata : undefined;
  if (!metadata || metadata.truncated === true || !Array.isArray(metadata.files)) return undefined;
  const fake: PermissionRequest = {
    id: part.id,
    sessionID: '',
    action: 'edit',
    resources: [],
    save: [],
    raw: { metadata },
  };
  const files = new Map<string, string>();
  for (const file of heldFilesOf(fake, directory) ?? []) {
    if (file.path === '' || file.patch === '') return undefined;
    files.set(comparablePath(file.path, directory), hashOf(file.patch));
  }
  return files;
}

/**
 * Judges one turn that ended (decision 1, F8): which of its paths count as `accepted`, and the
 * marks of its paths. Pure. Over-mark, never under-mark: whatever cannot be told stays unreviewed.
 */
export function judgeTurn(input: JudgeInput): Judgement {
  const { directory } = input;
  const covered = new Set<string>();
  const blocked = new Set<string>();
  const formatted = new Set<string>();
  const marks = new Map<string, Set<ReviewMark>>();
  let blockAll = false;
  let complete = true;
  const norm = (path: string) => comparablePath(path, directory);
  for (const step of input.steps) {
    if (!step.complete) complete = false;
    const stepCovered = new Set<string>();
    const stepBlocked = new Set<string>();
    let dirty = false;
    for (const part of step.parts) {
      if (part.kind !== 'tool') continue;
      if (!EDIT_TOOLS.has(part.name)) {
        if (!READ_ONLY_TOOLS.has(part.name)) dirty = true;
        continue;
      }
      const call = input.accepted.get(part.id);
      if (part.status !== 'completed') {
        // Rejected (also by the step's cascade), or stopped while held (P6): it never ran.
        const type = part.error?.type;
        if (part.status === 'error' && type !== undefined) {
          if (NEVER_RAN.has(type)) continue;
          if (type === 'aborted' && call === undefined) continue;
        }
        dirty = true;
        continue;
      }
      const paths = writtenPaths(part, directory);
      if (call === undefined) {
        // Ran without a card accepted here: stays to review, and is marked where no request of it
        // was answered `once` (a bypass; another window's Accept is not this window's, M5).
        if (paths.length === 0) dirty = true;
        for (const path of paths) {
          stepBlocked.add(path);
          if (input.perChange && !input.once(part.id)) addMark(marks, path, 'withoutReview');
        }
        continue;
      }
      const result =
        part.name === 'write' || call.partial ? undefined : resultFiles(part, directory);
      if (result === undefined) {
        // A `write` (no result to compare, F8), a result that is cut or unreadable, a request kept
        // in part: stays to review.
        for (const path of paths) stepBlocked.add(path);
        for (const file of call.files) {
          stepBlocked.add(file.path);
          if (file.from !== undefined) stepBlocked.add(file.from);
        }
        if (paths.length === 0 && call.files.length === 0) dirty = true;
        continue;
      }
      const asked = new Set<string>();
      for (const file of call.files) {
        asked.add(file.path);
        const hash = result.get(file.path);
        if (hash === file.hash) {
          stepCovered.add(file.path);
          if (file.from !== undefined) stepCovered.add(file.from);
        } else {
          // The result differs from what the card showed: a formatter, or a file it did not show.
          stepBlocked.add(file.path);
          if (file.from !== undefined) stepBlocked.add(file.from);
          if (hash !== undefined) formatted.add(file.path);
        }
      }
      for (const path of result.keys()) {
        if (asked.has(path)) continue;
        stepBlocked.add(path);
        formatted.add(path);
      }
    }
    const files = step.files?.map(norm);
    if (dirty) {
      // A tool that may have written anything: what the step changed is not known to be reviewed.
      if (files === undefined) blockAll = true;
      else for (const path of files) stepBlocked.add(path);
      for (const path of stepCovered) stepBlocked.add(path);
    }
    // A step whose files name a path no accepted call of it wrote: another writer.
    if (files !== undefined)
      for (const path of files) if (!stepCovered.has(path)) stepBlocked.add(path);
    for (const path of stepCovered) covered.add(path);
    for (const path of stepBlocked) blocked.add(path);
  }
  if (input.others === 'all' || input.saved === 'all') blockAll = true;
  else {
    for (const path of covered) {
      if (input.others.has(path) || input.saved.has(path)) blocked.add(path);
    }
  }
  for (const path of formatted) addMark(marks, path, 'formatter');
  const accepted = new Set<string>();
  for (const path of covered) {
    if (!complete || blockAll || blocked.has(path)) {
      if (!formatted.has(path)) addMark(marks, path, 'afterAccept');
      continue;
    }
    accepted.add(path);
  }
  return { accepted, marks, complete };
}

/** What a history page gives (`ApiClient.messagePage`). */
export interface ReviewHistoryClient {
  messagePage(
    sessionID: string,
    options?: { cursor?: string; signal?: AbortSignal },
  ): Promise<{ messages: Json[]; older?: string }>;
}

/** What is needed of the session store (`SessionStore` has all of it). */
export interface PerChangeReviewStore {
  session(id: string): SessionRecord | undefined;
  sessions(): SessionRecord[];
  serverStatus(id: string): ServerStatus;
  messages(sessionID: string): readonly Message[];
  isOpen(sessionID: string): boolean;
  reviewTurns(sessionID: string): readonly IndexedTurn[];
  ancestry(id: string): string[];
  descendants(id: string): { id: string; depth: number }[];
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

/** What is needed of the review manager (`ReviewManager` has both). */
export interface PerChangeReviewStates {
  setStates(
    sessionID: string,
    turn: string,
    files: ReadonlyMap<string, ReviewState>,
  ): Promise<void>;
  stateOf(sessionID: string, turn: string, path: string): ReviewState;
}

export interface PerChangeReviewDeps {
  store: PerChangeReviewStore;
  client: () => ReviewHistoryClient | undefined;
  states: PerChangeReviewStates;
  /** Whether the session is in review mode "per change" (its own or one above it). */
  perChange(sessionID: string): boolean;
  /** The workspace state (`opencode.review.perChange`). */
  persist?: { load(): unknown; save(value: Json): void | PromiseLike<void> };
  log: { debug(message: string): void; info(message: string): void; warn(message: string): void };
  now?: () => number;
  /** Runs the scan after the store change that asked for it (default `queueMicrotask`). */
  defer?: (run: () => void) => void;
}

/** The marks of one judged turn. */
interface TurnMarks {
  sessionID: string;
  turnID: string;
  at: number;
  marks: Map<string, ReviewMark[]>;
}

/** Accepted states judged but not in the record yet, per turn. */
export interface Pending {
  at: number;
  paths: Set<string>;
  /** The write went through: the entry goes once the record shows it, or after `OVERLAY_TTL_MS`. */
  written?: number;
}

/** A turn of a history: its steps, whether it ended, when it started. */
interface LoadedTurn {
  id: string;
  at: number;
  ended: boolean;
  steps: AssistantMessage[];
}

function markList(raw: unknown): ReviewMark[] {
  if (!Array.isArray(raw)) return [];
  return REVIEW_MARKS.filter((mark) => raw.includes(mark));
}

export class PerChangeReview {
  private readonly calls = new Map<string, AcceptedCall>();
  private readonly once = new Set<string>();
  private readonly marks = new Map<string, TurnMarks>();
  private readonly judged = new Set<string>();
  private readonly pending = new Map<string, Map<string, Pending>>();
  private readonly running = new Set<string>();
  private readonly again = new Set<string>();
  private readonly listeners = new Set<(sessionID: string) => void>();
  private readonly subscription: { dispose(): void };
  private readonly startedAt: number;
  private scheduled = false;
  private disposed = false;
  private saved = '';

  constructor(private readonly deps: PerChangeReviewDeps) {
    this.startedAt = this.now();
    this.load();
    this.subscription = deps.store.onDidChange((change) => this.storeChanged(change));
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.listeners.clear();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Called with a session whose overlay or marks changed. */
  onDidChange(listener: (sessionID: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private emit(sessionID: string): void {
    for (const listener of [...this.listeners]) listener(sessionID);
  }

  /**
   * Records a held edit the user accepted on its card in this window (`PermissionBroker.accept`),
   * before the reply goes; `forget` takes it back if the reply did not go.
   */
  accepted(request: PermissionRequest): void {
    if (this.disposed || request.source === undefined) return;
    const directory = this.deps.store.session(request.sessionID)?.directory;
    const files: AcceptedFile[] = [];
    let partial = false;
    const held = heldFilesOf(request, directory);
    if (held === undefined) partial = true;
    for (const file of held ?? []) {
      if (file.path === '' || file.patch === '' || files.length >= MAX_CALL_FILES) {
        partial = true;
        continue;
      }
      const one: AcceptedFile = {
        path: comparablePath(file.path, directory),
        hash: hashOf(file.patch),
      };
      if (file.from !== undefined) one.from = comparablePath(file.from, directory);
      files.push(one);
    }
    const call: AcceptedCall = {
      sessionID: request.sessionID,
      requestID: request.id,
      messageID: request.source.messageID,
      callID: request.source.toolID,
      at: this.now(),
      files,
    };
    if (partial) call.partial = true;
    const key = callKey(request.sessionID, request.source.toolID);
    this.calls.delete(key);
    this.calls.set(key, call);
    while (this.calls.size > MAX_ACCEPTED_CALLS) {
      const oldest = this.calls.keys().next().value;
      if (oldest === undefined) break;
      this.calls.delete(oldest);
    }
    this.deps.log.debug(
      `Recorded accepted edit request ${request.id} of session ${request.sessionID}: ${String(files.length)} files`,
    );
    this.save();
  }

  /** Takes back a record whose reply did not go (`accepted` was called before it). */
  forget(request: PermissionRequest): void {
    if (request.source === undefined) return;
    const key = callKey(request.sessionID, request.source.toolID);
    if (this.calls.get(key)?.requestID !== request.id) return;
    this.calls.delete(key);
    this.save();
  }

  /** The accepted calls kept, oldest first (copies). */
  acceptedCalls(): AcceptedCall[] {
    return [...this.calls.values()].map((call) => ({ ...call, files: [...call.files] }));
  }

  /**
   * The marks of a turn's paths, or of a task's range (`from`, the separator, `to`): every judged
   * turn of the session from `from` to `to`. Undefined for a path without marks.
   */
  marksOf(sessionID: string, key: string): (path: string) => ReviewMark[] | undefined {
    const { turn, to } = splitRange(key);
    const found: TurnMarks[] = [];
    for (const one of this.marks.values()) {
      if (one.sessionID !== sessionID) continue;
      if (
        to === undefined
          ? one.turnID !== turn
          : isBefore(one.turnID, turn) || isBefore(to, one.turnID)
      ) {
        continue;
      }
      found.push(one);
    }
    if (found.length === 0) return () => undefined;
    return (path) => {
      const all = new Set<ReviewMark>();
      for (const one of found) for (const mark of one.marks.get(path) ?? []) all.add(mark);
      return all.size === 0 ? undefined : REVIEW_MARKS.filter((mark) => all.has(mark));
    };
  }

  /**
   * The accepted states judged for a session that its record (`review`) does not show yet, by
   * turn: the overlay the manager and the summary read. Entries the record shows go.
   */
  overlay(sessionID: string, review: StoredReview): ReadonlyMap<string, Pending> | undefined {
    const turns = this.pending.get(sessionID);
    if (!turns) return undefined;
    const now = this.now();
    const left = new Map<string, Pending>();
    for (const [turnID, one] of turns) {
      const files = Object.hasOwn(review.turns, turnID) ? review.turns[turnID]?.files : undefined;
      const paths = new Set(
        [...one.paths].filter((path) => files === undefined || !Object.hasOwn(files, path)),
      );
      if (paths.size === 0 || (one.written !== undefined && now - one.written > OVERLAY_TTL_MS)) {
        turns.delete(turnID);
        continue;
      }
      one.paths = paths;
      left.set(turnID, one);
    }
    if (turns.size === 0) this.pending.delete(sessionID);
    return left.size > 0 ? left : undefined;
  }

  /** Whether an overlay of these sessions stands for a write not in their record yet. */
  overlaid(sessionIDs: Iterable<string>): boolean {
    for (const id of sessionIDs) {
      if (!this.pending.has(id)) continue;
      const review = reviewOf(this.deps.store.session(id)?.metadata, this.now());
      if (this.overlay(id, review) !== undefined) return true;
    }
    return false;
  }

  /**
   * Judges now the ended turns of the tree of `rootID` whose history the store holds (the task
   * end, SPEC-CHG-06): their accepted states join the overlay at once and their writes start. A
   * turn whose window of other writers began before this window started waits for the judgement
   * that reads the other sessions' histories (`othersAfterReload`).
   */
  settle(rootID: string): void {
    if (this.disposed) return;
    const tree = [rootID, ...this.deps.store.descendants(rootID).map((one) => one.id)];
    for (const sessionID of tree) {
      if (this.running.has(sessionID) || this.deps.store.serverStatus(sessionID) !== 'idle')
        continue;
      const wanted = this.wantedTurns(sessionID);
      if (wanted.size === 0) continue;
      const turns = this.storeTurns(sessionID, wanted);
      if (turns === undefined) continue;
      const late = turns.some(
        (turn) => this.isWanted(turn, wanted) && this.anchor(sessionID, turn.at) < this.startedAt,
      );
      if (late) continue;
      this.judgeAll(sessionID, turns, wanted, this.othersNow(sessionID));
    }
  }

  // Internals

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    let changed = false;
    for (const { request, how } of change.settled) {
      if (how !== 'once' || request.source === undefined) continue;
      this.remember(callKey(request.sessionID, request.source.toolID));
      changed = true;
    }
    if (changed) this.save();
    if (change.kinds.has('sessions') && !change.reset) {
      for (const id of change.sessionIDs) if (!this.deps.store.session(id)) this.drop(id);
    }
    if (change.reset || change.kinds.has('status') || change.kinds.has('sessions')) this.schedule();
  }

  private remember(key: string): void {
    this.once.delete(key);
    this.once.add(key);
    while (this.once.size > MAX_ONCE_CALLS) {
      const oldest = this.once.values().next().value;
      if (oldest === undefined) break;
      this.once.delete(oldest);
    }
  }

  /** A deleted session takes its records and marks along. */
  private drop(sessionID: string): void {
    let changed = false;
    for (const [key, call] of this.calls) {
      if (call.sessionID === sessionID) {
        this.calls.delete(key);
        changed = true;
      }
    }
    for (const [key, one] of this.marks) {
      if (one.sessionID === sessionID) {
        this.marks.delete(key);
        changed = true;
      }
    }
    this.pending.delete(sessionID);
    if (changed) this.save();
  }

  private schedule(): void {
    if (this.scheduled || this.disposed) return;
    this.scheduled = true;
    (this.deps.defer ?? queueMicrotask)(() => {
      this.scheduled = false;
      this.scan();
    });
  }

  /** Starts a judgement for every idle session with a turn to judge, a few at a time. */
  private scan(): void {
    if (this.disposed) return;
    const sessions = new Set<string>();
    for (const call of this.calls.values()) sessions.add(call.sessionID);
    for (const session of this.deps.store.sessions()) {
      if (this.deps.perChange(session.id)) sessions.add(session.id);
    }
    for (const sessionID of sessions) {
      if (!this.deps.store.session(sessionID)) continue;
      if (this.deps.store.serverStatus(sessionID) !== 'idle') continue;
      if (this.wantedTurns(sessionID).size === 0) continue;
      if (this.running.has(sessionID)) {
        this.again.add(sessionID);
        continue;
      }
      if (this.running.size >= MAX_JUDGING) {
        this.again.add(sessionID);
        continue;
      }
      void this.judge(sessionID);
    }
  }

  /**
   * The turns of a session to judge: those of its accepted calls (by step, as far as the store
   * knows it; else every turn the history shows them in) and, in "per change", the turns of its
   * index that ended with files and were not judged yet. A map of turn IDs (or `''` for a step
   * whose turn is not known yet) to nothing.
   */
  private wantedTurns(sessionID: string): Set<string> {
    const wanted = new Set<string>();
    for (const call of this.calls.values()) {
      if (call.sessionID === sessionID) wanted.add(`step:${call.messageID}`);
    }
    if (this.deps.perChange(sessionID)) {
      for (const turn of this.deps.store.reviewTurns(sessionID)) {
        if (turn.open || turn.synthetic === true || isUnnamed(turn.id)) continue;
        if (turn.paths.size === 0 && turn.more === 0) continue;
        if (this.judged.has(turnKey(sessionID, turn.id))) continue;
        wanted.add(`turn:${turn.id}`);
      }
    }
    return wanted;
  }

  /** The session's turns from the store's history, if it holds every wanted one from its start. */
  private storeTurns(sessionID: string, wanted: ReadonlySet<string>): LoadedTurn[] | undefined {
    if (!this.deps.store.isOpen(sessionID)) return undefined;
    const messages = this.deps.store.messages(sessionID);
    if (messages.length === 0) return undefined;
    const starts = new Set(this.deps.store.reviewTurns(sessionID).map((turn) => turn.id));
    const turns = this.turnsOf(messages, starts);
    return this.covers(turns, wanted) ? turns : undefined;
  }

  /** Whether the turns hold every wanted step and turn. */
  private covers(turns: readonly LoadedTurn[], wanted: ReadonlySet<string>): boolean {
    for (const want of wanted) {
      if (want.startsWith('turn:')) {
        if (!turns.some((turn) => turn.id === want.slice(5))) return false;
      } else if (!turns.some((turn) => turn.steps.some((step) => `step:${step.id}` === want))) {
        return false;
      }
    }
    return true;
  }

  /**
   * The user turns of a history. Only an idle session is judged, so every turn of it has ended
   * (live messages have no `idle` record, and an instance that ended in a turn leaves none); a step
   * that did not end keeps its turn from counting anything (`complete`).
   */
  private turnsOf(messages: readonly Message[], starts: ReadonlySet<string>): LoadedTurn[] {
    const byId = new Map(messages.map((message) => [message.id, message]));
    const turns = turnsOf(messages, starts).filter((turn) => turn.synthetic !== true);
    return turns.map((turn) => {
      const steps = turn.messages
        .map((id) => byId.get(id))
        .filter((message): message is AssistantMessage => message?.kind === 'assistant');
      return { id: turn.id, at: turn.at, ended: true, steps };
    });
  }

  /** Reads the session's history back to the oldest wanted turn (or `MAX_HISTORY_PAGES`). */
  private async loadTurns(
    sessionID: string,
    wanted: ReadonlySet<string>,
  ): Promise<LoadedTurn[] | undefined> {
    const client = this.deps.client();
    if (!client) return undefined;
    const raw: Json[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
      const answer = await client.messagePage(sessionID, cursor === undefined ? {} : { cursor });
      raw.push(...answer.messages);
      const messages = this.parse(raw);
      const turns = this.turnsOf(messages, new Set());
      // A turn whose user message is on the pages read: complete from its start.
      if (this.covers(turns, wanted) || answer.older === undefined) return turns;
      cursor = answer.older;
    }
    const turns = this.turnsOf(this.parse(raw), new Set());
    return turns;
  }

  private parse(raw: readonly Json[]): Message[] {
    return raw
      .map(parseMessage)
      .filter((message): message is Message => message !== undefined)
      .sort((a, b) => a.time.created - b.time.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** Judges a session's wanted turns from its history (the store's, else OpenCode's). */
  private async judge(sessionID: string): Promise<void> {
    this.running.add(sessionID);
    try {
      const wanted = this.wantedTurns(sessionID);
      if (wanted.size === 0) return;
      let turns = this.storeTurns(sessionID, wanted);
      if (turns === undefined) {
        try {
          turns = await this.loadTurns(sessionID, wanted);
        } catch (error) {
          this.deps.log.debug(
            `Could not read the history of session ${sessionID} for its review states: ${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
      }
      if (this.disposed || turns === undefined || !this.deps.store.session(sessionID)) return;
      const others = await this.othersAfterReload(sessionID, turns, wanted);
      // Still idle: a turn that started meanwhile is judged when it ends.
      if (this.disposed || this.deps.store.serverStatus(sessionID) !== 'idle') return;
      this.judgeAll(sessionID, turns, wanted, others);
      this.unfound(sessionID, turns, wanted);
    } finally {
      this.running.delete(sessionID);
      if (this.again.delete(sessionID) || this.again.size > 0) this.schedule();
    }
  }

  /**
   * What the history read did not find (a turn a revert or a compaction took, one past
   * `MAX_HISTORY_PAGES`): its accepted calls go and its index turn counts as judged, so that no
   * change of the session reads the history again for it. Its edits stay to review (over-mark).
   */
  private unfound(
    sessionID: string,
    turns: readonly LoadedTurn[],
    wanted: ReadonlySet<string>,
  ): void {
    const steps = new Set(turns.flatMap((turn) => turn.steps.map((step) => step.id)));
    let changed = false;
    for (const [key, call] of this.calls) {
      if (call.sessionID !== sessionID || !wanted.has(`step:${call.messageID}`)) continue;
      if (steps.has(call.messageID)) continue;
      this.calls.delete(key);
      changed = true;
      this.deps.log.debug(
        `Accepted edit request ${call.requestID} of session ${sessionID} is not in its history`,
      );
    }
    for (const want of wanted) {
      if (want.startsWith('turn:')) this.judged.add(turnKey(sessionID, want.slice(5)));
    }
    if (changed) this.save();
  }

  /**
   * What other sessions of the tree changed, by the start of the window to look at: the store's
   * index (every session, since this window connected). `all`: an index turn past its path cap.
   */
  private othersNow(sessionID: string): (since: number) => ReadonlySet<string> | 'all' {
    const { store } = this.deps;
    const rootID = store.ancestry(sessionID).at(-1) ?? sessionID;
    const tree = [rootID, ...store.descendants(rootID).map((one) => one.id)].filter(
      (id) => id !== sessionID,
    );
    return (since) => {
      const paths = new Set<string>();
      for (const id of tree) {
        for (const turn of store.reviewTurns(id)) {
          if (turn.at < since && !turn.open) continue;
          if (turn.more > 0) return 'all';
          for (const path of turn.paths) paths.add(path);
        }
      }
      return paths;
    };
  }

  /**
   * As `othersNow`, and where a window to look at began before this window started (a reload
   * between Accept and the turn's end), also what the histories of the tree's other sessions
   * changed since then: the index has only what came since this window connected. Past
   * `MAX_OTHER_SESSIONS` sessions, or a read that fails, nothing counts (`all`).
   */
  private async othersAfterReload(
    sessionID: string,
    turns: readonly LoadedTurn[],
    wanted: ReadonlySet<string>,
  ): Promise<(since: number) => ReadonlySet<string> | 'all'> {
    const now = this.othersNow(sessionID);
    const starts = turns
      .filter((turn) => this.isWanted(turn, wanted))
      .map((turn) => this.anchor(sessionID, turn.at));
    if (starts.length === 0) return now;
    const earliest = Math.min(...starts);
    if (earliest >= this.startedAt) return now;
    const { store } = this.deps;
    const rootID = store.ancestry(sessionID).at(-1) ?? sessionID;
    const tree = [rootID, ...store.descendants(rootID).map((one) => one.id)].filter(
      (id) => id !== sessionID && (store.session(id)?.time.updated ?? Infinity) >= earliest,
    );
    if (tree.length > MAX_OTHER_SESSIONS) return () => 'all';
    const client = this.deps.client();
    if (!client) return () => 'all';
    const found: { at: number; paths: string[] }[] = [];
    try {
      for (const id of tree) {
        const directory = store.session(id)?.directory;
        let cursor: string | undefined;
        for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
          const answer = await client.messagePage(id, cursor === undefined ? {} : { cursor });
          let older = false;
          for (const message of this.parse(answer.messages)) {
            if (message.kind !== 'assistant') continue;
            if (message.time.created < earliest) {
              older = true;
              continue;
            }
            const paths = (message.files ?? []).map((file) => comparablePath(file, directory));
            for (const part of message.parts) {
              if (
                part.kind === 'tool' &&
                EDIT_TOOLS.has(part.name) &&
                part.status === 'completed'
              ) {
                paths.push(...writtenPaths(part, directory));
              }
            }
            found.push({ at: message.time.created, paths });
          }
          if (older || answer.older === undefined) break;
          cursor = answer.older;
          if (page === MAX_HISTORY_PAGES - 1) return () => 'all';
        }
      }
    } catch {
      return () => 'all';
    }
    return (since) => {
      const paths = now(since);
      if (paths === 'all') return 'all';
      const all = new Set(paths);
      for (const one of found) if (one.at >= since) for (const path of one.paths) all.add(path);
      return all;
    };
  }

  /**
   * Where the window of other writers of a turn begins: a root's turn its own start; a subagent's
   * the start of the root's turn that ran when it started (its parents' turns started before it).
   */
  private anchor(sessionID: string, at: number): number {
    const { store } = this.deps;
    const rootID = store.ancestry(sessionID).at(-1) ?? sessionID;
    if (rootID === sessionID) return at;
    let anchor = -Infinity;
    for (const turn of store.reviewTurns(rootID))
      if (turn.at <= at && turn.at > anchor) anchor = turn.at;
    return anchor;
  }

  private isWanted(turn: LoadedTurn, wanted: ReadonlySet<string>): boolean {
    return (
      wanted.has(`turn:${turn.id}`) || turn.steps.some((step) => wanted.has(`step:${step.id}`))
    );
  }

  /** Judges the wanted turns that ended, writes their accepted states and keeps their marks. */
  private judgeAll(
    sessionID: string,
    turns: readonly LoadedTurn[],
    wanted: ReadonlySet<string>,
    others: (since: number) => ReadonlySet<string> | 'all',
  ): void {
    const { store } = this.deps;
    const session = store.session(sessionID);
    if (!session) return;
    const accepted = new Map<string, AcceptedCall>();
    for (const call of this.calls.values())
      if (call.sessionID === sessionID) accepted.set(call.callID, call);
    const perChange = this.deps.perChange(sessionID);
    const index = new Map(store.reviewTurns(sessionID).map((turn) => [turn.id, turn]));
    let changed = false;
    for (const turn of turns) {
      if (!this.isWanted(turn, wanted) || !turn.ended) continue;
      const indexed = index.get(turn.id);
      const saved: ReadonlySet<string> | 'all' =
        indexed?.saved === undefined
          ? new Set()
          : (indexed.savedMore ?? 0) > 0
            ? 'all'
            : indexed.saved;
      const judgement = judgeTurn({
        steps: turn.steps,
        accepted,
        once: (callID) => this.once.has(callKey(sessionID, callID)),
        directory: session.directory,
        others: others(this.anchor(sessionID, turn.at)),
        saved,
        perChange:
          perChange ||
          turn.steps.some((step) =>
            step.parts.some((part) => part.kind === 'tool' && accepted.has(part.id)),
          ),
      });
      this.keepMarks(sessionID, turn, judgement);
      this.judged.add(turnKey(sessionID, turn.id));
      if (this.judged.size > 2 * MAX_ACCEPTED_CALLS) {
        const oldest = this.judged.values().next().value;
        if (oldest !== undefined) this.judged.delete(oldest);
      }
      // The records of the turn go once its states are written (or nothing is to write).
      const callIDs = new Set(
        turn.steps.flatMap((step) =>
          step.parts.flatMap((part) => (part.kind === 'tool' ? [part.id] : [])),
        ),
      );
      const done = () => {
        for (const [key, call] of this.calls) {
          if (call.sessionID === sessionID && callIDs.has(call.callID)) this.calls.delete(key);
        }
        this.save();
      };
      const paths = new Map<string, ReviewState>();
      for (const path of judgement.accepted) {
        if (this.deps.states.stateOf(sessionID, turn.id, path) === 'unreviewed')
          paths.set(path, 'accepted');
      }
      this.deps.log.debug(
        `Judged turn ${turn.id} of session ${sessionID}: ${String(paths.size)} files accepted on their cards, ${String(judgement.marks.size)} marked`,
      );
      changed = true;
      if (paths.size === 0) {
        done();
        continue;
      }
      this.addPending(sessionID, turn.id, turn.at, new Set(paths.keys()));
      void this.deps.states.setStates(sessionID, turn.id, paths).then(
        () => {
          const one = this.pending.get(sessionID)?.get(turn.id);
          if (one) one.written = this.now();
          done();
        },
        (error: unknown) => {
          // Not written: the overlay goes and the rows wait (the records stay for the next try).
          this.pending.get(sessionID)?.delete(turn.id);
          if (this.pending.get(sessionID)?.size === 0) this.pending.delete(sessionID);
          this.judged.delete(turnKey(sessionID, turn.id));
          this.deps.log.warn(
            `Could not save the review states of session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`,
          );
          this.emit(sessionID);
        },
      );
    }
    if (changed) {
      this.save();
      this.emit(sessionID);
    }
  }

  private addPending(sessionID: string, turnID: string, at: number, paths: Set<string>): void {
    let turns = this.pending.get(sessionID);
    if (!turns) {
      turns = new Map();
      this.pending.set(sessionID, turns);
    }
    turns.set(turnID, { at, paths });
  }

  private keepMarks(sessionID: string, turn: LoadedTurn, judgement: Judgement): void {
    const key = turnKey(sessionID, turn.id);
    this.marks.delete(key);
    if (judgement.marks.size === 0) return;
    const marks = new Map<string, ReviewMark[]>();
    for (const [path, set] of judgement.marks) {
      if (marks.size >= MAX_CALL_FILES) break;
      marks.set(
        path,
        REVIEW_MARKS.filter((mark) => set.has(mark)),
      );
    }
    this.marks.set(key, { sessionID, turnID: turn.id, at: turn.at, marks });
    this.boundMarks();
  }

  private boundMarks(): void {
    let paths = 0;
    for (const one of this.marks.values()) paths += one.marks.size;
    while (this.marks.size > MAX_MARKED_TURNS || paths > MAX_MARKED_PATHS) {
      const oldest = this.marks.keys().next().value;
      if (oldest === undefined) break;
      paths -= this.marks.get(oldest)?.marks.size ?? 0;
      this.marks.delete(oldest);
    }
  }

  // The workspace state

  private load(): void {
    const raw = this.deps.persist?.load();
    if (!isRecord(raw)) return;
    if (Array.isArray(raw.calls)) {
      for (const entry of raw.calls) {
        const call = callOf(entry);
        if (call) this.calls.set(callKey(call.sessionID, call.callID), call);
      }
      while (this.calls.size > MAX_ACCEPTED_CALLS) {
        const oldest = this.calls.keys().next().value;
        if (oldest === undefined) break;
        this.calls.delete(oldest);
      }
    }
    if (Array.isArray(raw.once)) {
      for (const key of raw.once)
        if (typeof key === 'string' && key.includes('\u0000')) this.remember(key);
    }
    if (Array.isArray(raw.marks)) {
      for (const entry of raw.marks) {
        if (!isRecord(entry) || !isRecord(entry.m)) continue;
        const sessionID = str(entry.s);
        const turnID = str(entry.t);
        const at = typeof entry.at === 'number' ? entry.at : 0;
        if (sessionID === undefined || turnID === undefined) continue;
        const marks = new Map<string, ReviewMark[]>();
        for (const [path, list] of Object.entries(entry.m)) {
          const kept = markList(list);
          if (kept.length > 0 && path !== '__proto__') marks.set(path, kept);
        }
        if (marks.size > 0)
          this.marks.set(turnKey(sessionID, turnID), { sessionID, turnID, at, marks });
      }
      this.boundMarks();
    }
    this.saved = JSON.stringify(this.snapshot());
    if (this.calls.size > 0) {
      this.deps.log.debug(
        `${String(this.calls.size)} accepted edit requests wait from before the reload`,
      );
    }
  }

  private snapshot(): Json {
    return {
      calls: [...this.calls.values()].map((call) => {
        const entry: Json = {
          s: call.sessionID,
          r: call.requestID,
          m: call.messageID,
          c: call.callID,
          at: call.at,
          f: call.files.map((file) =>
            file.from === undefined ? [file.path, file.hash] : [file.path, file.hash, file.from],
          ),
        };
        if (call.partial) entry.p = 1;
        return entry;
      }),
      once: [...this.once],
      marks: [...this.marks.values()].map((one) => {
        const m: Json = {};
        for (const [path, list] of one.marks) m[path] = [...list];
        return { s: one.sessionID, t: one.turnID, at: one.at, m };
      }),
    };
  }

  private save(): void {
    const persist = this.deps.persist;
    if (!persist) return;
    const value = this.snapshot();
    const text = JSON.stringify(value);
    if (text === this.saved) return;
    this.saved = text;
    const failed = (error: unknown) => {
      // Saved again with the next change.
      this.saved = '';
      this.deps.log.warn(
        `Could not keep the accepted edits in the workspace state: ${error instanceof Error ? error.name : 'error'}`,
      );
    };
    // Called at once: VS Code's workspace state holds the value in memory before the write ends.
    try {
      void Promise.resolve(persist.save(value)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }
}

/** An accepted call as the workspace state keeps it, or undefined for one this version cannot read. */
function callOf(raw: unknown): AcceptedCall | undefined {
  if (!isRecord(raw)) return undefined;
  const sessionID = str(raw.s);
  const requestID = str(raw.r);
  const messageID = str(raw.m);
  const callID = str(raw.c);
  if (!sessionID || !requestID || !messageID || !callID || !Array.isArray(raw.f)) return undefined;
  const files: AcceptedFile[] = [];
  for (const entry of raw.f.slice(0, MAX_CALL_FILES)) {
    if (!Array.isArray(entry)) return undefined;
    const [path, hash, from] = entry as unknown[];
    if (typeof path !== 'string' || typeof hash !== 'string') return undefined;
    const file: AcceptedFile = { path, hash };
    if (typeof from === 'string') file.from = from;
    files.push(file);
  }
  const call: AcceptedCall = {
    sessionID,
    requestID,
    messageID,
    callID,
    at: typeof raw.at === 'number' ? raw.at : 0,
    files,
  };
  if (raw.p === 1 || raw.f.length > MAX_CALL_FILES) call.partial = true;
  return call;
}
