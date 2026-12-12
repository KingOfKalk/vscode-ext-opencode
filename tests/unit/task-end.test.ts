// SPEC-SUB-04: the task-end detector, with plain numbers for the time and the state of the tree,
// and with the real store for what the tree is made of.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  childIndex,
  TASK_END_HOLD_MS,
  TaskEndDetector,
  type TaskTree,
  taskTree,
} from '../../src/notify/taskEnd';
import { SessionStore } from '../../src/store/store';
import { ev, fill, newStore, started, succeeded } from './waiting-fixture';

const quiet = (started = 0): TaskTree => ({ busy: false, inbox: 0, started });
const busy = (started = 1): TaskTree => ({ busy: true, inbox: 0, started });

describe('TaskEndDetector (SPEC-SUB-04)', () => {
  let detector: TaskEndDetector;
  beforeEach(() => {
    detector = new TaskEndDetector();
  });

  it('holds 1 s', () => {
    expect(TASK_END_HOLD_MS).toBe(1000);
  });

  it('reports no task for a root that was quiet at the first look', () => {
    detector.observe('R', quiet(), 0);
    expect(detector.poll(5_000)).toEqual([]);
    expect(detector.nextPollIn(5_000)).toBeUndefined();
  });

  it('ends the task 1 s after the tree went quiet, and reports it once', () => {
    detector.observe('R', busy(), 0);
    expect(detector.poll(60_000)).toEqual([]);
    detector.observe('R', quiet(1), 10_000);
    expect(detector.nextPollIn(10_000)).toBe(1000);
    expect(detector.poll(10_999)).toEqual([]);
    expect(detector.nextPollIn(10_400)).toBe(600);
    expect(detector.poll(11_000)).toEqual(['R']);
    expect(detector.poll(20_000)).toEqual([]);
    expect(detector.nextPollIn(20_000)).toBeUndefined();
  });

  it('does not end while a subagent works, although the parent is idle (AC-1)', () => {
    detector.observe('R', busy(1), 0);
    // The parent turn ends, the child still works: the tree is busy as a whole.
    detector.observe('R', busy(2), 5_000);
    expect(detector.poll(60_000)).toEqual([]);
    // The child ends.
    detector.observe('R', quiet(2), 70_000);
    expect(detector.poll(70_500)).toEqual([]);
    expect(detector.poll(71_000)).toEqual(['R']);
  });

  it('does not end while the inbox of the root has an undelivered entry (a background result)', () => {
    detector.observe('R', busy(1), 0);
    detector.observe('R', { busy: false, inbox: 1, started: 1 }, 1_000);
    expect(detector.poll(30_000)).toEqual([]);
    expect(detector.nextPollIn(30_000)).toBeUndefined();
    detector.observe('R', quiet(1), 31_000);
    expect(detector.poll(32_000)).toEqual(['R']);
  });

  it('waits again when a follow-up turn starts within the hold, and the task stays one task', () => {
    detector.observe('R', busy(1), 0);
    detector.observe('R', quiet(1), 1_000);
    // The result of the subagent starts a parent turn 600 ms later.
    detector.observe('R', busy(2), 1_600);
    expect(detector.poll(2_000)).toEqual([]);
    detector.observe('R', quiet(2), 3_000);
    expect(detector.poll(3_999)).toEqual([]);
    expect(detector.poll(4_000)).toEqual(['R']);
    expect(detector.poll(9_000)).toEqual([]);
  });

  it('starts the hold over for an execution that began and ended between two looks', () => {
    detector.observe('R', busy(1), 0);
    detector.observe('R', quiet(1), 1_000);
    // No look at the busy state, but `time.busy` moved on: a `session.execution.started` arrived.
    detector.observe('R', quiet(2), 1_800);
    expect(detector.poll(2_000)).toEqual([]);
    expect(detector.poll(2_799)).toEqual([]);
    expect(detector.poll(2_800)).toEqual(['R']);
  });

  it('does not start the hold again on a look that sees nothing new', () => {
    detector.observe('R', busy(1), 0);
    detector.observe('R', quiet(1), 1_000);
    detector.observe('R', quiet(1), 1_500);
    expect(detector.poll(2_000)).toEqual(['R']);
  });

  it('starts a new task with the next work, and ends it on its own', () => {
    detector.observe('R', busy(1), 0);
    detector.observe('R', quiet(1), 100);
    expect(detector.poll(1_100)).toEqual(['R']);
    detector.observe('R', busy(2), 5_000);
    detector.observe('R', quiet(2), 6_000);
    expect(detector.poll(7_000)).toEqual(['R']);
  });

  it('tracks roots apart, and forgets those that are gone', () => {
    detector.observe('A', busy(1), 0);
    detector.observe('B', busy(1), 0);
    detector.observe('A', quiet(1), 500);
    expect(detector.poll(1_500)).toEqual(['A']);
    detector.retain(new Set(['A']));
    detector.observe('B', quiet(1), 2_000);
    detector.observe('A', quiet(1), 2_000);
    expect(detector.poll(9_000)).toEqual([]);
    detector.observe('B', busy(2), 10_000);
    detector.observe('B', quiet(2), 10_100);
    expect(detector.poll(11_100)).toEqual(['B']);
  });

  it('keeps the start of the task it was active with, also after the task was reported', () => {
    expect(detector.startOf('R')).toBe(0);
    detector.observe('R', quiet(4), 0);
    expect(detector.activeRoots()).toEqual([]);
    detector.observe('R', busy(5), 100);
    expect(detector.activeRoots()).toEqual(['R']);
    expect(detector.startOf('R')).toBe(5);
    // Follow-up turns belong to the same task.
    detector.observe('R', busy(9), 200);
    detector.observe('R', quiet(9), 300);
    expect(detector.startOf('R')).toBe(5);
    expect(detector.poll(1_300)).toEqual(['R']);
    expect(detector.startOf('R')).toBe(5);
    expect(detector.activeRoots()).toEqual([]);
    detector.observe('R', busy(12), 2_000);
    expect(detector.startOf('R')).toBe(12);
    detector.forget('R');
    expect(detector.startOf('R')).toBe(0);
  });

  it('#348 (review 1 of #346, N4): when it saw a task begin, by the caller’s clock; null for a task busy at the first look, begun in a look after a resync, or an unknown root', () => {
    expect(detector.seenStartOf('R')).toBeNull();
    // Busy at the first look: begun before this detector looked.
    detector.observe('R', busy(5), 100);
    expect(detector.seenStartOf('R')).toBeNull();
    detector.observe('R', quiet(5), 200);
    expect(detector.poll(1_200)).toEqual(['R']);
    // Quiet, then busy in a look: seen at that look's time, also after the task was reported.
    detector.observe('R', busy(50), 2_000);
    detector.observe('R', busy(60), 2_500);
    expect(detector.seenStartOf('R')).toBe(2_000);
    detector.observe('R', quiet(60), 3_000);
    expect(detector.poll(4_000)).toEqual(['R']);
    expect(detector.seenStartOf('R')).toBe(2_000);
    // Begun in a look after a resync: what came before was not seen.
    detector.observe('R', busy(70), 5_000, true);
    expect(detector.seenStartOf('R')).toBeNull();
    detector.forget('R');
    expect(detector.seenStartOf('R')).toBeNull();
  });

  it('does not take a newer start for a restart on a look after a resync, but a busy tree still is work', () => {
    detector.observe('R', quiet(1), 0);
    // The snapshot's record has a newer start: its time is the server's, not that of an event.
    detector.observe('R', quiet(8), 5_000, true);
    expect(detector.activeRoots()).toEqual([]);
    expect(detector.poll(60_000)).toEqual([]);
    detector.observe('R', busy(8), 61_000, true);
    expect(detector.activeRoots()).toEqual(['R']);
    detector.observe('R', quiet(8), 62_000, true);
    expect(detector.poll(63_000)).toEqual(['R']);
  });

  it('takes a different hold', () => {
    const slow = new TaskEndDetector(5_000);
    slow.observe('R', busy(), 0);
    slow.observe('R', quiet(1), 100);
    expect(slow.poll(5_099)).toEqual([]);
    expect(slow.poll(5_100)).toEqual(['R']);
  });
});

