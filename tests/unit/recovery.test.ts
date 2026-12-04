// SPEC-INST-07, -08: the running set, the detection of interrupted sessions after a new instance,
// and the session side of Stop and Restart. A real session store, a fake instance source and
// workspace state, fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import type { InstanceState } from '../../src/instance/manager';
import type { RunningInstance } from '../../src/instance/process';
import {
  looksRunning,
  MAX_STORED_IDS,
  type Persisted,
  type RecoveryDeps,
  readIds,
  readTimes,
  RUNNING_SET_WRITE_MS,
  SessionRecovery,
  STOP_WAIT_MS,
} from '../../src/instance/recovery';
import { SessionStore } from '../../src/store/store';
import type { SessionRecord } from '../../src/store/model';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

/** A workspace state value in memory that records its writes. */
class Memory<T> implements Persisted<T> {
  saves: (T | undefined)[] = [];
  constructor(public value: unknown = undefined) {}
  load(): unknown {
    return this.value;
  }
  save(value: T | undefined): Promise<void> {
    this.value = value;
    this.saves.push(value);
    return Promise.resolve();
  }
}

const instance = (index: number) => ({ pid: index }) as unknown as RunningInstance;

let store: SessionStore;
let source: { state: InstanceState; instance: RunningInstance | undefined };
let running: Memory<string[]>;
let stopped: Memory<Record<string, number>>;
let marked: Memory<Record<string, number>>;
let lines: string[];
let recovery: SessionRecovery;
let instances = 0;

const log = {
  info: (message: string) => lines.push(`info ${message}`),
  warn: (message: string) => lines.push(`warn ${message}`),
  debug: (message: string) => lines.push(`debug ${message}`),
};

function create(extra: Partial<RecoveryDeps> = {}): SessionRecovery {
  recovery = new SessionRecovery({
    store,
    source,
    running,
    stopped,
    interrupted: marked,
    log,
    ...extra,
  });
  return recovery;
}

/** A session record as `GET /api/session` returns it. */
const record = (id: string, time: Json = {}, extra: Json = {}): Json => ({
  id,
  time: { created: 1, updated: 1, ...(time as object) },
  ...(extra as object),
});

