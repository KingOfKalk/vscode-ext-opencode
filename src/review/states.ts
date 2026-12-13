// The review states of the changes (SPEC-CHG-01, decision 5 of #16): kept in OpenCode, in
// `Session.metadata["vscodeExt.review"]`, so a reload and other windows see them.
//
// - Only `accepted` and `discarded` are written; a change without an entry is `unreviewed`.
// - At most `MAX_REVIEW_ENTRIES` entries in all: past that, the oldest turns go whole and every
//   change of a turn that started at or before `acceptedBefore` counts as accepted, unless an entry
//   says otherwise; never a turn of the write at hand goes first. Turns left past the cap keep their
//   `discarded` entries only.
// - Shape: `{turns: {[turnID]: {at, files: {[path]: "accepted" | "discarded"}}}, acceptedBefore?}`.
//   `at` is when the turn started (epoch ms), so the oldest turns are known without the history.
//   Keys this version does not know (in the review object, in a turn, turns of another shape) are
//   written back as they came, so an older version keeps a later one's data (#235). An
//   `acceptedBefore` later than now is ignored, and written back as it came unless a trim sets
//   its own. A file entry this version cannot read (a state it does not know, another shape) is
//   written back as it came too, until this version sets that path; it counts for no cap and goes
//   with its turn.
// - Tasks (SPEC-CHG-06, -10, #235): `tasks: {[from]: {to?, at, done?: true, again?}}`, one record
//   per task of the session that has a user turn, keyed by its first user turn, written at its
//   end; `done` once every file of it is resolved (with the write that resolves the last one). At
//   most `MAX_REVIEW_TASKS`; the oldest (by `at`) go first. A task that started at or before
//   `acceptedBefore` counts as done. A record this version cannot read is written back as it came.
//   `again` (#286): the paths that root turns a subagent's result started after its last user turn
//   changed (at most `MAX_AGAIN_PATHS` paths and `MAX_AGAIN_CHARS` characters in all, written
//   sorted), or `true` past that: every listed path of the task counts as changed again after it,
//   also after a reload and in another window. What this version writes is always `true` or 1 to
//   `MAX_AGAIN_PATHS` paths, so a version without #295 reads it. An `again` this version cannot read
//   (an empty list, 21 or more paths, past the character cap, another shape) reads as `true`
//   (over-mark, never under-mark) and the raw value (`otherAgain`) is written back as it came until
//   a write sets `again`. Task ends of several windows for one task (same `from` and `to`) union
//   their `again` (`TaskPatch.mergeAgain`); any other write replaces it, and `again: []` clears it.
//   `subagents` (SPEC-CHG-10, FR-CHG-11, #303): the descendant sessions whose turns the task took,
//   each `{session, from, to?, again?}` (its first and last user turn within the task, and what its
//   own result turns changed after `to`, as `again`), at most `MAX_TASK_SUBAGENTS`, so that a
//   reload and another window show their rows too. Their review states live in each subagent's
//   own metadata (decision 2 of #17). A list this version cannot read whole is written back as it
//   came (`otherSubagents`) and read as far as its entries have the shape; task ends of several
//   windows join their lists by session (`mergeAgain`: one session's two ranges join to the widest,
//   with `again: true`), and a raw list stays, with the sources it does not name added. A write
//   that replaces the list names the record's list it was made from (`base`, never stored) and
//   takes in what another window changed there since (`mergeSources`, #339).
//   `moreSubagents` and `moreFiles` (review 1 of #303, M2): the descendants with changes that are no
//   source (past the cap, no user turn in the task) and their files, counted where not all are
//   known. While set the task stays open; Accept all writes them as 0, which removes them.
//   `dropped: true` (#322): a committed revert took the task's root turns back, but not its
//   subagents' changes: the record keeps only its sources, which stay open until each is resolved
//   (in the subagent's own chat), and counts what no chat can resolve in `moreSubagents` and
//   `moreFiles` (#331). A write of the same task that does not name it keeps it; any
//   other value is kept as it came and reads as a task whose root turns count (over-mark). Its
//   list names at most `MAX_DROPPED_SOURCES` (#337, N6), those past `MAX_TASK_SUBAGENTS` with
//   `again: true` instead of a list (over-mark), which bounds its size.
//   `carriedSubagents` and `carriedFiles` (#337): what the commits of earlier tasks of the session
//   left counted, which the end of this task took over from their records, so that its Accept all
//   clears them. They count as `moreSubagents` and `moreFiles` do, but apart from them: windows
//   that see the same task end join each pair with the larger value, and one window's take-over
//   must not hide behind another window's larger count of its own descendants.
//   Size (#343): the `tasks` key stays within `MAX_TASKS_CHARS` characters of JSON. Past it,
//   records are folded (`foldTasks`): first their `again` lists become `true`, then their sources
//   become counts (`moreSubagents`, `moreFiles`, marked `folded`: a lower bound). Over-mark, never
//   under-mark: no count and no record goes.
// - Task-level states (#293): `ranges: {[from + \u0001 + to]: {at, files}}`, the shape of a turn, for a
//   write on a task's row (Accept, Discard, Accept all): its paths, in the same write as the
//   states of the turns that list them. A task-level state decides the task's row for the whole
//   range, also for turns the extension did not know when it was written; a turn's `discarded`
//   still wins over a task-level `accepted`. At most `MAX_REVIEW_ENTRIES` entries of their own
//   (the oldest ranges go whole; the turns' states stay, so the row falls back to them). A version
//   without this key keeps it as it came (an unknown key of the review object).
// - Every write goes through `MetadataWriter` (SPEC-CHG-11): read, change this key, keep every
//   other one, also those of other clients, write the whole object, one write per session at a
//   time. The states of one burst (Accept all of 1,000 files) are one write. Two windows or clients
//   that write at once: the last write wins (OpenCode has no compare-and-set).
// - A write of task records that fails, or that a reload cuts off, is not lost (#352): what it
//   adds joins the record later (`TaskJoin`: sources unioned, the larger counts, the wider `to`;
//   never a `done`, a removal or a lower count), retried with a growing wait and kept in the
//   workspace state for the next start (`ReviewStates`).
// No VS Code API here: the unit tests drive it with a fake writer.
import { isRecord, type Json, num } from '../api/json';
import { MAX_SSE_BYTES } from '../api/sse';
import { type MetadataWriter, NotConnectedError } from '../permissions/modes';
import { OpenCodeError } from '../api/errors';
import { RANGE_SEPARATOR } from '../chat/protocol';

/** The metadata key of the review states. */
export const REVIEW_KEY = 'vscodeExt.review';

/** The review states keep at most this many entries (decision 5 of #16). */
export const MAX_REVIEW_ENTRIES = 2_000;

/** The review states keep at most this many task records per session (#235); the oldest go. */
export const MAX_REVIEW_TASKS = 100;

/**
 * A task record names at most this many paths that changed again after the task (#286); past it,
 * `again: true` (every listed path counts), so 100 records stay small.
 */
export const MAX_AGAIN_PATHS = 20;

/**
 * The paths of an `again` list have at most this many characters in all (UTF-16 code units, the
 * `length` of the paths summed, not bytes or the escaped JSON); past it, `again: true`, so 100
 * records stay near 200 KB for ASCII paths (#295).
 */
export const MAX_AGAIN_CHARS = 2_048;

/**
 * A task record names at most this many subagent sessions (#303); the task's result shows the
 * rows of those, and the paths of any other as rows no diff lists (Accept and Open file only).
 */
export const MAX_TASK_SUBAGENTS = 50;

/**
 * A task a commit took back (`dropped`, #331) names at most this many sources (#337, review 1 of
 * #336, N6): its own and the descendants past `MAX_TASK_SUBAGENTS` the commit made sources, so that
 * a reload and another window still know them (`knows`, and no restore from a Discard in their own
 * chats). Those past `MAX_TASK_SUBAGENTS` are written with `again: true` instead of a list
 * (`boundAgain`), so each adds its three IDs and about 50 bytes (about 140 bytes with OpenCode's
 * IDs): at most about 7 KB per record, 700 KB for `MAX_REVIEW_TASKS` records.
 */
export const MAX_DROPPED_SOURCES = 2 * MAX_TASK_SUBAGENTS;

/**
 * The `tasks` key of the review object has at most this many characters of JSON (#343): 4 MiB, an
 * eighth of the largest event the extension's stream takes (`MAX_SSE_BYTES`, 32 MiB). OpenCode
 * itself takes metadata of any size probed (P12: 64 MiB is 204 in 2.4.1–2.4.3) and sends the whole
 * object in `session.metadata.updated`, so that event, not OpenCode, is the limit: past 32 MiB the
 * stream ends and every window reconnects. The rest is the margin for the other keys of the same
 * metadata (the states of 2,000 turn entries and 2,000 range entries, up to 4,096 characters of
 * path each, about 16.5 MB at worst; modes, grants, other clients). Without the fold, 100 records
 * with 50 sources and full `again` lists were about 11.5 MB (review 1 of #342, N4).
 */
export const MAX_TASKS_CHARS = MAX_SSE_BYTES / 8;

/**
 * The whole metadata a write sends stays within this many characters of JSON where folding the
 * task records can make it so (#343, review 1 of #350, N2): what the event stream takes in one
 * message less 64 KiB for the event around it (its type, the session ID).
 */
export const MAX_METADATA_CHARS = MAX_SSE_BYTES - 64 * 1024;

/** How many sources a task record names: more of a `dropped` one (#337, N6). */
const sourceCap = (dropped: boolean): number =>
  dropped ? MAX_DROPPED_SOURCES : MAX_TASK_SUBAGENTS;

/** A subagent session a task took turns of (#303): its first and last user turn in the task. */
export interface StoredSource {
  session: string;
  from: string;
  to?: string;
  /** What its result turns after `to` changed (`StoredTask.again`'s rule). */
  again?: true | readonly string[];
}

/** A turn ID or a path longer than this is not kept (a path of 4,096 is the usual OS limit). */
const MAX_KEY_LENGTH = 4_096;

/** What a change's review state can be after the write (SPEC-CHG-05; per change in v0.7.0). */
export type ReviewState = 'unreviewed' | 'accepted' | 'discarded';

/** The states written: `unreviewed` is the absence of an entry. */
export type StoredState = Exclude<ReviewState, 'unreviewed'>;

export interface StoredTurn {
  /** When the turn started (epoch ms). */
  at: number;
  /** A null-prototype object: `toString` and the like are no paths. */
  files: Record<string, StoredState>;
  /** The turn's other keys (a later version's, #235), written back as they came. */
  rest?: Json;
  /** File entries this version cannot read (a later version's state or shape), written back as they came. */
  otherFiles?: Json;
  /**
   * Marks of review mode "per change" (#359): why rows of the turn wait. Another window that did
   * not judge the turn marks every unreviewed row of it with them (over-mark). Only ever added.
   */
  marks?: StoredMark[];
}

/** A mark of a turn (`StoredTurn.marks`, the same names as the rows' marks, SPEC-CHG-09). */
export type StoredMark = 'withoutReview' | 'formatter' | 'afterAccept';

/** The marks in the order they are stored. */
export const STORED_MARKS: readonly StoredMark[] = ['withoutReview', 'formatter', 'afterAccept'];

/** At most this many turns of a record keep marks; the oldest lose theirs first. */
export const MAX_MARKED_RECORD_TURNS = 500;

export interface StoredReview {
  turns: Record<string, StoredTurn>;
  /** Every change of a turn that started at or before this time counts as accepted. */
  acceptedBefore?: number;
  /** The review object's other keys (a later version's), written back as they came. */
  rest?: Json;
  /** Entries of `turns` this version cannot read (a later version's shape), written back as they came. */
  otherTurns?: Json;
  /** An `acceptedBefore` this version ignores (later than now, not a number), written back as it came. */
  otherAcceptedBefore?: unknown;
  /**
   * Task-level states (#293), by the task's range key (`from`, the separator, `to`); the shape of
   * a turn. A task's own Accept or Discard decides its row, whatever the turns the index knows.
   */
  ranges: Record<string, StoredTurn>;
  /** Ranges this version cannot read, written back as they came. */
  otherRanges?: Json;
  /** The task records (#235), by their first user turn. */
  tasks: Record<string, StoredTask>;
  /** Task records this version cannot read, written back as they came. */
  otherTasks?: Json;
}

/** The record of one task (SPEC-CHG-06, -10, #235), keyed by its first user turn (`from`). */
export interface StoredTask {
  /** Its last user turn, if it has more than one. */
  to?: string;
  /** When it ended (epoch ms). */
  at: number;
  /** Every file of it is resolved (accepted or discarded). */
  done?: true;
  /**
   * Paths that root turns a subagent's result started after its last user turn changed (#286), at
   * most `MAX_AGAIN_PATHS`; `true`: more, or not all known (every listed path counts).
   */
  again?: true | readonly string[];
  /**
   * An `again` this version cannot read (#295): it reads as `again: true`, and this raw value is
   * written back as it came until a write sets `again`.
   */
  otherAgain?: unknown;
  /**
   * The subagent sessions whose turns the task took (#303), at most `MAX_TASK_SUBAGENTS`
   * (`MAX_DROPPED_SOURCES` of a `dropped` one, #337).
   */
  subagents?: readonly StoredSource[];
  /** A `subagents` this version cannot read whole (#303), written back as it came. */
  otherSubagents?: unknown;
  /**
   * Descendants with changes that are no source (review 1 of #303, M2: past `MAX_TASK_SUBAGENTS`,
   * no user turn in the task), and their files: the task stays open while set (0 removes them).
   */
  moreSubagents?: number;
  moreFiles?: number;
  /**
   * A committed revert took its root turns back (#322): only its subagents' sources are left, open
   * until each is resolved, and the counts of what no chat can resolve (#331). Never unset by a
   * write of the same task.
   */
  dropped?: true;
  /**
   * What the commits of earlier tasks of the session left counted (`moreSubagents`, `moreFiles`
   * of their `dropped` records), taken over by this task's end (#337): open as those are, until
   * Accept all writes them as 0.
   */
  carriedSubagents?: number;
  carriedFiles?: number;
  /**
   * Its counts stand in part for sources a fold turned into counts (`foldTasks`; #343, review 2 of
   * #350, R2-N5): one subagent and one file each, a lower bound of what they changed, so the task
   * result says "at least". Only `true` is read; it goes with the counts.
   */
  folded?: true;
  /**
   * The `at` of a task end's write made while its check of the calls runs (#348, review 1 of #346,
   * M1): its `moreSubagents` and `moreFiles` hold one more for what the check has not read yet.
   * v0.5.0 keeps this key and the counts as keys it does not read (it shows nothing for them, as
   * for every count). The task end's record once the check is done (`TaskPatch.settles`, that `at`)
   * takes the counts it found, but at most one lower than the record's (review 1 of #355, M3). A
   * write that only joins below those counts (another window's task end that counts less, a second
   * such write) keeps the mark; any other write drops it (one that counts as much or more, a fold,
   * this window's own `done` or Accept all), and the record's counts then join as before (never
   * lower). Only a whole number is read.
   */
  checking?: number;
  /** The record's other keys (a later version's), written back as they came. */
  rest?: Json;
}

