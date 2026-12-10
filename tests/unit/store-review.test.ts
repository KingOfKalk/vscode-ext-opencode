// SPEC-CHG-01, SPEC-CHG-07, F5 of #16: what the session store keeps for the review. The staged
// revert of a session (record, snapshot, `session.revert.*`), the messages a commit drops, the
// review index of every session's turns and their changed paths, `filesystem.changed`, and the
// turns of a history. Plain events as OpenCode 2.4.x sends them (`probes-review`).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { type Message, parseMessage, parseSession, turnsOf } from '../../src/store/model';
import { MAX_INDEXED_PATHS, MAX_INDEXED_TURNS } from '../../src/store/state';
import { SessionStore, type StoreChange, UNKNOWN_TURN } from '../../src/store/store';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1_000 + counter, data, raw: {} };
};

const log = { debug: vi.fn<(m: string) => void>(), warn: vi.fn<(m: string) => void>() };
let store: SessionStore;
let changes: StoreChange[];

const apply = (...events: ApiEvent[]) => {
  for (const event of events) store.applyEvent(event);
};

const REVERT = {
  messageID: 'msg_u2',
  snapshot: 'snap_1',
  files: [
    {
      file: 'f2.txt',
      status: 'deleted',
      additions: 0,
      deletions: 1,
      patch: '@@ -1 +0,0 @@\n-f2\n',
    },
    {
      file: 's.txt',
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: '@@ -1 +1 @@\n-s2\n+s1\n',
    },
  ],
};

function deliver(id: string, inboxID: string, type = 'user'): void {
  apply(
    ev('session.inbox.enqueued', {
      sessionID: id,
      inboxID,
      item: { type, payload: { text: 'go' }, delivery: 'steer' },
    }),
    ev('session.inbox.delivered', { sessionID: id, inboxID }),
  );
}

let steps = 0;
function step(id: string, files?: string[], snapshot = true): string {
  steps++;
  const stepID = `msg_a${String(steps)}`;
  apply(
    ev('session.step.ended', {
      sessionID: id,
      assistantMessageID: stepID,
      finish: 'stop',
      cost: 0,
      tokens: {},
      ...(snapshot ? { snapshot: 'snap' } : {}),
      ...(files ? { files } : {}),
    }),
  );
  return stepID;
}

const start = (id: string) => apply(ev('session.execution.started', { sessionID: id }));
const end = (id: string) => apply(ev('session.execution.succeeded', { sessionID: id }));

beforeEach(() => {
  store = new SessionStore(log);
  changes = [];
  store.onDidChange((change) => changes.push(change));
  log.warn.mockClear();
  apply(ev('session.created', { sessionID: 'ses_a', location: { directory: '/work' } }));
});

