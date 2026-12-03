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

export function taskTree(source: TreeSource, rootID: string): TaskTree {
  const ids = [rootID, ...source.descendants(rootID).map((descendant) => descendant.id)];
  return {
    busy: ids.some((id) => source.serverStatus(id) !== 'idle'),
    inbox: source.inbox(rootID).length,
    started: Math.max(0, ...ids.map((id) => source.session(id)?.time.busy ?? 0)),
  };
}

interface RootState {
  /** A task is under way: something worked, and it has not ended yet. */
  active: boolean;
  /** Since when the tree is quiet; undefined while it is not. */
  quietSince: number | undefined;
  /** The latest execution start seen. */
  started: number;
}

export class TaskEndDetector {
  private readonly roots = new Map<string, RootState>();

  constructor(private readonly holdMs: number = TASK_END_HOLD_MS) {}

  /**
   * The state of a root's tree at `now`. The first observation of a root is a baseline: a tree
   * that is quiet then has no task, one that works has.
   */
  observe(rootID: string, tree: TaskTree, now: number): void {
    let record = this.roots.get(rootID);
    if (!record) {
      record = { active: false, quietSince: undefined, started: tree.started };
      this.roots.set(rootID, record);
    }
    const restarted = tree.started > record.started;
    record.started = Math.max(record.started, tree.started);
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