/**
 * A record to write: the whole of it (`rest` is kept from the one there), or null to remove it.
 * `mergeAgain`: a task end (#295): its `again` is joined with that of the record of the same
 * `from` and `to` instead of replacing it, so windows that each know part of it keep all of it.
 * (A `done` write of a task this window found resolved joins so too.) `taskEnd`: the write of a
 * task end itself (`TaskResults.record`; review 2 of #342, M1), never stored: its `done` is no
 * `done` over counts of the same task, and its counts end a `done` (B1, P1). `base`: of a write
 * that replaces the list (`subagents` without `mergeAgain`), the record's list this window's list
 * was made from (#339, review 1 of #338, P1), never stored: the write takes in what another window
 * changed in the record since (`mergeSources`) instead of writing this window's stale copy.
 * `orGone`: a removal made so (never stored): the record goes if the merge leaves no source and no
 * count (or it is `done`), else it is written with what the merge kept. `baseCounts`: the counts
 * of the record it was made from (never stored): a count another window changed since is kept as
 * it is now, not set to the value the write names (#339, review 1 of #344, N2; over-mark).
 * `baseTo`: of a write that names a new `to` (a commit that cuts the task), the `to` of the record
 * it was made from (never stored): its `base` and `baseCounts` merge with that record as with one
 * of the same `to` (#343, review 2 of #344). `priors`: the lists of earlier writes of the same burst
 * that each replaced the list (never stored), applied in order before this one's, as if each had
 * been written and read back (#343, review 1 of #344). `provisional` (never stored): a task end
 * written while the check of its calls runs (#348, review 1 of #346, M1), whose `moreSubagents` and
 * `moreFiles` include what it added for what the check has not read (`subagents`, 0 or 1, and
 * `files`, 1): on a record of the same task that counts already (and is not `done`), that is left
 * out and no mark set, as the record stays open anyway (review 1 of #355, N3: a subagent only if
 * it added one); else the record gets the mark `checking` with this write's `at`. `settles` (never
 * stored): the `at` of that write, on the task end's record once the check is done: on a record of
 * the same task with that mark, its counts are set to this write's, also lower, but at most one
 * lower than the record's (and a `done` of it counts while nothing is left counted), as every
 * write since joined below them (M3); else they join as for any task end.
 */
export type TaskPatch =
  | (Omit<StoredTask, 'rest' | 'otherAgain' | 'otherSubagents' | 'checking'> & {
      mergeAgain?: true;
      taskEnd?: true;
      provisional?: { subagents: number; files: number };
      settles?: number;
      base?: readonly StoredSource[];
      orGone?: true;
      baseTo?: string;
      priors?: readonly { base?: readonly StoredSource[]; list: readonly StoredSource[] }[];
      baseCounts?: {
        moreSubagents?: number;
        moreFiles?: number;
        carriedSubagents?: number;
        carriedFiles?: number;
      };
    })
  | null;

const isStored = (value: unknown): value is StoredState =>
  value === 'accepted' || value === 'discarded';

/** A turn ID or path to keep: not empty, not too long, and no key that would change a prototype. */
const isKey = (key: string) => key !== '' && key !== '__proto__' && key.length <= MAX_KEY_LENGTH;

const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** The keys of `raw` but `known`, as they came; undefined if there are none. */
function restOf(raw: Json, known: readonly string[]): Json | undefined {
  const rest: Json = {};
  let any = false;
  for (const [key, value] of Object.entries(raw)) {
    if (known.includes(key) || key === '__proto__') continue;
    rest[key] = value;
    any = true;
  }
  return any ? rest : undefined;
}

/**
 * The review states of a session's metadata, read leniently: a malformed state is left out, and
 * keys this version does not know are kept for the next write. An `acceptedBefore` later than
 * `now` (another client's clock or a bug) is ignored: it would mark every change accepted.
 */
export function reviewOf(metadata: unknown, now: number = Date.now()): StoredReview {
  const raw = isRecord(metadata) ? metadata[REVIEW_KEY] : undefined;
  const review: StoredReview = {
    turns: Object.create(null) as Record<string, StoredTurn>,
    tasks: Object.create(null) as Record<string, StoredTask>,
    ranges: Object.create(null) as Record<string, StoredTurn>,
  };
  if (!isRecord(raw)) return review;
  const rest = restOf(raw, ['turns', 'acceptedBefore', 'tasks', 'ranges']);
  if (rest) review.rest = rest;
  const before = num(raw.acceptedBefore);
  if (before !== undefined && Number.isFinite(before) && before <= now) {
    review.acceptedBefore = before;
  } else if (raw.acceptedBefore !== undefined) {
    review.otherAcceptedBefore = raw.acceptedBefore;
  }
  if (isRecord(raw.tasks)) readTasks(raw.tasks, review);
  if (isRecord(raw.turns)) {
    const other = readTurns(raw.turns, review.turns);
    if (other) review.otherTurns = other;
  }
  if (isRecord(raw.ranges)) {
    const other = readTurns(raw.ranges, review.ranges);
    if (other) review.otherRanges = other;
  }
  return review;
}

/** The turns (or ranges) of `raw` this version reads go into `into`; the others are returned as they came. */
function readTurns(raw: Json, into: Record<string, StoredTurn>): Json | undefined {
  let otherTurns: Json | undefined;
  for (const [turnID, turn] of Object.entries(raw)) {
    if (!isKey(turnID)) continue;
    const at = isRecord(turn) ? num(turn.at) : undefined;
    if (!isRecord(turn) || !isRecord(turn.files) || at === undefined || !Number.isFinite(at)) {
      otherTurns ??= {};
      otherTurns[turnID] = turn;
      continue;
    }
    const files = Object.create(null) as Record<string, StoredState>;
    let otherFiles: Json | undefined;
    for (const [path, state] of Object.entries(turn.files)) {
      if (!isKey(path)) continue;
      if (isStored(state)) files[path] = state;
      else {
        otherFiles ??= Object.create(null) as Json;
        otherFiles[path] = state;
      }
    }
    const stored: StoredTurn = { at, files };
    if (otherFiles) stored.otherFiles = otherFiles;
    // #359: marks this version knows; a value it cannot read goes back as it came.
    const marks = Array.isArray(turn.marks)
      ? STORED_MARKS.filter((mark) => (turn.marks as unknown[]).includes(mark))
      : [];
    const readable =
      Array.isArray(turn.marks) &&
      turn.marks.every((mark) => STORED_MARKS.includes(mark as StoredMark));
    if (readable && marks.length > 0) stored.marks = marks;
    const turnRest = restOf(turn, readable ? ['at', 'files', 'marks'] : ['at', 'files']);
    if (turnRest) stored.rest = turnRest;
    into[turnID] = stored;
  }
  return otherTurns;
}

/** The task records of a review object: those this version reads, the others kept as they came. */
function readTasks(raw: Json, review: StoredReview): void {
  for (const [from, task] of Object.entries(raw)) {
    if (!isKey(from)) continue;
    const at = isRecord(task) ? num(task.at) : undefined;
    const to = isRecord(task) ? task.to : undefined;
    const done = isRecord(task) ? task.done : undefined;
    const again = isRecord(task) ? task.again : undefined;
    if (
      !isRecord(task) ||
      at === undefined ||
      !Number.isFinite(at) ||
      (to !== undefined && (typeof to !== 'string' || !isKey(to))) ||
      (done !== undefined && done !== true)
    ) {
      review.otherTasks ??= {};
      review.otherTasks[from] = task;
      continue;
    }
    const stored: StoredTask = { at };
    if (typeof to === 'string') stored.to = to;
    if (done === true) stored.done = true;
    if (again === true) stored.again = true;
    else if (isAgainList(again)) stored.again = [...again];
    else if (again !== undefined) {
      // #295: an `again` this version cannot read still marks the task: every listed path counts.
      stored.again = true;
      stored.otherAgain = again;
    }
    if (task.subagents !== undefined) {
      const sources = sourcesOf(task.subagents, sourceCap(task.dropped === true));
      if (sources.length > 0) stored.subagents = sources;
      if (!isSourceList(task.subagents, sources)) stored.otherSubagents = task.subagents;
    }
    // Review 1 of #303, M2: a count this version cannot read still keeps the task open.
    const moreSubagents = countOf(task.moreSubagents);
    if (moreSubagents !== undefined) stored.moreSubagents = moreSubagents;
    const moreFiles = countOf(task.moreFiles);
    if (moreFiles !== undefined) stored.moreFiles = moreFiles;
    // #337: the same for what this task took over from earlier tasks' commits.
    const carriedSubagents = countOf(task.carriedSubagents);
    if (carriedSubagents !== undefined) stored.carriedSubagents = carriedSubagents;
    const carriedFiles = countOf(task.carriedFiles);
    if (carriedFiles !== undefined) stored.carriedFiles = carriedFiles;
    // #322: only `true` is read; another value stays in `rest` (its root turns count: over-mark).
    if (task.dropped === true) stored.dropped = true;
    if (task.folded === true) stored.folded = true;
    // #348: the `at` of the write that set it; another value stays in `rest`.
    const checking = task.checking;
    if (typeof checking === 'number' && Number.isSafeInteger(checking) && checking >= 0) {
      stored.checking = checking;
    }
    const rest = restOf(task, [
      'to',
      'at',
      'done',
      'again',
      'subagents',
      'moreSubagents',
      'moreFiles',
      'carriedSubagents',
      'carriedFiles',
      ...(task.dropped === true ? ['dropped'] : []),
      ...(task.folded === true ? ['folded'] : []),
      ...(stored.checking !== undefined ? ['checking'] : []),
    ]);
    if (rest) stored.rest = rest;
    review.tasks[from] = stored;
  }
}

/**
 * A count of a task record (review 1 of #303, M2): a whole number above 0; 0 or none: undefined;
 * anything else counts as 1 (over-mark, never under-mark).
 */
function countOf(raw: unknown): number | undefined {
  if (raw === undefined || raw === 0) return undefined;
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : 1;
}

/**
 * The subagent sources of a task record (#303) as far as they have the shape: an array of
 * `{session, from, to?, again?}` with keys, each session once, at most `cap` (`MAX_TASK_SUBAGENTS`;
 * `MAX_DROPPED_SOURCES` of a `dropped` task, #337).
 */
function sourcesOf(raw: unknown, cap: number): StoredSource[] {
  if (!Array.isArray(raw)) return [];
  const sources: StoredSource[] = [];
  const seen = new Set<string>();
  for (const entry of raw as unknown[]) {
    if (sources.length >= cap) break;
    if (!isRecord(entry)) continue;
    const { session, from, to, again } = entry;
    if (typeof session !== 'string' || !isKey(session) || seen.has(session)) continue;
    if (typeof from !== 'string' || !isKey(from)) continue;
    if (to !== undefined && (typeof to !== 'string' || !isKey(to))) continue;
    const source: StoredSource = { session, from };
    if (typeof to === 'string') source.to = to;
    // An `again` this version cannot read marks every path of the source (over-mark).
    if (again === true) source.again = true;
    else if (isAgainList(again)) source.again = [...again];
    else if (again !== undefined) source.again = true;
    seen.add(session);
    sources.push(source);
  }
  return sources;
}

/** Whether `raw` is exactly the list `sourcesOf` read (nothing left out, nothing read otherwise). */
function isSourceList(raw: unknown, sources: readonly StoredSource[]): boolean {
  if (!Array.isArray(raw) || raw.length !== sources.length) return false;
  return (raw as unknown[]).every(
    (entry) =>
      isRecord(entry) &&
      Object.keys(entry).every((key) => ['session', 'from', 'to', 'again'].includes(key)) &&
      (entry.again === undefined || entry.again === true || isAgainList(entry.again)),
  );
}

/**
 * A raw list of a later version (review 2 of #303, N4) less the entries of sources this version
 * read (`was`) and a write dropped (not in `now`); undefined if none is left. One it could not read
 * stays.
 */
function withoutDropped(
  raw: unknown,
  was: readonly StoredSource[] | undefined,
  now: readonly StoredSource[],
): unknown {
  if (!Array.isArray(raw)) return raw;
  const kept = new Set(now.map((source) => source.session));
  const dropped = new Set(
    (was ?? []).flatMap((source) => (kept.has(source.session) ? [] : [source.session])),
  );
  const left = (raw as unknown[]).filter(
    (entry) =>
      !(isRecord(entry) && typeof entry.session === 'string' && dropped.has(entry.session)),
  );
  if (left.length === raw.length) return raw;
  return left.length > 0 ? left : undefined;
}

/**
 * The subagent sources of two writes of one task (#303): each session once, at most `cap`
 * (`MAX_TASK_SUBAGENTS`; `MAX_DROPPED_SOURCES` of a `dropped` task, #337); the same source twice
 * joins its `again`. Those past `MAX_TASK_SUBAGENTS` keep `again` only as `true` (`boundAgain`).
 */
export function joinSources(
  a: readonly StoredSource[] | undefined,
  b: readonly StoredSource[] | undefined,
  cap = MAX_TASK_SUBAGENTS,
): StoredSource[] | undefined {
  const joined = new Map<string, StoredSource>();
  for (const source of [...(a ?? []), ...(b ?? [])]) {
    if (!isKey(source.session) || !isKey(source.from)) continue;
    if (source.to !== undefined && !isKey(source.to)) continue;
    const was = joined.get(source.session);
    if (!was) {
      if (joined.size >= cap) continue;
      const one: StoredSource = { session: source.session, from: source.from };
      if (source.to !== undefined) one.to = source.to;
      const again = joinAgain(source.again, undefined);
      if (again !== undefined) one.again = again;
      joined.set(source.session, one);
      continue;
    }
    if (was.from !== source.from || was.to !== source.to) {
      // Two windows saw different ranges of one session (review 1 of #303, M9): the widest, the
      // earliest `from` to the latest last turn; what is not in both is marked (over-mark).
      const from = source.from < was.from ? source.from : was.from;
      const lastOf = (one: StoredSource) => one.to ?? one.from;
      const last = lastOf(source) > lastOf(was) ? lastOf(source) : lastOf(was);
      const wide: StoredSource = { session: source.session, from, again: true };
      if (last !== from) wide.to = last;
      joined.set(source.session, wide);
      continue;
    }
    const again = joinAgain(was.again, source.again);
    if (again !== undefined) joined.set(source.session, { ...was, again });
  }
  return joined.size === 0 ? undefined : boundAgain([...joined.values()]);
}

/** Two sources of one session say the same (#303). */
const sameSource = (a: StoredSource, b: StoredSource): boolean =>
  a.session === b.session && a.from === b.from && a.to === b.to && sameAgain(a.again, b.again);