describe('the staged revert (SPEC-CHG-07)', () => {
  it('reads Session.Info.revert from the record, with its files; without one there is none', () => {
    expect(parseSession({ id: 'ses_a', revert: REVERT })?.revert).toEqual(REVERT);
    expect(parseSession({ id: 'ses_a' })?.revert).toBeUndefined();
    expect(parseSession({ id: 'ses_a', revert: { files: [] } })?.revert).toBeUndefined();
    // A revert without snapshots (P5): no snapshot, no files.
    expect(parseSession({ id: 'ses_a', revert: { messageID: 'm' } })?.revert).toEqual({
      messageID: 'm',
      files: [],
    });
  });

  it('follows session.revert.staged and .cleared, and drops a staged event without a revert', () => {
    apply(ev('session.revert.staged', { sessionID: 'ses_a', revert: REVERT }));
    expect(store.session('ses_a')?.revert).toEqual(REVERT);
    apply(ev('session.revert.cleared', { sessionID: 'ses_a' }));
    expect(store.session('ses_a')?.revert).toBeUndefined();
    apply(ev('session.revert.staged', { sessionID: 'ses_a' }));
    expect(log.warn).toHaveBeenCalledWith(
      'Dropped an event (session.revert.staged: missing revert)',
    );
    expect(store.session('ses_a')?.revert).toBeUndefined();
  });

  it('takes the revert of a stage answer at once; an answer without a boundary changes nothing', () => {
    store.applyStagedRevert('ses_a', REVERT);
    expect(store.session('ses_a')?.revert).toEqual(REVERT);
    expect(changes.at(-1)?.sessionIDs.has('ses_a')).toBe(true);
    expect(changes.at(-1)?.kinds.has('sessions')).toBe(true);
    store.applyStagedRevert('ses_a', { files: [] });
    store.applyStagedRevert('ses_a', undefined);
    store.applyStagedRevert('ses_unknown', REVERT);
    expect(store.session('ses_a')?.revert).toEqual(REVERT);
    expect(store.session('ses_unknown')).toBeUndefined();
  });

  it('a revert of 1,000 files keeps them all', () => {
    const files = Array.from({ length: 1000 }, (_, i) => ({
      file: `f${String(i)}.txt`,
      status: 'added',
      additions: 1,
      deletions: 0,
      patch: '',
    }));
    apply(ev('session.revert.staged', { sessionID: 'ses_a', revert: { messageID: 'm', files } }));
    expect(store.session('ses_a')?.revert?.files).toHaveLength(1000);
  });

  it('a commit drops the messages from the boundary on (P7) and the revert', () => {
    store.registerOpenSessions(() => ['ses_a']);
    const history = [
      { id: 'msg_idle2', type: 'idle', time: { created: 6 } },
      { id: 'msg_a2', type: 'assistant', time: { created: 5, completed: 5 }, content: [] },
      { id: 'msg_u2', type: 'user', text: 'T2', time: { created: 4 } },
      { id: 'msg_idle1', type: 'idle', time: { created: 3 } },
      { id: 'msg_a1', type: 'assistant', time: { created: 2, completed: 2 }, content: [] },
      { id: 'msg_u1', type: 'user', text: 'T1', time: { created: 1 } },
    ];
    store.applyHistory('ses_a', history, []);
    apply(ev('session.revert.staged', { sessionID: 'ses_a', revert: REVERT }));
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: 'msg_u2' }));
    expect(store.messages('ses_a').map((message) => message.id)).toEqual([
      'msg_u1',
      'msg_a1',
      'msg_idle1',
    ]);
    expect(store.session('ses_a')?.revert).toBeUndefined();
    expect(store.takeStaleSessions()).toEqual([]);
  });

  it('a commit whose boundary the history does not have reads the history again', () => {
    store.registerOpenSessions(() => ['ses_a']);
    store.applyHistory(
      'ses_a',
      [{ id: 'msg_u9', type: 'user', text: 'x', time: { created: 1 } }],
      [],
    );
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: 'msg_older' }));
    expect(store.messages('ses_a')).toHaveLength(1);
    expect(store.takeStaleSessions()).toEqual(['ses_a']);
  });
});

