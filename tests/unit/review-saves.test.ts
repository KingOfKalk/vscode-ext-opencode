// SPEC-CHG-07, FR-CHG-19 (C1b of the verification of #247): the files the user saves in VS Code
// while a turn runs, kept per session and turn for the revert's pre-check. The session store with
// plain events as OpenCode 2.4.x sends them; 0, 1, n and 1,000 saves, the cap, saves outside any
// running turn, outside the workspace and outside the Git root.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { type FileNow, isClean, RevertPlanner } from '../../src/review/revert';
import { SaveRecorder } from '../../src/review/saves';
import { MAX_SAVED_PATHS } from '../../src/store/state';
import { SessionStore, UNKNOWN_TURN } from '../../src/store/store';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_s${String(counter)}`, created: 1_000 + counter, data, raw: {} };
};

let store: SessionStore;
/** The live stream (run 1): each event applied is data of it (#266), as the connection reports. */
const apply = (...events: ApiEvent[]) => {
  for (const event of events) {
    store.applyEvent(event);
    store.streamData(1);
  }
};
const created = (id: string, directory: string) =>
  apply(ev('session.created', { sessionID: id, location: { directory } }));
const start = (id: string) => apply(ev('session.execution.started', { sessionID: id }));
const end = (id: string) => apply(ev('session.execution.succeeded', { sessionID: id }));
function deliver(id: string, inboxID: string): void {
  apply(
    ev('session.inbox.enqueued', {
      sessionID: id,
      inboxID,
      item: { type: 'user', payload: { text: 'go' }, delivery: 'steer' },
    }),
    ev('session.inbox.delivered', { sessionID: id, inboxID }),
  );
}
const step = (id: string, files: string[]) =>
  apply(
    ev('session.step.ended', {
      sessionID: id,
      assistantMessageID: `msg_a${String(counter)}`,
      finish: 'stop',
      cost: 0,
      tokens: {},
      snapshot: 'snap',
      files,
    }),
  );

interface Fake {
  /** The Git root of each folder; a folder not listed has none. */
  roots: Map<string, string>;
  /** The workspace folders. */
  folders: string[];
  rootFails?: boolean;
  /** Holds the Git root lookups until released. */
  gate?: Promise<void>;
}

function recorderOf(fake: Fake) {
  const log = { debug: vi.fn<(m: string) => void>() };
  const recorder = new SaveRecorder({
    store,
    root: async (directory) => {
      await fake.gate;
      if (fake.rootFails) throw new Error('EACCES');
      return fake.roots.get(directory);
    },
    inWorkspace: (path) => fake.folders.some((folder) => path.startsWith(`${folder}/`)),
    log,
  });
  return { recorder, log };
}

const savedOf = (sessionID: string, turnID: string) => {
  const turn = store.reviewTurn(sessionID, turnID);
  return { saved: [...(turn?.saved ?? [])].sort(), more: turn?.savedMore ?? 0 };
};

beforeEach(() => {
  store = new SessionStore({ debug: () => undefined, warn: () => undefined });
  created('ses_a', '/work');
});

const fake = (): Fake => ({ roots: new Map([['/work', '/work']]), folders: ['/work'] });

describe('the files the user saves while a turn runs (SPEC-CHG-07, C1b)', () => {
  it('keeps no save while no turn runs: before the first, after the last (0)', async () => {
    const { recorder } = recorderOf(fake());
    await recorder.saved('/work/a.ts');
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    end('ses_a');
    await recorder.saved('/work/b.ts');
    expect(savedOf('ses_a', 'msg_u1')).toEqual({ saved: [], more: 0 });
    expect(store.runningTurns()).toEqual([]);
  });

  it('keeps a save made while the turn runs with that turn, relative to the Git root (1)', async () => {
    const { recorder, log } = recorderOf(fake());
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    await recorder.saved('/work/src/notes.txt');
    end('ses_a');
    // The next turn starts empty.
    start('ses_a');
    deliver('ses_a', 'msg_u2');
    expect(savedOf('ses_a', 'msg_u1')).toEqual({ saved: ['src/notes.txt'], more: 0 });
    expect(savedOf('ses_a', 'msg_u2')).toEqual({ saved: [], more: 0 });
    // Logs name counts only, never a path.
    expect(log.debug.mock.calls.flat().join('\n')).not.toContain('notes');
  });

  it('keeps 30 saves with every running turn whose Git root has the file (n)', async () => {
    created('ses_b', '/work/pkg');
    created('ses_c', '/other');
    const world = fake();
    world.roots.set('/work/pkg', '/work');
    world.roots.set('/other', '/other');
    world.folders.push('/other');
    const { recorder } = recorderOf(world);
    for (const id of ['ses_a', 'ses_b', 'ses_c']) {
      start(id);
      deliver(id, `msg_${id}`);
    }
    for (let i = 0; i < 30; i++) await recorder.saved(`/work/f${String(i).padStart(2, '0')}.ts`);
    const thirty = Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(2, '0')}.ts`);
    expect(savedOf('ses_a', 'msg_ses_a').saved).toEqual(thirty);
    // A session in a subfolder: OpenCode's paths start at the Git root.
    expect(savedOf('ses_b', 'msg_ses_b').saved).toEqual(thirty);
    expect(savedOf('ses_c', 'msg_ses_c').saved).toEqual([]);
  });

  it(`keeps 1,000 saves, counts those past MAX_SAVED_PATHS and a file saved twice once`, async () => {
    expect(MAX_SAVED_PATHS).toBe(1_000);
    const { recorder } = recorderOf(fake());
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    for (let i = 0; i < 1_000; i++) await recorder.saved(`/work/f${String(i)}.ts`);
    await recorder.saved('/work/f0.ts');
    expect(savedOf('ses_a', 'msg_u1').saved).toHaveLength(1_000);
    expect(savedOf('ses_a', 'msg_u1').more).toBe(0);
    await recorder.saved('/work/past.ts');
    await recorder.saved('/work/past2.ts');
    expect(savedOf('ses_a', 'msg_u1').saved).toHaveLength(1_000);
    expect(savedOf('ses_a', 'msg_u1').more).toBe(2);
  });

  it('keeps no save of a file outside the workspace or the Git root, nor without a root', async () => {
    created('ses_b', '/nogit');
    created('ses_c', '/fails');
    apply(ev('session.created', { sessionID: 'ses_d' }));
    const world = fake();
    world.folders.push('/outside', '/nogit', '/fails');
    const { recorder, log } = recorderOf(world);
    for (const id of ['ses_a', 'ses_b', 'ses_c', 'ses_d']) {
      start(id);
      deliver(id, `msg_${id}`);
    }
    await recorder.saved('/elsewhere/secret.txt');
    await recorder.saved('/outside/secret.txt');
    await recorder.saved('/nogit/secret.txt');
    world.rootFails = true;
    await recorder.saved('/work/secret.txt');
    for (const id of ['ses_a', 'ses_b', 'ses_c', 'ses_d']) {
      expect(savedOf(id, `msg_${id}`).saved).toEqual([]);
    }
    expect(log.debug).not.toHaveBeenCalled();
  });

  it('does not look at the running turns for a save outside the workspace (no index, no pending set)', async () => {
    created('ses_b', '/work');
    const { recorder } = recorderOf(fake());
    start('ses_a');
    start('ses_b');
    deliver('ses_b', 'msg_b1');
    const running = vi.spyOn(store, 'runningTurns');
    for (const path of ['/elsewhere/a.txt', '/elsewhere/b.txt']) await recorder.saved(path);
    // `runningTurns` creates the review index and an empty pending set of a session that works
    // with no turn open: a save the recorder drops anyway leaves neither behind.
    expect(running).not.toHaveBeenCalled();
    expect(store.reviewTurns('ses_a')).toEqual([]);
    await recorder.saved('/work/in.txt');
    expect(running).toHaveBeenCalledTimes(1);
  });

  it('keeps a save with its turn when the turn ends while the Git root is looked up', async () => {
    const world = fake();
    let release = () => {};
    world.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { recorder } = recorderOf(world);
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    const saving = recorder.saved('/work/a.ts');
    end('ses_a');
    start('ses_a');
    deliver('ses_a', 'msg_u2');
    release();
    await saving;
    expect(savedOf('ses_a', 'msg_u1').saved).toEqual(['a.ts']);
    expect(savedOf('ses_a', 'msg_u2').saved).toEqual([]);
  });

  it('keeps the saves of a turn seen only in the middle once it is named', async () => {
    const { recorder } = recorderOf(fake());
    start('ses_a');
    step('ses_a', ['x.ts']);
    expect(store.runningTurn('ses_a')?.id).toBe(UNKNOWN_TURN);
    await recorder.saved('/work/a.ts');
    store.nameTurn('ses_a', 'msg_u1');
    expect(savedOf('ses_a', 'msg_u1').saved).toEqual(['a.ts']);
  });

  describe('while the session works but no turn is open (verify 2: a resync, an activation mid-turn)', () => {
    /** A stream reconnect while the session works: the resync of SPEC-API-05. */
    const resyncWorking = () =>
      store.applySnapshot({
        sessions: [{ id: 'ses_a', location: { directory: '/work' }, time: { created: 1 } }],
        active: { ses_a: { type: 'running' } },
        permissions: [],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });

    it('keeps a save after a reconnect for the turn the next step opens (V1)', async () => {
      const { recorder } = recorderOf(fake());
      start('ses_a');
      deliver('ses_a', 'msg_u1');
      step('ses_a', ['x.ts']);
      resyncWorking();
      expect(store.runningTurn('ses_a')).toBeUndefined();
      await recorder.saved('/work/notes.txt');
      step('ses_a', ['notes.txt']);
      store.nameTurn('ses_a', 'msg_u1');
      expect(savedOf('ses_a', 'msg_u1').saved).toEqual(['notes.txt']);
    });

    it('keeps a save after an activation in the middle of a turn (V2), and 30 of them (n)', async () => {
      const { recorder } = recorderOf(fake());
      start('ses_a');
      for (let i = 0; i < 30; i++) await recorder.saved(`/work/f${String(i).padStart(2, '0')}.ts`);
      step('ses_a', ['f00.ts']);
      expect(store.runningTurn('ses_a')?.id).toBe(UNKNOWN_TURN);
      store.nameTurn('ses_a', 'msg_u1');
      expect(savedOf('ses_a', 'msg_u1').saved).toHaveLength(30);
    });

    it('hands the saves to a turn a delivered message opens, and keeps them within the cap', async () => {
      const { recorder } = recorderOf(fake());
      start('ses_a');
      for (let i = 0; i < 1_001; i++) await recorder.saved(`/work/f${String(i)}.ts`);
      deliver('ses_a', 'msg_u1');
      expect(savedOf('ses_a', 'msg_u1')).toMatchObject({ more: 1 });
      expect(savedOf('ses_a', 'msg_u1').saved).toHaveLength(1_000);
    });

    it('keeps a save while the execution starts again without a delivered message (a compaction)', async () => {
      const { recorder } = recorderOf(fake());
      start('ses_a');
      deliver('ses_a', 'msg_u1');
      end('ses_a');
      start('ses_a');
      await recorder.saved('/work/notes.txt');
      step('ses_a', ['notes.txt']);
      expect(store.runningTurn('ses_a')?.id).toBe(UNKNOWN_TURN);
      expect([...(store.runningTurn('ses_a')?.saved ?? [])]).toEqual(['notes.txt']);
    });

    it('drops the saves, also those kept across a second resync, when the session goes idle without a turn (0)', async () => {
      const { recorder } = recorderOf(fake());
      start('ses_a');
      await recorder.saved('/work/a.txt');
      resyncWorking();
      await recorder.saved('/work/b.txt');
      end('ses_a');
      start('ses_a');
      deliver('ses_a', 'msg_u1');
      expect(savedOf('ses_a', 'msg_u1').saved).toEqual([]);
      // While idle nothing is kept.
      end('ses_a');
      await recorder.saved('/work/idle.txt');
      start('ses_a');
      deliver('ses_a', 'msg_u2');
      expect(savedOf('ses_a', 'msg_u2').saved).toEqual([]);
    });

    it('keeps a save whose Git root lookup outlasts the merge of its unnamed turn (V3)', async () => {
      const world = fake();
      let release = () => {};
      const { recorder } = recorderOf(world);
      start('ses_a');
      deliver('ses_a', 'msg_u1');
      step('ses_a', ['x.ts']);
      resyncWorking();
      step('ses_a', ['y.ts']);
      expect(store.runningTurn('ses_a')?.id).toBe(UNKNOWN_TURN);
      world.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const saving = recorder.saved('/work/notes.txt');
      store.nameTurn('ses_a', 'msg_u1');
      release();
      await saving;
      expect(savedOf('ses_a', 'msg_u1').saved).toEqual(['notes.txt']);
    });
  });
});

