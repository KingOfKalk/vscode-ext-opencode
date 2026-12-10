// SPEC-CHG-01, SPEC-CHG-11, decision 5 of #16: the review states in `vscodeExt.review` of the
// session's metadata. Only accepted and discarded are kept, at most 2,000 entries (older turns then
// count as accepted), every other key is kept, and a burst of states is one write.
import { describe, expect, it } from 'vitest';
import type { UpdateSessionBody } from '../../src/api/client';
import type { Json } from '../../src/api/json';
import { MetadataWriter } from '../../src/permissions/modes';
import {
  MAX_AGAIN_PATHS,
  MAX_REVIEW_ENTRIES,
  MAX_REVIEW_TASKS,
  REVIEW_KEY,
  type ReviewState,
  ReviewStates,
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
  return { client, writes, metadata: () => metadata };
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
    ['MAX_AGAIN_PATHS paths', paths(MAX_AGAIN_PATHS), paths(MAX_AGAIN_PATHS)],
    ['MAX_AGAIN_PATHS + 1 paths', paths(MAX_AGAIN_PATHS + 1), true],
    ['a path too long to keep', ['x'.repeat(5000)], true],
  ] as const)('`again` of %s is written as %j', (_name, again, written) => {
    const next = withStates({}, new Map(), 10, new Map([['t1', { at: 5, again: [...again] }]]));
    expect(tasksOf(next).t1?.again).toEqual(written);
  });

  it('a record whose `again` this version cannot read is kept as it came', () => {
    for (const again of [[], 'a.ts', paths(MAX_AGAIN_PATHS + 1), [1], false]) {
      const metadata: Json = { [REVIEW_KEY]: { tasks: { t1: { at: 5, again } } } };
      expect(tasksOf(metadata)).toEqual({});
      const next = withStates(metadata, new Map(), 10, new Map([['t9', { at: 9 }]]));
      expect((next as Record<string, Record<string, Json>>)[REVIEW_KEY]?.tasks).toMatchObject({
        t1: { at: 5, again },
      });
    }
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