describe('the review index of every session (F5, SPEC-CHG-01)', () => {
  it('a user message starts a turn; its steps name the changed paths, each once; the end of the execution ends it', () => {
    // No chat editor: the store keeps no messages of the session, but the index.
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts', 'b.ts']);
    step('ses_a', ['a.ts']);
    expect(store.messages('ses_a')).toEqual([]);
    expect(store.runningTurn('ses_a')).toMatchObject({
      id: 'msg_u1',
      open: true,
      paths: new Set(['a.ts', 'b.ts']),
    });
    end('ses_a');
    expect(store.runningTurn('ses_a')).toBeUndefined();
    expect(store.reviewTurns('ses_a')).toMatchObject([{ id: 'msg_u1', open: false }]);
    expect(changes.some((change) => change.kinds.has('changes'))).toBe(true);
  });

  it('a prompt steered into a running turn belongs to it (P3); the next one after the end starts a new turn', () => {
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    deliver('ses_a', 'msg_u2');
    step('ses_a', ['b.ts']);
    end('ses_a');
    start('ses_a');
    deliver('ses_a', 'msg_u3');
    end('ses_a');
    expect(store.reviewTurns('ses_a').map((turn) => [turn.id, [...turn.paths]])).toEqual([
      ['msg_u1', ['a.ts', 'b.ts']],
      ['msg_u3', []],
    ]);
  });

  it('a synthetic message on an idle session starts a turn no diff names (P4); compaction items start none', () => {
    start('ses_a');
    deliver('ses_a', 'msg_syn', 'synthetic');
    step('ses_a', ['a.ts']);
    // A prompt steered in: the first user message after idle, a turn of its own.
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['b.ts']);
    end('ses_a');
    start('ses_a');
    deliver('ses_a', 'msg_cmp', 'compaction');
    end('ses_a');
    expect(
      store.reviewTurns('ses_a').map((turn) => [turn.id, turn.synthetic === true, [...turn.paths]]),
    ).toEqual([
      ['msg_syn', true, ['a.ts']],
      ['msg_u1', false, ['b.ts']],
    ]);
  });

  it('steps of a turn whose user message it did not see go to an unknown turn, which gets its ID later', () => {
    start('ses_a');
    step('ses_a', ['a.ts']);
    expect(store.runningTurn('ses_a')?.id).toBe(UNKNOWN_TURN);
    store.nameTurn('ses_a', 'msg_u1');
    expect(store.runningTurn('ses_a')).toMatchObject({ id: 'msg_u1', paths: new Set(['a.ts']) });
    expect(store.reviewTurn('ses_a', UNKNOWN_TURN)).toBeUndefined();
  });

  it('a step without a snapshot says snapshots are off (F4); a step with one says they are on', () => {
    expect(store.snapshots('ses_a')).toBeUndefined();
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', undefined, false);
    expect(store.snapshots('ses_a')).toBe(false);
    step('ses_a', ['a.ts'], true);
    expect(store.snapshots('ses_a')).toBe(true);
  });

  it('keeps 500 turns per session and 2,000 paths per turn, counting the rest', () => {
    for (let i = 0; i < MAX_INDEXED_TURNS + 10; i++) {
      start('ses_a');
      deliver('ses_a', `msg_u${String(i)}`);
      end('ses_a');
    }
    expect(store.reviewTurns('ses_a')).toHaveLength(MAX_INDEXED_TURNS);
    expect(store.reviewTurns('ses_a')[0]?.id).toBe('msg_u10');
    start('ses_a');
    deliver('ses_a', 'msg_big');
    step(
      'ses_a',
      Array.from({ length: MAX_INDEXED_PATHS + 500 }, (_, i) => `f${String(i)}`),
    );
    expect(store.runningTurn('ses_a')?.paths.size).toBe(MAX_INDEXED_PATHS);
    expect(store.runningTurn('ses_a')?.more).toBe(500);
  });

  it('a commit drops the turn of the boundary and the later ones; a step as the boundary keeps its turn', () => {
    const turns: string[] = [];
    let middle = '';
    for (const user of ['msg_u1', 'msg_u2', 'msg_u3']) {
      start('ses_a');
      deliver('ses_a', user);
      const id = step('ses_a', ['a.ts']);
      if (user === 'msg_u2') middle = id;
      end('ses_a');
      turns.push(user);
    }
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: middle }));
    expect(store.reviewTurns('ses_a').map((turn) => turn.id)).toEqual(['msg_u1', 'msg_u2']);
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: 'msg_u1' }));
    expect(store.reviewTurns('ses_a')).toEqual([]);
  });

  it('a deleted session takes its index along; a resync ends a turn whose execution ended meanwhile and drops a session that is gone', () => {
    apply(ev('session.created', { sessionID: 'ses_b' }));
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    start('ses_b');
    deliver('ses_b', 'msg_b1');
    apply(ev('session.deleted', { sessionID: 'ses_b' }));
    expect(store.reviewTurns('ses_b')).toEqual([]);
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    expect(store.runningTurn('ses_a')).toBeUndefined();
    expect(store.reviewTurns('ses_a').map((turn) => turn.id)).toEqual(['msg_u1']);
  });
});

describe('filesystem.changed (SPEC-CHG-08, P10)', () => {
  it('is reported with the change, in order, and dropped without a file', () => {
    apply(ev('filesystem.changed', { file: '/work/a.ts', event: 'change' }));
    expect(changes.at(-1)?.filesystem).toEqual([{ file: '/work/a.ts', event: 'change' }]);
    expect(changes.at(-1)?.kinds.has('filesystem')).toBe(true);
    apply(ev('filesystem.changed', { file: '/work/b.ts', event: 'unlink' }));
    expect(changes.at(-1)?.filesystem).toEqual([{ file: '/work/b.ts', event: 'unlink' }]);
    const before = changes.length;
    apply(ev('filesystem.changed', { event: 'add' }));
    expect(changes).toHaveLength(before);
    expect(log.warn).toHaveBeenCalledWith('Dropped an event (filesystem.changed: missing file)');
  });
});