/** A new instance runs and its first snapshot comes, as the connection does it. */
function newInstance(sessions: Json[], active: string[] = [], permissions: Json[] = []): void {
  source.instance = instance(++instances);
  source.state = 'running';
  store.batch(() => {
    store.applySnapshot({
      sessions,
      active: Object.fromEntries(active.map((id) => [id, { type: 'running' }])),
      permissions,
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    recovery.afterSnapshot(true);
  });
}

/** The instance ends (a crash, a kill): the store sets everything idle. */
function instanceEnds(): void {
  source.state = 'restarting';
  source.instance = undefined;
  store.instanceEnded();
}

const start = (id: string) => store.applyEvent(ev('session.execution.started', { sessionID: id }));
const end = (id: string, reason?: string) =>
  store.applyEvent(
    reason
      ? ev('session.execution.interrupted', { sessionID: id, reason })
      : ev('session.execution.succeeded', { sessionID: id }),
  );
const child = (id: string, parentID: string) =>
  store.applyEvent(
    ev('session.created', { sessionID: id, parentID, projectID: 'p', location: {}, slug: id }),
  );
const interrupted = () =>
  store
    .sessions()
    .filter((session) => store.hasFlag(session.id, 'interrupted'))
    .map((session) => session.id)
    .sort();

beforeEach(() => {
  vi.useFakeTimers();
  store = new SessionStore({ debug: () => undefined, warn: () => undefined });
  source = { state: 'idle', instance: undefined };
  running = new Memory();
  stopped = new Memory();
  marked = new Memory();
  lines = [];
});

afterEach(async () => {
  await recovery.dispose();
  vi.useRealTimers();
});

describe('the running set (SPEC-INST-07)', () => {
  it('follows the statuses of the live instance; a burst is one write, the last state wins', async () => {
    create();
    newInstance([record('ses_1'), record('ses_2'), record('ses_3')]);
    expect(running.saves).toEqual([]);
    // The first trigger after the snapshot wrote nothing (no change), but opened the interval.
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    start('ses_1');
    expect(running.saves).toEqual([['ses_1']]);
    start('ses_2');
    start('ses_3');
    end('ses_1');
    expect(running.saves).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(running.saves).toEqual([['ses_1'], ['ses_2', 'ses_3']]);
    end('ses_2');
    end('ses_3');
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    // Empty: removed from the workspace state.
    expect(running.saves.at(-1)).toBeUndefined();
    expect(running.value).toBeUndefined();
  });

  it('200 sessions starting at once are one write of 200 IDs', async () => {
    create();
    const ids = Array.from({ length: 200 }, (_, index) => `ses_${String(index)}`);
    newInstance(ids.map((id) => record(id)));
    store.batch(() => ids.forEach(start));
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(running.saves).toEqual([ids]);
  });

  it('a retry counts as running; children are in the set too', async () => {
    create();
    newInstance([record('ses_1')]);
    child('ses_c', 'ses_1');
    start('ses_1');
    start('ses_c');
    store.applyEvent(ev('session.retry.scheduled', { sessionID: 'ses_1', attempt: 1, at: 5 }));
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(recovery.runningIds).toEqual(['ses_1', 'ses_c']);
  });

  it('an instance end does not clear it (the store sets everything idle)', async () => {
    create();
    newInstance([record('ses_1')]);
    start('ses_1');
    instanceEnds();
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(recovery.runningIds).toEqual(['ses_1']);
    expect(running.value).toEqual(['ses_1']);
  });

  it('a turn that ends `interrupted` with the reason `shutdown` while the instance runs is a cancel: it leaves the set, and the fallback skips it', async () => {
    vi.setSystemTime(30_000);
    create();
    newInstance([record('ses_1'), record('ses_2')]);
    start('ses_1');
    start('ses_2');
    end('ses_1', 'shutdown');
    end('ses_2');
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(recovery.runningIds).toEqual([]);
    // OpenCode writes no `time.idle` for it: the stopped set has it; a `succeeded` turn is not.
    expect(stopped.value).toEqual({ ses_1: 30_000 });
    // The next instance marks nothing: the record still has the reject's turn open.
    instanceEnds();
    newInstance([
      record('ses_1', { busy: 29_000 }),
      record('ses_2', { busy: 29_000, idle: 30_000 }, { outcome: 'succeeded' }),
    ]);
    expect(interrupted()).toEqual([]);
    expect(store.displayStatus('ses_1')).toBe('idle');
    // Its next turn, cut off by a kill: marked again.
    instanceEnds();
    newInstance([record('ses_1', { busy: 40_000 }), record('ses_2')]);
    expect(interrupted()).toEqual(['ses_1']);
  });

  it('a subagent’s cancelled turn is not stored (the fallback reads roots only)', async () => {
    create();
    newInstance([record('ses_1')]);
    child('ses_c', 'ses_1');
    start('ses_c');
    end('ses_c', 'shutdown');
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(stopped.saves).toEqual([]);
  });

  it('dispose writes what waits', async () => {
    create();
    newInstance([record('ses_1'), record('ses_2')]);
    start('ses_1');
    start('ses_2');
    await recovery.dispose();
    expect(running.value).toEqual(['ses_1', 'ses_2']);
  });

  it('a failing write is logged and does not throw', async () => {
    running.save = () => Promise.reject(new Error('disk full'));
    create();
    newInstance([record('ses_1')]);
    start('ses_1');
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(lines).toContain('warn Saving the running sessions failed: disk full');
  });
});

describe('the stored values', () => {
  it('readIds: strings only, each once, the newest 1000; anything else is empty', () => {
    expect(readIds(undefined)).toEqual([]);
    expect(readIds({ ses_1: true })).toEqual([]);
    expect(readIds('ses_1')).toEqual([]);
    expect(readIds([])).toEqual([]);
    expect(readIds(['ses_1'])).toEqual(['ses_1']);
    expect(readIds(['ses_1', 2, null, '', 'ses_1', 'x'.repeat(300), 'ses_2'])).toEqual([
      'ses_1',
      'ses_2',
    ]);
    const huge = Array.from({ length: 5000 }, (_, index) => `ses_${String(index)}`);
    expect(readIds(huge)).toEqual(huge.slice(-MAX_STORED_IDS));
  });

  it('readTimes: session IDs with a finite time', () => {
    expect(readTimes(undefined)).toEqual(new Map());
    expect(readTimes([1, 2])).toEqual(new Map());
    expect(readTimes({ ses_1: 5, ses_2: 'x', ses_3: Number.NaN, '': 1 })).toEqual(
      new Map([['ses_1', 5]]),
    );
  });

  it('a corrupt running set is ignored, logged, and written again clean', async () => {
    running = new Memory({ ses_1: true });
    create();
    expect(lines).toContain('warn The stored running sessions were not a list; they are ignored');
    newInstance([record('ses_1')]);
    expect(interrupted()).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(running.saves).toEqual([undefined]);
  });

  it('a huge running set (5000 IDs) marks only the known sessions', () => {
    running = new Memory(Array.from({ length: 5000 }, (_, index) => `ses_${String(index)}`));
    create();
    newInstance([record('ses_4999'), record('ses_0')]);
    // ses_0 is beyond the newest 1000.
    expect(interrupted()).toEqual(['ses_4999']);
  });

  it('a stale running set (the sessions are gone) marks nothing', () => {
    running = new Memory(['ses_gone']);
    create();
    newInstance([record('ses_1')]);
    expect(interrupted()).toEqual([]);
    expect(lines).toContain('info Sessions interrupted when OpenCode ended: 0');
  });
});

describe('detection after a new instance (SPEC-INST-07)', () => {
  it('0, 1 and n: the sessions of the running set that do not run now', () => {
    create();
    newInstance([record('ses_1'), record('ses_2'), record('ses_3')]);
    instanceEnds();
    newInstance([record('ses_1'), record('ses_2'), record('ses_3')]);
    expect(interrupted()).toEqual([]);
    start('ses_1');
    instanceEnds();
    newInstance([record('ses_1'), record('ses_2'), record('ses_3')]);
    expect(interrupted()).toEqual(['ses_1']);
    expect(store.displayStatus('ses_1')).toBe('interrupted');
    start('ses_2');
    start('ses_3');
    instanceEnds();
    newInstance([record('ses_1'), record('ses_2'), record('ses_3')]);
    expect(interrupted()).toEqual(['ses_1', 'ses_2', 'ses_3']);
    expect(lines).toContain('info Sessions interrupted when OpenCode ended: 3');
  });

  it('a window reload: the stored set of the window before', () => {
    running = new Memory(['ses_1', 'ses_c']);
    create();
    store.applySnapshot({
      sessions: [],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    child('ses_c', 'ses_1');
    newInstance([record('ses_1'), record('ses_c', {}, { parentID: 'ses_1' }), record('ses_2')]);
    expect(interrupted()).toEqual(['ses_1', 'ses_c']);
  });

  it('a session that runs again in the new instance is not interrupted', () => {
    running = new Memory(['ses_1']);
    create();
    newInstance([record('ses_1')], ['ses_1']);
    expect(interrupted()).toEqual([]);
    expect(recovery.runningIds).toEqual(['ses_1']);
  });

  it('the fallback: a root whose `time.busy` is after its `time.idle`, or has no idle; the outcome is not read', () => {
    create();
    newInstance([
      record('ses_open', { busy: 20, idle: 10 }),
      record('ses_first', { busy: 20 }),
      record('ses_done', { busy: 10, idle: 20 }),
      record('ses_never'),
      record('ses_child', { busy: 20, idle: 10 }, { parentID: 'ses_done' }),
      record('ses_old', { busy: 20, idle: 10 }, { outcome: 'succeeded' }),
    ]);
    expect(interrupted()).toEqual(['ses_first', 'ses_old', 'ses_open']);
  });

  it('looksRunning skips a session a Stop cancelled, until its next turn', () => {
    const session = {
      id: 's',
      time: { created: 1, updated: 1, busy: 20, idle: 10 },
    } as SessionRecord;
    expect(looksRunning(session, undefined)).toBe(true);
    expect(looksRunning(session, 25)).toBe(false);
    expect(looksRunning(session, 15)).toBe(true);
  });

  it('withdraws the pending requests of the sessions it marks, none of a running one', () => {
    running = new Memory(['ses_1', 'ses_2']);
    create();
    newInstance(
      [record('ses_1'), record('ses_2')],
      ['ses_2'],
      [
        { id: 'per_1', sessionID: 'ses_1', action: 'read', resources: [] },
        { id: 'per_2', sessionID: 'ses_2', action: 'read', resources: [] },
      ],
    );
    expect(store.permissions().map((request) => request.id)).toEqual(['per_2']);
  });

  it('a resync of the same instance (a reconnect) marks nothing', () => {
    create();
    newInstance([record('ses_1')]);
    start('ses_1');
    store.batch(() => {
      store.applySnapshot({
        sessions: [record('ses_1')],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });
      recovery.afterSnapshot(false);
    });
    expect(interrupted()).toEqual([]);
  });

  it('a session deleted while interrupted loses the flag; the set forgets it', async () => {
    running = new Memory(['ses_1']);
    create();
    newInstance([record('ses_1'), record('ses_2')]);
    expect(interrupted()).toEqual(['ses_1']);
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_1' }));
    expect(store.hasFlag('ses_1', 'interrupted')).toBe(false);
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(recovery.runningIds).toEqual([]);
  });

  it('a working session deleted leaves the running set and does not go into the stopped set', async () => {
    create();
    newInstance([record('ses_1')]);
    start('ses_1');
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_1' }));
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(recovery.runningIds).toEqual([]);
    expect(stopped.saves).toEqual([]);
  });

  it('a new turn clears the flag', () => {
    running = new Memory(['ses_1']);
    create();
    newInstance([record('ses_1')]);
    start('ses_1');
    expect(store.hasFlag('ses_1', 'interrupted')).toBe(false);
    expect(store.displayStatus('ses_1')).toBe('working');
  });
});

describe('prepareStop (SPEC-INST-08)', () => {
  /** An interrupt that ends the session's turn as OpenCode does, a tick later. */
  const sent: string[] = [];
  const interrupt = (id: string) => {
    sent.push(id);
    queueMicrotask(() => end(id, 'user'));
    return Promise.resolve();
  };
  beforeEach(() => {
    sent.length = 0;
  });

  it('0 working sessions: nothing is sent, no wait', async () => {
    create();
    newInstance([record('ses_1')]);
    const begin = Date.now();
    expect(await recovery.prepareStop(interrupt)).toEqual({ working: 0, left: 0 });
    expect(Date.now()).toBe(begin);
    expect(sent).toEqual([]);
  });

  it('1 and 2 working: interrupted, cancelled, the set cleared; the next instance marks none', async () => {
    create();
    newInstance([record('ses_1'), record('ses_2'), record('ses_3')]);
    start('ses_1');
    start('ses_2');
    expect(await recovery.prepareStop(interrupt)).toEqual({ working: 2, left: 0 });
    expect(sent.sort()).toEqual(['ses_1', 'ses_2']);
    expect(store.displayStatus('ses_1')).toBe('cancelled');
    expect(running.value).toBeUndefined();
    instanceEnds();
    newInstance([
      record('ses_1', { busy: 10, idle: 11 }),
      record('ses_2', { busy: 10, idle: 11 }),
      record('ses_3'),
    ]);
    expect(interrupted()).toEqual([]);
  });

  it('children first: the deepest level, then each level up', async () => {
    create();
    newInstance([record('ses_1'), record('ses_2')]);
    child('ses_c', 'ses_1');
    child('ses_g', 'ses_c');
    for (const id of ['ses_1', 'ses_2', 'ses_c', 'ses_g']) start(id);
    await recovery.prepareStop(interrupt);
    expect(sent).toEqual(['ses_g', 'ses_c', 'ses_1', 'ses_2']);
  });

  it('30 and 200 working: all interrupted, within the time box', async () => {
    for (const count of [30, 200]) {
      store = new SessionStore({ debug: () => undefined, warn: () => undefined });
      sent.length = 0;
      create();
      const ids = Array.from({ length: count }, (_, index) => `ses_${String(index)}`);
      newInstance(ids.map((id) => record(id)));
      store.batch(() => ids.forEach(start));
      const begin = Date.now();
      expect(await recovery.prepareStop(interrupt)).toEqual({ working: count, left: 0 });
      expect(Date.now() - begin).toBeLessThan(STOP_WAIT_MS);
      expect(sent).toHaveLength(count);
      await recovery.dispose();
    }
  });

  it('the 3 s time box: a session that does not end is left, goes into the stopped set, and the fallback skips it', async () => {
    vi.setSystemTime(50_000);
    create();
    newInstance([record('ses_1'), record('ses_2')]);
    start('ses_1');
    start('ses_2');
    const hang = (id: string) => {
      sent.push(id);
      if (id === 'ses_2') queueMicrotask(() => end(id, 'user'));
      return Promise.resolve();
    };
    const stopping = recovery.prepareStop(hang);
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS - 1);
    let report: unknown;
    void stopping.then((value) => (report = value));
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await stopping).toEqual({ working: 2, left: 1 });
    expect(stopped.value).toEqual({ ses_1: 50_000 + STOP_WAIT_MS });
    expect(running.value).toBeUndefined();
    instanceEnds();
    // OpenCode's record: the turn started before the stop and never ended.
    newInstance([record('ses_1', { busy: 49_000, idle: 40_000 }), record('ses_2')]);
    expect(interrupted()).toEqual([]);
    expect(recovery.stoppedIds.has('ses_1')).toBe(true);
    // Its next turn ends the skip.
    instanceEnds();
    newInstance([record('ses_1', { busy: 60_000, idle: 40_000 }), record('ses_2')]);
    expect(interrupted()).toEqual(['ses_1']);
    expect(recovery.stoppedIds.has('ses_1')).toBe(false);
  });

  it('without a connection (interrupt fails) the time box holds and the failure is logged without details', async () => {
    create();
    newInstance([record('ses_1')]);
    start('ses_1');
    const stopping = recovery.prepareStop(() => Promise.reject(new TypeError('secret detail')));
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS);
    expect(await stopping).toEqual({ working: 1, left: 1 });
    expect(lines).toContain('debug Interrupting a session before the stop failed: TypeError');
    expect(lines.join('\n')).not.toContain('secret detail');
  });

  it('a session that starts working again during the wait is interrupted again', async () => {
    create();
    newInstance([record('ses_1'), record('ses_2')]);
    child('ses_c', 'ses_1');
    start('ses_1');
    start('ses_c');
    let restarted = false;
    const relaunch = (id: string) => {
      sent.push(id);
      queueMicrotask(() => {
        end(id, 'user');
        // The cancelled subagent's result starts its parent once more, once.
        if (id === 'ses_1' && !restarted) {
          restarted = true;
          start('ses_1');
        }
      });
      return Promise.resolve();
    };
    const stopping = recovery.prepareStop(relaunch);
    await vi.advanceTimersByTimeAsync(0);
    expect(await stopping).toEqual({ working: 2, left: 0 });
    expect(sent).toEqual(['ses_c', 'ses_1', 'ses_1']);
  });

  it('status changes after the stop began are not the running set’s', async () => {
    create();
    newInstance([record('ses_1'), record('ses_2')]);
    start('ses_1');
    await recovery.prepareStop(interrupt);
    start('ses_2');
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(recovery.runningIds).toEqual([]);
  });
});

describe('a window without a folder (SPEC-INST-07, OS-5)', () => {
  it('marks nothing, even with a stored set and `time.busy` after `time.idle`, and stores nothing', async () => {
    running = new Memory(['ses_1']);
    marked = new Memory({ ses_2: 20 });
    stopped = new Memory({ ses_3: 5 });
    create({ detect: false });
    expect(recovery.detects).toBe(false);
    expect(lines).toContain(
      'info No workspace folder: interrupted sessions are not detected (the database is shared by all windows without a folder)',
    );
    newInstance([
      record('ses_1', { busy: 20, idle: 10 }),
      record('ses_2', { busy: 20 }),
      record('ses_3', { busy: 20, idle: 10 }),
    ]);
    expect(interrupted()).toEqual([]);
    start('ses_1');
    instanceEnds();
    newInstance([record('ses_1', { busy: 30, idle: 10 })]);
    expect(interrupted()).toEqual([]);
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    await recovery.dispose();
    expect([running.saves, marked.saves, stopped.saves]).toEqual([[], [], []]);
  });

  it('Stop still interrupts the working sessions; the stopped set is not stored', async () => {
    create({ detect: false });
    newInstance([record('ses_1')]);
    start('ses_1');
    const stopping = recovery.prepareStop(() => Promise.resolve());
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS);
    expect(await stopping).toEqual({ working: 1, left: 1 });
    expect(stopped.saves).toEqual([]);
  });
});

