// SPEC-CHG-11, FR-CHG-12, FR-CHG-17: the review mode of a session. Where it lives
// (`metadata["vscodeExt.modes"].review`), what counts (a missing or unknown value is the default,
// `opencode.reviewMode.default`), how it is written (the whole object, every other key kept, one
// write per session at a time), and the children (a switch goes to them; a child created while a
// switch is on its way, or later, gets its parent's mode). A real session store, a fake client.
// Each list is tried with 0, 1, n and a very large one.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { UpdateSessionBody } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import {
  ApprovalModes,
  DEFAULT_REVIEW_MODE,
  explicitReview,
  MetadataWriter,
  MODES_KEY,
  REVIEW_MODES,
  type ReviewMode,
  reviewDefault,
  reviewOf,
  withApproval,
  withReview,
} from '../../src/permissions/modes';
import { ReviewModes } from '../../src/permissions/reviewModes';
import { SessionStore } from '../../src/store/store';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

const PER_TASK = { [MODES_KEY]: { review: 'perTask' } };
const NONE = { [MODES_KEY]: { review: 'none' } };

/** Lets queued microtasks and promise chains run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
/** The rules of "per change" (perChange.ts): none are written here; their tests are per-change-rules'. */
const NO_RULES = { enter: () => Promise.resolve(false), leave: () => Promise.resolve() };

/** A promise and the function that ends it. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe('the review mode in the metadata (SPEC-CHG-11)', () => {
  it('offers "per change", "per task" and "none", the strictest first (v0.7.0); the default is "per task"', () => {
    expect(REVIEW_MODES).toEqual(['perChange', 'perTask', 'none']);
    expect(DEFAULT_REVIEW_MODE).toBe('perTask');
  });

  it('reads the setting: the three modes, and anything else is "per task" (an invalid value in settings.json)', () => {
    expect(reviewDefault('perChange')).toBe('perChange');
    expect(reviewDefault('perTask')).toBe('perTask');
    expect(reviewDefault('none')).toBe('none');
    for (const setting of [
      undefined,
      null,
      '',
      'PerChange',
      'PerTask',
      'None',
      ' none',
      'off',
      0,
      1,
      true,
      [],
      ['none'],
      {},
      { mode: 'none' },
      'x'.repeat(100_000),
    ]) {
      expect(reviewDefault(setting), JSON.stringify(setting)?.slice(0, 40)).toBe('perTask');
    }
  });

  it('names a mode only for exactly "perChange", "perTask" or "none"; no metadata, no key, a value another client or a later version wrote is none', () => {
    expect(explicitReview({ [MODES_KEY]: { review: 'perChange' } })).toBe('perChange');
    expect(explicitReview(PER_TASK)).toBe('perTask');
    expect(explicitReview(NONE)).toBe('none');
    expect(explicitReview({ ...NONE, other: 1, 'vscodeExt.grants': [] })).toBe('none');
    for (const metadata of [
      undefined,
      null,
      {},
      [],
      'none',
      { [MODES_KEY]: 'none' },
      { [MODES_KEY]: [] },
      { [MODES_KEY]: {} },
      { [MODES_KEY]: { approval: 'unattended' } },
      { [MODES_KEY]: { review: 'perFile' } },
      { [MODES_KEY]: { review: 'None' } },
      { [MODES_KEY]: { review: '' } },
      { [MODES_KEY]: { review: true } },
      { [MODES_KEY]: { review: ['none'] } },
      { [MODES_KEY]: { review: null } },
      { review: 'none' },
    ]) {
      expect(explicitReview(metadata), JSON.stringify(metadata)).toBeUndefined();
    }
  });

  it('what counts is the named mode, else the default, whichever the default is', () => {
    expect(reviewOf(undefined, 'perTask')).toBe('perTask');
    expect(reviewOf(undefined, 'none')).toBe('none');
    expect(reviewOf({ [MODES_KEY]: { review: 'perChange' } }, 'none')).toBe('perChange');
    expect(reviewOf({ [MODES_KEY]: { review: 'perFile' } }, 'none')).toBe('none');
    expect(reviewOf(NONE, 'perTask')).toBe('none');
    expect(reviewOf(PER_TASK, 'none')).toBe('perTask');
    expect(reviewOf(NONE, 'perChange')).toBe('none');
  });

  it('a default of "per change" counts as "per task" for a session without a mode of its own: only a switch writes the rules that hold its edits (over-mark, never under-mark; #360)', () => {
    for (const metadata of [
      undefined,
      {},
      { [MODES_KEY]: {} },
      { [MODES_KEY]: { review: 'perFile' } },
      { [MODES_KEY]: { approval: 'unattended' } },
    ]) {
      expect(reviewOf(metadata, 'perChange'), JSON.stringify(metadata)).toBe('perTask');
    }
    expect(reviewOf({ [MODES_KEY]: { review: 'perChange' } }, 'perChange')).toBe('perChange');
    expect(reviewOf(PER_TASK, 'perChange')).toBe('perTask');
  });

  it('writes the mode whole and keeps every other key: grants, the approval mode, other clients, 1,000 of them', () => {
    expect(withReview(undefined, 'none')).toEqual(NONE);
    expect(withReview({}, 'perTask')).toEqual(PER_TASK);
    expect(withReview({ [MODES_KEY]: 'broken' }, 'none')).toEqual(NONE);
    const full: Record<string, unknown> = {
      'vscodeExt.grants': [{ action: 'read', patterns: ['src/*'] }],
      [MODES_KEY]: { approval: 'unattended', review: 'perTask', future: { a: [1] } },
      'other.client': { nested: { deep: [1, 2, 3] } },
    };
    for (let index = 0; index < 1000; index++) full[`key${String(index)}`] = index;
    const changed = withReview(full, 'none');
    expect(changed).toEqual({
      ...full,
      [MODES_KEY]: { approval: 'unattended', review: 'none', future: { a: [1] } },
    });
    // The object it got stays as it was.
    expect(full[MODES_KEY]).toEqual({
      approval: 'unattended',
      review: 'perTask',
      future: { a: [1] },
    });
    // The approval writer keeps the review mode in turn: both keys live in one object.
    expect(withApproval(withReview({}, 'none'), 'unattended')).toEqual({
      [MODES_KEY]: { review: 'none', approval: 'unattended' },
    });
  });
});

/** A fake OpenCode: the metadata of each session, the reads and writes, gates to hold them. */
class FakeOpenCode {
  readonly metadata = new Map<string, Json | undefined>();
  readonly calls: string[] = [];
  readonly writes: { sessionID: string; metadata: Json }[] = [];
  readonly holds: ReturnType<typeof gate>[] = [];
  hold = false;
  /** The sessions whose write fails. */
  readonly failing = new Set<string>();
  connected = true;
  /** Called after a write: OpenCode's `session.metadata.updated`. */
  onWrite?: (sessionID: string, metadata: Json) => void;