describe('the files of each step (SPEC-CHG-08)', () => {
  it('reports every step with files once, also a file again and past the cap, none without', () => {
    deliver('ses_a', 'msg_u1');
    step('ses_a');
    expect(changes.at(-1)?.stepped ?? []).toEqual([]);
    step('ses_a', ['a.ts']);
    expect(changes.at(-1)?.stepped).toEqual([
      expect.objectContaining({ sessionID: 'ses_a', files: ['a.ts'] }),
    ]);
    // The same file in a later step: the index keeps it once, the step names it again.
    step('ses_a', ['a.ts', 'b.ts']);
    expect(changes.at(-1)?.stepped).toEqual([
      expect.objectContaining({ sessionID: 'ses_a', files: ['a.ts', 'b.ts'] }),
    ]);
    const many = Array.from({ length: MAX_INDEXED_PATHS + 10 }, (_, i) => `f${String(i)}.ts`);
    step('ses_a', many);
    expect(changes.at(-1)?.stepped[0]?.files).toHaveLength(MAX_INDEXED_PATHS + 10);
    // A failed step keeps what it wrote (P3).
    apply(
      ev('session.step.failed', {
        sessionID: 'ses_a',
        assistantMessageID: 'msg_f',
        files: ['c.ts'],
        error: { type: 'x', message: 'x' },
      }),
    );
    // With the step's ID: a step that ended and then failed (Stop) is one step (review 1, minor 5).
    expect(changes.at(-1)?.stepped).toEqual([
      { sessionID: 'ses_a', stepID: 'msg_f', files: ['c.ts'] },
    ]);
    // Steps in one batch come in order; the next change starts empty.
    store.batch(() => {
      step('ses_a', ['d.ts']);
      step('ses_a', ['e.ts']);
    });
    expect(changes.at(-1)?.stepped.map(({ files }) => files)).toEqual([['d.ts'], ['e.ts']]);
    end('ses_a');
    expect(changes.at(-1)?.stepped).toEqual([]);
  });
});

describe('turnsOf and the history (SPEC-CHG-01)', () => {
  const parse = (raw: Json[]) =>
    raw.map(parseMessage).filter((message): message is Message => message !== undefined);

  it('reads the files and the snapshot of a step from its record', () => {
    const [withFiles, without, running] = parse([
      {
        id: 'a1',
        type: 'assistant',
        time: { created: 1, completed: 2 },
        content: [],
        snapshot: { start: 's1', end: 's2', files: ['a.ts', 7] },
      },
      { id: 'a2', type: 'assistant', time: { created: 1, completed: 2 }, content: [] },
      { id: 'a3', type: 'assistant', time: { created: 1 }, content: [] },
    ]);
    expect(withFiles).toMatchObject({ files: ['a.ts'], snapshot: true });
    expect(without).toMatchObject({ snapshot: false });
    expect(without).not.toHaveProperty('files');
    expect(running).not.toHaveProperty('snapshot');
  });

  it('finds no turn in an empty history, one, and many with steered prompts, synthetic turns and a turn without its idle record', () => {
    expect(turnsOf([])).toEqual([]);
    const messages = parse([
      { id: 'a0', type: 'assistant', time: { created: 0, completed: 0 }, content: [] },
      { id: 'u1', type: 'user', text: '1', time: { created: 1 } },
      {
        id: 'a1',
        type: 'assistant',
        time: { created: 2, completed: 2 },
        content: [],
        snapshot: { files: ['a.ts', 'b.ts'] },
      },
      { id: 'u1b', type: 'user', text: 'steered', time: { created: 3 } },
      {
        id: 'a1b',
        type: 'assistant',
        time: { created: 4, completed: 4 },
        content: [],
        snapshot: { files: ['a.ts'] },
      },
      { id: 'i1', type: 'idle', time: { created: 5 } },
      { id: 's1', type: 'synthetic', time: { created: 6 } },
      { id: 'a2', type: 'assistant', time: { created: 7, completed: 7 }, content: [] },
      { id: 'u2', type: 'user', text: '2', time: { created: 8 } },
      { id: 'i2', type: 'idle', time: { created: 9 } },
      { id: 'u3', type: 'user', text: '3', time: { created: 10 } },
    ]);
    expect(turnsOf(messages.slice(0, 3))).toEqual([
      { id: 'u1', at: 1, messages: ['u1', 'a1'], files: ['a.ts', 'b.ts'], ended: false },
    ]);
    expect(turnsOf(messages)).toEqual([
      {
        id: 'u1',
        at: 1,
        messages: ['u1', 'a1', 'u1b', 'a1b'],
        files: ['a.ts', 'b.ts'],
        ended: true,
      },
      { id: 's1', synthetic: true, at: 6, messages: ['a2'], files: [], ended: false },
      { id: 'u2', at: 8, messages: ['u2'], files: [], ended: true },
      { id: 'u3', at: 10, messages: ['u3'], files: [], ended: false },
    ]);
  });

  it('a history of 1,000 turns', () => {
    const raw: Json[] = [];
    for (let i = 0; i < 1000; i++) {
      raw.push({ id: `u${String(i)}`, type: 'user', text: 'x', time: { created: i * 3 } });
      raw.push({ id: `i${String(i)}`, type: 'idle', time: { created: i * 3 + 1 } });
    }
    const turns = turnsOf(parse(raw));
    expect(turns).toHaveLength(1000);
    expect(turns.every((turn) => turn.ended)).toBe(true);
  });
});

