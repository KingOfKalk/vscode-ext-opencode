// The task-end detector (SPEC-SUB-04): when does the work of a root session, with all its
// subagents, end? Pure: no VS Code API, no timers. The caller feeds it the state of each root's
// tree with the time of the observation and asks it which tasks ended; the unit tests drive it with
// plain numbers. The "finished" notification (SPEC-PERM-07) uses it, and so will the review manager
// (SPEC-CHG-10, v0.5.0).
//
// A task of root session R ends when all of these hold (SPEC-SUB-04):
// - R and every descendant have the server status `idle`;
// - R has no undelivered inbox entry (a background result of a subagent waits there, and starts a
//   parent turn once delivered);
// - no `session.execution.started` arrived for R or a descendant after the last idle (the store
//   keeps the time of the last one in `time.busy`, so a turn that began and ended between two
//   observations still restarts the wait);
// - and this has held for 1 s.
//
// The detector also keeps when the task started (the latest execution start when it became
// active). A caller that wants "the task ended well" compares the root's last idle with it: a
// root that did not run since (the instance ended, or a message went straight to a subagent) has
// an older idle and no task result.

import type { ServerStatus } from '../store/model';

/** SPEC-SUB-04: how long the tree must stay quiet. */
export const TASK_END_HOLD_MS = 1000;

/** What the detector needs of the tree of one root session. */
export interface TaskTree {
  /** The root or a descendant has the server status `busy` or `retry`. */
  busy: boolean;
  /** Undelivered inbox entries of the root. */
  inbox: number;
  /** The latest `time.busy` (an execution start) in the tree; 0 if none ever started. */
  started: number;
}

/** What `taskTree` reads of the session store (`SessionStore` has all of it). */
export interface TreeSource {
  serverStatus(id: string): ServerStatus;
  descendants(id: string): { id: string }[];
  session(id: string): { time: { busy?: number } } | undefined;
  inbox(id: string): readonly unknown[];
}

/** The children of each session, built once for all the roots of one look. */
export type ChildIndex = ReadonlyMap<string, readonly { id: string; time: { busy?: number } }[]>;

export function childIndex(
  sessions: readonly { id: string; parentID?: string; time: { busy?: number } }[],
): ChildIndex {
  const index = new Map<string, { id: string; time: { busy?: number } }[]>();
  for (const session of sessions) {
    if (session.parentID === undefined) continue;
    const children = index.get(session.parentID) ?? [];
    children.push(session);
    index.set(session.parentID, children);
  }
  return index;
}

/**
 * The tree of a root. With an `index` it walks the children from there (no scan of all sessions
 * per root); without, it asks the source.
 */
export function taskTree(source: TreeSource, rootID: string, index?: ChildIndex): TaskTree {
  if (!index) {
    const ids = [rootID, ...source.descendants(rootID).map((descendant) => descendant.id)];
    return {
      busy: ids.some((id) => source.serverStatus(id) !== 'idle'),
      inbox: source.inbox(rootID).length,
      started: Math.max(0, ...ids.map((id) => source.session(id)?.time.busy ?? 0)),
    };
  }
  let busy = source.serverStatus(rootID) !== 'idle';
  let started = source.session(rootID)?.time.busy ?? 0;
  const seen = new Set([rootID]);
  const pending = [rootID];
  while (pending.length > 0) {
    for (const child of index.get(pending.pop() ?? '') ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      pending.push(child.id);
      busy ||= source.serverStatus(child.id) !== 'idle';
      started = Math.max(started, child.time.busy ?? 0);
    }
  }
  return { busy, inbox: source.inbox(rootID).length, started };
}

interface RootState {
  /** A task is under way: something worked, and it has not ended yet. */
  active: boolean;
  /** Since when the tree is quiet; undefined while it is not. */
  quietSince: number | undefined;
  /** The latest execution start seen. */
  started: number;
  /** The latest execution start when the current or last task became active. */
  taskStart: number;
  /**
   * When this detector saw that task become active (the caller's clock, `now`): undefined if it
   * was active at the root's first look or became so in a look after a resync, where what came
   * before was not seen (#348, review 1 of #346, N4).
   */
  seenStart: number | undefined;
}

export class TaskEndDetector {
  private readonly roots = new Map<string, RootState>();

  constructor(private readonly holdMs: number = TASK_END_HOLD_MS) {}

  /**
   * The state of a root's tree at `now`. The first observation of a root is a baseline: a tree
   * that is quiet then has no task, one that works has. A look after a resync (`reset`) never
   * counts a newer start as a restart: the times of a snapshot (the server's record) and those of
   * live events differ, and a turn that began and ended meanwhile is not told.
   */
  observe(rootID: string, tree: TaskTree, now: number, reset = false): void {
    let record = this.roots.get(rootID);
    const baseline = record === undefined;
    if (!record) {
      record = {
        active: false,
        quietSince: undefined,
        started: tree.started,
        taskStart: 0,
        seenStart: undefined,
      };
      this.roots.set(rootID, record);
    }
    const restarted = !reset && tree.started > record.started;
    record.started = Math.max(record.started, tree.started);
    const becomesActive = !record.active && (tree.busy || tree.inbox > 0 || restarted);
    if (becomesActive) {
      record.taskStart = record.started;
      record.seenStart = baseline || reset ? undefined : now;
    }
    if (tree.busy || tree.inbox > 0) {
      record.active = true;
      record.quietSince = undefined;
    } else if (restarted) {
      // A turn began and ended unseen: the wait starts over.
      record.active = true;
      record.quietSince = now;
    } else if (record.active && record.quietSince === undefined) {
      record.quietSince = now;
    }
  }

  /** The roots whose task ended by `now`; each task is reported once. */
  poll(now: number): string[] {
    const ended: string[] = [];
    for (const [rootID, record] of this.roots) {
      if (!record.active || record.quietSince === undefined) continue;
      if (now - record.quietSince < this.holdMs) continue;
      record.active = false;
      record.quietSince = undefined;
      ended.push(rootID);
    }
    return ended;
  }

  /** The roots with a task under way. */
  activeRoots(): string[] {
    return [...this.roots].filter(([, record]) => record.active).map(([rootID]) => rootID);
  }

  /**
   * The execution start the root's latest task began with (also after it was reported): the root
   * ran in that task only if its last idle is not older. 0 for an unknown root.
   */
  startOf(rootID: string): number {
    return this.roots.get(rootID)?.taskStart ?? 0;
  }

  /**
   * When this detector saw the root's latest task begin (the caller's clock), null if it did not:
   * the task worked at the root's first look, or began in a look after a resync, or the root is
   * unknown (#348, review 1 of #346, N4: the task result's backstop compares it with its own clock).
   */
  seenStartOf(rootID: string): number | null {
    return this.roots.get(rootID)?.seenStart ?? null;
  }

  /** Forgets a root (a deleted session). */
  forget(rootID: string): void {
    this.roots.delete(rootID);
  }

  /** Milliseconds until the next quiet tree has held long enough; undefined if none waits. */
  nextPollIn(now: number): number | undefined {
    let next: number | undefined;
    for (const record of this.roots.values()) {
      if (!record.active || record.quietSince === undefined) continue;
      const wait = Math.max(0, record.quietSince + this.holdMs - now);
      next = next === undefined ? wait : Math.min(next, wait);
    }
    return next;
  }

  /** Forgets every root that is not in `rootIDs` (deleted sessions). */
  retain(rootIDs: ReadonlySet<string>): void {
    for (const rootID of [...this.roots.keys()]) {
      if (!rootIDs.has(rootID)) this.roots.delete(rootID);
    }
  }
}
