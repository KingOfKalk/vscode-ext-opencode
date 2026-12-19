// Review mode "per change" in the review states (SPEC-CHG-06, SPEC-CHG-09, SPEC-CHG-10; FR-CHG-16,
// FR-CHG-11, FR-CHG-21; #359, decision 1 of the v0.7.0 plan on #18): which held edits the user
// accepted on their cards count as reviewed in the task result, and why the other rows wait.
// Over-mark, never under-mark: whatever cannot be told stays unreviewed.
//
// - Accepted calls: an edit request held for review that the user accepted on its card in this
//   window (`PermissionBroker.accept`) is recorded with its step, its call and, per file, the
//   request's path, a hash of its patch, and whether the card showed it in full
//   (`reviewListingOf`: among the listed files, not cut, not lossy). A call with a file the card did
//   not show in full counts in part: none of its paths is accepted ("Accept anyway" lets the edit
//   run, it is no review). Kept in the workspace state until the turn's states are written, so a
//   reload keeps them; another window has none and over-marks.
// - The judgement: only once every session of the chat's tree is idle and no turn of the tree is
//   open (a sibling's or the root's step may still write the file). A (turn, path) is `accepted`
//   only if
//   - every write to it in the turn came through a card accepted in this window, each such call's
//     result equals its request (F8: a formatter changes the result of `edit` and `patch`; a
//     `write` has no result to compare and never counts; a move never counts),
//   - no other step wrote it (a step whose `files` name it without such a call, a step with a shell
//     call or any tool that is not known to only read, a subagent call, another session of the
//     tree, a save of the user's, a resync or gap in the index around the turn, a turn that started
//     before this window), and
//   - the turn's whole diff proves it (the content proof): the file at the turn's start with the
//     accepted calls' patches applied in order is the file at the turn's end. A writer the
//     extension cannot see (another chat of the project, a terminal, git) shows there.
//   The `accepted` states go through the review manager (`setStates`, one write per turn, only for
//   paths its diff lists and that have no state at write time).
// - Marks on the rows (`ViewChange.marks`): "Written without review" (an edit, write or patch call
//   that ran while its session was in "per change" without a card accepted for it in this window:
//   a saved edit approval, unattended mode, a session grant, the switch window, the child race, a
//   file of an accepted card that the card did not show in full), "Changed by formatter" (an
//   accepted `edit` or `patch` whose result differs from its request), "Changed after you accepted
//   it" (a later step wrote a file a card was accepted for). Kept per path in the workspace state
//   (this window), and per turn in the review record (`StoredTurn.marks`): another window marks
//   every unreviewed row of such a turn (over-mark).
// - Waiting at the task end: the task-end check of the summary asks `settle` first, which judges
//   the turns whose history and whole diff the store and the manager hold right then, so a task
//   whose edits were all accepted on their cards says "finished" without a flag. Until their write
//   is in the record, those states are an overlay (`overlay`) of the review states the manager and
//   the summary read; no `done` is written on the strength of an overlay (summary.ts), and a write
//   that fails drops it (the rows wait again). Turns not held then are judged right after; the
//   flag then clears with the summary's next read.
// Logs name session, request and call IDs and counts, never a path or a patch. No VS Code API here:
// the unit tests drive it with a real store and fakes.
import { createHash } from 'node:crypto';
import * as nodePath from 'node:path';
import { isRecord, type Json, str } from '../api/json';
import {
  comparablePath,
  heldFilesOf,
  REVIEW_PATH_LENGTH,
  reviewListingOf,
} from '../permissions/held';
import {
  type AssistantMessage,
  type FileDiff,
  type Message,
  parseMessage,
  type PermissionRequest,
  type ServerStatus,
  type SessionRecord,
  type ToolPart,
  turnsOf,
} from '../store/model';
import {
  type IndexedTurn,
  isBefore,
  isUnnamed,
  type SavedFiles,
  type StoreChange,
} from '../store/state';
import { splitRange, type ViewChangeMark } from '../chat/protocol';
import { forwardApply, parsePatch } from './patch';
import { fileSides } from './sides';
import { type ReviewState, reviewOf, type StoredReview } from './states';

/** A mark of a row (SPEC-CHG-09): why a change of a "per change" session waits for review. */
export type ReviewMark = ViewChangeMark;

/** The marks in the order a row shows them. */
export const REVIEW_MARKS: readonly ReviewMark[] = ['withoutReview', 'formatter', 'afterAccept'];

/** At most this many accepted calls are kept; the oldest go first (their edits stay to review). */
export const MAX_ACCEPTED_CALLS = 2000;

/** At most this many files of one accepted call are kept; a call with more never counts whole. */
export const MAX_CALL_FILES = 1000;

/** At most this many files of all accepted calls together; the oldest calls go first. */
export const MAX_RECORDED_FILES = 20_000;

/**
 * At most this many characters of paths and hashes of one call, and of all calls together (the
 * workspace state stays small); past the first the call counts in part, past the second the oldest
 * calls go first.
 */
export const MAX_CALL_CHARS = 1024 * 1024;
export const MAX_RECORDED_CHARS = 4 * 1024 * 1024;

const charsOf = (file: AcceptedFile) =>
  file.path.length + file.hash.length + (file.from?.length ?? 0);

/** An accepted call older than this (ms) whose turn was never judged goes at the next start. */
export const MAX_CALL_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** At most this many calls accepted here (and withdrawn requests) are kept for the marks. */
export const MAX_KNOWN_CALLS = 4000;

/** At most this many turns keep their marks, and this many marked paths in all; the oldest go. */
export const MAX_MARKED_TURNS = 500;
export const MAX_MARKED_PATHS = 20_000;

/** At most this many characters of marked paths are kept (m6 of review 2 of #373); the oldest turns go. */
export const MAX_MARK_CHARS = 2 * 1024 * 1024;