/**
 * The list a write that replaces it leaves (`mine`, made from the record's list `base`), with the
 * record's list `stored` at the time of the write (#339; review 1 of #338, P1; review 2, N3): by
 * session, what only one side changed since `base` wins. So a source another window added stays,
 * one it keyed again (`TaskResults.rekey`) is not set back to the old range by a window that did
 * not hear that commit, and one it removed (resolved, counted) stays removed where this window
 * changed nothing of it. Where both changed the same source, `joinSources` joins them (the widest
 * range with `again: true`: over-mark); where this window changed one another window removed, this
 * window's stays (over-mark). In this window's order, then the others'; at most `cap`. `cut`
 * gets the sources past the cap that only another window named (review 1 of #344, N3): no count
 * of the record holds them, so the write counts them (`moreSubagents`, `moreFiles`).
 */
export function mergeSources(
  base: readonly StoredSource[],
  mine: readonly StoredSource[],
  stored: readonly StoredSource[] | undefined,
  cap = MAX_TASK_SUBAGENTS,
  cut?: StoredSource[],
): StoredSource[] | undefined {
  const bySession = (list: readonly StoredSource[]) => {
    const map = new Map<string, StoredSource>();
    for (const one of list) if (!map.has(one.session)) map.set(one.session, one);
    return map;
  };
  const was = bySession(base);
  const theirs = bySession(stored ?? []);
  const out: StoredSource[] = [];
  const seen = new Set<string>();
  for (const one of mine) {
    if (seen.has(one.session)) continue;
    seen.add(one.session);
    const before = was.get(one.session);
    const now = theirs.get(one.session);
    if (now === undefined) {
      // New here, or removed there since: this window's, unless it changed nothing of it and the
      // other window removed it.
      if (before === undefined || !sameSource(one, before)) out.push(one);
      continue;
    }
    if (before !== undefined && sameSource(one, before)) out.push(now);
    else if ((before !== undefined && sameSource(now, before)) || sameSource(now, one)) {
      out.push(one);
    } else {
      // Both changed it, or both added it, differently.
      out.push(...(joinSources([now], [one], cap) ?? [one]));
    }
  }
  for (const [session, now] of theirs) {
    if (seen.has(session)) continue;
    seen.add(session);
    const before = was.get(session);
    // Removed here: it goes, unless the other window changed it since (over-mark).
    if (before !== undefined && sameSource(now, before)) continue;
    out.push(now);
  }
  const joined = joinSources(out, undefined, cap);
  if (cut !== undefined) {
    const kept = new Set((joined ?? []).map((one) => one.session));
    const own = new Set(mine.map((one) => one.session));
    for (const one of out) {
      if (!kept.has(one.session) && !own.has(one.session) && isKey(one.session)) cut.push(one);
    }
  }
  return joined;
}

/**
 * The size bound of a `dropped` record's list (#337, N6): a source past `MAX_TASK_SUBAGENTS` keeps
 * an `again` list as `true` (every path of it counts as changed again: over-mark), so the 50 more
 * a `dropped` record names add their IDs only.
 */
function boundAgain(sources: StoredSource[]): StoredSource[] {
  return sources.map((source, index) =>
    index >= MAX_TASK_SUBAGENTS && Array.isArray(source.again)
      ? { ...source, again: true }
      : source,
  );
}

/**
 * Whether `list` names a subagent session `listed` does not (review 1 of #355, M1; review 2, N2):
 * such a task end ends a `done`, and drops the mark `checking`.
 */
const newSources = (
  listed: readonly StoredSource[] | undefined,
  list: readonly StoredSource[] | undefined,
): boolean =>
  (list ?? []).some((one) => !(listed ?? []).some((known) => known.session === one.session));

/** Two lists of subagent sources say the same (#303). */
const sameSources = (
  a: readonly StoredSource[] | undefined,
  b: readonly StoredSource[] | undefined,
): boolean =>
  a === b ||
  ((a?.length ?? 0) === (b?.length ?? 0) &&
    (a ?? []).every((one, index) => {
      const other = b?.[index];
      return (
        other !== undefined &&
        one.session === other.session &&
        one.from === other.from &&
        one.to === other.to &&
        sameAgain(one.again, other.again)
      );
    }));

/**
 * A task's `again` as this version reads it: 1 to `MAX_AGAIN_PATHS` paths, each a key, at most
 * `MAX_AGAIN_CHARS` characters in all.
 */
function isAgainList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_AGAIN_PATHS &&
    value.every((path) => typeof path === 'string' && isKey(path)) &&
    value.reduce((n: number, path: string) => n + path.length, 0) <= MAX_AGAIN_CHARS
  );
}

/**
 * The `again` to write for these paths (#295): none for no path, the paths once each and sorted
 * (two windows write the same list), or `true` past `MAX_AGAIN_PATHS` paths or `MAX_AGAIN_CHARS`
 * characters, or for a path this version would not read back (empty, too long).
 */
export function normalAgain(paths: Iterable<string>): true | string[] | undefined {
  const unique = [...new Set(paths)].sort();
  if (unique.length === 0) return undefined;
  return isAgainList(unique) ? unique : true;
}

/** Two `again` values say the same: the same paths in any order, or both `true`, or none. */
export const sameAgain = (
  a: true | readonly string[] | undefined,
  b: true | readonly string[] | undefined,
): boolean =>
  a === b ||
  (Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((path) => b.includes(path)));

/**
 * What two `again` values name together (#295): `true` wins, else the union under the caps of
 * `normalAgain`; undefined if neither names a path.
 */
export function joinAgain(
  a: true | readonly string[] | undefined,
  b: true | readonly string[] | undefined,
): true | string[] | undefined {
  if (a === true || b === true) return true;
  return normalAgain([...(a ?? []), ...(b ?? [])]);
}

type Patch = Exclude<TaskPatch, null>;

/** The counts of a task record (review 1 of #303, M2; #337): each joins and keeps alike. */
const COUNTS = ['moreSubagents', 'moreFiles', 'carriedSubagents', 'carriedFiles'] as const;

/**
 * Two patches of one task in one burst (#295, M1): the later one wins, but its `done` joins the
 * earlier one's, and its `again` joins the earlier one's when it is a task end (`mergeAgain`) or
 * names none, so a `done` write never takes back what a task end of the same burst named.
 */
