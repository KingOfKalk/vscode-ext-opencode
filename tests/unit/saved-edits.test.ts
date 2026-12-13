// SPEC-PERM-06, SPEC-PERM-09 (FR-PERM-09, FR-CHG-21; #360): the saved approvals that let edits past
// review mode "per change", as the header's warning counts them. Which sessions are read (only those
// in "per change", by the project of their record), when (entering "per change", an `always` reply,
// a resync, a removal; at most once a second, one read at a time), what it shows for 0, 1, 30,
// 2,000 and more than 10,000 saved edit approvals, a failed read and an unknown project, and logs
// with IDs and counts only. A fake store and client, fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Json } from '../../src/api/json';
import { MAX_SAVED } from '../../src/permissions/approvals';
import { READ_INTERVAL_MS, SavedEdits } from '../../src/permissions/savedEdits';
import type { StoreChange } from '../../src/store/state';

const edit = (i: number, action = 'edit', projectID = 'prj_a'): Json => ({
  id: `psv_${String(i).padStart(6, '0')}`,
  projectID,
  action,
  resource: `src/f${String(i)}.ts`,
  time: { created: 1_000 + i, updated: 0 },
});
const shell = (i: number): Json => ({ ...(edit(i) as Record<string, Json>), action: 'shell' });

const change = (partial: Partial<StoreChange>): StoreChange => ({
  kinds: new Set(),
  sessionIDs: new Set(),
  reset: false,
  withdrawn: { permissions: [], forms: [] },
  settled: [],
  settledForms: [],
  filesystem: [],
  committed: [],
  stepped: [],
  ...partial,
});

/** A settled permission request: only `how` counts here. */
const settled = (how: string): StoreChange['settled'] =>
  [{ how }] as unknown as StoreChange['settled'];

