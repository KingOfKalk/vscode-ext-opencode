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
// - Subagents (#303, v0.6.0; FR-CHG-11, SPEC-CHG-10, SPEC-SUB-04): a task takes the turns of every
//   descendant session too that started between the task's first root turn and its end (the store's
//   index has every session's turns, also of closed ones; P8 of #297: a subagent's diff is its own).
//   Each descendant with changed files is a source: its first and last user turn in the task, read
//   as one diff (`rangeKey`, the manager's range entry under the subagent's session), at most
//   `MAX_SOURCE_READS` at a time. Its result turns after its last user turn are rows no diff lists,
//   and mark its listed paths as changed again (as the root's). A descendant without a user turn in
//   the task, and one past `MAX_TASK_SUBAGENTS`, gives its paths to the root as rows no diff lists
//   (over-mark, never under-mark). The task result shows one row per path (decision 1 of #17),
//   naming its sources; a row's state is that of all its sources (open while one is). A source's
//   states live in its own session's metadata (decision 2): Accept or Discard in either chat
//   resolves both. A subagent deleted after the task end keeps its rows from the index this window
//   saw, as rows no diff lists, with states under the root. So does one deleted before the task
//   end (#323): its delete takes its index along, so each change of a descendant keeps its index
//   turns (`subtree`), and the task end takes those of a deleted one. A part of a row under the
//   root (a deleted one's, "N more subagents") reads the root's state, but `discarded` as
//   `unreviewed` (#333, `underRoot`): the root's Discard takes out the root's change only, and a
//   later write of the subagent stays in the file (over-mark); the row Accept and Accept all take it
//   (this window's, each path apart), a Discard's message says its change is not known
//   (`RowRef.subagentToo`), and a Discard with nothing left to take out says to accept it. The record keeps the sources
//   (`StoredTask.subagents`), so a reload and another window show them; the root waits for review
//   while any row of any source is open.
// - A reverted task (#322): OpenCode's revert of the root takes back the root's turns, not its
//   subagents' own changes (P8). While a staged revert takes back the task's first turn, the
//   result is dimmed and the root's own rows offer no review, but every row a subagent changed
//   (also of a deleted one, and of descendants that are no source) keeps Accept, Discard and Open
//   diff, which act on the subagents' changes alone, and so do Accept all and Discard all; the task
//   waits for review while one of them is open, and never gets `done` meanwhile (Undo revert brings
//   the root's rows back). Never the root's own change (review 1): a row with nothing else to act
//   on takes nothing, a state under the root counts only on a path the root's own set lacks, and a
//   Discard that conflicts writes nothing (no restore: the revert may have taken the change out
//   already). A subagent's change of a file the root changed too may be one the revert restored
//   (#332): once the tree is idle, each such change is checked against its file (`outOfFile` of
//   the actions); one no longer in it is named `restored` on its row, counts no more and is taken
//   by no action, also after the commit in this window. A commit of the revert keeps the record
//   (`dropped`) with its sources whose sessions
//   are still there, until each is resolved in the subagent's own chat: the result no longer shows
//   (its messages are gone), a change in such a subagent reads its set. `dropped` counts only once
//   the root's turns are gone from the store (its history loaded back past them), and a source
//   OpenCode no longer has only once its turns are gone too (over-mark); a commit in the
//   subagent's own chat that cuts its range keys it again to the turns it has left, where the index
//   proves them (#332). A record that only says
//   so still reads its sources and keeps a Discard in a subagent's own chat from restoring (review
//   2). The commit keeps what only the task result listed (#331): this window's descendants past
//   `MAX_TASK_SUBAGENTS` whose sessions are there become sources (the record names 100, #337;
//   past them they stay this window's, counted in the record), and what no chat can resolve
//   (deleted subagents, descendants with no user turn in the task, the folded ones) stays counted
//   (`moreSubagents`, `moreFiles`); so does a source deleted after the commit, unless this
//   window last found it resolved. The root's next task end takes those counts over (#337,
//   `carryOf`): they become files of descendants that are no source of the new task, without
//   rows (`moreChanges`; `carriedSubagents`, `carriedFiles`), where Accept all clears them. Until a
//   task of the root ends, they stay (over-mark; "No review" mutes the wait).
// Logs name session IDs and counts, never a path. No VS Code API here: the unit tests drive it with
// a real store, a fake manager and a fake writer.
import type { Json } from '../api/json';
import {
  MAX_VIEW_CHANGES,
  SHOWN_CHANGES,
  rangeKey,
  splitRange,
  type ViewChange,
  type ViewChangeMark,
  type ViewChangeSource,
  type ViewTaskResult,
  type ViewTaskSubagent,
  type ViewUnlistedChange,
} from '../chat/protocol';
import { type ApiClient, MAX_SESSIONS } from '../api/client';
import { OpenCodeError } from '../api/errors';
import { plural } from '../plural';
import { exact } from '../webview/format';
import type { ReviewMode } from '../permissions/modes';
import {
  type HistoryTurn,
  type Message,
  parseMessage,
  type SessionRecord,
  subagentChild,
  turnsOf,
} from '../store/model';
import {
  type CommittedRevert,
  type Flag,
  type IndexedTurn,
  isBefore,
  isUnnamed,
  MAX_INDEXED_PATHS,
  MAX_INDEXED_STEPS,
  type SteppedFiles,
  type StoreChange,
} from '../store/state';
import type { Change, TaskLookup, TurnChanges } from './manager';
import {
  joinAgain,
  MAX_DROPPED_SOURCES,
  MAX_REVIEW_TASKS,
  MAX_TASK_SUBAGENTS,
  normalAgain,
  type ReviewState,
  reviewOf,
  sameAgain,
  type StoredReview,
  type StoredSource,
  type StoredTask,
  type TaskPatch,
  taskDone,
  withStates,
  withAccepted,
} from './states';

/** At most this many reads of subagents' sets run at once (#303). */
export const MAX_SOURCE_READS = 4;

/** A change of a task row, in the session whose turn holds it (#303: a subagent's or the root's). */
export interface RowRef {
  /** The session of the turn: the root's, or a subagent's (#303); the caller's when not set. */
  session?: string;
  turn: string;
  path: string;
  /**
   * A change of a row of a task a revert took back (#322, review 1 B1): a Discard that conflicts
   * writes nothing (no restore; the revert may have taken the change out already).
   */
  reverted?: true;
  /**
   * The main session's change of a path that a subagent with no change of its own here (deleted
   * since, or one of "N more"; #333) changed too: a Discard takes out the main session's change
   * alone, and its message says that the subagent's change is not known (the row stays to review
   * until Accept).
   */
  subagentToo?: true;
}

/** At most this many reads of subagents' sets a commit starts (#322, review 1 N3). */
export const MAX_DROP_READS = 20;

/**
 * At most this many subagents' changes of one reverted task are checked against their files
 * (#332): those past it stay to review (over-mark).
 */
export const MAX_RESTORED_CHECKS = 200;

/**
 * At most this many changes are read for the checks of one staged revert of a root, over all of
 * its tasks and every check again after a file changed (#339, review 1 of #338, N4): those past it
 * stay to review (over-mark). A new stage (boundary or snapshot) starts the count again.
 */
export const MAX_REVERT_CHECKS = 1_000;

/**
 * The subagents' changes of a task a staged revert took back that are no longer in their files
 * (#332), as checked for the revert's boundary (`SummaryActions.outOfFile`), by `outKey`.
 */
interface Restored {
  /** The staged revert's boundary (`SessionRevert.messageID`) and snapshot the check ran for. */
  boundary: string;
  snapshot?: string;
  /** The changes checked (`outKey`), at most `MAX_RESTORED_CHECKS`. */
  checked: Set<string>;
  /** Of those, the ones no longer in their files. */
  out: Set<string>;
  running?: true;
}

/** A subagent's change of a path in its source's range (#332). */
const outKey = (sessionID: string, key: string, path: string) =>
  `${sessionID}\u0000${key}\u0000${path}`;

/** A subagent session a task took turns of (#303), with what this window saw of it. */
interface TaskSource {
  sessionID: string;
  from: string;
  to?: string;
  /** Its rows' key (`rangeKey(from, to)`) under its own session. */
  key: string;
  /** What its result turns after `to` changed: listed paths among them changed again. */
  again?: true | readonly string[];
  /** Paths no diff of it lists (its result turns after `to`, its unnamed turns); this window's only. */
  unlisted: ReadonlySet<string>;
  /** Every path the index named for it in the task: its rows once the session is deleted. */
  paths: ReadonlySet<string>;
  /** Its agent (else title) when the task ended: its name once the session is deleted. */
  name?: string;
  /**
   * Not all its paths are known (review 1 of #303, M3): read from the record (none known), or the
   * index named more than it keeps. Once its session is deleted the task stays open until Accept all.
   */
  unknown?: true;
  /** Accept all took it as resolved after its session was deleted (review 1 of #303, M3). */
  cleared?: true;
  /**
   * Once its session is deleted: the paths whose part of it a row Accept or Accept all took
   * (#333), this window's only. Its part never reads `discarded`: the main session's Discard
   * takes out the main session's change only, so a later write of it may still be in the file.
   */
  accepted?: Set<string>;
}

/**
 * The root's messages a task's `subagent` calls are read from (#334, review 1 of #340, B1): from
 * its first user turn (`from`) up to the next user turn after its last one (`last`; a message
 * steered into a running turn starts none, review 2 of #340, M1).
 */
interface CallRange {
  from: string;
  last: string;
}

/**
 * The check of a root's task ends that may have missed a subagent (#341; `checkCalls`): what the
 * checks found, joined until the record of the root's task ends that wait for them.
 */
interface CallCheck {
  /** Checks still on their way: the records wait for them. */
  running: number;
  /** Children of the tree's `subagent` calls in the task, by session ID: the first call of each. */
  calls: Map<string, { at: number; from: string; name?: string }>;
  /** Of those, the ones OpenCode still has (`SummaryDeps.sessionExists`): live, not deleted. */
  live: Set<string>;
  /** What the checks could not read: each counts one file (unknown) until Accept all. */
  unknown: number;
  /**
   * Without the root's previous record to start from (#348, review 1 of #346, M3): the children of
   * the calls before the task's start as its time puts it (the root's turn that ran then, and
   * `since` for the descendants), which may be of an earlier task. Together they count one file at
   * most (`unseenCalls`), not one each.
   */
  earlier: Map<string, { at: number; from: string; name?: string }>;
  /**
   * There, a step of a live descendant before that start that this window did not see and that
   * may have changed files (#348): one file at most, together with `earlier`.
   */
  earlierSteps?: true;
  /** A run that ran out of time (`CHECK_TIMEOUT_MS`): it reads no further. */
  stopped?: true;
  /**
   * What a record written while the check runs takes (#348, M1; `TaskResults.provisional`): one file
   * more for what the check has not read (`unseenCalls` adds it), and `subagents`, set there, 1 if
   * that file is a subagent more too (nothing else was unknown), else 0 (review 1 of #355, N3).
   */
  provisional?: { subagents?: number };
}

/**
 * A task end a check of its calls is for (#341): its window's first turn, the detector's start of
 * it (both the server's clock), when it ended (this window's) and its first user turn with a name.
 */
interface CheckedTask {
  lo: number;
  taskStart: number;
  at: number;
  firstUser?: string | undefined;
  /**
   * Review 1 of #355, M2: the earlier of the task end and the time from which this window may have
   * missed something of this task (when it saw the task begin, else `blindAt`), by this window's
   * clock: a record written after it may be of this task's time, so it is no bound.
   */
  before: number;
}

/** An empty `CallCheck`. */
const newCheck = (): CallCheck => ({
  running: 0,
  calls: new Map(),
  live: new Set(),
  unknown: 0,
  earlier: new Map(),
});

/**
 * The record of the root's previous task bounds a check's read (#341) only if its task end (`at`)
 * is at least this long before the task end and before this window may have missed something of the
 * task (`CheckedTask.before`: when it saw the task begin, else `blindAt`; review 1 of #355, M2),
 * and names user turns before the task's first named one (#348, review 1 of #346, N4): a record
 * of this task, by another window, comes about when this window's task end does (the task-end
 * detector's hold of 1 s, and a margin), or after this window saw part of it. The record's `at` is
 * its writer's clock, the others this window's: the windows of one machine share it; windows on
 * other machines may be skewed, and a clock may be set back (residuals). No server time.
 */
export const BOUND_MARGIN_MS = 2_000;

/**
 * The backstop of a task end that may have missed a subagent (#341) reads the calls of the root's
 * descendants down to this depth: a deeper one that worked in the task counts one file (unknown),
 * as its calls are not read.
 */
export const MAX_CALL_DEPTH = 10;

/**
 * At most this many histories of descendants one such check reads (#341), the shallow ones first;
 * past them, one file (unknown). So many direct looks at sessions past the session list, too.
 */
export const MAX_CALL_SESSIONS = 100;

/**
 * At most this many pages of one session's history (`HISTORY_PAGE_SIZE` messages each) one such
 * check reads (#341); a history read no further counts one file (unknown).
 */
export const MAX_CALL_PAGES = 20;

/**
 * A check of a task end's calls takes at most this long (#341, review 1 of #346, M1): then the
 * record is written, with one file (unknown) for what it did not read, so that a reload during a
 * slow check does not lose the task's record. A late result is dropped.
 */
export const CHECK_TIMEOUT_MS = 15_000;

/** A page of a session's history (#341), its messages oldest first; `older`: the next older page. */
export interface HistoryPage {
  messages: readonly Message[];
  older?: string;
}

/**
 * The descendants with changes in a task that are no source of it (review 1 of #303, M2): past
 * `MAX_TASK_SUBAGENTS`, or no user turn in the task. Their paths are rows of the root (Accept and
 * Open file only, the source "N more subagents"); `files` counts what the index named, also past
 * the paths kept, so that the task stays open until Accept all (`accepted`) while not all are rows.
 */
interface Others {
  paths: ReadonlySet<string>;
  sessions: number;
  files: number;
  /**
   * How many of them changed each path of `paths` (#334, review 2 of #335, R2-N6): the `{more}`
   * a row names is the count of its path, not `sessions`.
   */
  counts?: ReadonlyMap<string, number>;
  accepted?: true;
  /**
   * Paths whose part of them a row Accept took (#333, review 1 M1), this window's. On a path the
   * root lists too, their part reads the root's state, but `discarded` as open (`underRoot`).
   */
  taken?: Set<string>;
  /**
   * Those past `MAX_TASK_SUBAGENTS` with a user turn in the task, as sources (#331), at most
   * `MAX_TASK_SUBAGENTS` of them: a commit of a revert of the task makes those whose sessions are
   * still there sources of its record, reviewed in their own chats. This window's only; bounded as
   * the task's own sources (each up to `MAX_VIEW_CHANGES` paths).
   */
  sources?: readonly TaskSource[];
  /**
   * What no commit can make a source of (#331): those with no user turn in the task (no range of
   * theirs lists their changes), those past the `sources` kept, and the deleted ones folded past
   * `MAX_KEPT_DELETED`: their sessions, files and paths, as `sessions`, `files` and `paths` count
   * them.
   */
  rest?: { sessions: number; files: number; paths: ReadonlySet<string> };
}

/**
 * What the root's next task end takes over from its tasks a commit took back (#337): their counts
 * beyond what this window holds, and their listed sources deleted since, in all (`sessions`,
 * `files`), and per task the sources deleted and what this window still holds past the record's
 * cap.
 */
interface Carry {
  sessions: number;
  files: number;
  tasks: {
    task: TaskRecord;
    gone: readonly TaskSource[];
    /** Listed sources the store lacks whose delete is not sure, counted (review 2 of #342, N-b). */
    unsure: readonly TaskSource[];
    held: { sessions: number; files: number };
  }[];
}

/** What the root's task takes of its descendants (#303). */
interface Subagents {
  sources: TaskSource[];
  others?: Others;
  /** How many children of calls the backstop counted as deleted (#341: a check may look at them). */
  unseen: number;
}

/**
 * A descendant session as this window last saw it (#323): its root, its index turns (the store's
 * turn objects, which a delete leaves as they were; the array is the one of its last change) and
 * its name. Kept after its delete, so that a task end after it still takes its turns.
 */
interface SeenSubagent {
  rootID: string;
  turns: readonly IndexedTurn[];
  name?: string;
  /** Gone from the store: deleted (or gone from a resync's snapshot). */
  gone?: true;
  /**
   * Gone with a resync (review 1 of #323, M1): it may have changed files while the stream was down,
   * or in the events the resync ran in one batch, that no change showed: when the resync came. A
   * task end whose window holds this time counts it as one more file (over-mark).
   */
  gapAt?: number;
  /**
   * It was there when this window may have missed sessions (#341): its start, or a resync. A
   * subagent of it may have come and gone unseen, and its own calls cannot be read once it is
   * deleted (`blindGone`).
   */
  blind?: true;
}

/**
 * At most this many deleted subagents are kept per root (review 1 of #323, N2). Past it the oldest
 * one is folded into a count (`Lost`): the next task end of the root counts its files without rows,
 * open until Accept all (over-mark, never under-mark).
 */
export const MAX_KEPT_DELETED = 200;

/**
 * Deleted subagents of a root folded past `MAX_KEPT_DELETED`: their sessions and files, the latest
 * start of their turns (the server's clock) and their latest gap (`gapAt`, this window's clock)
 * (#323; review 2, Major 1): only a task window that holds one of them counts them.
 */
interface Lost {
  sessions: number;
  files: number;
  latest: number;
  gapAt?: number;
}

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

/**
 * A task end that waits for the names of its turns, or for the check of its calls (#341): its
 * turns' window, and whether it waits.
 */
interface PendingTask {
  lo: number;
  hi: number;
  waits: boolean;
  /** When the task ended (review 1 of #303, N6): its subagents' turns are taken up to then. */
  at?: number;
  /**
   * The record written at once while the check of its calls runs (#348, review 1 of #346, M1),
   * by its `from`, with one file more for what the check has not read yet: the record once the
   * check is done settles it (`TaskPatch.settles`).
   */
  provisional?: { from: string };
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
  /** Every session below `id` (#303: a task's subagents); without it a task takes none. */
  descendants?(id: string): readonly { id: string; depth?: number }[];
  /** The cursor of the next older page of its history, if any (review 2 of #322, R2-M2). */
  olderCursor?(id: string): string | undefined;
  /** The sessions from `id` up to its root, `id` first (#303). */
  ancestry?(id: string): readonly string[];
  /**
   * Whether a chat editor has the session open: the store keeps its messages up to date only then
   * (#341). Without it, a session whose messages the store holds counts as open.
   */
  isOpen?(id: string): boolean;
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

/**
 * Accept and Discard of 1..n changes (`ReviewActions` of discard.ts); a change may name the
 * subagent session whose turn holds it (#303).
 */
export interface SummaryActions {
  accept(sessionID: string, changes: readonly RowRef[]): Promise<void>;
  discard(
    sessionID: string,
    changes: readonly RowRef[],
    options?: { batch?: { skipped: readonly string[] } },
  ): Promise<void>;
  /**
   * Whether each subagent's change (`changes`, each naming its session) is no longer in its file
   * (#332): the file now against the change, and against the root's change of the same path in
   * the task `rootKey`, which the root's revert restored. Without it, every one is still there.
   */
  outOfFile?(
    rootID: string,
    rootKey: string,
    changes: readonly RowRef[],
  ): Promise<readonly boolean[]>;
}

/** What the summary needs of review mode "per change" (#359; `PerChangeReview` has all of it). */
export interface PerChangeSettle {
  /** Judges the ended turns of the root's tree whose history the store holds, now. */
  settle(rootID: string): void;
  /** The accepted states judged for a session that `review` does not show yet, by turn. */
  overlay(
    sessionID: string,
    review: StoredReview,
  ): ReadonlyMap<string, { at: number; paths: ReadonlySet<string> }> | undefined;
  /** Whether an overlay of these sessions stands for a write not in their record yet. */
  overlaid(sessionIDs: Iterable<string>, reviews?: Readonly<Record<string, StoredReview>>): boolean;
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
  /**
   * Watches the files of the workspace for writes, creates and deletes (#339, review 2 of #338,
   * Nit 1): `file` is absolute. Asked while a check of a staged revert holds changes
   * (`TaskResults.fileChanged`), disposed once none does.
   */
  watchFiles?(listener: (file: string) => void): { dispose(): void };
  /**
   * A page of a session's history from OpenCode (#341): the latest, or the one `cursor` names;
   * undefined without a connection. The backstop of a task end that may have missed a subagent
   * reads the calls with it where the store does not hold them. Without it, only the store's.
   */
  history?(sessionID: string, cursor?: string): Promise<HistoryPage | undefined>;
  /**
   * Whether OpenCode still has a session (#341, review 2 of #340, Nit 4): false if it is deleted,
   * undefined if not known (no connection, another error). The backstop asks it of a call's child
   * the store lacks while the store's session list is cut at `MAX_SESSIONS`.
   */
  sessionExists?(sessionID: string): Promise<boolean | undefined>;
  /**
   * The platform its paths are compared on (default `process.platform`): without case on Windows
   * and macOS, as the open editors compare them (#339, review 2 of #344, R2-N3).
   */
  platform?: NodeJS.Platform;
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
  /** The subagent sessions whose turns it took (#303). */
  subagents?: TaskSource[];
  /** Descendants with changes that are no source (review 1 of #303, M2). */
  others?: Others;
  /** A committed revert took its root turns back (#322): only `subagents` are left. */
  dropped?: true;
  /** The root's own paths of the task as `rootPaths` last found them (#331). */
  rootSeen?: ReadonlySet<string>;
  /**
   * Of a `dropped` task (#332): the subagents' changes that the check of the staged revert found
   * no longer in their files (`outKey`), this window's only.
   */
  restored?: ReadonlySet<string>;
  /**
   * Of a `dropped` task (#331): what its record counts (`moreSubagents`, `moreFiles`), that is what
   * no chat can resolve, and the sources past the record's cap (`held`).
   */
  counted?: { sessions: number; files: number };
  /**
   * Of a `dropped` task (#331): its sources past `MAX_DROPPED_SOURCES` (#337), which the record
   * cannot name and counts instead. This window holds them in `subagents`, so their own chats
   * resolve them. The root's next task end takes over only what is counted beyond them (`carry`).
   */
  held?: { sessions: number; files: number };
  /**
   * Of a `dropped` task (review 1 of #342, N7): its record was read back holding what this window
   * counted (kept here), so the record counts from then on, and its removal (another window took
   * the counts over) ends this window's task too; not a removal past `MAX_REVIEW_TASKS` (review 2,
   * N-e), after which this count is this window's again.
   */
  readBack?: { sessions: number; files: number };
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
  /** The subagent sessions whose turns it took (#303; `StoredTask.subagents`). */
  subagents?: readonly StoredSource[];
  /** Descendants with changes that are no source, and their files (review 1 of #303, M2). */
  moreSubagents?: number;
  moreFiles?: number;
  /** A committed revert took its root turns back (#322; `StoredTask.dropped`). */
  dropped?: true;
  /** Its counts are a lower bound (#343, review 2 of #350, R2-N5; `StoredTask.folded`). */
  folded?: true;
  /**
   * The record says `dropped`, but the store cannot tell yet that the root's turns are gone (review 2
   * of #322, R2-M1 and R2-M3): read as a live task, yet a Discard in a subagent's own chat offers no
   * restore, and a change there reads its source's set.
   */
  droppedClaim?: true;
}

/** Where a task's result shows: the last assistant message of its turns in the history. */
export interface TaskPlacement {
  task: TaskRecord;
  /** The rows' key (`rangeKey`). */
  key: string;
}

const NO_PATHS: ReadonlySet<string> = new Set();
/**
 * The state of a subagent's part of a row that lives under the root (#333; review 1 of #323, M2): a
 * deleted subagent's, or that of "N more subagents" (review 1 of #335, M1). It is the root's state
 * (`root`), but `discarded` reads as `unreviewed`: the root's Discard reverse-applies the root's
 * change alone, and a write of the subagent after the root's step is in no diff of the root, so it
 * stays in the file. Nothing tells such a write from one made during a step of the root, which the
 * root's diff holds (P8; in OpenCode 2.4.x every subagent runs in the background), so both are
 * over-marked. Only Accept resolves it: the root's `accepted`, or a row Accept or Accept all that
 * took the part (`taken`: `TaskSource.accepted`, `Others.taken`).
 */
function underRoot(root: ReviewState, taken: boolean): ReviewState {
  if (taken) return 'accepted';
  return root === 'discarded' ? 'unreviewed' : root;
}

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
  /** The root of each subagent session a task took (#303): its root after a delete, too. */
  private readonly sourceRoots = new Map<string, string>();
  /**
   * Every descendant session as this window last saw it, by root, then session ID (#323): updated
   * with each change of it while it is in the store, kept after its delete until a task end of its
   * root took its turns (`record`), unless it named no file, its turns all started by the root's
   * last task end, or its root went (`track`). At most `MAX_KEPT_DELETED` deleted ones per root.
   */
  private readonly subtree = new Map<string, Map<string, SeenSubagent>>();
  /** The root each session of `subtree` is kept under (#323). */
  private readonly subtreeRoot = new Map<string, string>();
  /** Deleted subagents folded past `MAX_KEPT_DELETED`, by root (review 1 of #323, N2). */
  private readonly lost = new Map<string, Lost>();
  /** When the last task end of each root that this window recorded ended (#323, N2). */
  private readonly lastEnd = new Map<string, number>();
  /** The deleted ones kept of each root, in the order of their deletes (review 2 of #323, Nit 3). */
  private readonly deletedOf = new Map<string, Set<string>>();
  /**
   * The descendants of each root that this window saw and let go after their delete since the
   * root's last task end (#334): named no file, folded past `MAX_KEPT_DELETED`, or taken by a task
   * end. The backstop of a task end (`unseenCalls`) does not count them; the root's next recorded
   * task end clears them.
   */
  private readonly released = new Map<string, Set<string>>();
  /**
   * When this window last may have missed sessions (#341): its start, or the latest resync (the
   * stream was down, and the snapshot's batch ran the events of meanwhile). A task end whose task
   * started by then may have had a subagent that came and went unseen (`blindFor`).
   */
  private blindAt: number;
  /**
   * The descendants of each root that were there at such a time and went since the root's last
   * task end (#341; `SeenSubagent.blind`): a subagent of theirs may have come and gone unseen, and
   * their calls cannot be read anymore. A check counts each as one file (unknown).
   */
  private readonly blindGone = new Map<string, Set<string>>();
  /** The checks of the calls of each root's task ends that wait for them (#341), by root. */
  private readonly checks = new Map<string, CallCheck>();
  /** The time limits of the checks on their way (`CHECK_TIMEOUT_MS`). */
  private readonly checkTimers = new Set<ReturnType<typeof setTimeout>>();
  /**
   * Roots with a record that says `dropped` (#322): a change of their messages, or of a source's,
   * may make it count or resolve a source, so the flag looks again (review 2, R2-M3).
   */
  private readonly droppedRoots = new Set<string>();
  /**
   * The sources of tasks a commit took back (`dropped`) that this window's last look found resolved
   * by their own states, by session and range key (#331, review 2 of #336, R2-M1): their delete
   * takes nothing to review along, so the record lets them go (`reviewedGone`). Only while the
   * session is there; one never looked at, or found open, counts once deleted (over-mark).
   */
  private readonly reviewed = new Set<string>();
  /**
   * The tasks a commit took back whose counts a task end of this window took over (review 1 of
   * #342, N8), by root and `from`: what their record said then (`before`), and whether the write
   * ended. Until the record says something else, a second task end takes nothing over again.
   */
  private readonly takenOver = new Map<string, { before: string; settled: boolean }>();
  /** Sessions this window saw go (review 1 of #342, N6), at most `MAX_GONE_SEEN`, oldest first. */
  private readonly goneSeen = new Set<string>();
  /**
   * The listed sources of tasks a commit took back, by root, task and session (`unsureKey`), that
   * the store lacks without a sure delete and whose count a task end of this window took over
   * (review 2 of #342, N-b): `pastRows` counts them no more. At most `MAX_GONE_SEEN`, oldest
   * first; one forgotten counts again (over-mark) until the next task end takes it over again.
   */
  private readonly carriedUnsure = new Set<string>();
  /** `turnsGone` by session and range key, until the session changes (review 2, N-c). */
  private readonly gone = new Map<string, Map<string, boolean>>();
  /** The checks of #332 by root and task (`from`), each for a staged revert's boundary. */
  private readonly restoredChecks = new Map<string, Restored>();
  /**
   * The staged revert (boundary and snapshot) of each session that has one, as this window last
   * saw it (review 2 of #338, M1): a descendant's revert staged, undone or committed writes files
   * back, so the checks of its root start over.
   */
  private readonly reverts = new Map<string, string>();
  /** The changes read for the checks of each root's staged revert (`MAX_REVERT_CHECKS`; #339). */
  private readonly revertReads = new Map<string, { stage: string; reads: number }>();
  /** The watch of the workspace's files while a check holds changes (`watchFiles`; #339). */
  private fileWatch: { dispose(): void } | undefined;
  /** The checked changes by path and folder (`pathIndexOf`; #339, review 1 of #344, N4, N5). */
  private pathIndex: Map<string, { id: string; key: string }[]> | undefined;
  /** Reads of subagents' sets waiting, and how many run (`MAX_SOURCE_READS`; #303). */
  private readonly toRead: { sessionID: string; key: string }[] = [];
  private readonly readQueued = new Set<string>();
  private sourceReads = 0;
  private readonly subscriptions: { dispose(): void }[];
  private readonly now: () => number;
  private readonly defer: (run: () => void) => void;
  private disposed = false;