function combinePatches(earlier: Patch, later: Patch): Patch {
  if (earlier.to !== later.to) return later;
  const { again, mergeAgain, subagents, taskEnd, base, ...rest } = later;
  const out: Patch = rest;
  if (earlier.done === true) out.done = true;
  // A task end and a later write of the same burst: a task end, unless that write is a `done` of
  // this window, which found the task resolved (review 2 of #342, M1).
  if (taskEnd === true || (earlier.taskEnd === true && later.done !== true)) out.taskEnd = true;
  // #322: a task whose root turns a commit took back stays so.
  if (earlier.dropped === true) out.dropped = true;
  // #303: the subagent sources of a task end stay with a later write of the same burst.
  // #343 (review 1 of #344): two writes that each replace the list, the later one made from the
  // record's list (`base`): the earlier one goes first (`priors`), as if it had been written and
  // read back, so its change stays where the later one changed nothing of that source.
  const bothReplace =
    subagents !== undefined &&
    mergeAgain !== true &&
    base !== undefined &&
    earlier.subagents !== undefined &&
    earlier.mergeAgain !== true;
  const sources =
    subagents === undefined
      ? earlier.subagents
      : mergeAgain === true
        ? joinSources(earlier.subagents, subagents, sourceCap(out.dropped === true))
        : subagents;
  if (sources !== undefined) out.subagents = sources;
  if (bothReplace && earlier.subagents !== undefined) {
    out.priors = [
      ...(earlier.priors ?? []),
      { ...(earlier.base === undefined ? {} : { base: earlier.base }), list: earlier.subagents },
      ...(later.priors ?? []),
    ];
  } else if ((subagents === undefined || mergeAgain === true) && earlier.priors !== undefined) {
    out.priors = [...earlier.priors, ...(later.priors ?? [])];
  }
  // #343 (review 1 of #350, N6): a cut's old `to` stays with a later write of the new one.
  if (out.baseTo === undefined && earlier.baseTo !== undefined) out.baseTo = earlier.baseTo;
  // #339 (P1): the record's list that the list to write was made from.
  const from = subagents !== undefined && mergeAgain !== true ? base : earlier.base;
  if (from !== undefined) out.base = from;
  // #343 (review 3 of #350, N3): the mark of a lower bound stays with a later write of the burst.
  if (earlier.folded === true) out.folded = true;
  // #348 (review 1 of #346, M1): a task end's provisional write not yet written, and the record
  // that settles it, in one burst: one task end with the latter's counts, never below the former's
  // less what it added for what the check had not read. With another task end of the burst that
  // counts below that and names no new source, it stays provisional, with its `at` for the
  // settling write (review 1 of #355, N2; review 2, N1); else the counts join, never lower.
  const settles =
    later.settles !== undefined &&
    earlier.provisional !== undefined &&
    earlier.at === later.settles;
  // What the provisional write added for what its check had not read (review 2 of #355, N1): the
  // same boundary as the record's mark (`patchedTasks`).
  const added = (key: (typeof COUNTS)[number]): number =>
    earlier.provisional === undefined
      ? 0
      : key === 'moreSubagents'
        ? earlier.provisional.subagents
        : key === 'moreFiles'
          ? earlier.provisional.files
          : 0;
  if (settles) delete out.settles;
  else if (
    earlier.provisional !== undefined &&
    mergeAgain === true &&
    COUNTS.every((key) => (later[key] ?? 0) <= (earlier[key] ?? 0) - added(key)) &&
    !newSources(earlier.subagents, later.subagents)
  ) {
    out.provisional = earlier.provisional;
    out.at = earlier.at;
  }
  // Review 1 of #303, M2: the counts of the later write, else the earlier one's; a task end joins.
  // The write that settles a provisional one joins with what that one had less what it added
  // (review 2 of #355, N1: a task end between them in the burst counted no more than that).
  for (const key of COUNTS) {
    const value =
      later[key] === undefined
        ? earlier[key]
        : settles
          ? Math.max(later[key], (earlier[key] ?? 0) - added(key))
          : mergeAgain === true
            ? Math.max(later[key], earlier[key] ?? 0)
            : later[key];
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  // #339 (N2): the counts the earlier write's were made from, while the later one names none.
  if (
    out.baseCounts === undefined &&
    earlier.baseCounts !== undefined &&
    COUNTS.every((key) => later[key] === undefined)
  ) {
    out.baseCounts = earlier.baseCounts;
  }
  // #339 (review 2 of #344, R2-N4): a removal stays one while the later write names no list.
  if (earlier.orGone === true && subagents === undefined) out.orGone = true;
  if (again === undefined) {
    if (earlier.again !== undefined) out.again = earlier.again;
    if (earlier.mergeAgain === true) out.mergeAgain = true;
  } else if (mergeAgain === true && earlier.again !== undefined) {
    out.again = joinAgain(earlier.again, again) ?? [];
    if (earlier.mergeAgain === true) out.mergeAgain = true;
  } else {
    out.again = again;
    if (mergeAgain === true) out.mergeAgain = true;
  }
  return out;
}

/** Whether a task counts as done: its record says so, or it ended at or before `acceptedBefore`. */
export function taskDone(review: StoredReview, task: StoredTask): boolean {
  return (
    task.done === true || (review.acceptedBefore !== undefined && task.at <= review.acceptedBefore)
  );
}

/**
 * The review state of one change: its entry, else `accepted` for a turn that started at or before
 * `acceptedBefore` (the turn's own `at`, or `at` as the caller knows it), else `unreviewed`.
 */
export function stateOf(
  review: StoredReview,
  turnID: string,
  path: string,
  at: number | undefined,
): ReviewState {
  const turn = own(review.turns, turnID);
  const entry = turn ? own(turn.files, path) : undefined;
  if (entry) return entry;
  const started = turn?.at ?? at;
  return review.acceptedBefore !== undefined &&
    started !== undefined &&
    started <= review.acceptedBefore
    ? 'accepted'
    : 'unreviewed';
}

/**
 * The review states with `accepted` added for these paths of these turns where the record has no
 * entry (review mode "per change", #359: edits accepted on their cards, judged and on their way
 * into the record): what the manager and the summary read meanwhile. Never over an entry, so a
 * `discarded` stays. The record itself is not changed; without any path to add it comes back as
 * it is.
 */
export function withAccepted(
  review: StoredReview,
  overlay: ReadonlyMap<string, { at: number; paths: ReadonlySet<string> }> | undefined,
): StoredReview {
  if (overlay === undefined || overlay.size === 0) return review;
  let turns: Record<string, StoredTurn> | undefined;
  for (const [turnID, { at, paths }] of overlay) {
    if (!isKey(turnID)) continue;
    const turn = own(review.turns, turnID);
    let files: Record<string, StoredState> | undefined;
    for (const path of paths) {
      if (!isKey(path) || (turn && Object.hasOwn(turn.files, path))) continue;
      files ??= Object.assign(Object.create(null) as Record<string, StoredState>, turn?.files);
      files[path] = 'accepted';
    }
    if (files === undefined) continue;
    turns ??= Object.assign(Object.create(null) as Record<string, StoredTurn>, review.turns);
    turns[turnID] = { ...turn, at: turn?.at ?? at, files };
  }
  return turns === undefined ? review : { ...review, turns };
}

/** New states of one turn: the time it started and the state per path. */
export interface TurnStates {
  at: number;
  files: ReadonlyMap<string, ReviewState>;
  /**
   * Paths of `files` set only where the record has no entry when the write goes (#359: an
   * `accepted` of review mode "per change" never replaces a click, review 1 of #373, m2).
   */
  ifAbsent?: ReadonlySet<string>;
  /** Marks added to the turn (#359, `StoredTurn.marks`). */
  marks?: ReadonlySet<StoredMark>;
}

const turnJson = (turn: StoredTurn): Json => ({
  ...turn.rest,
  at: turn.at,
  files: Object.fromEntries([
    ...Object.entries(turn.otherFiles ?? {}),
    ...Object.entries(turn.files),
  ]),
  ...(turn.marks === undefined || turn.marks.length === 0 ? {} : { marks: [...turn.marks] }),
});

const taskJson = (task: StoredTask): Json => {
  const json: Json = { ...task.rest };
  if (task.to !== undefined) json.to = task.to;
  json.at = task.at;
  if (task.done) json.done = true;
  // A value this version cannot read goes back as it came (#295).
  if (task.otherAgain !== undefined) json.again = task.otherAgain;
  else if (task.again !== undefined) json.again = task.again === true ? true : [...task.again];
  // #303: a list this version could not read whole goes back as it came, with the sources a task
  // end added that it does not name (review 1 of #303, N5).
  const sources = (task.subagents ?? []).map((source) => {
    const one: Json = { session: source.session, from: source.from };
    if (source.to !== undefined) one.to = source.to;
    if (source.again !== undefined) one.again = source.again === true ? true : [...source.again];
    return one;
  });
  if (task.otherSubagents !== undefined) {
    const raw = task.otherSubagents;
    if (Array.isArray(raw)) {
      const named = new Set(
        (raw as unknown[]).flatMap((entry) =>
          isRecord(entry) && typeof entry.session === 'string' ? [entry.session] : [],
        ),
      );
      json.subagents = [
        ...(raw as Json[]),
        ...sources.filter((one) => typeof one.session === 'string' && !named.has(one.session)),
      ];
    } else json.subagents = raw;
  } else if (sources.length > 0) json.subagents = sources;
  if (task.moreSubagents !== undefined && task.moreSubagents > 0) {
    json.moreSubagents = task.moreSubagents;
  }
  if (task.moreFiles !== undefined && task.moreFiles > 0) json.moreFiles = task.moreFiles;
  if (task.carriedSubagents !== undefined && task.carriedSubagents > 0) {
    json.carriedSubagents = task.carriedSubagents;
  }
  if (task.carriedFiles !== undefined && task.carriedFiles > 0) {
    json.carriedFiles = task.carriedFiles;
  }
  if (task.dropped === true) json.dropped = true;
  // #343 (review 3 of #350, N1): also next to the counts a take-over carried.
  if (
    task.folded === true &&
    (json.moreSubagents !== undefined ||
      json.moreFiles !== undefined ||
      json.carriedSubagents !== undefined ||
      json.carriedFiles !== undefined)
  ) {
    json.folded = true;
  }
  if (task.checking !== undefined) json.checking = task.checking;
  return json;
};

/** The characters of one entry of the `tasks` object as JSON: its key, the colon, its value. */
const entryChars = (from: string, json: unknown): number =>
  JSON.stringify(from).length + 1 + JSON.stringify(json).length;

/** A count of a task record plus `n`, at most `Number.MAX_SAFE_INTEGER`. */
const plusCount = (value: number | undefined, n: number): number =>
  Math.min(Number.MAX_SAFE_INTEGER, (value ?? 0) + n);

/**
 * Keeps the task records `tasks` (with the records this version cannot read, `other`) within
 * `budget` characters of JSON as `withStates` writes them (#343). Past it, records are folded one
 * at a time until the key fits: `done` records first, then the open ones, then those a commit took
 * back (`dropped`), each oldest (by `at`, then `from`) first (review 1 of #350, N3):
 * 1. their `again` lists, their own and their sources', become `true` (every listed path of the
 *    task, or of that source, counts as changed again); a raw `again` this version reads as `true`
 *    becomes `true`;
 * 2. then, in that order again but `dropped` records only last of all, their sources become
 *    counts: each listed source (also each entry of a later version's raw list) one subagent and
 *    one file more in `moreSubagents` and `moreFiles`, so the task stays open until Accept all, as
 *    for the descendants past `MAX_TASK_SUBAGENTS`, with the mark `folded` (and without `checking`,
 *    #348). This step shrinks a record only where a source's IDs are longer than a few characters
 *    (review 3 of #350, N4): OpenCode's are about 30, but a source of very short IDs (`s1`, `m1`)
 *    takes fewer characters than the counts and the mark; the loop ends all the same, and nothing
 *    is dropped.
 * Over-mark, never under-mark: no count and no record goes, and a version that reads none of it
 * (v0.5.0 reads `again: true` and keeps the counts as unknown keys) marks more, never less. What
 * this version cannot fold (a record it cannot read, a later version's keys but a raw source list)
 * stays as it came, so the key can stay above the budget. Changes `tasks`; returns how many records
 * it changed.
 */
export function foldTasks(
  tasks: Map<string, StoredTask>,
  other: Json | undefined,
  budget = MAX_TASKS_CHARS,
): number {
  return foldSized(tasks, other, budget).changed;
}

/**
 * `foldTasks`, with the characters of the `tasks` key's JSON after it (review 2 of #350, R2-N4: so
 * `withStates` need not serialise the key again).
 */
function foldSized(
  tasks: Map<string, StoredTask>,
  other: Json | undefined,
  budget: number,
): { changed: number; chars: number } {
  const sizes = new Map<string, number>();
  for (const [from, json] of Object.entries(other ?? {})) {
    if (!tasks.has(from)) sizes.set(from, entryChars(from, json));
  }
  for (const [from, task] of tasks) sizes.set(from, entryChars(from, taskJson(task)));
  let total = 2 + Math.max(0, sizes.size - 1);
  for (const size of sizes.values()) total += size;
  if (total <= budget) return { changed: 0, chars: total };
  // #343 (review 1 of #350, N3): `done` records first (their marks show nowhere), then the open
  // ones, then those a commit took back; each oldest first.
  const rank = (task: StoredTask) => (task.done === true ? 0 : task.dropped === true ? 2 : 1);
  const order = [...tasks].sort(
    ([a, x], [b, y]) => rank(x) - rank(y) || x.at - y.at || (a < b ? -1 : 1),
  );
  const changed = new Set<string>();
  const resize = (from: string, task: StoredTask) => {
    const size = entryChars(from, taskJson(task));
    total += size - (sizes.get(from) ?? 0);
    sizes.set(from, size);
    changed.add(from);
  };
  for (const [from, task] of order) {
    if (total <= budget) break;
    const lists =
      Array.isArray(task.again) ||
      task.otherAgain !== undefined ||
      (task.subagents ?? []).some((source) => Array.isArray(source.again));
    if (!lists) continue;
    if (task.again !== undefined) task.again = true;
    delete task.otherAgain;
    if (task.subagents !== undefined) {
      task.subagents = task.subagents.map((source) =>
        Array.isArray(source.again) ? { ...source, again: true } : source,
      );
    }
    resize(from, task);
  }
  // The sources of a record a commit took back go last, only if all else is not enough: they keep
  // `knows` and `revertedSource`, so a Discard in a subagent's own chat does not write the reverted
  // change back, and its commit's count stays as it is (N3, N8).
  for (const dropped of [false, true]) {
    for (const [from, task] of order) {
      if (total <= budget) break;
      if ((task.dropped === true) !== dropped) continue;
      const listed = taskJson(task).subagents;
      if (listed === undefined) continue;
      const count = Array.isArray(listed) ? listed.length : 1;
      delete task.subagents;
      delete task.otherSubagents;
      if (count > 0) {
        task.moreSubagents = plusCount(task.moreSubagents, count);
        task.moreFiles = plusCount(task.moreFiles, count);
        task.folded = true;
        // #348: the counts are no longer the provisional write's alone: they join from now on.
        delete task.checking;
      }
      resize(from, task);
    }
  }
  return { changed: changed.size, chars: total };
}

/**
 * The task records with `patches` (#235): each record replaced (its unknown keys kept) or removed
 * (null), then at most `MAX_REVIEW_TASKS`, the oldest by `at` (then ID) first, never one of
 * `patches`. Undefined if nothing changes. (#352: a record a retried write joins goes by its `at` as any
 * other, review 1 of #361, m4.)
 */
function patchedTasks(
  tasks: Record<string, StoredTask>,
  patches: ReadonlyMap<string, TaskPatch>,
): Map<string, StoredTask> | undefined {
  const next = new Map(Object.entries(tasks));
  let changed = false;
  for (const [from, patch] of patches) {
    if (!isKey(from) || (patch?.to !== undefined && !isKey(patch.to))) continue;
    const was = next.get(from);
    if (patch === null) {
      if (was) {
        next.delete(from);
        changed = true;
      }
      continue;
    }
    const sameTask = was !== undefined && was.to === patch.to;
    // #343 (review 1 of #344): a removal removes only the record of its own task (the same `from`
    // and `to`); a record of the same start with another end stays as it is.
    if (patch.orGone === true && !sameTask) continue;
    const task: StoredTask = { at: patch.at };
    if (patch.to !== undefined) task.to = patch.to;
    // The same task recorded again (another window) stays done (review 1, M1). But a task end
    // (`taskEnd`) that found nothing to review is no `done` over counts another window's task end
    // wrote, and a `done` written first is none once a task end of the same task counts something
    // (#337, review 1 of #342, B1; review 2, P1: what it took over from a commit, or descendants
    // the window that wrote `done` did not see): that view was narrower (over-mark, never
    // under-mark). A `done` write of a window that found the task resolved (`finish`, Accept all)
    // is no task end (review 2 of #342, M1).
    const taskEnd = patch.taskEnd === true;
    const counted = (one: Patch | StoredTask) => COUNTS.some((key) => (one[key] ?? 0) > 0);
    // #348 (review 1 of #346, M1): the record of a task end once its check is done, on a record that
    // still has the mark of its own write while the check ran (`checking`, that write's `at`): every
    // write since joined below its counts (review 1 of #355, M3), so this write's take their place,
    // also lower, but at most one lower than the record's.
    const settled = patch.settles !== undefined && sameTask && was.checking === patch.settles;
    // That write on a record of the same task that counts already (and is not done): what it added
    // for what the check has not read is left out (a subagent only if it added one: review 1 of
    // #355, N3), and no mark is set. The record may be settled by the window whose mark it has
    // before this check ends (review 2, N4): both checks read the same tree from OpenCode, so the
    // first one's settle holds what this one would find, less only what that window saw itself.
    const counting = sameTask && was.done !== true && counted(was);
    const provisional = patch.provisional;
    const less = (key: (typeof COUNTS)[number]): number =>
      provisional === undefined || !counting
        ? 0
        : key === 'moreSubagents'
          ? provisional.subagents
          : key === 'moreFiles'
            ? provisional.files
            : 0;
    if (provisional !== undefined && !counting) task.checking = patch.at;
    // Review 1 of #355, M1: a task end that names a subagent the record does not list ends a `done`
    // too, as counts do: Accept all while the check ran took only what was known then.
    const adds = taskEnd && sameTask && newSources(was.subagents, patch.subagents);
    const keepsDone = was?.done === true && sameTask && !(taskEnd && (counted(patch) || adds));
    if (
      (patch.done && !(taskEnd && sameTask && !was.done && counted(was) && !settled)) ||
      keepsDone
    ) {
      task.done = true;
    }
    // #322: once a commit took its root turns back, every write of the same task keeps it so.
    if (patch.dropped === true || (sameTask && was.dropped === true)) task.dropped = true;
    // #286: a list past the caps is written as `true` (every listed path counts), below them
    // sorted, once each (#295). A path this version would not read back (empty, too long) counts
    // as unknown too.
    const named =
      patch.again === true || (patch.again !== undefined && patch.again.length > 0)
        ? patch.again === true
          ? true
          : (normalAgain(patch.again) ?? true)
        : undefined;
    if (named !== undefined && patch.mergeAgain === true && sameTask && was.again !== undefined) {
      // #295: a task end of another window for the same task: the union, `true` wins.
      task.again = joinAgain(was.again, named);
      // A raw value this version read as `true` stays as it came (the union is `true` too).
      if (was.otherAgain !== undefined && task.again === true) task.otherAgain = was.otherAgain;
    } else if (named !== undefined) {
      task.again = named;
    } else if (patch.again === undefined && was?.again !== undefined && sameTask) {
      // A write that does not name it (`done` from a window that did not see the task end) keeps
      // it, also a raw value this version cannot read; a commit that cuts the task (a new `to`)
      // drops it with the turns after the boundary. `again: []` clears it (#295: no turn after
      // the task is left that changed a file).
      task.again = was.again;
      if (was.otherAgain !== undefined) task.otherAgain = was.otherAgain;
    }
    // #303: the subagent sources. A task end of another window joins its list with the record's;
    // a write that names none keeps the record's (also a raw list this version cannot read).
    // #339 (review 1 of #344, N3): what the merge cut past the cap that only another window named.
    const cut: StoredSource[] = [];
    if (patch.subagents !== undefined) {
      const merge = patch.mergeAgain === true && sameTask;
      const cap = sourceCap(task.dropped === true);
      // #339 (P1): a list made from an earlier copy of the record takes in what changed there since.
      const sources = merge
        ? joinSources(was.subagents, patch.subagents, cap)
        : (sameTask || (patch.baseTo !== undefined && was?.to === patch.baseTo)) &&
            patch.base !== undefined
          ? mergeSources(
              patch.base,
              patch.subagents,
              (patch.priors ?? []).reduce<readonly StoredSource[] | undefined>(
                (stored, prior) =>
                  prior.base === undefined
                    ? prior.list
                    : mergeSources(prior.base, prior.list, stored, cap, cut),
                was?.subagents,
              ),
              cap,
              cut,
            )
          : joinSources(patch.subagents, undefined, cap);
      if (sources !== undefined) task.subagents = sources;
      // A task end keeps a raw list of a later version (review 1 of #303, N5); `taskJson` adds to
      // it the sources it does not name.
      if (merge && was.otherSubagents !== undefined) task.otherSubagents = was.otherSubagents;
      // A write that replaces the list of the same task (Accept all, a commit) keeps it too, less
      // the sources it read and dropped (review 2 of #303, N4).
      // #343 (review 1 of #350, N7): so does a cut (`baseTo`), as with its own record.
      const own = sameTask || (patch.baseTo !== undefined && was?.to === patch.baseTo);
      if (!merge && own && was?.otherSubagents !== undefined) {
        const left = withoutDropped(was.otherSubagents, patch.base ?? was.subagents, [
          ...patch.subagents,
          ...(task.subagents ?? []),
        ]);
        if (left !== undefined) task.otherSubagents = left;
      }
    } else if (sameTask) {
      if (was.subagents !== undefined) task.subagents = was.subagents;
      if (was.otherSubagents !== undefined) task.otherSubagents = was.otherSubagents;
    }
    // Review 1 of #303, M2: a write that names a count sets it (a task end joins, 0 removes it); one
    // that names none keeps the record's.
    // #339 (review 1 of #344, N2): a count another window changed since the copy the write was made
    // from (`baseCounts`) stays as it is now, or the write's if that is larger (#343, review 2 of
    // #344: two windows' commits, the larger count, never their sum). A commit that cuts the task
    // (`baseTo`, its old `to`) merges with that record's counts as with its own.
    const counts = sameTask || (patch.baseTo !== undefined && was?.to === patch.baseTo);
    // #348 (M1): a write that settles its own provisional one sets them (`settled`), at most one
    // lower than the record's subagents and files (review 1 of #355, M3); a provisional one on a
    // record that counts already leaves out what it added for what the check has not read.
    // `below`: every count the write names is below the record's mark (M3: it keeps the mark).
    let below = true;
    for (const key of COUNTS) {
      const given = patch[key];
      const named = given === undefined ? undefined : Math.max(0, given - less(key));
      const kept = counts ? was?.[key] : undefined;
      const moved =
        patch.baseCounts !== undefined && counts && (kept ?? 0) !== (patch.baseCounts[key] ?? 0);
      const one = key === 'moreSubagents' || key === 'moreFiles' ? 1 : 0;
      if (named !== undefined && named > (kept ?? 0) - one) below = false;
      const value =
        named === undefined
          ? kept
          : settled
            ? Math.max(named, (kept ?? 0) - one)
            : moved || patch.mergeAgain === true
              ? Math.max(named, kept ?? 0)
              : named;
      if (value !== undefined && value > 0) task[key] = value;
    }
    // A settled task end's `done` holds only where nothing is left counted (M3: the counts may stay
    // one above what it found).
    if (settled && was.done !== true && counted(task)) delete task.done;
    // Review 1 of #355, M3: a write of the same task that only joins below the counts of a record
    // with the mark (another window's task end that counts less, such as one that saw every
    // subagent and counts none, or a second provisional one) and names no subagent the record does
    // not list (review 2, N2: else a settle's `done` could land over it) leaves the counts, the
    // `done` and the sources' count as they were: the mark stays, so the write that settles it
    // still can take the one for what was not read away. Else the counts join (never lower).
    if (
      sameTask &&
      was.checking !== undefined &&
      !settled &&
      task.checking === undefined &&
      below &&
      task.done === was.done &&
      task.dropped === was.dropped &&
      cut.length === 0 &&
      !newSources(was.subagents, patch.subagents) &&
      COUNTS.every((key) => task[key] === was[key])
    ) {
      task.checking = was.checking;
    }
    // #343 (review 2 of #350, R2-N5): a lower bound stays one while the counts stay (`taskJson`).
    if (patch.folded === true || (counts && was?.folded === true)) task.folded = true;
    // #339 (review 1 of #344, N3): each source the merge cut counts one subagent and one file.
    if (cut.length > 0) {
      const add = (value: number | undefined) =>
        Math.min(Number.MAX_SAFE_INTEGER, (value ?? 0) + cut.length);
      task.moreSubagents = add(task.moreSubagents);
      task.moreFiles = add(task.moreFiles);
    }
    // #339 (P1): a removal made from an earlier copy of the record: it goes, unless another window
    // named a source in it since that this window did not know (`mergeSources`; over-mark).
    if (
      patch.orGone === true &&
      (task.done === true ||
        (task.subagents === undefined &&
          task.otherSubagents === undefined &&
          !COUNTS.some((key) => (task[key] ?? 0) > 0)))
    ) {
      if (was) {
        next.delete(from);
        changed = true;
      }
      continue;
    }
    if (was?.rest) task.rest = was.rest;
    if (
      was &&
      was.at === task.at &&
      was.to === task.to &&
      was.done === task.done &&
      Object.is(was.otherAgain, task.otherAgain) &&
      sameAgain(was.again, task.again) &&
      Object.is(was.otherSubagents, task.otherSubagents) &&
      sameSources(was.subagents, task.subagents) &&
      was.moreSubagents === task.moreSubagents &&
      was.moreFiles === task.moreFiles &&
      was.carriedSubagents === task.carriedSubagents &&
      was.carriedFiles === task.carriedFiles &&
      was.dropped === task.dropped &&
      // #343 (review 3 of #350, N3): a write that adds or drops only the mark is a change too.
      was.folded === task.folded &&
      was.checking === task.checking
    )
      continue;
    next.set(from, task);
    changed = true;
  }
  if (next.size > MAX_REVIEW_TASKS) {
    const order = [...next].sort(([a, x], [b, y]) => x.at - y.at || (a < b ? -1 : 1));
    for (const [from] of order) {
      if (next.size <= MAX_REVIEW_TASKS) break;
      if (patches.has(from)) continue;
      next.delete(from);
      changed = true;
    }
  }
  return changed ? next : undefined;
}

/**
 * The metadata with new review states: `changes` by turn ID, each path set (`unreviewed` removes
 * its entry), trimmed to `MAX_REVIEW_ENTRIES`, and the task records of `tasks` (#235). Every other
 * key is kept, also those of other clients and those of the review object and its turns that this
 * version does not know. Undefined if nothing changes (no write). `whole: false` leaves out the
 * check of the whole metadata's size (`MAX_METADATA_CHARS`), for a change of a write that had it
 * already and adds only a little (`finish`'s `done` flags; review 2 of #350, R2-N4). `joins`
 * (#352): records of earlier writes that failed or were cut off by a reload, joined with the
 * records there before `tasks` are applied (`joinedTasks`).
 */
export function withStates(
  metadata: Json,
  changes: ReadonlyMap<string, TurnStates>,
  now: number = Date.now(),
  tasks: ReadonlyMap<string, TaskPatch> = new Map(),
  options: { whole?: boolean; joins?: ReadonlyMap<string, TaskJoin> } = {},
): Json | undefined {
  const review = reviewOf(metadata, now);
  const turns = new Map(Object.entries(review.turns));
  const ranges = new Map(Object.entries(review.ranges));
  // #352: what failed before goes first, as if it had been written and read back.
  const joined = options.joins === undefined ? undefined : joinedTasks(review.tasks, options.joins);
  const start = joined?.tasks ?? review.tasks;
  const records = patchedTasks(start, tasks);
  // A task's key (#293) is a task-level state: kept apart, with a cap of its own.
  const ofTurns = new Map([...changes].filter(([id]) => !id.includes(RANGE_SEPARATOR)));
  const ofRanges = new Map([...changes].filter(([id]) => id.includes(RANGE_SEPARATOR)));
  const changedTurns = applyStates(turns, ofTurns);
  boundMarkedTurns(turns);
  const changedRanges = applyStates(ranges, ofRanges);
  const changed =
    records !== undefined || joined?.changed === true || changedTurns || changedRanges;
  const trimmed = trim(turns, review.acceptedBefore, new Set(ofTurns.keys()));
  const next: Json = {
    ...review.rest,
    turns: {
      ...review.otherTurns,
      ...Object.fromEntries([...trimmed.turns].map(([id, turn]) => [id, turnJson(turn)])),
    },
  };
  const keptRanges = trimRanges(ranges, new Set(ofRanges.keys()));
  if (keptRanges.size > 0 || review.otherRanges !== undefined) {
    next.ranges = {
      ...review.otherRanges,
      ...Object.fromEntries([...keptRanges].map(([id, range]) => [id, turnJson(range)])),
    };
  }
  const kept = records ?? new Map(Object.entries(start));
  // #343: within the budget; a fold of records already there is a change too.
  const folded = foldSized(kept, review.otherTasks, MAX_TASKS_CHARS);
  if (!changed && folded.changed === 0) return undefined;
  if (kept.size > 0 || review.otherTasks !== undefined) {
    next.tasks = {
      ...review.otherTasks,
      ...Object.fromEntries([...kept].map(([from, task]) => [from, taskJson(task)])),
    };
  }
  if (trimmed.acceptedBefore !== undefined) next.acceptedBefore = trimmed.acceptedBefore;
  // An `acceptedBefore` this version ignores is another client's: it stays as it came.
  else if (review.otherAcceptedBefore !== undefined) {
    next.acceptedBefore = review.otherAcceptedBefore;
  }
  const out: Json = { ...(isRecord(metadata) ? metadata : {}), [REVIEW_KEY]: next };
  // #343 (review 1 of #350, N2): the whole metadata within what the event stream takes. Past it
  // (long paths in the states, other clients' keys), the task records fold further, to what is
  // left; never is anything dropped, so the write may stay above it. One serialisation of the
  // whole; the key's size comes from the fold (review 2 of #350, R2-N4).
  if (options.whole === false || next.tasks === undefined) return out;
  const whole = JSON.stringify(out).length;
  if (whole > MAX_METADATA_CHARS) {
    const budget = Math.max(0, folded.chars - (whole - MAX_METADATA_CHARS));
    if (foldTasks(kept, review.otherTasks, budget) > 0) {
      next.tasks = {
        ...review.otherTasks,
        ...Object.fromEntries([...kept].map(([from, task]) => [from, taskJson(task)])),
      };
    }
  }
  return out;
}

/** Sets `update`'s paths in `turns` (a turn or a range by ID); whether anything changed. */
function applyStates(
  turns: Map<string, StoredTurn>,
  changes: ReadonlyMap<string, TurnStates>,
): boolean {
  let changed = false;
  for (const [turnID, update] of changes) {
    if (!isKey(turnID)) continue;
    const turn = turns.get(turnID) ?? {
      at: update.at,
      files: Object.create(null) as Record<string, StoredState>,
    };
    for (const [path, state] of update.files) {
      if (!isKey(path)) continue;
      // A state set here replaces an entry this version could not read.
      const other = turn.otherFiles !== undefined && Object.hasOwn(turn.otherFiles, path);
      // #359: only where the record has no entry (a click wins).
      if (update.ifAbsent?.has(path) === true && (other || own(turn.files, path) !== undefined)) {
        continue;
      }
      if (!other && (own(turn.files, path) ?? 'unreviewed') === state) continue;
      changed = true;
      if (other && turn.otherFiles) {
        delete turn.otherFiles[path];
        if (Object.keys(turn.otherFiles).length === 0) delete turn.otherFiles;
      }
      if (state === 'unreviewed') delete turn.files[path];
      else turn.files[path] = state;
    }
    if (update.marks !== undefined && update.marks.size > 0) {
      const marks = new Set([...(turn.marks ?? []), ...update.marks]);
      if (marks.size !== (turn.marks?.length ?? 0)) {
        turn.marks = STORED_MARKS.filter((mark) => marks.has(mark));
        changed = true;
      }
    }
    if (
      Object.keys(turn.files).length > 0 ||
      turn.rest ||
      turn.otherFiles ||
      (turn.marks?.length ?? 0) > 0
    ) {
      turns.set(turnID, turn);
    } else {
      turns.delete(turnID);
    }
  }
  return changed;
}

/** At most `MAX_MARKED_RECORD_TURNS` turns keep marks (#359): the oldest lose theirs first. */
function boundMarkedTurns(turns: Map<string, StoredTurn>): void {
  const marked = [...turns.entries()]
    .filter(([, turn]) => (turn.marks?.length ?? 0) > 0)
    .sort(([a, x], [b, y]) => x.at - y.at || (a < b ? -1 : 1));
  for (const [turnID, turn] of marked.slice(
    0,
    Math.max(0, marked.length - MAX_MARKED_RECORD_TURNS),
  )) {
    delete turn.marks;
    if (Object.keys(turn.files).length === 0 && !turn.rest && !turn.otherFiles)
      turns.delete(turnID);
  }
}

/**
 * At most `MAX_REVIEW_ENTRIES` task-level entries (#293): the oldest ranges go whole (by `at`, then
 * key), never one of this write; a write that has more than that alone keeps the first paths in
 * order. What goes is no state lost: the turns' own entries stay and the row falls back to them.
 */
function trimRanges(
  ranges: Map<string, StoredTurn>,
  written: ReadonlySet<string>,
): Map<string, StoredTurn> {
  const size = (range: StoredTurn) => Object.keys(range.files).length;
  let total = [...ranges.values()].reduce((n, range) => n + size(range), 0);
  if (total <= MAX_REVIEW_ENTRIES) return ranges;
  const order = [...ranges.entries()].sort(([a, x], [b, y]) => x.at - y.at || (a < b ? -1 : 1));
  for (const [key, range] of order) {
    if (total <= MAX_REVIEW_ENTRIES) break;
    if (written.has(key)) continue;
    ranges.delete(key);
    total -= size(range);
  }
  let left = MAX_REVIEW_ENTRIES;
  for (const [key, range] of order) {
    if (!ranges.has(key)) continue;
    const kept = Object.keys(range.files).sort().slice(0, left);
    if (kept.length < size(range)) {
      const files = Object.create(null) as Record<string, StoredState>;
      for (const path of kept) files[path] = range.files[path] ?? 'accepted';
      range.files = files;
    }
    left -= kept.length;
  }
  return ranges;
}

/**
 * At most `MAX_REVIEW_ENTRIES` entries. First the oldest turns go whole (by `at`, then ID), but
 * never one of this write (`written`): a state just set must not flip; the time of the newest
 * one that went becomes `acceptedBefore`. If that is not enough, the turns left keep their
 * `discarded` entries only, oldest first, their accepted ones implied by `acceptedBefore`; and if
 * even the discarded ones are too many, the first `MAX_REVIEW_ENTRIES` in turn and path order stay.
 */
function trim(
  turns: Map<string, StoredTurn>,
  acceptedBefore: number | undefined,
  written: ReadonlySet<string>,
): { turns: Map<string, StoredTurn>; acceptedBefore?: number } {
  const size = (turn: StoredTurn) => Object.keys(turn.files).length;
  let total = [...turns.values()].reduce((n, turn) => n + size(turn), 0);
  if (total <= MAX_REVIEW_ENTRIES) return { turns, acceptedBefore };
  const order = [...turns.entries()].sort(([a, x], [b, y]) => x.at - y.at || (a < b ? -1 : 1));
  let before = acceptedBefore;
  const later = (at: number) => (before === undefined ? at : Math.max(before, at));
  for (const [turnID, turn] of order) {
    if (total <= MAX_REVIEW_ENTRIES) break;
    if (written.has(turnID)) continue;
    turns.delete(turnID);
    total -= size(turn);
    before = later(turn.at);
  }
  for (const [turnID, turn] of order) {
    if (total <= MAX_REVIEW_ENTRIES) break;
    if (!turns.has(turnID)) continue;
    const discarded = Object.keys(turn.files).filter((path) => turn.files[path] === 'discarded');
    total -= size(turn) - discarded.length;
    const files = Object.create(null) as Record<string, StoredState>;
    for (const path of discarded) files[path] = 'discarded';
    turn.files = files;
    before = later(turn.at);
  }
  let left = MAX_REVIEW_ENTRIES;
  for (const [turnID, turn] of order) {
    if (!turns.has(turnID)) continue;
    const paths = Object.keys(turn.files).sort();
    if (paths.length > left) {
      const files = Object.create(null) as Record<string, StoredState>;
      for (const path of paths.slice(0, left)) files[path] = 'discarded';
      turn.files = files;
    }
    left -= Math.min(left, paths.length);
  }
  return before === undefined ? { turns } : { turns, acceptedBefore: before };
}

// Retried task records (#352)

/**
 * What a write of task records still has to bring to the record of its task when it failed, or a
 * reload cut it off (#352): only what joins, never what replaces or removes. Its `record` names
 * `at`, `to`, `again`, `subagents`, the counts, `dropped` and `folded`; never `done`, `checking`
 * or a removal. Its list of sources has no cap (review 1 of #361, M1): only the write caps it, and
 * counts those past the cap on top of the record's counts. It joins with the record there when it
 * is written (`joinedTasks`): sources unioned, each count the larger (never a sum: two views of
 * the same descendants), `again` unioned, the wider `to`. So a retry or a replay can never take
 * back what another window wrote meanwhile (review 2 of #350, R2-M2), and two of them join without
 * loss (R2-M1). Over-mark, never under-mark (SPEC-CHG-10).
 */
export interface TaskJoin {
  record: StoredTask;
  /** The `to` of the record a commit cut it from (`TaskPatch.baseTo`): where that is still the record's. */
  cutFrom?: string;
  /**
   * Subagents and files that stand for sources the bound of the workspace state folded (M1): other
   * descendants than those the record counts, so they are added to its counts, never joined with
   * the larger value; two joins add theirs too (over-mark).
   */
  extra?: { subagents: number; files: number };
  /**
   * Of a task end (`TaskPatch.taskEnd`; review 1 of #361, m2): as the task end itself, it ends a
   * `done` where it counts anything or names a source the record does not list.
   */
  taskEnd?: true;
}

/**
 * The waits before a failed write of task records is tried again (#352); the last one repeats up
 * to `SLOW_AFTER` failures in a row, then `SLOW_RETRY_MS`.
 */
export const RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];