describe('SavedEdits (SPEC-PERM-06, #360)', () => {
  let sessions: Map<string, { id: string; projectID?: string }>;
  let perChange: Set<string>;
  let lists: Map<string, Json[]>;
  let reads: string[];
  let failing: boolean;
  let connected: boolean;
  /** Makes reads wait until `release` is called. */
  let hold: Promise<void> | undefined;
  let release: () => void;
  let listener: ((change: StoreChange) => void) | undefined;
  let lines: string[];
  let saved: SavedEdits | undefined;
  let fired: string[];

  const start = () => {
    saved = new SavedEdits({
      store: {
        session: (id) => sessions.get(id),
        sessions: () => [...sessions.values()],
        onDidChange: (l) => {
          listener = l;
          return { dispose: () => (listener = undefined) };
        },
      },
      client: () =>
        connected
          ? {
              savedApprovals: async (projectID: string) => {
                reads.push(projectID);
                if (hold) await hold;
                if (failing) throw new Error('boom');
                return lists.get(projectID) ?? [];
              },
            }
          : undefined,
      perChange: (id) => perChange.has(id),
      log: {
        debug: (message) => lines.push(`debug ${message}`),
        warn: (message) => lines.push(`warn ${message}`),
      },
    });
    saved.onDidChange((projectID) => fired.push(projectID));
    return saved;
  };
  /** Advances the fake clock by `ms`, then lets the reads' promise chains run. */
  const tick = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    sessions = new Map([
      ['ses_a', { id: 'ses_a', projectID: 'prj_a' }],
      ['ses_b', { id: 'ses_b', projectID: 'prj_a' }],
      ['ses_x', { id: 'ses_x', projectID: 'prj_x' }],
      ['ses_none', { id: 'ses_none' }],
      ['ses_odd', { id: 'ses_odd', projectID: '../prj' }],
    ]);
    perChange = new Set();
    lists = new Map();
    reads = [];
    failing = false;
    connected = true;
    hold = undefined;
    release = () => undefined;
    listener = undefined;
    lines = [];
    fired = [];
  });

  afterEach(() => {
    saved?.dispose();
    saved = undefined;
    vi.useRealTimers();
  });

  it('reads nothing and shows nothing while no session is in "per change"', async () => {
    lists.set('prj_a', [edit(1)]);
    const edits = start();
    await tick(5000);
    expect(reads).toEqual([]);
    expect(edits.view('ses_a')).toBeUndefined();
  });

  it.each([
    [0, undefined],
    [1, { state: 'found', count: 1 }],
    [30, { state: 'found', count: 30 }],
    [2000, { state: 'found', count: 2000 }],
  ])('counts %i saved edit approvals among 500 of other tools', async (n, view) => {
    lists.set('prj_a', [
      ...Array.from({ length: 500 }, (_, i) => shell(100_000 + i)),
      ...Array.from({ length: n }, (_, i) => edit(i, i % 2 === 0 ? 'edit' : '*')),
    ]);
    perChange.add('ses_a');
    const edits = start();
    expect(edits.view('ses_a')).toBeUndefined();
    await tick();
    expect(reads).toEqual(['prj_a']);
    expect(edits.view('ses_a')).toEqual(view);
    expect(fired).toEqual(['prj_a']);
    // The warning is the session's in "per change" only.
    expect(edits.view('ses_b')).toBeUndefined();
  });

  it('more than 10,000 saved approvals: the count among the first 10,000', async () => {
    lists.set(
      'prj_a',
      Array.from({ length: MAX_SAVED + 3 }, (_, i) => (i % 2 === 0 ? edit(i) : shell(i))),
    );
    perChange.add('ses_a');
    const edits = start();
    await tick();
    expect(edits.view('ses_a')).toEqual({ state: 'found', count: MAX_SAVED / 2, first: MAX_SAVED });
    // None among the first 10,000, but more after them: the warning still says so.
    lists.set('prj_a', [
      ...Array.from({ length: MAX_SAVED }, (_, i) => shell(i)),
      edit(MAX_SAVED + 1),
    ]);
    edits.reload('prj_a');
    await tick(READ_INTERVAL_MS);
    expect(edits.view('ses_a')).toEqual({ state: 'found', count: 0, first: MAX_SAVED });
  });

  it('a failed read, no connection, or a project that is not known or no plain ID: "failed"; logs name IDs and counts only', async () => {
    lists.set('prj_a', [edit(1)]);
    failing = true;
    perChange.add('ses_a');
    perChange.add('ses_none');
    perChange.add('ses_odd');
    const edits = start();
    await tick();
    expect(edits.view('ses_a')).toEqual({ state: 'failed' });
    expect(edits.view('ses_none')).toEqual({ state: 'failed' });
    expect(edits.view('ses_odd')).toEqual({ state: 'failed' });
    // No read for a project that is no plain ID.
    expect(reads).toEqual(['prj_a']);
    failing = false;
    connected = false;
    edits.reload('prj_a');
    await tick(READ_INTERVAL_MS);
    expect(edits.view('ses_a')).toEqual({ state: 'failed' });
    connected = true;
    edits.reload('prj_a');
    await tick(READ_INTERVAL_MS);
    expect(edits.view('ses_a')).toEqual({ state: 'found', count: 1 });
    expect(lines.join('\n')).not.toMatch(/src\/|boom|\.\.\//);
    expect(lines).toContain('warn Could not read the saved approvals of project prj_a: Error');
    expect(lines).toContain('debug Project prj_a has 1 saved approvals that allow edits');
  });

  it('reads on entering "per change", after an `always` reply and a resync, at most once a second per project', async () => {
    lists.set('prj_a', [edit(1)]);
    const edits = start();
    perChange.add('ses_a');
    listener?.(change({ sessionIDs: new Set(['ses_a']) }));
    await tick();
    expect(reads).toEqual(['prj_a']);
    // A second session of the project enters: the read waits for the interval.
    perChange.add('ses_b');
    listener?.(change({ sessionIDs: new Set(['ses_b']) }));
    await tick(READ_INTERVAL_MS - 10);
    expect(reads).toEqual(['prj_a']);
    await tick(10);
    expect(reads).toEqual(['prj_a', 'prj_a']);
    // An `always` reply, three times within the second: one read.
    lists.set('prj_a', [edit(1), edit(2)]);
    for (let i = 0; i < 3; i++) {
      listener?.(change({ settled: settled('always') }));
    }
    await tick(READ_INTERVAL_MS);
    expect(reads).toEqual(['prj_a', 'prj_a', 'prj_a']);
    expect(edits.view('ses_b')).toEqual({ state: 'found', count: 2 });
    // A `once` reply reads nothing.
    listener?.(change({ settled: settled('once') }));
    await tick(READ_INTERVAL_MS * 2);
    expect(reads).toHaveLength(3);
    // A resync: every project of a session in "per change", also one that entered meanwhile.
    perChange.add('ses_x');
    lists.set('prj_x', [edit(5, 'edit', 'prj_x')]);
    listener?.(change({ reset: true }));
    await tick(READ_INTERVAL_MS);
    expect(reads.slice(3).sort()).toEqual(['prj_a', 'prj_x']);
    expect(edits.view('ses_x')).toEqual({ state: 'found', count: 1 });
    // A session leaves: no warning, and a reload of its project alone reads nothing.
    perChange.delete('ses_x');
    listener?.(change({ sessionIDs: new Set(['ses_x']) }));
    expect(edits.view('ses_x')).toBeUndefined();
    edits.reload('prj_x');
    await tick(READ_INTERVAL_MS * 2);
    expect(reads.filter((each) => each === 'prj_x')).toHaveLength(1);
  });

  it('one read per project at a time: a request while it runs gives one more read after it', async () => {
    lists.set('prj_a', [edit(1)]);
    perChange.add('ses_a');
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const edits = start();
    await tick();
    expect(reads).toEqual(['prj_a']);
    lists.set('prj_a', [edit(1), edit(2), edit(3)]);
    for (let i = 0; i < 5; i++) edits.reload('prj_a');
    await tick(READ_INTERVAL_MS * 3);
    expect(reads).toEqual(['prj_a']);
    hold = undefined;
    release();
    await tick();
    await tick(READ_INTERVAL_MS);
    expect(reads).toEqual(['prj_a', 'prj_a']);
    expect(edits.view('ses_a')).toEqual({ state: 'found', count: 3 });
  });

  it('dispose stops the reads and the listeners', async () => {
    perChange.add('ses_a');
    const edits = start();
    edits.dispose();
    await tick(READ_INTERVAL_MS * 2);
    expect(reads).toEqual([]);
    expect(listener).toBeUndefined();
    expect(fired).toEqual([]);
  });
});
