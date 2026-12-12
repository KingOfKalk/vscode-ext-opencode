// SPEC-CHG-01, SPEC-CHG-11, decision 5 of #16: the review states in `vscodeExt.review` of the
// session's metadata. Only accepted and discarded are kept, at most 2,000 entries (older turns then
// count as accepted), every other key is kept, and a burst of states is one write.
import { describe, expect, it, vi } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import type { UpdateSessionBody } from '../../src/api/client';
import type { Json } from '../../src/api/json';
import { MetadataWriter } from '../../src/permissions/modes';
import {
  MAX_AGAIN_CHARS,
  MAX_AGAIN_PATHS,
  foldTasks,
  joinSources,
  MAX_DROPPED_SOURCES,
  MAX_TASK_SUBAGENTS,
  MAX_METADATA_CHARS,
  MAX_TASKS_CHARS,
  MAX_REVIEW_ENTRIES,
  MAX_REVIEW_TASKS,
  mergeSources,
  REVIEW_KEY,
  normalAgain,
  type ReviewState,
  ReviewStates,
  type TaskPatch,
  reviewOf,
  stateOf,
  taskDone,
  type TurnStates,
  withStates,
} from '../../src/review/states';

const turn = (at: number, files: [string, ReviewState][]): TurnStates => ({
  at,
  files: new Map(files),
});

