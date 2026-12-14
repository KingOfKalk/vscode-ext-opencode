// SPEC-PERM-06, SPEC-PERM-09 (FR-PERM-09, FR-CHG-21; #360): the saved approvals that let edits past
// review mode "per change", as the header's warning counts them. Which sessions are read (only those
// in "per change", by the project of their record), when (entering "per change", an `always` reply,
// a resync, a removal; at most once a second, one read at a time), what it shows for 0, 1, 30,
// 2,000 and more than 10,000 saved edit approvals, a failed read and an unknown project, the
// project of a session's folder, a chat editor that becomes visible, and logs
// with IDs and counts only. #387: exactly and more than 10,000 saved approvals, a resync during a
// lookup of a folder, a lookup that throws, a record without project and folder. A fake store and
// client, fake timers.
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
  let sessions: Map<string, { id: string; projectID?: string; directory?: string }>;
  /** OpenCode's project of each folder. */
  let folders: Map<string, string>;
  let lookups: string[];
  let lookupFailing: boolean;
  /** Answers of the lookups of folders, in the order they were asked: each waits for its turn. */
  let lookupGates: ((answer: string | undefined) => void)[] | undefined;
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
  let fired: number;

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
              projectOf: async (directory: string) => {
                lookups.push(directory);
                if (lookupGates) {
                  const gates = lookupGates;
                  return new Promise<string | undefined>((resolve) => gates.push(resolve));
                }
                await Promise.resolve();
                if (lookupFailing) throw new Error('lookup boom');
                return folders.get(directory);
              },
            }
          : undefined,
      perChange: (id) => perChange.has(id),
      log: {
        debug: (message) => lines.push(`debug ${message}`),
        warn: (message) => lines.push(`warn ${message}`),
      },
    });
    saved.onDidChange(() => fired++);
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
    fired = 0;
    folders = new Map();
    lookups = [];
    lookupFailing = false;
    lookupGates = undefined;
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
    expect(fired).toBe(1);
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
    // No read for a project that is no plain ID, and no lookup for a record with neither a
    // project nor a folder (#387: no guess from the workspace folder).
    expect(reads).toEqual(['prj_a']);
    expect(lookups).toEqual([]);
    failing = false;
    connected = false;
    edits.reload('prj_a');
    await tick(READ_INTERVAL_MS);
    expect(edits.view('ses_a')).toEqual({ state: 'failed' });
    connected = true;
    edits.reload('prj_a');
    await tick(READ_INTERVAL_MS);
    expect(edits.view('ses_a')).toEqual({ state: 'found', count: 1 });
    expect(lines.join('\n')).not.toMatch(/src\/|boom|\.\.\/|\/work/);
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
    // And once more a second later (OpenCode may save it after the reply arrived), then no more.
    lists.set('prj_a', [edit(1), edit(2), edit(3)]);
    await tick(READ_INTERVAL_MS);
    expect(reads).toHaveLength(4);
    expect(edits.view('ses_b')).toEqual({ state: 'found', count: 3 });
    await tick(READ_INTERVAL_MS * 3);
    expect(reads).toHaveLength(4);
    // A `once` reply reads nothing.
    listener?.(change({ settled: settled('once') }));
    await tick(READ_INTERVAL_MS * 2);
    expect(reads).toHaveLength(4);
    // A resync: every project of a session in "per change", also one that entered meanwhile.
    perChange.add('ses_x');
    lists.set('prj_x', [edit(5, 'edit', 'prj_x')]);
    listener?.(change({ reset: true }));
    await tick(READ_INTERVAL_MS);
    expect(reads.slice(4).sort()).toEqual(['prj_a', 'prj_x']);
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

  it('reads again when a chat editor becomes visible, within the limits; a change of another client shows then (review 1)', async () => {
    lists.set('prj_a', [edit(1)]);
    perChange.add('ses_a');
    const edits = start();
    await tick();
    expect(reads).toEqual(['prj_a']);
    // Another client saved an edit approval: it shows at the next read.
    lists.set('prj_a', [edit(1), edit(2)]);
    await tick(READ_INTERVAL_MS * 5);
    expect(edits.view('ses_a')).toEqual({ state: 'found', count: 1 });
    edits.shown('ses_a');
    await tick();
    expect(reads).toHaveLength(2);
    expect(edits.view('ses_a')).toEqual({ state: 'found', count: 2 });
    // Shown three times within the second: one more read, a second after the last read.
    for (let i = 0; i < 3; i++) edits.shown('ses_a');
    await tick(READ_INTERVAL_MS - 10);
    expect(reads).toHaveLength(2);
    await tick(10);
    expect(reads).toHaveLength(3);
    // A session not in "per change", or one that is no session: no read.
    edits.shown('ses_x');
    edits.shown('ses_missing');
    await tick(READ_INTERVAL_MS * 2);
    expect(reads).toHaveLength(3);
  });

  it('a session without a plain project ID reads the project of its folder, as Show and Remove do; "failed" only when the lookup failed (review 1)', async () => {
    sessions.set('ses_dir', { id: 'ses_dir', directory: '/other' });
    sessions.set('ses_root', { id: 'ses_root', directory: '/work' });
    folders.set('/other', 'prj_a');
    folders.set('/work', 'prj_w');
    lists.set('prj_a', [edit(1)]);
    lists.set('prj_w', [edit(2, 'edit', 'prj_w'), edit(3, '*', 'prj_w')]);
    perChange.add('ses_dir');
    perChange.add('ses_root');
    const edits = start();
    // While the folder is looked up: nothing shows, not "failed".
    expect(edits.view('ses_dir')).toBeUndefined();
    expect(edits.view('ses_root')).toBeUndefined();
    await tick();
    expect(lookups.sort()).toEqual(['/other', '/work']);
    expect(reads.sort()).toEqual(['prj_a', 'prj_w']);
    expect(edits.view('ses_dir')).toEqual({ state: 'found', count: 1 });
    expect(edits.view('ses_root')).toEqual({ state: 'found', count: 2 });
    // Looked up once: later reads go to the project at once.
    edits.shown('ses_dir');
    await tick(READ_INTERVAL_MS);
    expect(lookups).toHaveLength(2);
    expect(reads.filter((each) => each === 'prj_a')).toHaveLength(2);
    // A resync looks the folders up again; a lookup that fails, or no project of OpenCode or no
    // plain one: "failed", and no read.
    lookupFailing = true;
    folders.set('/work', '../prj');
    listener?.(change({ reset: true }));
    await tick(READ_INTERVAL_MS);
    expect(edits.view('ses_dir')).toEqual({ state: 'failed' });
    lookupFailing = false;
    listener?.(change({ reset: true }));
    await tick(READ_INTERVAL_MS);
    expect(edits.view('ses_dir')).toEqual({ state: 'found', count: 1 });
    expect(edits.view('ses_root')).toEqual({ state: 'failed' });
    // One read at the start, one with the first resync (the project of before stands in until its
    // new lookup throws); none after, as the lookups end in "failed".
    expect(reads.filter((each) => each === 'prj_w')).toHaveLength(2);
    // Logs name project IDs and counts, never a folder.
    expect(lines.join('\n')).not.toMatch(/\/other|\/work|boom/);
    expect(lines).toContain('warn Could not find the project of a session: Error');
  });

  it.each([
    [0, 0, undefined],
    [1, 1, { state: 'found', count: 1 }],
    [MAX_SAVED, 1, { state: 'found', count: 1 }],
    [MAX_SAVED + 5, 1, { state: 'found', count: 1, first: MAX_SAVED }],
  ])(
    '%i saved approvals in all, %i of them edit approvals at the front: what the warning claims (#387)',
    async (total, edits, view) => {
      lists.set('prj_a', [
        ...Array.from({ length: edits }, (_, i) => edit(i)),
        ...Array.from({ length: Math.max(0, total - edits) }, (_, i) => shell(1000 + i)),
      ]);
      perChange.add('ses_a');
      const warning = start();
      await tick();
      expect(warning.view('ses_a')).toEqual(view);
    },
  );

  it('more than 10,000 saved approvals and none that allows edits among the first: "0 among the first", never nothing (#387)', async () => {
    lists.set(
      'prj_a',
      Array.from({ length: MAX_SAVED + 5 }, (_, i) => shell(i)),
    );
    perChange.add('ses_a');
    const warning = start();
    await tick();
    expect(warning.view('ses_a')).toEqual({ state: 'found', count: 0, first: MAX_SAVED });
    // Exactly 10,000: all were read, none allows edits: no warning.
    lists.set(
      'prj_a',
      Array.from({ length: MAX_SAVED }, (_, i) => shell(i)),
    );
    warning.reload('prj_a');
    await tick(READ_INTERVAL_MS);
    expect(warning.view('ses_a')).toBeUndefined();
  });

  it('a record with neither a project nor a folder has no project: "failed" at once, no lookup, no guess from the workspace folder (#387)', async () => {
    folders.set('/work', 'prj_w');
    lists.set('prj_w', [edit(1, 'edit', 'prj_w')]);
    perChange.add('ses_none');
    const warning = start();
    expect(warning.view('ses_none')).toEqual({ state: 'failed' });
    await tick(READ_INTERVAL_MS * 2);
    expect(lookups).toEqual([]);
    expect(reads).toEqual([]);
    expect(warning.view('ses_none')).toEqual({ state: 'failed' });
  });

  it('a resync during a lookup: the old answer is dropped, the new lookup decides (#387)', async () => {
    sessions.set('ses_dir', { id: 'ses_dir', directory: '/other' });
    lists.set('prj_old', [edit(1, 'edit', 'prj_old')]);
    lists.set('prj_new', [edit(2, 'edit', 'prj_new'), edit(3, 'edit', 'prj_new')]);
    perChange.add('ses_dir');
    lookupGates = [];
    const gates = lookupGates;
    const warning = start();
    await tick();
    expect(lookups).toEqual(['/other']);
    expect(warning.view('ses_dir')).toBeUndefined();
    // The resync starts the lookup again (it is no longer "being looked up").
    listener?.(change({ reset: true }));
    await tick();
    expect(lookups).toEqual(['/other', '/other']);
    // The old lookup ends late, with what is now stale: nothing is stored, nothing is read.
    gates[0]?.('prj_old');
    await tick(READ_INTERVAL_MS);
    expect(reads).toEqual([]);
    expect(warning.view('ses_dir')).toBeUndefined();
    gates[1]?.('prj_new');
    await tick(READ_INTERVAL_MS);
    expect(reads).toEqual(['prj_new']);
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 2 });
    // The other way round: the old one ends after the new one: still dropped.
    lookupGates = [];
    const more = lookupGates;
    listener?.(change({ reset: true }));
    await tick();
    listener?.(change({ reset: true }));
    await tick();
    expect(more).toHaveLength(2);
    more[1]?.('prj_new');
    await tick(READ_INTERVAL_MS);
    more[0]?.('prj_old');
    await tick(READ_INTERVAL_MS);
    expect(reads.filter((each) => each === 'prj_old')).toEqual([]);
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 2 });
  });

  it('a lookup that throws is not kept as "no project": "failed" meanwhile, tried again when the editor is shown, a reply is `always` or a resync comes (#387)', async () => {
    sessions.set('ses_dir', { id: 'ses_dir', directory: '/other' });
    folders.set('/other', 'prj_a');
    lists.set('prj_a', [edit(1)]);
    perChange.add('ses_dir');
    lookupFailing = true;
    const warning = start();
    await tick();
    expect(lookups).toEqual(['/other']);
    expect(warning.view('ses_dir')).toEqual({ state: 'failed' });
    // Viewing again does not look up again (no loop), however often the warning is drawn.
    for (let i = 0; i < 5; i++) warning.view('ses_dir');
    await tick(READ_INTERVAL_MS * 3);
    expect(lookups).toEqual(['/other']);
    // The editor becomes visible: tried again, and the project is found.
    lookupFailing = false;
    warning.shown('ses_dir');
    await tick(READ_INTERVAL_MS);
    expect(lookups).toEqual(['/other', '/other']);
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 1 });
    // An `always` reply retries a failed lookup too (after a resync that failed again).
    lookupFailing = true;
    listener?.(change({ reset: true }));
    await tick(READ_INTERVAL_MS);
    expect(warning.view('ses_dir')).toEqual({ state: 'failed' });
    lookupFailing = false;
    listener?.(change({ settled: settled('always') }));
    await tick(READ_INTERVAL_MS);
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 1 });
    // Entering "per change" again retries it as well.
    lookupFailing = true;
    listener?.(change({ reset: true }));
    await tick(READ_INTERVAL_MS);
    expect(warning.view('ses_dir')).toEqual({ state: 'failed' });
    lookupFailing = false;
    perChange.delete('ses_dir');
    listener?.(change({ sessionIDs: new Set(['ses_dir']) }));
    perChange.add('ses_dir');
    listener?.(change({ sessionIDs: new Set(['ses_dir']) }));
    await tick(READ_INTERVAL_MS);
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 1 });
    expect(lines.join('\n')).not.toMatch(/\/other|lookup boom/);
  });

  it('a lookup that threw, then a resync, then an answer: found; one warning for the throw, none that the project is "not known" (#387)', async () => {
    sessions.set('ses_dir', { id: 'ses_dir', directory: '/other' });
    folders.set('/other', 'prj_a');
    lists.set('prj_a', [edit(1)]);
    perChange.add('ses_dir');
    lookupFailing = true;
    const warning = start();
    await tick();
    expect(warning.view('ses_dir')).toEqual({ state: 'failed' });
    expect(lines).toEqual(['warn Could not find the project of a session: Error']);
    lookupFailing = false;
    listener?.(change({ reset: true }));
    await tick(READ_INTERVAL_MS);
    expect(lookups).toEqual(['/other', '/other']);
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 1 });
    expect(lines.filter((line) => line.startsWith('warn'))).toHaveLength(1);
  });

  it('a resync keeps the project a folder had until its new lookup answers; the answer, "no project" or a throw replaces it (#387)', async () => {
    sessions.set('ses_dir', { id: 'ses_dir', directory: '/other' });
    folders.set('/other', 'prj_a');
    lists.set('prj_a', [edit(1), edit(2)]);
    lists.set('prj_b', [edit(3, 'edit', 'prj_b')]);
    perChange.add('ses_dir');
    const warning = start();
    await tick();
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 2 });
    // The warning does not vanish while the lookup after a resync runs.
    lookupGates = [];
    const gates = lookupGates;
    listener?.(change({ reset: true }));
    await tick();
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 2 });
    // The new answer names another project: that one counts from then on.
    gates[0]?.('prj_b');
    await tick(READ_INTERVAL_MS);
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 1 });
    // The next resync: the lookup finds no project: "failed", not the old project.
    listener?.(change({ reset: true }));
    await tick();
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 1 });
    gates[1]?.(undefined);
    await tick(READ_INTERVAL_MS);
    expect(warning.view('ses_dir')).toEqual({ state: 'failed' });
    // A resync after "no project": nothing to keep, nothing shows until the lookup answers.
    listener?.(change({ reset: true }));
    await tick();
    expect(warning.view('ses_dir')).toBeUndefined();
    gates[2]?.('prj_a');
    await tick(READ_INTERVAL_MS);
    expect(warning.view('ses_dir')).toEqual({ state: 'found', count: 2 });
  });

  it('an empty folder is no folder: "failed", no lookup (#387)', async () => {
    sessions.set('ses_empty', { id: 'ses_empty', directory: '' });
    folders.set('', 'prj_a');
    perChange.add('ses_empty');
    const warning = start();
    await tick(READ_INTERVAL_MS);
    expect(warning.view('ses_empty')).toEqual({ state: 'failed' });
    expect(lookups).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('an answer without a project is kept until the next resync (a lookup that failed is not the same)', async () => {
    sessions.set('ses_dir', { id: 'ses_dir', directory: '/other' });
    perChange.add('ses_dir');
    const warning = start();
    await tick();
    expect(warning.view('ses_dir')).toEqual({ state: 'failed' });
    warning.shown('ses_dir');
    await tick(READ_INTERVAL_MS);
    expect(lookups).toEqual(['/other']);
    folders.set('/other', 'prj_a');
    listener?.(change({ reset: true }));
    await tick(READ_INTERVAL_MS);
    expect(lookups).toEqual(['/other', '/other']);
    expect(warning.view('ses_dir')).toBeUndefined();
  });

  it('dispose stops the reads and the listeners', async () => {
    perChange.add('ses_a');
    const edits = start();
    edits.dispose();
    await tick(READ_INTERVAL_MS * 2);
    expect(reads).toEqual([]);
    expect(listener).toBeUndefined();
    expect(fired).toBe(0);
  });
});