/** After this many failed retries in a row, a session's records are tried every `SLOW_RETRY_MS` (m7). */
export const SLOW_AFTER = 10;

/** The wait between retries once `SLOW_AFTER` failed in a row: 5 minutes (review 1 of #361, m7). */
export const SLOW_RETRY_MS = 300_000;

/**
 * A retry that fails otherwise than by OpenCode's answer or the connection (an error of this
 * version, such as a record it cannot handle) gives up after this many tries in a row (#352), for
 * one task at a time (review 1 of #361, m6).
 */
export const MAX_ODD_TRIES = 3;

/**
 * The task records kept for a retry across a reload (#352) take at most this many characters of
 * JSON in the workspace state, all sessions together (1 Mi UTF-16 code units, not bytes). Past
 * it they fold as the `tasks` key does: `again` lists to `true`, then sources to counts that are
 * added to the record's (`TaskJoin.extra`). Only if that is not enough (about 7,000 records,
 * folded, of all sessions) do the sessions whose newest record is oldest go whole, with a warning.
 */
export const MAX_PENDING_CHARS = MAX_TASKS_CHARS / 4;

/** Whether a task record names something a join adds (a source, a count, `again`). */
const joinsSomething = (task: StoredTask): boolean =>
  (task.subagents?.length ?? 0) > 0 ||
  task.again !== undefined ||
  COUNTS.some((key) => (task[key] ?? 0) > 0);