describe('the marked set (SPEC-INST-07)', () => {
  /** A window reload: a new store and recovery on the same workspace state. */
  async function reload(): Promise<void> {
    await recovery.dispose();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    running = new Memory(running.value);
    marked = new Memory(marked.value);
    create();
  }

  it('0, 1 and n: "Interrupted" outlives a second and third reload while the cut-off turn is the last', async () => {
    create();
    newInstance([record('ses_0')]);
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(marked.value).toBeUndefined();
    running = new Memory(['ses_1', 'ses_2', 'ses_3']);
    await reload();
    // The turns end in the record (`time.idle` later): only the running set says they ran.
    const sessions = () => [
      record('ses_0'),
      record('ses_1', { busy: 20, idle: 25 }),
      record('ses_2', { busy: 30, idle: 35 }),
      record('ses_3', { busy: 40, idle: 45 }),
    ];
    newInstance(sessions());
    expect(interrupted()).toEqual(['ses_1', 'ses_2', 'ses_3']);
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(marked.value).toEqual({ ses_1: 20, ses_2: 30, ses_3: 40 });
    expect(running.value).toBeUndefined();
    for (let round = 0; round < 2; round++) {
      await reload();
      newInstance(sessions());
      expect(interrupted()).toEqual(['ses_1', 'ses_2', 'ses_3']);
    }
  });

  it('a newer turn (another client, or while the window was closed) ends the mark', async () => {
    running = new Memory(['ses_1', 'ses_2']);
    create();
    newInstance([record('ses_1', { busy: 20, idle: 25 }), record('ses_2', { busy: 20, idle: 25 })]);
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    await reload();
    newInstance([record('ses_1', { busy: 50, idle: 55 }), record('ses_2', { busy: 20, idle: 25 })]);
    expect(interrupted()).toEqual(['ses_2']);
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(marked.value).toEqual({ ses_2: 20 });
  });

  it('a new message, or the session deleted, takes it out of the stored set', async () => {
    running = new Memory(['ses_1', 'ses_2', 'ses_3']);
    create();
    newInstance([record('ses_1'), record('ses_2'), record('ses_3')]);
    start('ses_1');
    end('ses_1');
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_2' }));
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(marked.value).toEqual({ ses_3: 0 });
    store.clearInterrupted('ses_3');
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(marked.value).toBeUndefined();
    expect([...recovery.markedIds.keys()]).toEqual([]);
  });

  it('a huge stored set (5000) keeps the newest 1000; a corrupt one is ignored', async () => {
    marked = new Memory(
      Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`ses_${String(index)}`, 0])),
    );
    create();
    newInstance([record('ses_4999'), record('ses_0')]);
    expect(interrupted()).toEqual(['ses_4999']);
    await recovery.dispose();
    marked = new Memory(['not', 'a', 'map']);
    create();
    newInstance([record('ses_1')]);
    expect(interrupted()).toEqual([]);
    expect(lines).toContain(
      'warn The stored interrupted sessions were not a map; they are ignored',
    );
    // Written again clean: the empty set removes the key.
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(marked.saves).toEqual([undefined]);
  });
});

