// SPEC-CHG-06, SPEC-CHG-10, #352: a write of task records that fails, or that a reload cuts off, is
// not lost. What it adds joins the record later (`TaskJoin`: sources unioned, the larger counts,
// the wider `to`; never a `done`, a removal or a lower count), retried with a growing wait, before
// later writes of the session, at once when the connection is back, and kept in the workspace
// state for the next start. Over-mark, never under-mark.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateSessionBody } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import type { Json } from '../../src/api/json';
import { MetadataWriter, NotConnectedError } from '../../src/permissions/modes';
import {
  MAX_ODD_TRIES,
  MAX_PENDING_CHARS,
  MAX_REVIEW_TASKS,
  MAX_TASK_SUBAGENTS,
  MAX_TASKS_CHARS,
  RETRY_DELAYS_MS,
  SLOW_AFTER,
  SLOW_RETRY_MS,
  REVIEW_KEY,
  ReviewStates,
  type StoredSource,
  type TaskJoin,
  type TaskPatch,
  reviewOf,
  taskJoin,
  withStates,
} from '../../src/review/states';

/** OpenCode's copy of one session's metadata; `fail` decides the answer of each PATCH. */
function fakeOpenCode(initial: Json = {}) {
  let metadata = initial;
  const writes: Json[] = [];
  let fail: (call: number) => Error | undefined = () => undefined;
  let calls = 0;
  const client = {
    session: () => Promise.resolve({ id: 'ses_a', metadata } as Json),
    updateSession: (_id: string, body: UpdateSessionBody) => {
      const error = fail(calls++);
      if (error) return Promise.reject(error);
      metadata = body.metadata as Json;
      writes.push(metadata);
      return Promise.resolve();
    },
  };
  return {
    client,
    writes,
    metadata: () => metadata,
    tasks: () => reviewOf(metadata).tasks,
    /** Another window's write. */
    set: (next: Json) => {
      metadata = next;
    },
    failWith: (decide: (call: number) => Error | undefined) => {
      fail = decide;
    },
    calls: () => calls,
  };
}

/** The workspace state of the extension: the value as last saved. */
function memory(initial?: unknown) {
  const box = { value: initial, saves: 0 };
  return {
    box,
    persist: {
      load: () => box.value,
      save: (value: Json | undefined) => {
        box.value = value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as Json);
        box.saves++;
      },
    },
  };
}

const down = () => new OpenCodeError(500, 'ServerError', 'down', undefined);
const source = (n: number, extra: Partial<StoredSource> = {}): StoredSource => ({
  session: `ses_s${String(n)}`,
  from: `msg_m${String(n)}`,
  ...extra,
});
/** A task end of task `u1` (`TaskResults.record`). */
const end = (
  to: string | undefined,
  sources: StoredSource[],
  more = 0,
): Exclude<TaskPatch, null> => ({
  at: 10,
  ...(to === undefined ? {} : { to }),
  mergeAgain: true,
  taskEnd: true,
  subagents: sources,
  ...(more > 0 ? { moreSubagents: more, moreFiles: more } : {}),
});
const recorded = (tasks: Record<string, Exclude<TaskPatch, null>>): Json =>
  withStates({}, new Map(), 1, new Map(Object.entries(tasks))) ?? {};
const sessionsOf = (list: StoredSource[] | readonly StoredSource[] | undefined) =>
  (list ?? []).map((one) => one.session).sort();
const join = (patch: TaskPatch): TaskJoin => {
  const out = taskJoin(patch);
  if (!out) throw new Error('no join');
  return out;
};
const joined = (metadata: Json, joins: Record<string, TaskJoin>): Json | undefined =>
  withStates(metadata, new Map(), 1, new Map(), { joins: new Map(Object.entries(joins)) });