describe('a save during a stream outage that spans a turn boundary (W7 of verify 3 of #247)', () => {
  /** A turn of the history the resync reads: its user message, one step with `files`. */
  interface Turn {
    id: string;
    files: string[];
    /** It ended (an idle record follows), else it still runs. */
    ended?: boolean;
  }

  /** The history as OpenCode lists it (newest first). */
  function historyOf(turns: readonly Turn[]): Json[] {
    let at = 0;
    const raw: Json[] = [];
    for (const turn of turns) {
      raw.push({ id: turn.id, type: 'user', text: 'go', time: { created: ++at } });
      raw.push({
        id: `${turn.id}a`,
        type: 'assistant',
        time: { created: ++at, completed: at },
        snapshot: { files: turn.files },
        content: [],
      });
      if (turn.ended !== false)
        raw.push({ id: `${turn.id}i`, type: 'idle', time: { created: ++at } });
    }
    return raw.reverse();
  }

  /** The stream is back: the resync of SPEC-API-05, the session working or idle. */
  function resync(turns: readonly Turn[], working: boolean): void {
    store.applySnapshot({
      sessions: [{ id: 'ses_a', location: { directory: '/work' }, time: { created: 1 } }],
      active: working ? { ses_a: { type: 'running' } } : {},
      permissions: [],
      forms: [],
      messages: new Map([['ses_a', historyOf(turns)]]),
      inbox: new Map(),
    });
  }

  /**
   * A revert planner on the real store: every turn's diff lists its files, and each file on disk is
   * the agent's "after", which a step's snapshot took the user's save into (C1b).
   */
  function plannerOf(turns: readonly Turn[]): RevertPlanner {
    const patch = (path: string) =>
      `Index: ${path}\n${'='.repeat(67)}\n--- ${path}\n+++ ${path}\n@@ -1,1 +1,1 @@\n-old\n+new\n`;
    const diffs = new Map(
      turns.map((turn) => [
        turn.id,
        turn.files.map((file): Json => ({
          file,
          status: 'modified',
          additions: 1,
          deletions: 1,
          patch: patch(file),
        })),
      ]),
    );
    return new RevertPlanner({
      store,
      client: () => ({
        sessionDiff: (_sessionID, query) => Promise.resolve(diffs.get(query.from ?? '') ?? []),
        revertStage: () => Promise.resolve(undefined),
        revertClear: () => Promise.resolve(),
        revertCommit: () => Promise.resolve(),
      }),
      files: {
        root: () => Promise.resolve('/work'),
        read: (): Promise<FileNow> =>
          Promise.resolve({ state: 'text', text: 'new\n', dirty: false }),
      },
      log: { debug: () => undefined, warn: () => undefined },
    });
  }

  const changed = async (planner: RevertPlanner, to: string) =>
    (await planner.checkRevert('ses_a', to)).changed;

  it('names a file saved in msg_u2 for a revert to before msg_u2 and msg_u1 (1 boundary, 1 save)', async () => {
    const { recorder } = recorderOf(fake());
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    // The stream drops silently: msg_u1 ends, the queued msg_u2 starts, and the user saves
    // notes.txt while its tool runs. The store still has msg_u1 open.
    await recorder.saved('/work/notes.txt');
    const turns: Turn[] = [
      { id: 'msg_u1', files: ['a.ts'] },
      { id: 'msg_u2', files: ['notes.txt'], ended: false },
    ];
    resync(turns, true);
    end('ses_a');
    const planner = plannerOf(turns);
    expect(await changed(planner, 'msg_u2')).toEqual(['notes.txt']);
    expect(await changed(planner, 'msg_u1')).toEqual(['notes.txt']);
  });

  it('names it when msg_u2 runs and ends entirely during the outage (idle at the resync)', async () => {
    const { recorder } = recorderOf(fake());
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await recorder.saved('/work/notes.txt');
    const turns: Turn[] = [
      { id: 'msg_u1', files: ['a.ts'] },
      { id: 'msg_u2', files: ['notes.txt'] },
    ];
    resync(turns, false);
    const planner = plannerOf(turns);
    expect(await changed(planner, 'msg_u2')).toEqual(['notes.txt']);
    expect(await changed(planner, 'msg_u1')).toEqual(['notes.txt']);
  });

  it('names the saves of three turns that ran during the outage (3 boundaries, n)', async () => {
    const { recorder } = recorderOf(fake());
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    for (const name of ['n2', 'n3', 'n4']) await recorder.saved(`/work/${name}.txt`);
    const turns: Turn[] = [
      { id: 'msg_u1', files: ['a.ts'] },
      { id: 'msg_u2', files: ['n2.txt'] },
      { id: 'msg_u3', files: ['n3.txt'] },
      { id: 'msg_u4', files: ['n4.txt'] },
    ];
    resync(turns, false);
    const planner = plannerOf(turns);
    expect(await changed(planner, 'msg_u4')).toEqual(['n4.txt']);
    expect(await changed(planner, 'msg_u3')).toEqual(['n3.txt', 'n4.txt']);
    expect(await changed(planner, 'msg_u2')).toEqual(['n2.txt', 'n3.txt', 'n4.txt']);
    expect(await changed(planner, 'msg_u1')).toEqual(['n2.txt', 'n3.txt', 'n4.txt']);
  });

  it('names nothing without a save during the outage (0)', async () => {
    recorderOf(fake());
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    const turns: Turn[] = [
      { id: 'msg_u1', files: ['a.ts'] },
      { id: 'msg_u2', files: ['notes.txt'] },
    ];
    resync(turns, false);
    expect(store.resyncSaves('ses_a')).toBeUndefined();
    const planner = plannerOf(turns);
    expect(isClean(await planner.checkRevert('ses_a', 'msg_u2'))).toBe(true);
    expect(isClean(await planner.checkRevert('ses_a', 'msg_u1'))).toBe(true);
  });

  it('names 1,000 saves during the outage, and cannot compare the rest past the cap (very large)', async () => {
    const { recorder } = recorderOf(fake());
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    const files = Array.from({ length: 1_000 }, (_, i) => `f${String(i).padStart(4, '0')}.ts`);
    for (const file of files) await recorder.saved(`/work/${file}`);
    const turns: Turn[] = [
      { id: 'msg_u1', files: ['a.ts'] },
      { id: 'msg_u2', files: [...files, 'other.ts'] },
    ];
    resync(turns, false);
    const planner = plannerOf(turns);
    const check = await planner.checkRevert('ses_a', 'msg_u2');
    expect(check.changed).toEqual(files);
    expect(check.unchecked).toEqual([]);
    // One more save before the next resync: past MAX_SAVED_PATHS (1,001).
    start('ses_a');
    deliver('ses_a', 'msg_u3');
    await recorder.saved('/work/past.ts');
    resync(turns, false);
    expect(store.resyncSaves('ses_a')?.savedMore).toBe(1);
    const past = await planner.checkRevert('ses_a', 'msg_u2');
    expect(past.changed).toEqual(files);
    expect(past.unchecked).toEqual(['other.ts']);
  });

  it('names a save whose Git root lookup outlasts the resync', async () => {
    const world = fake();
    let release = () => {};
    world.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { recorder } = recorderOf(world);
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    const saving = recorder.saved('/work/notes.txt');
    const turns: Turn[] = [
      { id: 'msg_u1', files: ['a.ts'] },
      { id: 'msg_u2', files: ['notes.txt'] },
    ];
    resync(turns, false);
    release();
    await saving;
    expect(savedOf('ses_a', 'msg_u1').saved).toEqual([]);
    expect(await changed(plannerOf(turns), 'msg_u2')).toEqual(['notes.txt']);
  });

  it('names a save no turn took yet when the outage ends with the session idle', async () => {
    const { recorder } = recorderOf(fake());
    // The session works with no turn open (an activation in the middle of one).
    start('ses_a');
    await recorder.saved('/work/notes.txt');
    const turns: Turn[] = [{ id: 'msg_u2', files: ['notes.txt'] }];
    resync(turns, false);
    expect(await changed(plannerOf(turns), 'msg_u2')).toEqual(['notes.txt']);
  });

  it('keeps a save after the resync with the turn that runs then, not with the session', async () => {
    const { recorder } = recorderOf(fake());
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    await recorder.saved('/work/before.txt');
    resync([{ id: 'msg_u1', files: [] }], false);
    start('ses_a');
    deliver('ses_a', 'msg_u2');
    await recorder.saved('/work/after.txt');
    expect(savedOf('ses_a', 'msg_u2').saved).toEqual(['after.txt']);
    expect([...(store.resyncSaves('ses_a')?.saved ?? [])]).toEqual(['before.txt']);
  });
});

