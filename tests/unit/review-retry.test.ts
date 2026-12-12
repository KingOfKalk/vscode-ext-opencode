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
    expect(join({ at: 1, to: 'u2', done: true, moreSubagents: 2, moreFiles: 3 })).toEqual({
      record: { at: 1, to: 'u2', moreSubagents: 2, moreFiles: 3 },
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

  it('the lists of a burst (`priors`) and the list that replaces the record’s join; past the cap they count, as a lower bound', () => {
    const many = Array.from({ length: MAX_TASK_SUBAGENTS + 3 }, (_, i) => source(i));
    const out = join({
      at: 1,
      subagents: many.slice(10),
      base: [],
      priors: [{ list: many.slice(0, 10) }],
    });
    expect(out.record.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(out.record).toMatchObject({ moreSubagents: 3, moreFiles: 3, folded: true });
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
    vi.useFakeTimers();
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
      // The waits: 1, 2, 5, 10, 30 s, then 60 s each.
      let waited = 0;
      for (let i = 0; i < failures; i++) {
        const wait = RETRY_DELAYS_MS[Math.min(i, RETRY_DELAYS_MS.length - 1)] ?? 0;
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

  it('review 2 of #350, R2-M1 (a) while the retry also fails: the cut is written, the retry later joins S2 into it', async () => {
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
    // The record no longer has the `to` the task end saw: the wider one (over-mark), both lists.
    expect(task?.to).toBe('u3');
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

  it('review 2 of #350, R2-M2: a retried task end (`to` u3) after another window’s record of `to` u4, and a stripped `done` after another window’s cut: their records stay', async () => {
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
        new Map([['u7', { at: 70, to: 'u9', mergeAgain: true as const, done: true as const }]]),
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
    vi.useFakeTimers();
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
        expect((task.subagents?.length ?? 0) + (task.moreSubagents ?? 0)).toBe(MAX_TASK_SUBAGENTS);
      }
    }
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
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('past the size kept for a reload'));
    states.dispose();
  });
});
