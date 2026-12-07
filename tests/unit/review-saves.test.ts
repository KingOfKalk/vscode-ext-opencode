// SPEC-CHG-07, FR-CHG-19 (C1b of the verification of #247): the files the user saves in VS Code
// while a turn runs, kept per session and turn for the revert's pre-check. The session store with
// plain events as OpenCode 2.4.x sends them; 0, 1, n and 1,000 saves, the cap, saves outside any
// running turn, outside the workspace and outside the Git root.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { SaveRecorder } from '../../src/review/saves';
import { MAX_SAVED_PATHS } from '../../src/store/state';
import { SessionStore, UNKNOWN_TURN } from '../../src/store/store';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_s${String(counter)}`, created: 1_000 + counter, data, raw: {} };
};

let store: SessionStore;
const apply = (...events: ApiEvent[]) => {
  for (const event of events) store.applyEvent(event);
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