describe('a no-turn save while the step and the execution end (W6 of verify 3 of #247)', () => {
  /** Holds the Git root lookups until `release`. */
  function gated() {
    const world = fake();
    let release = () => {};
    world.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { ...recorderOf(world), release: () => release() };
  }

  it('keeps it with the turn the step opened, after the execution ended', async () => {
    const { recorder, release } = gated();
    start('ses_a');
    const saving = recorder.saved('/work/notes.txt');
    step('ses_a', ['notes.txt']);
    end('ses_a');
    release();
    await saving;
    expect([...(store.reviewTurn('ses_a', UNKNOWN_TURN)?.saved ?? [])]).toEqual(['notes.txt']);
    store.nameTurn('ses_a', 'msg_u1');
    expect(savedOf('ses_a', 'msg_u1').saved).toEqual(['notes.txt']);
  });

  it('keeps it with the turn naming merged the step’s turn into meanwhile', async () => {
    const { recorder, release } = gated();
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    end('ses_a');
    // The execution starts again without a delivered message (a compaction).
    start('ses_a');
    const saving = recorder.saved('/work/notes.txt');
    step('ses_a', ['notes.txt']);
    store.nameTurn('ses_a', 'msg_u1');
    end('ses_a');
    release();
    await saving;
    expect(savedOf('ses_a', 'msg_u1').saved).toEqual(['notes.txt']);
  });

  it('keeps nothing when the execution ends with no turn open, also not in the next one (0)', async () => {
    const { recorder, release } = gated();
    start('ses_a');
    const saving = recorder.saved('/work/notes.txt');
    end('ses_a');
    // Idle when the lookup ends: nothing is kept.
    release();
    await saving;
    start('ses_a');
    deliver('ses_a', 'msg_u2');
    expect(savedOf('ses_a', 'msg_u2').saved).toEqual([]);
  });

  it('keeps it with the turn open when its lookup ends after an execution that had none', async () => {
    const { recorder, release } = gated();
    start('ses_a');
    const saving = recorder.saved('/work/notes.txt');
    end('ses_a');
    start('ses_a');
    deliver('ses_a', 'msg_u2');
    release();
    await saving;
    // At most a file named that the revert would not lose: never one missed.
    expect(savedOf('ses_a', 'msg_u2').saved).toEqual(['notes.txt']);
  });

  /** Every save a revert pre-check counts: those of the index's turns and the session's. */
  const counted = () => {
    const paths = new Set<string>();
    let more = 0;
    for (const turn of store.reviewTurns('ses_a')) {
      for (const path of turn.saved ?? []) paths.add(path);
      more += turn.savedMore ?? 0;
    }
    const session = store.resyncSaves('ses_a');
    for (const path of session?.saved ?? []) paths.add(path);
    more += session?.savedMore ?? 0;
    return { paths, more };
  };

  // Review 1 of #263: an execution without a delivered message replaces an unnamed turn that
  // ended (`indexStep`); a save whose lookup outlasts that went into the dropped turn.
  it.each([
    ['taken by the pending saves', 1],
    ['taken by the pending saves', 3],
    ['taken by the pending saves', 1_001],
    ['made while the turn ran', 1],
  ] as const)(
    'keeps a late save (%s, %i) whose unnamed turn the next execution replaced, for the session',
    async (when, count) => {
      const { recorder, release } = gated();
      start('ses_a');
      if (when === 'made while the turn ran') step('ses_a', ['a.ts']);
      const saving = Promise.all(
        Array.from({ length: count }, (_, i) => recorder.saved(`/work/n${String(i)}.txt`)),
      );
      // The step opens unnamed turn T, which takes the pending saves; T is never named.
      step('ses_a', ['notes.txt']);
      end('ses_a');
      // The next execution has no delivered message either: its step replaces T.
      start('ses_a');
      step('ses_a', ['b.ts']);
      release();
      await saving;
      const kept = counted();
      const capped = Math.min(count, MAX_SAVED_PATHS);
      for (let i = 0; i < capped; i++) expect(kept.paths).toContain(`n${String(i)}.txt`);
      expect(kept.more).toBe(count - capped);
      // The session keeps them: also once the new turn is named, every pre-check counts them.
      store.nameTurn('ses_a', 'msg_u3');
      expect(store.resyncSaves('ses_a')?.saved?.size).toBe(capped);
      expect(store.resyncSaves('ses_a')?.savedMore ?? 0).toBe(count - capped);
    },
  );

  it.each([0, 1, 3, 1_001])(
    'hands the saves of an unnamed turn the next execution replaces to the session (%i)',
    async (count) => {
      const { recorder } = recorderOf(fake());
      start('ses_a');
      step('ses_a', ['a.ts']);
      for (let i = 0; i < count; i++) await recorder.saved(`/work/n${String(i)}.txt`);
      end('ses_a');
      start('ses_a');
      step('ses_a', ['b.ts']);
      const capped = Math.min(count, MAX_SAVED_PATHS);
      // The new unnamed turn starts empty; the replaced one's saves stay counted.
      expect(savedOf('ses_a', UNKNOWN_TURN)).toEqual({ saved: [], more: 0 });
      if (count === 0) expect(store.resyncSaves('ses_a')).toBeUndefined();
      else {
        expect(store.resyncSaves('ses_a')?.saved?.size).toBe(capped);
        expect(store.resyncSaves('ses_a')?.savedMore ?? 0).toBe(count - capped);
      }
      expect(counted().paths.size).toBe(capped);
    },
  );
});