describe('review 1: the index across stops, commits and resyncs (F5, SPEC-CHG-01, SPEC-CHG-07)', () => {
  const failed = (id: string, stepID: string, files?: string[], snapshot?: string) =>
    apply(
      ev('session.step.failed', {
        sessionID: id,
        assistantMessageID: stepID,
        error: { type: 'aborted', message: 'Stopped' },
        ...(snapshot ? { snapshot } : {}),
        ...(files ? { files } : {}),
      }),
    );

  it.each([0, 1, 3, 1000])(
    'B1: a stopped or failed step with %i files names them in its turn (P3: partial output stays in the diff)',
    (count) => {
      const files = Array.from({ length: count }, (_, i) => `f${String(i)}.ts`);
      start('ses_a');
      deliver('ses_a', 'msg_u1');
      failed('ses_a', 'msg_a_stop', files, 'snap');
      apply(ev('session.execution.interrupted', { sessionID: 'ses_a' }));
      expect(store.reviewTurn('ses_a', 'msg_u1')).toMatchObject({ open: false });
      expect([...(store.reviewTurn('ses_a', 'msg_u1')?.paths ?? [])]).toEqual(files);
      expect(store.snapshots('ses_a')).toBe(true);
    },
  );

  it('B1: a failed step without a snapshot does not say snapshots are off', () => {
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts'], true);
    failed('ses_a', 'msg_a_fail', ['b.ts']);
    expect(store.snapshots('ses_a')).toBe(true);
    expect([...(store.runningTurn('ses_a')?.paths ?? [])]).toEqual(['a.ts', 'b.ts']);
  });

  it('M1: a commit whose boundary is older than the index drops every turn from it on (IDs ascend) and reports it', () => {
    for (const user of ['msg_002', 'msg_004', 'msg_006']) {
      start('ses_a');
      deliver('ses_a', user);
      step('ses_a', ['a.ts']);
      end('ses_a');
    }
    changes = [];
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: 'msg_003' }));
    expect(store.reviewTurns('ses_a').map((turn) => turn.id)).toEqual(['msg_002']);
    expect(changes.flatMap((change) => change.committed)).toEqual([
      { sessionID: 'ses_a', to: 'msg_003', holder: 'msg_002' },
    ]);
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: 'msg_001' }));
    expect(store.reviewTurns('ses_a')).toEqual([]);
  });

  it('M3: a commit at a step keeps the steps before it in their turn and names the turn as the holder', () => {
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    const first = step('ses_a', ['a.ts']);
    const second = step('ses_a', ['b.ts']);
    const third = step('ses_a', ['c.ts']);
    end('ses_a');
    changes = [];
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: second }));
    expect([...(store.reviewTurn('ses_a', 'msg_u1')?.steps ?? [])]).toEqual([first]);
    expect(store.reviewTurn('ses_a', 'msg_u1')?.steps.has(third)).toBe(false);
    expect(changes.flatMap((change) => change.committed)).toEqual([
      { sessionID: 'ses_a', to: second, holder: 'msg_u1', known: true },
    ]);
  });

  it('M4: an unnamed turn that ended is not reused by the next unnamed turn', () => {
    start('ses_a');
    step('ses_a', ['old.ts']);
    end('ses_a');
    expect(store.reviewTurn('ses_a', UNKNOWN_TURN)).toMatchObject({ open: false });
    start('ses_a');
    step('ses_a', ['new.ts']);
    expect(store.reviewTurn('ses_a', UNKNOWN_TURN)).toMatchObject({
      open: true,
      paths: new Set(['new.ts']),
    });
  });

  it('M4: a prompt steered into an unnamed turn does not name it after itself', () => {
    start('ses_a');
    step('ses_a', ['a.ts']);
    deliver('ses_a', 'msg_steered');
    expect(store.runningTurn('ses_a')?.id).toBe(UNKNOWN_TURN);
    expect(store.reviewTurn('ses_a', 'msg_steered')).toBeUndefined();
  });

  it('M5: a resync while the session works closes its turn; a step of the next turn does not go to it', () => {
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: { ses_a: { type: 'running' } },
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    expect(store.runningTurn('ses_a')).toBeUndefined();
    // The turn ended and another began while the stream was down: its step goes to an unnamed turn.
    step('ses_a', ['b.ts']);
    expect(store.reviewTurn('ses_a', 'msg_u1')?.paths).toEqual(new Set(['a.ts']));
    expect(store.runningTurn('ses_a')).toMatchObject({
      id: UNKNOWN_TURN,
      paths: new Set(['b.ts']),
    });
    // Named after the same turn (it went on), the two merge again.
    store.nameTurn('ses_a', 'msg_u1');
    expect(store.runningTurn('ses_a')).toMatchObject({
      id: 'msg_u1',
      open: true,
      paths: new Set(['a.ts', 'b.ts']),
    });
  });

  it('#295: a resync marks the turns of the index (`gapAfter`); a turn indexed after it has none', () => {
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    expect(store.reviewTurn('ses_a', 'msg_u1')?.gapAfter).toBeUndefined();
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    expect(store.reviewTurn('ses_a', 'msg_u1')?.gapAfter).toBe(true);
    deliver('ses_a', 'msg_u2');
    expect(store.reviewTurn('ses_a', 'msg_u2')?.gapAfter).toBeUndefined();
  });

  it('#295 (review 2): an unnamed turn made by a step marks the turns before it; one with no turn before it marks none', () => {
    start('ses_a');
    step('ses_a', ['a.ts']);
    expect(store.reviewTurn('ses_a', UNKNOWN_TURN)?.gapAfter).toBeUndefined();
    end('ses_a');
    start('ses_a');
    deliver('ses_a', 'msg_u1');
    step('ses_a', ['b.ts']);
    end('ses_a');
    expect(store.reviewTurn('ses_a', 'msg_u1')?.gapAfter).toBeUndefined();
    // An execution with no delivery event: the index missed the start of its turn.
    start('ses_a');
    step('ses_a', ['c.ts']);
    expect(store.runningTurn('ses_a')?.id).toBe(UNKNOWN_TURN);
    expect(store.reviewTurn('ses_a', 'msg_u1')?.gapAfter).toBe(true);
    expect(store.reviewTurn('ses_a', UNKNOWN_TURN)?.gapAfter).toBeUndefined();
  });
});