describe('#352: what a failed write still adds (taskJoin)', () => {
  it('a removal, a `done` alone and a write that names nothing add nothing; `done`, zeroed counts and a cleared `again` go', () => {
    expect(taskJoin(null)).toBeUndefined();
    expect(taskJoin({ at: 1, to: 'u2', done: true })).toBeUndefined();
    expect(taskJoin({ at: 1, mergeAgain: true, taskEnd: true, done: true })).toBeUndefined();
    expect(
      taskJoin({
        at: 1,
        moreSubagents: 0,
        moreFiles: 0,
        again: [],
        subagents: [],
        base: [source(1)],
      }),
    ).toBeUndefined();
    // Review 1 of #361, m3 (c): a `done` this window judged adds nothing, also with `again` and
    // counts (copies of an older record).
    expect(
      taskJoin({ at: 1, to: 'u2', done: true, again: ['x.ts'], moreSubagents: 2, moreFiles: 3 }),
    ).toBeUndefined();
    // A cut keeps its counts, without its `done`; a task end is marked as one.
    expect(
      join({ at: 1, to: 'u2', baseTo: 'u3', done: true, moreSubagents: 2, moreFiles: 3 }),
    ).toEqual({ record: { at: 1, to: 'u2', moreSubagents: 2, moreFiles: 3 }, cutFrom: 'u3' });
    expect(join(end('u3', [], 2))).toEqual({
      record: { at: 10, to: 'u3', moreSubagents: 2, moreFiles: 2 },
      taskEnd: true,
    });
  });

  it('a commit’s removal (`orGone`, `dropped`) keeps only `dropped`; a cut keeps where it came from (`cutFrom`)', () => {
    expect(
      join({
        at: 1,
        dropped: true,
        again: [],
        subagents: [],
        base: [source(1)],
        moreSubagents: 0,
        moreFiles: 0,
        orGone: true,
      }),
    ).toEqual({ record: { at: 1, dropped: true } });
    expect(join({ at: 1, to: 'u2', baseTo: 'u3', subagents: [source(1)], base: [] })).toEqual({
      record: { at: 1, to: 'u2', subagents: [source(1)] },
      cutFrom: 'u3',
    });
  });

  it('the lists of a burst (`priors`) and the list that replaces the record’s join, with no cap (review 1 of #361, M1); the write caps them and adds those past the cap to the counts, as a lower bound', () => {
    const many = Array.from({ length: MAX_TASK_SUBAGENTS + 3 }, (_, i) => source(i));
    const out = join({
      at: 1,
      subagents: many.slice(10),
      base: [],
      priors: [{ list: many.slice(0, 10) }],
    });
    expect(out.record.subagents).toHaveLength(MAX_TASK_SUBAGENTS + 3);
    expect(out.record.moreSubagents).toBeUndefined();
    const written = reviewOf(joined({}, { u1: out })).tasks.u1;
    expect(written?.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(written).toMatchObject({ moreSubagents: 3, moreFiles: 3, folded: true });
    // Over a record that counts other descendants: added, not the larger of the two.
    const theirs = recorded({ u1: { at: 1, moreSubagents: 40, moreFiles: 40 } });
    expect(reviewOf(joined(theirs, { u1: out })).tasks.u1).toMatchObject({
      moreSubagents: 43,
      moreFiles: 43,
    });
  });
});

describe('#352: a join meets the record as it is now (withStates `joins`)', () => {
  it('0 joins: no change; 1 join without a record: the record; one that names nothing new: no write', () => {
    expect(joined({}, {})).toBeUndefined();
    const one = joined({}, { u1: join(end('u3', [source(1), source(2)], 2)) });
    expect(reviewOf(one).tasks.u1).toEqual({
      at: 10,
      to: 'u3',
      subagents: [source(1), source(2)],
      moreSubagents: 2,
      moreFiles: 2,
    });
    expect(joined(one ?? {}, { u1: join(end('u3', [source(2)], 1)) })).toBeUndefined();
    // `dropped` alone makes no record of its own.
    expect(
      joined({}, { u1: join({ at: 1, dropped: true, subagents: [], base: [] }) }),
    ).toBeUndefined();
  });

  it('another window wrote a newer state (a later `to`, its own source and larger counts, `done`): everything of both stays, the wider `to`, the larger counts, `done` goes', () => {
    const theirs = recorded({
      u1: {
        at: 20,
        to: 'u4',
        subagents: [source(1), source(3)],
        moreSubagents: 5,
        moreFiles: 1,
        done: true,
      },
    });
    const out = joined(theirs, { u1: join(end('u3', [source(1), source(2)], 2)) });
    const task = reviewOf(out).tasks.u1;
    expect(task?.to).toBe('u4');
    expect(sessionsOf(task?.subagents)).toEqual(['ses_s1', 'ses_s2', 'ses_s3']);
    expect(task).toMatchObject({ moreSubagents: 5, moreFiles: 2, at: 20 });
    expect(task?.done).toBeUndefined();
  });

  it('a record another window cut (an earlier `to`): the wider `to`, its sources and counts kept; a join of the cut itself where the record still has the old `to` takes the cut', () => {
    const cut = recorded({
      u1: { at: 10, to: 'u2', subagents: [source(1)], moreSubagents: 1, moreFiles: 1 },
    });
    const out = reviewOf(joined(cut, { u1: join(end('u3', [source(2)])) })).tasks.u1;
    expect(out?.to).toBe('u3');
    expect(sessionsOf(out?.subagents)).toEqual(['ses_s1', 'ses_s2']);
    expect(out).toMatchObject({ moreSubagents: 1, moreFiles: 1 });
    const old = recorded({ u1: { at: 10, to: 'u3', subagents: [source(1), source(2)] } });
    const ours = join({
      at: 10,
      to: 'u2',
      baseTo: 'u3',
      subagents: [source(1)],
      base: [source(1), source(2)],
    });
    const applied = reviewOf(joined(old, { u1: ours })).tasks.u1;
    expect(applied?.to).toBe('u2');
    // The list joins: what the cut dropped stays (over-mark).
    expect(sessionsOf(applied?.subagents)).toEqual(['ses_s1', 'ses_s2']);
    // A cut to a single user turn (no `to` left).
    const single = join({ at: 10, baseTo: 'u3', subagents: [source(1)], base: [] });
    expect(reviewOf(joined(old, { u1: single })).tasks.u1?.to).toBeUndefined();
  });

  it('counts take the larger value, never the sum', () => {
    const theirs = recorded({
      u1: { at: 10, to: 'u3', moreSubagents: 3, moreFiles: 3, carriedFiles: 4 },
    });
    expect(
      joined(theirs, { u1: join({ at: 10, to: 'u3', moreSubagents: 2, carriedFiles: 1 }) }),
    ).toBeUndefined();
    const raised = reviewOf(
      joined(theirs, { u1: join({ at: 10, to: 'u3', moreSubagents: 5, carriedFiles: 1 }) }),
    ).tasks.u1;
    expect(raised).toMatchObject({ moreSubagents: 5, moreFiles: 3, carriedFiles: 4 });
  });

  it('a `done` record stays `done` where the join adds nothing, and ends where it adds a source or a count', () => {
    const done = recorded({ u1: { at: 10, to: 'u3', subagents: [source(1)], done: true } });
    expect(joined(done, { u1: join(end('u3', [source(1)])) })).toBeUndefined();
    expect(
      reviewOf(joined(done, { u1: join(end('u3', [source(2)])) })).tasks.u1?.done,
    ).toBeUndefined();
    expect(reviewOf(joined(done, { u1: join(end('u3', [], 1)) })).tasks.u1?.done).toBeUndefined();
  });

  it('#348: the mark `checking` stays where the join changes nothing and goes with a change', () => {
    const marked: Json = {
      [REVIEW_KEY]: {
        tasks: { u1: { at: 10, to: 'u3', moreSubagents: 2, moreFiles: 2, checking: 10 } },
      },
    };
    expect(joined(marked, { u1: join(end('u3', [], 1)) })).toBeUndefined();
    const out = reviewOf(joined(marked, { u1: join(end('u3', [source(1)], 1)) })).tasks.u1;
    expect(out?.checking).toBeUndefined();
    expect(out).toMatchObject({ moreSubagents: 2, moreFiles: 2 });
  });

  it('review 1 of #361, m2: a retried task end that counts as much as a provisional record drops the mark, so the settle that found nothing cannot take the count away', () => {
    const provisional = recorded({
      u1: {
        at: 10,
        to: 'u3',
        mergeAgain: true,
        taskEnd: true,
        moreSubagents: 1,
        moreFiles: 1,
        provisional: { subagents: 1, files: 1 },
      },
    });
    expect(reviewOf(provisional).tasks.u1?.checking).toBe(10);
    // Another window's task end counts one descendant D of its own: equal counts.
    const retried = joined(provisional, { u1: join({ ...end('u3', [], 1), at: 20 }) }) ?? {};
    expect(reviewOf(retried).tasks.u1?.checking).toBeUndefined();
    const settled = withStates(
      retried,
      new Map(),
      1,
      new Map([
        [
          'u1',
          {
            at: 10,
            to: 'u3',
            mergeAgain: true as const,
            taskEnd: true as const,
            settles: 10,
            moreSubagents: 0,
            moreFiles: 0,
          },
        ],
      ]),
    );
    expect(reviewOf(settled ?? retried).tasks.u1?.moreSubagents ?? 0).toBeGreaterThanOrEqual(1);
    expect(reviewOf(settled ?? retried).tasks.u1?.done).toBeUndefined();
  });

  it('review 1 of #361, m2: a retried task end that counts anything ends a `done`, as the task end itself does (B1 of #342)', () => {
    const done = recorded({ u1: { at: 10, to: 'u3', moreSubagents: 2, moreFiles: 2, done: true } });
    const out = reviewOf(joined(done, { u1: join(end('u3', [], 1)) })).tasks.u1;
    expect(out?.done).toBeUndefined();
    expect(out).toMatchObject({ moreSubagents: 2, moreFiles: 2 });
    // Not so a join that is no task end (a cut's counts): no change, `done` stays.
    expect(
      joined(done, { u1: join({ at: 10, to: 'u3', baseTo: 'u4', moreSubagents: 1 }) }),
    ).toBeUndefined();
  });

  it('review 1 of #361, M1: the counts of sources the workspace state folded (`extra`) are added to the record’s counts, which stand for other descendants', async () => {
    const opencode = fakeOpenCode(
      recorded({
        u1: { at: 10, to: 'u3', subagents: [source(1)], moreSubagents: 40, moreFiles: 40 },
      }),
    );
    const { persist } = memory({
      ses_a: {
        u1: { at: 10, to: 'u3', taskEnd: true, extraSubagents: 50, extraFiles: 50, folded: true },
      },
    });
    const states = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
    states.retryNow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(opencode.tasks().u1).toMatchObject({
      subagents: [source(1)],
      moreSubagents: 90,
      moreFiles: 90,
      folded: true,
    });
    states.dispose();
  });

  it('review 1 of #361, m4: a join of a task older than every record of a full session does not push out a newer record; a newer one does push out the oldest', () => {
    const full: Record<string, Exclude<TaskPatch, null>> = {};
    for (let t = 0; t < MAX_REVIEW_TASKS; t++) {
      full[`r${String(t)}`] = { at: 100 + t, moreSubagents: 1, moreFiles: 1 };
    }
    const start = recorded(full);
    const old = joined(start, { old: join({ at: 5, moreSubagents: 1 }) });
    const kept = reviewOf(old ?? start).tasks;
    expect(Object.keys(kept)).toHaveLength(MAX_REVIEW_TASKS);
    expect(kept.old).toBeUndefined();
    expect(kept.r0).toBeDefined();
    const newer = reviewOf(joined(start, { newer: join({ at: 500, moreSubagents: 1 }) })).tasks;
    expect(Object.keys(newer)).toHaveLength(MAX_REVIEW_TASKS);
    expect(newer.newer).toBeDefined();
    expect(newer.r0).toBeUndefined();
  });

  it('100 records with 50 sources each, joined with records of 50 other sources: every record and every source is there, those past the cap counted; the cap of 100 records spares them', () => {
    const theirs: Record<string, Exclude<TaskPatch, null>> = {};
    const joins: Record<string, TaskJoin> = {};
    for (let t = 0; t < MAX_REVIEW_TASKS; t++) {
      const of = (offset: number) =>
        Array.from({ length: MAX_TASK_SUBAGENTS }, (_, i) =>
          source(t * 1000 + offset + i, { again: [`p${String(i)}.ts`] }),
        );
      theirs[`u${String(t)}`] = { at: t, to: `v${String(t)}`, subagents: of(0) };
      joins[`u${String(t)}`] = join({ ...end(`v${String(t)}`, of(500)), at: t });
    }
    // One more record of the other window, older than every join: the cap drops it, not a join.
    theirs.u_old = { at: -1, subagents: [source(99_999)] };
    const out = joined(recorded(theirs), joins);
    const tasks = reviewOf(out).tasks;
    expect(Object.keys(tasks)).toHaveLength(MAX_REVIEW_TASKS);
    for (let t = 0; t < MAX_REVIEW_TASKS; t++) {
      const task = tasks[`u${String(t)}`];
      expect(task?.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
      expect(task).toMatchObject({
        moreSubagents: MAX_TASK_SUBAGENTS,
        moreFiles: MAX_TASK_SUBAGENTS,
        folded: true,
      });
    }
  });

  it('a join that brings the `tasks` key past `MAX_TASKS_CHARS` folds as any write (over-mark: nothing goes)', () => {
    const long = (i: number) => `${'d'.repeat(90)}/${String(i)}.ts`;
    const joins: Record<string, TaskJoin> = {};
    for (let t = 0; t < MAX_REVIEW_TASKS; t++) {
      const sources = Array.from({ length: MAX_TASK_SUBAGENTS }, (_, i) =>
        source(t * 1000 + i, { again: Array.from({ length: 20 }, (_, p) => long(p)) }),
      );
      joins[`u${String(t)}`] = join({ ...end(`v${String(t)}`, sources), at: t });
    }
    const out = joined({}, joins);
    const chars = JSON.stringify((out?.[REVIEW_KEY] as Json).tasks).length;
    expect(chars).toBeLessThanOrEqual(MAX_TASKS_CHARS);
    const tasks = reviewOf(out).tasks;
    expect(Object.keys(tasks)).toHaveLength(MAX_REVIEW_TASKS);
    for (const task of Object.values(tasks)) {
      // Each source is still listed (`again: true`) or counted.
      expect((task.subagents?.length ?? 0) + (task.moreSubagents ?? 0)).toBe(MAX_TASK_SUBAGENTS);
    }
  });
});

describe('#352: ReviewStates tries failed task records again', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([1, 3, 12])(
    'a write that fails %i times: its caller hears of the first failure; the records are written on the retry after it, with growing waits',
    async (failures) => {
      const opencode = fakeOpenCode();
      opencode.failWith((call) => (call < failures ? down() : undefined));
      const states = new ReviewStates(new MetadataWriter(() => opencode.client));
      await expect(
        states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)], 1)]])),
      ).rejects.toThrow('down');
      // The waits: 1, 2, 5, 10, 30 s, then 60 s each, and SLOW_RETRY_MS from the SLOW_AFTER-th failure.
      let waited = 0;
      for (let i = 0; i < failures; i++) {
        const wait =
          i + 1 >= SLOW_AFTER
            ? SLOW_RETRY_MS
            : (RETRY_DELAYS_MS[Math.min(i, RETRY_DELAYS_MS.length - 1)] ?? 0);
        await vi.advanceTimersByTimeAsync(wait - 1);
        expect(opencode.calls()).toBe(i + 1);
        await vi.advanceTimersByTimeAsync(1);
        waited += wait;
      }
      expect(opencode.calls()).toBe(failures + 1);
      expect(waited).toBeGreaterThan(0);
      expect(opencode.writes).toHaveLength(1);
      expect(opencode.tasks().u1).toMatchObject({
        to: 'u3',
        subagents: [source(1)],
        moreSubagents: 1,
      });
      // Nothing is left to try.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(opencode.calls()).toBe(failures + 1);
      states.dispose();
    },
  );

  it.each([
    [400, 'drop'],
    [403, 'drop'],
    [422, 'drop'],
    [404, 'gone'],
  ])('a %i: given up at once, not tried again, not kept for a reload', async (status) => {
    const opencode = fakeOpenCode();
    const { box, persist } = memory();
    opencode.failWith(() => new OpenCodeError(status, 'Refused', 'no', undefined));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)])]])),
    ).rejects.toThrow('no');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(opencode.calls()).toBe(1);
    expect(box.value).toBeUndefined();
    states.dispose();
  });

  it.each([401, 408, 429, 503, 0])('a %i is transient: tried again', async (status) => {
    const opencode = fakeOpenCode();
    opencode.failWith((call) =>
      call === 0 ? new OpenCodeError(status, 'X', 'later', undefined) : undefined,
    );
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)])]])),
    ).rejects.toThrow('later');
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
    expect(opencode.tasks().u1?.subagents).toEqual([source(1)]);
    states.dispose();
  });

  it('an error of this version (not OpenCode’s, not the connection): at most MAX_ODD_TRIES retries, then given up', async () => {
    const opencode = fakeOpenCode();
    opencode.failWith(() => new TypeError('a bug'));
    const warn = vi.fn();
    const states = new ReviewStates(new MetadataWriter(() => opencode.client), {
      log: { debug: () => undefined, warn },
    });
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)])]])),
    ).rejects.toThrow('a bug');
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(opencode.calls()).toBe(1 + MAX_ODD_TRIES);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not tried again'));
    states.dispose();
  });

  it('offline, then back: the retry waits for the connection and goes at once when it is back (retryNow)', async () => {
    const opencode = fakeOpenCode();
    let connected = false;
    const states = new ReviewStates(
      new MetadataWriter(() => (connected ? opencode.client : undefined)),
    );
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)], 2)]])),
    ).rejects.toBeInstanceOf(NotConnectedError);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(opencode.writes).toHaveLength(0);
    connected = true;
    states.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(opencode.tasks().u1).toMatchObject({ subagents: [source(1)], moreSubagents: 2 });
    states.dispose();
  });

  it('the owed records go ahead of the next write of the session, in a write of their own; turn states are not retried', async () => {
    const opencode = fakeOpenCode();
    opencode.failWith((call) => (call === 0 ? down() : undefined));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    const turnStates = states.set('ses_a', 't1', 1, new Map([['a.ts', 'accepted']]));
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)])]])),
    ).rejects.toThrow('down');
    await expect(turnStates).rejects.toThrow('down');
    await states.setTasks('ses_a', new Map([['u5', end(undefined, [source(5)])]]));
    expect(opencode.writes).toHaveLength(2);
    expect(Object.keys(reviewOf(opencode.writes[0]).tasks)).toEqual(['u1']);
    expect(Object.keys(opencode.tasks()).sort()).toEqual(['u1', 'u5']);
    expect(opencode.tasks().u1?.to).toBe('u3');
    expect(reviewOf(opencode.metadata()).turns).toEqual({});
    states.dispose();
  });

  it('review 2 of #350, R2-M1 (a): a failed task end (S2), then a cut of the same task that is written: the retry still brings S2', async () => {
    const opencode = fakeOpenCode(recorded({ u1: { at: 10, to: 'u3', subagents: [source(1)] } }));
    opencode.failWith((call) => (call === 0 ? down() : undefined));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1), source(2)])]])),
    ).rejects.toThrow('down');
    // The cut, made from the record (S1 only); the owed task end goes first.
    await states.setTasks(
      'ses_a',
      new Map([
        ['u1', { at: 10, to: 'u2', baseTo: 'u3', subagents: [source(1)], base: [source(1)] }],
      ]),
    );
    const task = opencode.tasks().u1;
    expect(task?.to).toBe('u2');
    expect(sessionsOf(task?.subagents)).toEqual(['ses_s1', 'ses_s2']);
    states.dispose();
  });

  it('review 2 of #350, R2-M1 (a) while the retry also fails: the cut is written, and the retry (moved with the cut, review 1 of #361, m3) joins S2 into it without widening it back', async () => {
    const opencode = fakeOpenCode(recorded({ u1: { at: 10, to: 'u3', subagents: [source(1)] } }));
    // The task end and its first retry fail; the cut is written.
    opencode.failWith((call) => (call <= 1 ? down() : undefined));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1), source(2)])]])),
    ).rejects.toThrow('down');
    await states.setTasks(
      'ses_a',
      new Map([
        ['u1', { at: 10, to: 'u2', baseTo: 'u3', subagents: [source(1)], base: [source(1)] }],
      ]),
    );
    expect(opencode.tasks().u1?.to).toBe('u2');
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[1] ?? 0);
    const task = opencode.tasks().u1;
    // The owed task end follows the cut of this window (`retarget`): its `to` stays the cut's.
    expect(task?.to).toBe('u2');
    expect(sessionsOf(task?.subagents)).toEqual(['ses_s1', 'ses_s2']);
    states.dispose();
  });

  it('review 2 of #350, R2-M1 (b): a `done` judged while a write is owed, then a task end with a new source: no `done` over it', async () => {
    const opencode = fakeOpenCode(recorded({ u1: { at: 10, to: 'u3', subagents: [source(1)] } }));
    opencode.failWith((call) => (call <= 1 ? down() : undefined));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    const done = states.setTasks(
      'ses_a',
      new Map([['u1', { at: 10, to: 'u3', mergeAgain: true as const, done: true as const }]]),
    );
    const ended = states.setTasks('ses_a', new Map([['u1', end('u3', [source(3)])]]));
    await expect(done).rejects.toThrow('down');
    await expect(ended).rejects.toThrow('down');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const task = opencode.tasks().u1;
    expect(task?.done).toBeUndefined();
    expect(sessionsOf(task?.subagents)).toEqual(['ses_s1', 'ses_s3']);
    states.dispose();
  });

  it('review 2 of #350, R2-M2: a retried task end (`to` u3) after another window’s record of `to` u4, and a judged `done` (with `again`, which adds nothing: review 1 of #361, m3) after another window’s cut: their records stay', async () => {
    const opencode = fakeOpenCode();
    opencode.failWith((call) => (call === 0 ? down() : undefined));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1), source(2)], 1)]])),
    ).rejects.toThrow('down');
    opencode.set(
      recorded({
        u1: {
          at: 30,
          to: 'u4',
          subagents: [source(1), source(3)],
          moreSubagents: 2,
          moreFiles: 2,
          again: true,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
    const task = opencode.tasks().u1;
    expect(task).toMatchObject({ to: 'u4', moreSubagents: 2, moreFiles: 2, again: true });
    expect(sessionsOf(task?.subagents)).toEqual(['ses_s1', 'ses_s2', 'ses_s3']);

    opencode.failWith((call) => (call === 2 ? down() : undefined));
    await expect(
      states.setTasks(
        'ses_a',
        new Map([
          [
            'u7',
            { at: 70, to: 'u9', mergeAgain: true as const, again: ['x.ts'], done: true as const },
          ],
        ]),
      ),
    ).rejects.toThrow('down');
    const cut = recorded({
      u7: { at: 70, to: 'u8', subagents: [source(7)], moreSubagents: 1, moreFiles: 1 },
    });
    opencode.set(cut);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(opencode.tasks().u7).toEqual(reviewOf(cut).tasks.u7);
    states.dispose();
  });

  /** A cut of task `u1` (`TaskResults.committed`): from `baseTo` to `to`. */
  const cutOf = (
    baseTo: string,
    to: string | undefined,
    sources: StoredSource[],
  ): Exclude<TaskPatch, null> => ({
    at: 10,
    ...(to === undefined ? {} : { to }),
    baseTo,
    subagents: sources,
    base: [],
  });

  it('review 1 of #361, m3 (a): a cut queued while the failing task end is on its way is written first; the retry follows the cut instead of widening it back', async () => {
    const opencode = fakeOpenCode();
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const client = {
      session: opencode.client.session,
      updateSession: (sessionID: string, body: UpdateSessionBody) =>
        calls++ === 0
          ? gate.then(() => Promise.reject(down()))
          : opencode.client.updateSession(sessionID, body),
    };
    const states = new ReviewStates(new MetadataWriter(() => client));
    const first = states
      .setTasks(
        'ses_a',
        new Map([['u1', { ...end('u3', [source(1), source(2)]), again: ['x.ts'] }]]),
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const cut = states.setTasks('ses_a', new Map([['u1', cutOf('u3', 'u2', [source(1)])]]));
    release();
    expect(await first).toBeInstanceOf(OpenCodeError);
    await cut;
    expect(opencode.tasks().u1?.to).toBe('u2');
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
    expect(opencode.tasks().u1?.to).toBe('u2');
    expect(sessionsOf(opencode.tasks().u1?.subagents)).toEqual(['ses_s1', 'ses_s2']);
    // The `again` of the reverted turns stays out (review 2 of #361, Nit 4).
    expect(opencode.tasks().u1?.again).toBeUndefined();
    states.dispose();
  });

  it('review 1 of #361, m3 (b): an owed task end, then this window’s commit takes the task back and its record goes: the retry brings it back only as `dropped`', async () => {
    const opencode = fakeOpenCode(recorded({ u1: { at: 10, to: 'u3', subagents: [source(1)] } }));
    opencode.failWith((call) => (call <= 1 ? down() : undefined));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1), source(2)])]])),
    ).rejects.toThrow('down');
    await states.setTasks(
      'ses_a',
      new Map([
        [
          'u1',
          {
            at: 10,
            to: 'u3',
            dropped: true,
            again: [],
            subagents: [],
            base: [source(1)],
            moreSubagents: 0,
            moreFiles: 0,
            orGone: true,
          },
        ],
      ]),
    );
    expect(opencode.tasks().u1).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(opencode.tasks().u1).toMatchObject({ dropped: true });
    states.dispose();
  });

  /** A re-key of source 1 (`TaskResults.rekey`): its range cut back from `msg_t9` to `msg_t5`. */
  const rekey = (others: StoredSource[] = []): Exclude<TaskPatch, null> => ({
    at: 10,
    to: 'u3',
    subagents: [source(1, { to: 'msg_t5' }), ...others],
    base: [source(1, { to: 'msg_t9' }), ...others],
  });

  it('review 2 of #361, Minor 1: an owed task end, then this window’s re-key of its source is written (the retry ahead of it fails too): the retry keeps the narrow range (#332, #339)', async () => {
    const opencode = fakeOpenCode(
      recorded({ u1: { at: 10, to: 'u3', subagents: [source(1, { to: 'msg_t9' })] } }),
    );
    opencode.failWith((call) => (call <= 1 ? down() : undefined));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await expect(
      states.setTasks(
        'ses_a',
        new Map([['u1', end('u3', [source(1, { to: 'msg_t9' }), source(2)])]]),
      ),
    ).rejects.toThrow('down');
    await states.setTasks('ses_a', new Map([['u1', rekey([source(2)])]]));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const task = opencode.tasks().u1;
    expect(task?.subagents).toEqual([source(1, { to: 'msg_t5' }), source(2)]);
    states.dispose();
  });

  it('review 2 of #361, Minor 1: a task end and a cut that re-keys its source in one burst (no failure; the burst merge keeps the cut): the cut’s range stays, and only the source the cut did not know is owed', async () => {
    const opencode = fakeOpenCode(
      recorded({ u1: { at: 10, to: 'u3', subagents: [source(1, { to: 'msg_t9' })] } }),
    );
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks(
        'ses_a',
        new Map([['u1', end('u3', [source(1, { to: 'msg_t9' }), source(2)])]]),
      ),
      states.setTasks('ses_a', new Map([['u1', { ...rekey(), to: 'u2', baseTo: 'u3' }]])),
    ]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const task = opencode.tasks().u1;
    expect(task?.to).toBe('u2');
    expect(task?.subagents).toEqual([source(1, { to: 'msg_t5' }), source(2)]);
    states.dispose();
  });

  it('review 2 of #361, Minor 1: an owed task end, then this window removes one of its sources (resolved) and that is written: the retry does not bring it back; one the removal did not know stays', async () => {
    const opencode = fakeOpenCode(recorded({ u1: { at: 10, to: 'u3', subagents: [source(1)] } }));
    opencode.failWith((call) => (call <= 1 ? down() : undefined));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1), source(2), source(3)])]])),
    ).rejects.toThrow('down');
    await states.setTasks(
      'ses_a',
      new Map([['u1', { at: 10, to: 'u3', subagents: [source(2)], base: [source(1), source(2)] }]]),
    );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sessionsOf(opencode.tasks().u1?.subagents)).toEqual(['ses_s2', 'ses_s3']);
    states.dispose();
  });

  it('review 1 of #361, m5: a task end and a cut of the same task in one burst (the burst merge keeps the cut): the task end’s source still reaches the record', async () => {
    const opencode = fakeOpenCode(recorded({ u1: { at: 10, to: 'u3', subagents: [source(1)] } }));
    const states = new ReviewStates(new MetadataWriter(() => opencode.client));
    await Promise.all([
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1), source(2)])]])),
      states.setTasks('ses_a', new Map([['u1', cutOf('u3', 'u2', [source(1)])]])),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    const task = opencode.tasks().u1;
    expect(task?.to).toBe('u2');
    expect(sessionsOf(task?.subagents)).toEqual(['ses_s1', 'ses_s2']);
    states.dispose();
  });

  it('review 1 of #361, m6: an error of this version with several tasks owed: they go one at a time, and only the one that fails alone is given up', async () => {
    const opencode = fakeOpenCode();
    const warn = vi.fn();
    const states = new ReviewStates(new MetadataWriter(() => opencode.client), {
      log: { debug: () => undefined, warn },
    });
    states.finish = (_sessionID, metadata) => {
      if (reviewOf(metadata).tasks.bad) throw new TypeError('a bug');
      return undefined;
    };
    await expect(
      states.setTasks(
        'ses_a',
        new Map([
          ['bad', end(undefined, [source(1)])],
          ['good', end(undefined, [source(2)])],
        ]),
      ),
    ).rejects.toThrow('a bug');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(Object.keys(opencode.tasks())).toEqual(['good']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('A task record of session ses_a'));
    states.dispose();
  });

  it('review 1 of #361, M1: two owed joins of one task with 30 and 30 other sources, replayed over a record that counts 20 of its own: 50 listed, 20 + 10 counted', async () => {
    const opencode = fakeOpenCode(recorded({ u1: { at: 1, moreSubagents: 20, moreFiles: 20 } }));
    let connected = false;
    const states = new ReviewStates(
      new MetadataWriter(() => (connected ? opencode.client : undefined)),
    );
    const of = (offset: number) => Array.from({ length: 30 }, (_, i) => source(offset + i));
    await expect(
      states.setTasks('ses_a', new Map([['u1', end(undefined, of(0))]])),
    ).rejects.toBeInstanceOf(NotConnectedError);
    await expect(
      states.setTasks('ses_a', new Map([['u1', end(undefined, of(100))]])),
    ).rejects.toBeInstanceOf(NotConnectedError);
    connected = true;
    states.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    const task = opencode.tasks().u1;
    expect(task?.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(task).toMatchObject({ moreSubagents: 30, moreFiles: 30, folded: true });
    states.dispose();
  });

  it.each([
    [
      'a cut, then a task end of the cut',
      [cutOf('m3', 'm2', [source(1)]), end('m2', [source(2)])],
      { m3: 'm2', m4: 'm4', m2: 'm2' },
    ],
    [
      'two cuts',
      [cutOf('m3', 'm2', [source(1)]), cutOf('m2', undefined, [source(2)])],
      { m3: undefined, m4: 'm4', m2: 'm2' },
    ],
    [
      'a cut, then a task end that goes on',
      [cutOf('m3', 'm2', [source(1)]), end('m5', [source(2)])],
      { m3: 'm5', m4: 'm5', m2: 'm5' },
    ],
  ] as const)(
    'review 1 of #361, m8: two owed joins of one task (%s), replayed over records of `to` m3, m4 and m2',
    async (_name, patches, expected) => {
      for (const [stored, to] of Object.entries(expected)) {
        const opencode = fakeOpenCode(
          recorded({ m0: { at: 1, to: stored, subagents: [source(9)] } }),
        );
        let connected = false;
        const states = new ReviewStates(
          new MetadataWriter(() => (connected ? opencode.client : undefined)),
        );
        for (const patch of patches) {
          await expect(states.setTasks('ses_a', new Map([['m0', patch]]))).rejects.toBeInstanceOf(
            NotConnectedError,
          );
        }
        connected = true;
        states.retryNow();
        await vi.advanceTimersByTimeAsync(0);
        const task = opencode.tasks().m0;
        expect(task?.to).toBe(to);
        expect(sessionsOf(task?.subagents)).toEqual(['ses_s1', 'ses_s2', 'ses_s9']);
        states.dispose();
      }
    },
  );

  it.each([400, 404])(
    'a %i on a retry with several tasks owed: all of them given up, not kept',
    async (status) => {
      const opencode = fakeOpenCode();
      const { box, persist } = memory();
      opencode.failWith((call) =>
        call === 0 ? down() : new OpenCodeError(status, 'Refused', 'no', undefined),
      );
      const states = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
      await expect(
        states.setTasks(
          'ses_a',
          new Map([
            ['u1', end(undefined, [source(1)])],
            ['u2', end(undefined, [source(2)])],
          ]),
        ),
      ).rejects.toThrow('down');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(opencode.calls()).toBe(2);
      expect(box.value).toBeUndefined();
      states.dispose();
    },
  );

  it('retryNow while a retry is on its way, and a timer meanwhile: one retry, written once', async () => {
    const opencode = fakeOpenCode();
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const client = {
      session: opencode.client.session,
      updateSession: (sessionID: string, body: UpdateSessionBody) => {
        const call = calls++;
        if (call === 0) return Promise.reject(down());
        return (call === 1 ? gate : Promise.resolve()).then(() =>
          opencode.client.updateSession(sessionID, body),
        );
      },
    };
    const states = new ReviewStates(new MetadataWriter(() => client));
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)])]])),
    ).rejects.toThrow('down');
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
    expect(calls).toBe(2);
    states.retryNow();
    states.retryNow();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toBe(2);
    release();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls).toBe(2);
    expect(opencode.writes).toHaveLength(1);
    states.dispose();
  });

  it('more than MAX_REVIEW_TASKS owed records of one session in one retry: the record keeps the newest 100, as for any write', async () => {
    const opencode = fakeOpenCode();
    let connected = false;
    const states = new ReviewStates(
      new MetadataWriter(() => (connected ? opencode.client : undefined)),
    );
    const patches = new Map(
      Array.from(
        { length: MAX_REVIEW_TASKS + 20 },
        (_, i) => [`u${String(i)}`, { ...end(undefined, [source(i)]), at: i }] as const,
      ),
    );
    await expect(states.setTasks('ses_a', patches)).rejects.toBeInstanceOf(NotConnectedError);
    connected = true;
    states.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    const tasks = opencode.tasks();
    expect(Object.keys(tasks)).toHaveLength(MAX_REVIEW_TASKS);
    expect(tasks.u0).toBeUndefined();
    expect(tasks[`u${String(MAX_REVIEW_TASKS + 19)}`]).toBeDefined();
    states.dispose();
  });

  it('review 1 of #361, m7: after SLOW_AFTER failures in a row, every SLOW_RETRY_MS, told once', async () => {
    const opencode = fakeOpenCode();
    opencode.failWith(() => down());
    const warn = vi.fn();
    const states = new ReviewStates(new MetadataWriter(() => opencode.client), {
      log: { debug: () => undefined, warn },
    });
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)])]])),
    ).rejects.toThrow('down');
    // The waits after failures 1 to 9: 1, 2, 5, 10, 30, then 60 s each.
    const waits = Array.from(
      { length: SLOW_AFTER - 1 },
      (_, i) => RETRY_DELAYS_MS[Math.min(i, RETRY_DELAYS_MS.length - 1)] ?? 0,
    );
    await vi.advanceTimersByTimeAsync(waits.reduce((n, wait) => n + wait, 0));
    expect(opencode.calls()).toBe(SLOW_AFTER);
    await vi.advanceTimersByTimeAsync(SLOW_RETRY_MS - 1);
    expect(opencode.calls()).toBe(SLOW_AFTER);
    await vi.advanceTimersByTimeAsync(1);
    expect(opencode.calls()).toBe(SLOW_AFTER + 1);
    await vi.advanceTimersByTimeAsync(SLOW_RETRY_MS);
    expect(opencode.calls()).toBe(SLOW_AFTER + 2);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('minutes'))).toHaveLength(
      1,
    );
    states.dispose();
  });

  it('dispose while a write is on its way and another waits: neither is lost for the next start', async () => {
    const opencode = fakeOpenCode();
    const { box, persist } = memory();
    const client = {
      session: opencode.client.session,
      // Never answers: the window closes first.
      updateSession: () => new Promise<void>(() => undefined),
    };
    const states = new ReviewStates(new MetadataWriter(() => client), { persist });
    void states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)])]])).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    void states
      .setTasks('ses_a', new Map([['u2', end(undefined, [source(2)], 1)]]))
      .catch(() => undefined);
    states.dispose();
    expect(Object.keys((box.value as Record<string, Json>).ses_a ?? {}).sort()).toEqual([
      'u1',
      'u2',
    ]);
    // The next start replays them, joined with the record as it is then.
    const next = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
    next.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(opencode.tasks().u1?.subagents).toEqual([source(1)]);
    expect(opencode.tasks().u2).toMatchObject({ moreSubagents: 1, subagents: [source(2)] });
    expect(box.value).toBeUndefined();
    next.dispose();
  });
});