describe('pending saves as verify 3 of #247 confirmed them', () => {
  it('keeps the pending saves of two sessions at once apart: another session’s turn takes none', async () => {
    created('ses_b', '/other');
    const world = fake();
    world.roots.set('/other', '/other');
    world.folders.push('/other');
    const { recorder } = recorderOf(world);
    start('ses_a');
    start('ses_b');
    await recorder.saved('/work/a.txt');
    await recorder.saved('/other/b.txt');
    expect(
      store
        .runningTurns()
        .map((at) => at.sessionID)
        .sort(),
    ).toEqual(['ses_a', 'ses_b']);
    // ses_b's turn takes its own pending save only.
    deliver('ses_b', 'msg_b1');
    expect(savedOf('ses_b', 'msg_b1').saved).toEqual(['b.txt']);
    deliver('ses_a', 'msg_a1');
    expect(savedOf('ses_a', 'msg_a1').saved).toEqual(['a.txt']);
  });

  it('gives a save in a folder of two working sessions to both, each to its own turn', async () => {
    created('ses_b', '/work');
    const { recorder } = recorderOf(fake());
    start('ses_a');
    start('ses_b');
    await recorder.saved('/work/both.txt');
    deliver('ses_b', 'msg_b1');
    await recorder.saved('/work/later.txt');
    deliver('ses_a', 'msg_a1');
    expect(savedOf('ses_b', 'msg_b1').saved).toEqual(['both.txt', 'later.txt']);
    expect(savedOf('ses_a', 'msg_a1').saved).toEqual(['both.txt', 'later.txt']);
  });

  it.each([0, 1, 1_000])('hands %i pending saves to the turn that opens', async (count) => {
    const { recorder } = recorderOf(fake());
    start('ses_a');
    for (let i = 0; i < count; i++) await recorder.saved(`/work/f${String(i)}.ts`);
    deliver('ses_a', 'msg_u1');
    expect(savedOf('ses_a', 'msg_u1')).toMatchObject({ more: 0 });
    expect(savedOf('ses_a', 'msg_u1').saved).toHaveLength(count);
  });

  it('keeps a save of a session that retries, with or without a turn', async () => {
    const { recorder } = recorderOf(fake());
    start('ses_a');
    apply(ev('session.retry.scheduled', { sessionID: 'ses_a', attempt: 1, at: 5_000 }));
    expect(store.serverStatus('ses_a')).toBe('retry');
    await recorder.saved('/work/pending.txt');
    deliver('ses_a', 'msg_u1');
    apply(ev('session.retry.scheduled', { sessionID: 'ses_a', attempt: 2, at: 6_000 }));
    await recorder.saved('/work/turn.txt');
    expect(savedOf('ses_a', 'msg_u1').saved).toEqual(['pending.txt', 'turn.txt']);
  });

  it('leaks nothing over 2,000 executions with and without a turn', async () => {
    const { recorder } = recorderOf(fake());
    for (let i = 0; i < 2_000; i++) {
      start('ses_a');
      await recorder.saved(`/work/p${String(i)}.ts`);
      if (i % 2 === 0) deliver('ses_a', `msg_${String(i).padStart(5, '0')}`);
      await recorder.saved(`/work/t${String(i)}.ts`);
      end('ses_a');
    }
    expect(store.runningTurns()).toEqual([]);
    expect(store.reviewTurns('ses_a').length).toBeLessThanOrEqual(500);
    expect(store.resyncSaves('ses_a')).toBeUndefined();
    // No pending save is left over: the next execution starts with none.
    start('ses_a');
    expect(store.runningTurns()).toEqual([{ sessionID: 'ses_a', pending: {}, resyncs: 0 }]);
    for (const turn of store.reviewTurns('ses_a')) expect(turn.saved?.size).toBe(2);
  });
});