describe('verification 2: the index across resyncs (F5, SPEC-CHG-01)', () => {
  const resyncWorking = () =>
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: { ses_a: { type: 'running' } },
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });

  it.each([1, 2, 5])(
    'N4: %i resyncs while the session works before the turn is named lose no path of it',
    (count) => {
      start('ses_a');
      deliver('ses_a', 'msg_u1');
      step('ses_a', ['a.ts']);
      const files = Array.from({ length: count }, (_, i) => `f${String(i)}.ts`);
      for (const file of files) {
        resyncWorking();
        step('ses_a', [file]);
      }
      // Each resync sets the unnamed turn apart (X3 of #228): one unnamed turn per stretch.
      expect(store.runningTurn('ses_a')).toMatchObject({
        id: UNKNOWN_TURN,
        open: true,
        paths: new Set(files.slice(-1)),
      });
      expect(store.unnamedTurns('ses_a').map((turn) => [...turn.paths])).toEqual(
        files.map((file) => [file]),
      );
      // The review manager names each by its steps in the history: all are msg_u1's.
      for (const turn of store.unnamedTurns('ses_a')) store.nameTurn('ses_a', 'msg_u1', turn.id);
      expect(store.reviewTurn('ses_a', 'msg_u1')?.paths).toEqual(new Set(['a.ts', ...files]));
      expect(store.unnamedTurns('ses_a')).toEqual([]);
      expect(store.runningTurn('ses_a')?.id).toBe('msg_u1');
    },
  );

  it('N4: an unnamed turn a resync closed is replaced once the execution ended', () => {
    start('ses_a');
    step('ses_a', ['old.ts']);
    resyncWorking();
    end('ses_a');
    start('ses_a');
    step('ses_a', ['new.ts']);
    expect(store.reviewTurn('ses_a', UNKNOWN_TURN)).toMatchObject({
      open: true,
      paths: new Set(['new.ts']),
    });
    expect(store.reviewTurn('ses_a', UNKNOWN_TURN)?.resynced).toBeUndefined();
  });
});