describe('#352: kept across a reload (the workspace state)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('0 pending records: nothing saved, nothing replayed', async () => {
    const opencode = fakeOpenCode();
    const { box, persist } = memory();
    const states = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
    await states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)])]]));
    // Saved while on its way, and taken out once written.
    expect(box.value).toBeUndefined();
    states.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(opencode.writes).toHaveLength(1);
    states.dispose();
  });

  it.each([1, 3])(
    '%i pending records of a failed write are saved, and a reload replays them (retryNow) ahead of a newer write',
    async (count) => {
      const opencode = fakeOpenCode();
      const { box, persist } = memory();
      let connected = true;
      const states = new ReviewStates(
        new MetadataWriter(() => (connected ? opencode.client : undefined)),
        { persist },
      );
      connected = false;
      const patches = new Map(
        Array.from(
          { length: count },
          (_, i) => [`u${String(i)}`, end(`v${String(i)}`, [source(i)])] as const,
        ),
      );
      await expect(states.setTasks('ses_a', patches)).rejects.toBeInstanceOf(NotConnectedError);
      states.dispose();
      expect(Object.keys((box.value as Record<string, Json>).ses_a ?? {})).toHaveLength(count);
      // The reload: another window wrote a newer state of u0 meanwhile.
      connected = true;
      opencode.set(
        recorded({
          u0: { at: 50, to: 'v9', subagents: [source(90)], moreSubagents: 3, moreFiles: 3 },
        }),
      );
      const next = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
      // A newer write of this window comes first: the owed records go ahead of it.
      await next.setTasks(
        'ses_a',
        new Map([['u0', { at: 60, to: 'v9', moreSubagents: 0, moreFiles: 0, base: [] }]]),
      );
      expect(Object.keys(reviewOf(opencode.writes[0]).tasks)).toHaveLength(count);
      const tasks = opencode.tasks();
      expect(Object.keys(tasks)).toHaveLength(count);
      // u0: the other window's `to` and source, ours joined; the newer write (Accept all, made
      // from a copy without the counts) leaves the counts another window set (`baseCounts` absent:
      // its own zeros win, as before #352).
      expect(tasks.u0?.to).toBe('v9');
      expect(sessionsOf(tasks.u0?.subagents)).toEqual(['ses_s0', 'ses_s90']);
      for (let i = 1; i < count; i++)
        expect(tasks[`u${String(i)}`]?.subagents).toEqual([source(i)]);
      expect(box.value).toBeUndefined();
      next.dispose();
    },
  );

  it('a value in the workspace state this version cannot read is ignored; records in it it can read are replayed', async () => {
    const opencode = fakeOpenCode();
    const { persist } = memory(
      JSON.parse(
        '{"ses_a": {"u1": {"at": 1, "to": "u3", "moreSubagents": 2, "cutFrom": "u4"}, "u2": {"at": "x"}, "u3": {"at": 3}}, "__proto__": {"u1": {"at": 1, "moreSubagents": 1}}, "ses_b": "nonsense"}',
      ),
    );
    const states = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
    states.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(opencode.tasks()).toEqual({ u1: { at: 1, to: 'u3', moreSubagents: 2 } });
    expect(
      new ReviewStates(new MetadataWriter(() => undefined), { persist: memory('x').persist }),
    ).toBeDefined();
    expect(
      new ReviewStates(new MetadataWriter(() => undefined), { persist: memory(null).persist }),
    ).toBeDefined();
    states.dispose();
  });

  it('per session at most MAX_REVIEW_TASKS records are kept for a reload (the newest), as the record keeps', async () => {
    const { box, persist } = memory();
    const states = new ReviewStates(new MetadataWriter(() => undefined), { persist });
    const patches = new Map(
      Array.from(
        { length: MAX_REVIEW_TASKS + 20 },
        (_, i) => [`u${String(i)}`, { ...end(undefined, [source(i)]), at: i }] as const,
      ),
    );
    await expect(states.setTasks('ses_a', patches)).rejects.toBeInstanceOf(NotConnectedError);
    const kept = Object.keys((box.value as Record<string, Json>).ses_a ?? {});
    expect(kept).toHaveLength(MAX_REVIEW_TASKS);
    expect(kept).not.toContain('u0');
    expect(kept).toContain(`u${String(MAX_REVIEW_TASKS + 19)}`);
    states.dispose();
  });

  it('a very large pending set (10 sessions, 100 records with 50 sources and `again` lists each, about 3.5 MB) stays within MAX_PENDING_CHARS by folding: every record kept, each source listed or counted', async () => {
    const { box, persist } = memory();
    const states = new ReviewStates(new MetadataWriter(() => undefined), { persist });
    const again = ['a.ts', 'b.ts'];
    const failed: Promise<void>[] = [];
    for (let s = 0; s < 10; s++) {
      const patches = new Map(
        Array.from({ length: MAX_REVIEW_TASKS }, (_, t) => {
          const sources = Array.from({ length: MAX_TASK_SUBAGENTS }, (_, i) =>
            source(t * 100 + i, { again }),
          );
          return [`u${String(t)}`, { ...end(`v${String(t)}`, sources), at: t }] as const;
        }),
      );
      failed.push(states.setTasks(`ses_${String(s)}`, patches).catch(() => undefined));
    }
    await Promise.all(failed);
    const saved = box.value as Record<string, Json>;
    expect(JSON.stringify(saved).length).toBeLessThanOrEqual(MAX_PENDING_CHARS);
    expect(Object.keys(saved)).toHaveLength(10);
    for (const raw of Object.values(saved)) {
      const tasks = reviewOf({ [REVIEW_KEY]: { tasks: raw } }).tasks;
      expect(Object.keys(tasks)).toHaveLength(MAX_REVIEW_TASKS);
      for (const task of Object.values(tasks)) {
        // Review 1 of #361, M1: folded sources are counted apart (`extraSubagents`), never in
        // the counts that join with the record's by the larger value.
        expect(task.moreSubagents).toBeUndefined();
        const extra = task.rest?.extraSubagents;
        expect((task.subagents?.length ?? 0) + (typeof extra === 'number' ? extra : 0)).toBe(
          MAX_TASK_SUBAGENTS,
        );
      }
    }
    const folded = (saved.ses_0 as Record<string, Json>).u0;
    expect(folded?.extraSubagents).toBe(MAX_TASK_SUBAGENTS);
    states.dispose();
    // The replay over a record that counts 40 descendants of another window's: the 50 are added.
    const opencode = fakeOpenCode(
      recorded({
        u0: { at: 0, to: 'v0', subagents: [source(99_999)], moreSubagents: 40, moreFiles: 40 },
      }),
    );
    const next = new ReviewStates(new MetadataWriter(() => opencode.client), {
      persist: memory({ ses_0: saved.ses_0 }).persist,
    });
    next.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    const u0 = opencode.tasks().u0;
    expect((u0?.subagents?.length ?? 0) + (u0?.moreSubagents ?? 0)).toBeGreaterThanOrEqual(
      1 + 40 + 50,
    );
    next.dispose();
  });

  it('review 2 of #361: a record kept for years is still replayed (no age limit)', async () => {
    vi.setSystemTime(Date.UTC(2040, 0, 1));
    const opencode = fakeOpenCode();
    const { persist } = memory({
      ses_a: {
        old: { at: 1, moreSubagents: 1, moreFiles: 1 },
        young: { at: Date.UTC(2039, 11, 31), moreSubagents: 1, moreFiles: 1 },
      },
    });
    const states = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
    states.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(Object.keys(opencode.tasks()).sort()).toEqual(['old', 'young']);
    states.dispose();
  });

  const notFound = () => new OpenCodeError(404, 'NotFound', 'no session', undefined);
  const savedOf = (box: { value: unknown }) =>
    Object.keys((box.value as Record<string, Json> | undefined)?.ses_a ?? {}).sort();

  it('review 1 of #361, m7; review 2, Minor 2: a 404 for records from before the reload keeps them (another instance may answer so): tried again on the timer and with retryNow, written once the session is found; then a 404 drops', async () => {
    const opencode = fakeOpenCode();
    const { box, persist } = memory({ ses_a: { u1: { at: 1, moreSubagents: 1, moreFiles: 1 } } });
    opencode.failWith(notFound);
    const states = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
    states.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(opencode.calls()).toBe(1);
    expect(savedOf(box)).toEqual(['u1']);
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
    expect(opencode.calls()).toBe(2);
    states.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(opencode.calls()).toBe(3);
    expect(savedOf(box)).toEqual(['u1']);
    // The instance that has the session answers: the next retry writes them.
    opencode.failWith(() => undefined);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(opencode.tasks().u1).toMatchObject({ moreSubagents: 1 });
    expect(box.value).toBeUndefined();
    // The session was found: a 404 from now on drops what it owes.
    opencode.failWith(notFound);
    await expect(
      states.setTasks('ses_a', new Map([['u2', end(undefined, [source(2)])]])),
    ).rejects.toThrow('no session');
    expect(box.value).toBeUndefined();
    states.dispose();
  });

  it('review 2 of #361, Minor 2: records kept after a 404 from before the reload are written with the first write of the session that goes through, and survive a close before it', async () => {
    const opencode = fakeOpenCode();
    const { box, persist } = memory({ ses_a: { u1: { at: 1, moreSubagents: 1, moreFiles: 1 } } });
    opencode.failWith(notFound);
    const states = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
    states.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    // A write of this window to the session meets the 404 too: its records are kept with them.
    await expect(
      states.setTasks('ses_a', new Map([['u2', end(undefined, [source(2)])]])),
    ).rejects.toThrow('no session');
    expect(savedOf(box)).toEqual(['u1', 'u2']);
    states.dispose();
    const next = new ReviewStates(new MetadataWriter(() => opencode.client), { persist });
    opencode.failWith(() => undefined);
    await next.setTasks('ses_a', new Map([['u3', end(undefined, [source(3)])]]));
    await vi.advanceTimersByTimeAsync(0);
    expect(Object.keys(opencode.tasks()).sort()).toEqual(['u1', 'u2', 'u3']);
    expect(box.value).toBeUndefined();
    next.dispose();
  });

  it('review 1 of #361, n11, n13: a save that fails is made again with the next save of the same records, and its log names no path', async () => {
    const warn = vi.fn();
    const box = { value: undefined as unknown, calls: 0 };
    const states = new ReviewStates(new MetadataWriter(() => undefined), {
      persist: {
        load: () => undefined,
        save: (value) => {
          box.calls++;
          if (box.calls === 1)
            return Promise.reject(new Error('/home/someone/state.vscdb is locked'));
          box.value = value;
          return Promise.resolve();
        },
      },
      log: { debug: () => undefined, warn },
    });
    await expect(
      states.setTasks('ses_a', new Map([['u1', end('u3', [source(1)])]])),
    ).rejects.toBeInstanceOf(NotConnectedError);
    // Saved again at the latest when the first retry (no connection) ends.
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
    expect(box.calls).toBeGreaterThanOrEqual(2);
    expect(Object.keys((box.value as Record<string, Json>).ses_a ?? {})).toEqual(['u1']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be saved'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('state.vscdb');
    states.dispose();
  });

  it('past what folding can reach (45 sessions of 100 records that are counts only, with long IDs): the sessions whose newest record is oldest go from the workspace state, with a warning; this window still tries them', async () => {
    const { box, persist } = memory();
    const warn = vi.fn();
    const states = new ReviewStates(new MetadataWriter(() => undefined), {
      persist,
      log: { debug: () => undefined, warn },
    });
    const failed: Promise<void>[] = [];
    for (let s = 0; s < 45; s++) {
      const patches = new Map(
        Array.from(
          { length: MAX_REVIEW_TASKS },
          (_, t) =>
            [
              `u${'0'.repeat(200)}${String(t)}`,
              { at: s * 1000 + t, moreSubagents: 1, moreFiles: 1 },
            ] as const,
        ),
      );
      failed.push(states.setTasks(`ses_${String(s)}`, patches).catch(() => undefined));
    }
    await Promise.all(failed);
    const saved = box.value as Record<string, Json>;
    expect(JSON.stringify(saved).length).toBeLessThanOrEqual(MAX_PENDING_CHARS);
    const kept = Object.keys(saved);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(45);
    expect(kept).toContain('ses_44');
    expect(kept).not.toContain('ses_0');
    // One warning per session left out, not one per save (review 2 of #361, Nit 6).
    const warned = warn.mock.calls.filter(([message]) =>
      String(message).includes('past the size kept for a reload'),
    );
    expect(warned).toHaveLength(45 - kept.length);
    states.dispose();
  });
});