  session(sessionID: string): Promise<Json | undefined> {
    this.calls.push(`GET ${sessionID}`);
    const metadata = this.metadata.get(sessionID);
    return Promise.resolve(
      metadata === undefined
        ? { id: sessionID }
        : { id: sessionID, metadata: structuredClone(metadata) },
    );
  }

  async updateSession(sessionID: string, body: UpdateSessionBody): Promise<void> {
    this.calls.push(`PATCH ${sessionID}`);
    if (this.hold) {
      const held = gate();
      this.holds.push(held);
      await held.promise;
    }
    if (this.failing.has(sessionID)) throw new OpenCodeError(500, 'UnknownError', 'boom', {});
    const metadata = body.metadata as Json;
    this.metadata.set(sessionID, metadata);
    this.writes.push({ sessionID, metadata });
    this.onWrite?.(sessionID, metadata);
  }
}

describe('ReviewModes', () => {
  let store: SessionStore;
  let opencode: FakeOpenCode;
  let modes: ReviewModes;
  let lines: string[];
  let defaultMode: ReviewMode;

  const session = (id: string, extra: Record<string, unknown> = {}): Json => ({
    id,
    time: { created: 1, updated: 1 },
    ...extra,
  });
  const snapshot = (sessions: Json[], active: Record<string, Json> = {}) =>
    store.applySnapshot({
      sessions,
      active,
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  const metadataEvent = (sessionID: string, metadata: Json) =>
    store.applyEvent(ev('session.metadata.updated', { sessionID, metadata }));
  /** `session.created` of a child: `metadata` is what its event carries (OpenCode's copy). */
  const created = (sessionID: string, parentID?: string, metadata?: Json) =>
    store.applyEvent(
      ev('session.created', {
        sessionID,
        ...(parentID === undefined ? {} : { parentID }),
        location: { directory: '/work' },
        ...(metadata === undefined ? {} : { metadata }),
      }),
    );
  const start = () => {
    modes = new ReviewModes({
      store,
      writer: new MetadataWriter(() => (opencode.connected ? opencode : undefined)),
      defaultMode: () => defaultMode,
      rules: NO_RULES,
      log: {
        debug: (message) => lines.push(`debug ${message}`),
        info: (message) => lines.push(`info ${message}`),
        warn: (message) => lines.push(`warn ${message}`),
      },
    });
  };
  /** A parent `ses_p` with `count` children `ses_c0`, `ses_c1`, ... all with `metadata`. */
  const tree = (count: number, metadata?: Json, parentMetadata: Json | undefined = metadata) => {
    const sessions = [session('ses_p', parentMetadata ? { metadata: parentMetadata } : {})];
    for (let index = 0; index < count; index++) {
      sessions.push(
        session(`ses_c${String(index)}`, {
          parentID: 'ses_p',
          ...(metadata ? { metadata } : {}),
        }),
      );
    }
    snapshot(sessions);
    for (const record of sessions) {
      opencode.metadata.set(String(record.id), record.metadata as Json | undefined);
    }
  };
  const written = () => opencode.writes.map((write) => write.sessionID);

  beforeEach(() => {
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    opencode = new FakeOpenCode();
    lines = [];
    defaultMode = 'perTask';
    opencode.onWrite = (sessionID, metadata) => metadataEvent(sessionID, metadata);
  });

  afterEach(() => modes.dispose());

  // SPEC-CHG-11 AC-3
  it('a new session, and one without the key, shows "per task" (AC-1); a session that says "none" shows it, after a reload too (AC-3)', () => {
    for (const metadata of [
      undefined,
      {},
      { other: 1 },
      { [MODES_KEY]: { approval: 'unattended' } },
    ]) {
      store = new SessionStore({ debug: () => undefined, warn: () => undefined });
      snapshot([session('ses_a', metadata === undefined ? {} : { metadata })]);
      start();
      expect(modes.mode('ses_a'), JSON.stringify(metadata)).toBe('perTask');
      modes.dispose();
    }
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    snapshot([session('ses_a', { metadata: NONE })]);
    start();
    expect(modes.mode('ses_a')).toBe('none');
    expect(opencode.calls).toEqual([]);
    // A reload: a new store and new modes read it again from the snapshot; nothing is written.
    modes.dispose();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    snapshot([session('ses_a', { metadata: NONE })]);
    start();
    expect(modes.mode('ses_a')).toBe('none');
    expect(opencode.calls).toEqual([]);
    // A session the store does not have is on the default.
    expect(modes.mode('ses_unknown')).toBe('perTask');
  });

  it('the default is the setting, read each time: "none" for sessions without a mode, which follow a change of it; a named mode stays', () => {
    snapshot([session('ses_a'), session('ses_b', { metadata: PER_TASK })]);
    start();
    defaultMode = 'none';
    expect(modes.mode('ses_a')).toBe('none');
    expect(modes.mode('ses_b')).toBe('perTask');
    defaultMode = 'perTask';
    expect(modes.mode('ses_a')).toBe('perTask');
    // The chat editors are told to draw again after a change of the setting.
    const told: string[] = [];
    const subscription = modes.onDidChange(() => told.push('changed'));
    modes.defaultChanged();
    modes.defaultChanged();
    subscription.dispose();
    modes.defaultChanged();
    expect(told).toEqual(['changed', 'changed']);
  });

  it('a default of "per change" shows "per task" for 0, 1 and 50 sessions without a mode of their own, and for one the store does not have; a session that says "per change" shows it (#360)', () => {
    defaultMode = 'perChange';
    for (const count of [0, 1, 50]) {
      store = new SessionStore({ debug: () => undefined, warn: () => undefined });
      const ids = Array.from({ length: count }, (_, i) => `ses_${String(i)}`);
      snapshot([
        ...ids.map((id) => session(id)),
        session('ses_named', { metadata: { [MODES_KEY]: { review: 'perChange' } } }),
      ]);
      start();
      for (const id of ids) expect(modes.mode(id), id).toBe('perTask');
      expect(modes.mode('ses_unknown')).toBe('perTask');
      expect(modes.mode('ses_named')).toBe('perChange');
      modes.dispose();
    }
    start();
    expect(opencode.calls).toEqual([]);
  });

  it('a value another client wrote or a later version knows ("perFile", junk) is the default, and is replaced by a switch', async () => {
    const odd = { [MODES_KEY]: { review: 'perFile', approval: 'unattended' }, 'other.client': 1 };
    snapshot([session('ses_a', { metadata: odd })]);
    opencode.metadata.set('ses_a', odd);
    start();
    expect(modes.mode('ses_a')).toBe('perTask');
    defaultMode = 'none';
    expect(modes.mode('ses_a')).toBe('none');
    const outcome = await modes.set('ses_a', 'perTask');
    expect(outcome).toEqual({ ok: true });
    // Written whole: the new review mode, the approval mode and the other client's key kept.
    expect(opencode.writes).toEqual([
      {
        sessionID: 'ses_a',
        metadata: {
          [MODES_KEY]: { review: 'perTask', approval: 'unattended' },
          'other.client': 1,
        },
      },
    ]);
    expect(modes.mode('ses_a')).toBe('perTask');
  });

  it('a switch reads the record right before it writes, so a key another writer put there meanwhile stays', async () => {
    snapshot([session('ses_a', { metadata: PER_TASK })]);
    // OpenCode has more than the store knows yet.
    opencode.metadata.set('ses_a', { ...PER_TASK, 'vscodeExt.grants': [{ action: 'read' }] });
    start();
    await modes.set('ses_a', 'none');
    expect(opencode.calls).toEqual(['GET ses_a', 'PATCH ses_a']);
    expect(opencode.metadata.get('ses_a')).toEqual({
      ...NONE,
      'vscodeExt.grants': [{ action: 'read' }],
    });
  });

  it('a switch writes the session, shows the mode once OpenCode has it, and writes nothing for a mode it already has', async () => {
    snapshot([session('ses_a')]);
    opencode.metadata.set('ses_a', undefined);
    start();
    opencode.hold = true;
    const switching = modes.set('ses_a', 'none');
    await flush();
    // The write is on its way: the picker still shows what OpenCode has; the switch wants "none".
    expect(modes.mode('ses_a')).toBe('perTask');
    expect(modes.intent('ses_a')).toBe('none');
    opencode.holds[0]?.open();
    expect(await switching).toEqual({ ok: true });
    expect(modes.mode('ses_a')).toBe('none');
    expect(modes.intent('ses_a')).toBe('none');
    // The same again: read, but not written.
    opencode.hold = false;
    opencode.calls.length = 0;
    await modes.set('ses_a', 'none');
    expect(opencode.calls).toEqual(['GET ses_a']);
    expect(lines.filter((line) => line.startsWith('info'))).toHaveLength(2);
    // No title, path or text goes to the log: the session ID and the mode only.
    expect(lines.join('\n')).not.toMatch(/\/work|title/);
  });

  describe('children (FR-CHG-17.2): 0, 1, n and very many', () => {
    it('0 children: only the session is written', async () => {
      tree(0, PER_TASK);
      start();
      expect(modes.targets('ses_p', 'none')).toEqual(['ses_p']);
      expect(await modes.set('ses_p', 'none')).toEqual({ ok: true });
      expect(written()).toEqual(['ses_p']);
    });

    it('1 child: the session first, then the child', async () => {
      tree(1, PER_TASK);
      start();
      expect(await modes.set('ses_p', 'none')).toEqual({ ok: true });
      expect(written()).toEqual(['ses_p', 'ses_c0']);
      expect(modes.mode('ses_c0')).toBe('none');
    });

    it('30 children: all of them, one after the other, the parent first; a switch back goes to all of them again', async () => {
      tree(30, PER_TASK);
      start();
      await modes.set('ses_p', 'none');
      expect(written()).toEqual([
        'ses_p',
        ...Array.from({ length: 30 }, (_, index) => `ses_c${String(index)}`),
      ]);
      expect(lines.some((line) => line.includes('with 30 subagent sessions'))).toBe(true);
      for (let index = 0; index < 30; index++) {
        expect(modes.mode(`ses_c${String(index)}`)).toBe('none');
      }
      opencode.writes.length = 0;
      await modes.set('ses_p', 'perTask');
      expect(written()).toHaveLength(31);
      expect(modes.mode('ses_c29')).toBe('perTask');
    });

    it('grandchildren too, parents before their children; a child that has the mode already is not written', async () => {
      snapshot([
        session('ses_p'),
        session('ses_c0', { parentID: 'ses_p', metadata: NONE }),
        session('ses_c1', { parentID: 'ses_p' }),
        session('ses_g0', { parentID: 'ses_c1' }),
        session('ses_h0', { parentID: 'ses_g0' }),
      ]);
      start();
      expect(modes.targets('ses_p', 'none')).toEqual(['ses_p', 'ses_c1', 'ses_g0', 'ses_h0']);
      await modes.set('ses_p', 'none');
      expect(written()).toEqual(['ses_p', 'ses_c1', 'ses_g0', 'ses_h0']);
    });

    it('1,000 children: every one is written once, and a second switch to the same mode writes none', async () => {
      tree(1000, PER_TASK);
      start();
      expect(await modes.set('ses_p', 'none')).toEqual({ ok: true });
      expect(opencode.writes).toHaveLength(1001);
      expect(new Set(written()).size).toBe(1001);
      // A long tree is said once in the log, with the number of sessions and nothing else.
      expect(lines.filter((line) => line.includes('one after the other'))).toEqual([
        'info Review mode switch of session ses_p writes 1001 sessions, one after the other',
      ]);
      opencode.calls.length = 0;
      await modes.set('ses_p', 'none');
      expect(opencode.calls).toEqual(['GET ses_p']);
    });

    it('a switch over 100 subagent sessions or fewer is not logged as long; 101 is', async () => {
      for (const [count, long] of [
        [0, false],
        [1, false],
        [100, false],
        [101, true],
      ] as const) {
        lines.length = 0;
        tree(count, PER_TASK);
        start();
        await modes.set('ses_p', 'none');
        expect(
          lines.some((line) => line.includes('one after the other')),
          String(count),
        ).toBe(long);
        modes.dispose();
      }
    });

    it('a child that fails does not stop the others; the outcome counts it with the first message', async () => {
      tree(3, PER_TASK);
      start();
      opencode.failing.add('ses_c1');
      expect(await modes.set('ses_p', 'none')).toEqual({ ok: false, error: 'boom', failed: 1 });
      expect(written()).toEqual(['ses_p', 'ses_c0', 'ses_c2']);
      expect(modes.mode('ses_c1')).toBe('perTask');
      expect(
        lines.some(
          (line) => line === 'warn Writing the review mode of session ses_c1 failed: UnknownError',
        ),
      ).toBe(true);
    });

    it('a session that fails writes no child, and shows the mode OpenCode has', async () => {
      tree(3, PER_TASK);
      start();
      opencode.failing.add('ses_p');
      expect(await modes.set('ses_p', 'none')).toEqual({ ok: false, error: 'boom', failed: 1 });
      expect(opencode.writes).toEqual([]);
      expect(modes.mode('ses_p')).toBe('perTask');
      expect(modes.intent('ses_p')).toBe('perTask');
    });

    it('a failure without a connection is reported, and nothing shows as set', async () => {
      tree(1, PER_TASK);
      start();
      opencode.connected = false;
      const outcome = await modes.set('ses_p', 'none');
      expect(outcome).toMatchObject({ ok: false, failed: 1, error: 'Not connected to OpenCode' });
      expect(modes.mode('ses_p')).toBe('perTask');
    });

    it('a child created while the switch is on its way gets the mode of the switch, also one whose copy says the old mode', async () => {
      tree(1, PER_TASK);
      start();
      opencode.hold = true;
      const switching = modes.set('ses_p', 'none');
      await flush();
      // OpenCode copied the old mode into the new child (its event carries the metadata).
      opencode.metadata.set('ses_new', PER_TASK);
      created('ses_new', 'ses_p', PER_TASK);
      expect(modes.intent('ses_new')).toBe('none');
      await flush();
      // Release every held write, also those that come after.
      opencode.hold = false;
      for (const held of opencode.holds) held.open();
      expect(await switching).toEqual({ ok: true });
      await flush();
      expect(opencode.metadata.get('ses_new')).toEqual(NONE);
      expect(opencode.metadata.get('ses_p')).toEqual(NONE);
      expect(opencode.metadata.get('ses_c0')).toEqual(NONE);
      expect(new Set(written())).toEqual(new Set(['ses_p', 'ses_c0', 'ses_new']));
    });

    it("a child created later gets its parent's mode: the copy of OpenCode is right and nothing is written; a child event without metadata is written", async () => {
      tree(0, NONE);
      start();
      created('ses_a', 'ses_p', NONE);
      await flush();
      expect(opencode.calls).toEqual([]);
      // An event that carries no metadata (a probe of OpenCode 2.4 shows it for forks).
      opencode.metadata.set('ses_b', undefined);
      created('ses_b', 'ses_p');
      await flush();
      expect(opencode.metadata.get('ses_b')).toEqual(NONE);
      // A grandchild takes it from its parent.
      opencode.metadata.set('ses_g', PER_TASK);
      created('ses_g', 'ses_b', PER_TASK);
      await flush();
      expect(opencode.metadata.get('ses_g')).toEqual(NONE);
      expect(written()).toEqual(['ses_b', 'ses_g']);
    });

    it('a parent without a mode of its own passes on nothing: its children are on the default too', async () => {
      tree(0);
      start();
      created('ses_a', 'ses_p');
      await flush();
      expect(opencode.calls).toEqual([]);
      defaultMode = 'none';
      expect(modes.mode('ses_a')).toBe('none');
    });

    it('a session without a parent (a new one, a fork) is left alone; so are the sessions of a resync', async () => {
      tree(1, NONE);
      start();
      created('ses_fork', undefined, PER_TASK);
      await flush();
      expect(opencode.calls).toEqual([]);
      // A resync: what is there is not new.
      snapshot([session('ses_p', { metadata: NONE }), session('ses_c9', { parentID: 'ses_p' })]);
      await flush();
      expect(opencode.calls).toEqual([]);
    });

    it('a child whose write fails is reported in the log only, and keeps what OpenCode has', async () => {
      tree(0, NONE);
      start();
      opencode.failing.add('ses_a');
      opencode.metadata.set('ses_a', PER_TASK);
      created('ses_a', 'ses_p', PER_TASK);
      await flush();
      expect(opencode.writes).toEqual([]);
      expect(modes.mode('ses_a')).toBe('perTask');
      expect(modes.intent('ses_a')).toBe('perTask');
      expect(
        lines.some((line) => line.startsWith('warn Writing the review mode of session ses_a')),
      ).toBe(true);
    });

    it('a child created while the write of its parent is on its way gives the mode back when that write fails: it keeps what it had', async () => {
      tree(1, PER_TASK);
      start();
      opencode.hold = true;
      const switching = modes.set('ses_p', 'none');
      await flush();
      // OpenCode copied the parent's mode into the new child; the child is written meanwhile.
      opencode.metadata.set('ses_new', PER_TASK);
      created('ses_new', 'ses_p', PER_TASK);
      await flush();
      expect(modes.intent('ses_new')).toBe('none');
      // The write of the parent fails, the one of the child goes through.
      opencode.failing.add('ses_p');
      opencode.hold = false;
      for (const held of opencode.holds) held.open();
      expect(await switching).toEqual({ ok: false, error: 'boom', failed: 1 });
      await flush();
      expect(opencode.metadata.get('ses_new')).toEqual(PER_TASK);
      expect(opencode.metadata.get('ses_p')).toEqual(PER_TASK);
      expect(opencode.metadata.get('ses_c0')).toEqual(PER_TASK);
      expect(modes.mode('ses_new')).toBe('perTask');
      expect(modes.intent('ses_new')).toBe('perTask');
    });

    it('a child that had no mode of its own gets none back, every other key kept', async () => {
      tree(0, PER_TASK);
      start();
      opencode.hold = true;
      const switching = modes.set('ses_p', 'none');
      await flush();
      opencode.metadata.set('ses_new', { 'other.client': { a: [1] } });
      created('ses_new', 'ses_p', { 'other.client': { a: [1] } });
      await flush();
      opencode.failing.add('ses_p');
      opencode.hold = false;
      for (const held of opencode.holds) held.open();
      await switching;
      await flush();
      expect(opencode.metadata.get('ses_new')).toEqual({ 'other.client': { a: [1] } });
      expect(explicitReview(store.session('ses_new')?.metadata)).toBeUndefined();
    });

    it("a child the user switched meanwhile keeps the user's choice when the parent's write fails", async () => {
      tree(0, PER_TASK);
      start();
      opencode.hold = true;
      const switching = modes.set('ses_p', 'none');
      await flush();
      opencode.metadata.set('ses_new', PER_TASK);
      created('ses_new', 'ses_p', PER_TASK);
      await flush();
      // The child itself is switched to "none" (its own switch: a newer one than its inheritance).
      const own = modes.set('ses_new', 'none');
      await flush();
      opencode.failing.add('ses_p');
      for (let round = 0; round < 10; round++) {
        opencode.hold = false;
        for (const held of opencode.holds) held.open();
        await flush();
      }
      await Promise.all([switching, own]);
      expect(opencode.metadata.get('ses_new')).toEqual(NONE);
      expect(modes.mode('ses_new')).toBe('none');
    });

    it('a parent whose write goes through leaves its new children as they are', async () => {
      tree(0, PER_TASK);
      start();
      opencode.hold = true;
      const switching = modes.set('ses_p', 'none');
      await flush();
      opencode.metadata.set('ses_new', PER_TASK);
      created('ses_new', 'ses_p', PER_TASK);
      await flush();
      opencode.hold = false;
      for (const held of opencode.holds) held.open();
      expect(await switching).toEqual({ ok: true });
      await flush();
      expect(opencode.metadata.get('ses_new')).toEqual(NONE);
    });

    it('#379: below a child of a failed switch, a chain to depth 10 and 0, 1, 5 and 50 grandchildren created while it lasts are given back too (SPEC-CHG-11)', async () => {
      for (const shape of ['chain', 0, 1, 5, 50] as const) {
        modes?.dispose();
        store = new SessionStore({ debug: () => undefined, warn: () => undefined });
        opencode = new FakeOpenCode();
        opencode.onWrite = (sessionID, metadata) => metadataEvent(sessionID, metadata);
        tree(0, PER_TASK);
        start();
        opencode.hold = true;
        const switching = modes.set('ses_p', 'none');
        await flush();
        opencode.metadata.set('ses_new', PER_TASK);
        created('ses_new', 'ses_p', PER_TASK);
        const below = Array.from(
          { length: shape === 'chain' ? 9 : shape },
          (_, i) => `ses_g${String(i)}`,
        );
        for (const [i, id] of below.entries()) {
          // OpenCode's copy of its parent, whose write is still held: "per task".
          opencode.metadata.set(id, PER_TASK);
          created(id, shape === 'chain' && i > 0 ? `ses_g${String(i - 1)}` : 'ses_new', PER_TASK);
        }
        await flush();
        for (const id of below) expect(modes.intent(id)).toBe('none');
        opencode.failing.add('ses_p');
        for (let round = 0; round < 10; round++) {
          opencode.hold = false;
          for (const held of opencode.holds) held.open();
          await flush();
        }
        expect((await switching).ok).toBe(false);
        await flush();
        for (const id of ['ses_new', ...below]) {
          // Written to the failed mode first, then given back (#382, n12): not merely left.
          expect(
            opencode.writes
              .filter((write) => write.sessionID === id)
              .map((write) => write.metadata),
            id,
          ).toEqual([NONE, PER_TASK]);
          expect(opencode.metadata.get(id)).toEqual(PER_TASK);
          expect(modes.mode(id)).toBe('perTask');
          expect(modes.intent(id)).toBe('perTask');
        }
      }
    });

    /**
     * Gate off (#382): a switch of the parent from "per task" to "none" whose write of the parent
     * fails, `n` children created while it is on its way (OpenCode copied "per task"), their own
     * writes of "none" landed. The parent's write and every later one are held.
     */
    const failedWithChildren = async (n: number) => {
      tree(0, PER_TASK);
      start();
      opencode.hold = true;
      const switching = modes.set('ses_p', 'none');
      await flush();
      const ids = Array.from({ length: n }, (_, i) => `ses_n${String(i)}`);
      for (const id of ids) {
        opencode.metadata.set(id, PER_TASK);
        created(id, 'ses_p', PER_TASK);
      }
      await flush();
      // The children's writes land; the parent's stays held.
      for (const held of opencode.holds.splice(1)) held.open();
      for (let round = 0; round < 20; round++) await flush();
      for (const id of ids) expect(opencode.metadata.get(id), id).toEqual(NONE);
      return { ids, switching };
    };
    /** Opens every held write, also those that come meanwhile, and holds no more. */
    const openAll = async () => {
      for (let round = 0; round < 20; round++) {
        opencode.hold = false;
        for (const held of opencode.holds.splice(0)) held.open();
        await flush();
      }
    };
    /** A fresh store, fake client and log, for a loop over cases. */
    const fresh = () => {
      modes?.dispose();
      store = new SessionStore({ debug: () => undefined, warn: () => undefined });
      opencode = new FakeOpenCode();
      opencode.onWrite = (sessionID, metadata) => metadataEvent(sessionID, metadata);
      lines = [];
    };

    /** Makes the next read or write of a session wait; `reached()`: whether it does. */
    const holdNext = (kind: 'GET' | 'PATCH', id: string) => {
      const { promise, open } = gate();
      let armed = true;
      let waiting = false;
      if (kind === 'GET') {
        const original = opencode.session.bind(opencode);
        opencode.session = async (sessionID: string) => {
          if (sessionID === id && armed) {
            armed = false;
            waiting = true;
            await promise;
          }
          return original(sessionID);
        };
      } else {
        const original = opencode.updateSession.bind(opencode);
        opencode.updateSession = async (sessionID: string, body: UpdateSessionBody) => {
          if (sessionID === id && armed) {
            armed = false;
            waiting = true;
            await promise;
          }
          return original(sessionID, body);
        };
      }
      return { open, reached: () => waiting };
    };

    it('#382 M1-r, review m-C: a retry of the failed switch while the give-back of the first or the last of 1, 5 and 50 children waits at its read or its write keeps every child in "none", also that one', async () => {
      for (const kind of ['GET', 'PATCH'] as const) {
        for (const which of ['first', 'last'] as const) {
          for (const n of [1, 5, 50]) {
            fresh();
            const { ids, switching } = await failedWithChildren(n);
            const waiting = which === 'first' ? ids[0]! : ids.at(-1)!;
            const hold = holdNext(kind, waiting);
            opencode.hold = false;
            opencode.failing.add('ses_p');
            opencode.holds.splice(0)[0]?.open();
            for (let round = 0; round < 50 && !hold.reached(); round++) await flush();
            expect(hold.reached(), `${kind} ${which} ${String(n)}`).toBe(true);
            opencode.failing.delete('ses_p');
            // The child whose give-back is on its way is a target; one still waiting has the mode,
            // but the give-back would take it away: a write either way.
            expect(modes.targets('ses_p', 'none')).toContain(waiting);
            if (which === 'first' && n > 1) expect(modes.needsWrite(ids[1]!, 'none')).toBe(true);
            const again = modes.set('ses_p', 'none');
            await flush();
            hold.open();
            expect(await again).toEqual({ ok: true });
            expect((await switching).ok).toBe(false);
            await flush();
            expect(opencode.metadata.get('ses_p')).toEqual(NONE);
            for (const id of ids) {
              expect(opencode.metadata.get(id), `${kind} ${which} ${String(n)} ${id}`).toEqual(
                NONE,
              );
              expect(modes.intent(id), id).toBe('none');
            }
          }
        }
      }
    });

    it('#382 review n-1: the mode a child already has, picked while the switch that gave it is on its way, is a write and holds: kept when that switch fails for the parent, the others given back; 1, 5 and 50 children, the first and the last picked', async () => {
      for (const fails of [false, true]) {
        for (const n of [1, 5, 50]) {
          fresh();
          tree(0, PER_TASK);
          start();
          opencode.hold = true;
          const switching = modes.set('ses_p', 'none');
          await flush();
          const ids = Array.from({ length: n }, (_, i) => `ses_n${String(i)}`);
          for (const id of ids) {
            opencode.metadata.set(id, PER_TASK);
            created(id, 'ses_p', PER_TASK);
          }
          await flush();
          const picked = [...new Set([ids[0]!, ids.at(-1)!])];
          for (const id of picked) expect(modes.needsWrite(id, 'none'), id).toBe(true);
          const own = picked.map((id) => modes.set(id, 'none'));
          await flush();
          if (fails) opencode.failing.add('ses_p');
          await openAll();
          expect((await switching).ok).toBe(!fails);
          for (const outcome of await Promise.all(own)) expect(outcome).toEqual({ ok: true });
          await flush();
          expect(opencode.metadata.get('ses_p')).toEqual(fails ? PER_TASK : NONE);
          for (const id of ids) {
            expect(opencode.metadata.get(id), id).toEqual(
              picked.includes(id) || !fails ? NONE : PER_TASK,
            );
          }
        }
      }
    });

    it('#382 n8: a newer switch that fails for the parent too, while the failed one still writes it, lets go of the 1, 5 and 50 children it took over: they get "per task" back', async () => {
      for (const newer of ['none', 'perTask'] as const) {
        for (const n of [1, 5, 50]) {
          fresh();
          const { ids, switching } = await failedWithChildren(n);
          // "none", a retry: it writes only the parent and takes over the children, which have its
          // mode. "per task" writes them too, but its read of the parent fails (the parent has
          // "per task", so its write would be none).
          if (newer === 'perTask') {
            const original = opencode.session.bind(opencode);
            opencode.session = (sessionID: string) =>
              sessionID === 'ses_p'
                ? Promise.reject(new OpenCodeError(500, 'UnknownError', 'boom', {}))
                : original(sessionID);
          }
          const again = modes.set('ses_p', newer);
          await flush();
          opencode.failing.add('ses_p');
          await openAll();
          expect((await again).ok, newer).toBe(false);
          expect((await switching).ok).toBe(false);
          expect(opencode.metadata.get('ses_p')).toEqual(PER_TASK);
          for (const id of ids)
            expect(opencode.metadata.get(id), `${newer} ${id}`).toEqual(PER_TASK);
        }
      }
    });

    it('#382 m4.1: below a child whose give-back fails, a chain to depth 10 and 1, 5 and 50 grandchildren keep the failed mode with it', async () => {
      for (const shape of ['chain', 1, 5, 50] as const) {
        fresh();
        tree(0, PER_TASK);
        start();
        opencode.hold = true;
        const switching = modes.set('ses_p', 'none');
        await flush();
        opencode.metadata.set('ses_new', PER_TASK);
        created('ses_new', 'ses_p', PER_TASK);
        const below = Array.from(
          { length: shape === 'chain' ? 9 : shape },
          (_, i) => `ses_g${String(i)}`,
        );
        for (const [i, id] of below.entries()) {
          opencode.metadata.set(id, PER_TASK);
          created(id, shape === 'chain' && i > 0 ? `ses_g${String(i - 1)}` : 'ses_new', PER_TASK);
        }
        await flush();
        // The children's writes of "none" land, the parent's fails; the child's give-back write
        // is held, and fails.
        opencode.failing.add('ses_p');
        for (const held of opencode.holds.splice(0)) held.open();
        for (let round = 0; round < 20 && opencode.holds.length === 0; round++) await flush();
        expect(opencode.holds).toHaveLength(1);
        opencode.failing.add('ses_new');
        await openAll();
        expect((await switching).ok).toBe(false);
        await flush();
        for (const id of ['ses_new', ...below]) {
          expect(opencode.metadata.get(id), id).toEqual(NONE);
          expect(modes.intent(id), id).toBe('none');
        }
        expect(lines).toContain(
          'debug The review mode of session ses_g0 stays: session ses_new was not given back',
        );
      }
    });

    it('#382 m4.1, review n-4: below a child whose record another window changed to no mode before its give-back, a chain to depth 10 and 1, 5 and 50 grandchildren keep the failed mode', async () => {
      for (const shape of ['chain', 1, 5, 50] as const) {
        fresh();
        tree(0, PER_TASK);
        start();
        opencode.hold = true;
        const switching = modes.set('ses_p', 'none');
        await flush();
        opencode.metadata.set('ses_new', PER_TASK);
        created('ses_new', 'ses_p', PER_TASK);
        const below = Array.from(
          { length: shape === 'chain' ? 9 : shape },
          (_, i) => `ses_g${String(i)}`,
        );
        for (const [i, id] of below.entries()) {
          opencode.metadata.set(id, PER_TASK);
          created(id, shape === 'chain' && i > 0 ? `ses_g${String(i - 1)}` : 'ses_new', PER_TASK);
        }
        await flush();
        // Every child's write of "none" lands; the parent's stays held.
        for (const held of opencode.holds.splice(1)) held.open();
        for (let round = 0; round < 20; round++) await flush();
        for (const id of ['ses_new', ...below]) expect(opencode.metadata.get(id), id).toEqual(NONE);
        // Another window writes the child's metadata without a mode.
        opencode.metadata.set('ses_new', { 'other.client': 1 });
        metadataEvent('ses_new', { 'other.client': 1 });
        opencode.failing.add('ses_p');
        await openAll();
        expect((await switching).ok).toBe(false);
        await flush();
        expect(opencode.metadata.get('ses_new')).toEqual({ 'other.client': 1 });
        for (const id of below) {
          expect(opencode.metadata.get(id), id).toEqual(NONE);
          expect(
            written().filter((each) => each === id),
            id,
          ).toEqual([id]);
        }
        expect(lines).toContain(
          'debug The review mode of session ses_g0 stays: session ses_new was not given back',
        );
      }
    });

    it("#379: a child created under the parent while the give-back runs takes the parent's mode, not the failed one: it is not written", async () => {
      tree(0, PER_TASK);
      start();
      opencode.hold = true;
      const switching = modes.set('ses_p', 'none');
      await flush();
      opencode.metadata.set('ses_new', PER_TASK);
      created('ses_new', 'ses_p', PER_TASK);
      await flush();
      // The parent's write fails; the child's give-back write is held (hold stays on).
      opencode.failing.add('ses_p');
      for (const held of opencode.holds.splice(0)) held.open();
      for (let round = 0; round < 20 && opencode.holds.length === 0; round++) await flush();
      expect(opencode.holds.length).toBeGreaterThan(0);
      opencode.metadata.set('ses_late', PER_TASK);
      created('ses_late', 'ses_p', PER_TASK);
      await flush();
      expect(modes.intent('ses_late')).toBe('perTask');
      for (let round = 0; round < 10; round++) {
        opencode.hold = false;
        for (const held of opencode.holds) held.open();
        await flush();
      }
      expect((await switching).ok).toBe(false);
      await flush();
      expect(written().filter((id) => id === 'ses_late')).toEqual([]);
      expect(opencode.metadata.get('ses_late')).toEqual(PER_TASK);
      expect(opencode.metadata.get('ses_new')).toEqual(PER_TASK);
    });

    it('a switch to the mode a session already has, of its own, writes nothing; one that follows the default has none, so its mode is written and stays when the setting changes', async () => {
      tree(0, PER_TASK);
      start();
      expect(modes.needsWrite('ses_p', 'perTask')).toBe(false);
      expect(modes.needsWrite('ses_p', 'none')).toBe(true);
      // No mode of its own: following the default "per task".
      snapshot([session('ses_f')]);
      opencode.metadata.set('ses_f', undefined);
      expect(modes.mode('ses_f')).toBe('perTask');
      expect(modes.needsWrite('ses_f', 'perTask')).toBe(true);
      expect(await modes.set('ses_f', 'perTask')).toEqual({ ok: true });
      expect(opencode.metadata.get('ses_f')).toEqual(PER_TASK);
      expect(modes.needsWrite('ses_f', 'perTask')).toBe(false);
      defaultMode = 'none';
      expect(modes.mode('ses_f')).toBe('perTask');
      // A switch in progress counts as the mode it is about to write.
      opencode.hold = true;
      const switching = modes.set('ses_f', 'none');
      await flush();
      expect(modes.needsWrite('ses_f', 'none')).toBe(false);
      expect(modes.needsWrite('ses_f', 'perTask')).toBe(true);
      opencode.hold = false;
      for (const held of opencode.holds) held.open();
      await switching;
    });

    it('a subagent session that differs makes a switch to the same mode of its parent a write', () => {
      snapshot([
        session('ses_p', { metadata: PER_TASK }),
        session('ses_c0', { parentID: 'ses_p', metadata: PER_TASK }),
        session('ses_c1', { parentID: 'ses_p', metadata: NONE }),
      ]);
      start();
      expect(modes.needsWrite('ses_p', 'perTask')).toBe(true);
      expect(modes.targets('ses_p', 'perTask')).toEqual(['ses_p', 'ses_c1']);
    });

    it('a second switch while the first is on its way takes over: every session ends in the last mode', async () => {
      tree(2, PER_TASK);
      start();
      opencode.hold = true;
      const first = modes.set('ses_p', 'none');
      await flush();
      const second = modes.set('ses_p', 'perTask');
      await flush();
      expect(modes.intent('ses_c0')).toBe('perTask');
      opencode.hold = false;
      for (const held of opencode.holds) held.open();
      await Promise.all([first, second]);
      await flush();
      for (const held of opencode.holds) held.open();
      await flush();
      for (const id of ['ses_p', 'ses_c0', 'ses_c1']) {
        expect(opencode.metadata.get(id), id).toEqual(PER_TASK);
        expect(modes.intent(id), id).toBe('perTask');
      }
    });
  });

  describe('beside the approval mode on one MetadataWriter (SPEC-CHG-11)', () => {
    /** Both modes of the extension, written through one writer, as `extension.ts` builds them. */
    const approvals: ApprovalModes[] = [];
    afterEach(() => {
      for (const approval of approvals.splice(0)) approval.dispose();
    });
    const both = () => {
      const writer = new MetadataWriter(() => (opencode.connected ? opencode : undefined));
      const log = { debug: () => undefined, info: () => undefined, warn: () => undefined };
      const approval = new ApprovalModes({ store, writer, log });
      modes = new ReviewModes({
        store,
        writer,
        defaultMode: () => defaultMode,
        log,
        rules: NO_RULES,
      });
      approvals.push(approval);
      return approval;
    };
    const OTHER = { 'other.client': { keep: [1, 2, 3] }, 'vscodeExt.grants': [{ action: 'read' }] };

    it('both keys survive when the two are set at the same time on one session, in either order, with the first write held', async () => {
      for (const order of ['approval first', 'review first'] as const) {
        snapshot([session('ses_a', { metadata: OTHER })]);
        opencode.metadata.set('ses_a', OTHER);
        opencode.writes.length = 0;
        const approval = both();
        opencode.hold = true;
        const switches =
          order === 'approval first'
            ? [approval.set('ses_a', 'unattended'), modes.set('ses_a', 'none')]
            : [modes.set('ses_a', 'none'), approval.set('ses_a', 'unattended')];
        await flush();
        // One write at a time: the second waits for the first, then reads what it wrote.
        expect(opencode.holds).toHaveLength(1);
        opencode.holds[0]?.open();
        await flush();
        opencode.hold = false;
        for (const held of opencode.holds) held.open();
        await Promise.all(switches);
        expect(opencode.metadata.get('ses_a'), order).toEqual({
          ...OTHER,
          [MODES_KEY]: { approval: 'unattended', review: 'none' },
        });
        opencode.holds.length = 0;
        modes.dispose();
      }
    });

    it('30 subagent sessions: both modes on every one of them, none lost', async () => {
      // A running child is what the approval mode widens: they all work.
      const children = Array.from({ length: 30 }, (_, index) => `ses_c${String(index)}`);
      snapshot(
        [
          session('ses_p', { metadata: OTHER }),
          ...children.map((id) => session(id, { parentID: 'ses_p', metadata: OTHER })),
        ],
        Object.fromEntries(children.map((id) => [id, { type: 'running' }])),
      );
      for (const id of ['ses_p', ...children]) opencode.metadata.set(id, OTHER);
      const approval = both();
      const [first, second] = await Promise.all([
        approval.set('ses_p', 'unattended'),
        modes.set('ses_p', 'none'),
      ]);
      expect(first).toEqual({ ok: true });
      expect(second).toEqual({ ok: true });
      for (let index = 0; index < 30; index++) {
        const metadata = opencode.metadata.get(`ses_c${String(index)}`) as Record<string, unknown>;
        expect(metadata[MODES_KEY], String(index)).toEqual({
          approval: 'unattended',
          review: 'none',
        });
        expect(metadata['other.client']).toEqual(OTHER['other.client']);
      }
    });
  });
});