/** Whether a join adds something to a record (`joinsSomething`, or counts of folded sources). */
const joinAdds = (join: TaskJoin): boolean =>
  joinsSomething(join.record) || (join.extra?.subagents ?? 0) > 0 || (join.extra?.files ?? 0) > 0;

/** The sources of several lists, each session once (`joinSources`), with no cap. */
const allSources = (
  lists: readonly (readonly StoredSource[] | undefined)[],
): StoredSource[] | undefined =>
  joinSources(
    lists.flatMap((list) => list ?? []),
    undefined,
    Number.MAX_SAFE_INTEGER,
  );

/**
 * Adds `subagents` and `files` to the counts of `task` (sources past the cap, folded sources),
 * with the mark of a lower bound.
 */
function addCounts(task: StoredTask, subagents: number, files: number, folded: boolean): void {
  if (subagents > 0) task.moreSubagents = plusCount(task.moreSubagents, subagents);
  if (files > 0) task.moreFiles = plusCount(task.moreFiles, files);
  if ((folded || subagents > 0 || files > 0) && COUNTS.some((key) => (task[key] ?? 0) > 0)) {
    task.folded = true;
  }
}

/**
 * The join of a task patch (#352): what of it a retry or a replay writes; undefined if nothing. A
 * removal (null, `orGone`) and `done` go: keeping a record, or leaving it open, is an over-mark,
 * and a `done` is judged again from what the record then says (review 1 of #350, M2). A `done`
 * this window judged (`done` without `taskEnd` or a cut) adds nothing at all: its `to` and `again`
 * are copies of an older record (review 1 of #361, m3). A list that replaces the record's (`base`),
 * and the earlier lists of its burst (`priors`), join with it instead; counts of 0 (Accept all)
 * and an `again` that clears join nothing. A count the check of a task end added for what it had
 * not read (`provisional`) stays in it, and no `checking` mark is set (over-mark: one file more
 * until Accept all).
 */
export function taskJoin(patch: TaskPatch): TaskJoin | undefined {
  if (patch === null || (patch.to !== undefined && !isKey(patch.to))) return undefined;
  if (patch.done === true && patch.taskEnd !== true && patch.baseTo === undefined) return undefined;
  const record: StoredTask = { at: patch.at };
  if (patch.to !== undefined) record.to = patch.to;
  if (patch.dropped === true) record.dropped = true;
  if (patch.again === true || (patch.again !== undefined && patch.again.length > 0)) {
    record.again = patch.again === true ? true : (normalAgain(patch.again) ?? true);
  }
  const sources = allSources([...(patch.priors ?? []).map((prior) => prior.list), patch.subagents]);
  if (sources !== undefined) record.subagents = sources;
  for (const key of COUNTS) {
    const value = patch[key];
    if (value !== undefined && value > 0) {
      record[key] = Number.isSafeInteger(value) ? value : Number.MAX_SAFE_INTEGER;
    }
  }
  if (patch.folded === true && COUNTS.some((key) => (record[key] ?? 0) > 0)) record.folded = true;
  const join: TaskJoin = { record };
  if (patch.taskEnd === true) join.taskEnd = true;
  // `dropped` alone (a commit's removal) joins only a record that is there.
  if (!joinAdds(join) && record.dropped !== true) return undefined;
  if (patch.baseTo !== undefined && isKey(patch.baseTo)) join.cutFrom = patch.baseTo;
  return join;
}

/** The last user turn of a task: its `to`, else `from`. */
const lastOf = (from: string, task: StoredTask): string => task.to ?? from;

/** The `to` of a task joined from `was` and `add`: the cut's where `was` has its old `to`, else the wider. */
function joinedTo(
  from: string,
  was: StoredTask,
  add: StoredTask,
  cutFrom: string | undefined,
): string | undefined {
  if (was.to === add.to) return was.to;
  const cut = cutFrom !== undefined && was.to === cutFrom;
  return cut || lastOf(from, add) > lastOf(from, was) ? add.to : was.to;
}

/**
 * The record `was` (of the task that starts with `from`) with `join` (#352); undefined if that
 * changes nothing. Without a record, the join's record, if it adds something (a source, a count,
 * `again`). Else, read against the record as it is now: its sources and the join's unioned, each
 * count the larger, `again` unioned, `dropped` if either says so, and the wider `to` (the later
 * last user turn), but the join's where the record still has the `to` a commit cut the join's from
 * (`cutFrom`). Then, on top of the counts (review 1 of #361, M1): one subagent and one file for
 * each source past the cap, and the join's `extra`. A join that changes the record ends its `done`
 * and drops the mark `checking` (#348: its counts join from then on), and takes the later `at`. So
 * does one of a task end (`taskEnd`) that counts anything or names a source the record does not
 * list, over a `done`; and one that names more than the record's count less one (or a new source)
 * over the mark, as `patchedTasks` lets a task end keep the mark only below that (m2). Over-mark,
 * never under-mark: nothing of the record goes, and nothing is lowered.
 */
function joinInto(
  from: string,
  was: StoredTask | undefined,
  join: TaskJoin,
): StoredTask | undefined {
  const add = join.record;
  const extra = join.extra ?? { subagents: 0, files: 0 };
  const base: StoredTask = was === undefined ? { at: add.at } : { ...was };
  if (was === undefined) {
    if (!joinAdds(join)) return undefined;
    if (add.to !== undefined) base.to = add.to;
  } else {
    const to = joinedTo(from, was, add, join.cutFrom);
    if (to === undefined) delete base.to;
    else base.to = to;
  }
  const task = base;
  if (add.dropped === true) task.dropped = true;
  if (add.again !== undefined) {
    const again = joinAgain(was?.again, add.again);
    if (again !== undefined) task.again = again;
    // A raw value this version read as `true` stays as it came (the union is `true` too).
    if (task.again !== true) delete task.otherAgain;
  }
  const all = allSources([was?.subagents, add.subagents]);
  const cap = sourceCap(task.dropped === true);
  const over = Math.max(0, (all?.length ?? 0) - cap);
  if (all !== undefined) task.subagents = all.slice(0, cap);
  for (const key of COUNTS) {
    const value = Math.max(was?.[key] ?? 0, add[key] ?? 0);
    if (value > 0) task[key] = value;
  }
  addCounts(task, over + extra.subagents, over + extra.files, add.folded === true);
  if (was === undefined) return task;
  const listsNew = newSources(was.subagents, add.subagents);
  const counts = COUNTS.some((key) => (add[key] ?? 0) > 0) || extra.subagents + extra.files > 0;
  const ends = join.taskEnd === true && was.done === true && (counts || listsNew);
  const unmarks =
    was.checking !== undefined &&
    (listsNew ||
      (['moreSubagents', 'moreFiles'] as const).some(
        (key) => (add[key] ?? 0) > 0 && (add[key] ?? 0) > (was[key] ?? 0) - 1,
      ));
  if (
    !ends &&
    !unmarks &&
    was.to === task.to &&
    was.dropped === task.dropped &&
    sameAgain(was.again, task.again) &&
    sameSources(was.subagents, task.subagents) &&
    COUNTS.every((key) => was[key] === task[key]) &&
    was.folded === task.folded
  ) {
    return undefined;
  }
  task.at = Math.max(was.at, add.at);
  delete task.done;
  delete task.checking;
  return task;
}

/**
 * Two joins of one task (#352), `later` after `earlier`: one that carries both, without loss (its
 * list has no cap, review 1 of #361, M1): sources and `again` unioned, each count the larger, the
 * folded sources' counts (`extra`) added, `dropped` and `taskEnd` if either has it, the later
 * `at`, and the `to` as `joinInto` joins it. A `later` cut of `earlier`'s `to` keeps the cut of
 * where `earlier` came from.
 */
function joinJoins(from: string, earlier: TaskJoin, later: TaskJoin): TaskJoin {
  const a = earlier.record;
  const b = later.record;
  const record: StoredTask = { at: Math.max(a.at, b.at) };
  const to = joinedTo(from, a, b, later.cutFrom);
  if (to !== undefined) record.to = to;
  if (a.dropped === true || b.dropped === true) record.dropped = true;
  const again =
    a.again !== undefined || b.again !== undefined ? joinAgain(a.again, b.again) : undefined;
  if (again !== undefined) record.again = again;
  const sources = allSources([a.subagents, b.subagents]);
  if (sources !== undefined) record.subagents = sources;
  for (const key of COUNTS) {
    const value = Math.max(a[key] ?? 0, b[key] ?? 0);
    if (value > 0) record[key] = value;
  }
  if ((a.folded === true || b.folded === true) && COUNTS.some((key) => (record[key] ?? 0) > 0)) {
    record.folded = true;
  }
  const join: TaskJoin = { record };
  const subagents = (earlier.extra?.subagents ?? 0) + (later.extra?.subagents ?? 0);
  const files = (earlier.extra?.files ?? 0) + (later.extra?.files ?? 0);
  if (subagents > 0 || files > 0) {
    join.extra = {
      subagents: Math.min(Number.MAX_SAFE_INTEGER, subagents),
      files: Math.min(Number.MAX_SAFE_INTEGER, files),
    };
  }
  if (earlier.taskEnd === true || later.taskEnd === true) join.taskEnd = true;
  const cutOfEarlier = later.cutFrom !== undefined && a.to === later.cutFrom;
  const cutFrom = cutOfEarlier
    ? (earlier.cutFrom ?? later.cutFrom)
    : record.to === b.to && record.to === a.to
      ? (later.cutFrom ?? earlier.cutFrom)
      : record.to === b.to
        ? later.cutFrom
        : earlier.cutFrom;
  if (cutFrom !== undefined) join.cutFrom = cutFrom;
  return join;
}

/** `into` with `joins` added, each after what `into` has of its task. */
function addJoins(into: Map<string, TaskJoin>, joins: ReadonlyMap<string, TaskJoin>): void {
  for (const [from, join] of joins) {
    const was = into.get(from);
    into.set(from, was ? joinJoins(from, was, join) : join);
  }
}

/**
 * The task records with `joins` (#352): each joined with the record of its task as it is now
 * (`joinInto`). The cap of `MAX_REVIEW_TASKS` then goes by `at` as for any record (review 1 of
 * #361, m4), so a join of an old task never pushes out a newer record.
 */
function joinedTasks(
  tasks: Record<string, StoredTask>,
  joins: ReadonlyMap<string, TaskJoin>,
): { tasks: Record<string, StoredTask>; changed: boolean } {
  const out = Object.assign(Object.create(null), tasks) as Record<string, StoredTask>;
  let changed = false;
  for (const [from, join] of joins) {
    if (!isKey(from) || (join.record.to !== undefined && !isKey(join.record.to))) continue;
    const task = joinInto(from, own(out, from), join);
    if (task === undefined) continue;
    out[from] = task;
    changed = true;
  }
  return { tasks: out, changed };
}

/**
 * A join as the workspace state keeps it: the record's JSON (`taskJson`, its whole list) and
 * `cutFrom`, `taskEnd`, `extraSubagents`, `extraFiles`.
 */
function joinJson(join: TaskJoin): Json {
  const json = taskJson(join.record);
  if (join.cutFrom !== undefined) json.cutFrom = join.cutFrom;
  if (join.taskEnd === true) json.taskEnd = true;
  if (join.extra !== undefined) {
    json.extraSubagents = join.extra.subagents;
    json.extraFiles = join.extra.files;
  }
  return json;
}

/**
 * The joins of one session as the workspace state had them, read as task records are (but the
 * list whole).
 */
function joinsOf(raw: unknown): Map<string, TaskJoin> {
  const joins = new Map<string, TaskJoin>();
  if (!isRecord(raw)) return joins;
  const { tasks } = reviewOf({ [REVIEW_KEY]: { tasks: raw } }, Number.MAX_SAFE_INTEGER);
  for (const [from, task] of Object.entries(tasks)) {
    const record: StoredTask = { at: task.at };
    if (task.to !== undefined) record.to = task.to;
    if (task.again !== undefined) record.again = task.again;
    const entry = raw[from];
    const sources = sourcesOf(
      isRecord(entry) ? entry.subagents : undefined,
      Number.MAX_SAFE_INTEGER,
    );
    if (sources.length > 0) record.subagents = sources;
    for (const key of COUNTS) if (task[key] !== undefined) record[key] = task[key];
    if (task.dropped === true) record.dropped = true;
    if (task.folded === true) record.folded = true;
    const join: TaskJoin = { record };
    const rest = task.rest ?? {};
    const subagents = countOf(rest.extraSubagents) ?? 0;
    const files = countOf(rest.extraFiles) ?? 0;
    if (subagents > 0 || files > 0) join.extra = { subagents, files };
    if (rest.taskEnd === true) join.taskEnd = true;
    if (!joinAdds(join) && record.dropped !== true) continue;
    const cutFrom = rest.cutFrom;
    if (typeof cutFrom === 'string' && isKey(cutFrom)) join.cutFrom = cutFrom;
    joins.set(from, join);
  }
  return joins;
}