describe('Stop before the first snapshot (SPEC-INST-08)', () => {
  it('a slow or failed first resync, then Restart: the stored set stays; the next instance detects it', async () => {
    running = new Memory(['ses_1']);
    create();
    // The instance runs, its first resync has not come (or failed).
    source.instance = instance(++instances);
    source.state = 'running';
    expect(await recovery.prepareStop(() => Promise.resolve())).toEqual({ working: 0, left: 0 });
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(running.saves).toEqual([]);
    instanceEnds();
    newInstance([record('ses_1'), record('ses_2')]);
    expect(interrupted()).toEqual(['ses_1']);
  });

  it('a Stop of an instance after the one checked leaves the set too', async () => {
    create();
    newInstance([record('ses_1')]);
    start('ses_1');
    await vi.advanceTimersByTimeAsync(RUNNING_SET_WRITE_MS);
    expect(running.value).toEqual(['ses_1']);
    instanceEnds();
    source.instance = instance(++instances);
    source.state = 'running';
    await recovery.prepareStop(() => Promise.resolve());
    expect(running.value).toEqual(['ses_1']);
  });
});

describe('prepareStop: limits and a crash (SPEC-INST-08)', () => {
  it('at most 8 interrupts on their way at once, for 30 and 200 working sessions', async () => {
    for (const count of [30, 200]) {
      store = new SessionStore({ debug: () => undefined, warn: () => undefined });
      create();
      const ids = Array.from({ length: count }, (_, index) => `ses_${String(index)}`);
      newInstance(ids.map((id) => record(id)));
      store.batch(() => ids.forEach(start));
      let inFlight = 0;
      let most = 0;
      const slow = async (id: string) => {
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        end(id, 'user');
      };
      const stopping = recovery.prepareStop(slow);
      await vi.advanceTimersByTimeAsync(STOP_WAIT_MS);
      expect(await stopping).toEqual({ working: count, left: 0 });
      expect(most).toBe(8);
      await recovery.dispose();
    }
  });

  it('the process crashes during the wait: the sessions that still worked go into the stopped set', async () => {
    vi.setSystemTime(70_000);
    create();
    newInstance([record('ses_1'), record('ses_2'), record('ses_3')]);
    start('ses_1');
    start('ses_2');
    let crash = () => {};
    const ended = new Promise<void>((resolve) => (crash = resolve));
    const stopping = recovery.prepareStop((id) => {
      if (id === 'ses_2') queueMicrotask(() => end(id, 'user'));
      return Promise.resolve();
    }, ended);
    await vi.advanceTimersByTimeAsync(100);
    // The process ends by itself: the store sets every status idle, then `exited` resolves.
    instanceEnds();
    crash();
    expect(await stopping).toEqual({ working: 2, left: 1 });
    expect(stopped.value).toEqual({ ses_1: 70_100 });
  });
});