/** The judged turns are pruned to those the index still holds once there are more than this. */
export const MIN_JUDGED_BOUND = 4000;

/** At most this many marked paths of one turn; past them the turn marks every other row too. */
export const MAX_TURN_MARK_PATHS = 1000;

/** At most this many pages of a history are read to find a turn's start (50 messages each). */
export const MAX_HISTORY_PAGES = 20;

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
  'todowrite',
  'question',
  'skill',
]);

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);

/** A call of a step: providers may reuse call IDs across steps (`call_0`), so the step counts. */
const stepCall = (messageID: string, callID: string) => `${messageID}\u0000${callID}`;
const callKey = (sessionID: string, messageID: string, callID: string) =>
  `${sessionID}\u0000${stepCall(messageID, callID)}`;
const turnKey = (sessionID: string, turnID: string) => `${sessionID}\u0000${turnID}`;

/** One file of an accepted call: the path the request names, its patch's hash, a move's old path. */
export interface AcceptedFile {
  path: string;
  hash: string;
  from?: string;
  /** The card did not show it in full (past the listed files, cut, not UTF-8). */
  unshown?: true;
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
  /**
   * None of its paths counts: the card did not show it all, or the record does not keep it all
   * (past `MAX_CALL_FILES`, no path or patch).
   */
  partial?: true;
}

/** What the judgement of one turn needs (`judgeTurn`). */
export interface JudgeInput {
  /** The turn's steps (assistant messages), in order. */
  steps: readonly AssistantMessage[];
  /** The accepted calls of the session, by `stepCall(messageID, callID)`. */
  accepted: ReadonlyMap<string, AcceptedCall>;
  /** Whether a card was accepted for this call in this window (also one judged before). */
  reviewed(messageID: string, callID: string): boolean;
  /** Whether this call's held request was withdrawn (Stop, P6): the call never ran. */
  withdrawn(messageID: string, callID: string): boolean;
  /** The session's folder, to compare the calls' paths with the steps' files. */
  directory: string | undefined;
  /** What other sessions of the tree changed while the turn ran; `all`: not known. */
  others: ReadonlySet<string> | 'all';
  /** What the user saved while the turn ran; `all`: not known. */
  saved: ReadonlySet<string> | 'all';
  /** The session (or one above it) was in "per change" during the turn: bypasses are marked. */
  perChange: boolean;
}