const paths = (count: number, prefix = 'f') =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i)}.ts`);

describe('reviewOf and stateOf', () => {
  it('reads nothing from no metadata, another shape or malformed entries; unreviewed is the default', () => {
    for (const metadata of [
      undefined,
      null,
      {},
      [],
      { [REVIEW_KEY]: 'x' },
      { [REVIEW_KEY]: { turns: [] } },
      { [REVIEW_KEY]: { turns: { t1: { files: { 'a.ts': 'accepted' } } } } },
      { [REVIEW_KEY]: { turns: { t1: { at: 1, files: { 'a.ts': 'rejected', '': 'accepted' } } } } },
      JSON.parse(
        `{"${REVIEW_KEY}": {"turns": {"__proto__": {"at": 1, "files": {"a.ts": "accepted"}}}}}`,
      ),
    ]) {
      const review = reviewOf(metadata);
      expect(Object.values(review.turns).flatMap((t) => Object.keys(t.files))).toEqual([]);
      expect(stateOf(review, 't1', 'a.ts', 1)).toBe('unreviewed');
    }
  });

  it('gives the entry, else accepted for a turn at or before acceptedBefore, else unreviewed', () => {
    const review = reviewOf({
      [REVIEW_KEY]: {
        turns: { t2: { at: 20, files: { 'a.ts': 'discarded', 'b.ts': 'accepted' } } },
        acceptedBefore: 10,
      },
    });
    expect(stateOf(review, 't2', 'a.ts', undefined)).toBe('discarded');
    expect(stateOf(review, 't2', 'b.ts', undefined)).toBe('accepted');
    expect(stateOf(review, 't2', 'c.ts', undefined)).toBe('unreviewed');
    expect(stateOf(review, 't1', 'c.ts', 10)).toBe('accepted');
    expect(stateOf(review, 't1', 'c.ts', 5)).toBe('accepted');
    expect(stateOf(review, 't3', 'c.ts', 11)).toBe('unreviewed');
    expect(stateOf(review, 't3', 'c.ts', undefined)).toBe('unreviewed');
  });
});

describe('withStates', () => {
  it('writes accepted and discarded, removes an entry set back to unreviewed, and keeps every other key (other clients, the modes)', () => {
    const metadata: Json = {
      'vscodeExt.modes': { approval: 'unattended', review: 'perTask' },
      'other.client': { nested: [1, 2, 3] },
    };
    const first = withStates(
      metadata,
      new Map([
        [
          't1',
          turn(5, [
            ['a.ts', 'accepted'],
            ['b.ts', 'discarded'],
          ]),
        ],
      ]),
    );
    expect(first).toEqual({
      ...metadata,
      [REVIEW_KEY]: {
        turns: { t1: { at: 5, files: { 'a.ts': 'accepted', 'b.ts': 'discarded' } } },
      },
    });
    const second = withStates(
      first ?? {},
      new Map([
        [
          't1',
          turn(5, [
            ['a.ts', 'unreviewed'],
            ['b.ts', 'unreviewed'],
          ]),
        ],
      ]),
    );
    expect(second).toEqual({ ...metadata, [REVIEW_KEY]: { turns: {} } });
  });

  it('writes nothing when nothing changes: no states, the same state, unreviewed for no entry', () => {
    const metadata = { [REVIEW_KEY]: { turns: { t1: { at: 1, files: { 'a.ts': 'accepted' } } } } };
    expect(withStates(metadata, new Map())).toBeUndefined();
    expect(
      withStates(metadata, new Map([['t1', turn(1, [['a.ts', 'accepted']])]])),
    ).toBeUndefined();
    expect(withStates({}, new Map([['t1', turn(1, [['a.ts', 'unreviewed']])]]))).toBeUndefined();
  });

  it('keeps at most 2,000 entries: three turns of 1,000 accepted files drop the oldest, which then counts as accepted', () => {
    let metadata: Json = { other: true };
    for (const [id, at] of [
      ['t1', 10],
      ['t2', 20],
      ['t3', 30],
    ] as const) {
      metadata =
        withStates(
          metadata,
          new Map([
            [
              id,
              turn(
                at,
                paths(1000).map((path): [string, ReviewState] => [path, 'accepted']),
              ),
            ],
          ]),
        ) ?? metadata;
    }
    const review = reviewOf(metadata);
    expect(Object.keys(review.turns)).toEqual(['t2', 't3']);
    expect(review.acceptedBefore).toBe(10);
    expect(stateOf(review, 't1', 'f0.ts', 10)).toBe('accepted');
    expect(stateOf(review, 't4', 'f0.ts', 40)).toBe('unreviewed');
    expect((metadata as { other?: unknown }).other).toBe(true);
  });

  it('a single turn of 2,500 files keeps its discarded entries only; the rest count as accepted', () => {
    const files = paths(2500).map((path, i): [string, ReviewState] => [
      path,
      i % 1000 === 0 ? 'discarded' : 'accepted',
    ]);
    const written = withStates({}, new Map([['t1', turn(7, files)]]));
    const review = reviewOf(written);
    expect(review.turns.t1?.files).toEqual({
      'f0.ts': 'discarded',
      'f1000.ts': 'discarded',
      'f2000.ts': 'discarded',
    });
    expect(review.acceptedBefore).toBe(7);
    expect(stateOf(review, 't1', 'f1.ts', 7)).toBe('accepted');
    expect(stateOf(review, 't1', 'f1000.ts', 7)).toBe('discarded');
    const total = Object.values(review.turns).reduce((n, t) => n + Object.keys(t.files).length, 0);
    expect(total).toBeLessThanOrEqual(MAX_REVIEW_ENTRIES);
  });
});

/** A fake OpenCode for the writer: the session's metadata, and every write. */
function fakeOpenCode(initial: Json) {
  let metadata = initial;
  const writes: Json[] = [];
  const client = {
    session: () => Promise.resolve({ id: 'ses_a', metadata } as Json),
    updateSession: (_id: string, body: UpdateSessionBody) => {
      metadata = body.metadata as Json;
      writes.push(metadata);
      return Promise.resolve();
    },
  };
  return {
    client,
    writes,
    metadata: () => metadata,
    /** Another window's write. */
    set: (next: Json) => {
      metadata = next;
    },
  };
}

describe('ReviewStates: one write per burst, through the MetadataWriter (SPEC-CHG-11)', () => {
  it.each([1, 30, 1000])(
    'the states of %i files set in one burst are one write, with the keys of other clients kept',
    async (count) => {
      const opencode = fakeOpenCode({
        'other.client': { x: 1 },
        'vscodeExt.modes': { approval: 'unattended' },
      });
      const states = new ReviewStates(new MetadataWriter(() => opencode.client));
      const sets = paths(count).map((path, i) =>
        states.set('ses_a', 't1', 5, new Map([[path, i % 2 === 0 ? 'accepted' : 'discarded']])),
      );
      await Promise.all(sets);
      expect(opencode.writes).toHaveLength(1);
      const review = reviewOf(opencode.metadata());
      expect(Object.keys(review.turns.t1?.files ?? {})).toHaveLength(count);
      expect(opencode.metadata()).toMatchObject({
        'other.client': { x: 1 },
        'vscodeExt.modes': { approval: 'unattended' },
      });
    },
  );

  it('states set while a write runs go with the next write', async () => {
    const opencode = fakeOpenCode({});
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    const first = states.set('ses_a', 't1', 5, new Map([['a.ts', 'accepted']]));
    await first;
    const second = states.set('ses_a', 't1', 5, new Map([['b.ts', 'discarded']]));
    await second;
    expect(opencode.writes).toHaveLength(2);
    expect(reviewOf(opencode.metadata()).turns.t1?.files).toEqual({
      'a.ts': 'accepted',
      'b.ts': 'discarded',
    });
  });

  it('a write without a connection fails, and its states are not kept for later', async () => {
    let connected = false;
    const opencode = fakeOpenCode({});
    const states = new ReviewStates(
      new MetadataWriter(() => (connected ? opencode.client : undefined)),
    );
    await expect(states.set('ses_a', 't1', 5, new Map([['a.ts', 'accepted']]))).rejects.toThrow(
      'Not connected',
    );
    connected = true;
    await states.set('ses_a', 't1', 5, new Map([['b.ts', 'accepted']]));
    expect(reviewOf(opencode.metadata()).turns.t1?.files).toEqual({ 'b.ts': 'accepted' });
  });
});

describe('review 1 of the review states', () => {
  it('M9: keeps the keys of a later version, in the review object and in its turns, and turns of another shape', () => {
    const metadata: Json = {
      [REVIEW_KEY]: {
        version: 2,
        tasks: { task_1: { turns: ['t1'] } },
        acceptedBefore: 1,
        turns: {
          t1: { at: 5, files: { 'a.ts': 'accepted' }, task: 'task_1', summary: { n: 1 } },
          t2: 'a later shape',
          t3: { at: 6, task: 'task_1' },
        },
      },
    };
    const written = withStates(metadata, new Map([['t4', turn(7, [['b.ts', 'discarded']])]]), 100);
    expect(written).toEqual({
      [REVIEW_KEY]: {
        version: 2,
        tasks: { task_1: { turns: ['t1'] } },
        acceptedBefore: 1,
        turns: {
          t1: { at: 5, files: { 'a.ts': 'accepted' }, task: 'task_1', summary: { n: 1 } },
          t2: 'a later shape',
          t3: { at: 6, task: 'task_1' },
          t4: { at: 7, files: { 'b.ts': 'discarded' } },
        },
      },
    });
  });

  it('M9: a turn whose entries all go back to unreviewed stays while it has other keys', () => {
    const metadata = {
      [REVIEW_KEY]: { turns: { t1: { at: 5, files: { 'a.ts': 'accepted' }, task: 'x' } } },
    };
    expect(withStates(metadata, new Map([['t1', turn(5, [['a.ts', 'unreviewed']])]]), 100)).toEqual(
      {
        [REVIEW_KEY]: { turns: { t1: { at: 5, files: {}, task: 'x' } } },
      },
    );
  });

  it('minor 2: a state just written is never the first to go: the oldest turn written now keeps its discarded entry', () => {
    let metadata: Json = {};
    for (const [id, at] of [
      ['t2', 20],
      ['t3', 30],
    ] as const) {
      metadata =
        withStates(
          metadata,
          new Map([
            [
              id,
              turn(
                at,
                paths(1000).map((p): [string, ReviewState] => [p, 'accepted']),
              ),
            ],
          ]),
          100,
        ) ?? metadata;
    }
    metadata =
      withStates(metadata, new Map([['t1', turn(10, [['old.ts', 'discarded']])]]), 100) ?? {};
    const review = reviewOf(metadata, 100);
    expect(stateOf(review, 't1', 'old.ts', 10)).toBe('discarded');
    expect(Object.keys(review.turns).sort()).toEqual(['t1', 't3']);
  });

  it('minor 2: an acceptedBefore later than now (another clock) is ignored', () => {
    const metadata = { [REVIEW_KEY]: { turns: {}, acceptedBefore: 5_000 } };
    expect(reviewOf(metadata, 1_000).acceptedBefore).toBeUndefined();
    expect(stateOf(reviewOf(metadata, 1_000), 't1', 'a.ts', 900)).toBe('unreviewed');
    expect(reviewOf(metadata, 5_000).acceptedBefore).toBe(5_000);
  });

  it.each(['toString', 'constructor', 'hasOwnProperty', 'valueOf'])(
    'minor 3: %s as a path is a path, not an inherited key: unreviewed for it writes nothing',
    (path) => {
      expect(
        withStates({}, new Map([['t1', turn(1, [[path, 'unreviewed']])]]), 100),
      ).toBeUndefined();
      const written = withStates({}, new Map([['t1', turn(1, [[path, 'accepted']])]]), 100);
      expect(stateOf(reviewOf(written, 100), 't1', path, 1)).toBe('accepted');
      expect(stateOf(reviewOf({}, 100), 't1', path, 1)).toBe('unreviewed');
    },
  );
});

describe('verification 2 of the review states', () => {
  it.each([0, 1, 3])(
    'N6: %i file entries of a later version (another state or shape) are written back as they came',
    (count) => {
      const later: Json = Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          `later${String(i)}.ts`,
          i % 2 === 0 ? 'partial' : { state: 'accepted', hunks: [i] },
        ]),
      );
      const metadata = {
        [REVIEW_KEY]: { turns: { t1: { at: 5, files: { 'a.ts': 'accepted', ...later } } } },
      };
      const written = withStates(
        metadata,
        new Map([['t1', turn(5, [['b.ts', 'discarded']])]]),
        100,
      );
      expect(written).toEqual({
        [REVIEW_KEY]: {
          turns: { t1: { at: 5, files: { ...later, 'a.ts': 'accepted', 'b.ts': 'discarded' } } },
        },
      });
      // This version reads them as no entry.
      for (const path of Object.keys(later)) {
        expect(stateOf(reviewOf(written, 100), 't1', path, 5)).toBe('unreviewed');
      }
    },
  );

  it.each(['accepted', 'unreviewed'] as const)(
    'N6: a state set here (%s) replaces an entry of a later version',
    (state) => {
      const metadata = { [REVIEW_KEY]: { turns: { t1: { at: 5, files: { 'a.ts': 'partial' } } } } };
      const written = withStates(metadata, new Map([['t1', turn(5, [['a.ts', state]])]]), 100);
      expect(written).toEqual({
        [REVIEW_KEY]: {
          turns: state === 'accepted' ? { t1: { at: 5, files: { 'a.ts': 'accepted' } } } : {},
        },
      });
    },
  );

  it('N6: a turn with only entries of a later version stays after a write elsewhere', () => {
    const metadata = { [REVIEW_KEY]: { turns: { t1: { at: 5, files: { 'a.ts': 'partial' } } } } };
    const written = withStates(metadata, new Map([['t2', turn(6, [['b.ts', 'accepted']])]]), 100);
    expect(written).toEqual({
      [REVIEW_KEY]: {
        turns: {
          t1: { at: 5, files: { 'a.ts': 'partial' } },
          t2: { at: 6, files: { 'b.ts': 'accepted' } },
        },
      },
    });
  });

  it.each([5_000, 'soon'])(
    'N6: an acceptedBefore this version ignores (%s) is written back as it came',
    (acceptedBefore) => {
      const metadata = { [REVIEW_KEY]: { turns: {}, acceptedBefore } };
      expect(reviewOf(metadata, 1_000).acceptedBefore).toBeUndefined();
      const written = withStates(
        metadata,
        new Map([['t1', turn(900, [['a.ts', 'accepted']])]]),
        1_000,
      );
      expect(written).toEqual({
        [REVIEW_KEY]: { turns: { t1: { at: 900, files: { 'a.ts': 'accepted' } } }, acceptedBefore },
      });
    },
  );

  it('N6: a trim past the cap sets its own acceptedBefore over an ignored one', () => {
    const metadata = {
      [REVIEW_KEY]: {
        acceptedBefore: 5_000,
        turns: {
          t1: {
            at: 10,
            files: Object.fromEntries(paths(MAX_REVIEW_ENTRIES).map((p) => [p, 'accepted'])),
          },
        },
      },
    };
    const written = withStates(
      metadata,
      new Map([['t2', turn(20, [['b.ts', 'accepted']])]]),
      1_000,
    );
    expect(reviewOf(written, 1_000).acceptedBefore).toBe(10);
  });
});

describe('task records (SPEC-CHG-10, #235)', () => {
  const tasksOf = (metadata: Json | undefined) => reviewOf(metadata).tasks;

  it('reads 0 records from no metadata and keeps a record of another shape as it is', () => {
    expect(tasksOf(undefined)).toEqual({});
    const metadata: Json = {
      [REVIEW_KEY]: {
        tasks: { t1: { at: 'x' }, t2: { at: 5, to: 7 }, t3: { at: 5, done: 'yes' } },
      },
    };
    expect(tasksOf(metadata)).toEqual({});
    // A write keeps them as they were.
    const next = withStates(metadata, new Map(), 10, new Map([['t9', { at: 9 }]]));
    expect((next as Record<string, Record<string, Json>>)[REVIEW_KEY]?.tasks).toMatchObject({
      t1: { at: 'x' },
      t2: { at: 5, to: 7 },
      t3: { at: 5, done: 'yes' },
      t9: { at: 9 },
    });
  });

  it('writes 1 record with to and done, replaces it, and removes it with null', () => {
    const first = withStates({}, new Map(), 10, new Map([['t1', { at: 5, to: 't3' }]]));
    expect(tasksOf(first)).toEqual({ t1: { at: 5, to: 't3' } });
    const done = withStates(
      first ?? {},
      new Map(),
      10,
      new Map([['t1', { at: 5, to: 't3', done: true }]]),
    );
    expect(tasksOf(done)).toEqual({ t1: { at: 5, to: 't3', done: true } });
    // The same record again: no write.
    expect(
      withStates(done ?? {}, new Map(), 10, new Map([['t1', { at: 5, to: 't3', done: true }]])),
    ).toBeUndefined();
    const gone = withStates(done ?? {}, new Map(), 10, new Map([['t1', null]]));
    expect(tasksOf(gone)).toEqual({});
    // Removing a record that is not there: no write.
    expect(withStates({}, new Map(), 10, new Map([['t1', null]]))).toBeUndefined();
  });

  it('M1: the same task recorded again (another window) stays done; a new `to` does not', () => {
    const done = withStates({}, new Map(), 10, new Map([['t1', { at: 5, to: 't3', done: true }]]));
    const again = withStates(done ?? {}, new Map(), 10, new Map([['t1', { at: 7, to: 't3' }]]));
    expect(tasksOf(again)).toEqual({ t1: { at: 7, to: 't3', done: true } });
    const cut = withStates(done ?? {}, new Map(), 10, new Map([['t1', { at: 5, to: 't2' }]]));
    expect(tasksOf(cut)).toEqual({ t1: { at: 5, to: 't2' } });
  });

  it('keeps 100 records; the 101st drops the oldest, never one written now', () => {
    let metadata: Json = {};
    for (let i = 0; i < MAX_REVIEW_TASKS; i++) {
      metadata =
        withStates(metadata, new Map(), 10, new Map([[`t${String(i)}`, { at: i }]])) ?? metadata;
    }
    expect(Object.keys(tasksOf(metadata))).toHaveLength(100);
    const next = withStates(metadata, new Map(), 10, new Map([['old', { at: -1 }]]));
    const kept = tasksOf(next);
    expect(Object.keys(kept)).toHaveLength(100);
    expect(kept.old).toEqual({ at: -1 });
    expect(kept.t0).toBeUndefined();
    expect(kept.t1).toEqual({ at: 1 });
  });

  it('#286 review 1, I1: `again` is written, read back, kept by a write that does not name it, and dropped with a new `to`', () => {
    const first = withStates({}, new Map(), 10, new Map([['t1', { at: 5, again: ['a.ts'] }]]));
    expect(tasksOf(first)).toEqual({ t1: { at: 5, again: ['a.ts'] } });
    // `done` from a window that did not see the task end keeps it.
    const done = withStates(first ?? {}, new Map(), 10, new Map([['t1', { at: 5, done: true }]]));
    expect(tasksOf(done)).toEqual({ t1: { at: 5, done: true, again: ['a.ts'] } });
    // The same again: no write; another list: a write.
    expect(
      withStates(done ?? {}, new Map(), 10, new Map([['t1', { at: 5, done: true }]])),
    ).toBeUndefined();
    const other = withStates(done ?? {}, new Map(), 10, new Map([['t1', { at: 5, again: true }]]));
    expect(tasksOf(other)).toEqual({ t1: { at: 5, done: true, again: true } });
    const cut = withStates(first ?? {}, new Map(), 10, new Map([['t1', { at: 5, to: 't2' }]]));
    expect(tasksOf(cut)).toEqual({ t1: { at: 5, to: 't2' } });
  });

  it.each([
    ['0 paths', [], undefined],
    ['1 path', ['a.ts'], ['a.ts']],
    ['MAX_AGAIN_PATHS paths', paths(MAX_AGAIN_PATHS), paths(MAX_AGAIN_PATHS).sort()],
    ['MAX_AGAIN_PATHS + 1 paths', paths(MAX_AGAIN_PATHS + 1), true],
    ['a path too long to keep', ['x'.repeat(5000)], true],
  ] as const)('`again` of %s is written as %j', (_name, again, written) => {
    const next = withStates({}, new Map(), 10, new Map([['t1', { at: 5, again: [...again] }]]));
    expect(tasksOf(next).t1?.again).toEqual(written);
  });

  // #295, 3: an `again` this version cannot read keeps the task: it reads as `true`, the raw
  // value goes back as it came until a write sets `again`.
  /** 20 distinct paths of `total` characters in all (19 of 100, the last the rest). */
  const listOf = (total: number) =>
    Array.from({ length: MAX_AGAIN_PATHS }, (_, i) =>
      String(i)
        .padStart(2, '0')
        .padEnd(i === MAX_AGAIN_PATHS - 1 ? total - 100 * (MAX_AGAIN_PATHS - 1) : 100, 'x'),
    );
  const UNREADABLE: [string, unknown][] = [
    ['an empty list', []],
    ['21 paths', paths(MAX_AGAIN_PATHS + 1)],
    ['a path of 4,097 characters', ['x'.repeat(4_097)]],
    ['a number in the list', [1]],
    ['a string', 'a.ts'],
    ['an object', {}],
    ['false', false],
    ['null', null],
    ['a list one character past the character cap', listOf(MAX_AGAIN_CHARS + 1)],
  ];
  const rawTasks = (metadata: Json | undefined) =>
    ((metadata?.[REVIEW_KEY] as { tasks?: Json } | undefined)?.tasks ?? {}) as Record<string, Json>;

  it.each(UNREADABLE)(
    '#295: an `again` of %s reads as `true` and keeps the task',
    (_name, again) => {
      const metadata: Json = { [REVIEW_KEY]: { tasks: { t1: { at: 5, to: 't3', again } } } };
      const review = reviewOf(metadata);
      expect(review.otherTasks).toBeUndefined();
      expect(review.tasks.t1).toMatchObject({ at: 5, to: 't3', again: true, otherAgain: again });
      const raw = JSON.stringify(again);
      // A `done` write (no `again` named) keeps the raw value byte for byte.
      const done = withStates(
        metadata,
        new Map(),
        10,
        new Map([['t1', { at: 5, to: 't3', done: true }]]),
      );
      expect(rawTasks(done).t1?.done).toBe(true);
      expect(JSON.stringify(rawTasks(done).t1?.again)).toBe(raw);
      // So does a write of states that names no task.
      const states = withStates(metadata, new Map([['t1', turn(1, [['a.ts', 'accepted']])]]), 10);
      expect(JSON.stringify(rawTasks(states).t1?.again)).toBe(raw);
      // The task end of this window that names no list changes nothing.
      expect(
        withStates(metadata, new Map(), 10, new Map([['t1', { at: 5, to: 't3' }]])),
      ).toBeUndefined();
      // A new `again` replaces it.
      const set = withStates(
        metadata,
        new Map(),
        10,
        new Map([['t1', { at: 5, to: 't3', again: ['b.ts'] }]]),
      );
      expect(rawTasks(set).t1?.again).toEqual(['b.ts']);
      expect(reviewOf(set).tasks.t1?.otherAgain).toBeUndefined();
      // `again: []` (a commit that took every later turn away) clears it.
      const cleared = withStates(
        metadata,
        new Map(),
        10,
        new Map([['t1', { at: 5, to: 't3', again: [] }]]),
      );
      expect(rawTasks(cleared).t1).toEqual({ at: 5, to: 't3' });
    },
  );

  it('#295: 1 and 20 valid paths (also 20 of the character cap in all) still read as lists', () => {
    for (const again of [['a.ts'], paths(MAX_AGAIN_PATHS), listOf(MAX_AGAIN_CHARS)]) {
      const review = reviewOf({ [REVIEW_KEY]: { tasks: { t1: { at: 5, again } } } });
      expect(review.tasks.t1?.again).toEqual(again);
      expect(review.tasks.t1?.otherAgain).toBeUndefined();
    }
    expect(listOf(MAX_AGAIN_CHARS).join('')).toHaveLength(MAX_AGAIN_CHARS);
    // 0 paths: no `again`.
    expect(reviewOf({ [REVIEW_KEY]: { tasks: { t1: { at: 5 } } } }).tasks.t1).toEqual({ at: 5 });
  });

  // #295, 1b: task ends of several windows join their `again`.
  const againOf = (metadata: Json | undefined) => reviewOf(metadata).tasks.t1?.again;
  const end = (
    metadata: Json | undefined,
    again: true | string[] | undefined,
    extra: { to?: string } = {},
  ) =>
    withStates(
      metadata ?? {},
      new Map(),
      10,
      new Map([
        [
          't1',
          { at: 5, mergeAgain: true as const, ...(again === undefined ? {} : { again }), ...extra },
        ],
      ]),
    ) ?? metadata;

  it.each([
    ['1 window', [['a.ts']], ['a.ts']],
    ['2 windows, each a part', [['a.ts'], ['b.ts', 'a.ts']], ['a.ts', 'b.ts']],
    ['3 windows, each a part', [['c.ts'], ['a.ts'], ['b.ts']], ['a.ts', 'b.ts', 'c.ts']],
    ['a smaller list after a fuller one', [['a.ts', 'b.ts'], ['a.ts']], ['a.ts', 'b.ts']],
    ['a list and `true`', [['a.ts'], true], true],
    ['`true` and a list', [true, ['a.ts']], true],
  ] as const)('#295, 1b: task ends of %s: the union', (_name, ends, union) => {
    let metadata: Json | undefined;
    for (const again of ends) metadata = end(metadata, again as true | string[]);
    expect(againOf(metadata)).toEqual(union);
  });

  it('#295, 1b: 20 distinct paths in all are a list, 21 are `true`', () => {
    const all = paths(MAX_AGAIN_PATHS + 1);
    let metadata = end(undefined, all.slice(0, 10));
    metadata = end(metadata, all.slice(10, 20));
    expect(againOf(metadata)).toEqual(all.slice(0, 20).sort());
    metadata = end(metadata, [all[20] ?? '']);
    expect(againOf(metadata)).toBe(true);
  });

  it('#295, 1b: the union past the character cap is `true`', () => {
    const half = (c: string) => c.repeat(MAX_AGAIN_CHARS / 2);
    let metadata = end(undefined, [half('a')]);
    metadata = end(metadata, [half('b')]);
    expect(againOf(metadata)).toEqual([half('a'), half('b')]);
    metadata = end(metadata, ['c']);
    expect(againOf(metadata)).toBe(true);
  });

  it('#295, 1b: another `to`, a write without `mergeAgain` and `again: []` replace; a task end without a list keeps the record', () => {
    const first = end(undefined, ['a.ts', 'b.ts']);
    expect(againOf(end(first, ['c.ts'], { to: 't2' }))).toEqual(['c.ts']);
    const replaced = withStates(
      first ?? {},
      new Map(),
      10,
      new Map([['t1', { at: 5, again: ['c.ts'] }]]),
    );
    expect(againOf(replaced)).toEqual(['c.ts']);
    const cleared = withStates(first ?? {}, new Map(), 10, new Map([['t1', { at: 5, again: [] }]]));
    expect(againOf(cleared)).toBeUndefined();
    expect(againOf(end(first, undefined))).toEqual(['a.ts', 'b.ts']);
  });

  it('#295, 1b: the union with a raw value this version cannot read stays `true` and keeps it', () => {
    const metadata: Json = { [REVIEW_KEY]: { tasks: { t1: { at: 5, again: paths(21) } } } };
    const next = end(metadata, ['a.ts']);
    expect(againOf(next)).toBe(true);
    expect(rawTasks(next).t1?.again).toEqual(paths(21));
  });

  it('#295: `again` is written sorted, once each, and the same set in another order is no write', () => {
    const first = end(undefined, ['b.ts', 'a.ts', 'b.ts']);
    expect(rawTasks(first).t1?.again).toEqual(['a.ts', 'b.ts']);
    expect(
      withStates(first ?? {}, new Map(), 10, new Map([['t1', { at: 5, again: ['b.ts', 'a.ts'] }]])),
    ).toBeUndefined();
    // A record an older version wrote unsorted is no write either.
    const old: Json = { [REVIEW_KEY]: { tasks: { t1: { at: 5, again: ['b.ts', 'a.ts'] } } } };
    expect(
      withStates(old, new Map(), 10, new Map([['t1', { at: 5, again: ['a.ts', 'b.ts'] }]])),
    ).toBeUndefined();
  });

  it.each([
    ['no path', [], undefined],
    ['1 path', ['a.ts'], ['a.ts']],
    ['1 path of the cap', ['x'.repeat(MAX_AGAIN_CHARS)], ['x'.repeat(MAX_AGAIN_CHARS)]],
    ['1 character past the cap', ['x'.repeat(MAX_AGAIN_CHARS), 'y'], true],
    ['1 path of 4,096', ['x'.repeat(4_096)], true],
    ['21 paths', paths(21), true],
  ] as const)('#295: normalAgain of %s', (_name, input, expected) => {
    expect(normalAgain(input)).toEqual(expected);
  });

  it('#295: 20 paths just under the cap are a list, 1 character over is `true`', () => {
    const at = (list: string[]) =>
      againOf(withStates({}, new Map(), 10, new Map([['t1', { at: 5, again: list }]])));
    expect(at(listOf(MAX_AGAIN_CHARS))).toEqual(listOf(MAX_AGAIN_CHARS).sort());
    expect(at(listOf(MAX_AGAIN_CHARS + 1))).toBe(true);
  });

  it('#295: 100 records at the character cap keep the metadata under the bound', () => {
    let metadata: Json = {};
    for (let i = 0; i < MAX_REVIEW_TASKS; i++) {
      metadata =
        withStates(
          metadata,
          new Map(),
          10,
          new Map([[`t${String(i)}`, { at: i, again: listOf(MAX_AGAIN_CHARS) }]]),
        ) ?? metadata;
    }
    const tasks = reviewOf(metadata).tasks;
    expect(Object.keys(tasks)).toHaveLength(MAX_REVIEW_TASKS);
    expect(Object.values(tasks).every((one) => Array.isArray(one.again))).toBe(true);
    // 100 records of at most 2,048 characters of paths, about 210 KB with the JSON around them.
    expect(JSON.stringify(metadata).length).toBeLessThan(
      MAX_REVIEW_TASKS * (MAX_AGAIN_CHARS + 200),
    );
  });

  // #295, M1: a `done` write joins the `again` of the record and of its burst.
  it('#295, M1: a task end and a `done` write of one burst join their `again`', async () => {
    const opencode = fakeOpenCode({});
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks(
        'ses_a',
        new Map([['t1', { at: 5, mergeAgain: true as const, again: ['a.ts', 'b.ts'] }]]),
      ),
      states.setTasks(
        'ses_a',
        new Map([
          ['t1', { at: 5, mergeAgain: true as const, again: ['a.ts'], done: true as const }],
        ]),
      ),
    ]);
    expect(opencode.writes).toHaveLength(1);
    expect(reviewOf(opencode.metadata()).tasks.t1).toEqual({
      at: 5,
      done: true,
      again: ['a.ts', 'b.ts'],
    });
  });

  it('#295, M1: patches of one burst: a replace after a task end replaces, a cut task end wins, a null removes', async () => {
    const burst = async (...patches: Parameters<ReviewStates['setTasks']>[1][]) => {
      const opencode = fakeOpenCode({});
      const states = new ReviewStates(new MetadataWriter(() => opencode.client));
      await Promise.all(patches.map((patch) => states.setTasks('ses_a', patch)));
      return reviewOf(opencode.metadata()).tasks.t1;
    };
    const taskEnd = (again: string[], extra = {}) =>
      new Map([['t1', { at: 5, mergeAgain: true as const, again, ...extra }]]);
    // A write that replaces (a commit) after a task end: it replaces.
    expect(
      await burst(taskEnd(['a.ts', 'b.ts']), new Map([['t1', { at: 5, again: ['c.ts'] }]])),
    ).toEqual({
      at: 5,
      again: ['c.ts'],
    });
    // A `done` write that names no `again` keeps the one before it.
    expect(
      await burst(taskEnd(['a.ts']), new Map([['t1', { at: 5, done: true as const }]])),
    ).toEqual({
      at: 5,
      done: true,
      again: ['a.ts'],
    });
    // Another `to`: the later one is the task.
    expect(await burst(taskEnd(['a.ts']), taskEnd(['b.ts'], { to: 't2' }))).toEqual({
      at: 5,
      to: 't2',
      again: ['b.ts'],
    });
    // A task end after a replace: the union, as a replace.
    expect(await burst(new Map([['t1', { at: 5, again: ['a.ts'] }]]), taskEnd(['b.ts']))).toEqual({
      at: 5,
      again: ['a.ts', 'b.ts'],
    });
    // `true` wins, and a null after them removes the record.
    expect(
      (
        await burst(
          taskEnd(['a.ts']),
          new Map([['t1', { at: 5, mergeAgain: true as const, again: true as const }]]),
        )
      )?.again,
    ).toBe(true);
    expect(await burst(taskEnd(['a.ts']), new Map([['t1', null]]))).toBeUndefined();
  });

  it('#295, M1: a stale `done` write after another window merged does not take its paths back', () => {
    const merged = end(end(undefined, ['a.ts']), ['b.ts']);
    const stale = withStates(
      merged ?? {},
      new Map(),
      10,
      new Map([['t1', { at: 5, done: true as const, again: ['a.ts'], mergeAgain: true as const }]]),
    );
    expect(reviewOf(stale).tasks.t1).toEqual({ at: 5, done: true, again: ['a.ts', 'b.ts'] });
  });

  it('a task at or before acceptedBefore counts as done', () => {
    const review = reviewOf({
      [REVIEW_KEY]: {
        tasks: { t1: { at: 5 }, t2: { at: 20 }, t3: { at: 30, done: true } },
        acceptedBefore: 10,
      },
    });
    expect(taskDone(review, { at: 5 })).toBe(true);
    expect(taskDone(review, { at: 20 })).toBe(false);
    expect(taskDone(review, { at: 30, done: true })).toBe(true);
  });

  it('states and records set in one burst are one write; Accept all of 1,000 files too', async () => {
    const opencode = fakeOpenCode({ 'other.client': { x: 1 } });
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks('ses_a', new Map([['t1', { at: 5, to: 't2' }]])),
      ...paths(1000).map((path) => states.set('ses_a', 't1', 5, new Map([[path, 'accepted']]))),
    ]);
    expect(opencode.writes).toHaveLength(1);
    const review = reviewOf(opencode.metadata());
    expect(Object.keys(review.turns.t1?.files ?? {})).toHaveLength(1000);
    expect(review.tasks).toEqual({ t1: { at: 5, to: 't2' } });
    expect(opencode.metadata()).toMatchObject({ 'other.client': { x: 1 } });
  });

  it('the finish hook adds to the write it is about to send, in the same write', async () => {
    const opencode = fakeOpenCode({ [REVIEW_KEY]: { tasks: { t1: { at: 5 } } } });
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    states.finish = (_id, metadata) =>
      withStates(metadata, new Map(), 10, new Map([['t1', { at: 5, done: true }]]));
    await states.set('ses_a', 't1', 5, new Map([['a.ts', 'accepted']]));
    expect(opencode.writes).toHaveLength(1);
    const review = reviewOf(opencode.metadata());
    expect(review.tasks.t1).toEqual({ at: 5, done: true });
    expect(review.turns.t1?.files).toEqual({ 'a.ts': 'accepted' });
  });
});

describe('task-level states under `ranges` (SPEC-CHG-06, #293)', () => {
  const RANGE = 'msg_u1\u0001msg_u3';
  const rangesOf = (metadata: Json | undefined) =>
    (metadata?.[REVIEW_KEY] as { ranges?: Json } | undefined)?.ranges;

  it('0 ranges: a write of turns writes no `ranges` key; an old record reads as no ranges', () => {
    const next = withStates({}, new Map([['t1', turn(1, [['a.ts', 'accepted']])]]));
    expect(rangesOf(next)).toBeUndefined();
    expect(Object.keys(reviewOf(next).ranges)).toEqual([]);
    expect(Object.keys(reviewOf({ [REVIEW_KEY]: { turns: {} } }).ranges)).toEqual([]);
  });

  it('1 range: a write on the task key goes to `ranges`, in the shape of a turn, and no turn entry is made for it', () => {
    const next = withStates({}, new Map([[RANGE, turn(5, [['a.ts', 'accepted']])]]));
    expect(rangesOf(next)).toEqual({ [RANGE]: { at: 5, files: { 'a.ts': 'accepted' } } });
    expect((next?.[REVIEW_KEY] as { turns: Json }).turns).toEqual({});
    const review = reviewOf(next);
    expect(review.ranges[RANGE]?.files['a.ts']).toBe('accepted');
    expect(Object.keys(review.turns)).toEqual([]);
  });

  it('a range and its turns in one write; a later write of one leaves the other as it was', () => {
    const first = withStates(
      {},
      new Map([
        ['msg_u1', turn(1, [['a.ts', 'accepted']])],
        [RANGE, turn(1, [['a.ts', 'accepted']])],
      ]),
    );
    const next = withStates(first ?? {}, new Map([['msg_u1', turn(1, [['a.ts', 'discarded']])]]));
    const review = reviewOf(next);
    expect(review.turns.msg_u1?.files['a.ts']).toBe('discarded');
    expect(review.ranges[RANGE]?.files['a.ts']).toBe('accepted');
  });

  it('2,000 range entries are kept (a cap of their own, apart from the 2,000 of the turns); 2,001 in one write keep the first 2,000 in order', () => {
    const all = paths(2001).sort();
    const full = withStates(
      {},
      new Map([
        [
          'msg_u1',
          turn(
            1,
            paths(MAX_REVIEW_ENTRIES).map((p): [string, ReviewState] => [p, 'accepted']),
          ),
        ],
        [
          RANGE,
          turn(
            1,
            all.slice(0, 2000).map((p): [string, ReviewState] => [p, 'accepted']),
          ),
        ],
      ]),
    );
    expect(Object.keys(reviewOf(full).ranges[RANGE]?.files ?? {})).toHaveLength(2000);
    expect(Object.keys(reviewOf(full).turns.msg_u1?.files ?? {})).toHaveLength(2000);
    const over = withStates(
      {},
      new Map([
        [
          RANGE,
          turn(
            1,
            all.map((p): [string, ReviewState] => [p, 'accepted']),
          ),
        ],
      ]),
    );
    expect(Object.keys(reviewOf(over).ranges[RANGE]?.files ?? {}).sort()).toEqual(
      all.slice(0, 2000),
    );
  });

  it('an older range goes whole when a newer one needs the room; the turns keep their entries', () => {
    const older = 'msg_a1\u0001msg_a2';
    const first = withStates(
      {},
      new Map([
        ['msg_a1', turn(1, [['x.ts', 'accepted']])],
        [
          older,
          turn(
            1,
            paths(1500).map((p): [string, ReviewState] => [p, 'accepted']),
          ),
        ],
      ]),
    );
    const next = withStates(
      first ?? {},
      new Map([
        [
          RANGE,
          turn(
            2,
            paths(1000, 'n').map((p): [string, ReviewState] => [p, 'accepted']),
          ),
        ],
      ]),
    );
    const review = reviewOf(next);
    expect(Object.keys(review.ranges)).toEqual([RANGE]);
    expect(review.turns.msg_a1?.files['x.ts']).toBe('accepted');
  });

  it('a range this version cannot read, and a `ranges` of another shape, come back as they came', () => {
    const odd = { [REVIEW_KEY]: { ranges: { bad: { files: 1 } }, turns: {} } };
    const next = withStates(odd, new Map([['t1', turn(1, [['a.ts', 'accepted']])]]));
    expect(rangesOf(next)).toEqual({ bad: { files: 1 } });
    const text = { [REVIEW_KEY]: { ranges: 'x', turns: {} } };
    expect(reviewOf(text).ranges).toEqual({});
  });

  describe('many ranges (the oldest go first, a written one stays; 0, 1, n and the cap)', () => {
    const range = (i: number) =>
      `msg_a${String(i).padStart(3, '0')}\u0001msg_b${String(i).padStart(3, '0')}`;
    const entries = (count: number, prefix: string): [string, ReviewState][] =>
      paths(count, prefix).map((p) => [p, 'accepted']);

    it('100 ranges of 30 paths, written one by one: the newest 66 stay (1,980 entries), the oldest 34 went whole', () => {
      let metadata: Json = {};
      for (let i = 0; i < 100; i++) {
        metadata =
          withStates(metadata, new Map([[range(i), turn(i + 1, entries(30, 'f'))]])) ?? metadata;
      }
      const kept = Object.keys(reviewOf(metadata).ranges).sort();
      expect(kept).toEqual(Array.from({ length: 66 }, (_, i) => range(i + 34)));
      for (const key of kept) {
        expect(Object.keys(reviewOf(metadata).ranges[key]?.files ?? {})).toHaveLength(30);
      }
    });

    it('0 and 1 ranges at the cap: kept; exactly 2,000 in two ranges: both kept; one path more: the older goes whole', () => {
      expect(Object.keys(reviewOf(withStates({}, new Map())).ranges)).toEqual([]);
      const one = withStates({}, new Map([[range(1), turn(1, entries(2000, 'a'))]]));
      expect(Object.keys(reviewOf(one).ranges)).toEqual([range(1)]);
      const two = withStates(
        {},
        new Map([
          [range(1), turn(1, entries(1000, 'a'))],
          [range(2), turn(2, entries(1000, 'b'))],
        ]),
      );
      expect(Object.keys(reviewOf(two).ranges).sort()).toEqual([range(1), range(2)]);
      const three = withStates(two ?? {}, new Map([[range(3), turn(3, entries(1, 'c'))]]));
      expect(Object.keys(reviewOf(three).ranges).sort()).toEqual([range(2), range(3)]);
    });

    it('a range of the write at hand stays even when it is the oldest; the others go', () => {
      const first = withStates(
        {},
        new Map([
          [range(5), turn(50, entries(1500, 'a'))],
          [range(6), turn(60, entries(400, 'b'))],
        ]),
      );
      // Written now with `at` older than both: it stays, and the room comes from the others, oldest first.
      const next = withStates(first ?? {}, new Map([[range(1), turn(1, entries(1000, 'c'))]]));
      expect(Object.keys(reviewOf(next).ranges).sort()).toEqual([range(1), range(6)]);
    });
  });

  it('ReviewStates.set on a task key writes `ranges`, in the same write as the turns', async () => {
    let metadata: Json = {};
    const writes: Json[] = [];
    const states = new ReviewStates({
      // Asynchronous, as the real writer is.
      update: (_id, change) =>
        Promise.resolve().then(() => {
          const next = change(metadata);
          if (next !== undefined) {
            metadata = next;
            writes.push(next);
          }
        }),
    });
    await Promise.all([
      states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'accepted']])),
      states.set('ses_a', RANGE, 1, new Map([['a.ts', 'accepted']])),
    ]);
    expect(writes).toHaveLength(1);
    const review = reviewOf(metadata);
    expect(review.turns.msg_u1?.files['a.ts']).toBe('accepted');
    expect(review.ranges[RANGE]?.files['a.ts']).toBe('accepted');
  });
});

describe('the subagent sources of a task record (#303, review 1 M8, M9, N5)', () => {
  const record = (subagents: unknown, extra: Record<string, unknown> = {}) => ({
    [REVIEW_KEY]: { turns: {}, tasks: { u1: { at: 1, subagents, ...extra } } },
  });
  const read = (metadata: Json) => reviewOf(metadata).tasks.u1;
  const sources = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      session: `ses_c${String(i)}`,
      from: `m${String(i)}`,
    }));
  /** The record as written (raw JSON). */
  const written = (metadata: Json | undefined): Json | undefined => {
    const review = metadata?.[REVIEW_KEY];
    const tasks =
      review !== null && typeof review === 'object' ? (review as Json).tasks : undefined;
    const task = tasks !== null && typeof tasks === 'object' ? (tasks as Json).u1 : undefined;
    return task !== null && typeof task === 'object' ? (task as Json) : undefined;
  };

  it('0, 1, 50 and 51 entries: at most 50 read, the list past them kept as it came', () => {
    expect(read(record([]))?.subagents).toBeUndefined();
    expect(read(record(sources(1)))?.subagents).toEqual(sources(1));
    expect(read(record(sources(1)))?.otherSubagents).toBeUndefined();
    expect(read(record(sources(MAX_TASK_SUBAGENTS)))?.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(read(record(sources(MAX_TASK_SUBAGENTS)))?.otherSubagents).toBeUndefined();
    const past = read(record(sources(MAX_TASK_SUBAGENTS + 1)));
    expect(past?.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(past?.otherSubagents).toHaveLength(MAX_TASK_SUBAGENTS + 1);
  });

  it('malformed entries and duplicates are left out, and the raw list is kept; a later version’s keys too', () => {
    const raw = [
      'x',
      null,
      { session: 5, from: 'm1' },
      { session: 'ses_c1' },
      { session: 'ses_c1', from: 'm1', to: 7 },
      { session: 'ses_c1', from: 'm1' },
      { session: 'ses_c1', from: 'm2' },
      { session: 'ses_c2', from: 'm2', again: 'odd' },
    ];
    const task = read(record(raw));
    expect(task?.subagents).toEqual([
      { session: 'ses_c1', from: 'm1' },
      // An `again` this version cannot read marks every path (over-mark).
      { session: 'ses_c2', from: 'm2', again: true },
    ]);
    expect(task?.otherSubagents).toEqual(raw);
    const later = read(record([{ session: 'ses_c1', from: 'm1', weight: 3 }]));
    expect(later?.subagents).toEqual([{ session: 'ses_c1', from: 'm1' }]);
    expect(later?.otherSubagents).toEqual([{ session: 'ses_c1', from: 'm1', weight: 3 }]);
    // Written back as it came by a write that names no source.
    const next = withStates(
      record(raw),
      new Map(),
      1,
      new Map([['u1', { at: 1, done: true as const }]]),
    );
    expect(written(next)?.subagents).toEqual(raw);
  });

  it('two windows: a task end joins its sources with the record by session, the raw list stays with the new ones added (N5)', () => {
    const metadata = record([{ session: 'ses_c1', from: 'm1', weight: 3 }]);
    const next = withStates(
      metadata,
      new Map(),
      1,
      new Map([
        [
          'u1',
          {
            at: 1,
            mergeAgain: true as const,
            subagents: [
              { session: 'ses_c1', from: 'm1' },
              { session: 'ses_c2', from: 'm5' },
            ],
          },
        ],
      ]),
    );
    expect(written(next)?.subagents).toEqual([
      { session: 'ses_c1', from: 'm1', weight: 3 },
      { session: 'ses_c2', from: 'm5' },
    ]);
  });

  it('a write that replaces the list of the same task (Accept all, a commit) keeps the raw list, less the sources it dropped (review 2, N4)', () => {
    const raw = [
      { session: 'ses_c1', from: 'm1', weight: 3 },
      { session: 'ses_c2', from: 'm2', weight: 4 },
      { odd: true },
    ];
    const replace = (subagents: { session: string; from: string }[]) =>
      written(
        withStates(
          record(raw),
          new Map(),
          1,
          new Map([['u1', { at: 1, done: true as const, subagents }]]),
        ),
      )?.subagents;
    // The same sources: as it came.
    expect(
      replace([
        { session: 'ses_c1', from: 'm1' },
        { session: 'ses_c2', from: 'm2' },
      ]),
    ).toEqual(raw);
    // ses_c2 dropped (Accept all took it): its entry goes, the one this version cannot read stays.
    expect(replace([{ session: 'ses_c1', from: 'm1' }])).toEqual([raw[0], raw[2]]);
    // Every source dropped: only the unreadable entry is left.
    expect(replace([])).toEqual([raw[2]]);
    // Nothing left of the raw list: the list goes.
    const gone = written(
      withStates(
        record([{ session: 'ses_c1', from: 'm1', weight: 3 }]),
        new Map(),
        1,
        new Map([['u1', { at: 1, done: true as const, subagents: [] }]]),
      ),
    );
    expect(gone?.done).toBe(true);
    expect(gone?.subagents).toBeUndefined();
  });

  it('two windows that saw different ranges of one subagent: the widest, marked (M9)', () => {
    expect(
      joinSources(
        [{ session: 'ses_c1', from: 'm2', to: 'm3' }],
        [{ session: 'ses_c1', from: 'm1', to: 'm2' }],
      ),
    ).toEqual([{ session: 'ses_c1', from: 'm1', to: 'm3', again: true }]);
    expect(
      joinSources(
        [{ session: 'ses_c1', from: 'm1' }],
        [{ session: 'ses_c1', from: 'm1', to: 'm4' }],
      ),
    ).toEqual([{ session: 'ses_c1', from: 'm1', to: 'm4', again: true }]);
    // The same range: its `again` joins, nothing more is marked.
    expect(
      joinSources(
        [{ session: 'ses_c1', from: 'm1', again: ['a.ts'] }],
        [{ session: 'ses_c1', from: 'm1', again: ['b.ts'] }],
      ),
    ).toEqual([{ session: 'ses_c1', from: 'm1', again: ['a.ts', 'b.ts'] }]);
    expect(joinSources(sources(MAX_TASK_SUBAGENTS), sources(MAX_TASK_SUBAGENTS + 1))).toHaveLength(
      MAX_TASK_SUBAGENTS,
    );
    expect(joinSources(undefined, [])).toBeUndefined();
  });

  it('the counts of descendants that are no source (M2): read, joined by a task end, removed by 0', () => {
    expect(read(record(undefined, { moreSubagents: 2, moreFiles: 7 }))).toMatchObject({
      moreSubagents: 2,
      moreFiles: 7,
    });
    // A value this version cannot read still counts.
    expect(read(record(undefined, { moreSubagents: 'x' }))?.moreSubagents).toBe(1);
    const joined = withStates(
      record(undefined, { moreSubagents: 2, moreFiles: 7 }),
      new Map(),
      1,
      new Map([['u1', { at: 1, mergeAgain: true as const, moreSubagents: 1, moreFiles: 9 }]]),
    );
    expect(reviewOf(joined).tasks.u1).toMatchObject({ moreSubagents: 2, moreFiles: 9 });
    const cleared = withStates(
      joined ?? {},
      new Map(),
      1,
      new Map([['u1', { at: 1, moreSubagents: 0, moreFiles: 0 }]]),
    );
    expect(written(cleared)?.moreSubagents).toBeUndefined();
    expect(reviewOf(cleared).tasks.u1?.moreFiles).toBeUndefined();
  });

  it('#322: `dropped` is read, written, kept by a write that does not name it; only `true` counts', async () => {
    expect(read(record(sources(1), { dropped: true }))?.dropped).toBe(true);
    // Another value is kept as it came, and the task's root turns count (over-mark).
    const other = read(record(sources(1), { dropped: 'yes' }));
    expect(other?.dropped).toBeUndefined();
    expect(other?.rest).toEqual({ dropped: 'yes' });
    const otherDone = withStates(
      record(sources(1), { dropped: 'yes' }),
      new Map(),
      1,
      new Map([['u1', { at: 1, done: true as const }]]),
    );
    expect(written(otherDone)).toMatchObject({ dropped: 'yes', done: true });
    // A commit writes it; a `done` write (another window, a stale record) keeps it.
    const dropped = withStates(
      record(sources(2)),
      new Map(),
      1,
      new Map([['u1', { at: 1, dropped: true as const, subagents: sources(1) }]]),
    );
    expect(written(dropped)).toEqual({ at: 1, dropped: true, subagents: sources(1) });
    const done = withStates(
      dropped ?? {},
      new Map(),
      1,
      new Map([['u1', { at: 1, mergeAgain: true as const, done: true as const }]]),
    );
    expect(written(done)).toEqual({ at: 1, done: true, dropped: true, subagents: sources(1) });
    // The same record again is no write.
    expect(
      withStates(dropped ?? {}, new Map(), 1, new Map([['u1', { at: 1, dropped: true as const }]])),
    ).toBeUndefined();
    // Two writes of one burst: a `done` after the commit's write keeps it.
    const opencode = fakeOpenCode(record(sources(2)));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks(
        'ses_a',
        new Map([['u1', { at: 1, dropped: true as const, subagents: sources(1) }]]),
      ),
      states.setTasks('ses_a', new Map([['u1', { at: 1, done: true as const }]])),
    ]);
    expect(opencode.writes).toHaveLength(1);
    expect(reviewOf(opencode.metadata()).tasks.u1).toEqual({
      at: 1,
      done: true,
      dropped: true,
      subagents: sources(1),
    });
  });

  it('#322 (review 1 M7): two windows commit at once: one finds the task resolved, the other keeps it `dropped`; either order writes no `done`', () => {
    const dropped = { at: 1, dropped: true as const, subagents: sources(1) };
    // The resolved one first: the record goes, the `dropped` write brings it back (over-mark).
    const gone = withStates(record(sources(1)), new Map(), 1, new Map([['u1', null]]));
    expect(read(gone ?? {})).toBeUndefined();
    const back = withStates(gone ?? {}, new Map(), 1, new Map([['u1', dropped]]));
    expect(read(back ?? {})).toEqual(dropped);
    // The `dropped` one first: the resolved one's write takes the record.
    const first = withStates(record(sources(1)), new Map(), 1, new Map([['u1', dropped]]));
    expect(read(first ?? {})).toEqual(dropped);
    const after = withStates(first ?? {}, new Map(), 1, new Map([['u1', null]]));
    expect(read(after ?? {})).toBeUndefined();
  });

  it('#337 (N6): a `dropped` record names 0, 1, 100 sources; past 100 it reads 100 and keeps the raw list; another record still reads 50', () => {
    const dropped = (subagents: unknown) => read(record(subagents, { dropped: true }));
    expect(dropped([])?.subagents).toBeUndefined();
    expect(dropped(sources(1))?.subagents).toEqual(sources(1));
    expect(dropped(sources(MAX_DROPPED_SOURCES))?.subagents).toHaveLength(MAX_DROPPED_SOURCES);
    expect(dropped(sources(MAX_DROPPED_SOURCES))?.otherSubagents).toBeUndefined();
    const past = dropped(sources(MAX_DROPPED_SOURCES + 1));
    expect(past?.subagents).toHaveLength(MAX_DROPPED_SOURCES);
    expect(past?.otherSubagents).toHaveLength(MAX_DROPPED_SOURCES + 1);
    expect(read(record(sources(MAX_TASK_SUBAGENTS + 1)))?.subagents).toHaveLength(
      MAX_TASK_SUBAGENTS,
    );
  });

  it('#337 (N6): a commit writes up to 100 sources, those past 50 with `again: true` for a list (the size bound); a task end still joins up to 50', () => {
    const again = paths(MAX_AGAIN_PATHS, 'a');
    const many = Array.from({ length: MAX_DROPPED_SOURCES + 10 }, (_, i) => ({
      session: `ses_c${String(i)}`,
      from: `m${String(i)}`,
      again,
    }));
    const commit = withStates(
      record(sources(1)),
      new Map(),
      1,
      new Map([['u1', { at: 1, dropped: true as const, subagents: many }]]),
    );
    const list = read(commit ?? {})?.subagents ?? [];
    expect(list).toHaveLength(MAX_DROPPED_SOURCES);
    expect(list.slice(0, MAX_TASK_SUBAGENTS).every((one) => Array.isArray(one.again))).toBe(true);
    expect(list.slice(MAX_TASK_SUBAGENTS).every((one) => one.again === true)).toBe(true);
    // The bound: the 50 past the first add about 140 bytes each with OpenCode's IDs (30 characters).
    const real = (i: number) => `${String(i).padStart(26, '0')}`;
    const ids = Array.from({ length: MAX_DROPPED_SOURCES }, (_, i) => ({
      session: `ses_${real(i)}`,
      from: `msg_${real(i)}`,
      to: `msg_${real(i + 1)}`,
      again,
    }));
    const size = (subagents: typeof ids) =>
      JSON.stringify(
        written(
          withStates(
            {},
            new Map(),
            1,
            new Map([['u1', { at: 1, dropped: true as const, subagents }]]),
          ),
        ),
      ).length;
    const extra = size(ids) - size(ids.slice(0, MAX_TASK_SUBAGENTS));
    expect(extra).toBeLessThanOrEqual(MAX_TASK_SUBAGENTS * 140);
    // A task end (not `dropped`) joins at most 50.
    expect(joinSources(many, undefined)).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(joinSources(many, undefined, MAX_DROPPED_SOURCES)).toHaveLength(MAX_DROPPED_SOURCES);
  });

  it('review 1 of #342, B1 (review 2, M1 and P1): a task end writes no `done` over a record of the same task with counts (0, 1, Number.MAX_SAFE_INTEGER), and a task end that counts something ends a `done`; a `done` write of a resolved task (`finish`) and Accept all still write it', async () => {
    const end = { at: 1, mergeAgain: true as const, taskEnd: true as const, done: true as const };
    // `finish` and `writeDone` (`patchOf`): `mergeAgain`, but no task end.
    const finish = { at: 1, mergeAgain: true as const, done: true as const };
    const after = (start: Json | undefined, patch: Parameters<typeof withStates>[3]) =>
      // Undefined: nothing to write, the record stays as it was.
      written(withStates(start ?? {}, new Map(), 1, patch) ?? start);
    expect(after(record(sources(1)), new Map([['u1', end]]))?.done).toBe(true);
    for (const key of ['moreSubagents', 'moreFiles', 'carriedSubagents', 'carriedFiles']) {
      expect(after(record(sources(1), { [key]: 0 }), new Map([['u1', end]]))?.done).toBe(true);
      for (const value of [1, Number.MAX_SAFE_INTEGER]) {
        const out = after(record(sources(1), { [key]: value }), new Map([['u1', end]]));
        expect(out?.done).toBeUndefined();
        expect(out?.[key]).toBe(value);
        // M1: this window found the task resolved.
        const resolved = after(record(sources(1), { [key]: value }), new Map([['u1', finish]]));
        expect(resolved?.done).toBe(true);
        expect(resolved?.[key]).toBe(value);
      }
    }
    // Another task (`to`) over a record with counts: `done` as before.
    expect(
      after(
        record(sources(1), { moreSubagents: 1, to: 'u2' }),
        new Map([['u1', { ...end, to: 'u3' }]]),
      )?.done,
    ).toBe(true);
    // `done` first, then a task end that took counts over: no `done`.
    const done = withStates(record(sources(1)), new Map(), 1, new Map([['u1', end]]));
    const carried = after(
      done,
      new Map([
        [
          'u1',
          {
            at: 1,
            mergeAgain: true as const,
            taskEnd: true as const,
            carriedSubagents: 2,
            carriedFiles: 3,
          },
        ],
      ]),
    );
    expect(carried).toMatchObject({ carriedSubagents: 2, carriedFiles: 3 });
    expect(carried?.done).toBeUndefined();
    // `done` first, then a task end with only its own count (descendants the window that wrote
    // `done` did not see; review 2 of #342, P1): no `done` either.
    const own = { at: 1, mergeAgain: true as const, taskEnd: true as const };
    const counted = after(done, new Map([['u1', { ...own, moreSubagents: 2, moreFiles: 2 }]]));
    expect(counted).toMatchObject({ moreSubagents: 2, moreFiles: 2 });
    expect(counted?.done).toBeUndefined();
    // One that counts nothing, or a write that is no task end: `done` stays.
    expect(after(done, new Map([['u1', own]]))?.done).toBe(true);
    expect(
      after(
        done,
        new Map([['u1', { at: 1, mergeAgain: true as const, moreSubagents: 2, moreFiles: 2 }]]),
      )?.done,
    ).toBe(true);
    // A burst of a task end and a `done` of this window after it: `done` (the window found the
    // task resolved); a task end after a `done`: none.
    const opencode = fakeOpenCode(record(sources(1), { moreSubagents: 1 }));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks('ses_a', new Map([['u1', { ...own, moreSubagents: 1, moreFiles: 1 }]])),
      states.setTasks('ses_a', new Map([['u1', finish]])),
    ]);
    expect(written(opencode.metadata())?.done).toBe(true);
    // Accept all (no task end) over counts: `done`, the counts 0.
    const accepted = after(
      record(sources(1), { moreSubagents: 1, carriedFiles: 2 }),
      new Map([
        [
          'u1',
          {
            at: 1,
            done: true as const,
            moreSubagents: 0,
            moreFiles: 0,
            carriedSubagents: 0,
            carriedFiles: 0,
          },
        ],
      ]),
    );
    expect(accepted?.done).toBe(true);
    expect(accepted?.moreSubagents).toBeUndefined();
  });

  it('#337: `carriedSubagents` and `carriedFiles` are read (0 or none: none; another value: 1), written, kept by a write that names none, set to 0 by Accept all; task ends join them with the larger value apart from `moreSubagents`', async () => {
    const counts = (extra: Record<string, unknown>) => read(record(sources(1), extra));
    expect(counts({ carriedSubagents: 0 })?.carriedSubagents).toBeUndefined();
    expect(counts({ carriedSubagents: 3, carriedFiles: 7 })).toMatchObject({
      carriedSubagents: 3,
      carriedFiles: 7,
    });
    for (const odd of ['x', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(counts({ carriedSubagents: odd })?.carriedSubagents).toBe(1);
    }
    expect(counts({ carriedFiles: Number.MAX_SAFE_INTEGER })?.carriedFiles).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    const start = record(sources(1), { carriedSubagents: 2, carriedFiles: 2 });
    // A `done` write keeps them (no task end: review 2 of #342, M1); Accept all (0) removes them.
    const done = withStates(
      start,
      new Map(),
      1,
      new Map([['u1', { at: 1, mergeAgain: true as const, done: true as const }]]),
    );
    expect(written(done)).toMatchObject({ carriedSubagents: 2, carriedFiles: 2, done: true });
    const cleared = withStates(
      start,
      new Map(),
      1,
      new Map([['u1', { at: 1, carriedSubagents: 0, carriedFiles: 0 }]]),
    );
    expect(written(cleared)?.carriedSubagents).toBeUndefined();
    expect(written(cleared)?.carriedFiles).toBeUndefined();
    // Two windows' task ends: A counts 5 of its own descendants and took nothing over (the record
    // was written already), B counts none of its own and took 2 over: 5 and 2, not 5.
    const a = { at: 1, mergeAgain: true as const, moreSubagents: 5, moreFiles: 5 };
    const b = {
      at: 1,
      mergeAgain: true as const,
      carriedSubagents: 2,
      carriedFiles: 2,
    };
    for (const [first, second] of [
      [a, b],
      [b, a],
    ] as const) {
      const one = withStates(record(sources(1)), new Map(), 1, new Map([['u1', first]]));
      const both = withStates(one ?? {}, new Map(), 1, new Map([['u1', second]]));
      expect(written(both)).toMatchObject({
        moreSubagents: 5,
        moreFiles: 5,
        carriedSubagents: 2,
        carriedFiles: 2,
      });
    }
    // The same two in one burst.
    const opencode = fakeOpenCode(record(sources(1)));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks('ses_a', new Map([['u1', a]])),
      states.setTasks('ses_a', new Map([['u1', b]])),
    ]);
    expect(opencode.writes).toHaveLength(1);
    expect(reviewOf(opencode.metadata()).tasks.u1).toMatchObject({
      moreSubagents: 5,
      carriedSubagents: 2,
    });
  });
});

describe('a write that replaces the list of sources takes in what changed in the record since (#339; review 1 of #338, P1; review 2, N3)', () => {
  const one = (session: string, from = 'm1', to?: string) =>
    to === undefined ? { session, from } : { session, from, to };
  const list = (count: number, prefix = 'ses_c') =>
    Array.from({ length: count }, (_, i) => one(`${prefix}${String(i)}`, `m${String(i)}`));
  const record = (subagents: unknown, extra: Record<string, unknown> = {}) => ({
    [REVIEW_KEY]: { turns: {}, tasks: { u1: { at: 1, subagents, ...extra } } },
  });
  const read = (metadata: Json | undefined) =>
    metadata === undefined ? undefined : reviewOf(metadata).tasks.u1;

  it('0, 1 and n sources: what only one side changed since the base wins', () => {
    // 0: nothing anywhere.
    expect(mergeSources([], [], undefined)).toBeUndefined();
    expect(mergeSources([], [], [])).toBeUndefined();
    // 1: another window added it after this window read the record: it stays.
    expect(mergeSources([], [], [one('ses_b')])).toEqual([one('ses_b')]);
    // 1: this window added it: it stays.
    expect(mergeSources([], [one('ses_a')], undefined)).toEqual([one('ses_a')]);
    // 1: this window removed it (resolved, counted): it goes.
    expect(mergeSources([one('ses_a')], [], [one('ses_a')])).toBeUndefined();
    // 1: another window removed it, this window changed nothing of it: it stays removed.
    expect(mergeSources([one('ses_a')], [one('ses_a')], [])).toBeUndefined();
    // 1: another window keyed it again (`rekey`); this window's stale copy does not undo it.
    expect(
      mergeSources(
        [one('ses_a', 'm1', 'm3')],
        [one('ses_a', 'm1', 'm3')],
        [one('ses_a', 'm1', 'm2')],
      ),
    ).toEqual([one('ses_a', 'm1', 'm2')]);
    // 1: this window keyed it again, the record still has the old range: this window's.
    expect(
      mergeSources(
        [one('ses_a', 'm1', 'm3')],
        [one('ses_a', 'm1', 'm2')],
        [one('ses_a', 'm1', 'm3')],
      ),
    ).toEqual([one('ses_a', 'm1', 'm2')]);
    // 1: both keyed it again alike: once.
    expect(
      mergeSources(
        [one('ses_a', 'm1', 'm3')],
        [one('ses_a', 'm1', 'm2')],
        [one('ses_a', 'm1', 'm2')],
      ),
    ).toEqual([one('ses_a', 'm1', 'm2')]);
    // 1: both changed it, differently: the widest, marked (over-mark).
    expect(
      mergeSources(
        [one('ses_a', 'm1', 'm3')],
        [one('ses_a', 'm1', 'm2')],
        [one('ses_a', 'm1', 'm4')],
      ),
    ).toEqual([{ session: 'ses_a', from: 'm1', to: 'm4', again: true }]);
    // 1: this window changed it, another window removed it: this window's (over-mark).
    expect(mergeSources([one('ses_a', 'm1', 'm3')], [one('ses_a', 'm1', 'm2')], [])).toEqual([
      one('ses_a', 'm1', 'm2'),
    ]);
    // 1: this window removed it, another window changed it since: the other's (over-mark).
    expect(mergeSources([one('ses_a', 'm1', 'm3')], [], [one('ses_a', 'm1', 'm2')])).toEqual([
      one('ses_a', 'm1', 'm2'),
    ]);
    // 1: both windows added it, with different ranges: the widest, marked (over-mark); alike: once.
    expect(mergeSources([], [one('ses_a', 'm1', 'm2')], [one('ses_a', 'm1', 'm3')])).toEqual([
      { session: 'ses_a', from: 'm1', to: 'm3', again: true },
    ]);
    expect(mergeSources([], [one('ses_a')], [one('ses_a')])).toEqual([one('ses_a')]);
    // n: this window removes one and keys one again, another adds one: all three hold, in order.
    expect(
      mergeSources(
        [one('ses_a'), one('ses_b', 'm1', 'm3'), one('ses_c')],
        [one('ses_b', 'm1', 'm2'), one('ses_c')],
        [one('ses_a'), one('ses_b', 'm1', 'm3'), one('ses_c'), one('ses_d')],
      ),
    ).toEqual([one('ses_b', 'm1', 'm2'), one('ses_c'), one('ses_d')]);
  });

  it(`very large: ${String(MAX_DROPPED_SOURCES)} sources read, another window added one: at most the cap`, () => {
    const base = list(MAX_DROPPED_SOURCES);
    const stored = [...base, one('ses_new')];
    expect(mergeSources(base, base, stored, MAX_DROPPED_SOURCES)).toHaveLength(MAX_DROPPED_SOURCES);
    // One removed here makes room for the one added there.
    const merged = mergeSources(base, base.slice(1), stored, MAX_DROPPED_SOURCES);
    expect(merged).toHaveLength(MAX_DROPPED_SOURCES);
    expect(merged?.at(-1)).toEqual(one('ses_new'));
    expect(merged?.some((source) => source.session === 'ses_c0')).toBe(false);
    // What the cap cuts that only another window named goes to `cut` (review 1 of #344, N3).
    const cut: { session: string; from: string }[] = [];
    mergeSources(base, base, stored, MAX_DROPPED_SOURCES, cut);
    expect(cut).toEqual([one('ses_new')]);
    const none: { session: string; from: string }[] = [];
    mergeSources(base, base.slice(1), stored, MAX_DROPPED_SOURCES, none);
    expect(none).toEqual([]);
  });

  it(`N3 (review 1 of #344): the merge at exactly the cap (${String(MAX_TASK_SUBAGENTS)}) cuts nothing; one past it is counted (moreSubagents, moreFiles), not lost`, () => {
    const full = list(MAX_TASK_SUBAGENTS);
    // Another window removed ses_c0 and added ses_other; this window removed ses_c0 and ses_c1
    // and added ses_mine: 48 + 1 + 1 = the cap.
    const stored = [...full.slice(1), one('ses_other')];
    const at = withStates(
      record(stored, { moreFiles: 4 }),
      new Map(),
      1,
      new Map([['u1', { at: 1, subagents: [...full.slice(2), one('ses_mine')], base: full }]]),
    );
    expect(read(at)?.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(read(at)?.subagents?.at(-1)).toEqual(one('ses_other'));
    expect(read(at)).toMatchObject({ moreFiles: 4 });
    expect(read(at)?.moreSubagents).toBeUndefined();
    // This window removed only ses_c0: 49 + 1 + 1 is one past the cap: ses_other is cut and counted.
    const past = withStates(
      record(stored, { moreFiles: 4 }),
      new Map(),
      1,
      new Map([['u1', { at: 1, subagents: [...full.slice(1), one('ses_mine')], base: full }]]),
    );
    expect(read(past)?.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(read(past)?.subagents?.some((one) => one.session === 'ses_other')).toBe(false);
    expect(read(past)).toMatchObject({ moreSubagents: 1, moreFiles: 5 });
    // 0: nothing cut, nothing counted (a write without a merge).
    const plain = withStates(
      record(stored),
      new Map(),
      1,
      new Map([['u1', { at: 1, subagents: [...full.slice(1), one('ses_mine')] }]]),
    );
    expect(read(plain)?.moreSubagents).toBeUndefined();
    // n (review 2 of #344, R2-N4): three cut at once count three.
    const extra = (prefix: string) => [1, 2, 3].map((i) => one(`${prefix}${String(i)}`));
    const three = withStates(
      record([...full.slice(3), ...extra('ses_o')], { moreFiles: 4 }),
      new Map(),
      1,
      new Map([['u1', { at: 1, subagents: [...full.slice(3), ...extra('ses_m')], base: full }]]),
    );
    expect(read(three)?.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(read(three)?.subagents?.some((one) => one.session.startsWith('ses_o'))).toBe(false);
    expect(read(three)).toMatchObject({ moreSubagents: 3, moreFiles: 7 });
  });

  it('R2-N4 (review 2 of #344): a removal and a later write of one burst that names no list and no count: still a removal, and a count another window wrote since stays', async () => {
    const opencode = fakeOpenCode(record([one('ses_a')], { moreFiles: 2 }));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks(
        'ses_a',
        new Map([
          [
            'u1',
            {
              at: 1,
              dropped: true as const,
              again: [],
              subagents: [],
              base: [one('ses_a')],
              moreSubagents: 0,
              moreFiles: 0,
              carriedSubagents: 0,
              carriedFiles: 0,
              orGone: true as const,
              baseCounts: { moreSubagents: 0, moreFiles: 0 },
            },
          ],
        ]),
      ),
      states.setTasks('ses_a', new Map([['u1', { at: 1, again: [] }]])),
    ]);
    expect(opencode.writes).toHaveLength(1);
    const task = reviewOf(opencode.metadata()).tasks.u1;
    expect(task).toMatchObject({ dropped: true, moreFiles: 2 });
    expect(task?.subagents).toBeUndefined();
    expect(JSON.stringify(opencode.metadata())).not.toContain('baseCounts');
    expect(JSON.stringify(opencode.metadata())).not.toContain('orGone');
    // Counts it read go, and with them the record.
    const read2 = fakeOpenCode(record([one('ses_a')], { moreFiles: 2 }));
    const states2 = new ReviewStates(new MetadataWriter(() => read2.client));
    await Promise.all([
      states2.setTasks(
        'ses_a',
        new Map([
          [
            'u1',
            {
              at: 1,
              dropped: true as const,
              again: [],
              subagents: [],
              base: [one('ses_a')],
              moreSubagents: 0,
              moreFiles: 0,
              carriedSubagents: 0,
              carriedFiles: 0,
              orGone: true as const,
              baseCounts: { moreFiles: 2 },
            },
          ],
        ]),
      ),
      states2.setTasks('ses_a', new Map([['u1', { at: 1, again: [] }]])),
    ]);
    expect(reviewOf(read2.metadata()).tasks.u1).toBeUndefined();
  });

  it('through the write: `base` is never stored; without it (or for another task) the list is replaced as before; two writes in one burst go one after the other, as if the earlier one had been written and read back', async () => {
    const start = record([one('ses_a'), one('ses_b')]);
    // A list-replacing write of this window, made before another window added `ses_b`.
    const mine = { at: 1, subagents: [], base: [one('ses_a')] };
    const out = withStates(start, new Map(), 1, new Map([['u1', mine]]));
    expect(read(out)?.subagents).toEqual([one('ses_b')]);
    expect(JSON.stringify(out)).not.toContain('base');
    // Without `base`: replaced (as before).
    const replaced = withStates(start, new Map(), 1, new Map([['u1', { at: 1, subagents: [] }]]));
    expect(read(replaced)?.subagents).toBeUndefined();
    // Another task (`to` differs): replaced too.
    const other = withStates(start, new Map(), 1, new Map([['u1', { ...mine, to: 'u2' }]]));
    expect(read(other)?.subagents).toBeUndefined();
    // A raw list this version cannot read keeps what the merge keeps.
    const raw = record([...list(MAX_TASK_SUBAGENTS + 1)]);
    const fromRaw = withStates(
      raw,
      new Map(),
      1,
      new Map([['u1', { at: 1, subagents: list(1), base: list(2) }]]),
    );
    expect(read(fromRaw)?.subagents).toEqual(
      list(MAX_TASK_SUBAGENTS + 1)
        .filter((_, i) => i !== 1)
        .slice(0, MAX_TASK_SUBAGENTS),
    );
    // Two writes in one burst (#343, review 1 of #344): the earlier one goes first, as if written and
    // read back, so its `ses_c` stays; the later one takes out `ses_a`. Nothing of it is stored.
    const opencode = fakeOpenCode(start);
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks(
        'ses_a',
        new Map([['u1', { at: 1, done: true as const, subagents: [one('ses_c')], base: [] }]]),
      ),
      states.setTasks('ses_a', new Map([['u1', mine]])),
    ]);
    expect(opencode.writes).toHaveLength(1);
    expect(reviewOf(opencode.metadata()).tasks.u1).toMatchObject({
      done: true,
      subagents: [one('ses_c'), one('ses_b')],
    });
    expect(JSON.stringify(opencode.metadata())).not.toContain('base');
    expect(JSON.stringify(opencode.metadata())).not.toContain('priors');
  });

  it('a removal made so (`orGone`): the record goes, unless another window named a source or wrote a count in it since (0, 1, n)', () => {
    type Counts = Partial<
      Record<'moreSubagents' | 'moreFiles' | 'carriedSubagents' | 'carriedFiles', number>
    >;
    const gone = (base: { session: string; from: string }[], baseCounts: Counts = {}) => ({
      at: 1,
      dropped: true as const,
      again: [],
      subagents: [],
      base,
      moreSubagents: 0,
      moreFiles: 0,
      carriedSubagents: 0,
      carriedFiles: 0,
      orGone: true as const,
      baseCounts,
    });
    const after = (start: Json, patch: ReturnType<typeof gone>) =>
      withStates(start, new Map(), 1, new Map([['u1', patch]]));
    // 0: no record, nothing to write.
    expect(after({}, gone([]))).toBeUndefined();
    // 1: the record has only what this window read: it goes.
    expect(read(after(record([one('ses_a')]), gone([one('ses_a')])))).toBeUndefined();
    // 1: done: it goes, whatever it names.
    expect(
      read(after(record([one('ses_a'), one('ses_b')], { done: true }), gone([one('ses_a')]))),
    ).toBeUndefined();
    // 1: counts this window read (`baseCounts` names them) go with the record.
    const counts = { moreFiles: 2, moreSubagents: 1 };
    const readAll = after(record([one('ses_a')], counts), gone([one('ses_a')], counts));
    expect(read(readAll)).toBeUndefined();
    expect(JSON.stringify(readAll ?? {})).not.toContain('baseCounts');
    // 1 (review 1 of #344, N2): counts another window wrote since are kept, and so is the record.
    const moved = read(
      after(record([one('ses_a')], { ...counts, carriedFiles: 3 }), gone([one('ses_a')])),
    );
    expect(moved).toMatchObject({ dropped: true, moreFiles: 2, moreSubagents: 1, carriedFiles: 3 });
    expect(moved?.subagents).toBeUndefined();
    // n: one count moved since, one read: the moved one stays, the read one goes.
    const half = read(
      after(record([one('ses_a')], counts), gone([one('ses_a')], { moreSubagents: 1 })),
    );
    expect(half).toMatchObject({ dropped: true, moreFiles: 2 });
    expect(half?.moreSubagents).toBeUndefined();
    // n: another window named one more since: the record stays with it alone, `dropped`.
    const kept = read(
      after(record([one('ses_a'), one('ses_b'), one('ses_c')]), gone([one('ses_a'), one('ses_b')])),
    );
    expect(kept).toMatchObject({ dropped: true, subagents: [one('ses_c')] });
    expect(kept?.moreFiles).toBeUndefined();
    // Another task under the same key (`to` differs; #343, review 1 of #344): it stays as it is,
    // no write.
    expect(after(record([one('ses_c')], { to: 'u2' }), gone([]))).toBeUndefined();
    const other = withStates(
      record([one('ses_c')], { to: 'u2' }),
      new Map(),
      1,
      new Map<string, TaskPatch>([
        ['u1', gone([])],
        ['u9', { at: 2 }],
      ]),
    );
    expect(read(other)).toMatchObject({ to: 'u2', subagents: [one('ses_c')] });
  });
});