/**
 * What a failed write means for its task records (#352): `retry` (no connection, no answer, 401
 * while the instance is replaced and the connection attaches again, 408, 409, 423, 425, 429, 5xx),
 * `gone` (404: the session no longer exists, its records go), `drop` (any other 4xx: OpenCode
 * refuses it, and would again), `odd` (an error of this version: tried again, at most
 * `MAX_ODD_TRIES` times in a row).
 */
function failureOf(error: unknown): 'retry' | 'gone' | 'drop' | 'odd' {
  if (error instanceof NotConnectedError) return 'retry';
  if (!(error instanceof OpenCodeError)) return 'odd';
  if (error.status === 404) return 'gone';
  if (error.status >= 400 && error.status < 500) {
    return [401, 408, 409, 423, 425, 429].includes(error.status) ? 'retry' : 'drop';
  }
  return 'retry';
}

/** A caller waiting for a write: settled once a write carried what it set. */
interface Waiter {
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** What one write of a session carries: states by turn, and task records (#235). */
interface PendingWrite {
  /** Which write (#352): the joins of its task records are kept under it until it ends. */
  id: number;
  turns: Map<string, TurnStates>;
  tasks: Map<string, TaskPatch>;
  /**
   * The tasks whose patches the burst merge (`combinePatches`) joined with loss (another `to`, a
   * task end's list replaced; review 1 of #361, m5): their joins are owed after the write too.
   */
  lossy: Set<string>;
  /** The callers of `set` and `setTasks` whose states or records this write carries. */
  waiters: Waiter[];
}

/** The joins of a session's task records not known to be written (#352). */
interface Journal {
  /** Of writes that failed: tried again (`flush`). */
  owed: Map<string, TaskJoin>;
  /** Those of `owed` the retry on its way carries. */
  flushing?: Map<string, TaskJoin>;
  /** Of the writes not ended yet, by `PendingWrite.id`. */
  batches: Map<number, Map<string, TaskJoin>>;
}

/** What `ReviewStates` keeps across a reload, and where it logs (#352). */
export interface ReviewStatesOptions {
  /**
   * The workspace state in the extension: the task records not known to be written, by session and
   * task (`TaskJoin`s, at most `MAX_PENDING_CHARS`), replayed after a reload.
   */
  persist?: { load(): unknown; save(value: Json | undefined): void | PromiseLike<void> };
  log?: { debug(message: string): void; warn(message: string): void };
}

/**
 * Writes review states, one write per session and burst: the states and task records set while a
 * write of the session waits for its turn in the `MetadataWriter` go with it. `finish` (the task
 * summary, #235) may add to the metadata of a write that changes something: the `done` of a task
 * whose last file the write resolves goes with it. A write that fails is not kept as it was: its
 * callers hear of it, and nothing in it is treated as written (#343).
 *
 * Retry (#352): every task record set is also kept as a join (`TaskJoin`) until the write that
 * carries it ended, in the workspace state too (`persist`), so a reload or a close while it is on
 * its way loses nothing. A write that fails moves its joins to those owed; they are tried again in
 * a write of their own, after 1, 2, 5, 10, 30 s, then every 60 s, and after 10 failures in a row
 * every 5 minutes (`RETRY_DELAYS_MS`, `SLOW_RETRY_MS`), at once when the connection is back
 * (`retryNow`), and before every write of the session created after the failure; after a reload
 * they are owed from the start. Each joins with the record as it is then: never a write frozen at
 * failure time, never a burst-merge across the wait (the next writes of the session go as usual,
 * review 2 of #350, R2-M1). A write of this window that cuts or drops a task moves the joins of
 * that task with it, and one that replaces a task's list the sources it re-keyed or removed
 * (`retarget`, review 1 of #361, m3; review 2, Minor 1). A 404 drops the session's owed joins
 * (keeps them owed while the session has not been found since a reload, m7; review 2, Minor 2),
 * another refusal (4xx) those the failing write carried; turn states are not retried.
 */
export class ReviewStates {
  private readonly pending = new Map<string, PendingWrite>();
  private readonly queued = new Map<string, Promise<void>>();
  private readonly journals = new Map<string, Journal>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Retries failed in a row per session (the wait), and of those for an `odd` error. */
  private readonly failures = new Map<string, number>();
  private readonly odd = new Map<string, number>();
  /** Sessions whose owed joins go one task at a time (an `odd` error of several, m6). */
  private readonly split = new Set<string>();
  /**
   * Sessions with joins from before the reload that no write of this window found yet (m7): a 404
   * may come from another instance, so it keeps them owed.
   */
  private readonly reloaded = new Set<string>();
  private writes = 0;
  /** The workspace state as last saved, to save only a change. */
  private saved: string;
  /** The sessions the workspace state leaves out (`boundJoins`), warned of once. */
  private left = new Set<string>();
  private disposed = false;
  /** Called with the metadata a write is about to send; returns it with more, or undefined. */
  finish: ((sessionID: string, metadata: Json) => Json | undefined) | undefined;

  constructor(
    private readonly writer: Pick<MetadataWriter, 'update'>,
    private readonly options: ReviewStatesOptions = {},
  ) {
    // #352: what the last window had not written goes first.
    const raw = options.persist?.load();
    if (isRecord(raw)) {
      for (const [sessionID, joins] of Object.entries(raw)) {
        if (!isKey(sessionID)) continue;
        const owed = joinsOf(joins);
        if (owed.size === 0) continue;
        this.journals.set(sessionID, { owed, batches: new Map() });
        this.reloaded.add(sessionID);
      }
    }
    this.saved = JSON.stringify(this.snapshot().value ?? null);
    if (this.journals.size > 0) {
      options.log?.debug(
        `Task records of ${String(this.journals.size)} sessions wait from before the reload`,
      );
    }
  }

  /**
   * Sets the states of changes of one turn (`at`: when it started). Resolves once the write that
   * carries them ended; rejects if it failed (the states are then not kept).
   */
  set(
    sessionID: string,
    turnID: string,
    at: number,
    files: ReadonlyMap<string, ReviewState>,
    options: { ifAbsent?: true; marks?: readonly StoredMark[] } = {},
  ): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('The review states are disposed'));
    const session = this.pendingOf(sessionID);
    const turn = session.turns.get(turnID);
    // #359: a state set `ifAbsent` never replaces a plain state of this burst, and a plain one
    // replaces it (a click wins).
    const merged = new Map(turn?.files ?? []);
    const ifAbsent = new Set(turn?.ifAbsent ?? []);
    for (const [path, state] of files) {
      if (options.ifAbsent) {
        if (merged.has(path) && !ifAbsent.has(path)) continue;
        ifAbsent.add(path);
      } else {
        ifAbsent.delete(path);
      }
      merged.set(path, state);
    }
    const marks = new Set([...(turn?.marks ?? []), ...(options.marks ?? [])]);
    const next: TurnStates = { at: turn?.at ?? at, files: merged };
    if (ifAbsent.size > 0) next.ifAbsent = ifAbsent;
    if (marks.size > 0) next.marks = marks;
    session.turns.set(turnID, next);
    return this.wait(sessionID, session);
  }