/** What a turn's judgement found. */
export interface Judgement {
  /** The paths that count as `accepted` (decision 1), before the content proof. */
  accepted: Set<string>;
  /** The result patches of each accepted path, in the order the calls wrote them. */
  writes: Map<string, string[]>;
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

const fakeRequest = (part: ToolPart, metadata: Json): PermissionRequest => ({
  id: part.id,
  sessionID: '',
  action: 'edit',
  resources: [],
  save: [],
  raw: { metadata },
});

/** The paths a completed edit tool call wrote: its result's files (with a move's old path), else its input's path. */
function writtenPaths(part: ToolPart, directory: string | undefined): string[] {
  const paths: string[] = [];
  const metadata = isRecord(part.metadata) ? part.metadata : undefined;
  if (metadata && Array.isArray(metadata.files)) {
    for (const file of heldFilesOf(fakeRequest(part, metadata), directory) ?? []) {
      if (file.path !== '') paths.push(comparablePath(file.path, directory));
      if (file.from !== undefined) paths.push(comparablePath(file.from, directory));
    }
  }
  if (paths.length > 0) return paths;
  const input = isRecord(part.input) ? part.input : {};
  const path = str(input.filePath) ?? str(input.path);
  return path === undefined || path === '' ? [] : [comparablePath(path, directory)];
}

/** The files of a completed call's result, by comparable path: their patches and hashes. */
function resultFiles(
  part: ToolPart,
  directory: string | undefined,
): Map<string, { hash: string; patch: string; moved: boolean }> | undefined {
  const metadata = isRecord(part.metadata) ? part.metadata : undefined;
  if (!metadata || metadata.truncated === true || !Array.isArray(metadata.files)) return undefined;
  const files = new Map<string, { hash: string; patch: string; moved: boolean }>();
  for (const file of heldFilesOf(fakeRequest(part, metadata), directory) ?? []) {
    if (file.path === '' || file.patch === '') return undefined;
    files.set(comparablePath(file.path, directory), {
      hash: hashOf(file.patch),
      patch: file.patch,
      moved: file.from !== undefined,
    });
  }
  return files;
}

/**
 * Judges one turn that ended (decision 1, F8): which of its paths may count as `accepted` (the
 * content proof, `proves`, still has to hold), and the marks of its paths. Pure.
 */
export function judgeTurn(input: JudgeInput): Judgement {
  const { directory } = input;
  const covered = new Set<string>();
  const blocked = new Set<string>();
  /** Blocked by a step after the one that first wrote it through an accepted card. */
  const later = new Set<string>();
  const formatted = new Set<string>();
  const writes = new Map<string, string[]>();
  const marks = new Map<string, Set<ReviewMark>>();
  let blockAll = false;
  let complete = true;
  const norm = (path: string) => comparablePath(path, directory);
  for (const step of input.steps) {
    if (!step.complete) complete = false;
    const stepCovered = new Set<string>();
    const stepBlocked = new Set<string>();
    const stepWrites = new Map<string, string[]>();
    let dirty = false;
    for (const part of step.parts) {
      if (part.kind !== 'tool') continue;
      if (!EDIT_TOOLS.has(part.name)) {
        if (!READ_ONLY_TOOLS.has(part.name)) dirty = true;
        continue;
      }
      const call = input.accepted.get(stepCall(step.id, part.id));
      if (part.status !== 'completed') {
        // Rejected (also by the step's cascade, `permission.rejected`), or withdrawn while held
        // (Stop, P6): it never ran. Anything else may have written before it failed.
        const type = part.error?.type;
        if (part.status === 'error' && type === 'permission.rejected') continue;
        if (
          part.status === 'error' &&
          type === 'aborted' &&
          call === undefined &&
          input.withdrawn(step.id, part.id)
        ) {
          continue;
        }
        dirty = true;
        continue;
      }
      const paths = writtenPaths(part, directory);
      if (call === undefined) {
        // Ran without a card accepted here: stays to review, and is marked where no card was
        // accepted for it in this window (a bypass; another window's Accept is not this window's).
        if (paths.length === 0) dirty = true;
        for (const path of paths) {
          stepBlocked.add(path);
          if (input.perChange && !input.reviewed(step.id, part.id)) {
            addMark(marks, path, 'withoutReview');
          }
        }
        continue;
      }
      const result =
        part.name === 'write' || call.partial ? undefined : resultFiles(part, directory);
      if (result === undefined) {
        // A `write` (no result to compare, F8), a result that is cut or unreadable, a call the card
        // did not show in full or the record keeps in part: stays to review. A file the card did
        // not show was written without review.
        const shown = new Set(
          call.files.filter((file) => file.unshown !== true).map((file) => file.path),
        );
        for (const path of paths) {
          stepBlocked.add(path);
          if (call.partial && !shown.has(path)) addMark(marks, path, 'withoutReview');
        }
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
        const got = result.get(file.path);
        if (got !== undefined && got.hash === file.hash && file.from === undefined && !got.moved) {
          stepCovered.add(file.path);
          const list = stepWrites.get(file.path) ?? [];
          list.push(got.patch);
          stepWrites.set(file.path, list);
        } else {
          // The result differs from what the card showed (a formatter), or a move: stays to review.
          stepBlocked.add(file.path);
          if (file.from !== undefined) stepBlocked.add(file.from);
          if (got !== undefined && got.hash !== file.hash) formatted.add(file.path);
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
    for (const path of stepBlocked) {
      // An earlier step wrote it through a card: changed after the Accept.
      if (covered.has(path)) later.add(path);
      blocked.add(path);
    }
    for (const path of stepCovered) covered.add(path);
    for (const [path, list] of stepWrites) writes.set(path, [...(writes.get(path) ?? []), ...list]);
  }
  if (input.others === 'all' || input.saved === 'all') blockAll = true;
  else {
    for (const path of covered) {
      if (input.others.has(path) || input.saved.has(path)) blocked.add(path);
    }
  }
  for (const path of formatted) addMark(marks, path, 'formatter');
  // Only a later step is known to have come after the Accept; any other doubt gets no mark.
  for (const path of later)
    if (covered.has(path) && !formatted.has(path)) addMark(marks, path, 'afterAccept');
  const accepted = new Set<string>();
  for (const path of covered) {
    if (complete && !blockAll && !blocked.has(path)) accepted.add(path);
  }
  for (const path of writes.keys()) if (!accepted.has(path)) writes.delete(path);
  return { accepted, writes, marks, complete };
}

/**
 * The content proof (M1 of review 1 of #373): the file at the turn's start, with the accepted
 * calls' result patches applied in order, is the file at the turn's end (the turn's whole diff).
 * False whenever that cannot be told: no diff, a side not known (binary, past the bounds, not
 * UTF-8), a deleted file, a patch that does not apply.
 */
export function proves(whole: FileDiff | undefined, patches: readonly string[]): boolean {
  if (whole === undefined || patches.length === 0) return false;
  const sides = fileSides(whole);
  if (!sides.before.known || !sides.after.known || sides.after.text === null) return false;
  let text = sides.before.text ?? '';
  for (const patch of patches) {
    const parsed = parsePatch(patch);
    const file = parsed.ok && parsed.value.length === 1 ? parsed.value[0] : undefined;
    if (file === undefined) return false;
    const applied = forwardApply(text, file);
    if (applied.status !== 'applied') return false;
    text = applied.text;
  }
  return text === sides.after.text;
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
  /** Saves moved out of their turn by a resync (`ReviewIndex.resyncSaves`). */
  resyncSaves?(sessionID: string): SavedFiles | undefined;
  ancestry(id: string): string[];
  descendants(id: string): { id: string; depth: number }[];
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

/** What is needed of the review manager (`ReviewManager` has all of it). */
export interface PerChangeReviewStates {
  /** `ifAbsent`: a path that has a state when the write goes keeps it (a click wins). */
  setStates(
    sessionID: string,
    turn: string,
    files: ReadonlyMap<string, ReviewState>,
    options?: { ifAbsent?: true },
  ): Promise<void>;
  /** Adds marks of a turn to its record (`StoredTurn.marks`), for other windows. */
  setMarks?(sessionID: string, turn: string, marks: readonly ReviewMark[]): Promise<void>;
  stateOf(sessionID: string, turn: string, path: string): ReviewState;
  /** The whole files of an ended turn, by path, if the cache holds them. */
  cachedWhole?(sessionID: string, turn: string): ReadonlyMap<string, FileDiff> | undefined;
  /** The whole files of an ended turn, by path, read if needed. */
  wholeFiles?(sessionID: string, turn: string): Promise<ReadonlyMap<string, FileDiff> | undefined>;
}

export interface PerChangeReviewDeps {
  store: PerChangeReviewStore;
  client: () => ReviewHistoryClient | undefined;
  states: PerChangeReviewStates;
  /** Whether the session is in review mode "per change" now (its own or one above it). */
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
  /** The marks of paths past `MAX_TURN_MARK_PATHS`: every other row of the turn gets them. */
  more?: ReviewMark[];
}

/** Accepted states judged but not in the record yet, per turn. */
export interface Pending {
  at: number;
  paths: Set<string>;
  /** The write went through: the entry goes once the record shows it, or after `OVERLAY_TTL_MS`. */
  written?: number;
}

/** A turn of a history: its steps, when it started and its last step ended. */
interface LoadedTurn {
  id: string;
  at: number;
  end: number;
  steps: AssistantMessage[];
}

/** When a session was in "per change" (from, to; open while it still is). */
type ModeSpan = [number, number | undefined];

function markList(raw: unknown): ReviewMark[] {
  if (!Array.isArray(raw)) return [];
  return REVIEW_MARKS.filter((mark) => raw.includes(mark));
}

export class PerChangeReview {
  private readonly calls = new Map<string, AcceptedCall>();
  /** Calls a card was accepted for in this window (`callKey`), kept after their records go. */
  private readonly reviewedCalls = new Set<string>();
  /** Calls whose held request was withdrawn (`callKey`): they never ran. */
  private readonly withdrawnCalls = new Set<string>();
  private readonly marks = new Map<string, TurnMarks>();
  /**
   * The turns judged in this window (`turnKey`): never judged twice. Bounded by membership, not by
   * count (MJ2 of review 2 of #373): past `judgedBound`, the keys of turns the index no longer
   * holds and of sessions that are gone go; the bound then doubles with what is left.
   */
  private readonly judged = new Set<string>();
  private judgedBound = MIN_JUDGED_BOUND;
  /**
   * The saves a resync moved (`resyncSaves`) as they were at the session's last judgement (m2 of
   * review 2 of #373): the turns judged then took them, a later turn counts only what came since.
   */
  private readonly resyncSeen = new Map<string, { paths: Set<string>; more: number }>();
  private readonly pending = new Map<string, Map<string, Pending>>();
  private readonly modes = new Map<string, ModeSpan[]>();
  private readonly running = new Set<string>();
  private readonly again = new Set<string>();
  private readonly listeners = new Set<(sessionID: string) => void>();
  private readonly subscription: { dispose(): void };
  private readonly startedAt: number;
  private readonly reviews = new WeakMap<object, StoredReview>();
  private scheduled = false;
  private disposed = false;
  private saved = '';

  constructor(private readonly deps: PerChangeReviewDeps) {
    this.startedAt = this.now();
    this.load();
    this.trackModes();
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
   * before the reply goes; `forget` takes it back if the reply did not go. Only what the card
   * showed in full can count (`reviewListingOf`, as the card decides it).
   */
  accepted(request: PermissionRequest): void {
    if (this.disposed || request.source === undefined) return;
    const directory = this.deps.store.session(request.sessionID)?.directory;
    const listing = reviewListingOf(request, directory);
    const files: AcceptedFile[] = [];
    let partial = listing.unshown > 0 || listing.missing;
    let chars = 0;
    for (const [index, file] of (listing.files ?? []).entries()) {
      const unshown = index >= listing.listed || listing.cut.has(index) || listing.lossy.has(index);
      // A file the record does not keep makes the call count in part (its paths stay to review). A
      // cut path is not kept: the card did not show it, and the call's result names it anyway.
      if (
        file.path === '' ||
        file.patch === '' ||
        files.length >= MAX_CALL_FILES ||
        file.path.length > REVIEW_PATH_LENGTH ||
        (file.from?.length ?? 0) > REVIEW_PATH_LENGTH
      ) {
        partial = true;
        continue;
      }
      const one: AcceptedFile = {
        path: comparablePath(file.path, directory),
        hash: hashOf(file.patch),
      };
      if (file.from !== undefined) one.from = comparablePath(file.from, directory);
      if (unshown) one.unshown = true;
      chars += charsOf(one);
      if (chars > MAX_CALL_CHARS) {
        partial = true;
        break;
      }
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
    const key = callKey(request.sessionID, call.messageID, call.callID);
    this.calls.delete(key);
    this.calls.set(key, call);
    this.boundCalls();
    this.know(this.reviewedCalls, key);
    this.deps.log.debug(
      `Recorded accepted edit request ${request.id} of session ${request.sessionID}: ${String(files.length)} files${partial ? ', not all shown in full' : ''}`,
    );
    this.save();
  }

  /** Takes back a record whose reply did not go (`accepted` was called before it). */
  forget(request: PermissionRequest): void {
    if (request.source === undefined) return;
    const key = callKey(request.sessionID, request.source.messageID, request.source.toolID);
    if (this.calls.get(key)?.requestID !== request.id) return;
    this.calls.delete(key);
    this.reviewedCalls.delete(key);
    this.save();
  }

  /** The accepted calls kept, oldest first (copies). */
  acceptedCalls(): AcceptedCall[] {
    return [...this.calls.values()].map((call) => ({ ...call, files: [...call.files] }));
  }

  /**
   * The marks of a turn's paths, or of a task's range (`from`, the separator, `to`): every judged
   * turn of the session from `from` to `to`, and the turn marks of the record (another window's
   * judgement: every row of such a turn). Undefined for a path without marks.
   */
  marksOf(sessionID: string, key: string): (path: string) => ReviewMark[] | undefined {
    const { turn, to } = splitRange(key);
    const inRange = (id: string) =>
      to === undefined ? id === turn : !(isBefore(id, turn) || isBefore(to, id));
    const found: TurnMarks[] = [];
    for (const one of this.marks.values()) {
      if (one.sessionID === sessionID && inRange(one.turnID)) found.push(one);
    }
    const flags = new Set<ReviewMark>();
    for (const [turnID, stored] of Object.entries(this.reviewOf(sessionID).turns)) {
      // Another window's judgement (or this one's from before a reload): every unreviewed row of the
      // turn (over-mark). A turn whose per-path marks this window holds goes by them (m3 of review 2
      // of #373); one whose marks went falls back to the flags (m6).
      if (!inRange(turnID) || this.marks.has(turnKey(sessionID, turnID))) continue;
      for (const mark of stored.marks ?? []) flags.add(mark);
    }
    if (found.length === 0 && flags.size === 0) return () => undefined;
    return (path) => {
      const all = new Set<ReviewMark>(flags);
      for (const one of found) {
        for (const mark of one.marks.get(path) ?? one.more ?? []) all.add(mark);
      }
      return all.size === 0 ? undefined : REVIEW_MARKS.filter((mark) => all.has(mark));
    };
  }

  private reviewOf(sessionID: string): StoredReview {
    const metadata = this.deps.store.session(sessionID)?.metadata;
    if (!isRecord(metadata)) return reviewOf(undefined, this.now());
    let review = this.reviews.get(metadata);
    if (!review) {
      review = reviewOf(metadata, this.now());
      this.reviews.set(metadata, review);
    }
    return review;
  }

  /**
   * The accepted states judged for a session that its record (`review`) does not show yet, by
   * turn: the overlay the manager and the summary read. Entries the record shows go.
   */
  overlay(sessionID: string, review: StoredReview): ReadonlyMap<string, Pending> | undefined {
    const turns = this.pending.get(sessionID);
    if (!turns) return undefined;
    const left = this.peek(sessionID, review);
    for (const turnID of [...turns.keys()]) {
      const kept = left?.get(turnID);
      if (kept === undefined) turns.delete(turnID);
      else turns.set(turnID, kept);
    }
    if (turns.size === 0) this.pending.delete(sessionID);
    return left;
  }

  /** The overlay `overlay` gives, without pruning anything. */
  private peek(sessionID: string, review: StoredReview): Map<string, Pending> | undefined {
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
        continue;
      }
      left.set(turnID, { ...one, paths });
    }
    return left.size > 0 ? left : undefined;
  }

  /**
   * Whether an overlay of these sessions stands for a write not in their record yet; `reviews`
   * gives a session's record as a write is about to send it (its states count as written).
   */
  overlaid(
    sessionIDs: Iterable<string>,
    reviews?: Readonly<Record<string, StoredReview>>,
  ): boolean {
    for (const id of sessionIDs) {
      if (!this.pending.has(id)) continue;
      const review =
        reviews !== undefined && Object.hasOwn(reviews, id) ? reviews[id] : this.reviewOf(id);
      if (review !== undefined && this.peek(id, review) !== undefined) return true;
    }
    return false;
  }

  /**
   * Judges now the ended turns of the tree of `rootID` whose history the store and whose whole
   * diff the manager hold (the task end, SPEC-CHG-06): their accepted states join the overlay at
   * once and their writes start. The rest is judged right after (`scan`).
   */
  settle(rootID: string): void {
    if (this.disposed || !this.treeIdle(rootID)) return;
    const tree = [rootID, ...this.deps.store.descendants(rootID).map((one) => one.id)];
    for (const sessionID of tree) {
      if (this.running.has(sessionID)) continue;
      const wanted = this.wantedTurns(sessionID);
      if (wanted.size === 0) continue;
      const turns = this.storeTurns(sessionID, wanted);
      if (turns === undefined) continue;
      const judged = turns
        .filter((turn) => this.isWanted(turn, wanted))
        .map((turn) => ({ turn, judgement: this.evaluate(sessionID, turn) }));
      const wholes = new Map<string, ReadonlyMap<string, FileDiff> | undefined>();
      let held = true;
      for (const { turn, judgement } of judged) {
        if (judgement.accepted.size === 0) continue;
        const whole = this.deps.states.cachedWhole?.(sessionID, turn.id);
        if (whole === undefined) held = false;
        wholes.set(turn.id, whole);
      }
      if (!held) continue;
      for (const { turn, judgement } of judged) {
        this.finalize(sessionID, turn, judgement, wholes.get(turn.id));
      }
      this.seeResyncSaves(sessionID);
      this.saveAndEmit(sessionID);
    }
  }

  // Internals

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    let changed = false;
    for (const { request, how } of change.settled) {
      // Only an edit of a session in "per change" can be a held one (m9 of review 2 of #373).
      if (how !== 'withdrawn' || request.source === undefined) continue;
      if (request.action !== 'edit' || !this.deps.perChange(request.sessionID)) continue;
      this.know(
        this.withdrawnCalls,
        callKey(request.sessionID, request.source.messageID, request.source.toolID),
      );
      changed = true;
    }
    if (changed) this.save();
    if (change.kinds.has('sessions') && !change.reset) {
      for (const id of change.sessionIDs) if (!this.deps.store.session(id)) this.drop(id);
    }
    if (change.reset || change.kinds.has('sessions')) this.trackModes();
    if (change.reset || change.kinds.has('status') || change.kinds.has('sessions')) this.schedule();
  }

  private know(set: Set<string>, key: string): void {
    set.delete(key);
    set.add(key);
    while (set.size > MAX_KNOWN_CALLS) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  /**
   * Notes when each session is in "per change" (M4 of review 1 of #373): a turn that ran while it
   * was is marked, also if the mode changed before the judgement. A session first seen in it counts
   * as in it since before this window started.
   */
  private trackModes(): void {
    const now = this.now();
    for (const session of this.deps.store.sessions()) {
      const on = this.deps.perChange(session.id);
      const spans = this.modes.get(session.id);
      const last = spans?.at(-1);
      if (on && (last === undefined || last[1] !== undefined)) {
        const span: ModeSpan = [spans === undefined ? -Infinity : now, undefined];
        if (spans) spans.push(span);
        else this.modes.set(session.id, [span]);
        if (spans && spans.length > 20) spans.shift();
      } else if (!on && last !== undefined && last[1] === undefined) {
        last[1] = now;
      } else if (!on && spans === undefined) {
        this.modes.set(session.id, []);
      }
    }
  }

  /** Whether the session was in "per change" at some time from `from` to `to`. */
  private wasPerChange(sessionID: string, from: number, to: number): boolean {
    if (this.deps.perChange(sessionID)) return true;
    return (this.modes.get(sessionID) ?? []).some(
      ([since, until]) => since <= to && (until === undefined || until >= from),
    );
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
    this.modes.delete(sessionID);
    this.resyncSeen.delete(sessionID);
    for (const key of [...this.judged])
      if (key.startsWith(`${sessionID}\u0000`)) this.judged.delete(key);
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

  /** Every session of the tree is idle and no turn of the tree is open (B1 of review 1 of #373). */
  private treeIdle(sessionID: string): boolean {
    const { store } = this.deps;
    const rootID = store.ancestry(sessionID).at(-1) ?? sessionID;
    for (const id of [rootID, ...store.descendants(rootID).map((one) => one.id)]) {
      if (store.serverStatus(id) !== 'idle') return false;
      if (store.reviewTurns(id).some((turn) => turn.open)) return false;
    }
    return true;
  }

  /** Starts a judgement for every session with a turn to judge in an idle tree, a few at a time. */
  private scan(): void {
    if (this.disposed) return;
    const sessions = new Set<string>();
    for (const call of this.calls.values()) sessions.add(call.sessionID);
    for (const [id, spans] of this.modes) if (spans.length > 0) sessions.add(id);
    for (const sessionID of sessions) {
      if (!this.deps.store.session(sessionID)) continue;
      if (this.wantedTurns(sessionID).size === 0) continue;
      if (!this.treeIdle(sessionID)) continue;
      if (this.running.has(sessionID) || this.running.size >= MAX_JUDGING) {
        this.again.add(sessionID);
        continue;
      }
      void this.judge(sessionID);
    }
  }

  /**
   * The turns of a session to judge: those of its accepted calls (by step) and the turns of its
   * index that ended with files while it was in "per change" and were not judged yet.
   */
  private wantedTurns(sessionID: string): Set<string> {
    const wanted = new Set<string>();
    for (const call of this.calls.values()) {
      if (call.sessionID === sessionID) wanted.add(`step:${call.messageID}`);
    }
    const now = this.now();
    for (const turn of this.deps.store.reviewTurns(sessionID)) {
      if (turn.open || turn.synthetic === true || isUnnamed(turn.id)) continue;
      if (turn.paths.size === 0 && turn.more === 0) continue;
      if (this.judged.has(turnKey(sessionID, turn.id))) continue;
      if (!this.wasPerChange(sessionID, turn.at, now)) continue;
      wanted.add(`turn:${turn.id}`);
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
   * The user turns of a history. Only an idle tree is judged, so every turn of it has ended; a
   * step that did not end keeps its turn from counting anything (`complete`).
   */
  private turnsOf(messages: readonly Message[], starts: ReadonlySet<string>): LoadedTurn[] {
    const byId = new Map(messages.map((message) => [message.id, message]));
    const turns = turnsOf(messages, starts).filter((turn) => turn.synthetic !== true);
    return turns.map((turn) => {
      const steps = turn.messages
        .map((id) => byId.get(id))
        .filter((message): message is AssistantMessage => message?.kind === 'assistant');
      const end = Math.max(
        turn.at,
        ...steps.map((step) => step.time.completed ?? step.time.created),
      );
      return { id: turn.id, at: turn.at, end, steps };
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
      const turns = this.turnsOf(this.parse(raw), new Set());
      // A turn whose user message is on the pages read: complete from its start.
      if (this.covers(turns, wanted) || answer.older === undefined) return turns;
      cursor = answer.older;
    }
    return this.turnsOf(this.parse(raw), new Set());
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
      // A turn of the tree that started meanwhile: judged when the tree is idle again.
      if (!this.treeIdle(sessionID)) return;
      for (const turn of turns) {
        if (!this.isWanted(turn, wanted)) continue;
        const judgement = this.evaluate(sessionID, turn);
        let whole: ReadonlyMap<string, FileDiff> | undefined;
        if (judgement.accepted.size > 0) {
          try {
            whole =
              this.deps.states.cachedWhole?.(sessionID, turn.id) ??
              (await this.deps.states.wholeFiles?.(sessionID, turn.id));
          } catch {
            whole = undefined;
          }
          if (this.disposed || !this.treeIdle(sessionID)) return;
        }
        this.finalize(sessionID, turn, judgement, whole);
      }
      this.unfound(sessionID, turns, wanted);
      this.seeResyncSaves(sessionID);
      this.saveAndEmit(sessionID);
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
    for (const [key, call] of this.calls) {
      if (call.sessionID !== sessionID || !wanted.has(`step:${call.messageID}`)) continue;
      if (steps.has(call.messageID)) continue;
      this.calls.delete(key);
      this.deps.log.debug(
        `Accepted edit request ${call.requestID} of session ${sessionID} is not in its history`,
      );
    }
    for (const want of wanted) {
      if (want.startsWith('turn:')) this.addJudged(turnKey(sessionID, want.slice(5)));
    }
  }

  /**
   * What other sessions of the tree changed from `since` on, as the index knows it (every session,
   * since this window connected). `all`: not known (a turn past its path cap, unnamed, resynced, or
   * a gap in the index around the window, M2 of review 1 of #373).
   */
  private others(sessionID: string, since: number): ReadonlySet<string> | 'all' {
    const { store } = this.deps;
    const rootID = store.ancestry(sessionID).at(-1) ?? sessionID;
    const tree = [rootID, ...store.descendants(rootID).map((one) => one.id)].filter(
      (id) => id !== sessionID,
    );
    const paths = new Set<string>();
    for (const id of tree) {
      const turns = store.reviewTurns(id);
      // The last turn before the window: a gap after it may hide a turn in the window.
      const before = turns.filter((turn) => turn.at < since && !turn.open).at(-1);
      if (before?.gapAfter === true) return 'all';
      for (const turn of turns) {
        if (turn.at < since && !turn.open) continue;
        if (turn.more > 0 || turn.gapAfter || turn.resynced || isUnnamed(turn.id)) return 'all';
        for (const path of turn.paths) paths.add(path);
      }
    }
    return paths;
  }

  /**
   * What the user saved while the turn ran (M2 of review 1 of #373): its index turn's saves and
   * the session's saves a resync moved out of their turns. `all`: not known (no index turn, a turn
   * that started before this window, a resync or gap at the turn, past the caps).
   */
  private savedOf(
    sessionID: string,
    turn: LoadedTurn,
    indexed: IndexedTurn | undefined,
  ): ReadonlySet<string> | 'all' {
    if (indexed === undefined || turn.at < this.startedAt) return 'all';
    if (indexed.resynced || indexed.gapAfter || (indexed.savedMore ?? 0) > 0) return 'all';
    // A save the turn took as it opened, before data of the stream showed it outside every turn,
    // is absolute (#266): no Git root here tells its path in the diff.
    for (const path of indexed.saved ?? []) if (nodePath.isAbsolute(path)) return 'all';
    // What a resync moved counts until a judgement of the session took it (m2 of review 2 of #373):
    // a judgement runs only with the tree idle, so every turn that started later is newer than it.
    const resync = this.deps.store.resyncSaves?.(sessionID);
    const seen = this.resyncSeen.get(sessionID);
    if ((resync?.savedMore ?? 0) > (seen?.more ?? 0)) return 'all';
    const moved = [...(resync?.saved ?? [])].filter((path) => seen?.paths.has(path) !== true);
    return new Set([...(indexed.saved ?? []), ...moved]);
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

  /** The judgement of one turn, before the content proof. */
  private evaluate(sessionID: string, turn: LoadedTurn): Judgement {
    const { store } = this.deps;
    const session = store.session(sessionID);
    const accepted = new Map<string, AcceptedCall>();
    for (const call of this.calls.values())
      if (call.sessionID === sessionID) accepted.set(stepCall(call.messageID, call.callID), call);
    const indexed = store.reviewTurns(sessionID).find((one) => one.id === turn.id);
    const anchor = this.anchor(sessionID, turn.at);
    return judgeTurn({
      steps: turn.steps,
      accepted,
      reviewed: (messageID, callID) =>
        this.reviewedCalls.has(callKey(sessionID, messageID, callID)),
      withdrawn: (messageID, callID) =>
        this.withdrawnCalls.has(callKey(sessionID, messageID, callID)),
      directory: session?.directory,
      others: anchor === -Infinity ? 'all' : this.others(sessionID, anchor),
      saved: this.savedOf(sessionID, turn, indexed),
      perChange:
        this.wasPerChange(sessionID, turn.at, turn.end) ||
        turn.steps.some((step) =>
          step.parts.some(
            (part) => part.kind === 'tool' && accepted.has(stepCall(step.id, part.id)),
          ),
        ),
    });
  }

  /** Proves, writes the accepted states of a judged turn and keeps its marks. */
  private finalize(
    sessionID: string,
    turn: LoadedTurn,
    judgement: Judgement,
    whole: ReadonlyMap<string, FileDiff> | undefined,
  ): void {
    if (!this.deps.store.session(sessionID)) return;
    const proven = new Set<string>();
    for (const path of judgement.accepted) {
      if (proves(whole?.get(path), judgement.writes.get(path) ?? [])) proven.add(path);
    }
    this.keepMarks(sessionID, turn, judgement);
    this.addJudged(turnKey(sessionID, turn.id));
    // The records of the turn go once its states are written (or nothing is to write).
    const steps = new Set(turn.steps.map((step) => step.id));
    const done = () => {
      for (const [key, call] of this.calls) {
        if (call.sessionID === sessionID && steps.has(call.messageID)) this.calls.delete(key);
      }
      this.save();
    };
    const paths = new Map<string, ReviewState>();
    for (const path of proven) {
      if (this.deps.states.stateOf(sessionID, turn.id, path) === 'unreviewed')
        paths.set(path, 'accepted');
    }
    this.deps.log.debug(
      `Judged turn ${turn.id} of session ${sessionID}: ${String(paths.size)} files accepted on their cards (${String(judgement.accepted.size - proven.size)} not proven by the turn's diff), ${String(judgement.marks.size)} marked`,
    );
    const kinds = new Set<ReviewMark>();
    for (const set of judgement.marks.values()) for (const mark of set) kinds.add(mark);
    if (kinds.size > 0 && this.deps.states.setMarks) {
      void this.deps.states
        .setMarks(
          sessionID,
          turn.id,
          REVIEW_MARKS.filter((mark) => kinds.has(mark)),
        )
        .catch((error: unknown) => {
          this.deps.log.warn(
            `Could not save the marks of session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }
    if (paths.size === 0) {
      done();
      return;
    }
    this.addPending(sessionID, turn.id, turn.at, new Set(paths.keys()));
    void this.deps.states.setStates(sessionID, turn.id, paths, { ifAbsent: true }).then(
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

  private addJudged(key: string): void {
    this.judged.add(key);
    if (this.judged.size <= this.judgedBound) return;
    const { store } = this.deps;
    const held = new Map<string, Set<string> | undefined>();
    for (const one of [...this.judged]) {
      const split = one.indexOf('\u0000');
      const sessionID = one.slice(0, split);
      let turns = held.get(sessionID);
      if (!held.has(sessionID)) {
        turns = store.session(sessionID)
          ? new Set(store.reviewTurns(sessionID).map((turn) => turn.id))
          : undefined;
        held.set(sessionID, turns);
      }
      if (turns?.has(one.slice(split + 1)) !== true) this.judged.delete(one);
    }
    this.judgedBound = Math.max(MIN_JUDGED_BOUND, 2 * this.judged.size);
  }

  /** Notes the saves a resync moved, as the session's judgement took them (m2 of review 2 of #373). */
  private seeResyncSaves(sessionID: string): void {
    const resync = this.deps.store.resyncSaves?.(sessionID);
    if (resync === undefined) return;
    this.resyncSeen.set(sessionID, {
      paths: new Set(resync.saved ?? []),
      more: resync.savedMore ?? 0,
    });
  }

  private saveAndEmit(sessionID: string): void {
    this.save();
    this.emit(sessionID);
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
    const marks = new Map<string, ReviewMark[]>();
    const more = new Set<ReviewMark>();
    for (const [path, set] of judgement.marks) {
      if (marks.size >= MAX_TURN_MARK_PATHS) {
        for (const mark of set) more.add(mark);
        continue;
      }
      marks.set(
        path,
        REVIEW_MARKS.filter((mark) => set.has(mark)),
      );
    }
    const one: TurnMarks = { sessionID, turnID: turn.id, at: turn.at, marks };
    if (more.size > 0) one.more = REVIEW_MARKS.filter((mark) => more.has(mark));
    this.marks.set(key, one);
    this.boundMarks();
  }

  /**
   * At most `MAX_MARKED_TURNS` turns, `MAX_MARKED_PATHS` paths and `MAX_MARK_CHARS` characters of
   * paths; the oldest turns go (their rows fall back to the record's turn flags: over-mark).
   */
  private boundMarks(): void {
    const chars = (one: TurnMarks) => {
      let sum = 0;
      for (const path of one.marks.keys()) sum += path.length;
      return sum;
    };
    let paths = 0;
    let total = 0;
    for (const one of this.marks.values()) {
      paths += one.marks.size;
      total += chars(one);
    }
    while (
      this.marks.size > MAX_MARKED_TURNS ||
      paths > MAX_MARKED_PATHS ||
      total > MAX_MARK_CHARS
    ) {
      const oldest = this.marks.keys().next().value;
      if (oldest === undefined) break;
      const one = this.marks.get(oldest);
      paths -= one?.marks.size ?? 0;
      total -= one ? chars(one) : 0;
      this.marks.delete(oldest);
    }
  }

  /**
   * At most `MAX_ACCEPTED_CALLS` calls, `MAX_RECORDED_FILES` files and `MAX_RECORDED_CHARS`
   * characters; the oldest go first.
   */
  private boundCalls(): void {
    const chars = (call: AcceptedCall) => call.files.reduce((sum, file) => sum + charsOf(file), 0);
    let files = 0;
    let total = 0;
    for (const call of this.calls.values()) {
      files += call.files.length;
      total += chars(call);
    }
    while (
      this.calls.size > MAX_ACCEPTED_CALLS ||
      ((files > MAX_RECORDED_FILES || total > MAX_RECORDED_CHARS) && this.calls.size > 1)
    ) {
      const oldest = this.calls.keys().next().value;
      if (oldest === undefined) break;
      const call = this.calls.get(oldest);
      files -= call?.files.length ?? 0;
      total -= call ? chars(call) : 0;
      this.calls.delete(oldest);
    }
  }

  // The workspace state

  private load(): void {
    const raw = this.deps.persist?.load();
    if (!isRecord(raw)) return;
    const oldest = this.now() - MAX_CALL_AGE_MS;
    if (Array.isArray(raw.calls)) {
      for (const entry of raw.calls) {
        const call = callOf(entry);
        if (call && call.at >= oldest) {
          this.calls.set(callKey(call.sessionID, call.messageID, call.callID), call);
        }
      }
      this.boundCalls();
    }
    for (const [name, set] of [
      ['reviewed', this.reviewedCalls],
      ['withdrawn', this.withdrawnCalls],
    ] as const) {
      const list = raw[name];
      if (!Array.isArray(list)) continue;
      for (const key of list)
        if (typeof key === 'string' && key.split('\u0000').length === 3) this.know(set, key);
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
          if (kept.length > 0 && path !== '__proto__' && marks.size < MAX_TURN_MARK_PATHS) {
            marks.set(path, kept);
          }
        }
        const more = markList(entry.x);
        if (marks.size === 0 && more.length === 0) continue;
        const one: TurnMarks = { sessionID, turnID, at, marks };
        if (more.length > 0) one.more = more;
        this.marks.set(turnKey(sessionID, turnID), one);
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
          f: call.files.map((file) => {
            const one: unknown[] = [file.path, file.hash];
            if (file.from !== undefined || file.unshown) one.push(file.from ?? null);
            if (file.unshown) one.push(1);
            return one;
          }),
        };
        if (call.partial) entry.p = 1;
        return entry;
      }),
      reviewed: [...this.reviewedCalls],
      withdrawn: [...this.withdrawnCalls],
      // A turn judged without marks is kept here only to read it by its own marks (m3).
      marks: [...this.marks.values()]
        .filter((one) => one.marks.size > 0 || one.more !== undefined)
        .map((one) => {
          const m: Json = {};
          for (const [path, list] of one.marks) m[path] = [...list];
          const entry: Json = { s: one.sessionID, t: one.turnID, at: one.at, m };
          if (one.more) entry.x = [...one.more];
          return entry;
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
    const [path, hash, from, unshown] = entry as unknown[];
    if (typeof path !== 'string' || typeof hash !== 'string') return undefined;
    const file: AcceptedFile = { path, hash };
    if (typeof from === 'string') file.from = from;
    if (unshown === 1) file.unshown = true;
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