describe('taskTree', () => {
  let store: SessionStore;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    store = newStore();
    fill(store, [{ id: 'R' }, { id: 'C', parentID: 'R' }, { id: 'G', parentID: 'C' }, { id: 'X' }]);
  });

  it('is quiet for a tree that never ran', () => {
    expect(taskTree(store, 'R')).toEqual({ busy: false, inbox: 0, started: 0 });
  });

  it('is busy while the root or any descendant works, with the latest start in the tree', () => {
    started(store, 'G');
    expect(taskTree(store, 'R')).toEqual({ busy: true, inbox: 0, started: 100_000 });
    vi.setSystemTime(101_000);
    started(store, 'R');
    expect(taskTree(store, 'R')).toEqual({ busy: true, inbox: 0, started: 101_000 });
    succeeded(store, 'R');
    expect(taskTree(store, 'R').busy).toBe(true);
    succeeded(store, 'G');
    expect(taskTree(store, 'R')).toEqual({ busy: false, inbox: 0, started: 101_000 });
    // Another tree is not part of it.
    expect(taskTree(store, 'X')).toEqual({ busy: false, inbox: 0, started: 0 });
  });

  it('reads the same tree from an index of the children, without asking the source for them', () => {
    started(store, 'G');
    const descendants = vi.spyOn(store, 'descendants');
    const index = childIndex(store.sessions());
    expect(taskTree(store, 'R', index)).toEqual(taskTree(store, 'R'));
    expect(taskTree(store, 'X', index)).toEqual({ busy: false, inbox: 0, started: 0 });
    // Only the call of the line before: the indexed reads never ask.
    expect(descendants).toHaveBeenCalledTimes(1);
  });

  it('counts the undelivered inbox entries of the root', () => {
    store.applyEvent(
      ev('session.inbox.enqueued', {
        sessionID: 'R',
        inboxID: 'inb_1',
        item: { type: 'synthetic', payload: { text: '<background-result>' }, delivery: 'steer' },
      }),
    );
    expect(taskTree(store, 'R').inbox).toBe(1);
    store.applyEvent(ev('session.inbox.delivered', { sessionID: 'R', inboxID: 'inb_1' }));
    expect(taskTree(store, 'R').inbox).toBe(0);
  });
});