// #343: the `tasks` key stays within `MAX_TASKS_CHARS` (an eighth of the event stream's 32 MiB,
// P12); past it the oldest records' lists fold into `true` and counts (over-mark, never
// under-mark), and a failed write of task records is kept and tried again.
describe('the size of the task records and failed writes (#343)', () => {
  /** 20 paths of 2,048 characters in all (`MAX_AGAIN_PATHS`, `MAX_AGAIN_CHARS`). */
  const fullAgain = (tag: string) =>
    Array.from({ length: MAX_AGAIN_PATHS }, (_, i) =>
      `${tag}/${String(i).padStart(2, '0')}`.padEnd(MAX_AGAIN_CHARS / MAX_AGAIN_PATHS, 'p'),
    );
  /** OpenCode's IDs have 30 characters (`ses_` or `msg_` and 26 more). */
  const id = (prefix: string, n: number) => `${prefix}_${String(n).padStart(26, '0')}`;
  const tasksOf = (metadata: Json | undefined) =>
    ((metadata?.[REVIEW_KEY] as Json | undefined)?.tasks ?? {}) as Json;
  const charsOf = (metadata: Json | undefined) => JSON.stringify(tasksOf(metadata)).length;
  /** A write that changes a turn state only, so that the fold is all that happens to the tasks. */
  const touch = (metadata: Json) =>
    withStates(metadata, new Map([['t-touch', turn(1, [['x.ts', 'accepted']])]]), 10);

  it('0, 1 and n records under the budget: nothing folds, the key is written as it came', () => {
    expect(MAX_TASKS_CHARS).toBe(4 * 1024 * 1024);
    // 0: no `tasks` key at all.
    expect(tasksOf(touch({}))).toEqual({});
    // 1 and n (100): lists stay lists.
    for (const count of [1, MAX_REVIEW_TASKS]) {
      const tasks: Json = {};
      for (let i = 0; i < count; i++) {
        tasks[id('msg', i)] = {
          at: i,
          again: ['a.ts'],
          subagents: [{ session: id('ses', i), from: id('msg', i), again: ['b.ts'] }],
        };
      }
      const out = touch({ [REVIEW_KEY]: { turns: {}, tasks } });
      expect(tasksOf(out)).toEqual(tasks);
    }
  });

  it('the budget minus one and the budget: nothing folds; the budget plus one: the oldest record’s list folds, and the key is at the budget', () => {
    const start = (extra: number) => {
      const base = {
        old: { at: 1, again: ['a'] },
        big: { x: '', at: 2 },
      };
      const empty = JSON.stringify(base).length;
      base.big.x = 'r'.repeat(MAX_TASKS_CHARS + extra - empty);
      expect(JSON.stringify(base).length).toBe(MAX_TASKS_CHARS + extra);
      return { [REVIEW_KEY]: { turns: {}, tasks: base } };
    };
    for (const extra of [-1, 0]) {
      const out = touch(start(extra));
      expect(charsOf(out)).toBe(MAX_TASKS_CHARS + extra);
      expect(reviewOf(out).tasks.old?.again).toEqual(['a']);
    }
    const out = touch(start(1));
    expect(charsOf(out)).toBe(MAX_TASKS_CHARS);
    expect(reviewOf(out).tasks.old?.again).toBe(true);
    // The other record, a later version's key in it, is as it came.
    expect(tasksOf(out).big).toEqual(tasksOf(start(1)).big);
  });

  it(`very large: ${String(MAX_REVIEW_TASKS)} records with ${String(MAX_TASK_SUBAGENTS)} sources and full \`again\` lists (about 11.5 MB) fold to the budget; no record and no count goes`, () => {
    const tasks: Json = {};
    for (let i = 0; i < MAX_REVIEW_TASKS; i++) {
      tasks[id('msg', i)] = {
        to: id('msg', 1_000 + i),
        at: i,
        again: fullAgain(`t${String(i)}`),
        subagents: Array.from({ length: MAX_TASK_SUBAGENTS }, (_, j) => ({
          session: id('ses', i * 100 + j),
          from: id('msg', i * 100 + j),
          to: id('msg', 50_000 + i * 100 + j),
          again: fullAgain(`s${String(j)}`),
        })),
        moreSubagents: 1,
        moreFiles: 2,
      };
    }
    const metadata = { [REVIEW_KEY]: { turns: {}, tasks } };
    expect(charsOf(metadata)).toBeGreaterThan(11_000_000);
    const out = touch(metadata);
    expect(charsOf(out)).toBeLessThanOrEqual(MAX_TASKS_CHARS);
    const review = reviewOf(out);
    expect(Object.keys(review.tasks)).toHaveLength(MAX_REVIEW_TASKS);
    for (const [from, task] of Object.entries(review.tasks)) {
      // Every source stays listed (only their lists fold), every count stays.
      expect(task.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
      expect(task).toMatchObject({ moreSubagents: 1, moreFiles: 2, to: (tasks[from] as Json).to });
      expect(taskDone(review, task)).toBe(false);
    }
    // The oldest folded, the newest kept their lists.
    const order = Object.values(review.tasks).sort((a, b) => a.at - b.at);
    expect(order[0]?.again).toBe(true);
    expect(order[0]?.subagents?.every((source) => source.again === true)).toBe(true);
    expect(Array.isArray(order.at(-1)?.again)).toBe(true);
    expect(order.at(-1)?.subagents?.every((source) => Array.isArray(source.again))).toBe(true);
    // A reload (or another window) after the fold reads the same; the next write changes nothing.
    expect(withStates(out ?? {}, new Map(), 10)).toBeUndefined();
    const again = withStates(
      out ?? {},
      new Map([['t-other', turn(1, [['y.ts', 'accepted']])]]),
      10,
    );
    expect(charsOf(again)).toBe(charsOf(out));
  });

  it('when folding the lists is not enough, the oldest records’ sources become counts (one subagent and one file each, a raw list too); what this version cannot read stays', () => {
    const review = reviewOf({
      [REVIEW_KEY]: {
        tasks: {
          a: {
            at: 1,
            subagents: [
              { session: 's1', from: 'm1' },
              { session: 's2', from: 'm2' },
            ],
          },
          b: { at: 2, subagents: [{ session: 's3', from: 'm3', again: ['x.ts'] }], moreFiles: 4 },
          c: {
            at: 3,
            dropped: true,
            subagents: [{ session: 's4' }, { junk: 1 }],
            moreSubagents: 1,
          },
          d: { at: 4 },
        },
      },
    });
    const tasks = new Map(Object.entries(review.tasks));
    const other = { e: 'a record this version cannot read' };
    expect(foldTasks(tasks, other, Number.MAX_SAFE_INTEGER)).toBe(0);
    // A budget of 0: everything folds that can.
    expect(foldTasks(tasks, other, 0)).toBe(3);
    expect(tasks.get('a')).toEqual({ at: 1, moreSubagents: 2, moreFiles: 2, folded: true });
    expect(tasks.get('b')).toEqual({ at: 2, moreSubagents: 1, moreFiles: 5, folded: true });
    // A raw list: each entry one (two entries), on top of the count.
    expect(tasks.get('c')).toEqual({
      at: 3,
      dropped: true,
      moreSubagents: 3,
      moreFiles: 2,
      folded: true,
    });
    expect(tasks.get('d')).toEqual({ at: 4 });
    // Counts at the top stay there.
    const top = new Map([
      [
        'a',
        {
          at: 1,
          subagents: [{ session: 's1', from: 'm1' }],
          moreSubagents: Number.MAX_SAFE_INTEGER,
          moreFiles: Number.MAX_SAFE_INTEGER,
        },
      ],
    ]);
    foldTasks(top, undefined, 0);
    expect(top.get('a')).toMatchObject({
      moreSubagents: Number.MAX_SAFE_INTEGER,
      moreFiles: Number.MAX_SAFE_INTEGER,
    });
  });

  it('a folded record reads as open with every path marked: in this version and as v0.5.0 reads it (`again: true`)', () => {
    const tasks = new Map([
      ['old', { at: 1, again: ['a.ts'], subagents: [{ session: 's1', from: 'm1' }] }],
    ]);
    foldTasks(tasks, undefined, 0);
    const metadata = withStates({}, new Map(), 10, tasks);
    const raw = tasksOf(metadata).old as Json;
    // v0.5.0 reads `at`, `to`, `done` and `again` (`true` or a list); the counts and `folded` are
    // unknown keys.
    expect(raw).toEqual({ at: 1, again: true, moreSubagents: 1, moreFiles: 1, folded: true });
    const review = reviewOf(metadata);
    expect(review.tasks.old).toMatchObject({ again: true, moreSubagents: 1, moreFiles: 1 });
    expect(taskDone(review, review.tasks.old ?? { at: 0 })).toBe(false);
  });

  it('a commit that cuts a task (`baseTo`) keeps a source and a count another window wrote since; the larger count of two commits, never their sum', () => {
    const record = {
      [REVIEW_KEY]: {
        tasks: {
          u1: {
            to: 'u3',
            at: 1,
            subagents: [
              { session: 'sa', from: 'm1' },
              { session: 'sb', from: 'm2' },
            ],
            moreSubagents: 4,
            moreFiles: 9,
            carriedFiles: 2,
          },
        },
      },
    };
    const plain = {
      at: 1,
      to: 'u2',
      subagents: [{ session: 'sa', from: 'm1' }],
      base: [{ session: 'sa', from: 'm1' }],
      moreSubagents: 1,
      moreFiles: 3,
      baseCounts: { moreSubagents: 1, moreFiles: 3 },
    };
    const cut = { ...plain, baseTo: 'u3' };
    const out = reviewOf(withStates(record, new Map(), 1, new Map([['u1', cut]]))).tasks.u1;
    expect(out).toEqual({
      to: 'u2',
      at: 1,
      subagents: [
        { session: 'sa', from: 'm1' },
        { session: 'sb', from: 'm2' },
      ],
      moreSubagents: 4,
      moreFiles: 9,
      carriedFiles: 2,
    });
    // Without `baseTo`: replaced, as before.
    expect(reviewOf(withStates(record, new Map(), 1, new Map([['u1', plain]]))).tasks.u1).toEqual({
      to: 'u2',
      at: 1,
      subagents: [{ session: 'sa', from: 'm1' }],
      moreSubagents: 1,
      moreFiles: 3,
    });
    // Two commits of one task: the later one, made from the record before the earlier one, keeps
    // the larger count.
    const commit = (more: number, base: number) => ({
      at: 1,
      to: 'u3',
      dropped: true as const,
      moreSubagents: more,
      moreFiles: more,
      baseCounts: { moreSubagents: base, moreFiles: base },
    });
    const counted = {
      [REVIEW_KEY]: { tasks: { u1: { to: 'u3', at: 1, moreSubagents: 4, moreFiles: 4 } } },
    };
    const first = withStates(counted, new Map(), 1, new Map([['u1', commit(6, 4)]]));
    expect(reviewOf(first).tasks.u1).toMatchObject({ moreSubagents: 6, moreFiles: 6 });
    // A smaller one: no write, the record keeps 6; a larger one: it wins.
    expect(withStates(first ?? {}, new Map(), 1, new Map([['u1', commit(5, 4)]]))).toBeUndefined();
    const larger = withStates(first ?? {}, new Map(), 1, new Map([['u1', commit(8, 4)]]));
    expect(reviewOf(larger).tasks.u1).toMatchObject({ moreSubagents: 8, moreFiles: 8 });
  });

  describe('a failed write of task records (#343; #352: records that name nothing are not tried again, see review-retry.test.ts)', () => {
    const settled = (promise: Promise<unknown>) => {
      const state = { done: false, failed: undefined as unknown };
      promise.then(
        () => (state.done = true),
        (error: unknown) => (state.failed = error),
      );
      return state;
    };
    it('0, 1 and n failed writes: their callers hear of it, their records are not written and not carried by the next write; turn states the same; what is set next goes', async () => {
      for (const count of [0, 1, 3]) {
        const opencode = fakeOpenCode({});
        let failures = count;
        const client = {
          session: opencode.client.session,
          updateSession: (sessionID: string, body: UpdateSessionBody) =>
            failures-- > 0
              ? Promise.reject(new OpenCodeError(500, 'ServerError', 'down', undefined))
              : opencode.client.updateSession(sessionID, body),
        };
        const states = new ReviewStates(new MetadataWriter(() => client));
        for (let i = 0; i < count; i++) {
          const turnStates = states.set(
            'ses_a',
            `t${String(i)}`,
            1,
            new Map([['a.ts', 'accepted']]),
          );
          const records = states.setTasks('ses_a', new Map([[`u${String(i)}`, { at: i }]]));
          await expect(records).rejects.toThrow('down');
          await expect(turnStates).rejects.toThrow('down');
        }
        await states.setTasks('ses_a', new Map([['u9', { at: 9 }]]));
        expect(opencode.writes).toHaveLength(1);
        expect(reviewOf(opencode.metadata()).tasks).toEqual({ u9: { at: 9 } });
        expect(reviewOf(opencode.metadata()).turns).toEqual({});
        states.dispose();
      }
    });

    it('review 1 of #350, N4: dispose while a write runs and another waits: the one sent settles as written, the waiting callers hear of it, and no later write carries what they set', async () => {
      const opencode = fakeOpenCode({});
      let release = () => undefined as void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const client = {
        session: opencode.client.session,
        updateSession: (sessionID: string, body: UpdateSessionBody) =>
          gate.then(() => opencode.client.updateSession(sessionID, body)),
      };
      const states = new ReviewStates(new MetadataWriter(() => client));
      const sent = settled(states.setTasks('ses_a', new Map([['u1', { at: 1 }]])));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const waiting = settled(states.setTasks('ses_a', new Map([['u2', { at: 2 }]])));
      const turnStates = settled(states.set('ses_a', 't1', 1, new Map([['a.ts', 'accepted']])));
      states.dispose();
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sent.done).toBe(true);
      expect(waiting.failed).toBeInstanceOf(Error);
      expect(turnStates.failed).toBeInstanceOf(Error);
      expect(opencode.writes).toHaveLength(1);
      expect(reviewOf(opencode.metadata()).tasks).toEqual({ u1: { at: 1 } });
      expect(reviewOf(opencode.metadata()).turns).toEqual({});
    });
  });

  it('review 1 of #350, N6: a cut, then a write of the new `to` that names no `baseTo` (a `done`), in one burst: the cut’s old `to` stays, so a source another window added since stays', async () => {
    const s1 = { session: 'ses_s1', from: 'msg_m1' };
    const s2 = { session: 'ses_s2', from: 'msg_m2' };
    const opencode = fakeOpenCode(
      withStates({}, new Map(), 1, new Map([['u1', { at: 1, to: 'u3', subagents: [s1, s2] }]])) ??
        {},
    );
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks(
        'ses_a',
        new Map([['u1', { at: 1, to: 'u2', baseTo: 'u3', base: [s1], subagents: [s1] }]]),
      ),
      states.setTasks(
        'ses_a',
        new Map([['u1', { at: 1, to: 'u2', mergeAgain: true as const, done: true as const }]]),
      ),
    ]);
    expect(opencode.writes).toHaveLength(1);
    const task = reviewOf(opencode.metadata()).tasks.u1;
    expect(task).toMatchObject({ to: 'u2', done: true });
    expect(task?.subagents).toEqual(expect.arrayContaining([s1, s2]));
    expect(JSON.stringify(opencode.metadata())).not.toContain('baseTo');
  });

  it('review 1 of #350, N7: a cut (`baseTo`) keeps a later version’s raw source list of the record it was made from, as a write of the same `to` does', () => {
    const raw = { session: 'ses_z1', shape: 'later' };
    const start = { [REVIEW_KEY]: { tasks: { u1: { at: 1, to: 'u3', subagents: [raw] } } } };
    const s1 = { session: 'ses_s1', from: 'msg_m1' };
    const out = withStates(
      start,
      new Map(),
      1,
      new Map([['u1', { at: 1, to: 'u2', baseTo: 'u3', base: [], subagents: [s1] }]]),
    );
    const written = JSON.stringify(tasksOf(out));
    expect(written).toContain('"ses_z1"');
    expect(written).toContain('"ses_s1"');
    expect(reviewOf(out).tasks.u1?.to).toBe('u2');
    // Another task (no `baseTo`): replaced, as before.
    const other = withStates(
      start,
      new Map(),
      1,
      new Map([['u1', { at: 1, to: 'u2', subagents: [s1] }]]),
    );
    expect(JSON.stringify(tasksOf(other))).not.toContain('"ses_z1"');
  });

  it('review 1 of #350, N3: `done` records fold first, then the open ones, then the `dropped` ones; the sources of a `dropped` record become counts only when all else is not enough', () => {
    const raw = {
      a: { at: 1, again: ['a.ts'], subagents: [{ session: id('ses', 1), from: id('msg', 1) }] },
      b: {
        at: 2,
        done: true,
        again: ['b.ts'],
        subagents: [{ session: id('ses', 2), from: id('msg', 2) }],
      },
      c: {
        at: 0,
        dropped: true,
        subagents: [{ session: id('ses', 3), from: id('msg', 3), again: ['c.ts'] }],
      },
    };
    const fresh = () => new Map(Object.entries(reviewOf({ [REVIEW_KEY]: { tasks: raw } }).tasks));
    const length = (json: Json) => JSON.stringify(json).length;
    const all = length(raw);
    // One char over: only the `done` record's list goes, though it is the newer one.
    const one = fresh();
    expect(foldTasks(one, undefined, all - 1)).toBe(1);
    expect(one.get('b')?.again).toBe(true);
    expect(one.get('a')?.again).toEqual(['a.ts']);
    // Step 2: the `done` record's sources first, then the open one's; the `dropped` one's last.
    const cFolded1 = {
      at: 0,
      dropped: true,
      subagents: [{ session: id('ses', 3), from: id('msg', 3), again: true }],
    };
    const aCounted = { at: 1, again: true, moreSubagents: 1, moreFiles: 1, folded: true as const };
    const bCounted = {
      at: 2,
      done: true,
      again: true,
      moreSubagents: 1,
      moreFiles: 1,
      folded: true as const,
    };
    const onlyB = length({
      a: { at: 1, again: true, subagents: [{ session: id('ses', 1), from: id('msg', 1) }] },
      b: bCounted,
      c: cFolded1,
    });
    const two = fresh();
    foldTasks(two, undefined, onlyB);
    expect(two.get('b')).toEqual(bCounted);
    expect(two.get('a')?.subagents).toEqual([{ session: id('ses', 1), from: id('msg', 1) }]);
    const notDropped = length({ a: aCounted, b: bCounted, c: cFolded1 });
    const three = fresh();
    foldTasks(three, undefined, notDropped);
    expect(three.get('a')).toEqual(aCounted);
    expect(three.get('c')).toEqual(cFolded1);
    // All else is not enough: the `dropped` record's sources go too, each counted.
    const four = fresh();
    foldTasks(four, undefined, notDropped - 1);
    expect(four.get('c')).toEqual({
      at: 0,
      dropped: true,
      moreSubagents: 1,
      moreFiles: 1,
      folded: true,
    });
  });

  it('review 2 of #350, R2-N5: a fold that turns sources into counts marks the record `folded`; a write that keeps the counts keeps it, Accept all (counts 0) drops it with them; another value is not read', () => {
    const start = {
      [REVIEW_KEY]: { tasks: { u1: { at: 1, subagents: [{ session: 's1', from: 'm1' }] } } },
    };
    const tasks = new Map(Object.entries(reviewOf(start).tasks));
    foldTasks(tasks, undefined, 0);
    expect(tasks.get('u1')).toEqual({ at: 1, moreSubagents: 1, moreFiles: 1, folded: true });
    const counted = { at: 1, moreSubagents: 1, moreFiles: 1, folded: true as const };
    const written = withStates({}, new Map(), 1, new Map([['u1', counted]]));
    expect(tasksOf(written)).toEqual({ u1: counted });
    const ended = withStates(
      written ?? {},
      new Map(),
      1,
      new Map([
        [
          'u1',
          {
            at: 1,
            mergeAgain: true as const,
            taskEnd: true as const,
            moreSubagents: 3,
            moreFiles: 3,
          },
        ],
      ]),
    );
    expect(reviewOf(ended).tasks.u1).toMatchObject({ moreSubagents: 3, folded: true });
    const accepted = withStates(
      ended ?? {},
      new Map(),
      1,
      new Map([
        [
          'u1',
          {
            at: 1,
            subagents: [],
            moreSubagents: 0,
            moreFiles: 0,
            carriedSubagents: 0,
            carriedFiles: 0,
          },
        ],
      ]),
    );
    expect(JSON.stringify(tasksOf(accepted))).not.toContain('folded');
    const odd = reviewOf({
      [REVIEW_KEY]: { tasks: { u1: { at: 1, moreFiles: 1, folded: 'yes' } } },
    }).tasks.u1;
    expect(odd?.folded).toBeUndefined();
    expect(odd?.rest).toEqual({ folded: 'yes' });
  });

  it('review 2 of #350, R2-N4: a write serialises the whole metadata once, also past the limit, and not at all without the check (`whole: false`, the `done` flags of `finish`)', () => {
    const meta = (filler: number) => ({
      'other.client': 'x'.repeat(filler),
      [REVIEW_KEY]: { tasks: { u1: { at: 1, again: fullAgain('a') } } },
    });
    const large = (spy: { mock: { results: { value: unknown }[] } }) =>
      spy.mock.results.filter(
        (result) => typeof result.value === 'string' && result.value.length >= 1_000_000,
      ).length;
    const spy = vi.spyOn(JSON, 'stringify');
    try {
      for (const filler of [1_000_000, MAX_METADATA_CHARS - 3_000]) {
        spy.mockClear();
        touch(meta(filler));
        expect(large(spy)).toBe(1);
        spy.mockClear();
        withStates(
          meta(filler),
          new Map([['t-touch', turn(1, [['x.ts', 'accepted']])]]),
          10,
          new Map(),
          { whole: false },
        );
        expect(large(spy)).toBe(0);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('review 1 of #350, N2: a whole metadata past what the event stream takes folds the task records further, to what is left; under it, nothing; nothing is ever dropped for it', () => {
    expect(MAX_METADATA_CHARS).toBe(32 * 1024 * 1024 - 64 * 1024);
    const records = {
      u1: {
        at: 1,
        again: fullAgain('a'),
        subagents: [{ session: id('ses', 1), from: id('msg', 1), again: fullAgain('s') }],
      },
    };
    const meta = (filler: number) => ({
      'other.client': 'x'.repeat(filler),
      [REVIEW_KEY]: { tasks: records },
    });
    // Under it: nothing folds.
    expect(reviewOf(touch(meta(1_000))).tasks.u1?.again).toEqual(fullAgain('a'));
    // Past it by about 1,000 characters: the lists fold, the source stays named.
    const over = touch(meta(MAX_METADATA_CHARS - 3_000));
    expect(JSON.stringify(over).length).toBeLessThanOrEqual(MAX_METADATA_CHARS);
    expect((over?.['other.client'] as string).length).toBe(MAX_METADATA_CHARS - 3_000);
    expect(reviewOf(over).tasks.u1).toMatchObject({
      again: true,
      subagents: [{ session: id('ses', 1), from: id('msg', 1), again: true }],
    });
    // Past it even with all folded: the write goes as it is, every record and count kept.
    const huge = touch(meta(MAX_METADATA_CHARS));
    expect((huge?.['other.client'] as string).length).toBe(MAX_METADATA_CHARS);
    expect(reviewOf(huge).tasks.u1).toEqual({
      at: 1,
      again: true,
      moreSubagents: 1,
      moreFiles: 1,
      folded: true,
    });
  });
});

describe('#348: the record written while a task end’s check runs (review 1 of #346, M1), and review 3 of #350', () => {
  const tasksOf = (metadata: Json | undefined) => reviewOf(metadata ?? {}).tasks;
  const write = (metadata: Json, patches: [string, TaskPatch][]) =>
    withStates(metadata, new Map(), 1_000, new Map(patches)) ?? metadata;
  const provisional = (counts: number): Exclude<TaskPatch, null> => ({
    at: 500,
    mergeAgain: true,
    taskEnd: true,
    provisional: { subagents: 1, files: 1 },
    moreSubagents: counts,
    moreFiles: counts,
  });
  const settles = (
    counts: number,
    extra: Partial<Exclude<TaskPatch, null>> = {},
  ): Exclude<TaskPatch, null> => ({
    at: 500,
    mergeAgain: true,
    taskEnd: true,
    settles: 500,
    moreSubagents: counts,
    moreFiles: counts,
    ...extra,
  });

  it('provisional, then settled: the mark (the provisional write’s `at`) goes, the counts are what the check found (0, 1, n), at most one lower than the record’s, and a `done` counts while nothing is left counted', () => {
    for (const found of [0, 1, 3]) {
      const first = write({}, [['u1', provisional(1)]]);
      expect(tasksOf(first).u1).toEqual({
        at: 500,
        moreSubagents: 1,
        moreFiles: 1,
        checking: 500,
      });
      expect((first[REVIEW_KEY] as Json).tasks).toMatchObject({ u1: { checking: 500 } });
      const done = found === 0 ? { done: true as const } : {};
      const second = write(first, [['u1', settles(found, done)]]);
      expect(tasksOf(second).u1, String(found)).toEqual({
        at: 500,
        ...(found > 0 ? { moreSubagents: found, moreFiles: found } : { done: true }),
      });
    }
    // At most one lower (review 1 of #355, M3): a provisional count of 3 settled with 0 keeps 2, and
    // its `done` does not hold over them.
    const three = write({}, [['u1', provisional(3)]]);
    expect(tasksOf(write(three, [['u1', settles(0, { done: true })]])).u1).toEqual({
      at: 500,
      moreSubagents: 2,
      moreFiles: 2,
    });
  });

  it('review 1 of #355, M1: a task end that names a subagent the record does not list ends a `done` (Accept all while the check ran): 0 such sources keep it, 1 and 3 end it; one listed already keeps it', () => {
    const listed = [{ session: 's0', from: 'm0' }];
    for (const count of [0, 1, 3]) {
      const done = write({}, [['u1', { at: 500, done: true, subagents: listed }]]);
      const sources = [
        ...listed,
        ...Array.from({ length: count }, (_, i) => ({ session: `s${String(i + 1)}`, from: 'm1' })),
      ];
      const after = write(done, [['u1', { ...settles(0), subagents: sources }]]);
      const label = String(count);
      expect(tasksOf(after).u1?.done, label).toBe(count === 0 ? true : undefined);
      expect(tasksOf(after).u1?.subagents?.length, label).toBe(1 + count);
    }
  });

  it('review 1 of #355, M3: a write of the same task that joins below a marked record’s counts keeps the mark (another window’s task end counting 0, or a second provisional one), so the settle takes the one away; one counting as much or more ends it', () => {
    const first = write({}, [['u1', provisional(1)]]);
    // Another window's task end that counts nothing, with its own `at`.
    const other = write(first, [['u1', { at: 600, mergeAgain: true, taskEnd: true }]]);
    expect(tasksOf(other).u1).toEqual({ at: 600, moreSubagents: 1, moreFiles: 1, checking: 500 });
    expect(tasksOf(write(other, [['u1', settles(0)]])).u1).toEqual({ at: 500 });
    // A second window's provisional write on it: it counts already, so it adds nothing.
    const again = write(first, [
      ['u1', { ...provisional(1), at: 700, provisional: { subagents: 1, files: 1 } }],
    ]);
    expect(tasksOf(again).u1).toEqual({ at: 700, moreSubagents: 1, moreFiles: 1, checking: 500 });
    expect(tasksOf(write(again, [['u1', settles(0)]])).u1).toEqual({ at: 500 });
    // As much as the provisional count (1 of 1), or more: the mark goes, the counts join.
    for (const counts of [1, 2]) {
      const more = write(first, [
        [
          'u1',
          { at: 600, mergeAgain: true, taskEnd: true, moreSubagents: counts, moreFiles: counts },
        ],
      ]);
      expect(tasksOf(more).u1?.checking, String(counts)).toBeUndefined();
      expect(tasksOf(write(more, [['u1', settles(0)]])).u1, String(counts)).toEqual({
        at: 500,
        moreSubagents: counts,
        moreFiles: counts,
      });
    }
  });

  it('review 1 of #355, N3: a provisional write that added a file but no subagent (something else was unknown) takes no subagent off a record that counts', () => {
    const before = write({}, [['u1', { at: 5, moreSubagents: 2, moreFiles: 4 }]]);
    const after = write(before, [
      ['u1', { ...provisional(3), moreSubagents: 3, provisional: { subagents: 0, files: 1 } }],
    ]);
    expect(tasksOf(after).u1).toEqual({ at: 500, moreSubagents: 3, moreFiles: 4 });
  });

  it('review 1 of #355, N2: in one burst, a provisional write and a later task end that counts more: no longer provisional, the counts join', async () => {
    const opencode = fakeOpenCode({});
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks('ses_a', new Map([['u1', provisional(1)]])),
      states.setTasks(
        'ses_a',
        new Map([
          ['u1', { at: 600, mergeAgain: true, taskEnd: true, moreSubagents: 2, moreFiles: 2 }],
        ]),
      ),
    ]);
    expect(tasksOf(opencode.metadata()).u1).toEqual({ at: 600, moreSubagents: 2, moreFiles: 2 });
    states.dispose();
  });

  it('review 2 of #355, N1: in one burst, a later task end that counts as much as the provisional write (1 and 1) ends it; one below it (provisional 3, then 2) keeps it, and the settle of the burst keeps that 2', async () => {
    const burst = async (patches: TaskPatch[]) => {
      const opencode = fakeOpenCode({});
      const states = new ReviewStates(new MetadataWriter(() => opencode.client));
      await Promise.all(patches.map((patch) => states.setTasks('ses_a', new Map([['u1', patch]]))));
      expect(opencode.writes).toHaveLength(1);
      states.dispose();
      return tasksOf(opencode.metadata()).u1;
    };
    const other = (counts: number): TaskPatch => ({
      at: 600,
      mergeAgain: true,
      taskEnd: true,
      moreSubagents: counts,
      moreFiles: counts,
    });
    expect(await burst([provisional(1), other(1)])).toEqual({
      at: 600,
      moreSubagents: 1,
      moreFiles: 1,
    });
    expect(await burst([provisional(3), other(2)])).toEqual({
      at: 500,
      moreSubagents: 3,
      moreFiles: 3,
      checking: 500,
    });
    expect(await burst([provisional(3), other(2), settles(0)])).toEqual({
      at: 500,
      moreSubagents: 2,
      moreFiles: 2,
    });
  });

  it('review 2 of #355, N7: another window’s real count between 0 and the provisional count less one keeps the mark, and the settle keeps it (provisional 3, the other window 2, found 0: 2)', () => {
    const first = write({}, [['u1', provisional(3)]]);
    const other = write(first, [
      ['u1', { at: 600, mergeAgain: true, taskEnd: true, moreSubagents: 2, moreFiles: 2 }],
    ]);
    expect(tasksOf(other).u1).toEqual({ at: 600, moreSubagents: 3, moreFiles: 3, checking: 500 });
    expect(tasksOf(write(other, [['u1', settles(0)]])).u1).toEqual({
      at: 500,
      moreSubagents: 2,
      moreFiles: 2,
    });
  });

  it('review 2 of #355, N2: a write that names a subagent the record does not list drops the mark: the settle joins, and its `done` does not land over that source', () => {
    const first = write({}, [['u1', provisional(1)]]);
    const other = write(first, [
      [
        'u1',
        { at: 600, mergeAgain: true, taskEnd: true, subagents: [{ session: 's9', from: 'm9' }] },
      ],
    ]);
    expect(tasksOf(other).u1?.checking).toBeUndefined();
    expect(tasksOf(write(other, [['u1', settles(0, { done: true })]])).u1).toEqual({
      at: 500,
      subagents: [{ session: 's9', from: 'm9' }],
      moreSubagents: 1,
      moreFiles: 1,
    });
  });

  it('review 2 of #355, N7: the mark kept by a v0.5.0 write (its own `at` and `done`, the mark and the counts kept unread): the settle with 0 found keeps the `done`, with a deleted subagent found it ends it', () => {
    const v050 = {
      [REVIEW_KEY]: {
        turns: {},
        tasks: { u1: { at: 600, done: true, moreSubagents: 1, moreFiles: 1, checking: 500 } },
      },
    };
    expect(tasksOf(v050).u1?.checking).toBe(500);
    expect(tasksOf(write(v050, [['u1', settles(0, { done: true })]])).u1).toEqual({
      at: 500,
      done: true,
    });
    const found = [{ session: 's1', from: 'm1' }];
    expect(tasksOf(write(v050, [['u1', settles(0, { subagents: found })]])).u1).toEqual({
      at: 500,
      subagents: found,
    });
  });

  it('a record of the same task that counts already (and is not done): no mark, and the one for what is not read is left out; the settling write then joins (never lower)', () => {
    const before = write({}, [['u1', { at: 5, moreSubagents: 2, moreFiles: 4 }]]);
    const first = write(before, [['u1', provisional(1)]]);
    expect(tasksOf(first).u1).toEqual({ at: 500, moreSubagents: 2, moreFiles: 4 });
    const second = write(first, [['u1', settles(0)]]);
    expect(tasksOf(second).u1).toEqual({ at: 500, moreSubagents: 2, moreFiles: 4 });
    // A done record without counts gets the mark: the task end reopens it.
    const done = write({}, [['u1', { at: 5, done: true }]]);
    expect(tasksOf(write(done, [['u1', provisional(1)]])).u1).toMatchObject({ checking: 500 });
  });

  it('another write between (another window’s task end, its own `at`; a fold of the record): the mark goes, and the settling write joins the counts (never lower)', () => {
    const first = write({}, [['u1', provisional(1)]]);
    const other = write(first, [
      ['u1', { at: 600, mergeAgain: true, taskEnd: true, moreSubagents: 1, moreFiles: 1 }],
    ]);
    expect(tasksOf(other).u1?.checking).toBeUndefined();
    expect(tasksOf(write(other, [['u1', settles(0)]])).u1).toMatchObject({
      moreSubagents: 1,
      moreFiles: 1,
    });
    // A fold turned sources into counts: no longer the provisional write's alone.
    const tasks = new Map(
      Object.entries(
        tasksOf(
          write({}, [['u1', { ...provisional(1), subagents: [{ session: 's1', from: 'm1' }] }]]),
        ),
      ),
    );
    expect(tasks.get('u1')?.checking).toBe(500);
    foldTasks(tasks, undefined, 10);
    expect(tasks.get('u1')).toMatchObject({ moreSubagents: 2, moreFiles: 2, folded: true });
    expect(tasks.get('u1')?.checking).toBeUndefined();
  });

  it('in one burst: a provisional write not yet sent and the one that settles it are one task end with the latter’s counts; with another task end of the burst it stays provisional', async () => {
    for (const second of ['settles', 'task end'] as const) {
      const opencode = fakeOpenCode({});
      const states = new ReviewStates(new MetadataWriter(() => opencode.client));
      await Promise.all([
        states.setTasks('ses_a', new Map([['u1', provisional(1)]])),
        states.setTasks(
          'ses_a',
          new Map([
            [
              'u1',
              second === 'settles'
                ? settles(0)
                : { at: 500, mergeAgain: true, taskEnd: true, moreSubagents: 0, moreFiles: 0 },
            ],
          ]),
        ),
      ]);
      expect(opencode.writes, second).toHaveLength(1);
      expect(tasksOf(opencode.metadata()).u1, second).toEqual(
        second === 'settles'
          ? { at: 500 }
          : { at: 500, moreSubagents: 1, moreFiles: 1, checking: 500 },
      );
      states.dispose();
    }
  });

  it('review 3 of #350, N1 and N3: `folded` stays next to carried counts alone; a write that adds only the mark is written; a burst keeps an earlier patch’s mark', async () => {
    const carried = write({}, [
      ['u1', { at: 1, carriedSubagents: 2, carriedFiles: 2, folded: true }],
    ]);
    expect(tasksOf(carried).u1?.folded).toBe(true);
    const plain = write({}, [['u2', { at: 1, moreSubagents: 1, moreFiles: 1 }]]);
    expect(
      withStates(
        plain,
        new Map(),
        1_000,
        new Map([['u2', { at: 1, moreSubagents: 1, moreFiles: 1, folded: true }]]),
      ),
    ).toBeDefined();
    const opencode = fakeOpenCode({});
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks(
        'ses_a',
        new Map([['u3', { at: 1, moreSubagents: 1, moreFiles: 1, folded: true }]]),
      ),
      states.setTasks('ses_a', new Map([['u3', { at: 1, moreSubagents: 2, moreFiles: 2 }]])),
    ]);
    expect(tasksOf(opencode.metadata()).u3).toEqual({
      at: 1,
      moreSubagents: 2,
      moreFiles: 2,
      folded: true,
    });
    states.dispose();
  });

  it('review 3 of #350, N6: a `setTasks` while a write runs that then fails resolves with its own write; `set` and `setTasks` after `dispose` fail and write nothing', async () => {
    const opencode = fakeOpenCode({});
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const client = {
      session: opencode.client.session,
      updateSession: (sessionID: string, body: UpdateSessionBody) =>
        calls++ === 0
          ? gate.then(() =>
              Promise.reject(new OpenCodeError(500, 'ServerError', 'down', undefined)),
            )
          : opencode.client.updateSession(sessionID, body),
    };
    const states = new ReviewStates(new MetadataWriter(() => client));
    const first = states.setTasks('ses_a', new Map([['u1', { at: 1 }]]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const later = states.setTasks('ses_a', new Map([['u2', { at: 2 }]]));
    release();
    await expect(first).rejects.toThrow('down');
    await later;
    expect(tasksOf(opencode.metadata())).toEqual({ u2: { at: 2 } });
    states.dispose();
    await expect(states.setTasks('ses_a', new Map([['u3', { at: 3 }]]))).rejects.toBeInstanceOf(
      Error,
    );
    await expect(
      states.set('ses_a', 't1', 1, new Map([['a.ts', 'accepted']])),
    ).rejects.toBeInstanceOf(Error);
    expect(opencode.writes).toHaveLength(1);
  });
});

describe('review 3 of #350, N6: `folded` through a cut', () => {
  it('a cut (`baseTo`) keeps the mark with the counts; a write of another `to` (another task) drops it', () => {
    const start =
      withStates(
        {},
        new Map(),
        1,
        new Map([['u1', { at: 1, to: 'u3', moreSubagents: 3, moreFiles: 3, folded: true }]]),
      ) ?? {};
    const cut =
      withStates(start, new Map(), 1, new Map([['u1', { at: 1, to: 'u2', baseTo: 'u3' }]])) ?? {};
    expect(reviewOf(cut).tasks.u1).toEqual({
      at: 1,
      to: 'u2',
      moreSubagents: 3,
      moreFiles: 3,
      folded: true,
    });
    const other = withStates(start, new Map(), 1, new Map([['u1', { at: 1, to: 'u4' }]])) ?? {};
    expect(reviewOf(other).tasks.u1).toEqual({ at: 1, to: 'u4' });
  });
});