  /**
   * Review mode "per change" in the review states (#359, perChangeReview.ts): judges the turns
   * that ended at a task end before it is decided, and the edits accepted on their cards whose
   * states are on their way into the record (read as `accepted`, never a reason for `done`).
   * Set once both exist.
   */
  perChange: PerChangeSettle | undefined;

  constructor(private readonly deps: SummaryDeps) {
    this.now = deps.now ?? Date.now;
    this.defer = deps.defer ?? queueMicrotask;
    // #341: what came and went before this window started, it did not see.
    this.blindAt = this.now();
    this.subscriptions = [
      deps.store.onDidChange((change) => this.storeChanged(change)),
      deps.review.onDidChange((sessionID, turn) => this.reviewChanged(sessionID, turn)),
    ];
    // #323: the subagents the store has now; each change keeps them up to date.
    this.trackAll();
    // After a reload the flags come from the records (no diff read).
    this.later(...this.roots());
  }

  dispose(): void {
    this.disposed = true;
    for (const subscription of this.subscriptions) subscription.dispose();
    this.listeners.clear();
    this.fileWatch?.dispose();
    for (const timer of this.checkTimers) clearTimeout(timer);
    this.checkTimers.clear();
    this.fileWatch = undefined;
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
   * path in its turns. `taskStart` is the execution start the task began with. `seenStart`: when
   * this window saw the task begin (the detector's look, this window's clock), null if it did not
   * (it worked at the detector's first look, or since a resync); left out, the server's
   * `taskStart` stands in for it (#348, review 1 of #346, N4). True if this task waits for review
   * (the detector then says "waits for review", also when an earlier task set the flag already;
   * review 1, I3), false if not ("finished").
   */
  ended(rootID: string, taskStart: number, seenStart?: number | null): boolean {
    if (this.disposed) return false;
    // #359: edits accepted on their cards in turns that just ended count before the decision.
    this.perChange?.settle(rootID);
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
    // #303: a task whose subagents alone changed files waits too.
    const at = this.now();
    // The backstop reads the calls by message ID from the first and last user turn with names
    // (#334, review 1 of #340, B1); the steps of the index while they have none yet.
    const users = turns.filter((turn) => turn.synthetic !== true && !isUnnamed(turn.id));
    const firstUser = users[0];
    const lastUser = users.at(-1);
    const subagents = this.subagentsOf(
      rootID,
      window.lo,
      at,
      firstUser && lastUser ? { from: firstUser.id, last: lastUser.id } : undefined,
    );
    // #337: what a commit of an earlier task left counted, which this task's record takes over.
    // Only a task with a user turn records (review 1 of #342, N1): one with none leaves them.
    const carried =
      turns.some((turn) => turn.synthetic !== true) && this.carryOf(rootID) !== undefined;
    const waits =
      (turns.some((turn) => turn.paths.size > 0 || turn.more > 0) ||
        subagents.sources.length > 0 ||
        subagents.others !== undefined ||
        carried) &&
      this.deps.mode(rootID) === 'perTask' &&
      // #322: a revert of the root does not take back its subagents' changes.
      (!this.reverted(rootID, turns[0]?.id ?? '') ||
        subagents.sources.length > 0 ||
        subagents.others !== undefined ||
        carried);
    const unnamed = turns.some((turn) => isUnnamed(turn.id));
    // #341: a task that may have had a subagent this window did not see, or whose calls name
    // children past the store's session list, is recorded once the check of its calls is done.
    const user = turns.some((turn) => turn.synthetic !== true);
    const blind =
      user &&
      this.deps.history !== undefined &&
      this.blindFor(window.lo, taskStart, turns, seenStart);
    const check =
      blind ||
      (user &&
        this.deps.sessionExists !== undefined &&
        subagents.unseen > 0 &&
        this.deps.store.sessions().length >= MAX_SESSIONS);
    if (unnamed || check) {
      // The flag first (the notifier decides right after this), the record once the turns have
      // names (and the check is done); the flag stays meanwhile (review 2, R2-1).
      // #348 (review 1 of #346, N1): a task end whose check runs waits too, so that no "finished"
      // comes before a flag the check sets without news; the record clears it if nothing turns up.
      const holds = waits || (check && this.deps.mode(rootID) === 'perTask');
      const task: PendingTask = { ...window, waits: holds, at };
      this.wait(rootID, task);
      if (holds) this.announce(rootID, () => this.deps.store.setFlag(rootID, 'review', true));
      if (check) {
        const before = Math.min(at, seenStart ?? this.blindAt);
        this.startCheck(
          rootID,
          { lo: window.lo, taskStart, at, firstUser: firstUser?.id, before },
          blind,
        );
        // #348 (M1): the record at once, settled once the check is done.
        if (!unnamed && this.pending.get(rootID)?.includes(task) === true) {
          this.provisional(rootID, task);
        }
      }
      if (unnamed) {
        void this.deps.review.nameNow(rootID).then(
          () => this.retry(rootID),
          () => this.retry(rootID),
        );
      }
      return holds;
    }
    const from = this.record(rootID, { ...window, at }, true);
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
        // Review 1 of #355, N5: a task end whose record was written while its check runs keeps its
        // `at`, so that the record once the check is done still settles it.
        if (last.at !== undefined && before.provisional === undefined) {
          before.at = Math.max(before.at ?? last.at, last.at);
        }
      }
    }
    this.pending.set(rootID, tasks);
  }

  /**
   * Records each task end that waited for names, once every turn of its window has one, and once
   * no check of the root's calls is on its way (#341): those records take what the checks found.
   */
  private retry(rootID: string): void {
    const tasks = this.pending.get(rootID);
    const check = this.checks.get(rootID);
    const hasNames = (task: PendingTask, turns: readonly IndexedTurn[]) =>
      !turns.some((turn) => turn.at >= task.lo && turn.at <= task.hi && isUnnamed(turn.id));
    if (check !== undefined && check.running > 0) {
      // #348 (review 1 of #346, M1): a task end whose turns got their names while the check runs
      // is recorded at once too, and settled with the others once the check is done.
      if (tasks && !this.disposed && this.deps.store.session(rootID)) {
        const turns = this.deps.store.reviewTurns(rootID);
        for (const task of tasks) {
          if (task.provisional === undefined && hasNames(task, turns)) {
            this.provisional(rootID, task);
          }
        }
      }
      return;
    }
    if (!tasks || this.disposed) {
      this.checks.delete(rootID);
      return;
    }
    if (!this.deps.store.session(rootID)) {
      this.pending.delete(rootID);
      this.checks.delete(rootID);
      return;
    }
    const turns = this.deps.store.reviewTurns(rootID);
    // The naming waits (a failure a moment ago): tried again with the next change of the root.
    const named = tasks.filter((task) => hasNames(task, turns));
    if (named.length === 0) return;
    const left = tasks.filter((task) => !named.includes(task));
    if (left.length > 0) this.pending.set(rootID, left);
    else this.pending.delete(rootID);
    // The notifier heard of these task ends already: no news.
    for (const task of named) this.record(rootID, task, false, check);
    if (!this.pending.has(rootID)) this.checks.delete(rootID);
  }

  /**
   * The task of the root's index turns in the window: its record, the read, the flag (`announce`:
   * as news of a task end). Its `from`, if it has a user turn. `check`: what the check of the
   * root's calls found (#341), if the task end waited for one. `provisional`: the record written
   * while that check runs (#348, review 1 of #346, M1; `check` counts one file for what it has not
   * read), which takes nothing over yet (`carry`) and which the record once the check is done
   * settles (`window.provisional`).
   */
  private record(
    rootID: string,
    window: { lo: number; hi: number; at?: number; provisional?: PendingTask['provisional'] },
    announce: boolean,
    check?: CallCheck,
    provisional = false,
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
    // The task end's time, also when its record waited for names (review 1 of #303, N6).
    const at = window.at ?? this.now();
    // #303: the turns of its subagents from its first root turn to its end.
    const { sources, others: own } = this.subagentsOf(
      rootID,
      window.lo,
      at,
      { from: first.id, last: last.id },
      check,
    );
    // #337: what the commits of earlier tasks left counted: files of descendants that are no
    // source, without rows, as the folded deleted ones (#323), until Accept all. Not yet by a
    // provisional record (#348): those records keep counting until the record that settles it.
    const carry = provisional ? undefined : this.carryOf(rootID, first.id);
    const others = carry ? withCarry(own, carry) : own;
    // #348 (M1): the record that settles this window's provisional one of the same task end.
    const settling = !provisional && window.provisional?.from === first.id;
    // Review 1 of #342, B1: counts another window's task end wrote for this task (what it took over
    // from a commit, descendants this window did not see) keep it from `done`. Of this window's
    // provisional record that this record settles (#348: its mark, that write's `at`), only what
    // the settle leaves (review 2 of #355, N3): it lowers the subagents and files by at most one
    // and never the carried ones, so a record another window raised meanwhile keeps this window's
    // task open too.
    const stored = this.reviewOf(rootID).tasks[first.id];
    const ownStored = settling && stored?.checking === at;
    const storedCounts =
      stored !== undefined &&
      stored.to === to &&
      (ownStored
        ? (stored.moreSubagents ?? 0) > 1 ||
          (stored.moreFiles ?? 0) > 1 ||
          (stored.carriedSubagents ?? 0) > 0 ||
          (stored.carriedFiles ?? 0) > 0
        : hasCounts(recordOf(first.id, stored)));
    const named =
      turns.some((turn) => turn.paths.size > 0 || turn.more > 0) ||
      sources.length > 0 ||
      others !== undefined ||
      storedCounts;
    const task: LiveTask = { from: first.id, at, unlisted };
    if (sources.length > 0) task.subagents = sources;
    if (others) task.others = others;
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
    // `taskEnd` (review 2 of #342, M1): this is the task end itself, not a `done` of a resolved task.
    const patch: Exclude<TaskPatch, null> = { at, mergeAgain: true, taskEnd: true };
    if (to !== undefined) patch.to = to;
    if (!named) patch.done = true;
    const again = againRecord(task);
    if (again !== undefined) patch.again = again;
    if (sources.length > 0) patch.subagents = sources.map(storedSource);
    if (own) {
      patch.moreSubagents = own.sessions;
      patch.moreFiles = own.files;
    }
    // #348 (review 1 of #346, M1): written while the check runs, with one file for what it has not
    // read (in `own`); the record once it is done names its counts, 0 too, to settle them.
    if (provisional) {
      // What it added for what the check has not read: one file, and one subagent if nothing else
      // was unknown (review 1 of #355, N3: the unknown files count as one subagent together).
      patch.provisional = { subagents: check?.provisional?.subagents ?? 1, files: 1 };
      window.provisional = { from: first.id };
    } else if (settling) {
      patch.settles = at;
      patch.moreSubagents = own?.sessions ?? 0;
      patch.moreFiles = own?.files ?? 0;
    }
    // Apart from its own counts (#337): another window that saw this task end may count more of its
    // own descendants, or have taken nothing over (the record was written already), and each pair
    // joins with the larger value.
    const patches = new Map<string, TaskPatch>([[first.id, patch]]);
    if (carry) {
      patch.carriedSubagents = carry.sessions;
      patch.carriedFiles = carry.files;
      // #343 (review 3 of #350, N1): counts a fold made a lower bound stay one when carried.
      if (carry.tasks.some(({ task: one }) => one.folded === true)) patch.folded = true;
      for (const [from, one] of this.carry(rootID, carry)) patches.set(from, one);
      this.deps.log.debug(
        `A task of session ${rootID} took over ${String(carry.sessions)} subagents counted by commits of ${String(carry.tasks.length)} tasks`,
      );
    }
    const taken = carry?.tasks.map(({ task: one }) => `${rootID}\u0000${one.from}`) ?? [];
    void this.deps.states.setTasks(rootID, patches).then(
      () => {
        for (const key of taken) {
          const mark = this.takenOver.get(key);
          if (mark) mark.settled = true;
        }
        if (taken.length > 0) this.refresh(rootID);
      },
      (error: unknown) => {
        // Not taken over: the counts stay where they were (over-mark), for the next task end.
        for (const key of taken) this.takenOver.delete(key);
        for (const { task: one, unsure } of carry?.tasks ?? []) {
          for (const source of unsure) {
            this.carriedUnsure.delete(unsureKey(rootID, one.from, source.sessionID));
          }
        }
        this.deps.log.warn(
          `Could not save a task result of session ${rootID}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    this.deps.log.debug(
      `A task of session ${rootID} ended${provisional ? ' (recorded while its subagent calls are checked)' : ''}: ${String(user.length)} user turns, ${String(turns.length - user.length)} others, ${String(sources.length)} subagents`,
    );
    // The combined set: the turn's entry, or the range read; the subagents' sets a few at a time.
    this.deps.review.changes(rootID, rangeKey(first.id, to));
    // A subagent deleted before the task end (#323) has no set to read: its paths are its rows.
    for (const source of sources) {
      if (this.deps.store.session(source.sessionID)) this.readSoon(source.sessionID, source.key);
    }
    this.forgetDeleted(rootID, at);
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

  // Subagents (#303)

  /**
   * The subagents of a task of the root that started at `lo` and ended at `hi`: each descendant
   * with turns that started in that window and changed files, by its first such turn. One with a
   * user turn there is a source (at most `MAX_TASK_SUBAGENTS`); the paths of the others are the
   * root's rows no diff lists, counted as `others` (review 1 of #303, M2; over-mark, never
   * under-mark). A descendant whose index has a gap (`gapAfter`, a resync) in the window counts
   * as one with changes (review 1 of #303, N1). A descendant deleted before the task end counts
   * with the turns this window last saw of it (#323): a deleted source, whose paths are its rows;
   * one gone with a resync in the window also counts one file more (`gapAt`, review 1 of #323, M1).
   * Deleted ones get a source slot only after the live ones (N3: they have no actions), and those
   * folded past `MAX_KEPT_DELETED` count as files of descendants that are no source (N2).
   * `check`: what the check of the root's calls found (#341, `unseenCalls`).
   */
  private subagentsOf(
    rootID: string,
    lo: number,
    hi: number,
    calls?: CallRange,
    check?: CallCheck,
  ): Subagents {
    const { store } = this.deps;
    interface Candidate {
      id: string;
      turns: readonly IndexedTurn[];
      name?: string;
      deleted: boolean;
      gap: boolean;
    }
    const candidates: Candidate[] = [];
    const add = (id: string, deleted: boolean, seen?: SeenSubagent) => {
      const session = store.session(id);
      const name = deleted ? seen?.name : (session?.agent ?? session?.title);
      const gapAt = deleted ? seen?.gapAt : undefined;
      candidates.push({
        id,
        turns: deleted ? (seen?.turns ?? []) : store.reviewTurns(id),
        ...(name === undefined ? {} : { name }),
        deleted,
        // `gapAt` is this window's clock, `lo` the server's: a margin (review 2 of #323, Nit 2).
        gap: gapAt !== undefined && gapAt >= lo - TASK_START_SLACK_MS && gapAt <= hi,
      });
    };
    const listed = new Set<string>();
    for (const { id } of store.descendants?.(rootID) ?? []) {
      listed.add(id);
      add(id, false);
    }
    // Kept ones the store's tree does not reach: deleted, or still there below a parent deleted
    // first (the deletes of a tree come in no fixed order; review 1 of #323, N4).
    for (const [id, seen] of this.subtree.get(rootID) ?? []) {
      if (!listed.has(id)) add(id, store.session(id) === undefined, seen);
    }
    const found: { at: number; deleted: boolean; source: TaskSource }[] = [];
    /**
     * Sessions, and their files: each path once, kept up to `MAX_VIEW_CHANGES`, and `more`; how many
     * sessions changed each path kept (`per`, #334, R2-N6).
     */
    interface Tally {
      sessions: number;
      files: number;
      paths: Set<string>;
      per: Map<string, number>;
    }
    const tally = (): Tally => ({ sessions: 0, files: 0, paths: new Set(), per: new Map() });
    const count = (into: Tally, paths: readonly string[], more: number) => {
      into.sessions++;
      into.files += more;
      for (const path of new Set(paths)) {
        const per = into.per.get(path);
        if (per !== undefined) {
          into.per.set(path, per + 1);
          continue;
        }
        into.files++;
        if (into.paths.size < MAX_VIEW_CHANGES) {
          into.paths.add(path);
          into.per.set(path, 1);
        }
      }
    };
    const orphans = tally();
    // #331: what a commit can make sources of (live, past the cap), and what it cannot.
    const beyond: TaskSource[] = [];
    const rest = tally();
    const orphan = (paths: Iterable<string>, more: number, source?: TaskSource) => {
      const list = [...paths];
      count(orphans, list, more);
      if (source !== undefined && beyond.length < MAX_TASK_SUBAGENTS) beyond.push(source);
      else count(rest, list, more);
    };
    for (const candidate of candidates) {
      const { id } = candidate;
      const turns = candidate.turns.filter((turn) => turn.at >= lo && turn.at <= hi);
      const { gap } = candidate;
      if (!gap && !turns.some(namesFiles)) continue;
      const user = turns.filter((turn) => turn.synthetic !== true && !isUnnamed(turn.id));
      const first = user[0];
      const last = user.at(-1);
      const more = turns.reduce((sum, turn) => sum + turn.more, 0);
      if (!first || !last) {
        // A gap alone names no file: one counts, so that the task waits (over-mark). So does what
        // a subagent gone with a resync may have changed unseen (#323, M1).
        const named = more > 0 || turns.some((turn) => turn.paths.size > 0);
        orphan(
          turns.flatMap((turn) => [...turn.paths]),
          more + (gap || !named ? 1 : 0),
        );
        continue;
      }
      // Its result turns after the last user turn, and any unnamed turn: no diff of it names them.
      const after = laterAfter(turns.slice(turns.indexOf(last) + 1));
      for (const turn of turns) {
        if (!isUnnamed(turn.id)) continue;
        if (turn.more > 0) after.laterUnknown = true;
        for (const path of turn.paths) {
          if (after.unlisted.size < MAX_VIEW_CHANGES) after.unlisted.add(path);
          if (after.later.size < MAX_INDEXED_PATHS) after.later.add(path);
          else after.laterUnknown = true;
        }
      }
      const paths = new Set<string>();
      let cut = gap || more > 0 || turns.some((turn) => turn.gapAfter === true);
      for (const turn of turns) {
        for (const path of turn.paths) {
          if (paths.has(path)) continue;
          if (paths.size >= MAX_VIEW_CHANGES) {
            cut = true;
            break;
          }
          paths.add(path);
        }
      }
      const source: TaskSource = {
        sessionID: id,
        from: first.id,
        key: rangeKey(first.id, last.id === first.id ? undefined : last.id),
        unlisted: after.unlisted,
        paths,
      };
      if (last.id !== first.id) source.to = last.id;
      if (cut) source.unknown = true;
      const again = after.laterUnknown ? true : normalAgain(after.later);
      if (again !== undefined) source.again = again;
      if (candidate.name !== undefined && candidate.name !== '') source.name = candidate.name;
      found.push({ at: first.at, deleted: candidate.deleted, source });
    }
    // #334 (review 1 of #323, N6 and N1): a `subagent` call of the root in the task whose child
    // this window never saw, or lost: deleted before the task end, its files not known.
    const unseen = this.unseenCalls(rootID, lo, hi, listed, calls, check);
    found.push(...unseen.found);
    // #341: a live child past the store's session list is no deleted source: its files are not
    // known, one each, as a descendant that is no source (review 2 of #340, Nit 4). What the
    // backstop could not read (steps past the cap, histories or depths past the check's) is one
    // more of those, with a file each.
    for (let i = 0; i < unseen.live; i++) orphan([], 1);
    if (unseen.unknown > 0) orphan([], unseen.unknown);
    const byStart = (a: (typeof found)[number], b: (typeof found)[number]) =>
      a.at - b.at || (a.source.sessionID < b.source.sessionID ? -1 : 1);
    // The cap's slots go to the live ones first (review 1 of #323, N3), then by start.
    const ranked = [...found].sort(
      (a, b) => Number(a.deleted) - Number(b.deleted) || byStart(a, b),
    );
    const kept = new Set(ranked.slice(0, MAX_TASK_SUBAGENTS));
    const sources = found
      .filter((one) => kept.has(one))
      .sort(byStart)
      .map((one) => one.source);
    // Past the cap: their paths still get rows (Accept and Open file).
    for (const { source, deleted } of ranked.slice(MAX_TASK_SUBAGENTS)) {
      orphan(source.paths, source.unknown === true ? 1 : 0, deleted ? undefined : source);
    }
    // Deleted ones folded past what is kept (N2): counted, no rows; only in a window that holds
    // the latest of them (review 2 of #323, Major 1; the margin for the two clocks, Nit 2).
    const lost = this.lost.get(rootID);
    if (lost && Math.max(lost.latest, lost.gapAt ?? -Infinity) >= lo - TASK_START_SLACK_MS) {
      for (const into of [orphans, rest]) {
        into.sessions += lost.sessions;
        into.files += lost.files;
      }
    }
    for (const source of sources) this.sourceRoots.set(source.sessionID, rootID);
    if (orphans.sessions === 0) return { sources, unseen: unseen.found.length };
    const others: Others = {
      paths: orphans.paths,
      sessions: orphans.sessions,
      files: Math.max(orphans.files, orphans.paths.size),
    };
    if (orphans.per.size > 0) others.counts = orphans.per;
    if (beyond.length > 0) others.sources = beyond;
    if (rest.sessions > 0) {
      others.rest = {
        sessions: rest.sessions,
        files: Math.max(rest.files, rest.paths.size),
        paths: rest.paths,
      };
    }
    return { sources, others, unseen: unseen.found.length };
  }

  /**
   * The backstop of a task end for subagents deleted before it (#334; review 1 of #323, N6 and N1):
   * each `subagent` call of the root in the task (the root keeps its call part with
   * `metadata.sessionID` after the child's delete, P6) whose child is neither in the store, nor kept
   * (`subtree`), nor let go by this window after its delete (`released`): a reload between its
   * delete and the task end lost what was kept of it, or it came and went where no change showed
   * it (the stream was down, a history load's batch). It is a deleted source whose files are not
   * known (`unknown`: one file until Accept all), named by the call's agent, keyed by the message
   * that holds the call. The calls are those of the root's assistant messages from the task's first
   * user turn up to the next user turn after its last one (`calls`, by message ID: IDs ascend;
   * review 1 of #340, B1: the index does not hold the steps of a call made before a reload or
   * during an outage). Without names yet (a task end that waits for them), the steps of its turns in
   * the index; the record, once they have names, reads by ID. Only as far as the store holds the
   * root's messages (its chat editor is open, and only the pages it loaded); each child once.
   */
  private unseenCalls(
    rootID: string,
    lo: number,
    hi: number,
    listed: ReadonlySet<string>,
    calls?: CallRange,
    check?: CallCheck,
  ): {
    found: { at: number; deleted: boolean; source: TaskSource }[];
    live: number;
    unknown: number;
  } {
    const { store } = this.deps;
    const messages = store.messages(rootID);
    let holds: (message: Message) => number | undefined;
    // #341: what the backstop could not read, one file each (over-mark).
    let unknown = check?.unknown ?? 0;
    if (calls) {
      // The next user turn after the task's last one: a message steered into a running turn
      // ("Send queue now") is a user message, but no turn (review 2 of #340, M1). The history's
      // turns as the index starts them (`turnsOf`).
      const starts = new Set(store.reviewTurns(rootID).map((turn) => turn.id));
      const next = turnsOf(messages, starts).find(
        (turn) => turn.synthetic !== true && isBefore(calls.last, turn.id),
      );
      holds = (message) =>
        !isBefore(message.id, calls.from) && (next === undefined || isBefore(message.id, next.id))
          ? message.time.created
          : undefined;
    } else {
      const steps = new Map<string, number>();
      let capped = false;
      for (const turn of store.reviewTurns(rootID)) {
        if (turn.at < lo || turn.at > hi) continue;
        for (const step of turn.steps) steps.set(step, turn.at);
        // #341: a turn at the cap of its steps may have had more, whose calls are not read: one
        // file (the record, once the turns have names, reads by ID).
        capped ||= turn.steps.size >= MAX_INDEXED_STEPS;
      }
      if (capped) unknown++;
      holds = (message) => steps.get(message.id);
    }
    const kept = this.subtree.get(rootID);
    const released = this.released.get(rootID);
    const found: { at: number; deleted: boolean; source: TaskSource }[] = [];
    const named = new Set<string>();
    let live = 0;
    /** A child this window neither has, nor kept, nor let go (nor took already). */
    const unseen = (child: string | undefined): child is string =>
      child !== undefined &&
      child !== '' &&
      child !== rootID &&
      !named.has(child) &&
      !listed.has(child) &&
      store.session(child) === undefined &&
      kept?.has(child) !== true &&
      released?.has(child) !== true;
    const take = (child: string | undefined, at: number, from: string, name?: string) => {
      if (!unseen(child)) return;
      named.add(child);
      // #341 (review 2 of #340, Nit 4): OpenCode still has it, past the store's session list.
      if (check?.live.has(child) === true) {
        live++;
        return;
      }
      const source: TaskSource = {
        sessionID: child,
        from,
        key: rangeKey(from),
        unlisted: NO_PATHS,
        paths: NO_PATHS,
        unknown: true,
      };
      // Raw, as every source's name (review 1 of #340, Nit 4): escaped and cut where shown.
      if (name !== undefined) source.name = name;
      found.push({ at, deleted: true, source });
    };
    for (const message of messages) {
      if (message.kind !== 'assistant') continue;
      const at = holds(message);
      if (at === undefined) continue;
      for (const part of message.parts) {
        if (part.kind === 'tool') take(subagentChild(part), at, message.id, callAgent(part.input));
      }
    }
    // #341: the calls the check found: in the root's messages it read past the store's, and in
    // its descendants' (a deleted grandchild).
    for (const [child, call] of check?.calls ?? []) take(child, call.at, call.from, call.name);
    // #348 (review 1 of #346, M3): without a record to start from, the calls before the task's
    // start as its time puts it, and the unseen steps of live descendants there, may be of an
    // earlier task: one file for all of them, not a "(deleted)" source each (over-mark).
    let earlier = check?.earlierSteps === true;
    for (const child of check?.earlier.keys() ?? []) {
      if (earlier) break;
      earlier = unseen(child) && check?.live.has(child) !== true;
    }
    if (earlier) unknown++;
    // #348 (review 1 of #346, M1): a record written while the check runs lists none of them: the
    // check may find them live, or of an earlier task. Its one file for what the check has not read
    // stands for them until the record that settles it, which lists them.
    if (check?.provisional !== undefined) {
      check.provisional.subagents = unknown === 0 ? 1 : 0;
      return { found: [], live: 0, unknown: unknown + 1 };
    }
    if (found.length > 0 || live > 0 || unknown > 0) {
      this.deps.log.debug(
        `A task of session ${rootID} ended with ${String(found.length)} subagent calls whose sessions are gone and were not seen, ${String(live)} past the session list, ${String(unknown)} parts not read`,
      );
    }
    return { found, live, unknown };
  }

  /**
   * Whether a task end of a task that started at `lo` (the index's first turn of it) or with
   * `taskStart` (the detector's) may have missed a subagent (#341): a resync came after one of its
   * turns (`gapAfter`), or this window did not see the task begin (`seenStart` null: it worked at
   * the detector's first look, or since a resync), or saw it begin by the time it started or a
   * resync came (`blindAt`). Both times are this window's clock (#348, review 1 of #346, N4): a
   * server clock ahead of this window's hides no task. Without `seenStart` (a caller without the
   * detector), the task's start by the server's clock against `blindAt`, with a margin. Otherwise
   * this window saw every session of the task come, and each one's delete.
   */
  private blindFor(
    lo: number,
    taskStart: number,
    turns: readonly IndexedTurn[],
    seenStart?: number | null,
  ): boolean {
    if (turns.some((turn) => turn.gapAfter === true)) return true;
    if (seenStart !== undefined) return seenStart === null || seenStart <= this.blindAt;
    const start = taskStart > 0 ? Math.min(lo, taskStart) : lo;
    return this.blindAt >= start - TASK_START_SLACK_MS;
  }

  /**
   * Starts a check of the root's calls (`checkCalls`); the root's records wait for it (#341), at most
   * `CHECK_TIMEOUT_MS` (review 1 of #346, M1): a check that fails or runs out of time counts one file.
   * Meanwhile the task end's record is written at once, and settled once the check is done (#348).
   */
  private startCheck(rootID: string, task: CheckedTask, blind: boolean): void {
    let check = this.checks.get(rootID);
    if (!check) {
      check = newCheck();
      this.checks.set(rootID, check);
    }
    check.running++;
    const into = check;
    // This run's findings, joined into the root's only when it ends in time (review 1 of #346, M1).
    const run = newCheck();
    let settled = false;
    const settle = (found: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.checkTimers.delete(timer);
      if (found) {
        for (const [child, call] of run.calls) {
          if (!into.calls.has(child)) into.calls.set(child, call);
        }
        for (const [child, call] of run.earlier) {
          if (!into.earlier.has(child)) into.earlier.set(child, call);
        }
        for (const child of run.live) into.live.add(child);
        into.unknown = plus(into.unknown, run.unknown);
        if (run.earlierSteps === true) into.earlierSteps = true;
      } else {
        // Not read in time, or not at all: one file (over-mark), and the record is written.
        run.stopped = true;
        into.unknown = plus(into.unknown, 1);
      }
      into.running--;
      if (!this.disposed && this.checks.get(rootID) === into) this.retry(rootID);
    };
    const timer = setTimeout(() => {
      this.deps.log.warn(
        `The check of the subagent calls of a task of session ${rootID} took too long: counted as not read`,
      );
      settle(false);
    }, CHECK_TIMEOUT_MS);
    this.checkTimers.add(timer);
    void this.checkCalls(rootID, task, blind, run).then(
      () => settle(true),
      (error: unknown) => {
        this.deps.log.warn(
          `Could not check the subagent calls of a task of session ${rootID}: ${error instanceof Error ? error.message : String(error)}`,
        );
        settle(false);
      },
    );
  }

  /**
   * #348 (review 1 of #346, M1): the record of a task end whose check runs, written at once with
   * one file more (unknown) for what the check has not read yet, and with what checks of the root
   * found so far: a reload or a close during the check keeps an over-mark instead of no record
   * (v0.5.0 keeps the counts and the mark as keys it does not read, and shows nothing for them, as
   * for every count). The record once the check is done settles it (`retry`).
   */
  private provisional(rootID: string, task: PendingTask): void {
    if (task.provisional !== undefined) return;
    const found = this.checks.get(rootID) ?? newCheck();
    this.record(rootID, task, false, { ...found, provisional: {} }, true);
  }

  /**
   * The check of a task end that may have missed a subagent (#341, plan of #341; `blindFor`), or
   * whose calls name a child the store lacks while its session list is cut (`MAX_SESSIONS`):
   * - The root's messages of the task: from the first user turn after the last user turn of the
   *   root's previous recorded task (`BOUND_MARGIN_MS`) to the end. From the store where it holds
   *   them (its chat editor open, the pages loaded reach back that far), else read from OpenCode
   *   (`SummaryDeps.history`), at most `MAX_CALL_PAGES` pages: a chat editor that is closed, a
   *   history loaded in part, the turns of the task before a reload.
   * - Without such a record, or past what the read reached (#348, review 1 of #346, M3): the whole
   *   history read, but the task from the user turn that ran when it started by its time (the
   *   server's, as the messages'). What came before may be of an earlier task: its calls (and the
   *   descendants' before then, `since`) count one file together (`CallCheck.earlier`), not a
   *   "(deleted)" source each. A whole read is the one that shows no call came before.
   * - The messages since the task's first message of each descendant the store has, down to
   *   `MAX_CALL_DEPTH` (the store's depth, #348 N3), that worked since then (`activeSince`; without
   *   a record, all of them, read whole), the shallow ones first, at most `MAX_CALL_SESSIONS`:
   *   their calls name a subagent of theirs deleted unseen (a grandchild). Also the live ones kept
   *   below a parent deleted first, which the store's tree does not reach (#348 N7).
   * - A live descendant's steps there that no index turn holds and that may have changed files
   *   (#348, the pre-existing case of review 1 of #346): it worked while this window was blind, and
   *   no turn of it names them; one file each.
   * - What it cannot read counts one file each (unknown): a history read no further (the page cap,
   *   a failed read, no connection), the descendants past the cap and past the depth, and each
   *   descendant gone since the root's last task end that was there when this window may have
   *   missed sessions (`blindGone`: its calls are gone with it).
   * - A child the store lacks while its session list is cut is looked at directly
   *   (`SummaryDeps.sessionExists`, at most `MAX_CALL_SESSIONS`): one OpenCode still has is live.
   * A task end that cannot have missed a subagent (not `blind`) reads only the store's messages of
   * the root, for the looks. The record filters the children as the backstop does (`unseenCalls`).
   */
  private async checkCalls(
    rootID: string,
    task: CheckedTask,
    blind: boolean,
    into: CallCheck,
  ): Promise<void> {
    const { store } = this.deps;
    const start = task.taskStart > 0 ? Math.min(task.lo, task.taskStart) : task.lo;
    // The root's previous task: the last user turn of the latest record written at least
    // `BOUND_MARGIN_MS` before this task end and before this window may have missed something of
    // it (review 1 of #355, M2), before its first named user turn (#348, N4: this window's clock
    // against the records', no server time).
    let bound: string | undefined;
    let boundAt = -Infinity;
    for (const one of this.tasksOf(rootID)) {
      const last = one.to ?? one.from;
      if (one.at > task.before - BOUND_MARGIN_MS || one.at < boundAt) continue;
      if (task.firstUser !== undefined && !isBefore(last, task.firstUser)) continue;
      boundAt = one.at;
      bound = last;
    }
    const after = bound;
    const root = blind
      ? await this.historyOf(
          rootID,
          (message) => after !== undefined && !isBefore(after, message.id),
        )
      : { messages: store.messages(rootID), complete: true };
    if (!root.complete) into.unknown = plus(into.unknown, 1);
    // From the first user turn after the bound, as the index starts turns (a steered message
    // starts none, review 2 of #340, M1).
    const starts = new Set(store.reviewTurns(rootID).map((turn) => turn.id));
    const userTurns = turnsOf(root.messages, starts).filter((turn) => turn.synthetic !== true);
    const exact =
      after === undefined ? undefined : userTurns.find((turn) => isBefore(after, turn.id));
    // #348 (M3): else the user turn that ran when the task started (the server's clock, as its
    // start), or the first message read.
    const estimated = exact === undefined;
    const first =
      (exact ?? userTurns.findLast((turn) => turn.at <= start + TASK_START_SLACK_MS))?.id ??
      root.messages[0]?.id;
    type Call = { child: string; at: number; from: string; name?: string };
    const found: Call[] = [];
    const early: Call[] = [];
    /** `where`: whether a message is of the task, before it (and maybe of an earlier task), or neither. */
    const callsIn = (
      messages: readonly Message[],
      where: (message: Message) => 'task' | 'earlier' | undefined,
    ) => {
      for (const message of messages) {
        if (message.kind !== 'assistant') continue;
        const into = where(message) === 'task' ? found : where(message) === 'earlier' ? early : [];
        for (const part of message.parts) {
          if (part.kind !== 'tool') continue;
          const child = subagentChild(part);
          if (child === undefined || child === '') continue;
          const name = callAgent(part.input);
          into.push({
            child,
            at: message.time.created,
            from: message.id,
            ...(name === undefined ? {} : { name }),
          });
        }
      }
    };
    if (first !== undefined) {
      callsIn(root.messages, (message) =>
        !isBefore(message.id, first) ? 'task' : estimated ? 'earlier' : undefined,
      );
    }
    // The descendants' calls since the task's first message (the server's clock). Without a record
    // to start from (#348, M3), each is read whole, and its calls before then are `earlier`.
    const firstAt = root.messages.find((message) => message.id === first)?.time.created;
    const since = Math.min(start, firstAt ?? start) - TASK_START_SLACK_MS;
    const readFrom = estimated ? -Infinity : since;
    const active: { id: string; depth: number }[] = [];
    let deep = false;
    const consider = (id: string, depth: number) => {
      const session = store.session(id);
      if (!session || !activeSince(session, readFrom)) return;
      if (depth > MAX_CALL_DEPTH) deep = true;
      else active.push({ id, depth });
    };
    if (blind) {
      const listed = new Set<string>();
      for (const one of store.descendants?.(rootID) ?? []) {
        listed.add(one.id);
        // #348 (review 1 of #346, N3): the depth the store's walk gives; else from the ancestry.
        consider(one.id, one.depth ?? Math.max(1, (store.ancestry?.(one.id).length ?? 2) - 1));
      }
      // #348 (N7): live ones kept below a parent deleted first, which the store's tree does not
      // reach: at least as deep as their chain up to that parent.
      for (const id of this.subtree.get(rootID)?.keys() ?? []) {
        if (listed.has(id) || store.session(id) === undefined) continue;
        consider(id, Math.max(2, store.ancestry?.(id).length ?? 2));
      }
    }
    if (deep) into.unknown = plus(into.unknown, 1);
    active.sort((a, b) => a.depth - b.depth || (a.id < b.id ? -1 : 1));
    if (active.length > MAX_CALL_SESSIONS) into.unknown = plus(into.unknown, 1);
    const toRead = active.slice(0, MAX_CALL_SESSIONS);
    const ofTask = (message: Message) =>
      message.time.created >= since ? 'task' : estimated ? 'earlier' : undefined;
    const readOne = async (id: string) => {
      const own = await this.historyOf(id, (message) => message.time.created < readFrom);
      if (!own.complete) into.unknown = plus(into.unknown, 1);
      callsIn(own.messages, ofTask);
      // #348 (the pre-existing case of review 1 of #346): its steps that no index turn holds, which
      // may have changed files: it worked while this window was blind.
      const seen = new Set(store.reviewTurns(id).flatMap((turn) => [...turn.steps]));
      let missed = false;
      for (const message of own.messages) {
        if (message.kind !== 'assistant' || seen.has(message.id) || !mayChange(message)) continue;
        const where = ofTask(message);
        if (where === 'task') missed = true;
        else if (where === 'earlier') into.earlierSteps = true;
      }
      if (missed) into.unknown = plus(into.unknown, 1);
    };
    // A few at a time (`MAX_SOURCE_READS`), as the reads of the subagents' sets.
    let next = 0;
    const worker = async () => {
      while (next < toRead.length && !this.disposed && into.stopped !== true) {
        const one = toRead[next++];
        if (one) await readOne(one.id);
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_SOURCE_READS, toRead.length) }, worker));
    // Gone since the root's last task end, after being there when this window may have missed
    // sessions: a subagent of theirs may have come and gone unseen, and their calls went with them.
    for (const id of blind ? (this.blindGone.get(rootID) ?? []) : []) {
      if (store.session(id) === undefined) into.unknown = plus(into.unknown, 1);
    }
    // A child the store lacks while its list is cut (review 2 of #340, Nit 4): looked at directly.
    const cut = store.sessions().length >= MAX_SESSIONS;
    let looks = 0;
    for (const call of found) {
      if (into.calls.has(call.child)) continue;
      into.calls.set(call.child, {
        at: call.at,
        from: call.from,
        ...(call.name === undefined ? {} : { name: call.name }),
      });
      const exists = this.deps.sessionExists?.bind(this.deps);
      if (!cut || exists === undefined || store.session(call.child) !== undefined) continue;
      if (looks >= MAX_CALL_SESSIONS) continue;
      looks++;
      try {
        if ((await exists(call.child)) === true) into.live.add(call.child);
      } catch {
        // Not known: counted as deleted (over-mark, with that label).
      }
    }
    for (const call of early) {
      if (into.calls.has(call.child) || into.earlier.has(call.child)) continue;
      into.earlier.set(call.child, {
        at: call.at,
        from: call.from,
        ...(call.name === undefined ? {} : { name: call.name }),
      });
    }
  }

  /**
   * A session's messages for a check (#341): the store's where its chat editor is open and they
   * reach back far enough (`reached` holds for a loaded message), else
   * read from OpenCode page by page until a page reaches back that far, there is no older one, or
   * `MAX_CALL_PAGES` (`complete` false then, and without `SummaryDeps.history` or a connection).
   * Oldest first.
   */
  private async historyOf(
    sessionID: string,
    reached: (message: Message) => boolean,
  ): Promise<{ messages: readonly Message[]; complete: boolean }> {
    const { store } = this.deps;
    const loaded = store.messages(sessionID);
    const open = store.isOpen?.(sessionID) ?? loaded.length > 0;
    // Review 1 of #346, B1: only where a loaded message proves it: a history still loading, or
    // whose load failed, has no older cursor either.
    if (open && loaded.some(reached)) {
      return { messages: loaded, complete: true };
    }
    const history = this.deps.history?.bind(this.deps);
    if (!history) return { messages: open ? loaded : [], complete: false };
    const pages: (readonly Message[])[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_CALL_PAGES && !this.disposed; page++) {
      let got: HistoryPage | undefined;
      try {
        got = await history(sessionID, cursor);
      } catch (error) {
        this.deps.log.debug(
          `Could not read the history of session ${sessionID} for the subagent calls of a task: ${error instanceof Error ? error.message : String(error)}`,
        );
        got = undefined;
      }
      if (!got) break;
      pages.unshift(got.messages);
      if (got.older === undefined || got.messages.some(reached)) {
        return { messages: pages.flat(), complete: true };
      }
      cursor = got.older;
    }
    return { messages: pages.flat(), complete: false };
  }

  /** Notes a descendant this window saw and let go after its delete (`released`, #334). */
  private release(rootID: string, id: string): void {
    let ids = this.released.get(rootID);
    if (!ids) {
      ids = new Set();
      this.released.set(rootID, ids);
    }
    ids.add(id);
  }

  /** The root of a session's tree in the store: the last of its ancestry (#303). */
  private treeRoot(sessionID: string): string {
    const { store } = this.deps;
    const chain = store.ancestry?.(sessionID);
    if (chain !== undefined) return chain.at(-1) ?? sessionID;
    let current = sessionID;
    const seen = new Set<string>();
    for (;;) {
      seen.add(current);
      const parent = store.session(current)?.parentID;
      if (parent === undefined || seen.has(parent)) return current;
      current = parent;
    }
  }

  /**
   * Keeps what this window sees of the descendant sessions `ids` (#323): OpenCode's delete takes a
   * session's data along (P6), and the store its index, before anyone hears of it. So each change
   * of a descendant keeps its index turns (the store's turn objects: a later step still adds to
   * them; a new turn comes with the next change) and its name, under its root. What happens to a
   * deleted one:
   * - Gone with a resync (`reset`): it may have changed files no change showed (the stream was
   *   down, or the events the resync ran in its batch), so it gets `gapAt` (review 1 of #323, M1).
   * - Forgotten at once if it named no file (and no gap), if its root is gone, or if every turn of
   *   it started by the root's last task end, this window's or the record's (`taken`), while no task
   *   end of the root waits for names: that task end took them, or they were in no task (N2).
   * - Past `MAX_KEPT_DELETED` deleted ones of the root, the first deleted is folded into `lost` (N2).
   * - Gone in a change that also brought a step of it whose files its kept turns lack (#334; review
   *   1 of #323, N1): a history load's batch ran a new turn, its step and the delete at once, so
   *   no change showed the new turn: it gets `gapAt` too.
   * A root that went takes along what was kept of its subagents. One let go while its root is
   * there is noted (`released`), so that the backstop of the task end does not count it (#334).
   */
  private track(
    ids: Iterable<string>,
    reset = false,
    stepped: readonly SteppedFiles[] = [],
    blind = false,
  ): void {
    const { store } = this.deps;
    for (const id of ids) {
      const session = store.session(id);
      const kept = this.subtreeRoot.get(id);
      const seen = kept === undefined ? undefined : this.subtree.get(kept)?.get(id);
      if (!session) {
        if (seen === undefined) {
          if (
            this.subtree.has(id) ||
            this.lost.has(id) ||
            this.lastEnd.has(id) ||
            this.released.has(id)
          ) {
            this.forgetRoot(id);
          }
          continue;
        }
        if (seen.gone === true) continue;
        seen.gone = true;
        // #341: its calls go with it, and a subagent of it may have come and gone unseen.
        if (seen.blind === true && store.session(seen.rootID)) {
          const ids = this.blindGone.get(seen.rootID) ?? new Set<string>();
          ids.add(id);
          this.blindGone.set(seen.rootID, ids);
        }
        if (reset || missedStep(seen, id, stepped)) seen.gapAt = this.now();
        if (
          !store.session(seen.rootID) ||
          (seen.gapAt === undefined &&
            (!seen.turns.some(namesFiles) || this.taken(seen.rootID, latestOf(seen))))
        ) {
          this.untrack(id);
          if (store.session(seen.rootID)) this.release(seen.rootID, id);
          continue;
        }
        let deleted = this.deletedOf.get(seen.rootID);
        if (!deleted) {
          deleted = new Set();
          this.deletedOf.set(seen.rootID, deleted);
        }
        deleted.add(id);
        this.capDeleted(seen.rootID);
        continue;
      }
      if (session.parentID === undefined) continue;
      // Its root as the store has it; while its parent is gone and it is not yet (the deletes of a
      // tree come in no fixed order), the root it had.
      const root = this.treeRoot(id);
      const top = root === id ? undefined : store.session(root);
      const rootID = top !== undefined && top.parentID === undefined ? root : seen?.rootID;
      if (rootID === undefined) continue;
      if (kept !== undefined && kept !== rootID) this.untrack(id);
      let tree = this.subtree.get(rootID);
      if (!tree) {
        tree = new Map();
        this.subtree.set(rootID, tree);
      }
      const name = session.agent ?? session.title;
      tree.set(id, {
        rootID,
        turns: store.reviewTurns(id),
        ...(name === undefined ? {} : { name }),
        ...(blind || seen?.blind === true ? { blind: true as const } : {}),
      });
      this.subtreeRoot.set(id, rootID);
    }
  }

  /**
   * `track` for every session of the store and every one kept (at start, after a resync): this
   * window may have missed sessions then (#341, `blind`).
   */
  private trackAll(reset = false): void {
    const ids = this.deps.store
      .sessions()
      .filter((session) => session.parentID !== undefined)
      .map((session) => session.id);
    this.track([...ids, ...this.subtreeRoot.keys()], reset, [], true);
    for (const rootID of new Set([
      ...this.subtree.keys(),
      ...this.lost.keys(),
      ...this.lastEnd.keys(),
      ...this.released.keys(),
    ])) {
      if (!this.deps.store.session(rootID)) this.forgetRoot(rootID);
    }
  }

  /** Drops what is kept of one session (#323). */
  private untrack(id: string): void {
    const rootID = this.subtreeRoot.get(id);
    if (rootID === undefined) return;
    this.subtreeRoot.delete(id);
    const tree = this.subtree.get(rootID);
    tree?.delete(id);
    if (tree?.size === 0) this.subtree.delete(rootID);
    const deleted = this.deletedOf.get(rootID);
    deleted?.delete(id);
    if (deleted?.size === 0) this.deletedOf.delete(rootID);
  }

  /** A root went: what was kept of its subagents goes with it, and its last task end (#323). */
  private forgetRoot(rootID: string): void {
    for (const id of this.subtree.get(rootID)?.keys() ?? []) this.subtreeRoot.delete(id);
    this.subtree.delete(rootID);
    this.deletedOf.delete(rootID);
    this.released.delete(rootID);
    this.blindGone.delete(rootID);
    this.checks.delete(rootID);
    this.lost.delete(rootID);
    this.lastEnd.delete(rootID);
    for (const id of this.restoredChecks.keys()) {
      if (id.startsWith(`${rootID}\u0000`)) this.restoredChecks.delete(id);
    }
    // #343 (review 1 of #342): what this window took over of the root's records.
    for (const id of this.takenOver.keys()) {
      if (id.startsWith(`${rootID}\u0000`)) this.takenOver.delete(id);
    }
    for (const id of this.carriedUnsure) {
      if (id.startsWith(`${rootID}\u0000`)) this.carriedUnsure.delete(id);
    }
    this.revertReads.delete(rootID);
    this.pathIndex = undefined;
    this.syncWatch();
  }

  /**
   * Whether a task end of the root took turns that started by `latest`, or they were in no task:
   * the root's last task end, this window's or the record's (another window's, or one before a
   * reload; review 2 of #323, Major 1), came after them, and no task end of the root waits for the
   * names of its turns. `latest` is the server's clock, the task end this window's: a margin
   * (Nit 2; when unsure, kept: over-mark).
   */
  private taken(rootID: string, latest: number): boolean {
    if (this.pending.has(rootID)) return false;
    let end = this.lastEnd.get(rootID) ?? -Infinity;
    for (const task of Object.values(this.reviewOf(rootID).tasks)) end = Math.max(end, task.at);
    return latest + TASK_START_SLACK_MS <= end;
  }

  /**
   * Past `MAX_KEPT_DELETED` deleted subagents of the root, the first ones deleted are folded into
   * `lost` (review 1 of #323, N2): their sessions, their files (paths and more of all their turns,
   * a gap one more, at least one) and their latest start, which a later task end of the root counts
   * if its window holds it, without rows (review 2, Major 1). A count of the deleted ones per root
   * keeps this O(1) per delete (Nit 3).
   */
  private capDeleted(rootID: string): void {
    const deleted = this.deletedOf.get(rootID);
    const tree = this.subtree.get(rootID);
    if (!deleted || !tree) return;
    for (const id of deleted) {
      if (deleted.size <= MAX_KEPT_DELETED) break;
      const seen = tree.get(id);
      this.untrack(id);
      // Counted in `lost` (#334: not again by the backstop).
      this.release(rootID, id);
      if (!seen) continue;
      const paths = new Set<string>();
      let more = seen.gapAt === undefined ? 0 : 1;
      for (const turn of seen.turns) {
        for (const path of turn.paths) paths.add(path);
        more += turn.more;
      }
      const lost = this.lost.get(rootID) ?? { sessions: 0, files: 0, latest: -Infinity };
      lost.sessions++;
      lost.files += Math.max(1, paths.size + more);
      lost.latest = Math.max(lost.latest, latestOf(seen));
      if (seen.gapAt !== undefined) lost.gapAt = Math.max(lost.gapAt ?? seen.gapAt, seen.gapAt);
      this.lost.set(rootID, lost);
    }
  }

  /**
   * A task end of the root took the turns of its subagents deleted before it (#323): what was kept
   * of those whose turns (and gap) all started by then goes, and so does the count of those folded
   * past the cap (it counted them, or they were in no task). Kept while another task end of the
   * root waits for the names of its turns: it takes them yet. The margin of `taken` (Nit 2).
   */
  private forgetDeleted(rootID: string, at: number): void {
    this.lastEnd.set(rootID, Math.max(this.lastEnd.get(rootID) ?? at, at));
    if (this.pending.has(rootID)) return;
    // #334: the calls of those let go were in this task end's window, or in an earlier one.
    this.released.delete(rootID);
    this.blindGone.delete(rootID);
    const lost = this.lost.get(rootID);
    if (lost && startedBy(lost.latest, lost.gapAt, at)) this.lost.delete(rootID);
    const tree = this.subtree.get(rootID);
    for (const id of this.deletedOf.get(rootID) ?? []) {
      const seen = tree?.get(id);
      if (!seen || startedBy(latestOf(seen), seen.gapAt, at)) this.untrack(id);
    }
  }

  /** How many deleted subagents are kept, and how many were folded past the cap (for tests). */
  keptDeleted(): { kept: number; folded: number } {
    let kept = 0;
    for (const tree of this.subtree.values()) {
      for (const seen of tree.values()) if (seen.gone === true) kept++;
    }
    let folded = 0;
    for (const lost of this.lost.values()) folded += lost.sessions;
    return { kept, folded };
  }

  /**
   * The subagent sources of a task: those this window saw end, else its record's. A recorded one
   * counts only if its session is a descendant of the root in the store (review 1 of #303, M4: the
   * record is not taken as it is); one the store does not have is a deleted one, a name with no
   * actions, whose paths are not known. This window's list is joined with the record's sources it
   * lacks (review 1 of #323, M3): another window may have seen a subagent this one did not, such
   * as one deleted before this window connected. At most `MAX_TASK_SUBAGENTS`, this window's
   * first; those past it count one file each until Accept all (`beyondSources`; review 2 of #323,
   * Nit 1).
   */
  private sourcesOf(rootID: string, task: { from: string; to?: string }): TaskSource[] {
    const all = this.allSourcesOf(rootID, task);
    return all.length > MAX_TASK_SUBAGENTS ? all.slice(0, MAX_TASK_SUBAGENTS) : all;
  }

  /** The record's sources the joined list leaves out past `MAX_TASK_SUBAGENTS` (Nit 1). */
  private beyondSources(rootID: string, task: { from: string; to?: string }): TaskSource[] {
    return this.allSourcesOf(rootID, task).slice(MAX_TASK_SUBAGENTS);
  }

  /**
   * Whether `narrow` is a re-key of `wide` this window can see (#339, review 2 of #344, R2-N1,
   * R2-N2): the same `from`, an earlier last turn, and the wide range's last turn gone: from this
   * window's index of the subagent while it still has `from`, else by its read (`unavailable`). So
   * a task end of another window that saw fewer turns (its index had a gap) is no re-key here.
   */
  private rekeyShows(
    sessionID: string,
    wide: { from: string; to?: string },
    narrow: { from: string; to?: string },
  ): boolean {
    if (wide.from !== narrow.from) return false;
    const last = wide.to ?? wide.from;
    if (!isBefore(narrow.to ?? narrow.from, last)) return false;
    const turns = this.deps.store.reviewTurns(sessionID);
    if (turns.some((turn) => turn.id === wide.from)) return !turns.some((turn) => turn.id === last);
    const read = this.deps.review.cachedChanges(sessionID, rangeKey(wide.from, wide.to));
    return read?.state === 'unavailable';
  }

  /**
   * This window's live sources take the range the record names where it is another window's re-key
   * this window can see (`rekeyShows`; #339, review 1 of #344, M1, review 2, R2-N1, R2-N2): at
   * the commit and whenever the record is read back, so its own set reads and resolves as there.
   */
  private takeOver(sources: readonly TaskSource[], recorded: readonly StoredSource[]): void {
    if (sources.length === 0 || recorded.length === 0) return;
    const entries = new Map(recorded.map((one) => [one.session, one]));
    for (const source of sources) {
      const entry = entries.get(source.sessionID);
      if (entry === undefined || !this.rekeyShows(source.sessionID, source, entry)) continue;
      this.seen.delete(`${source.sessionID}\u0000${source.key}`);
      this.reviewed.delete(`${source.sessionID}\u0000${source.key}`);
      if (entry.to === undefined) delete source.to;
      else source.to = entry.to;
      source.key = rangeKey(source.from, entry.to);
      source.unlisted = NO_PATHS;
      if (entry.again === undefined) delete source.again;
      else source.again = entry.again;
      if (this.deps.review.cachedChanges(source.sessionID, source.key) === undefined) {
        this.readSoon(source.sessionID, source.key);
      }
    }
  }

  /** `sourcesOf` without the cap. */
  private allSourcesOf(rootID: string, task: { from: string; to?: string }): TaskSource[] {
    const live = this.live.get(rootID)?.get(task.from);
    const mine = live !== undefined && live.to === task.to ? (live.subagents ?? []) : undefined;
    const stored = this.reviewOf(rootID).tasks[task.from];
    if (!stored || stored.to !== task.to || !stored.subagents) return mine ?? [];
    if (mine !== undefined) this.takeOver(mine, stored.subagents);
    const known = new Set((mine ?? []).map((source) => source.sessionID));
    const recorded = stored.subagents.flatMap((one) => {
      if (known.has(one.session)) return [];
      const alive = this.deps.store.session(one.session) !== undefined;
      if (alive) {
        if (one.session === rootID) return [];
        // #334 (review 1 of #336, pre-existing from #323): one whose parent was deleted first is
        // below no root of the store any more; it stays the source the record names.
        const top = this.treeRoot(one.session);
        if (top !== rootID && !this.orphaned(one.session, top)) return [];
        this.sourceRoots.set(one.session, rootID);
      }
      const source: TaskSource = {
        sessionID: one.session,
        from: one.from,
        key: rangeKey(one.from, one.to),
        unlisted: NO_PATHS,
        paths: NO_PATHS,
        unknown: true,
      };
      if (one.to !== undefined) source.to = one.to;
      if (one.again !== undefined) source.again = one.again;
      const session = this.deps.store.session(one.session);
      const name = session?.agent ?? session?.title;
      if (name !== undefined && name !== '') source.name = name;
      return [source];
    });
    if (mine === undefined) return recorded;
    return recorded.length === 0 ? mine : [...mine, ...recorded];
  }

  /**
   * The sources whose own states resolve the task: `sourcesOf`; of a task a commit took back, all
   * of them (#331): no result shows its rows, and this window's past the record's cap are counted
   * in the record (`LiveTask.held`), so their own chats must resolve them.
   */
  private reviewSources(rootID: string, task: TaskRecord): TaskSource[] {
    return task.dropped === true ? this.allSourcesOf(rootID, task) : this.sourcesOf(rootID, task);
  }

  /**
   * Whether a session of the store is below a session the store no longer has (`top`, the last of
   * its ancestry; #334): its parent, or one above it, was deleted first (the deletes of a tree come
   * in no fixed order, P7). Such a session belongs to no root of the store, so no other root's
   * record can claim it either.
   */
  private orphaned(sessionID: string, top: string): boolean {
    return top !== sessionID && this.deps.store.session(top) === undefined;
  }

  /**
   * The root of a session: the last of its ancestry, or the root its task took it under (also of a
   * session whose ancestor was deleted first, #334).
   */
  private rootOf(sessionID: string): string | undefined {
    const chain = this.deps.store.ancestry?.(sessionID);
    const root = chain !== undefined && chain.length > 1 ? chain.at(-1) : undefined;
    if (root !== undefined && this.orphaned(sessionID, root)) {
      return this.sourceRoots.get(sessionID) ?? root;
    }
    return root ?? this.sourceRoots.get(sessionID);
  }

  /**
   * The tasks of the root of `sessionID` that took a turn of it, with the source: a subagent's
   * set is known only so (#303). Of a task a commit took back, every source (#331).
   */
  private sourceTasks(
    sessionID: string,
  ): { rootID: string; task: TaskRecord; source: TaskSource }[] {
    const rootID = this.rootOf(sessionID);
    if (rootID === undefined || rootID === sessionID) return [];
    const found: { rootID: string; task: TaskRecord; source: TaskSource }[] = [];
    for (const task of this.tasksOf(rootID)) {
      // A record that only says `dropped` names up to `MAX_DROPPED_SOURCES` too (#337; review 2 of
      // #336, R2-N3): each is known, and a Discard in its own chat offers no restore.
      const all =
        task.droppedClaim === true
          ? this.allSourcesOf(rootID, task)
          : this.reviewSources(rootID, task);
      for (const source of all) {
        if (source.sessionID === sessionID) found.push({ rootID, task, source });
      }
    }
    return found;
  }

  /** The source of the task `key` of the root whose session is `childID` (#303), if it has one. */
  sourceOf(
    rootID: string,
    key: string,
    childID: string,
  ): { sessionID: string; key: string } | undefined {
    const task = this.taskOf(rootID, key);
    const source = task
      ? this.sourcesOf(rootID, task).find((one) => one.sessionID === childID)
      : undefined;
    return source && this.deps.store.session(source.sessionID)
      ? { sessionID: source.sessionID, key: source.key }
      : undefined;
  }

  /** The task this window saw end, if it is `task` (same `to`). */
  private liveOf(rootID: string, task: { from: string; to?: string }): LiveTask | undefined {
    const live = this.live.get(rootID)?.get(task.from);
    return live !== undefined && live.to === task.to ? live : undefined;
  }

  /**
   * A revert took the task's root turns back (#322): staged (its first turn), or committed
   * (`dropped`). Its subagents' changes stay.
   */
  private back(rootID: string, task: TaskRecord): boolean {
    return task.dropped === true || this.reverted(rootID, task.from);
  }

  /**
   * The subagents' changes of a task a revert took back that are no longer in their files (#332,
   * `outKey`): of a staged revert, what the check for its boundary found so far; of a commit
   * (`dropped`), what the check found before it, in this window. None otherwise.
   */
  private restoredOf(rootID: string, task: TaskRecord): ReadonlySet<string> | undefined {
    if (task.dropped === true) return this.liveOf(rootID, task)?.restored;
    const revert = this.deps.store.session(rootID)?.revert;
    if (revert === undefined || isBefore(task.from, revert.messageID)) return undefined;
    const check = this.restoredChecks.get(`${rootID}\u0000${task.from}`);
    return check?.boundary === revert.messageID && check.snapshot === revert.snapshot
      ? check.out
      : undefined;
  }

  /**
   * Checks the subagents' changes of a task a staged revert took back against their files (#332,
   * M6 of review 1 of #322): a change of a path the root's set lists may be one the revert
   * restored (the root's step named the file: a subagent's write during it, P8, or after it), and
   * then it is no longer to review. Only the sets the cache holds, read to the end (`final`; no set
   * is read for it, the check reads their whole-file patches and the files), while no session of the
   * tree works (one may still write), each change once per stage
   * (boundary and snapshot: staging again from the same snapshot restores the same files), at most
   * `MAX_RESTORED_CHECKS`; then the rows and the flag look again.
   * `SummaryActions.outOfFile` decides from the file now (over-mark, never under-mark).
   */
  private checkRestored(rootID: string, task: TaskRecord): void {
    const outOfFile = this.deps.actions?.outOfFile?.bind(this.deps.actions);
    if (!outOfFile || task.dropped === true) return;
    const revert = this.deps.store.session(rootID)?.revert;
    if (revert === undefined || isBefore(task.from, revert.messageID)) return;
    const boundary = revert.messageID;
    const id = `${rootID}\u0000${task.from}`;
    let check = this.restoredChecks.get(id);
    // A new stage (another boundary, or another snapshot after Undo revert) is checked anew.
    if (check?.boundary !== boundary || check.snapshot !== revert.snapshot) {
      check = { boundary, checked: new Set(), out: new Set() };
      if (revert.snapshot !== undefined) check.snapshot = revert.snapshot;
      this.restoredChecks.set(id, check);
    }
    // A session of the tree that works may still write: checked once the tree is idle.
    if (check.running || this.deps.treeBusy?.(rootID) === true) return;
    const key = rangeKey(task.from, task.to);
    const root = this.deps.review.cachedChanges(rootID, key);
    // Without snapshots the revert restores nothing (P5); a turn that may still change is not
    // checked yet.
    if (!root || root.reading || root.state !== 'ready' || !root.final) return;
    const rootPaths = new Set(root.changes.map((change) => change.path));
    // #339 (review 1 of #338, N4): at most `MAX_REVERT_CHECKS` reads per stage over the root's tasks.
    const stage = `${boundary}\u0000${revert.snapshot ?? ''}`;
    let reads = this.revertReads.get(rootID);
    if (reads?.stage !== stage) {
      reads = { stage, reads: 0 };
      this.revertReads.set(rootID, reads);
    }
    const refs: RowRef[] = [];
    for (const source of this.sourcesOf(rootID, task)) {
      if (!this.deps.store.session(source.sessionID)) continue;
      const own = this.deps.review.cachedChanges(source.sessionID, source.key);
      if (!own || own.reading || own.state !== 'ready' || !own.final) continue;
      for (const change of own.changes) {
        if (check.checked.size + refs.length >= MAX_RESTORED_CHECKS) break;
        if (reads.reads + refs.length >= MAX_REVERT_CHECKS) break;
        if (!rootPaths.has(change.path)) continue;
        if (check.checked.has(outKey(source.sessionID, source.key, change.path))) continue;
        refs.push({ session: source.sessionID, turn: source.key, path: change.path });
      }
    }
    if (refs.length === 0) return;
    reads.reads += refs.length;
    const keys = refs.map((ref) => outKey(ref.session ?? rootID, ref.turn, ref.path));
    for (const one of keys) check.checked.add(one);
    this.pathIndex = undefined;
    check.running = true;
    // #339 (review 2 of #338, Nit 1): a write by any tool to a checked file is heard from now on.
    this.syncWatch();
    const done = check;
    void outOfFile(rootID, key, refs)
      .then((found) => {
        keys.forEach((one, i) => {
          // A file that changed while it was read is checked again (`fileChanged`).
          if (found[i] === true && done.checked.has(one)) done.out.add(one);
        });
      })
      .catch((error: unknown) => {
        this.deps.log.warn(
          `Could not check the files of a reverted task of session ${rootID}: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        delete done.running;
        this.syncWatch();
        if (this.disposed || this.restoredChecks.get(id) !== done) return;
        this.deps.log.debug(
          `Reverted task of session ${rootID}: ${String(done.out.size)} of ${String(done.checked.size)} subagents' changes no longer in their files`,
        );
        this.refresh(rootID);
        this.emit(rootID, key);
      });
  }

  /**
   * A file changed on disk while a revert is staged (review 1 of #338, N2): a save in VS Code,
   * `filesystem.changed` of a file OpenCode watches, or a write, create or delete the watch of the
   * workspace's files heard (`SummaryDeps.watchFiles`; #339, review 2 of #338, Nit 1: another tool,
   * such as `git stash pop`, on a file no editor has open); `file` is absolute. The subagents'
   * changes of its path that a check found out of their files (or is reading) are checked again at
   * the next look: the change may be back (a user's Undo, `git stash pop`), and until then it counts
   * (over-mark). Matched by the end of the path, or of a folder above it (a folder deleted, moved
   * back or checked out; review 1 of #344, N4), which may take in a file of the same relative
   * path elsewhere (a check more, never less); the root session's folder, or one above it, checks
   * all of that root again; without case on Windows and macOS (review 2 of #344, R2-N3). Not
   * after a commit: what it kept stays.
   */
  fileChanged(file: string): void {
    if (this.disposed || this.restoredChecks.size === 0) return;
    // #339 (review 2 of #344, R2-N3): without case where the file system ignores it.
    const name = this.pathKeyOf(file).replace(/\/+$/, '');
    // #339 (review 1 of #344, N5): by path, each tail of the name once (its depth, not the checks).
    const index = this.pathIndexOf();
    const roots = new Map<string, Set<string>>();
    const hit = (id: string, key: string) => {
      const check = this.restoredChecks.get(id);
      if (check?.checked.delete(key) !== true) return;
      check.out.delete(key);
      const split = id.indexOf('\u0000');
      const rootID = id.slice(0, split);
      const froms = roots.get(rootID) ?? new Set<string>();
      froms.add(id.slice(split + 1));
      roots.set(rootID, froms);
    };
    const tails = [name];
    for (let at = name.indexOf('/'); at >= 0; at = name.indexOf('/', at + 1)) {
      tails.push(name.slice(at + 1));
    }
    for (const tail of tails) {
      for (const { id, key } of index.get(tail) ?? []) hit(id, key);
    }
    // #339 (review 2 of #344, R2-N3): the root session's folder itself, or one above it (restored
    // or checked out as a whole): every check of that root, as its paths are below it.
    for (const [id, check] of this.restoredChecks) {
      if (check.checked.size === 0) continue;
      const directory = this.deps.store.session(id.slice(0, id.indexOf('\u0000')))?.directory;
      if (directory === undefined || directory === '') continue;
      const folder = this.pathKeyOf(directory).replace(/\/+$/, '');
      if (folder !== name && !folder.startsWith(`${name}/`)) continue;
      for (const key of [...check.checked]) hit(id, key);
    }
    if (roots.size === 0) return;
    this.syncWatch();
    for (const [rootID, froms] of roots) {
      this.deps.log.debug(`A file of a reverted task of session ${rootID} changed: checked again`);
      this.refresh(rootID);
      for (const task of this.tasksOf(rootID)) {
        if (froms.has(task.from)) this.emit(rootID, rangeKey(task.from, task.to));
      }
    }
  }

  /**
   * A path as the checks compare it (#339, review 2 of #344, R2-N3): `/` for `\`, and lower case on
   * Windows and macOS, whose file systems usually ignore case (as `OpenEditors` compares paths).
   */
  private pathKeyOf(path: string): string {
    const normal = path.replaceAll('\\', '/');
    const platform = this.deps.platform ?? process.platform;
    return platform === 'win32' || platform === 'darwin' ? normal.toLowerCase() : normal;
  }

  /**
   * The checked changes (`Restored.checked`) by their path and by each folder above it (#339,
   * review 1 of #344, N4 and N5): an event of a folder (deleted, moved back, checked out) checks
   * the changes below it again. Built anew once a check adds changes; a change gone since is left
   * out where it is hit.
   */
  private pathIndexOf(): Map<string, { id: string; key: string }[]> {
    if (this.pathIndex !== undefined) return this.pathIndex;
    const index = new Map<string, { id: string; key: string }[]>();
    for (const [id, check] of this.restoredChecks) {
      for (const key of check.checked) {
        const path = this.pathKeyOf(key.slice(key.lastIndexOf('\u0000') + 1));
        for (let end = path.length; end > 0; end = path.lastIndexOf('/', end - 1)) {
          const head = path.slice(0, end);
          if (head === '') break;
          const list = index.get(head) ?? [];
          list.push({ id, key });
          index.set(head, list);
        }
      }
    }
    this.pathIndex = index;
    return index;
  }

  /**
   * A revert staged, undone or committed in a session below a root (review 2 of #338, M1): OpenCode
   * writes that session's files back, which may put a subagent's lines into a file a check of the
   * root's staged revert found them out of, and no file event need come (the file is not open). So
   * every check of that root starts over: its changes count until the next look checks them again
   * (over-mark). The root's own revert is the checks' identity (`checkRestored`); a reset of the
   * store starts every check over.
   */
  private revertsChanged(change: StoreChange): void {
    if (this.disposed) return;
    const roots = new Set<string>();
    const ids = change.reset ? [...this.reverts.keys(), ...change.sessionIDs] : change.sessionIDs;
    for (const id of ids) {
      const revert = this.deps.store.session(id)?.revert;
      const now = revert === undefined ? '' : `${revert.messageID}\u0000${revert.snapshot ?? ''}`;
      const was = this.reverts.get(id) ?? '';
      if (now === '') this.reverts.delete(id);
      else this.reverts.set(id, now);
      if (now === was) continue;
      const rootID = this.rootOf(id);
      if (rootID !== undefined && rootID !== id) roots.add(rootID);
    }
    if (change.reset) {
      for (const id of this.restoredChecks.keys()) roots.add(id.slice(0, id.indexOf('\u0000')));
    }
    for (const rootID of roots) this.checkAgain(rootID);
    // The root's own revert undone or staged anew leaves its checks behind: no watch for them.
    this.syncWatch();
  }

  /** Every check of the root's staged revert starts over (review 2 of #338, M1). */
  private checkAgain(rootID: string): void {
    const prefix = `${rootID}\u0000`;
    const froms = new Set<string>();
    for (const [id, check] of this.restoredChecks) {
      if (!id.startsWith(prefix) || check.checked.size === 0) continue;
      // A read that runs finds its keys gone: what it found does not count.
      check.checked.clear();
      check.out.clear();
      froms.add(id.slice(prefix.length));
    }
    if (froms.size === 0) return;
    this.deps.log.debug(`A revert below session ${rootID} changed files: checked again`);
    this.refresh(rootID);
    for (const task of this.tasksOf(rootID)) {
      if (froms.has(task.from)) this.emit(rootID, rangeKey(task.from, task.to));
    }
  }

  /**
   * Starts the watch of the workspace's files while a check of a root's staged revert (the one the
   * root has now) holds changes, and ends it once none does (#339, review 2 of #338, Nit 1): a
   * write by another tool to a file no editor has open is heard (`fileChanged`). Until it starts no
   * check has read a file, so no write can be missed that the next check would not read.
   */
  private syncWatch(): void {
    let want = false;
    if (!this.disposed) {
      for (const [id, check] of this.restoredChecks) {
        if (check.checked.size === 0 && check.running !== true) continue;
        const revert = this.deps.store.session(id.slice(0, id.indexOf('\u0000')))?.revert;
        if (revert?.messageID !== check.boundary || revert.snapshot !== check.snapshot) continue;
        want = true;
        break;
      }
    }
    if (want && this.fileWatch === undefined) {
      this.fileWatch = this.deps.watchFiles?.((file) => this.fileChanged(file));
    } else if (!want && this.fileWatch !== undefined) {
      this.fileWatch.dispose();
      this.pathIndex = undefined;
      this.fileWatch = undefined;
    }
  }

  /**
   * Whether the task took in subagents' changes (#303): a source, descendants that are no source,
   * or their counts. A reverted task keeps these reviewable (#322).
   */
  private hasSubagents(rootID: string, task: TaskRecord): boolean {
    return (
      this.sourcesOf(rootID, task).length > 0 ||
      this.liveOf(rootID, task)?.others !== undefined ||
      task.moreFiles !== undefined ||
      task.moreSubagents !== undefined
    );
  }

  /**
   * The root's rows no diff lists that are subagents' changes (#322), states under the root: of
   * descendants that are no source (review 1 of #303, M2) and of subagents deleted since. This
   * window's only, as `unlisted`. A path the root's own change has too shares its state with it,
   * which the revert took back (review 1 of #322, M2): it is left out, and so, for a write
   * (`write`), is every path while the root's set is not known; otherwise it counts (over-mark).
   */
  private subagentUnlisted(rootID: string, task: TaskRecord, write: boolean): ReadonlySet<string> {
    const live = this.liveOf(rootID, task);
    if (!live) return NO_PATHS;
    const gone = (live.subagents ?? []).filter(
      (source) => !this.deps.store.session(source.sessionID),
    );
    if (gone.length === 0 && !live.others) return NO_PATHS;
    const root = this.rootPaths(rootID, task);
    if (root === undefined && write) return NO_PATHS;
    const all = new Set<string>();
    const add = (path: string) => {
      if (root === undefined || !root.has(path)) all.add(path);
    };
    for (const path of live.others?.paths ?? []) add(path);
    for (const source of gone) for (const path of source.paths) add(path);
    return all;
  }

  /**
   * Whether a task a staged revert took back has parts under the root (of `path`, or any) that a
   * write must leave out while the root's own set cannot be read (#334, review 2 of #322, N-b):
   * whether the revert restored them is not known, so the row Accept and Accept all take nothing
   * and say so instead of doing nothing without a word.
   */
  private rootUnread(rootID: string, task: TaskRecord, path?: string): boolean {
    if (task.dropped === true || this.rootPaths(rootID, task) !== undefined) return false;
    const parts = this.subagentUnlisted(rootID, task, false);
    return path === undefined ? parts.size > 0 : parts.has(path);
  }

  /** Says that an Accept took nothing as the main session's set could not be read (`rootUnread`). */
  private mainUnread(): void {
    this.deps.info?.(
      this.deps.t('The changes of the main session of this task could not be read. Try again.'),
    );
  }

  /** The task's sources whose sessions are deleted, as this window saw them (their paths are known). */
  private goneSources(rootID: string, task: TaskRecord): TaskSource[] {
    return this.sourcesOf(rootID, task).filter(
      (source) => source.paths.size > 0 && !this.deps.store.session(source.sessionID),
    );
  }

  /**
   * The paths of the task that a subagent's part under the root has, not taken by an Accept of its
   * own (#333): of a subagent deleted since, and of "N more subagents" (review 1 of #335, M1); per
   * path, also after Accept all (review 2, M1); this window's. Such a part is open while the
   * root's state of the path is not `accepted` (`underRoot`).
   */
  private openParts(rootID: string, task: TaskRecord): Set<string> {
    const parts = new Set<string>();
    for (const source of this.goneSources(rootID, task)) {
      for (const path of source.paths) if (source.accepted?.has(path) !== true) parts.add(path);
    }
    const others = this.liveOf(rootID, task)?.others;
    if (others) {
      for (const path of others.paths) if (others.taken?.has(path) !== true) parts.add(path);
    }
    return parts;
  }

  /**
   * The row Accept of a task row (#333): the parts of subagents with no change of their own here
   * that changed the path, of each one deleted since and of "N more subagents" (review 1 of #335,
   * M1), count as accepted (this window's; after a reload a deleted one counts as one file until
   * Accept all). Of a task a revert took back, only on a path the root's own change lacks (#322,
   * review 1 M2: the revert restored a file the root changed, the subagent's later write with it).
   */
  acceptParts(rootID: string, key: string, path: string): void {
    const task = this.taskOf(rootID, key);
    if (!task) return;
    if (this.back(rootID, task) && !this.subagentUnlisted(rootID, task, true).has(path)) return;
    this.markParts(rootID, task, (one) => one === path);
  }

  /**
   * Whether a Discard of the root's own change of `path` in the turn `turn` (a row of an answer,
   * outside the task result) leaves the part of a subagent with no change of its own here open
   * (#334, review 1 of #335, N3): the task that holds the turn (from its first user turn up to its
   * last one, and the turns a subagent's result started after it) has such a part of the path. Its
   * message then says that the subagent's change is not known (`RowRef.subagentToo`). Not of a
   * task a revert took back (its rows offer no Discard of the root's change).
   */
  subagentToo(rootID: string, turn: string, path: string): boolean {
    if (this.deps.store.session(rootID)?.parentID !== undefined) return false;
    const { turn: first } = splitRange(turn);
    let holder: TaskRecord | undefined;
    for (const task of this.tasksOf(rootID)) {
      if (isBefore(first, task.from)) continue;
      if (holder === undefined || isBefore(holder.from, task.from)) holder = task;
    }
    if (holder === undefined || this.back(rootID, holder)) return false;
    const last = holder.to ?? holder.from;
    // Past the task's last user turn, only a turn a subagent's result started belongs to it.
    if (
      isBefore(last, first) &&
      this.deps.store
        .reviewTurns(rootID)
        .some(
          (one) =>
            one.synthetic !== true &&
            !isUnnamed(one.id) &&
            isBefore(last, one.id) &&
            !isBefore(first, one.id),
        )
    ) {
      return false;
    }
    return this.openParts(rootID, holder).has(path);
  }

  /**
   * Whether a revert takes the task `key` of the root back now (#322): the guard of an action the
   * webview sent from a reverted task result (#334, review 2 of #322, N-e). Undefined if the root
   * has no such task.
   */
  takenBack(rootID: string, key: string): boolean | undefined {
    const task = this.taskOf(rootID, key);
    return task === undefined ? undefined : this.back(rootID, task);
  }

  /**
   * Takes the parts under the root on the paths `take` names as accepted (#333): of the task's
   * subagents deleted since, and of "N more subagents"; and shows it. None of a task a commit took
   * back: it has no rows, and the commit counted what was open (#331).
   */
  private markParts(rootID: string, task: TaskRecord, take: (path: string) => boolean): void {
    if (task.dropped === true) return;
    let any = false;
    for (const source of this.goneSources(rootID, task)) {
      for (const path of source.paths) {
        if (!take(path) || source.accepted?.has(path) === true) continue;
        source.accepted ??= new Set();
        source.accepted.add(path);
        any = true;
      }
    }
    const others = this.liveOf(rootID, task)?.others;
    if (others) {
      for (const path of others.paths) {
        if (!take(path) || others.taken?.has(path) === true) continue;
        others.taken ??= new Set();
        others.taken.add(path);
        any = true;
      }
    }
    if (!any) return;
    this.refresh(rootID);
    this.emit(rootID, rangeKey(task.from, task.to));
  }

  /**
   * The paths of the root's own change of the task (#322, review 1 M2): its set as the cache holds
   * it and this window's paths no diff lists; none once a commit took its turns. Undefined while the
   * cache does not hold the set. This window's task keeps the last one found (`rootSeen`), so that
   * a commit, which drops the set from the cache first, still knows what the revert restored (#331).
   */
  private rootPaths(rootID: string, task: TaskRecord): ReadonlySet<string> | undefined {
    if (task.dropped === true) return NO_PATHS;
    const changes = this.deps.review.cachedChanges(rootID, rangeKey(task.from, task.to));
    if (
      !changes ||
      changes.reading ||
      (changes.state !== 'ready' && changes.state !== 'snapshotsOff')
    ) {
      return undefined;
    }
    const live = this.liveOf(rootID, task);
    const all = new Set(changes.changes.map((change) => change.path));
    for (const path of live?.unlisted ?? []) all.add(path);
    if (live) live.rootSeen = all;
    return all;
  }

  /**
   * Whether every message of the range `key` (its first turn up to its last) is gone from the
   * session (#322, review 1 M3 and M4): the store holds the session's messages, none of them is in
   * the range (IDs ascend), and its history reaches back past the range: no older page, or a loaded
   * message before its first turn (review 2, R2-M2: a message not loaded is not gone). False while
   * it does not know: over-mark. Kept until the session changes (review 2, N-c).
   */
  private turnsGone(sessionID: string, key: string): boolean {
    let known = this.gone.get(sessionID);
    const was = known?.get(key);
    if (was !== undefined) return was;
    const { turn: from, to } = splitRange(key);
    const messages = this.deps.store.messages(sessionID);
    const oldest = messages[0];
    const last = to ?? from;
    const gone =
      oldest !== undefined &&
      (this.deps.store.olderCursor?.(sessionID) === undefined || isBefore(oldest.id, from)) &&
      !messages.some((message) => !isBefore(message.id, from) && !isBefore(last, message.id));
    if (!known) {
      known = new Map();
      this.gone.set(sessionID, known);
    }
    known.set(key, gone);
    return gone;
  }

  /**
   * A record as read from the metadata, its `dropped` only if the root's turns of it are gone from
   * the store (#322, review 1 M4): another window, client or version may have written it. Read as a
   * live task otherwise (over-mark), with `droppedClaim` (review 2, R2-M1 and R2-M3).
   */
  private trusted(rootID: string, record: TaskRecord): TaskRecord {
    if (record.dropped !== true) return record;
    this.droppedRoots.add(rootID);
    if (!this.turnsGone(rootID, rangeKey(record.from, record.to))) {
      delete record.dropped;
      record.droppedClaim = true;
    }
    return record;
  }

  /** The task of the root with this rows' key, if it has one. */
  private taskOf(rootID: string, key: string): TaskRecord | undefined {
    const { turn: from, to } = splitRange(key);
    return this.tasksOf(rootID).find((task) => task.from === from && task.to === to);
  }

  /** Reads a subagent's set once a read is free (`MAX_SOURCE_READS`; #303). */
  private readSoon(sessionID: string, key: string): void {
    const id = `${sessionID}\u0000${key}`;
    if (this.disposed || this.readQueued.has(id)) return;
    this.readQueued.add(id);
    this.toRead.push({ sessionID, key });
    this.pump();
  }

  private pump(): void {
    while (!this.disposed && this.sourceReads < MAX_SOURCE_READS) {
      const next = this.toRead.shift();
      if (!next) return;
      this.sourceReads++;
      const id = `${next.sessionID}\u0000${next.key}`;
      void this.deps.review
        .listed(next.sessionID, next.key)
        .catch(() => undefined)
        .finally(() => {
          this.sourceReads--;
          this.readQueued.delete(id);
          this.pump();
        });
    }
  }

  /**
   * The changes behind a task row (#303): each source of the task whose set lists `path` (or holds
   * it as a path no diff lists, unless `listedOnly`), the root first, then its subagents by start.
   * Reads the sets it does not have. Undefined if the root has no such task, or none of a task no
   * revert took back is found (the caller takes the row's own change). Of a task a revert took back
   * (#322), never the root's own change (review 1 M1): each ref is `reverted`, and none is none.
   */
  async rowRefs(
    rootID: string,
    key: string,
    path: string,
    options: { listedOnly?: boolean } = {},
  ): Promise<RowRef[] | undefined> {
    const task = this.taskOf(rootID, key);
    if (!task) return undefined;
    const refs: RowRef[] = [];
    const back = this.back(rootID, task);
    if (back) {
      // #322: the root's turns are taken back; its rows no diff lists that are subagents' alone
      // stay (its set tells which: review 1 M2).
      if (!options.listedOnly) {
        if (task.dropped !== true)
          await this.deps.review.listed(rootID, key).catch(() => undefined);
        if (this.subagentUnlisted(rootID, task, true).has(path)) {
          refs.push({ session: rootID, turn: key, path, reverted: true });
        } else if (this.rootUnread(rootID, task, path)) {
          // #334 (review 2 of #322, N-b): not a silent no-op; nothing is taken.
          this.mainUnread();
          return [];
        }
      }
    } else {
      const unlisted = !options.listedOnly && this.unlisted(rootID, key).has(path);
      const root = await this.deps.review.listed(rootID, key);
      if (unlisted || root?.some((change) => change.path === path) === true) {
        const ref: RowRef = { session: rootID, turn: key, path };
        // #333: a subagent with no change of its own here (deleted since, or one of "N more")
        // changed it too, and it is not accepted yet: a Discard leaves its change.
        if (this.openParts(rootID, task).has(path)) ref.subagentToo = true;
        refs.push(ref);
      }
    }
    // #332: a subagent's change the revert took out of its file is not to review.
    const out = back ? this.restoredOf(rootID, task) : undefined;
    for (const source of this.sourcesOf(rootID, task)) {
      if (!this.deps.store.session(source.sessionID)) continue;
      const list = await this.deps.review.listed(source.sessionID, source.key);
      const listed =
        list?.some((change) => change.path === path) === true &&
        out?.has(outKey(source.sessionID, source.key, path)) !== true;
      if (listed || (!options.listedOnly && source.unlisted.has(path))) {
        const ref: RowRef = { session: source.sessionID, turn: source.key, path };
        if (back) ref.reverted = true;
        refs.push(ref);
      }
    }
    return back || refs.length > 0 ? refs : undefined;
  }

  /**
   * Whether a task row of the root names `path` (#303): the root's own (`hasChange` of the
   * manager, its paths no diff lists included) or a source's, as far as the cache knows; of a
   * deleted subagent, a path its index named in the task.
   */
  hasRow(
    rootID: string,
    key: string,
    path: string,
    hasChange: (sessionID: string, key: string, path: string) => boolean,
  ): boolean {
    const task = this.taskOf(rootID, key);
    if (!task) return false;
    if (hasChange(rootID, key, path)) return true;
    return this.sourcesOf(rootID, task).some(
      (source) =>
        (this.deps.store.session(source.sessionID) !== undefined &&
          (source.unlisted.has(path) || hasChange(source.sessionID, source.key, path))) ||
        (this.deps.store.session(source.sessionID) === undefined && source.paths.has(path)),
    );
  }

  /** The sources of a task of the root by rows' key, the root first (#303: Open all). */
  sources(rootID: string, key: string): { sessionID: string; key: string }[] {
    const task = this.taskOf(rootID, key);
    if (!task) return [];
    return [
      { sessionID: rootID, key },
      ...this.sourcesOf(rootID, task)
        .filter((source) => this.deps.store.session(source.sessionID) !== undefined)
        .map((source) => ({ sessionID: source.sessionID, key: source.key })),
    ];
  }

  // What the chat editors and the manager read

  /** The tasks of a session: its records, and those this window wrote that are not read back yet. */
  tasksOf(sessionID: string): TaskRecord[] {
    const review = this.reviewOf(sessionID);
    const tasks = new Map<string, TaskRecord>();
    for (const [from, stored] of Object.entries(review.tasks))
      tasks.set(from, this.trusted(sessionID, recordOf(from, stored)));
    for (const task of this.live.get(sessionID)?.values() ?? []) {
      const stored = tasks.get(task.from);
      if (stored) {
        // The record read back may still lack the `done` this window knows (B1); not over counts
        // another window's task end wrote (review 1 of #342, B1).
        if (task.done && stored.to === task.to && !hasCounts(stored)) stored.done = true;
        // So may its `dropped` of a commit (#322).
        if (task.dropped && stored.to === task.to) {
          // Review 1 of #342, N7: once its record is read back with the commit's `dropped` and what
          // this window counted, the record counts (another window's take-over may lower it, or
          // remove it).
          if (
            task.readBack === undefined &&
            (stored.dropped === true || stored.droppedClaim === true) &&
            (task.counted === undefined ||
              ((stored.moreSubagents ?? 0) >= task.counted.sessions &&
                (stored.moreFiles ?? 0) >= task.counted.files))
          ) {
            task.readBack = task.counted ?? { sessions: 0, files: 0 };
            delete task.counted;
          }
          stored.dropped = true;
          delete stored.droppedClaim;
        }
        continue;
      }
      // Review 1 of #342, N7: a record of a commit this window read back is gone: another window
      // took its counts over and its sources resolved or went. So does this window's task. Unless
      // the record may have gone past `MAX_REVIEW_TASKS` (review 2, N-e): it keeps what it counted
      // (over-mark).
      if (task.dropped && task.readBack !== undefined) {
        if (Object.keys(review.tasks).length < MAX_REVIEW_TASKS) {
          this.live.get(sessionID)?.delete(task.from);
          continue;
        }
        if (task.readBack.sessions > 0) task.counted = task.readBack;
        delete task.readBack;
      }
      const record: TaskRecord = { from: task.from, at: task.at };
      if (task.to !== undefined) record.to = task.to;
      if (task.done) record.done = true;
      if (task.dropped) record.dropped = true;
      const again = againRecord(task);
      if (again !== undefined) record.again = again;
      if (task.subagents) record.subagents = task.subagents.map(storedSource);
      if (task.others && task.others.accepted !== true) {
        record.moreSubagents = task.others.sessions;
        record.moreFiles = task.others.files;
      } else if (task.counted) {
        // #331: what a commit left counted.
        record.moreSubagents = task.counted.sessions;
        record.moreFiles = task.counted.files;
      }
      tasks.set(task.from, record);
    }
    return [...tasks.values()];
  }

  /**
   * TaskLookup: whether the session has the task from `from` to `to`; for a subagent's session
   * (#303), whether a task of its root took its turns from `from` to `to`.
   */
  has(sessionID: string, from: string, to: string): boolean {
    if (this.tasksOf(sessionID).some((task) => task.from === from && task.to === to)) return true;
    return this.sourceTasks(sessionID).some(
      ({ source }) => source.from === from && source.to === to,
    );
  }

  /**
   * TaskLookup (#303): whether `turn` is the first or last user turn a task took of the subagent
   * session `sessionID`: the manager reads it as a turn it knows, also when neither the index nor
   * the history has it (after a reload, its chat editor closed).
   */
  knows(sessionID: string, turn: string): boolean {
    return this.sourceTasks(sessionID).some(
      ({ source }) => source.from === turn || source.to === turn,
    );
  }

  /**
   * Whether the turn `turn` (or the range it starts) of the subagent session `childID` lies in a
   * source of a task a revert of its root took back (#322, review 2 R2-M1): staged, committed, or a
   * record that says so. Its Discard in the subagent's own chat then offers no restore, which would
   * write the root's reverted change back (P8).
   */
  revertedSource(childID: string, turn: string): boolean {
    const { turn: first } = splitRange(turn);
    return this.sourceTasks(childID).some(
      ({ rootID, task, source }) =>
        !isBefore(first, source.from) &&
        !isBefore(source.to ?? source.from, first) &&
        (this.back(rootID, task) || task.droppedClaim === true),
    );
  }

  /**
   * TaskLookup: the task's paths no diff lists, by its rows' key. Of the root: also those of a
   * subagent deleted since (#303). Of a subagent's session: those of its source (#303).
   */
  unlisted(sessionID: string, key: string): ReadonlySet<string> {
    const { turn, to } = splitRange(key);
    const task = this.live.get(sessionID)?.get(turn);
    if (task && task.to === to) {
      const gone = (task.subagents ?? []).filter(
        (source) => !this.deps.store.session(source.sessionID),
      );
      // Review 1 of #303, M2: the paths of descendants that are no source are the root's rows too.
      if (gone.length === 0 && !task.others) return task.unlisted;
      const all = new Set(task.unlisted);
      for (const path of task.others?.paths ?? []) all.add(path);
      for (const source of gone) for (const path of source.paths) all.add(path);
      return all;
    }
    if (this.deps.store.session(sessionID)?.parentID === undefined) return NO_PATHS;
    const found = this.sourceTasks(sessionID).find(({ source }) => source.key === key);
    return found?.source.unlisted ?? NO_PATHS;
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
    // #303: a subagent of the task whose result turns changed the path again after it.
    const owner = this.taskOf(sessionID, turn);
    for (const source of owner ? this.sourcesOf(sessionID, owner) : []) {
      if (!sourceAgain(source)(path) || !this.deps.store.session(source.sessionID)) continue;
      if (this.deps.review.statesOf(source.sessionID, source.key)(path) !== 'unreviewed') continue;
      const own = await this.deps.review.listed(source.sessionID, source.key);
      if (own === undefined) return 'unknown';
      const found = own.find((change) => change.path === path);
      if (found) return found;
    }
    const { turn: first, to } = splitRange(turn);
    const tasks = this.tasksOf(sessionID).filter((task) => {
      // #322: a reverted task's root turns, its later ones too, are taken back.
      if (!this.againOf(sessionID, task)(path) || this.back(sessionID, task)) return false;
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
      // #322: a task a commit took back has no messages left to show under.
      if (task.dropped === true) continue;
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
    if (kept) this.keepSeen(seen, kept);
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
    const sources = this.sourcesOf(sessionID, task);
    const live = this.live.get(sessionID)?.get(task.from);
    // The counts as the record has them now (review 1 of #303, M2), not as the placement saw them.
    const record = this.taskOf(sessionID, key) ?? task;
    if (
      sources.length > 0 ||
      (live !== undefined && live.to === task.to && live.others !== undefined) ||
      record.moreFiles !== undefined ||
      record.moreSubagents !== undefined
    ) {
      this.addSources(sessionID, record, result, sources, options, size);
    }
    return result;
  }

  /** Keeps the rows a task result (or a source of it, #303) showed: at most `MAX_SEEN_TASKS`. */
  private keepSeen(
    id: string,
    rows: { state: ViewTaskResult['state']; files: ViewChange[]; moreChanges?: number },
  ): void {
    if (rows === this.seen.get(id)) return;
    this.seen.delete(id);
    this.seen.set(id, rows);
    while (this.seen.size > MAX_SEEN_TASKS) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  /**
   * A source that adds no rows of its own but keeps its task open until Accept all (over-mark,
   * never under-mark): a deleted subagent whose paths are not all known (review 1 of #303, M3), or
   * one whose changes OpenCode no longer has (`unavailable`: a revert committed from another
   * client; review 2, M3). Never once Accept all took it.
   */
  private pastSource(source: TaskSource): boolean {
    if (source.cleared === true) return false;
    if (!this.deps.store.session(source.sessionID)) return source.unknown === true;
    const own = this.deps.review.cachedChanges(source.sessionID, source.key);
    return own !== undefined && !own.reading && own.state === 'unavailable';
  }

  /**
   * Whether the revert restored a path of the task (#322, review 1 M2): the root's own set lists
   * it. Its set is the cache's, else the one this window last found (`LiveTask.rootSeen`: the
   * manager drops it from the cache at the commit first); with neither, no path (over-mark).
   */
  private restoredBy(rootID: string, task: TaskRecord): (path: string) => boolean {
    const root =
      (task.dropped === true ? undefined : this.rootPaths(rootID, task)) ??
      this.liveOf(rootID, task)?.rootSeen;
    return (path) => root?.has(path) === true;
  }

  /**
   * The files a deleted source of a task a commit took back leaves to review (#331): its paths not
   * accepted (`TaskSource.accepted`) and not restored by the revert, and one more while not all of
   * them are known; at least one file if any is left, 0 if none (review 2 of #336, R2-N4: the same
   * for `dropTask` and `pastRows`). A path the root's set lists counts as restored only where the
   * check of the staged revert found this source's change no longer in its file (`out`, by
   * `outKey`; #341, P1 of review 1 of #344): the revert restored the file to the start of the
   * root's step, which keeps a write of the subagent before it. Without that check (it was deleted
   * before, or a reload came), the path counts (over-mark); so it does for every write (the record,
   * `done`, the counts taken over): `out` is this window's view only (review 1 of #346, M2; #339, N3).
   */
  private deletedOpen(
    source: TaskSource,
    restored: (path: string) => boolean,
    out: ReadonlySet<string> | undefined,
  ): number {
    const unknown = source.unknown === true || source.paths.size === 0;
    let open = 0;
    for (const path of source.paths) {
      if (source.accepted?.has(path) === true) continue;
      if (restored(path) && out?.has(outKey(source.sessionID, source.key, path)) === true) continue;
      open++;
    }
    if (open === 0 && !unknown) return 0;
    return Math.max(1, open + (unknown ? 1 : 0));
  }

  /**
   * Whether a session is gone for sure (review 1 of #342, N6): the store does not have it, and this
   * window saw it go, or the store's list of sessions is whole (`complete`: below the cap of the
   * list read, `MAX_SESSIONS`).
   */
  private goneForSure(sessionID: string, complete: boolean): boolean {
    return (
      this.deps.store.session(sessionID) === undefined && (complete || this.goneSeen.has(sessionID))
    );
  }

  /**
   * Lets go of what this window took over of the root's records that no longer need it (#343,
   * review 1 of #342): a mark of `takenOver` and the entries of `carriedUnsure` of a task that is
   * no record a commit took back any more, and an entry of a source its record no longer lists.
   * Neither counts for anything then; past their caps the oldest went already.
   */
  private pruneCarried(rootID: string): void {
    const listed = new Map<string, Set<string>>();
    for (const task of this.tasksOf(rootID)) {
      if (task.dropped !== true) continue;
      listed.set(
        task.from,
        new Set(this.reviewSources(rootID, task).map((source) => source.sessionID)),
      );
    }
    const prefix = `${rootID}\u0000`;
    for (const key of this.takenOver.keys()) {
      if (key.startsWith(prefix) && !listed.has(key.slice(prefix.length))) {
        this.takenOver.delete(key);
      }
    }
    for (const key of this.carriedUnsure) {
      if (!key.startsWith(prefix)) continue;
      const [from = '', sessionID = ''] = key.slice(prefix.length).split('\u0000');
      if (listed.get(from)?.has(sessionID) !== true) this.carriedUnsure.delete(key);
    }
  }

  /** Adds to `carriedUnsure`, at most `MAX_GONE_SEEN` (the oldest goes). */
  private unsureCarried(key: string): void {
    this.carriedUnsure.delete(key);
    this.carriedUnsure.add(key);
    if (this.carriedUnsure.size > MAX_GONE_SEEN) {
      const oldest = this.carriedUnsure.values().next().value;
      if (oldest !== undefined) this.carriedUnsure.delete(oldest);
    }
  }

  /**
   * What the root's next task end takes over from its tasks a commit took back (#337; the owner's
   * option a.1 for review 1 of #336, M1): what such a task keeps counted (`moreSubagents`,
   * `moreFiles`) beyond the sources this window holds past the record's cap (`LiveTask.held`, which
   * their own chats resolve), and each listed source deleted since (`deletedOpen`: also one whose
   * changes OpenCode lost, and one held here), exactly what `pastRows` counts. Nothing shows rows of
   * those or offers Accept all for them, so they move into the next task's result as files of
   * descendants that are no source, without rows (`moreChanges`), where Accept all clears them.
   * Only of a record whose `dropped` counts (`trusted`); one that only says so keeps them
   * (over-mark). Undefined if there is nothing to take over.
   */
  private carryOf(rootID: string, from?: string): Carry | undefined {
    const review = this.reviewOf(rootID);
    const complete = this.deps.store.sessions().length < MAX_SESSIONS;
    const carry: Carry = { sessions: 0, files: 0, tasks: [] };
    this.pruneCarried(rootID);
    for (const task of this.tasksOf(rootID)) {
      if (task.dropped !== true || task.done || task.from === from) continue;
      const stored = review.tasks[task.from];
      if (stored && taskDone(review, stored)) continue;
      // Taken over already by a task end of this window whose write is not read back (N8).
      const key = `${rootID}\u0000${task.from}`;
      const mark = this.takenOver.get(key);
      if (mark) {
        if (!mark.settled || snapshotOf(task) === mark.before) continue;
        this.takenOver.delete(key);
      }
      const mine = this.liveOf(rootID, task);
      const restored = this.restoredBy(rootID, task);
      const held = { ...(mine?.held ?? { sessions: 0, files: 0 }) };
      const beyond = new Set((mine?.subagents ?? []).slice(MAX_DROPPED_SOURCES));
      // Review 1 of #342, N6: only one whose delete is sure; one the store may not have loaded stays
      // listed (and counted by `pastRows`: over-mark), so that it keeps `knows`.
      const gone = this.reviewSources(rootID, task).filter(
        (source) => source.cleared !== true && this.goneForSure(source.sessionID, complete),
      );
      // Review 2 of #342, N-b: one the store lacks whose delete is not sure stays listed, but its
      // count is taken over once, so that Accept all clears it (`carriedUnsure`).
      const sure = new Set(gone.map((source) => source.sessionID));
      const unsure = this.reviewSources(rootID, task).filter(
        (source) =>
          source.cleared !== true &&
          this.deps.store.session(source.sessionID) === undefined &&
          !sure.has(source.sessionID) &&
          !this.carriedUnsure.has(unsureKey(rootID, task.from, source.sessionID)),
      );
      const moved = { sessions: 0, files: 0 };
      for (const source of [...gone, ...unsure]) {
        const files = this.carriedUnsure.has(unsureKey(rootID, task.from, source.sessionID))
          ? 0
          : this.deletedOpen(source, restored, undefined);
        if (files > 0) {
          moved.sessions = plus(moved.sessions, 1);
          moved.files = plus(moved.files, files);
        }
        // One this window held: it is no longer held, but taken over.
        if (beyond.has(source)) {
          held.sessions = Math.max(0, held.sessions - 1);
          held.files = Math.max(0, held.files - Math.max(1, source.paths.size));
        }
      }
      // This window's count until its write is read back; the record's, which another window may
      // have written higher (as `pastRows`).
      const sessions = Math.max(task.moreSubagents ?? 0, mine?.counted?.sessions ?? 0);
      const files = Math.max(task.moreFiles ?? 0, mine?.counted?.files ?? 0);
      const kept = mine?.held ?? { sessions: 0, files: 0 };
      if (sessions > kept.sessions || files > kept.files) {
        moved.sessions = plus(moved.sessions, Math.max(1, sessions - kept.sessions));
        moved.files = plus(moved.files, Math.max(1, files - kept.files));
      }
      if (moved.sessions === 0) continue;
      carry.sessions = plus(carry.sessions, moved.sessions);
      carry.files = plus(carry.files, moved.files);
      carry.tasks.push({ task, gone, unsure, held });
    }
    return carry.sessions > 0 ? carry : undefined;
  }

  /**
   * Takes over `carry` (#337): in this window, the sources deleted are `cleared` and the task
   * counts only what it still holds (`LiveTask.counted` and `held` reset: `pastRows` takes the
   * larger of this window's and the record's); the patches write each record without those
   * sources, with only what it holds counted (0 removes the counts), or remove it if no source is
   * left. They go with the write of the task end that takes the counts over, so a failed write
   * leaves the records as they were. This window changed its view first (review 3 of #350, N5):
   * it keeps the carry in the new task's live view (`others`) until a reload, which reads the
   * records as they were again, so nothing is lost (over-mark).
   */
  private carry(rootID: string, carry: Carry): Map<string, TaskPatch> {
    const patches = new Map<string, TaskPatch>();
    const review = this.reviewOf(rootID);
    for (const { task, gone, unsure, held } of carry.tasks) {
      for (const source of unsure)
        this.unsureCarried(unsureKey(rootID, task.from, source.sessionID));
      this.takenOver.delete(`${rootID}\u0000${task.from}`);
      this.takenOver.set(`${rootID}\u0000${task.from}`, {
        before: snapshotOf(task),
        settled: false,
      });
      // #343 (review 1 of #342): at most `MAX_GONE_SEEN`, the oldest go (one forgotten may be
      // taken over again: over-mark).
      if (this.takenOver.size > MAX_GONE_SEEN) {
        const oldest = this.takenOver.keys().next().value;
        if (oldest !== undefined) this.takenOver.delete(oldest);
      }
      for (const source of gone) source.cleared = true;
      const mine = this.liveOf(rootID, task);
      // #343: this window's count before the take-over, which a write of its own may hold yet.
      const counted = mine?.counted;
      if (mine) {
        if (held.sessions > 0) {
          mine.held = held;
          mine.counted = { ...held };
        } else {
          delete mine.held;
          delete mine.counted;
        }
      }
      const ids = new Set(gone.map((source) => source.sessionID));
      // Also one the store lacks whose delete is not sure (N6): it stays listed. (The sources of a
      // record are read anew each time: `cleared` of `gone` holds only for those objects.)
      const left = this.reviewSources(rootID, task).filter(
        (source) => source.cleared !== true && !ids.has(source.sessionID),
      );
      const stored = review.tasks[task.from];
      // Review 1 of #342, N9: a record with keys this version cannot read (a later version's, a raw
      // list) stays, with only those.
      const foreign = stored?.rest !== undefined || stored?.otherSubagents !== undefined;
      if (left.length === 0 && held.sessions === 0 && !foreign) {
        this.live.get(rootID)?.delete(task.from);
        patches.set(task.from, gonePatch(task, stored, counted));
        continue;
      }
      // Without `mergeAgain`: the list is replaced by the sources left, the counts by what this
      // window holds.
      const patch: Exclude<TaskPatch, null> = {
        at: task.at,
        dropped: true,
        subagents: (task.subagents ?? []).filter((one) => !ids.has(one.session)),
        base: task.subagents ?? [],
        moreSubagents: held.sessions,
        moreFiles: held.files,
        carriedSubagents: 0,
        carriedFiles: 0,
        // #343 (review 2 of #344): a count another window wrote since stays (over-mark).
        baseCounts: countsRead(task, stored, counted),
      };
      if (task.to !== undefined) patch.to = task.to;
      patches.set(task.from, patch);
    }
    return patches;
  }

  /**
   * What a task has open past its rows (review 1 of #303): the files of descendants that are no
   * source and have no row (M2: past the paths kept, or after a reload), and each source that adds
   * no rows of its own (`pastSource`, M3: at least one file). 0 once Accept all took them. The
   * record's counts beyond this window's own count too: another window saw descendants this one
   * did not, such as a deleted one or those folded past `MAX_KEPT_DELETED` (review 2 of #323,
   * Major 2). So does each source past the joined list's cap (Nit 1). Of a task a commit took back
   * (#331), the counts the commit left (`dropTask`), beyond the sources this window holds past the
   * record's cap (`LiveTask.held`), which their own chats resolve; and each of its sources deleted
   * since, as a commit counts one deleted before it (`deletedOpen`; review 1 of #336, N2, and
   * review 2, R2-N4: its states went with it, and nothing else could take it), unless this
   * window's last look found it resolved (`reviewedGone`, R2-M1).
   */
  private pastRows(
    rootID: string,
    task: TaskRecord,
    sources: readonly TaskSource[],
    own = true,
  ): number {
    if (task.dropped === true) {
      const mine = this.liveOf(rootID, task);
      const restored = this.restoredBy(rootID, task);
      let open = 0;
      for (const source of sources) {
        if (source.cleared === true || this.deps.store.session(source.sessionID)) continue;
        // Taken over by a task end of this window, still listed (review 2 of #342, N-b).
        if (this.carriedUnsure.has(unsureKey(rootID, task.from, source.sessionID))) continue;
        // #341 (review 1 of #346, M2): this window's check counts only for its own view, never for
        // a write (#339, N3).
        open += this.deletedOpen(source, restored, own ? this.restoredOf(rootID, task) : undefined);
      }
      // This window's count until its write is read back; the record's, which another window may
      // have written higher.
      const sessions = Math.max(task.moreSubagents ?? 0, mine?.counted?.sessions ?? 0);
      const files = Math.max(task.moreFiles ?? 0, mine?.counted?.files ?? 0);
      const held = mine?.held ?? { sessions: 0, files: 0 };
      if (sessions <= held.sessions && files <= held.files) return open;
      return open + Math.max(1, files - held.files);
    }
    const live = this.live.get(rootID)?.get(task.from);
    const others = live !== undefined && live.to === task.to ? live.others : undefined;
    let open = 0;
    if (others) {
      if (others.accepted !== true) {
        open += Math.max(0, others.files - others.paths.size);
        const files = task.moreFiles ?? 0;
        if ((task.moreSubagents ?? 0) > others.sessions || files > others.files) {
          open += Math.max(1, files - others.files);
        }
      }
    } else if (task.moreFiles !== undefined || task.moreSubagents !== undefined) {
      open += Math.max(1, task.moreFiles ?? 0);
    }
    for (const source of sources) if (this.pastSource(source)) open++;
    if (sources.length >= MAX_TASK_SUBAGENTS) open += this.beyondSources(rootID, task).length;
    return open;
  }

  /**
   * The rows of a task's subagents (#303, decision 1 of #17) added to its result: one row per path,
   * naming every source that changed it (`ViewChange.sources`, the root as `{}`), with the state of
   * all of them; its kind, counts and Open diff are the first source's (the root's, else the
   * subagent that started first), so Open diff shows the file before the task against now. The
   * head counts the files and names each subagent. A source's set is read a few at a time
   * (`readSoon`), never by a view sent again; one not read yet keeps the result `loading`.
   */
  private addSources(
    rootID: string,
    task: TaskRecord,
    result: ViewTaskResult,
    sources: readonly TaskSource[],
    options: { again?: boolean; all?: boolean },
    size: (path: string) => number | undefined,
  ): void {
    const { review, store } = this.deps;
    const key = rangeKey(task.from, task.to);
    const rootAgain = this.changedAgain(rootID, key);
    const rootState = review.statesOf(rootID, key);
    // #322: a revert took the root's turns back: a row is the subagents' changes alone, and only
    // rows a subagent changed count; the root's own rows stay as they are, dimmed.
    const back = result.reverted === true;
    // #332: a subagent's change the revert took out of its file is no longer to review: its source
    // is named (`restored`), its state left out of the row's.
    if (back) this.checkRestored(rootID, task);
    const out = back ? this.restoredOf(rootID, task) : undefined;
    interface Row {
      file: ViewChange;
      sources: ViewChangeSource[];
      /** The states of the root's own change (#322: apart, so that a revert can leave it out). */
      own: ReviewState[];
      /** The states of the subagents' changes (those under the root too: deleted, no source). */
      states: ReviewState[];
      again: boolean;
    }
    /** A row's state: of all its sources; of a reverted task, of its subagents' (#322). */
    const stateOf = (row: Row): ReviewState =>
      back && row.states.length > 0
        ? joinStates(row.states)
        : joinStates([...row.own, ...row.states]);
    /** Whether a row counts: of a reverted task, only one a subagent changed (#322). */
    const counts = (row: Row): boolean => !back || row.states.length > 0;
    const rows = new Map<string, Row>();
    for (const file of result.files) {
      rows.set(file.path, {
        file,
        sources: [{}],
        own: [file.state],
        states: [],
        // #322: of a reverted task, the root's later turns are taken back with it.
        again: !back && file.changedAgain === true,
      });
    }
    // Paths of the root past its rows, as far as the cache knows them: counted, not shown.
    const rootAll = review.cachedChanges(rootID, key)?.changes;
    const pastRows = new Set(
      (rootAll ?? []).map((change) => change.path).filter((path) => !rows.has(path)),
    );
    const unlisted = new Map<string, Row>();
    // The root's own rows no diff lists; those of a deleted subagent alone name only it.
    // Those of descendants that are no source name "N more subagents" (review 1 of #303, M2).
    const live = this.live.get(rootID)?.get(task.from);
    const mine = live !== undefined && live.to === task.to ? live : undefined;
    const rootOwn = mine?.unlisted;
    const others = mine?.others;
    /** The part of "N more subagents" of a path, under the root (#333, review 1 of #335, M1). */
    const otherState = (root: ReviewState, path: string): ReviewState =>
      others === undefined ? root : underRoot(root, others.taken?.has(path) === true);
    // A path the root lists that "N more subagents" changed too names them, with their part: the
    // root's Discard leaves it open (#333, review 1 of #335, M1). Of a reverted task it stays one
    // state with the root's reverted change (#322, review 1 M2).
    if (others && !back) {
      for (const [path, row] of rows) {
        if (!others.paths.has(path)) continue;
        row.sources.push({ more: moreOf(others, path) });
        row.states.push(otherState(row.file.state, path));
      }
    }
    for (const row of result.unlisted ?? []) {
      const own = rootOwn === undefined || rootOwn.has(row.path);
      const other = others?.paths.has(row.path) === true;
      const rowSources: ViewChangeSource[] = [];
      if (own) rowSources.push({});
      if (other && others) rowSources.push({ more: moreOf(others, row.path) });
      unlisted.set(row.path, {
        file: { path: row.path, kind: 'modified', added: 0, removed: 0, state: row.state },
        sources: rowSources,
        own: own ? [row.state] : [],
        // #322 (review 1 M2): of a reverted task, a state the root's own change shares is not apart.
        states: other && !(back && own) ? [otherState(row.state, row.path)] : [],
        again: false,
      });
    }
    const states: ViewTaskResult['state'][] = [result.state];
    // What the root's count has beyond its rows: its open files past them and past the cap.
    const rootOpen = result.unresolved;
    const rootShownOpen =
      result.files.filter((file) => file.state === 'unreviewed').length +
      (result.unlisted ?? []).filter((row) => row.state === 'unreviewed').length;
    let childMore = 0;
    let more = result.moreChanges ?? 0;
    // A deleted subagent's path the root's rows left out past the cap: the root counted it already,
    // as more and as open, and here it is a row (#323).
    let recounted = 0;
    const subagents: ViewTaskSubagent[] = [];
    const byFiles = new Map<string, Set<string>>();
    for (const source of sources) {
      const mark: ViewChangeSource = { child: source.sessionID };
      if (source.name !== undefined) mark.name = source.name;
      const files = new Set<string>();
      byFiles.set(source.sessionID, files);
      const head: ViewTaskSubagent = { id: source.sessionID, files: 0 };
      if (source.name !== undefined) head.name = source.name;
      subagents.push(head);
      const alive = store.session(source.sessionID) !== undefined;
      if (!alive) {
        // Deleted since: its rows are the paths the index named for it, under the root (Accept and
        // Open file only; `unlisted` of the root has them).
        head.deleted = true;
        mark.deleted = true;
        // #333: the root's state, but its Discard leaves this part open (`underRoot`).
        const state = (path: string) =>
          underRoot(rootState(path), source.accepted?.has(path) === true);
        for (const path of source.paths) {
          files.add(path);
          const row = rows.get(path) ?? unlisted.get(path);
          if (row) {
            row.sources.push(mark);
            // #322 (review 1 M2): one state with the root's own change, which the revert took back.
            if (!back || row.own.length === 0) row.states.push(state(path));
            continue;
          }
          if (!pastRows.has(path)) recounted++;
          unlisted.set(path, {
            file: { path, kind: 'modified', added: 0, removed: 0, state: state(path) },
            sources: [mark],
            own: [],
            states: [state(path)],
            again: false,
          });
        }
        continue;
      }
      // The rows last seen stay when the cache let the set go (review 1 of #303, M5), with their
      // states as they are now; a view sent again starts no read.
      const seenID = `${source.sessionID}\u0000${source.key}`;
      const read = review.peekChanges(source.sessionID, source.key);
      if (read) this.keepSeen(seenID, read);
      else if (options.again !== true) this.readSoon(source.sessionID, source.key);
      const view = read ?? this.seen.get(seenID);
      states.push(read?.state ?? (options.again === true ? (view?.state ?? 'loading') : 'loading'));
      const again = sourceAgain(source);
      const sourceState = review.statesOf(source.sessionID, source.key);
      for (const listed of view?.files ?? []) {
        const now = sourceState(listed.path);
        const file = listed.state === now ? listed : { ...listed, state: now };
        files.add(file.path);
        const gone = out?.has(outKey(source.sessionID, source.key, file.path)) === true;
        const named: ViewChangeSource = gone ? { ...mark, restored: true } : mark;
        const row = rows.get(file.path);
        if (row) {
          row.sources.push(named);
          if (gone) continue;
          row.states.push(file.state);
          row.again ||= again(file.path);
          // #359: why the subagent's change waits too (SPEC-CHG-09).
          if (file.marks !== undefined) {
            row.file = { ...row.file, marks: joinMarks(row.file.marks, file.marks) };
          }
          continue;
        }
        const moved = unlisted.get(file.path);
        unlisted.delete(file.path);
        rows.set(file.path, {
          file,
          // The sources it had as a row no diff lists have no diff of it (review 1 of #303, N3).
          sources: [
            ...(moved?.sources ?? []).map((one) =>
              one.child === undefined && one.more === undefined
                ? { ...one, noDiff: true as const }
                : one,
            ),
            named,
          ],
          own: moved?.own ?? [],
          states: [...(moved?.states ?? []), ...(gone ? [] : [file.state])],
          again: !gone && again(file.path),
        });
      }
      more += view?.moreChanges ?? 0;
      childMore += view?.moreChanges ?? 0;
      for (const path of source.unlisted) {
        files.add(path);
        const row = rows.get(path) ?? unlisted.get(path);
        if (row) {
          row.sources.push(mark);
          row.states.push(sourceState(path));
          continue;
        }
        unlisted.set(path, {
          file: { path, kind: 'modified', added: 0, removed: 0, state: sourceState(path) },
          sources: [mark],
          own: [],
          states: [sourceState(path)],
          again: false,
        });
      }
    }
    // A path the root lists past its rows (the cache knows it) is one of those rows, not a new one:
    // the root's own count has it, unless only a subagent's change of it is open (review 1 of #303,
    // N8).
    let pastOpen = 0;
    for (const path of pastRows) {
      const row = rows.get(path) ?? unlisted.get(path);
      // #322: of a reverted task, the root's count is not shown: a subagent's open change counts.
      const rowOpen =
        row !== undefined &&
        counts(row) &&
        stateOf(row) === 'unreviewed' &&
        (back || rootState(path) !== 'unreviewed');
      // #333 (review 1 of #335, M1; review 2, N1): "N more subagents" on a path past the rows, whose
      // part the root's Discard left open (the root counts it no more); also where a live source's
      // row has the path, which names only that source.
      const root = rootState(path);
      const otherOpen =
        !back &&
        others?.paths.has(path) === true &&
        root !== 'unreviewed' &&
        otherState(root, path) === 'unreviewed';
      if (rowOpen || otherOpen) pastOpen++;
      rows.delete(path);
      unlisted.delete(path);
    }
    // Open past the rows: descendants that are no source, deleted subagents not all known (M2, M3).
    const open = this.pastRows(rootID, task, sources);
    more += open - recounted;
    // #343 (review 2 of #350, R2-N5): part of that count stands for sources a size fold counted as
    // one file each: the task result says "at least".
    if (task.folded === true && open > 0) result.atLeast = true;
    else delete result.atLeast;
    const files: ViewChange[] = [];
    let unresolved = 0;
    let changedAgain = 0;
    let bySubagents = 0;
    const showAll = options.all === true;
    for (const row of rows.values()) {
      const state = stateOf(row);
      // #322: the root's later turns are taken back with it.
      const marked = row.again || (!back && rootAgain(row.file.path));
      if (state === 'unreviewed' && counts(row)) unresolved++;
      if (state === 'unreviewed' && counts(row) && marked) changedAgain++;
      if (row.sources.some((one) => one.child !== undefined)) bySubagents++;
      if (files.length >= MAX_VIEW_CHANGES) {
        more++;
        continue;
      }
      let file: ViewChange = { ...row.file, state, sources: row.sources };
      if (marked) file.changedAgain = true;
      else delete file.changedAgain;
      if (
        file.binary === true &&
        file.size === undefined &&
        file.kind !== 'deleted' &&
        (showAll || files.length < SHOWN_CHANGES)
      ) {
        const bytes = size(file.path);
        if (bytes !== undefined) file = { ...file, size: bytes };
      }
      files.push(file);
    }
    const unlistedRows: ViewUnlistedChange[] = [];
    for (const row of unlisted.values()) {
      const state = stateOf(row);
      if (state === 'unreviewed' && counts(row)) unresolved++;
      if (row.sources.some((one) => one.child !== undefined)) bySubagents++;
      if (files.length + unlistedRows.length >= MAX_VIEW_CHANGES) {
        more++;
        continue;
      }
      unlistedRows.push({ path: row.file.path, state, sources: row.sources });
    }
    for (const head of subagents) head.files = byFiles.get(head.id)?.size ?? 0;
    result.files = files;
    if (unlistedRows.length > 0) result.unlisted = unlistedRows;
    else delete result.unlisted;
    if (more > 0) result.moreChanges = more;
    else delete result.moreChanges;
    // The root's own count of what its rows do not show (past them, past the cap), and the files of
    // subagents past their rows, which count as open (over-mark).
    // #322: of a reverted task, only the subagents' (the root's own are taken back).
    result.unresolved =
      unresolved +
      childMore +
      (back ? 0 : Math.max(0, rootOpen - rootShownOpen - recounted)) +
      pastOpen +
      open;
    if (changedAgain > 0) result.changedAgain = changedAgain;
    else delete result.changedAgain;
    // #322: a reverted task keeps its subagents' changes reviewable.
    if (back) result.reviewSubagents = true;
    // What is open past the rows counts as rows: snapshots off still offers Accept all (review 2
    // of #303, M2).
    result.state = joinViewStates(states, files.length + unlistedRows.length + open);
    const named = subagents.filter((head) => head.files > 0 || head.deleted === true);
    if (named.length > 0) result.subagents = named;
    if (bySubagents > 0) result.bySubagents = bySubagents;
  }

  // Accept all and Discard all (SPEC-CHG-10, FR-CHG-11)

  /**
   * Accept all: every file of the task not reviewed yet, in one burst (one metadata write). Of a
   * task a revert took back, only its subagents' changes (#322); none: nothing.
   */
  async acceptAll(sessionID: string, from: string, to?: string): Promise<void> {
    const { actions } = this.deps;
    if (!actions || !this.known(sessionID, from, to)) return;
    const key = rangeKey(from, to);
    const task = this.taskOf(sessionID, key);
    const back = task !== undefined && this.back(sessionID, task);
    if (back && !this.hasSubagents(sessionID, task)) return;
    const state = this.deps.review.statesOf(sessionID, key);
    // A listed path that changed again after the task is never accepted here (#286): no diff of
    // the task shows its later change; its row's Accept asks first. The root's later turns go with
    // a revert (#322).
    const again = back ? () => false : this.changedAgain(sessionID, key);
    const marked = new Set<string>();
    const refs: RowRef[] = [];
    if (back) {
      // #322: of the root's rows, only those no diff lists that are subagents' changes alone (its
      // set tells which: review 1 M2).
      if (task.dropped !== true)
        await this.deps.review.listed(sessionID, key).catch(() => undefined);
      // #334 (review 2 of #322, N-b): not one file is accepted while the main session's set, which
      // tells the parts under it that count, cannot be read.
      if (this.rootUnread(sessionID, task)) {
        this.mainUnread();
        return;
      }
      for (const path of this.subagentUnlisted(sessionID, task, true)) {
        if (state(path) === 'unreviewed') refs.push({ turn: key, path });
      }
    } else {
      const list = await this.deps.review.listed(sessionID, key);
      if (!list) return;
      const listedPaths = new Set(list.map((change) => change.path));
      const open = list.map((change) => change.path).filter((path) => state(path) === 'unreviewed');
      // #303: a path marked in any source is skipped in all of them (its row stays open).
      for (const path of open) if (again(path)) marked.add(path);
      refs.push(
        ...open.map((path) => ({ turn: key, path })),
        ...[...this.unlisted(sessionID, key)]
          .filter((path) => !listedPaths.has(path) && state(path) === 'unreviewed')
          .map((path) => ({ turn: key, path })),
      );
    }
    // #303: the subagents' open changes, each in its own session. #332: not one the revert took
    // out of its file (its row offers nothing).
    const sources = task ? this.sourcesOf(sessionID, task) : [];
    const out = back ? this.restoredOf(sessionID, task) : undefined;
    for (const source of sources) {
      if (!this.deps.store.session(source.sessionID)) continue;
      const own = await this.deps.review.listed(source.sessionID, source.key);
      if (!own) {
        // Not one file is accepted while a subagent's set cannot be read (review 1 of #303, N4).
        this.deps.info?.(
          this.deps.t('The changes of a subagent of this task could not be read. Try again.'),
        );
        return;
      }
      const sourceState = this.deps.review.statesOf(source.sessionID, source.key);
      const sourceMarked = sourceAgain(source);
      const ownPaths = new Set(own.map((change) => change.path));
      for (const change of own) {
        if (sourceState(change.path) !== 'unreviewed') continue;
        if (out?.has(outKey(source.sessionID, source.key, change.path)) === true) continue;
        if (sourceMarked(change.path) || again(change.path)) marked.add(change.path);
        refs.push({ session: source.sessionID, turn: source.key, path: change.path });
      }
      for (const path of source.unlisted) {
        if (ownPaths.has(path) || sourceState(path) !== 'unreviewed') continue;
        refs.push({ session: source.sessionID, turn: source.key, path });
      }
    }
    const skipped = [...marked];
    const accepted = refs.filter((ref) => !marked.has(ref.path));
    const paths = new Set(accepted.map((ref) => ref.path));
    // #333: the parts of subagents with no change of their own here (deleted since, or one of "N
    // more"), also where the root's Discard left them open; not on a path skipped as changed again,
    // and of a reverted task only on paths the root's own change lacks (as `acceptParts`). Each
    // path apart: a part left open stays so after a later Discard (review 2 of #335, M1).
    if (task) {
      const shown = back ? this.subagentUnlisted(sessionID, task, true) : undefined;
      this.markParts(
        sessionID,
        task,
        (path) => !marked.has(path) && (shown === undefined || shown.has(path)),
      );
    }
    // What has no row (descendants that are no source, deleted subagents not all known; review 1
    // of #303, M2 and M3) is taken as accepted: its record drops it. "N more"'s part of a path
    // counts by `taken` (above), not by this.
    if (task) this.acceptPastRows(sessionID, task, sources);
    if (paths.size === 0 && skipped.length === 0) return;
    this.deps.log.debug(
      `Accept all in session ${sessionID}: ${String(paths.size)} files, ${String(skipped.length)} changed again`,
    );
    if (accepted.length > 0) await actions.accept(sessionID, accepted);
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
   * Discard all with nothing left to take out but `count` files whose main session's change is
   * discarded already while a subagent's part under the root is open (#333, review 1 of #335, M2).
   */
  private discardedAlready(count: number): string {
    const { t } = this.deps;
    const language = this.deps.language ?? 'en';
    const shown = exact(count, language);
    return plural(
      count,
      {
        one: t(
          'The main session’s change to {0} file of this task is discarded already, but a subagent’s change to it is still to review: accept it.',
          shown,
        ),
        other: t(
          'The main session’s changes to {0} files of this task are discarded already, but a subagent’s change to each of them is still to review: accept them.',
          shown,
        ),
      },
      language,
    );
  }

  /**
   * Discard all: a modal names the count first (decision 7 of #16): the files it tries, and those
   * Revert must restore (binary, no content before), which it does not try (review 1, M3); then the
   * tried ones in one burst, where those that conflict or have unsaved changes are skipped, not
   * asked about one by one. Of a task a revert took back, only its subagents' changes (#322); none:
   * nothing.
   */
  async discardAll(sessionID: string, from: string, to?: string): Promise<void> {
    const { actions, confirm, t } = this.deps;
    if (!actions || !confirm || !this.known(sessionID, from, to)) return;
    const key = rangeKey(from, to);
    const task = this.taskOf(sessionID, key);
    const back = task !== undefined && this.back(sessionID, task);
    if (back && !this.hasSubagents(sessionID, task)) return;
    if (this.deps.treeBusy?.(sessionID) === true) {
      this.deps.info?.(t('Stop the agent first to discard.'));
      return;
    }
    // #303: the subagents' changes too, each in its own session; a path counts once. #322: the
    // root's own are taken back by a revert.
    const all: { change: Change; ref: RowRef }[] = [];
    let discardedBefore = 0;
    if (!back) {
      const list = await this.deps.review.wholeChanges(sessionID, key);
      if (!list) return;
      const state = this.deps.review.statesOf(sessionID, key);
      // #333: a path a subagent with no change of its own here changed too keeps that change; the
      // message says so. One the root discarded already is left; a message names those still open.
      const parts = task ? this.openParts(sessionID, task) : new Set<string>();
      for (const change of list) {
        if (state(change.path) !== 'discarded') {
          const ref: RowRef = { turn: key, path: change.path };
          if (parts.has(change.path)) ref.subagentToo = true;
          all.push({ change, ref });
        } else if (parts.has(change.path)) {
          discardedBefore++;
        }
      }
    }
    // #332: not a subagent's change the revert took out of its file (its row offers nothing).
    const out = back && task ? this.restoredOf(sessionID, task) : undefined;
    for (const source of task ? this.sourcesOf(sessionID, task) : []) {
      if (!this.deps.store.session(source.sessionID)) continue;
      const own = await this.deps.review.wholeChanges(source.sessionID, source.key);
      if (!own) {
        // Not one file is discarded while a subagent's set cannot be read (review 1 of #303, N4).
        this.deps.info?.(t('The changes of a subagent of this task could not be read. Try again.'));
        return;
      }
      const sourceState = this.deps.review.statesOf(source.sessionID, source.key);
      for (const change of own) {
        if (sourceState(change.path) === 'discarded') continue;
        if (out?.has(outKey(source.sessionID, source.key, change.path)) === true) continue;
        all.push({
          change,
          ref: { session: source.sessionID, turn: source.key, path: change.path },
        });
      }
    }
    const cannot = (change: Change) => change.binary || change.noBefore === true;
    const open = [...new Set(all.map((one) => one.change.path))];
    // A file one of whose changes Revert must restore is left out whole.
    const skippedSet = new Set(all.filter((one) => cannot(one.change)).map((one) => one.ref.path));
    const skipped = [...skippedSet];
    const triedRefs = all.filter((one) => !skippedSet.has(one.ref.path)).map((one) => one.ref);
    const tried = [...new Set(triedRefs.map((ref) => ref.path))];
    if (open.length === 0) {
      // #333 (review 1 of #335, M2): no silent no-op where the root's change is out already but a
      // subagent's part of the file is open: only Accept resolves it.
      if (discardedBefore > 0) this.deps.info?.(this.discardedAlready(discardedBefore));
      return;
    }
    if (tried.length === 0) {
      // #334 (review 2 of #335, R2-N5): the files discarded already are named here too.
      this.deps.info?.(
        [
          t('No file of this task can be discarded on its own. Use Revert to before this message.'),
          ...(discardedBefore > 0 ? [this.discardedAlready(discardedBefore)] : []),
        ].join(' '),
      );
      return;
    }
    const language = this.deps.language ?? 'en';
    const detail = [
      // #322 (review 1 N1): of a reverted task, only the subagents' changes are taken out.
      back
        ? t(
            'Only the changes of the subagents are taken out; those of the main session are reverted already. Files that changed since or have unsaved changes are skipped.',
          )
        : t(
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
    await actions.discard(sessionID, triedRefs, { batch: { skipped } });
  }

  /**
   * Accept all of a task with files past its rows (review 1 of #303, M2 and M3): the counts of the
   * descendants that are no source go, and so do the sources that add no rows (`pastSource`),
   * in this window and in the record.
   */
  private acceptPastRows(rootID: string, task: TaskRecord, sources: readonly TaskSource[]): void {
    const live = this.live.get(rootID)?.get(task.from);
    const mine = live !== undefined && live.to === task.to ? live : undefined;
    const gone = sources.filter((source) => this.pastSource(source));
    // Those past the joined list's cap go from the record too (review 2 of #323, Nit 1).
    if (sources.length >= MAX_TASK_SUBAGENTS) gone.push(...this.beyondSources(rootID, task));
    const counted = task.moreFiles !== undefined || task.moreSubagents !== undefined;
    if (gone.length === 0 && !counted && (mine?.others === undefined || mine.others.accepted)) {
      return;
    }
    for (const source of gone) source.cleared = true;
    if (mine?.others) mine.others = { ...mine.others, accepted: true };
    const patch: Exclude<TaskPatch, null> = {
      at: task.at,
      moreSubagents: 0,
      moreFiles: 0,
      // #337: so do the counts it took over from an earlier commit.
      carriedSubagents: 0,
      carriedFiles: 0,
    };
    if (task.to !== undefined) patch.to = task.to;
    if (task.done) patch.done = true;
    // Without `mergeAgain`: the list is replaced by the sources left (none: it goes).
    const kept = (task.subagents ?? []).filter(
      (one) => !gone.some((source) => source.sessionID === one.session),
    );
    patch.subagents = kept;
    patch.base = task.subagents ?? [];
    // #343 (review 1 of #350, M2): a count another window wrote since stays (over-mark).
    patch.baseCounts = countsRead(task, this.reviewOf(rootID).tasks[task.from], mine?.counted);
    void this.deps.states
      .setTasks(rootID, new Map([[task.from, patch]]))
      .catch((error: unknown) => {
        this.deps.log.warn(
          `Could not save a task result of session ${rootID}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    this.refresh(rootID);
    this.emit(rootID, rangeKey(task.from, task.to));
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
      const record = this.trusted(sessionID, recordOf(from, stored));
      // The root's set counts also while a revert is staged (#322: Undo revert brings it back).
      // Not what this window's check found out of its files (#339, review 1 of #338, N3).
      if (this.resolved(sessionID, record, review, record.dropped !== true, false) !== true) {
        continue;
      }
      // #359 (review 1, M3): never `done` on the strength of an overlay: a write of a source that
      // fails later would leave its rows open under a task the record calls done.
      if (this.overlaid(sessionID, record, review)) continue;
      done.set(from, { ...patchOf(record), done: true });
    }
    // The write had the check of the whole metadata's size; `done` adds a few characters a record,
    // within its margin (#343, review 2 of #350, R2-N4).
    return done.size === 0
      ? undefined
      : withStates(metadata, new Map(), this.now(), done, { whole: false });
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
    if (this.reverted(rootID, task.from)) {
      // #322: a staged revert takes back the root's turns, not its subagents' changes: the task
      // waits while one of those is open. No `done`: Undo revert brings the root's rows back.
      if (!this.hasSubagents(rootID, task)) return false;
      // What the revert restores, kept for the commit, which drops the set from the cache first
      // (`rootSeen`; #331, review 2 of #336, R2-N4).
      this.rootPaths(rootID, task);
      // #332: which of its subagents' changes the revert took out of their files.
      this.checkRestored(rootID, task);
      return this.resolved(rootID, task, review, false) !== true;
    }
    // A task a commit took back (#322): its subagents' changes alone. With no source and nothing
    // counted it has nothing to review, and no `done` either: only a write this version never makes
    // has it (review 1 M4). What the commit left counted (#331) holds it open.
    if (
      task.dropped === true &&
      this.reviewSources(rootID, task).length === 0 &&
      this.pastRows(rootID, task, []) === 0
    )
      return false;
    // #339 (review 1 of #338, N3): what this window's check found out of its files resolves the
    // task here, but no `done` is written for it: another window may have unsaved changes there
    // that still hold those lines, and a reload checks nothing (over-mark).
    const sure =
      task.dropped === true && this.restoredOf(rootID, task) !== undefined
        ? this.resolved(rootID, task, review, false, false) === true
        : true;
    if (this.resolved(rootID, task, review, task.dropped !== true) === true) {
      // #359: not on the strength of states still on their way into the record (over-mark).
      if (sure && !this.overlaid(rootID, task)) this.writeDone(rootID, task);
      return false;
    }
    return true;
  }

  /**
   * Whether every file of the task is resolved, as far as the cache knows its set: undefined if it
   * does not hold it (no diff read for the flag). Without `root` (#322: a revert took the root's
   * turns back), only the subagents' changes: of a staged revert also those under the root (of
   * descendants that are no source, of deleted subagents, on paths the root's own change lacks); of
   * a commit (`dropped`), only the sources left (all of them, #331) and what it left counted, where
   * a set OpenCode no longer has leaves nothing to review once its turns are gone too. Never true
   * for a `dropped` task with no source (review 1 M4). `mine` false: for a write that other windows
   * and a reload read (`done`), without what this window's check found out of its files (#339).
   */
  private resolved(
    sessionID: string,
    task: TaskRecord,
    review: StoredReview,
    root: boolean,
    mine = true,
  ): boolean | undefined {
    const sources = this.reviewSources(sessionID, task);
    const dropped = task.dropped === true;
    // A task a commit took back: each source is looked at, also while something counted holds it
    // open, so that the delete of one found resolved takes nothing along (R2-M1).
    // #332: a subagent's change the revert took out of its file is not to review.
    const out = root || !mine ? undefined : this.restoredOf(sessionID, task);
    const own = dropped ? this.sourcesResolved(sources, true, out, mine) : undefined;
    // Review 1 of #303, M2 and M3: open past its rows until Accept all.
    if (this.pastRows(sessionID, task, sources, mine) > 0) return false;
    const key = rangeKey(task.from, task.to);
    if (dropped && sources.length === 0) return undefined;
    if (root) {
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
      // #333: a part under the root (a deleted subagent's, "N more subagents"), which the root's
      // Discard leaves open (`underRoot`).
      for (const path of this.openParts(sessionID, task))
        if (state(path) !== 'accepted') return false;
    } else if (!dropped) {
      const state = this.deps.review.statesOf(sessionID, key, review);
      const shown = this.subagentUnlisted(sessionID, task, false);
      for (const path of shown) if (state(path) === 'unreviewed') return false;
      for (const path of this.openParts(sessionID, task))
        if (shown.has(path) && state(path) !== 'accepted') return false;
    }
    // #303: every subagent's set too, from the cache and its own states (a deleted one's paths are
    // the root's unlisted ones above).
    return dropped ? own : this.sourcesResolved(sources, false, out);
  }

  /**
   * Whether every source's set is resolved by its own states, as far as the cache knows (#303):
   * undefined while one is not known. A deleted one, or one Accept all took, counts for nothing
   * here (its paths are rows under the root, or counted). Of a task a commit took back (`dropped`),
   * a set OpenCode no longer has is resolved once its turns are gone too (review 1 of #322, M3).
   * A change in `out` (#332: the revert took it out of its file) needs no state. `look` false: a
   * question for a write alone (#339), which leaves what this window's look found as it is.
   */
  private sourcesResolved(
    sources: readonly TaskSource[],
    dropped: boolean,
    out?: ReadonlySet<string>,
    look = true,
  ): boolean | undefined {
    let unknown = false;
    let open = false;
    for (const source of sources) {
      // Taken by Accept all (deleted, or its changes `unavailable`; review 2 of #303, M3).
      if (source.cleared === true || !this.deps.store.session(source.sessionID)) continue;
      const resolved = this.sourceResolved(source, dropped, out);
      // Of a `dropped` task, every source is looked at: what its delete leaves (R2-M1).
      if (dropped && look) {
        const id = `${source.sessionID}\u0000${source.key}`;
        // Not by what this window's check found out of its files (#339, review 1 of #344, N1): its
        // delete would take the source out of the record that a window with unsaved changes needs.
        const sure =
          out === undefined || out.size === 0 ? resolved : this.sourceResolved(source, dropped);
        if (sure === true) this.reviewed.add(id);
        else this.reviewed.delete(id);
      }
      if (resolved === false) {
        if (!dropped) return false;
        open = true;
      } else if (resolved === undefined) unknown = true;
    }
    return open ? false : unknown ? undefined : true;
  }

  /** `sourcesResolved` of one source whose session is there. */
  private sourceResolved(
    source: TaskSource,
    dropped: boolean,
    out?: ReadonlySet<string>,
  ): boolean | undefined {
    const own = this.deps.review.cachedChanges(source.sessionID, source.key);
    // A set OpenCode no longer has: resolved only once its turns are gone too (review 1 M3).
    if (
      dropped &&
      own !== undefined &&
      !own.reading &&
      own.state === 'unavailable' &&
      this.turnsGone(source.sessionID, source.key)
    ) {
      return true;
    }
    if (!own || own.reading || (own.state !== 'ready' && own.state !== 'snapshotsOff')) {
      return undefined;
    }
    const sourceState = this.deps.review.statesOf(source.sessionID, source.key);
    for (const change of own.changes) {
      if (out?.has(outKey(source.sessionID, source.key, change.path)) === true) continue;
      if (sourceState(change.path) === 'unreviewed') return false;
    }
    for (const path of source.unlisted) if (sourceState(path) === 'unreviewed') return false;
    return true;
  }

  /**
   * A source of the root's tasks a commit took back went (#331, review 2 of #336, R2-M1): where
   * this window's last look found it resolved, its delete takes nothing to review along, so it is
   * `cleared` here and the record no longer names it. One never looked at, or found open, stays
   * and counts (`pastRows`, over-mark).
   */
  private reviewedGone(rootID: string, sessionID: string): void {
    const prefix = `${sessionID}\u0000`;
    const keys = new Set<string>();
    for (const id of this.reviewed) if (id.startsWith(prefix)) keys.add(id.slice(prefix.length));
    if (keys.size === 0) return;
    for (const key of keys) this.reviewed.delete(`${prefix}${key}`);
    const patches = new Map<string, TaskPatch>();
    for (const task of this.tasksOf(rootID)) {
      if (task.dropped !== true) continue;
      const gone = this.reviewSources(rootID, task).filter(
        (source) => source.sessionID === sessionID && keys.has(source.key),
      );
      if (gone.length === 0) continue;
      for (const source of gone) source.cleared = true;
      // Without `mergeAgain`: the list is replaced by the sources left; the counts stay.
      const patch: Exclude<TaskPatch, null> = {
        at: task.at,
        dropped: true,
        subagents: (task.subagents ?? []).filter((one) => one.session !== sessionID),
        base: task.subagents ?? [],
      };
      if (task.to !== undefined) patch.to = task.to;
      patches.set(task.from, patch);
    }
    if (patches.size === 0) return;
    void this.deps.states.setTasks(rootID, patches).catch((error: unknown) => {
      this.deps.log.warn(
        `Could not save a task result of session ${rootID}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  /**
   * A commit in a subagent's own chat whose boundary cuts a source of a task of its root (#332,
   * review 2 of #322, R2-M4): the source's range would read as `unavailable` for good (its last
   * turn is gone), while its turns before the boundary are left, and their changes on disk. So it
   * is keyed again to them: its `from` up to its last user turn before the boundary, in this window
   * and in the record (the list replaced, the counts kept), and that set is read. Every task of the
   * root, not only those a commit of the root took back (review 1 of #338, M1): the root's revert
   * may be staged, or come later, and its commit then keeps the source's key. Also this window's
   * descendants past `MAX_TASK_SUBAGENTS` (`Others.sources`), which such a commit makes sources.
   * Only where the index proves that turn is the last one left of the range: the index has `from`,
   * no gap and no unnamed turn from there on, and no result turn after that user turn (no range
   * could take its changes). Otherwise the source stays as it is (open, over-mark). A boundary at or
   * before `from` takes all of its turns (resolved once they are gone, `turnsGone`); one after its
   * last user turn cuts nothing that its range needs.
   */
  private rekey(commit: CommittedRevert): void {
    const { sessionID: childID, to } = commit;
    const rootID = this.rootOf(childID);
    if (rootID === undefined || rootID === childID) return;
    const turns = this.deps.store.reviewTurns(childID);
    const patches = new Map<string, TaskPatch>();
    const keys: string[] = [];
    for (const task of this.tasksOf(rootID)) {
      let list = task.subagents;
      const candidates = new Set([
        ...this.allSourcesOf(rootID, task),
        ...(this.liveOf(rootID, task)?.others?.sources ?? []),
      ]);
      for (const source of candidates) {
        if (source.sessionID !== childID) continue;
        if (isBefore(source.to ?? source.from, to) || !isBefore(source.from, to)) continue;
        const at = turns.findIndex((turn) => turn.id === source.from);
        if (at < 0) continue;
        const left = turns.slice(at).filter((turn) => isBefore(turn.id, to));
        if (left.some((turn) => turn.gapAfter === true || isUnnamed(turn.id))) continue;
        const last = left.at(-1);
        if (!last || last.synthetic === true) continue;
        const next = last.id === source.from ? undefined : last.id;
        const was = source.key;
        this.seen.delete(`${childID}\u0000${was}`);
        this.reviewed.delete(`${childID}\u0000${was}`);
        // Its turns after the new last one are gone, and with them what no diff of it listed.
        if (next === undefined) delete source.to;
        else source.to = next;
        source.key = rangeKey(source.from, next);
        source.unlisted = NO_PATHS;
        delete source.again;
        keys.push(source.key);
        list = list?.map((one) => {
          if (one.session !== childID || one.from !== source.from) return one;
          const stored: StoredSource = { session: one.session, from: one.from };
          if (next !== undefined) stored.to = next;
          return stored;
        });
      }
      if (list === task.subagents || list === undefined) continue;
      // A task not taken back keeps its `done`, `again` and counts (a write that does not name them).
      const patch: Exclude<TaskPatch, null> = {
        at: task.at,
        subagents: list,
        base: task.subagents ?? [],
      };
      if (task.dropped === true || task.droppedClaim === true) patch.dropped = true;
      if (task.to !== undefined) patch.to = task.to;
      patches.set(task.from, patch);
    }
    if (keys.length === 0) return;
    this.deps.log.debug(
      `A commit in session ${childID} keyed ${String(keys.length)} sources of session ${rootID} again`,
    );
    const read = () => {
      for (const key of keys.slice(0, MAX_DROP_READS)) {
        if (this.deps.review.cachedChanges(childID, key) === undefined) this.readSoon(childID, key);
      }
      this.later(rootID);
    };
    if (patches.size === 0) {
      read();
      return;
    }
    // Read once the record names the new range (the manager knows its turns by it after a reload).
    void this.deps.states
      .setTasks(rootID, patches)
      .catch((error: unknown) => {
        this.deps.log.warn(
          `Could not save a task result of session ${rootID}: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(read);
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
          `${task.from}\u0001${task.to ?? ''}\u0001${String(task.at)}\u0001${task.done ? 1 : 0}${task.dropped ? 1 : 0}`,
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
    // #303: a subagent's turn or set: the task results of its root that took it. A root's own
    // never goes there (review 1 of #303, M4).
    const session = this.deps.store.session(sessionID);
    if (
      session?.parentID !== undefined ||
      (session === undefined && this.sourceRoots.has(sessionID))
    ) {
      this.sourceChanged(sessionID, turn);
      return;
    }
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

  /**
   * A subagent's turn or set changed (a read, a state, a drop; #303): the task results of its root
   * whose source it is show anew, and the root's flag is looked at again. A turn inside a source's
   * range counts (a state set in the subagent's own chat).
   */
  private sourceChanged(sessionID: string, turn: string): void {
    const { turn: first, to: last } = splitRange(turn);
    let rootID: string | undefined;
    for (const { rootID: root, task, source } of this.sourceTasks(sessionID)) {
      rootID = root;
      const inside =
        last === undefined
          ? !isBefore(first, source.from) && !isBefore(source.to ?? source.from, first)
          : first === source.from && last === source.to;
      if (!inside) continue;
      // #322: a task a commit took back shows nowhere, so no view reads its sources: a change in
      // the subagent (its chat read a turn, a state was set there) reads the source's set, so that
      // its states can resolve the task. A read emits only its own key, which is then cached. Also
      // while the store cannot tell yet that the root's turns are gone (review 2, R2-M3).
      if (
        (task.dropped === true || task.droppedClaim === true) &&
        this.deps.review.cachedChanges(sessionID, source.key) === undefined
      ) {
        this.readSoon(sessionID, source.key);
      }
      // The rows its result shows keep up with each read (review 1 of #303, M5).
      const seen = `${sessionID}\u0000${source.key}`;
      const read = this.seen.has(seen)
        ? this.deps.review.peekChanges(sessionID, source.key)
        : undefined;
      if (read) this.seen.set(seen, read);
      this.emit(root, rangeKey(task.from, task.to));
    }
    rootID ??= this.rootOf(sessionID);
    if (rootID !== undefined && rootID !== sessionID) this.later(rootID);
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
    // #323: what each subagent's index names, before a delete takes it along.
    if (change.reset) {
      // #341: what came and went while the stream was down, or in the snapshot's batch, it did not see.
      this.blindAt = this.now();
      this.trackAll(true);
    } else if (change.kinds.has('changes') || change.kinds.has('sessions')) {
      this.track(change.sessionIDs, false, change.stepped);
    }
    // #322 (review 2, N-c): what the store holds of a session's messages may have changed.
    if (change.reset || change.kinds.has('messages') || change.committed.length > 0) {
      this.gone.clear();
    }
    for (const id of change.sessionIDs) this.gone.delete(id);
    // Review 1 of #342, N6: a session a change names that the store no longer has went.
    if (change.kinds.has('sessions')) {
      for (const id of change.sessionIDs) {
        if (this.deps.store.session(id) !== undefined) continue;
        this.goneSeen.delete(id);
        this.goneSeen.add(id);
        if (this.goneSeen.size > MAX_GONE_SEEN) {
          const oldest = this.goneSeen.values().next().value;
          if (oldest !== undefined) this.goneSeen.delete(oldest);
        }
      }
    }
    for (const commit of change.committed) this.committed(commit);
    // Review 1 of #338, N2: a file a check found a subagent's change out of may hold it again.
    for (const { file } of change.filesystem) this.fileChanged(file);
    // Review 2 of #338, M1: so may every file after a revert in a subagent's own chat.
    this.revertsChanged(change);
    if (change.reset) {
      this.later(...this.roots());
      return;
    }
    // A task end waits for the names of its turns (M2): any change of its root may bring them.
    for (const id of change.sessionIDs) if (this.pending.has(id)) this.later(id);
    // #322 (review 2, R2-M2, R2-M3): the messages of a root with a `dropped` record, or of one of
    // its sources, may make the record count or resolve a source: the flag looks again.
    if (change.kinds.has('messages')) {
      for (const id of change.sessionIDs) {
        const root = this.droppedRoots.has(id) ? id : this.sourceRoots.get(id);
        if (root !== undefined && this.droppedRoots.has(root)) this.later(root);
      }
    }
    if (!change.kinds.has('sessions')) return;
    for (const id of change.sessionIDs) {
      // #303: a subagent a task took changed (its states, its title) or went: its root's results.
      const root = this.sourceRoots.get(id);
      const session = this.deps.store.session(id);
      if (root !== undefined && root !== id && session?.parentID !== undefined) {
        this.later(root);
        continue;
      }
      if (root !== undefined && root !== id && session === undefined) {
        this.reviewedGone(root, id);
        if (!this.deps.store.session(id)) {
          for (const key of this.seenKeys(root)) this.emit(root, key);
        }
        this.later(root);
        continue;
      }
      if (!this.deps.store.session(id)) {
        this.marks.delete(id);
        this.live.delete(id);
        this.pending.delete(id);
        this.told.delete(id);
        this.metadataSeen.delete(id);
        this.forgetRoot(id);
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
    // #332 (R2-M4): a commit in a subagent's own chat may cut a source of its root's tasks.
    this.rekey(commit);
    const patches = new Map<string, TaskPatch>();
    const touched: string[] = [];
    const live = this.live.get(sessionID);
    const reads = { left: MAX_DROP_READS };
    const users = this.deps.store
      .reviewTurns(sessionID)
      .filter((turn) => turn.synthetic !== true && !isUnnamed(turn.id) && isBefore(turn.id, to));
    for (const task of this.tasksOf(sessionID)) {
      if (!isBefore(task.from, to)) {
        this.seen.delete(`${sessionID}\u0000${rangeKey(task.from, task.to)}`);
        // #322: the commit takes the task's root turns, not its subagents' changes.
        // #332: what the check of the staged revert found out of its files, for this boundary.
        const check = this.restoredChecks.get(`${sessionID}\u0000${task.from}`);
        this.restoredChecks.delete(`${sessionID}\u0000${task.from}`);
        const out = check?.boundary === to ? check.out : undefined;
        const kept = this.dropTask(sessionID, task, reads, out);
        patches.set(
          task.from,
          kept?.patch ??
            gonePatch(
              task,
              this.reviewOf(sessionID).tasks[task.from],
              this.liveOf(sessionID, task)?.counted,
            ),
        );
        if (kept) {
          this.keepLive(sessionID, kept.task);
          this.droppedRoots.add(sessionID);
        } else live?.delete(task.from);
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
      // #303: a commit in the root takes back none of its subagents' turns.
      // #343 (review 2 of #344): made from this window's copy of the record (`baseTo`, `base`,
      // `baseCounts`), so a source or a count another window wrote since stays (over-mark).
      if (task.to !== undefined) patch.baseTo = task.to;
      if (task.subagents !== undefined) {
        patch.subagents = task.subagents;
        patch.base = task.subagents;
      }
      if (task.moreSubagents !== undefined) patch.moreSubagents = task.moreSubagents;
      if (task.moreFiles !== undefined) patch.moreFiles = task.moreFiles;
      patch.baseCounts = countsRead(task, this.reviewOf(sessionID).tasks[task.from]);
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
        if (seen.subagents) kept.subagents = seen.subagents;
        if (seen.others) kept.others = seen.others;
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
   * A task whose root turns a commit took back (#322): the record (`dropped`) and this window's
   * task that keep what is still to review of its subagents' changes, which the commit leaves on
   * disk (#331, never hidden or silently cleared):
   * - Its sources whose sessions are still there, and this window's descendants past
   *   `MAX_TASK_SUBAGENTS` whose sessions are still there (`Others.sources`): their own chats
   *   resolve them. Those past the record's cap stay this window's (`held`), counted in the record.
   * - Counted (`moreSubagents`, `moreFiles`): what no chat can resolve, as it has no rows any more
   *   and no Accept all: its deleted subagents (and those deleted past the cap), its descendants
   *   with no user turn in it and those folded past `MAX_KEPT_DELETED` (`Others.rest`), and the
   *   record's counts beyond this window's (another window's, or after a reload). Not what this
   *   window took already: Accept all, or a row Accept of each of its files.
   * The root's `again` goes. Undefined if nothing is left (done; no source and nothing counted;
   * every source resolved and nothing counted): the record goes. Reads the sources not cached.
   */
  private dropTask(
    rootID: string,
    task: TaskRecord,
    reads: { left: number },
    checked?: ReadonlySet<string>,
  ): { patch: Exclude<TaskPatch, null>; task: LiveTask } | undefined {
    if (task.done) return undefined;
    const { store } = this.deps;
    const all = this.allSourcesOf(rootID, task).filter((source) => source.cleared !== true);
    const sources = all.filter((source) => store.session(source.sessionID) !== undefined);
    // #339 (review 1 of #344, M1; review 2, R2-N1, R2-N2): another window's re-key this window can
    // see (`allSourcesOf` took it over already for this window's live sources).
    this.takeOver(sources, task.subagents ?? []);
    // What no chat can resolve: counted, also on a path the root's own change has too: the revert
    // restored that file to the start of the root's step, which keeps a subagent's write before it,
    // and what this window's check found out of the file goes into no record (#341, review 1 of
    // #346, M2; #348 for those of "N more subagents").
    const mine = this.liveOf(rootID, task);
    // #332: the subagents' changes the staged revert took out of their files (this commit's check,
    // or the one an earlier commit of the task kept).
    const out = checked ?? mine?.restored;
    const restored = this.restoredBy(rootID, task);
    const left = { sessions: 0, files: 0 };
    const count = (open: number, unknown: boolean) => {
      if (open === 0 && !unknown) return;
      left.sessions = plus(left.sessions, 1);
      left.files = plus(left.files, Math.max(1, open + (unknown ? 1 : 0)));
    };
    // A record another window's commit wrote, or this window's own after a reload (review 1 of
    // #336, N5): its counts are what that commit could not resolve, mostly the same subagents as
    // this window's (its deleted sources too), so the larger of the two counts, never their sum.
    const theirs = (task.dropped === true || task.droppedClaim === true) && mine?.dropped !== true;
    // But a source such a record still lists existed at its commit, so its counts never hold it:
    // one deleted since adds to them (review 2 of #336, R2-N1).
    const listed = new Set(theirs ? (task.subagents ?? []).map((one) => one.session) : []);
    const since = { sessions: 0, files: 0 };
    for (const source of all) {
      if (store.session(source.sessionID) !== undefined) continue;
      // #341 (review 1 of #346, M2): what this window's check found does not go into the record.
      const files = this.deletedOpen(source, restored, undefined);
      if (files === 0) continue;
      const into = listed.has(source.sessionID) ? since : left;
      into.sessions = plus(into.sessions, 1);
      into.files = plus(into.files, files);
    }
    const others = mine?.others;
    if (others) {
      if (others.accepted !== true) {
        // #348 (review 1 of #346, M2, the issue's first comment): a path the main session changed
        // too counts here as well, as for a deleted source (`deletedOpen` without `out`): the revert
        // restores the file to the start of the main session's step, which keeps a write of the
        // subagent before it, and no check of that change goes into the record (over-mark).
        const open = (paths: Iterable<string>) =>
          [...paths].filter((path) => others.taken?.has(path) !== true).length;
        const known = new Set(sources.map((source) => source.sessionID));
        for (const source of others.sources ?? []) {
          const files = open(source.paths);
          const unknown = source.unknown === true;
          // Each of its files taken on its row: nothing left.
          if (files === 0 && !unknown) continue;
          if (store.session(source.sessionID) === undefined) count(files, unknown);
          else if (!known.has(source.sessionID)) {
            known.add(source.sessionID);
            sources.push(source);
            this.sourceRoots.set(source.sessionID, rootID);
          }
        }
        // The paths kept, less those taken on a row; and, whole, what is counted past them (the
        // paths past the `MAX_VIEW_CHANGES` kept, `more` of the index, the folded ones): no row
        // could take those (review 1 of #336, N7; over-mark).
        const { rest } = others;
        const files = rest ? open(rest.paths) + rest.files - rest.paths.size : 0;
        if (rest && files > 0) {
          left.sessions = plus(left.sessions, rest.sessions);
          left.files = plus(left.files, files);
        }
        // The counts of a task end's record beyond this window's: another window saw more (review
        // 2 of #323).
        const sessions = task.moreSubagents ?? 0;
        const more = task.moreFiles ?? 0;
        if (!theirs && (sessions > others.sessions || more > others.files)) {
          left.sessions = plus(left.sessions, Math.max(1, sessions - others.sessions));
          left.files = plus(left.files, Math.max(1, more - others.files));
        }
      }
    } else if (!theirs) {
      // Not a task this window saw end (a reload, another window's), or one this window's commit
      // took back already: the counts, but not the sources this window holds past the record's cap.
      const held = mine?.held ?? { sessions: 0, files: 0 };
      const sessions = Math.max(task.moreSubagents ?? 0, mine?.counted?.sessions ?? 0);
      const files = Math.max(task.moreFiles ?? 0, mine?.counted?.files ?? 0);
      if (sessions > held.sessions || files > held.files) {
        left.sessions = plus(left.sessions, Math.max(1, sessions - held.sessions));
        left.files = plus(left.files, Math.max(1, files - held.files));
      }
    }
    // The record names at most `MAX_DROPPED_SOURCES` (the bound of its size, #337); it counts those
    // past it (another window's sources joined with this window's), which this window holds (#331).
    const beyond = sources.slice(MAX_DROPPED_SOURCES);
    const held = {
      sessions: beyond.length,
      files: beyond.reduce((sum, source) => plus(sum, Math.max(1, source.paths.size)), 0),
    };
    if (theirs) {
      // Of the record's counts, not those of the sources this window names or holds and it does
      // not name: that commit could not name them (it did not see the task end, or they were past
      // its cap), so it counted them (review 2 of #336, R2-N2: else `held` counts twice); down to 0.
      let sessions = task.moreSubagents ?? 0;
      let files = task.moreFiles ?? 0;
      for (const source of sources) {
        if (listed.has(source.sessionID)) continue;
        sessions = Math.max(0, sessions - 1);
        files = Math.max(0, files - Math.max(1, source.paths.size));
      }
      left.sessions = Math.max(left.sessions, sessions);
      left.files = Math.max(left.files, files);
    }
    left.sessions = plus(left.sessions, since.sessions);
    left.files = plus(left.files, since.files);
    if (sources.length === 0 && left.sessions === 0) return undefined;
    // Resolved already (every source's set known and reviewed, or no longer there), nothing counted:
    // nothing left. Not by what this window's check found out of its files (#339, review 1 of
    // #338, N3): another window may have unsaved changes there that still hold those lines, so the
    // record stays for it and for a reload (over-mark); this window's task leaves them out.
    if (
      left.sessions === 0 &&
      // #359 (review 1, M3): not on the strength of an overlay.
      this.perChange?.overlaid([rootID, ...sources.map((source) => source.sessionID)]) !== true &&
      this.sourcesResolved(sources, true, out) === true &&
      (out === undefined ||
        out.size === 0 ||
        this.sourcesResolved(sources, true, undefined, false) === true)
    ) {
      return undefined;
    }
    // At most `Number.MAX_SAFE_INTEGER` (`plus`): the record reads a larger count as 1 (a poisoned
    // record's counts, review 1 of #336, N4).
    const counted = {
      sessions: plus(left.sessions, held.sessions),
      files: plus(left.files, held.files),
    };
    // #339 (review 1 of #344, M1; review 2, R2-N1): a source the record names is written as the
    // record names it (the joined view of every task end, or another window's re-key), unless this
    // window's range is narrower by a re-key it can see (its own, which the record may not show
    // yet): so the merge (`base`) sees no change of it here, and keeps what another window changed.
    const recorded = new Map((task.subagents ?? []).map((one) => [one.session, one]));
    const subagents = sources.slice(0, MAX_DROPPED_SOURCES).map((source) => {
      const entry = recorded.get(source.sessionID);
      return entry === undefined || this.rekeyShows(source.sessionID, entry, source)
        ? storedSource(source)
        : entry;
    });
    const live: LiveTask = {
      from: task.from,
      at: task.at,
      unlisted: NO_PATHS,
      dropped: true,
      subagents: sources,
    };
    if (counted.sessions > 0) live.counted = counted;
    if (held.sessions > 0) live.held = held;
    // What the revert restored, for a source deleted later (`deletedOpen`, R2-N4).
    if (mine?.rootSeen) live.rootSeen = mine.rootSeen;
    // #332: the changes the staged revert took out of their files.
    if (out !== undefined && out.size > 0) live.restored = out;
    // Without `mergeAgain`: the list is replaced by the sources left, the counts by what is counted
    // (0 removes them), and `again: []` the root's marks (its later turns are gone too).
    const patch: Exclude<TaskPatch, null> = {
      at: task.at,
      dropped: true,
      again: [],
      subagents,
      base: task.subagents ?? [],
      moreSubagents: counted.sessions,
      moreFiles: counted.files,
      // #337: what the task took over from an earlier commit is in the counts now.
      carriedSubagents: 0,
      carriedFiles: 0,
      // #343 (review 2 of #344): a count another window wrote since stays (over-mark).
      baseCounts: countsRead(task, this.reviewOf(rootID).tasks[task.from], mine?.counted),
    };
    if (task.to !== undefined) {
      live.to = task.to;
      patch.to = task.to;
    }
    // At most `MAX_DROP_READS` per commit (review 1 N3): the cache would let most of them go again
    // before the flag looks; the rest read on a change in their subagent (`sourceChanged`).
    for (const source of sources) {
      if (reads.left <= 0) break;
      if (this.deps.review.cachedChanges(source.sessionID, source.key) === undefined) {
        reads.left--;
        this.readSoon(source.sessionID, source.key);
      }
    }
    return { patch, task: live };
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
      if (mine.subagents) kept.subagents = mine.subagents;
      if (mine.others) kept.others = mine.others;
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
    // #359: edits accepted on their cards whose states are on their way into the record.
    return withAccepted(review, this.perChange?.overlay(sessionID, review));
  }

  /**
   * Whether the task's resolution rests on states still on their way into a record (#359): the
   * root's or a source's overlay. No `done` then: a write that fails leaves the rows open.
   */
  private overlaid(rootID: string, task: TaskRecord, rootReview?: StoredReview): boolean {
    if (this.perChange === undefined) return false;
    const ids = new Set([
      rootID,
      ...(this.deps.store.descendants?.(rootID) ?? []).map((one) => one.id),
      ...(task.subagents ?? []).map((source) => source.session),
    ]);
    // The root's states this write carries count as written: they go or fail with its `done`.
    return this.perChange.overlaid(
      ids,
      rootReview === undefined ? undefined : { [rootID]: rootReview },
    );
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
  if (stored.subagents !== undefined) record.subagents = stored.subagents;
  // #337: what it took over from an earlier commit counts as its own counts do.
  const sessions = sum(stored.moreSubagents, stored.carriedSubagents);
  if (sessions !== undefined) record.moreSubagents = sessions;
  const files = sum(stored.moreFiles, stored.carriedFiles);
  if (files !== undefined) record.moreFiles = files;
  if (stored.dropped === true) record.dropped = true;
  if (stored.folded === true) record.folded = true;
  return record;
};

/** Whether a task record counts anything (`moreSubagents`, `moreFiles`, with what it took over). */
const hasCounts = (task: TaskRecord): boolean =>
  (task.moreSubagents ?? 0) > 0 || (task.moreFiles ?? 0) > 0;

/**
 * What a record of a task a commit took back says, as far as a take-over reads it (review 1 of
 * #342, N8): its sources and counts.
 */
const snapshotOf = (task: TaskRecord): string =>
  JSON.stringify([
    task.to ?? null,
    (task.subagents ?? []).map((one) => one.session),
    task.moreSubagents ?? 0,
    task.moreFiles ?? 0,
  ]);

/** The key of a source in `carriedUnsure` (review 2 of #342, N-b). */
const unsureKey = (rootID: string, from: string, sessionID: string): string =>
  `${rootID}\u0000${from}\u0000${sessionID}`;

/** At most this many sessions this window saw go are kept (review 1 of #342, N6). */
const MAX_GONE_SEEN = 1_000;

/** Two counts added, at most `Number.MAX_SAFE_INTEGER` (a record reads a larger one as 1). */
const plus = (a: number, b: number): number => Math.min(Number.MAX_SAFE_INTEGER, a + b);

/** Two counts of a record added (`plus`); undefined if neither is set. */
const sum = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined && b === undefined ? undefined : plus(a ?? 0, b ?? 0);

/**
 * `others` with what a task end takes over (#337): its sessions and files on top, without paths,
 * also as what no commit can make a source of (`rest`), so that a commit of this task counts them
 * again.
 */
const withCarry = (others: Others | undefined, carry: Carry): Others => {
  const base: Others = others ?? { paths: NO_PATHS, sessions: 0, files: 0 };
  const rest = base.rest ?? { sessions: 0, files: 0, paths: NO_PATHS };
  return {
    ...base,
    sessions: plus(base.sessions, carry.sessions),
    files: plus(base.files, carry.files),
    rest: {
      ...rest,
      sessions: plus(rest.sessions, carry.sessions),
      files: plus(rest.files, carry.files),
    },
  };
};

/** A source as its task's record keeps it (#303). */
const storedSource = (source: TaskSource): StoredSource => {
  const stored: StoredSource = { session: source.sessionID, from: source.from };
  if (source.to !== undefined) stored.to = source.to;
  if (source.again !== undefined) stored.again = source.again;
  return stored;
};

/**
 * The `{more}` a row of "N more subagents" names (#334, review 2 of #335, R2-N6): how many of them
 * changed its path; all of them where the counts are not known.
 */
const moreOf = (others: Others, path: string): number =>
  others.counts?.get(path) ?? others.sessions;

/** A source's paths that changed again after it (#303): never for none. */
const sourceAgain =
  (source: TaskSource) =>
  (path: string): boolean =>
    source.again === true || (source.again !== undefined && source.again.includes(path));

/** The marks of two sources of a row, each once, in their order (#359). */
function joinMarks(
  a: readonly ViewChangeMark[] | undefined,
  b: readonly ViewChangeMark[],
): ViewChangeMark[] {
  const all = new Set([...(a ?? []), ...b]);
  return (['withoutReview', 'formatter', 'afterAccept'] as const).filter((mark) => all.has(mark));
}

/**
 * The state of a row of several sources (#303): open while any is, else discarded if any is (a
 * discarded change is out of the file), else accepted.
 */
const joinStates = (states: readonly ReviewState[]): ReviewState =>
  states.includes('unreviewed')
    ? 'unreviewed'
    : states.includes('discarded')
      ? 'discarded'
      : states.length === 0
        ? 'unreviewed'
        : 'accepted';

/**
 * How far a task result of several sources is read (#303): `loading` while any set is, `failed`
 * if any read failed (its rows of an earlier read stay), `snapshotsOff` only with no row at all.
 */
function joinViewStates(
  states: readonly ViewTaskResult['state'][],
  rows: number,
): ViewTaskResult['state'] {
  if (states.includes('loading')) return 'loading';
  if (states.includes('failed')) return 'failed';
  if (rows === 0 && states.includes('snapshotsOff')) {
    return states.every((state) => state === 'snapshotsOff' || state === 'unavailable')
      ? 'snapshotsOff'
      : 'ready';
  }
  return 'ready';
}

/**
 * The removal of the record of a task a commit took back, once nothing of it is left here (#339,
 * review 1 of #338, P1): made from this window's copy of the record (`stored`, as last read): its
 * list (`base`) and its counts (`baseCounts`), so the record stays, `dropped`, with a source or a
 * count another window wrote in it since (`orGone`; review 1 of #344, N2; over-mark).
 */
const gonePatch = (
  task: TaskRecord,
  stored: StoredTask | undefined,
  counted?: { sessions: number; files: number },
): Exclude<TaskPatch, null> => {
  const patch: Exclude<TaskPatch, null> = {
    at: task.at,
    dropped: true,
    again: [],
    subagents: [],
    base: task.subagents ?? [],
    moreSubagents: 0,
    moreFiles: 0,
    carriedSubagents: 0,
    carriedFiles: 0,
    orGone: true,
  };
  if (task.to !== undefined) patch.to = task.to;
  patch.baseCounts = countsRead(task, stored, counted);
  return patch;
};

/**
 * The counts a write of `task` was made from, for its `baseCounts` (#339, review 1 of #344, N2;
 * #343, review 2 of #344): this window's copy of the record (`stored`, as last read; none for
 * another task), and of `moreSubagents` and `moreFiles` the larger with this window's own count
 * (`counted`, a write of its own that may not be read back yet, which the record holds then). A
 * count another window changed since stays as it is now (over-mark).
 */
const countsRead = (
  task: TaskRecord,
  stored: StoredTask | undefined,
  counted?: { sessions: number; files: number },
): NonNullable<Exclude<TaskPatch, null>['baseCounts']> => {
  const read = stored !== undefined && stored.to === task.to ? stored : undefined;
  return {
    moreSubagents: Math.max(read?.moreSubagents ?? 0, counted?.sessions ?? 0),
    moreFiles: Math.max(read?.moreFiles ?? 0, counted?.files ?? 0),
    carriedSubagents: read?.carriedSubagents ?? 0,
    carriedFiles: read?.carriedFiles ?? 0,
  };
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

/** Whether an index turn counts as one with changes (#303): paths, more, or a gap after it. */
const namesFiles = (turn: IndexedTurn): boolean =>
  turn.paths.size > 0 || turn.more > 0 || turn.gapAfter === true;

/**
 * Whether the change that took a kept subagent away also brought a step of it with files that no
 * kept turn holds (#334; review 1 of #323, N1): a turn the store started and ended in the same
 * batch, which no change showed (a step of a known turn adds its ID to that turn's object, which is
 * kept). By the step's ID, not its paths: a kept turn of an earlier task may name the same file
 * (review 1 of #340, Nit 1). A step past a turn's step cap counts too (over-mark).
 */
const missedStep = (seen: SeenSubagent, id: string, stepped: readonly SteppedFiles[]): boolean =>
  stepped.some(
    (step) =>
      step.sessionID === id &&
      step.files.length > 0 &&
      !seen.turns.some((turn) => turn.steps.has(step.stepID)),
  );

/** The agent a `subagent` call names, raw (#334): escaped and cut only where it is shown. */
const callAgent = (input: unknown): string | undefined => {
  const agent =
    typeof input === 'object' && input !== null ? (input as { agent?: unknown }).agent : undefined;
  return typeof agent === 'string' && agent !== '' ? agent : undefined;
};

/**
 * Whether a session may have worked since `since` (#341; the server's clock): created, changed,
 * started or ended an execution since, or works still.
 */
const activeSince = (session: SessionRecord, since: number): boolean => {
  const { created, updated, busy, idle } = session.time;
  if (Math.max(created, updated, busy ?? -Infinity, idle ?? -Infinity) >= since) return true;
  return busy !== undefined && (idle === undefined || idle < busy);
};

/**
 * Whether a step may have changed files (#348): it names some (`files`, its snapshot's), or it has
 * not ended yet. An ended step that names none changed none.
 */
const mayChange = (message: Extract<Message, { kind: 'assistant' }>): boolean =>
  (message.files?.length ?? 0) > 0 || !message.complete;

/**
 * `SummaryDeps.history` and `.sessionExists` from the API client (#341): undefined without a
 * connection. A page as the store orders messages (oldest first); a session OpenCode answers
 * with 404 for is deleted.
 */
export function historyDeps(
  client: () => Pick<ApiClient, 'messagePage' | 'session'> | undefined,
): Required<Pick<SummaryDeps, 'history' | 'sessionExists'>> {
  return {
    history: async (sessionID, cursor) => {
      const api = client();
      if (!api) return undefined;
      const page = await api.messagePage(sessionID, cursor === undefined ? {} : { cursor });
      const messages = page.messages
        .map(parseMessage)
        .filter((message): message is Message => message !== undefined)
        .reverse()
        .sort((a, b) => a.time.created - b.time.created);
      return page.older === undefined ? { messages } : { messages, older: page.older };
    },
    sessionExists: async (sessionID) => {
      const api = client();
      if (!api) return undefined;
      try {
        return (await api.session(sessionID)) !== undefined;
      } catch (error) {
        if (error instanceof OpenCodeError && error.status === 404) return false;
        return undefined;
      }
    },
  };
}

/** The latest start of a kept subagent's turns (#323; the server's clock); -Infinity if none. */
const latestOf = (seen: SeenSubagent): number => {
  let latest = -Infinity;
  for (const turn of seen.turns) latest = Math.max(latest, turn.at);
  return latest;
};

/**
 * Whether turns that started by `latest` (the server's clock) and a gap at `gapAt` (this window's)
 * came by `end` (this window's): the turns with a margin for the two clocks (review 2 of #323,
 * Nit 2; when unsure, not: kept, over-mark).
 */
const startedBy = (latest: number, gapAt: number | undefined, end: number): boolean =>
  latest + TASK_START_SLACK_MS <= end && (gapAt ?? -Infinity) <= end;

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((path) => b.has(path));