  /**
   * Writes task records (#235): each replaced, or removed (null). Resolves as `set`; if the write
   * fails, the records join the record later (#352, `TaskJoin`).
   */
  setTasks(sessionID: string, tasks: ReadonlyMap<string, TaskPatch>): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('The review states are disposed'));
    const session = this.pendingOf(sessionID);
    for (const [from, patch] of tasks) {
      const earlier = session.tasks.get(from);
      if (
        earlier &&
        patch !== null &&
        (earlier.to !== patch.to ||
          (earlier.mergeAgain === true &&
            patch.subagents !== undefined &&
            patch.mergeAgain !== true))
      ) {
        session.lossy.add(from);
      }
    }
    joinTasks(session.tasks, tasks);
    this.keep(sessionID, session.id, tasks);
    return this.wait(sessionID, session);
  }

  /**
   * Tries the owed task records of every session again now (#352): the connection is back (or
   * attached again after a 401).
   */
  retryNow(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const sessionID of [...this.journals.keys()]) this.flush(sessionID);
  }

  /**
   * Ends the writes (#343): the callers still waiting hear of it, and what they set is dropped
   * (review 1 of #350, N4), so no later write of this window carries it. A write already sent
   * settles as it ends. The task records not known to be written stay in the workspace state for
   * the next start (#352).
   */
  dispose(): void {
    this.disposed = true;
    const error = new Error('The review states are disposed');
    for (const session of this.pending.values()) {
      for (const waiter of session.waiters) waiter.reject(error);
    }
    this.pending.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private pendingOf(sessionID: string): PendingWrite {
    let session = this.pending.get(sessionID);
    if (!session) {
      session = {
        id: ++this.writes,
        turns: new Map(),
        tasks: new Map(),
        lossy: new Set(),
        waiters: [],
      };
      this.pending.set(sessionID, session);
    }
    return session;
  }

  private journalOf(sessionID: string): Journal {
    let journal = this.journals.get(sessionID);
    if (!journal) {
      journal = { owed: new Map(), batches: new Map() };
      this.journals.set(sessionID, journal);
    }
    return journal;
  }

  /** Keeps the joins of task records set for the write `id` until it ended (#352). */
  private keep(sessionID: string, id: number, tasks: ReadonlyMap<string, TaskPatch>): void {
    const joins = new Map<string, TaskJoin>();
    for (const [from, patch] of tasks) {
      const join = isKey(from) ? taskJoin(patch) : undefined;
      if (join) joins.set(from, join);
    }
    if (joins.size === 0) return;
    const journal = this.journalOf(sessionID);
    const batch = journal.batches.get(id) ?? new Map<string, TaskJoin>();
    addJoins(batch, joins);
    journal.batches.set(id, batch);
    this.save();
  }

  private wait(sessionID: string, session: PendingWrite): Promise<void> {
    const done = new Promise<void>((resolve, reject) => {
      session.waiters.push({ resolve, reject });
    });
    this.write(sessionID);
    return done;
  }

  private write(sessionID: string): void {
    if (this.queued.has(sessionID)) return;
    // #352: the task records owed go first, in a write of their own.
    this.flush(sessionID);
    let taken: PendingWrite | undefined;
    const write = this.writer.update(sessionID, (metadata) => {
      // From here on, new states wait for the next write.
      this.queued.delete(sessionID);
      taken = this.pending.get(sessionID);
      this.pending.delete(sessionID);
      if (!taken) return undefined;
      const next = withStates(metadata, taken.turns, Date.now(), taken.tasks);
      if (next === undefined) return undefined;
      return this.finish?.(sessionID, next) ?? next;
    });
    this.queued.set(sessionID, write);
    write.then(
      () => {
        if (taken) this.ended(sessionID, taken);
        for (const waiter of taken?.waiters ?? []) waiter.resolve();
      },
      (error: unknown) => {
        // A write that failed before its change ran (not connected) takes its states along.
        if (this.queued.get(sessionID) === write) {
          this.queued.delete(sessionID);
          taken = this.pending.get(sessionID);
          this.pending.delete(sessionID);
        }
        if (taken) this.ended(sessionID, taken, { error });
        for (const waiter of taken?.waiters ?? []) waiter.reject(error);
      },
    );
  }

  /**
   * A write of a session ended (#352): its joins go, unless it failed in a way that is worth a
   * retry; then they are owed. One that was written found the session (`reloaded`), moves the
   * joins of a task it cut, dropped or whose list it replaced with it (`retarget`), owes what its
   * burst merge dropped (m5), and tries what is owed now (review 2 of #361, Minor 2).
   */
  private ended(sessionID: string, write: PendingWrite, failed?: { error: unknown }): void {
    if (!failed) {
      this.reloaded.delete(sessionID);
      this.retarget(sessionID, write.tasks);
    }
    const journal = this.journals.get(sessionID);
    const batch = journal?.batches.get(write.id);
    if (!journal || !batch) {
      if (!failed) this.flush(sessionID);
      return;
    }
    journal.batches.delete(write.id);
    if (failed) {
      const failure = failureOf(failed.error);
      if (failure === 'gone') this.gone(sessionID, batch);
      else if (failure === 'drop') {
        this.options.log?.warn(
          `${String(batch.size)} task records of session ${sessionID} were refused and are not tried again: ${errorText(failed.error)}`,
        );
      } else {
        this.owe(sessionID, batch);
        this.options.log?.debug(
          `${String(batch.size)} task records of session ${sessionID} could not be written and are tried again: ${errorText(failed.error)}`,
        );
        this.retryLater(sessionID);
      }
    } else {
      const lost = new Map<string, TaskJoin>();
      for (const from of write.lossy) {
        const join = batch.get(from);
        const patch = write.tasks.get(from);
        if (!join || !patch) continue;
        // What the merge dropped: the sources of the earlier patches whose session the written
        // list neither names nor replaced (review 2 of #361, Minor 1), and the counts. Not an
        // `again` of another `to`, which the merge leaves out on purpose (#295: the later task
        // end's turns decide it).
        const decided = new Set<string>();
        for (const list of [
          patch.base,
          patch.subagents,
          ...(patch.priors ?? []).flatMap((prior) => [prior.base, prior.list]),
        ]) {
          for (const source of list ?? []) decided.add(source.session);
        }
        const record = { ...join.record };
        delete record.again;
        const left = record.subagents?.filter((source) => !decided.has(source.session));
        if (left !== undefined && left.length > 0) record.subagents = left;
        else delete record.subagents;
        const owed: TaskJoin = { ...join, record };
        if (joinAdds(owed)) lost.set(from, owed);
      }
      if (lost.size > 0) this.owe(sessionID, lost);
      this.flush(sessionID);
    }
    this.tidy(sessionID);
    this.save();
  }

  /**
   * A write of this window that cut a task (`baseTo`), dropped it (`dropped`) or replaced its list
   * (`base`) was written (review 1 of #361, m3; review 2, Minor 1): the joins of that task still
   * owed or on their way follow it, so a retry does not widen the cut back to the reverted turns,
   * bring the task back as a live one, set a re-keyed source back to its old range (#332, #339) or
   * bring back a source the write removed. A source of the join as the replaced list had it takes
   * the written list's range, or goes where that list left it out (`followList`). A join whose
   * `to` is the cut's old one gets the cut's (`cutFrom`: where the record is still at the old
   * one), and every join of a dropped task `dropped`; both without their `again`, which the cut
   * or drop wrote for the turns it left (Nit 4).
   */
  private retarget(sessionID: string, tasks: ReadonlyMap<string, TaskPatch>): void {
    const journal = this.journals.get(sessionID);
    if (!journal) return;
    for (const [from, patch] of tasks) {
      if (patch === null) continue;
      const lists: { base: readonly StoredSource[]; list: readonly StoredSource[] }[] = [];
      for (const prior of patch.priors ?? []) {
        if (prior.base !== undefined) lists.push({ base: prior.base, list: prior.list });
      }
      if (patch.base !== undefined && patch.subagents !== undefined && patch.mergeAgain !== true) {
        lists.push({ base: patch.base, list: patch.subagents });
      }
      if (lists.length === 0 && patch.baseTo === undefined && patch.dropped !== true) continue;
      for (const part of [journal.owed, journal.flushing, ...journal.batches.values()]) {
        const join = part?.get(from);
        if (!part || !join) continue;
        const record = { ...join.record };
        const moved: TaskJoin = { ...join, record };
        for (const { base, list } of lists) {
          const sources = followList(record.subagents, base, list);
          if (sources === undefined) delete record.subagents;
          else record.subagents = sources;
        }
        if (patch.baseTo !== undefined && record.to === patch.baseTo) {
          if (patch.to === undefined) delete record.to;
          else record.to = patch.to;
          moved.cutFrom = patch.baseTo;
          delete record.again;
        }
        if (patch.dropped === true) {
          record.dropped = true;
          delete record.again;
        }
        part.set(from, moved);
      }
    }
  }

  /** Adds `joins` to what the session owes, after what it owes already. */
  private owe(sessionID: string, joins: ReadonlyMap<string, TaskJoin>): void {
    addJoins(this.journalOf(sessionID).owed, joins);
  }

  /**
   * A 404: the session is gone, and so are the records it owes (`failed`: those of the write that
   * heard it; other writes on their way fail on their own). While no write of this window found
   * the session since a reload (`reloaded`), another instance may have answered: they stay owed
   * and are tried again as after any failure, with `retryNow`, and after a write of the session
   * (m7; review 2 of #361, Minor 2), and kept for the next start.
   */
  private gone(sessionID: string, failed: ReadonlyMap<string, TaskJoin>): void {
    const journal = this.journals.get(sessionID);
    if (journal && this.reloaded.has(sessionID)) {
      const owed = new Map(failed);
      addJoins(owed, journal.owed);
      journal.owed = owed;
      this.options.log?.debug(
        `Session ${sessionID} was not found: its task records from before the reload are tried again`,
      );
      this.retryLater(sessionID);
      return;
    }
    this.options.log?.debug(`Session ${sessionID} is gone: its task records are not written`);
    if (journal) journal.owed.clear();
    this.stopTimer(sessionID);
    this.failures.delete(sessionID);
    this.odd.delete(sessionID);
    this.split.delete(sessionID);
  }

  /**
   * Writes the records the session owes, joined with the records as they are now, in a write of
   * its own (#352). One at a time per session; those owed meanwhile wait for the next. After an
   * error of this version with several tasks, one task at a time, so only the one that fails alone
   * is given up (m6).
   */
  private flush(sessionID: string): void {
    const journal = this.journals.get(sessionID);
    if (this.disposed || !journal || journal.flushing || journal.owed.size === 0) return;
    this.stopTimer(sessionID);
    let joins: Map<string, TaskJoin>;
    const first = this.split.has(sessionID) ? [...journal.owed][0] : undefined;
    if (first !== undefined && journal.owed.size > 1) {
      joins = new Map([first]);
      journal.owed.delete(first[0]);
    } else {
      joins = journal.owed;
      journal.owed = new Map();
    }
    journal.flushing = joins;
    this.writer
      .update(sessionID, (metadata) => {
        const next = withStates(metadata, new Map(), Date.now(), new Map(), { joins });
        if (next === undefined) return undefined;
        return this.finish?.(sessionID, next) ?? next;
      })
      .then(
        () => {
          journal.flushing = undefined;
          this.reloaded.delete(sessionID);
          this.failures.delete(sessionID);
          this.odd.delete(sessionID);
          this.options.log?.debug(
            `${String(joins.size)} task records of session ${sessionID} were written on a retry`,
          );
          if (journal.owed.size === 0) this.split.delete(sessionID);
          else if (this.split.has(sessionID)) this.flush(sessionID);
          else this.retryLater(sessionID, false);
          this.tidy(sessionID);
          this.save();
        },
        (error: unknown) => {
          journal.flushing = undefined;
          const failure = failureOf(error);
          const owe = () => {
            // Owed before what failed meanwhile (the journal stays while a retry is on its way).
            const owed = new Map(joins);
            addJoins(owed, journal.owed);
            journal.owed = owed;
          };
          if (failure === 'gone') this.gone(sessionID, joins);
          else if (failure === 'drop') {
            this.options.log?.warn(
              `${String(joins.size)} task records of session ${sessionID} were refused and are not tried again: ${errorText(error)}`,
            );
            if (journal.owed.size > 0) this.retryLater(sessionID);
          } else if (failure === 'odd' && joins.size > 1) {
            // Which task fails? One at a time from now on.
            this.split.add(sessionID);
            owe();
            this.retryLater(sessionID);
          } else if (failure === 'odd' && (this.odd.get(sessionID) ?? 0) + 1 >= MAX_ODD_TRIES) {
            this.odd.delete(sessionID);
            this.options.log?.warn(
              `A task record of session ${sessionID} is not tried again: ${errorText(error)}`,
            );
            if (journal.owed.size > 0) this.retryLater(sessionID);
          } else {
            if (failure === 'odd') this.odd.set(sessionID, (this.odd.get(sessionID) ?? 0) + 1);
            else this.odd.delete(sessionID);
            owe();
            this.retryLater(sessionID);
          }
          this.tidy(sessionID);
          this.save();
        },
      );
  }

  /**
   * The next retry of the session's owed records, after a wait that grows with each failure, and
   * every `SLOW_RETRY_MS` after `SLOW_AFTER` (told once, at warn).
   */
  private retryLater(sessionID: string, failed = true): void {
    const tries = (this.failures.get(sessionID) ?? 0) + (failed ? 1 : 0);
    if (failed) this.failures.set(sessionID, tries);
    if (failed && tries === SLOW_AFTER) {
      this.options.log?.warn(
        `Task records of session ${sessionID} failed ${String(SLOW_AFTER)} times: tried every ${String(SLOW_RETRY_MS / 60_000)} minutes from now on`,
      );
    }
    if (this.disposed || this.timers.has(sessionID)) return;
    const delay =
      tries >= SLOW_AFTER
        ? SLOW_RETRY_MS
        : (RETRY_DELAYS_MS[Math.min(Math.max(tries, 1), RETRY_DELAYS_MS.length) - 1] ?? 60_000);
    this.timers.set(
      sessionID,
      setTimeout(() => {
        this.timers.delete(sessionID);
        this.flush(sessionID);
      }, delay),
    );
  }

  private stopTimer(sessionID: string): void {
    const timer = this.timers.get(sessionID);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(sessionID);
  }

  /** Forgets a session that has nothing left to write (or keep). */
  private tidy(sessionID: string): void {
    const journal = this.journals.get(sessionID);
    if (!journal || journal.owed.size > 0 || journal.flushing || journal.batches.size > 0) {
      return;
    }
    this.journals.delete(sessionID);
    this.stopTimer(sessionID);
    this.failures.delete(sessionID);
    this.odd.delete(sessionID);
    this.split.delete(sessionID);
    this.reloaded.delete(sessionID);
  }

  /** Saves what is not known to be written into the workspace state, if it changed. */
  private save(): void {
    const persist = this.options.persist;
    if (!persist) return;
    const { value, left } = this.snapshot();
    // The bound's warning, once per session it leaves out (review 1 of #361, n10; review 2, Nit 6).
    for (const sessionID of left) {
      if (this.left.has(sessionID)) continue;
      this.options.log?.warn(
        `The task records to retry of session ${sessionID} are past the size kept for a reload; they are tried in this window only`,
      );
    }
    this.left = new Set(left);
    const text = JSON.stringify(value ?? null);
    if (text === this.saved) return;
    this.saved = text;
    const failed = (error: unknown) => {
      // Tried again with the next save, also of the same records (n11).
      if (this.saved === text) this.saved = '';
      this.options.log?.warn(`The task records to retry could not be saved: ${errorText(error)}`);
    };
    try {
      void Promise.resolve(persist.save(value)).then(undefined, failed);
    } catch (error) {
      // A workspace state that throws (after the extension ended) keeps nothing: logged only.
      failed(error);
    }
  }

  /**
   * The joins not known to be written, by session and task, as the workspace state keeps them:
   * per session at most `MAX_REVIEW_TASKS` (the newest, as the record keeps), in all at most
   * `MAX_PENDING_CHARS` (`boundJoins`). Undefined if none.
   */
  private snapshot(): { value: Json | undefined; left: string[] } {
    const sessions = new Map<string, Map<string, TaskJoin>>();
    for (const [sessionID, journal] of this.journals) {
      const all = new Map<string, TaskJoin>();
      for (const part of [journal.flushing, journal.owed, ...journal.batches.values()]) {
        if (part) addJoins(all, part);
      }
      if (all.size > 0) sessions.set(sessionID, all);
    }
    return boundJoins(sessions);
  }
}

/**
 * The joins of every session as the workspace state keeps them (#352), within its bounds: per
 * session the newest `MAX_REVIEW_TASKS` (by `at`; the record keeps no more, the oldest go first
 * there too); then, past `MAX_PENDING_CHARS`, the largest sessions fold (`foldTasks`; the counts
 * of folded sources go to `TaskJoin.extra`, so they are added to the record's: review 1 of #361,
 * M1); only if that is not enough, the sessions whose newest record is oldest go whole (`left`).
 */
function boundJoins(sessions: Map<string, Map<string, TaskJoin>>): {
  value: Json | undefined;
  left: string[];
} {
  const left: string[] = [];
  if (sessions.size === 0) return { value: undefined, left };
  const out: Json = {};
  const sizes = new Map<string, number>();
  const sessionJson = (joins: Map<string, TaskJoin>) =>
    Object.fromEntries([...joins].map(([from, join]) => [from, joinJson(join)]));
  for (const [sessionID, joins] of sessions) {
    let kept = joins;
    if (joins.size > MAX_REVIEW_TASKS) {
      const newest = [...joins]
        .sort(([a, x], [b, y]) => y.record.at - x.record.at || (a < b ? 1 : -1))
        .slice(0, MAX_REVIEW_TASKS);
      kept = new Map(newest);
    }
    sessions.set(sessionID, kept);
    out[sessionID] = sessionJson(kept);
    sizes.set(sessionID, entryChars(sessionID, out[sessionID]));
  }
  const totalOf = () =>
    2 + Math.max(0, sizes.size - 1) + [...sizes.values()].reduce((n, size) => n + size, 0);
  let total = totalOf();
  if (total <= MAX_PENDING_CHARS) return { value: out, left };
  // Fold the largest sessions first, each by what is too much, as far as it goes; then all the way
  // (the fold does not count the keys of a join, `extra` and `taskEnd`).
  for (const whole of [false, true]) {
    for (const [sessionID] of [...sizes].sort(([, a], [, b]) => b - a)) {
      if (total <= MAX_PENDING_CHARS) break;
      const joins = sessions.get(sessionID);
      const size = sizes.get(sessionID);
      if (!joins || size === undefined) continue;
      // The fold counts each source it folds in `moreSubagents` and `moreFiles`: without the
      // join's own counts there, what it adds is what goes to `extra`.
      const records = new Map<string, StoredTask>();
      for (const [from, join] of joins) {
        const record = { ...join.record };
        delete record.moreSubagents;
        delete record.moreFiles;
        records.set(from, record);
      }
      foldTasks(records, undefined, whole ? 0 : Math.max(0, size - (total - MAX_PENDING_CHARS)));
      const folded = new Map<string, TaskJoin>();
      for (const [from, join] of joins) {
        const record = records.get(from) ?? { ...join.record };
        const subagents = record.moreSubagents ?? 0;
        const files = record.moreFiles ?? 0;
        delete record.moreSubagents;
        delete record.moreFiles;
        if (join.record.moreSubagents !== undefined)
          record.moreSubagents = join.record.moreSubagents;
        if (join.record.moreFiles !== undefined) record.moreFiles = join.record.moreFiles;
        const one: TaskJoin = { ...join, record };
        if (subagents > 0 || files > 0) {
          one.extra = {
            subagents: plusCount(join.extra?.subagents, subagents),
            files: plusCount(join.extra?.files, files),
          };
        }
        folded.set(from, one);
      }
      sessions.set(sessionID, folded);
      out[sessionID] = sessionJson(folded);
      sizes.set(sessionID, entryChars(sessionID, out[sessionID]));
      total = totalOf();
    }
  }
  if (total <= MAX_PENDING_CHARS) return { value: out, left };
  const newestAt = (sessionID: string) =>
    Math.max(...[...(sessions.get(sessionID)?.values() ?? [])].map((join) => join.record.at));
  for (const sessionID of [...sizes.keys()].sort((a, b) => newestAt(a) - newestAt(b))) {
    if (total <= MAX_PENDING_CHARS) break;
    delete out[sessionID];
    sizes.delete(sessionID);
    total = totalOf();
    left.push(sessionID);
  }
  return { value: out, left };
}

/** Two sources of one session with the same range (`again` aside). */
const sameRange = (a: StoredSource, b: StoredSource): boolean =>
  a.session === b.session && a.from === b.from && a.to === b.to;

/**
 * The sources of a join after a write of this window that replaced the task's list `base` with
 * `list` was written (review 2 of #361, Minor 1), as `mergeSources` takes such a write: a source
 * with the range `base` had takes the range `list` gives it (a re-key, #332), or goes where
 * `list` leaves it out (resolved, gone, taken over); one the join has otherwise (a range the write
 * did not know) stays, and joins as both changed (the widest range: over-mark).
 */
function followList(
  sources: readonly StoredSource[] | undefined,
  base: readonly StoredSource[],
  list: readonly StoredSource[],
): StoredSource[] | undefined {
  if (sources === undefined) return undefined;
  const bySession = (one: readonly StoredSource[]) => {
    const map = new Map<string, StoredSource>();
    for (const source of one) if (!map.has(source.session)) map.set(source.session, source);
    return map;
  };
  const was = bySession(base);
  const now = bySession(list);
  const out: StoredSource[] = [];
  for (const source of sources) {
    const before = was.get(source.session);
    if (before === undefined || !sameRange(source, before)) {
      out.push(source);
      continue;
    }
    const after = now.get(source.session);
    if (after !== undefined) out.push(sameRange(after, before) ? source : after);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * An error for the log: OpenCode's type and status, else only the error's name (review 1 of #361,
 * n13: a storage error's message can name a path).
 */
const errorText = (error: unknown): string =>
  error instanceof OpenCodeError
    ? `${error.type} (${String(error.status)})`
    : error instanceof NotConnectedError
      ? error.message
      : error instanceof Error
        ? error.name
        : typeof error;

/** Adds `later` to the patches `into`: two patches of one task join (#295, M1), as one after the other. */
function joinTasks(into: Map<string, TaskPatch>, later: ReadonlyMap<string, TaskPatch>): void {
  for (const [from, patch] of later) {
    const earlier = into.get(from);
    into.set(from, earlier && patch !== null ? combinePatches(earlier, patch) : patch);
  }
}