describe('saves while the store has the session idle: outages, holds, lifetime (#266)', () => {
  const SESSION = (id: string, directory = '/work'): Json => ({
    id,
    location: { directory },
    time: { created: 1 },
  });
  /** One ended turn of a history as OpenCode lists it: user message, assistant, idle record. */
  const turnOf = (id: string): Json[] => [
    { id: `${id}i`, type: 'idle', time: { created: 3 } },
    { id: `${id}a`, type: 'assistant', time: { created: 2, completed: 2 }, content: [] },
    { id, type: 'user', text: 'go', time: { created: 1 } },
  ];
  /** A resync with every session idle; `histories` for the sessions a chat editor has open. */
  function resync(sessions: Json[], histories: [string, Json[]][] = [], run = 2): void {
    store.applySnapshot({
      sessions,
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(histories),
      inbox: new Map(),
    });
    store.endResync(run);
  }
  /** Every path the pre-check of a revert of `sessionID` to before `target` counts beyond its turns. */
  const loose = (sessionID: string, target: string) => {
    const paths: string[] = [];
    let more = 0;
    for (const record of store.looseSaves(sessionID, target)) {
      paths.push(...(record.saved ?? []));
      more += record.savedMore ?? 0;
    }
    return { paths: paths.sort(), more };
  };

  it('drops a save once data of the same stream is applied after it (0)', async () => {
    const { recorder } = recorderOf(fake());
    await recorder.saved('/work/a.ts');
    store.streamData(1);
    resync([SESSION('ses_a')]);
    expect(loose('ses_a', 'msg_u1')).toEqual({ paths: [], more: 0 });
  });

  it('keeps a save that only data of another stream run follows; the resync hands it to every session (1)', async () => {
    created('ses_b', '/other');
    const { recorder } = recorderOf(fake());
    await recorder.saved('/work/a.ts');
    // The stream reconnected: that run's data says nothing about the time of the save.
    store.streamData(2);
    resync([SESSION('ses_a'), SESSION('ses_b', '/other')]);
    for (const id of ['ses_a', 'ses_b']) {
      expect(loose(id, 'msg_u1')).toEqual({ paths: ['/work/a.ts'], more: 0 });
    }
  });

  it('keeps saves of two stream runs until a resync, not past the next data of either', async () => {
    const { recorder } = recorderOf(fake());
    await recorder.saved('/work/a.ts');
    store.streamData(3);
    await recorder.saved('/work/b.ts');
    store.streamData(3);
    store.streamData(1);
    resync([SESSION('ses_a')]);
    expect(loose('ses_a', 'msg_u1').paths).toEqual(['/work/a.ts', '/work/b.ts']);
  });

  it('gives a save to a turn that opens before any data follows it; the pre-check names it from the Git root', async () => {
    created('ses_b', '/work/pkg');
    const world = fake();
    world.roots.set('/work/pkg', '/work');
    const { recorder } = recorderOf(world);
    await recorder.saved('/work/pkg/x.ts');
    // The delivery was on its way when the user saved: it is the first data after the save.
    for (const event of [
      ev('session.execution.started', { sessionID: 'ses_b' }),
      ev('session.inbox.enqueued', {
        sessionID: 'ses_b',
        inboxID: 'msg_b1',
        item: { type: 'user', payload: { text: 'go' }, delivery: 'steer' },
      }),
      ev('session.inbox.delivered', { sessionID: 'ses_b', inboxID: 'msg_b1' }),
    ])
      store.applyEvent(event);
    expect([...(store.reviewTurn('ses_b', 'msg_b1')?.saved ?? [])]).toEqual(['/work/pkg/x.ts']);
    // The next data drops it from the store's record; the turn keeps it.
    store.streamData(1);
    start('ses_a');
    deliver('ses_a', 'msg_a1');
    expect(savedOf('ses_a', 'msg_a1').saved).toEqual([]);
    const planner = new RevertPlanner({
      store,
      client: () => ({
        sessionDiff: () =>
          Promise.resolve([
            {
              file: 'pkg/x.ts',
              status: 'modified',
              additions: 1,
              deletions: 1,
              patch: `Index: pkg/x.ts\n${'='.repeat(67)}\n--- pkg/x.ts\n+++ pkg/x.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n`,
            },
          ]),
        revertStage: () => Promise.resolve(undefined),
        revertClear: () => Promise.resolve(),
        revertCommit: () => Promise.resolve(),
      }),
      files: {
        root: () => Promise.resolve('/work'),
        read: (): Promise<FileNow> =>
          Promise.resolve({ state: 'text', text: 'new\n', dirty: false }),
      },
      log: { debug: () => undefined, warn: () => undefined },
    });
    apply(
      ev('session.step.ended', {
        sessionID: 'ses_b',
        assistantMessageID: 'msg_b2',
        finish: 'stop',
        cost: 0,
        tokens: {},
        snapshot: 'snap',
        files: ['pkg/x.ts'],
      }),
    );
    end('ses_b');
    resync(
      [SESSION('ses_a'), SESSION('ses_b', '/work/pkg')],
      [
        [
          'ses_b',
          [
            { id: 'msg_b2', type: 'assistant', time: { created: 2, completed: 2 }, content: [] },
            { id: 'msg_b1', type: 'user', text: 'go', time: { created: 1 } },
          ],
        ],
      ],
    );
    expect((await planner.checkRevert('ses_b', 'msg_b1')).changed).toEqual(['pkg/x.ts']);
  });

  it('activation: keeps a save made before any data until the first resync, past data of the first run', async () => {
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    const { recorder } = recorderOf(fake());
    await recorder.saved('/work/a.ts');
    // Data of a stream whose run the store did not know when the user saved.
    store.streamData(1);
    resync([SESSION('ses_a')], [['ses_a', turnOf('msg_u1')]]);
    expect(loose('ses_a', 'msg_u1').paths).toEqual(['/work/a.ts']);
  });

  it.each([0, 1, 30, 1_001])(
    'hands %i saves of an outage to the pre-checks, within MAX_SAVED_PATHS',
    async (count) => {
      const { recorder } = recorderOf(fake());
      for (let i = 0; i < count; i++) await recorder.saved(`/work/f${String(i)}.ts`);
      resync([SESSION('ses_a')]);
      const found = loose('ses_a', 'msg_u1');
      expect(found.paths).toHaveLength(Math.min(count, MAX_SAVED_PATHS));
      expect(found.more).toBe(Math.max(0, count - MAX_SAVED_PATHS));
    },
  );

  it('counts the saves of a resync for a revert to a message at or before the newest it knew, not after', async () => {
    const { recorder } = recorderOf(fake());
    start('ses_a');
    await recorder.saved('/work/a.ts');
    resync([SESSION('ses_a')], [['ses_a', turnOf('msg_u1')]]);
    // Moved from the pending saves (W7) and from the store's record.
    expect(store.resyncSaves('ses_a')?.saved).toEqual(new Set(['a.ts']));
    expect(loose('ses_a', 'msg_u1').paths).toEqual(['/work/a.ts', 'a.ts']);
    expect(loose('ses_a', 'msg_u1i').paths).toEqual(['/work/a.ts', 'a.ts']);
    // A later message's turn started after the saves: none counts.
    expect(loose('ses_a', 'msg_u2')).toEqual({ paths: [], more: 0 });
  });

  it('counts the saves of a turn that left the index for every revert', async () => {
    const { recorder } = recorderOf(fake());
    start('ses_a');
    step('ses_a', ['a.ts']);
    await recorder.saved('/work/n.txt');
    end('ses_a');
    start('ses_a');
    step('ses_a', ['b.ts']);
    end('ses_a');
    resync([SESSION('ses_a')], [['ses_a', turnOf('msg_u1')]]);
    expect(loose('ses_a', 'msg_u9').paths).toEqual(['n.txt']);
  });

  it('counts them for every revert of a session whose history was not read, until it is', async () => {
    const { recorder } = recorderOf(fake());
    await recorder.saved('/work/a.ts');
    resync([SESSION('ses_a')]);
    expect(loose('ses_a', 'msg_u9').paths).toEqual(['/work/a.ts']);
    // A chat editor opens it: what it reads is at least what was there at the resync.
    store.holdEvents('ses_a');
    store.applyHistory('ses_a', turnOf('msg_u1'), []);
    store.releaseEvents('ses_a');
    expect(loose('ses_a', 'msg_u1i').paths).toEqual(['/work/a.ts']);
    expect(loose('ses_a', 'msg_u9')).toEqual({ paths: [], more: 0 });
  });

  it('held events: a save goes to the session as a resync’s would, working or idle, and counts up to the newest message after the hold', async () => {
    created('ses_b', '/work');
    const { recorder } = recorderOf(fake());
    resync([SESSION('ses_a'), SESSION('ses_b')], [['ses_a', turnOf('msg_u1')]]);
    start('ses_b');
    deliver('ses_b', 'msg_b1');
    store.holdEvents('ses_a');
    store.holdEvents('ses_b');
    expect(
      store
        .runningTurns()
        .map((at) => [at.sessionID, at.held])
        .sort(),
    ).toEqual([
      ['ses_a', true],
      ['ses_b', true],
    ]);
    await recorder.saved('/work/notes.txt');
    // Not ses_b's open turn: another may have begun in the held events.
    expect(savedOf('ses_b', 'msg_b1').saved).toEqual([]);
    expect(store.resyncSaves('ses_b')?.saved).toEqual(new Set(['notes.txt']));
    // ses_a: msg_u2 ran in the held events, which are applied before the release.
    deliver('ses_a', 'msg_u2');
    end('ses_a');
    store.releaseEvents('ses_a');
    store.releaseEvents('ses_b');
    expect(loose('ses_a', 'msg_u2').paths).toContain('notes.txt');
    // Released: the next save goes to the running turn again.
    await recorder.saved('/work/later.txt');
    expect(savedOf('ses_b', 'msg_b1').saved).toEqual(['later.txt']);
  });

  it('forgets the bound of a session that is removed', async () => {
    const { recorder } = recorderOf(fake());
    await recorder.saved('/work/a.ts');
    resync([SESSION('ses_a')], [['ses_a', turnOf('msg_u1')]]);
    expect(store.looseSaves('ses_a', 'msg_u9')).toEqual([]);
    apply(ev('session.deleted', { sessionID: 'ses_a' }));
    // No bound is left behind (nothing to revert there any more).
    expect(loose('ses_a', 'msg_u9').paths).toEqual(['/work/a.ts']);
  });
});