describe('verification 3 (#228): an unnamed turn a resync closed (F5, SPEC-CHG-01)', () => {
  const resyncWorking = () =>
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: { ses_a: { type: 'running' } },
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });

  it('X3: the next turn after a resync does not take the closed turn in; a revert to its step drops the next turn', () => {
    // Connected in the middle of a long turn A.
    start('ses_a');
    const stepA = step('ses_a', ['a.ts']);
    // The stream was down: A ended, B began.
    resyncWorking();
    step('ses_a', ['b.ts']);
    expect(store.runningTurn('ses_a')).toMatchObject({
      id: UNKNOWN_TURN,
      paths: new Set(['b.ts']),
    });
    const [apart] = store.unnamedTurns('ses_a');
    expect(apart?.paths).toEqual(new Set(['a.ts']));
    expect(apart?.open).toBe(false);
    // Naming finds B's user message; A's is not on the page.
    store.nameTurn('ses_a', 'msg_u9');
    expect(store.reviewTurn('ses_a', 'msg_u9')?.paths).toEqual(new Set(['b.ts']));
    end('ses_a');
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: stepA }));
    expect(store.reviewTurn('ses_a', 'msg_u9')).toBeUndefined();
    expect(store.unnamedTurns('ses_a').map((turn) => [...turn.paths])).toEqual([['a.ts']]);
  });

  it('X3: a turn set apart and named later keeps its place before the next turn', () => {
    start('ses_a');
    const stepA = step('ses_a', ['a.ts']);
    resyncWorking();
    step('ses_a', ['b.ts']);
    store.nameTurn('ses_a', 'msg_u9');
    const apart = store.unnamedTurns('ses_a')[0]?.id ?? '';
    store.nameTurn('ses_a', 'msg_u0', apart);
    expect(store.reviewTurns('ses_a').map((turn) => turn.id)).toEqual(['msg_u0', 'msg_u9']);
    end('ses_a');
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: stepA }));
    expect(store.reviewTurns('ses_a').map((turn) => turn.id)).toEqual(['msg_u0']);
  });

  it('X3: no unnamed ID is taken as a name, and only an unnamed turn is named', () => {
    start('ses_a');
    step('ses_a', ['a.ts']);
    resyncWorking();
    step('ses_a', ['b.ts']);
    const apart = store.unnamedTurns('ses_a')[0]?.id ?? '';
    store.nameTurn('ses_a', apart);
    store.nameTurn('ses_a', UNKNOWN_TURN, apart);
    expect(store.unnamedTurns('ses_a')).toHaveLength(2);
    deliver('ses_a', 'msg_steer');
    store.nameTurn('ses_a', 'msg_x', 'msg_steer');
    expect(store.reviewTurn('ses_a', 'msg_x')).toBeUndefined();
  });

  it.each([0, 1, 30, 600])(
    'X3: %i resyncs while the session works: one unnamed turn per stretch, at most MAX_INDEXED_TURNS',
    (count) => {
      start('ses_a');
      step('ses_a', ['a.ts']);
      for (let i = 0; i < count; i++) {
        resyncWorking();
        step('ses_a', [`f${String(i)}.ts`]);
      }
      const unnamed = store.unnamedTurns('ses_a');
      expect(unnamed).toHaveLength(Math.min(count + 1, MAX_INDEXED_TURNS));
      expect(new Set(unnamed.map((turn) => turn.id)).size).toBe(unnamed.length);
      expect(store.runningTurn('ses_a')?.paths).toEqual(
        new Set([count === 0 ? 'a.ts' : `f${String(count - 1)}.ts`]),
      );
    },
  );
});
