// SPEC-PERM-04, SPEC-CHG-11, FR-CHG-17: the approval mode of a session. Where it lives
// (`metadata["vscodeExt.modes"].approval`), how it is written (read-modify-write, every other key
// kept, one write per session at a time), which mode counts (unattended only once OpenCode has it,
// back to "as configured" at once and for good in this window), and the children (inherited on
// `session.created`, a switch of the parent goes to them). A real session store, a fake client.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateSessionBody } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import {
  ApprovalModes,
  approvalOf,
  type MetadataClient,
  type ModesDeps,
  MetadataWriter,
  MODES_KEY,
  NotConnectedError,
  TELL_INTERVAL_MS,
  withApproval,
} from '../../src/permissions/modes';
import { SessionStore } from '../../src/store/store';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

const UNATTENDED = { [MODES_KEY]: { approval: 'unattended' } };
const AS_CONFIGURED = { [MODES_KEY]: { approval: 'asConfigured' } };

/** Lets queued microtasks and promise chains run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A promise and the function that ends it. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe('approvalOf and withApproval', () => {
  it('reads "unattended" only from exactly that value: no metadata, an empty one or another value is "as configured"', () => {
    for (const metadata of [
      undefined,
      null,
      {},
      [],
      'unattended',
      { [MODES_KEY]: 'unattended' },
      { [MODES_KEY]: {} },
      { [MODES_KEY]: { approval: 'Unattended' } },
      { [MODES_KEY]: { approval: true } },
      { [MODES_KEY]: { review: 'unattended' } },
      { approval: 'unattended' },
      AS_CONFIGURED,
    ]) {
      expect(approvalOf(metadata), JSON.stringify(metadata)).toBe('asConfigured');
    }
    expect(approvalOf(UNATTENDED)).toBe('unattended');
    expect(approvalOf({ ...UNATTENDED, other: 1 })).toBe('unattended');
  });

  it('sets the mode and keeps every other key: grants, the review mode, other clients, many of them', () => {
    expect(withApproval(undefined, 'unattended')).toEqual(UNATTENDED);
    expect(withApproval({}, 'asConfigured')).toEqual(AS_CONFIGURED);
    expect(withApproval({ [MODES_KEY]: 'broken' }, 'unattended')).toEqual(UNATTENDED);
    const full: Record<string, unknown> = {
      'vscodeExt.grants': [{ action: 'read', patterns: ['src/*'] }],
      [MODES_KEY]: { review: 'perChange', approval: 'unattended' },
      'other.client': { nested: { deep: [1, 2, 3] } },
    };
    for (let index = 0; index < 1000; index++) full[`key${String(index)}`] = index;
    const changed = withApproval(full, 'asConfigured') as Record<string, unknown>;
    expect(changed).toEqual({
      ...full,
      [MODES_KEY]: { review: 'perChange', approval: 'asConfigured' },
    });
    // The object it got stays as it was.
    expect(full[MODES_KEY]).toEqual({ review: 'perChange', approval: 'unattended' });
  });
});

/** A fake OpenCode: the metadata of each session, the reads and writes, gates to hold them. */
class FakeOpenCode implements MetadataClient {
  readonly metadata = new Map<string, Json | undefined>();
  readonly calls: string[] = [];
  readonly writes: { sessionID: string; metadata: Json }[] = [];
  /** Holds the next writes until opened. */
  readonly holds: ReturnType<typeof gate>[] = [];
  hold = false;
  /** The error of the next writes. */
  failWith: Error | undefined;
  /** Called after a write: OpenCode's `session.metadata.updated`. */
  onWrite?: (sessionID: string, metadata: Json) => void;

  session(sessionID: string): Promise<Json | undefined> {
    this.calls.push(`GET ${sessionID}`);
    if (!this.metadata.has(sessionID)) return Promise.resolve({ id: sessionID });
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
    if (this.failWith !== undefined) throw this.failWith;
    const metadata = body.metadata as Json;
    this.metadata.set(sessionID, metadata);
    this.writes.push({ sessionID, metadata });
    this.onWrite?.(sessionID, metadata);
  }
}

describe('MetadataWriter', () => {
  let opencode: FakeOpenCode;
  let connected: boolean;
  let writer: MetadataWriter;

  beforeEach(() => {
    opencode = new FakeOpenCode();
    connected = true;
    writer = new MetadataWriter(() => (connected ? opencode : undefined));
  });

  it('reads the record right before the write and writes the whole object, every other key kept', async () => {
    opencode.metadata.set('ses_a', {
      'vscodeExt.grants': [{ action: 'read' }],
      'other.client': true,
      [MODES_KEY]: { review: 'perChange' },
    });
    await writer.update('ses_a', (metadata) => withApproval(metadata, 'unattended'));
    expect(opencode.calls).toEqual(['GET ses_a', 'PATCH ses_a']);
    expect(opencode.writes).toEqual([
      {
        sessionID: 'ses_a',
        metadata: {
          'vscodeExt.grants': [{ action: 'read' }],
          'other.client': true,
          [MODES_KEY]: { review: 'perChange', approval: 'unattended' },
        },
      },
    ]);
  });

  it('starts from `{}` for a session without metadata (a new one), and writes nothing when the change says so', async () => {
    const seen: Json[] = [];
    await writer.update('ses_new', (metadata) => {
      seen.push(metadata);
      return withApproval(metadata, 'unattended');
    });
    opencode.metadata.set('ses_null', undefined);
    await writer.update('ses_null', (metadata) => {
      seen.push(metadata);
      return undefined;
    });
    expect(seen).toEqual([{}, {}]);
    expect(opencode.calls).toEqual(['GET ses_new', 'PATCH ses_new', 'GET ses_null']);
  });

  it('writes to one session one at a time: the next read waits for the write before it; other sessions do not wait', async () => {
    opencode.hold = true;
    const first = writer.update('ses_a', (metadata) => withApproval(metadata, 'unattended'));
    const second = writer.update('ses_a', (metadata) => ({ ...metadata, 'other.client': 1 }));
    const other = writer.update('ses_b', (metadata) => withApproval(metadata, 'unattended'));
    await flush();
    expect(opencode.calls).toEqual(['GET ses_a', 'GET ses_b', 'PATCH ses_a', 'PATCH ses_b']);
    opencode.holds[0]?.open();
    await first;
    await flush();
    // The second read sees the first write: both changes are in the object.
    expect(opencode.calls.slice(4)).toEqual(['GET ses_a', 'PATCH ses_a']);
    opencode.hold = false;
    for (const held of opencode.holds.slice(1)) held.open();
    await Promise.all([second, other]);
    expect(opencode.metadata.get('ses_a')).toEqual({ ...UNATTENDED, 'other.client': 1 });
  });

  it('a write that fails does not stop the next one; without a connection it fails at once', async () => {
    opencode.failWith = new OpenCodeError(500, 'UnknownError', 'boom', {});
    await expect(
      writer.update('ses_a', (metadata) => withApproval(metadata, 'unattended')),
    ).rejects.toThrow('boom');
    opencode.failWith = undefined;
    await writer.update('ses_a', (metadata) => withApproval(metadata, 'unattended'));
    expect(opencode.metadata.get('ses_a')).toEqual(UNATTENDED);
    connected = false;
    await expect(
      writer.update('ses_a', (metadata) => withApproval(metadata, 'asConfigured')),
    ).rejects.toBeInstanceOf(NotConnectedError);
    connected = true;
    await writer.update('ses_a', (metadata) => withApproval(metadata, 'asConfigured'));
    expect(opencode.metadata.get('ses_a')).toEqual(AS_CONFIGURED);
  });
});

describe('ApprovalModes', () => {
  let store: SessionStore;
  let opencode: FakeOpenCode;
  let modes: ApprovalModes;
  let lines: string[];
  /** OpenCode sends `session.metadata.updated` after a write, if set. */
  let echo: boolean;
  /** What the modes told of as made unattended elsewhere. */
  let widened: string[][];
  /** The time the modes see (ms). */
  let clock: number;
  /** The opt-ins of a workspace: these sessions were made unattended in it. */
  const optedIn = (...ids: string[]) => ({
    load: () => Object.fromEntries(ids.map((id) => [id, 0])),
    save: () => undefined,
  });
  /** A workspace state of opt-ins: what the modes saved is what a reload loads. */
  const workspace = (ids: string[] = []) => {
    let saved: Readonly<Record<string, number>> = Object.fromEntries(ids.map((id) => [id, 0]));
    return {
      load: () => saved,
      save: (next: Readonly<Record<string, number>>) => {
        saved = { ...next };
      },
      ids: () => Object.keys(saved).sort(),
      since: (id: string) => saved[id],
    };
  };

  const session = (id: string, extra: Record<string, unknown> = {}): Json => ({
    id,
    time: { created: 1, updated: 1 },
    ...extra,
  });
  const snapshot = (
    sessions: Json[],
    extra: { active?: Json; permissions?: Json[]; forms?: Json[] } = {},
  ) =>
    store.applySnapshot({
      sessions,
      active: extra.active ?? {},
      permissions: extra.permissions ?? [],
      forms: extra.forms ?? [],
      messages: new Map(),
      inbox: new Map(),
    });
  const ask = (id: string, sessionID: string) =>
    store.applyEvent(
      ev('permission.asked', {
        id,
        sessionID,
        action: 'shell',
        resources: [`secret-command ${id}`],
        save: ['secret-command *'],
      }),
    );
  const metadataEvent = (sessionID: string, metadata: Json) =>
    store.applyEvent(ev('session.metadata.updated', { sessionID, metadata }));
  const created = (sessionID: string, parentID: string, metadata?: Json) =>
    store.applyEvent(
      ev('session.created', {
        sessionID,
        parentID,
        location: { directory: '/work' },
        ...(metadata === undefined ? {} : { metadata }),
      }),
    );
  const start = (extra: Partial<ModesDeps> = {}) => {
    modes = new ApprovalModes({
      store,
      writer: new MetadataWriter(() => opencode),
      now: () => clock,
      ...extra,
      log: {
        debug: (message) => lines.push(`debug ${message}`),
        info: (message) => lines.push(`info ${message}`),
        warn: (message) => lines.push(`warn ${message}`),
      },
    });
    modes.onDidWidenElsewhere((ids) => widened.push([...ids]));
  };
  const flag = (id: string) => store.hasFlag(id, 'unattended');

  beforeEach(() => {
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    opencode = new FakeOpenCode();
    lines = [];
    echo = true;
    widened = [];
    clock = 1_000_000;
    opencode.onWrite = (sessionID, metadata) => {
      if (echo) metadataEvent(sessionID, metadata);
    };
  });

  afterEach(() => modes.dispose());

  it('a new session, and one without the key, runs as configured; one whose metadata says so runs unattended, after a reload too (FR-CHG-17.3)', async () => {
    for (const metadata of [undefined, {}, { other: 1 }, AS_CONFIGURED]) {
      store = new SessionStore({ debug: () => undefined, warn: () => undefined });
      snapshot([session('ses_a', metadata === undefined ? {} : { metadata })]);
      start();
      await flush();
      expect(modes.mode('ses_a'), JSON.stringify(metadata)).toBe('asConfigured');
      expect(flag('ses_a')).toBe(false);
      modes.dispose();
    }
    // A reload: a new store and new modes read the mode from the snapshot.
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    start({ optIns: optedIn('ses_a') });
    await flush();
    expect(modes.mode('ses_a')).toBe('unattended');
    expect(flag('ses_a')).toBe(true);
    expect(opencode.calls).toEqual([]);
  });

  it('unattended holds only once OpenCode has it: not while the write is on its way, not when it fails', async () => {
    snapshot([session('ses_a')]);
    start();
    opencode.hold = true;
    const switched = modes.set('ses_a', 'unattended');
    await flush();
    expect(modes.isUnattended('ses_a')).toBe(false);
    expect(flag('ses_a')).toBe(false);
    opencode.holds[0]?.open();
    expect(await switched).toEqual({ ok: true });
    await flush();
    expect(modes.isUnattended('ses_a')).toBe(true);
    expect(flag('ses_a')).toBe(true);
    expect(opencode.writes).toEqual([{ sessionID: 'ses_a', metadata: UNATTENDED }]);
    expect(lines).toContain('info Approval mode of session ses_a set to unattended');

    // A write that fails: the session stays as configured, the outcome says why.
    snapshot([session('ses_b')]);
    opencode.hold = false;
    opencode.failWith = new OpenCodeError(500, 'UnknownError', 'boom', {});
    expect(await modes.set('ses_b', 'unattended')).toEqual({ ok: false, error: 'boom', failed: 1 });
    await flush();
    expect(modes.isUnattended('ses_b')).toBe(false);
    expect(lines).toContain('warn Writing the approval mode of session ses_b failed: UnknownError');
  });

  it('back to "as configured" holds at once, before the write, and stays so in this window when the write fails, also after a resync that tries it again', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    start({ optIns: optedIn('ses_a') });
    await flush();
    expect(flag('ses_a')).toBe(true);
    opencode.metadata.set('ses_a', UNATTENDED);
    opencode.hold = true;
    const switched = modes.set('ses_a', 'asConfigured');
    // At once: no request is approved automatically from here on.
    expect(modes.isUnattended('ses_a')).toBe(false);
    await flush();
    expect(flag('ses_a')).toBe(false);
    opencode.failWith = new NotConnectedError();
    opencode.holds[0]?.open();
    expect(await switched).toMatchObject({ ok: false, failed: 1 });
    // The metadata still says unattended; this window keeps it as configured.
    expect(store.session('ses_a')?.metadata).toEqual(UNATTENDED);
    opencode.hold = false;
    expect(modes.isUnattended('ses_a')).toBe(false);
    // Another event or a resync that still says unattended changes nothing.
    metadataEvent('ses_a', { ...UNATTENDED, other: 1 });
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    await flush();
    expect(modes.isUnattended('ses_a')).toBe(false);
    expect(flag('ses_a')).toBe(false);
    // The resync tried the write again (it failed again: still not connected).
    expect(opencode.calls.filter((call) => call === 'PATCH ses_a')).toHaveLength(2);
    // The user switches to unattended again: what OpenCode says counts again.
    opencode.failWith = undefined;
    expect(await modes.set('ses_a', 'unattended')).toEqual({ ok: true });
    await flush();
    expect(modes.isUnattended('ses_a')).toBe(true);
    // Unattended was what OpenCode had: nothing was written.
    expect(opencode.writes).toEqual([]);
  });

  it('a switch back that OpenCode took: the metadata says so, the opt-in is gone, and a later unattended from another window does not count', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    opencode.metadata.set('ses_a', UNATTENDED);
    start({ optIns: optedIn('ses_a') });
    await flush();
    expect(modes.isUnattended('ses_a')).toBe(true);
    expect(await modes.set('ses_a', 'asConfigured')).toEqual({ ok: true });
    expect(store.session('ses_a')?.metadata).toEqual(AS_CONFIGURED);
    metadataEvent('ses_a', UNATTENDED);
    await flush();
    expect(modes.isUnattended('ses_a')).toBe(false);
    expect(flag('ses_a')).toBe(false);
    expect(widened).toEqual([['ses_a']]);
  });

  it('a switch goes to the children: to unattended those that run or wait (any depth, parents first), back every unattended one', async () => {
    snapshot(
      [
        session('ses_a'),
        session('ses_idle', { parentID: 'ses_a' }),
        session('ses_run', { parentID: 'ses_a' }),
        session('ses_wait', { parentID: 'ses_a' }),
        session('ses_deep', { parentID: 'ses_run' }),
        session('ses_other'),
      ],
      { active: { ses_run: { type: 'running' }, ses_deep: { type: 'running' } } },
    );
    ask('per_1', 'ses_wait');
    start();
    expect(modes.targets('ses_a', 'unattended')).toEqual([
      'ses_a',
      'ses_run',
      'ses_wait',
      'ses_deep',
    ]);
    expect(await modes.set('ses_a', 'unattended')).toEqual({ ok: true });
    expect(lines).toContain(
      'info Approval mode of session ses_a set to unattended with 3 subagent sessions',
    );
    expect(opencode.writes.map((write) => write.sessionID)).toEqual([
      'ses_a',
      'ses_run',
      'ses_wait',
      'ses_deep',
    ]);
    await flush();
    expect(['ses_a', 'ses_idle', 'ses_run', 'ses_wait', 'ses_deep', 'ses_other'].map(flag)).toEqual(
      [true, false, true, true, true, false],
    );
    // Back: every unattended one, also one that is idle now.
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_idle' }));
    metadataEvent('ses_idle', UNATTENDED);
    expect(modes.targets('ses_a', 'asConfigured')).toEqual([
      'ses_a',
      'ses_idle',
      'ses_run',
      'ses_wait',
      'ses_deep',
    ]);
    const back = modes.set('ses_a', 'asConfigured');
    for (const id of ['ses_a', 'ses_idle', 'ses_run', 'ses_wait', 'ses_deep']) {
      expect(modes.isUnattended(id), id).toBe(false);
    }
    expect(await back).toEqual({ ok: true });
  });

  it('one child that fails does not stop the others; the outcome counts the failures', async () => {
    snapshot(
      [
        session('ses_a'),
        session('ses_c1', { parentID: 'ses_a' }),
        session('ses_c2', { parentID: 'ses_a' }),
      ],
      { active: { ses_c1: { type: 'running' }, ses_c2: { type: 'running' } } },
    );
    start();
    const update = opencode.updateSession.bind(opencode);
    opencode.updateSession = (sessionID, body) =>
      sessionID === 'ses_c1'
        ? Promise.reject(new OpenCodeError(404, 'SessionNotFoundError', 'gone', {}))
        : update(sessionID, body);
    expect(await modes.set('ses_a', 'unattended')).toEqual({ ok: false, error: 'gone', failed: 1 });
    expect(opencode.writes.map((write) => write.sessionID)).toEqual(['ses_a', 'ses_c2']);
  });

  it('counts the pending requests a switch to unattended would approve: 0, 1, 30, 200, of the session and its children', () => {
    snapshot([session('ses_a'), session('ses_c', { parentID: 'ses_a' }), session('ses_b')]);
    start();
    expect(modes.pendingAt('ses_a')).toBe(0);
    ask('per_0', 'ses_a');
    expect(modes.pendingAt('ses_a')).toBe(1);
    for (let index = 1; index < 30; index++)
      ask(`per_${String(index)}`, index % 2 ? 'ses_c' : 'ses_a');
    // Another session's requests are not counted.
    ask('per_b', 'ses_b');
    expect(modes.pendingAt('ses_a')).toBe(30);
    for (let index = 30; index < 200; index++) ask(`per_${String(index)}`, 'ses_c');
    expect(modes.pendingAt('ses_a')).toBe(200);
    expect(modes.pendingAt('ses_b')).toBe(1);
  });

  it("a new child gets its parent's mode: copied by OpenCode (nothing to write), written when it differs", async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    start({ optIns: optedIn('ses_a') });
    // OpenCode copied the parent's metadata (OS-1): nothing to do.
    created('ses_c1', 'ses_a', UNATTENDED);
    await flush();
    expect(opencode.calls).toEqual([]);
    expect(flag('ses_c1')).toBe(true);
    // A child without it (created before the parent's write landed): it gets unattended.
    created('ses_c2', 'ses_a');
    await flush();
    expect(opencode.writes).toEqual([{ sessionID: 'ses_c2', metadata: UNATTENDED }]);
    expect(modes.isUnattended('ses_c2')).toBe(true);
    // A grandchild, of a child that is unattended.
    created('ses_g', 'ses_c2');
    await flush();
    expect(modes.isUnattended('ses_g')).toBe(true);
    // A root session inherits nothing.
    store.applyEvent(
      ev('session.created', { sessionID: 'ses_root', location: { directory: '/w' } }),
    );
    await flush();
    expect(modes.isUnattended('ses_root')).toBe(false);
    expect(opencode.writes.map((write) => write.sessionID)).toEqual(['ses_c2', 'ses_g']);
  });

  it('a child created while its parent switches back gets "as configured" at once, though OpenCode copied unattended', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    opencode.metadata.set('ses_a', UNATTENDED);
    start({ optIns: optedIn('ses_a') });
    opencode.hold = true;
    const back = modes.set('ses_a', 'asConfigured');
    created('ses_c', 'ses_a', UNATTENDED);
    opencode.metadata.set('ses_c', UNATTENDED);
    expect(modes.isUnattended('ses_c')).toBe(false);
    for (const held of opencode.holds) held.open();
    opencode.hold = false;
    await back;
    await flush();
    await flush();
    expect(modes.isUnattended('ses_c')).toBe(false);
    expect(opencode.metadata.get('ses_c')).toEqual(AS_CONFIGURED);
  });

  it('a child created while its parent goes unattended gets the mode on its way', async () => {
    snapshot([session('ses_a')]);
    start();
    opencode.hold = true;
    const switched = modes.set('ses_a', 'unattended');
    await flush();
    created('ses_c', 'ses_a');
    await flush();
    opencode.hold = false;
    for (const held of opencode.holds) held.open();
    await switched;
    await flush();
    expect(opencode.writes.map((write) => write.sessionID).sort()).toEqual(['ses_a', 'ses_c']);
    expect(modes.isUnattended('ses_c')).toBe(true);
  });

  it('many children at once: each gets the mode, one write each', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    start({ optIns: optedIn('ses_a') });
    for (let index = 0; index < 30; index++) created(`ses_c${String(index)}`, 'ses_a');
    await flush();
    await flush();
    expect(opencode.writes).toHaveLength(30);
    for (let index = 0; index < 30; index++) {
      expect(modes.isUnattended(`ses_c${String(index)}`)).toBe(true);
    }
  });

  it('a session that is gone gets no flag, and its narrowing is forgotten', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    start();
    await flush();
    echo = false;
    const back = modes.set('ses_a', 'asConfigured');
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_a' }));
    await back;
    await flush();
    expect(flag('ses_a')).toBe(false);
    expect(modes.mode('ses_a')).toBe('asConfigured');
  });

  /** Opens every held write, again and again, until the switches are done. */
  const release = async (...switches: Promise<unknown>[]) => {
    let done = false;
    void Promise.all(switches).then(() => {
      done = true;
    });
    for (let round = 0; !done && round < 1000; round++) {
      for (const held of opencode.holds.splice(0)) held.open();
      await flush();
    }
    expect(done).toBe(true);
  };
  /** What a reload would see: the modes of a new window on OpenCode's metadata. */
  const reloaded = (ids: string[], parents: Record<string, string> = {}) => {
    modes.dispose();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    snapshot(
      ids.map((id) =>
        session(id, {
          ...(parents[id] ? { parentID: parents[id] } : {}),
          ...(opencode.metadata.get(id) ? { metadata: opencode.metadata.get(id) } : {}),
        }),
      ),
    );
    start();
  };

  it('a switch back in the middle of a widening of 30 running children: every one ends as configured, the writes not started are dropped, after a reload too', async () => {
    const children = Array.from({ length: 30 }, (_, index) => `ses_c${String(index)}`);
    snapshot([session('ses_a'), ...children.map((id) => session(id, { parentID: 'ses_a' }))], {
      active: Object.fromEntries(children.map((id) => [id, { type: 'running' }])),
    });
    start();
    opencode.hold = true;
    const widening = modes.set('ses_a', 'unattended');
    // What the switch wants holds at once for the session and every child it goes to.
    expect(modes.intent('ses_a')).toBe('unattended');
    expect(modes.intent('ses_c29')).toBe('unattended');
    // OpenCode has unattended for the parent and the first child; the second child's is on its way.
    for (let landed = 0; landed < 2; landed++) {
      await flush();
      opencode.holds.splice(0).forEach((held) => held.open());
      await flush();
    }
    await flush();
    expect(modes.isUnattended('ses_a')).toBe(true);
    expect(modes.isUnattended('ses_c0')).toBe(true);
    expect(modes.isUnattended('ses_c1')).toBe(false);
    expect(opencode.holds).toHaveLength(1);
    // The switch back: every one of them, those about to be unattended too, at once.
    expect(modes.targets('ses_a', 'asConfigured')).toEqual(['ses_a', ...children]);
    const back = modes.set('ses_a', 'asConfigured');
    for (const id of ['ses_a', ...children]) {
      expect(modes.isUnattended(id), id).toBe(false);
      expect(modes.intent(id), id).toBe('asConfigured');
    }
    await release(widening, back);
    await flush();
    expect(await widening).toEqual({ ok: true });
    expect(await back).toEqual({ ok: true });
    for (const id of ['ses_a', ...children]) {
      expect(modes.isUnattended(id), id).toBe(false);
      expect(flag(id), id).toBe(false);
      expect(opencode.metadata.get(id), id).not.toEqual(UNATTENDED);
    }
    // Unattended reached OpenCode only for the writes that had started: the parent and two children.
    expect(
      opencode.writes
        .filter((write) => approvalOf(write.metadata) === 'unattended')
        .map((write) => write.sessionID),
    ).toEqual(['ses_a', 'ses_c0', 'ses_c1']);
    reloaded(['ses_a', ...children], Object.fromEntries(children.map((id) => [id, 'ses_a'])));
    await flush();
    for (const id of ['ses_a', ...children]) expect(modes.isUnattended(id), id).toBe(false);
  });

  it('a child created while its parent goes unattended, and the parent switched back before either write landed: the child ends as configured', async () => {
    snapshot([session('ses_a')]);
    start();
    opencode.hold = true;
    const widening = modes.set('ses_a', 'unattended');
    await flush();
    // OpenCode copied nothing yet: the child gets the mode on its way.
    created('ses_c', 'ses_a');
    await flush();
    // It waits for its parent's widening: nothing is wanted for it yet, it is not unattended.
    expect(modes.intent('ses_c')).toBe('asConfigured');
    expect(modes.targets('ses_a', 'asConfigured')).toEqual(['ses_a', 'ses_c']);
    const back = modes.set('ses_a', 'asConfigured');
    expect(modes.isUnattended('ses_c')).toBe(false);
    await release(widening, back);
    await flush();
    expect(modes.isUnattended('ses_a')).toBe(false);
    expect(modes.isUnattended('ses_c')).toBe(false);
    expect(opencode.metadata.get('ses_a')).not.toEqual(UNATTENDED);
    expect(opencode.metadata.get('ses_c')).not.toEqual(UNATTENDED);
    reloaded(['ses_a', 'ses_c'], { ses_c: 'ses_a' });
    await flush();
    expect(modes.isUnattended('ses_c')).toBe(false);
  });

  it('a failed switch back is kept in the workspace state: a reload keeps the session as configured and writes it again; once written it is dropped', async () => {
    let saved: readonly string[] = [];
    const persist = {
      load: () => saved,
      save: (ids: readonly string[]) => {
        saved = ids;
      },
    };
    snapshot([session('ses_a', { metadata: UNATTENDED }), session('ses_b')]);
    opencode.metadata.set('ses_a', UNATTENDED);
    start({ persist });
    await flush();
    opencode.failWith = new NotConnectedError();
    expect(await modes.set('ses_a', 'asConfigured')).toMatchObject({ ok: false, failed: 1 });
    expect(saved).toEqual(['ses_a']);
    // The reload, still offline: the snapshot says unattended, the window keeps it as configured.
    reloaded(['ses_a', 'ses_b']);
    modes.dispose();
    start({ persist });
    await flush();
    expect(modes.isUnattended('ses_a')).toBe(false);
    expect(flag('ses_a')).toBe(false);
    expect(saved).toEqual(['ses_a']);
    // Connected again: the resync writes it; OpenCode's event settles it.
    opencode.failWith = undefined;
    snapshot([session('ses_a', { metadata: UNATTENDED }), session('ses_b')]);
    await flush();
    await flush();
    expect(opencode.metadata.get('ses_a')).toEqual(AS_CONFIGURED);
    expect(modes.isUnattended('ses_a')).toBe(false);
    expect(saved).toEqual([]);
    // A narrowed session that is gone is dropped too; nothing saved when nothing changed.
    let saves = 0;
    const counting = {
      load: () => ['ses_gone'],
      save: () => {
        saves++;
      },
    };
    modes.dispose();
    start({ persist: counting });
    snapshot([session('ses_a', { metadata: AS_CONFIGURED })]);
    await flush();
    expect(saves).toBe(1);
    snapshot([session('ses_a', { metadata: AS_CONFIGURED })]);
    expect(saves).toBe(1);
  });

  it('a fork never starts unattended: OpenCode copies the metadata, the window writes "as configured"; offline it keeps the fork as configured until it can', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    opencode.metadata.set('ses_a', UNATTENDED);
    start({ optIns: optedIn('ses_a') });
    await flush();
    const fork = (id: string) => {
      // OpenCode 2.4 gives the fork the metadata of the session it forks; the event has none.
      opencode.metadata.set(id, UNATTENDED);
      store.applyEvent(
        ev('session.forked', {
          sessionID: id,
          parentID: 'ses_a',
          boundary: { type: 'through', messageID: 'msg_1' },
        }),
      );
    };
    fork('ses_f1');
    await flush();
    await flush();
    expect(opencode.metadata.get('ses_f1')).toEqual(AS_CONFIGURED);
    expect(modes.isUnattended('ses_f1')).toBe(false);
    // The session it was forked from keeps its mode.
    expect(modes.isUnattended('ses_a')).toBe(true);
    // Offline: the write fails; the resync's snapshot says unattended, the window keeps it as
    // configured and writes it again.
    opencode.failWith = new NotConnectedError();
    fork('ses_f2');
    await flush();
    await flush();
    snapshot([
      session('ses_a', { metadata: UNATTENDED }),
      session('ses_f1', { metadata: AS_CONFIGURED }),
      session('ses_f2', { metadata: UNATTENDED }),
    ]);
    await flush();
    expect(modes.isUnattended('ses_f2')).toBe(false);
    expect(flag('ses_f2')).toBe(false);
    opencode.failWith = undefined;
    snapshot([
      session('ses_a', { metadata: UNATTENDED }),
      session('ses_f1', { metadata: AS_CONFIGURED }),
      session('ses_f2', { metadata: UNATTENDED }),
    ]);
    await flush();
    await flush();
    expect(opencode.metadata.get('ses_f2')).toEqual(AS_CONFIGURED);
    expect(modes.isUnattended('ses_f2')).toBe(false);
    // A new session that OpenCode has as configured gets a read, no write.
    store.applyEvent(
      ev('session.created', { sessionID: 'ses_new', location: { directory: '/w' } }),
    );
    await flush();
    expect(opencode.calls).toContain('GET ses_new');
    expect(opencode.calls).not.toContain('PATCH ses_new');
  });

  describe('the local opt-in (owner decision on #81)', () => {
    it('unattended counts only with metadata unattended, the opt-in, and no switch back: the decision table', async () => {
      snapshot([
        session('ses_none'),
        session('ses_conf', { metadata: AS_CONFIGURED }),
        session('ses_conf_in', { metadata: AS_CONFIGURED }),
        session('ses_un', { metadata: UNATTENDED }),
        session('ses_un_in', { metadata: UNATTENDED }),
        session('ses_un_in_back', { metadata: UNATTENDED }),
      ]);
      opencode.hold = true;
      start({ optIns: optedIn('ses_conf_in', 'ses_un_in', 'ses_un_in_back') });
      void modes.set('ses_un_in_back', 'asConfigured');
      await flush();
      expect(
        ['ses_none', 'ses_conf', 'ses_conf_in', 'ses_un', 'ses_un_in', 'ses_un_in_back'].map(
          (id) => [id, modes.mode(id), flag(id)],
        ),
      ).toEqual([
        ['ses_none', 'asConfigured', false],
        ['ses_conf', 'asConfigured', false],
        ['ses_conf_in', 'asConfigured', false],
        ['ses_un', 'asConfigured', false],
        ['ses_un_in', 'unattended', true],
        ['ses_un_in_back', 'asConfigured', false],
      ]);
      // Only the one without the opt-in is told of; the picker's "current" for it is as configured.
      expect(widened).toEqual([['ses_un']]);
      expect(modes.intent('ses_un')).toBe('asConfigured');
      for (const held of opencode.holds) held.open();
    });

    it('no opt-ins: OpenCode saying unattended (another window, another client) is not honoured, told of once until the metadata says as configured again', async () => {
      snapshot([session('ses_a')]);
      start();
      await flush();
      expect(widened).toEqual([]);
      metadataEvent('ses_a', UNATTENDED);
      await flush();
      expect(modes.isUnattended('ses_a')).toBe(false);
      expect(flag('ses_a')).toBe(false);
      expect(widened).toEqual([['ses_a']]);
      // Another change of its metadata, a resync: not told again.
      metadataEvent('ses_a', { ...UNATTENDED, other: 1 });
      snapshot([session('ses_a', { metadata: UNATTENDED })]);
      await flush();
      expect(widened).toEqual([['ses_a']]);
      // As configured again, then unattended again from elsewhere within a minute: not yet.
      metadataEvent('ses_a', AS_CONFIGURED);
      await flush();
      metadataEvent('ses_a', UNATTENDED);
      await flush();
      expect(widened).toEqual([['ses_a']]);
      // A minute after the first warning: told again.
      clock += TELL_INTERVAL_MS;
      metadataEvent('ses_a', { ...UNATTENDED, other: 2 });
      await flush();
      expect(widened).toEqual([['ses_a'], ['ses_a']]);
      expect(modes.isUnattended('ses_a')).toBe(false);
      // The log names the session, nothing else.
      expect(lines.filter((line) => line.includes('outside this window'))).toEqual([
        'info Approval mode unattended set outside this window for 1 session(s), not honoured: ses_a',
        'info Approval mode unattended set outside this window for 1 session(s), not honoured: ses_a',
      ]);
    });

    it('a tree made unattended elsewhere is told of once, by its root; 200 roots at once in one call; none of them is honoured', async () => {
      const children = Array.from({ length: 30 }, (_, index) => `ses_c${String(index)}`);
      snapshot([
        session('ses_a', { metadata: UNATTENDED }),
        ...children.map((id) => session(id, { parentID: 'ses_a', metadata: UNATTENDED })),
      ]);
      start();
      await flush();
      expect(widened).toEqual([['ses_a']]);
      for (const id of ['ses_a', ...children]) expect(modes.isUnattended(id), id).toBe(false);
      // A child created under it: covered by its parent, no opt-in, nothing written.
      created('ses_new', 'ses_a', UNATTENDED);
      await flush();
      expect(widened).toEqual([['ses_a']]);
      expect(modes.isUnattended('ses_new')).toBe(false);
      expect(opencode.calls).toEqual([]);
      modes.dispose();
      widened = [];
      const roots = Array.from({ length: 200 }, (_, index) => `ses_r${String(index)}`);
      snapshot(roots.map((id) => session(id, { metadata: UNATTENDED })));
      start();
      await flush();
      expect(widened).toEqual([roots]);
    });

    it('a switch here opts in the session and the children it goes to, a child created later too; a switch back opts out; the opt-ins are saved and a reload keeps them', async () => {
      const optIns = workspace([]);
      snapshot(
        [
          session('ses_a'),
          session('ses_run', { parentID: 'ses_a' }),
          session('ses_idle', { parentID: 'ses_a' }),
        ],
        { active: { ses_run: { type: 'running' } } },
      );
      start({ optIns });
      expect(await modes.set('ses_a', 'unattended')).toEqual({ ok: true });
      await flush();
      expect(optIns.ids()).toEqual(['ses_a', 'ses_run']);
      expect(modes.isUnattended('ses_run')).toBe(true);
      // The idle child keeps its own mode (owner decision: fail-safe).
      expect(modes.isUnattended('ses_idle')).toBe(false);
      // A child created later, OpenCode copied the mode: opted in, nothing to write.
      opencode.metadata.set('ses_late', UNATTENDED);
      created('ses_late', 'ses_a', UNATTENDED);
      await flush();
      expect(modes.isUnattended('ses_late')).toBe(true);
      expect(optIns.ids()).toEqual(['ses_a', 'ses_late', 'ses_run']);
      expect(widened).toEqual([]);
      // A reload: the opt-ins come back, nothing is told of.
      reloaded(['ses_a', 'ses_run', 'ses_idle', 'ses_late'], {
        ses_run: 'ses_a',
        ses_idle: 'ses_a',
        ses_late: 'ses_a',
      });
      modes.dispose();
      start({ optIns });
      await flush();
      expect(['ses_a', 'ses_run', 'ses_late'].map((id) => modes.isUnattended(id))).toEqual([
        true,
        true,
        true,
      ]);
      expect(widened).toEqual([]);
      // Back: the opt-ins go.
      expect(await modes.set('ses_a', 'asConfigured')).toEqual({ ok: true });
      expect(optIns.ids()).toEqual([]);
    });

    it('opted in, then switched back elsewhere: as configured, the opt-in is dropped, a later unattended from elsewhere is told of, not honoured', async () => {
      const optIns = workspace(['ses_a']);
      snapshot([session('ses_a', { metadata: UNATTENDED })]);
      start({ optIns });
      await flush();
      expect(modes.isUnattended('ses_a')).toBe(true);
      metadataEvent('ses_a', AS_CONFIGURED);
      await flush();
      expect(modes.isUnattended('ses_a')).toBe(false);
      expect(optIns.ids()).toEqual([]);
      metadataEvent('ses_a', UNATTENDED);
      await flush();
      expect(modes.isUnattended('ses_a')).toBe(false);
      expect(widened).toEqual([['ses_a']]);
    });

    it('allowing a session made unattended elsewhere: the switch opts it in without a write; stale and deleted opt-ins are dropped', async () => {
      const optIns = workspace(['ses_gone', 'ses_b']);
      start({ optIns });
      snapshot([
        session('ses_a', { metadata: UNATTENDED }),
        session('ses_b', { metadata: UNATTENDED }),
      ]);
      opencode.metadata.set('ses_a', UNATTENDED);
      await flush();
      // The stale ID is gone after the snapshot; ses_b is honoured, ses_a is told of.
      expect(optIns.ids()).toEqual(['ses_b']);
      expect(widened).toEqual([['ses_a']]);
      expect(modes.intent('ses_a')).toBe('asConfigured');
      expect(await modes.set('ses_a', 'unattended')).toEqual({ ok: true });
      await flush();
      expect(modes.isUnattended('ses_a')).toBe(true);
      expect(opencode.writes).toEqual([]);
      expect(optIns.ids()).toEqual(['ses_a', 'ses_b']);
      store.applyEvent(ev('session.deleted', { sessionID: 'ses_b' }));
      await flush();
      expect(optIns.ids()).toEqual(['ses_a']);
    });

    it('a widening that fails takes the opt-in back: a later unattended from elsewhere is not honoured', async () => {
      snapshot([session('ses_a')]);
      start();
      opencode.failWith = new NotConnectedError();
      expect(await modes.set('ses_a', 'unattended')).toMatchObject({ ok: false });
      metadataEvent('ses_a', UNATTENDED);
      await flush();
      expect(modes.isUnattended('ses_a')).toBe(false);
      expect(widened).toEqual([['ses_a']]);
    });

    it('metadata that says unattended after a widening failed and was reported is not honoured: warned once, as probably from that switch; after a switch since, as from elsewhere', async () => {
      snapshot([session('ses_a'), session('ses_b')]);
      start();
      const afterError: string[][] = [];
      modes.onDidWidenElsewhere((ids) =>
        afterError.push(ids.filter((id) => modes.widenedAfterError(id))),
      );
      opencode.failWith = new OpenCodeError(504, 'Timeout', 'timed out', {});
      expect(await modes.set('ses_a', 'unattended')).toMatchObject({ ok: false });
      expect(await modes.set('ses_b', 'unattended')).toMatchObject({ ok: false });
      opencode.failWith = undefined;
      // The PATCH went through after all; its metadata comes after the failure was reported.
      metadataEvent('ses_a', UNATTENDED);
      await flush();
      expect(modes.isUnattended('ses_a')).toBe(false);
      expect(flag('ses_a')).toBe(false);
      expect(widened).toEqual([['ses_a']]);
      expect(afterError).toEqual([['ses_a']]);
      // Told once: another change of its metadata tells nothing.
      metadataEvent('ses_a', { ...UNATTENDED, other: 1 });
      await flush();
      expect(widened).toEqual([['ses_a']]);
      // A switch since: the late metadata is told of as from elsewhere.
      await modes.set('ses_b', 'asConfigured');
      metadataEvent('ses_b', UNATTENDED);
      await flush();
      expect(modes.isUnattended('ses_b')).toBe(false);
      expect(widened).toEqual([['ses_a'], ['ses_b']]);
      expect(afterError).toEqual([['ses_a'], []]);
    });

    it('the rate limit: a session toggled elsewhere within a minute is looked at again when the minute is over, by a timer', async () => {
      vi.useFakeTimers();
      try {
        snapshot([session('ses_a')]);
        start();
        const tick = () => vi.advanceTimersByTimeAsync(0);
        metadataEvent('ses_a', UNATTENDED);
        await tick();
        expect(widened).toEqual([['ses_a']]);
        clock += 10_000;
        metadataEvent('ses_a', AS_CONFIGURED);
        await tick();
        metadataEvent('ses_a', UNATTENDED);
        await tick();
        expect(widened).toEqual([['ses_a']]);
        // Nothing else happens; the timer looks again once the minute since the warning is over.
        clock += TELL_INTERVAL_MS - 10_000 - 1;
        await vi.advanceTimersByTimeAsync(TELL_INTERVAL_MS - 10_000 - 1);
        expect(widened).toEqual([['ses_a']]);
        clock += 1;
        await vi.advanceTimersByTimeAsync(1);
        expect(widened).toEqual([['ses_a'], ['ses_a']]);
        expect(modes.isUnattended('ses_a')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('failed widenings, generations and children that arrive (second review)', () => {
    it("a parent's write that fails late, with a child created meanwhile: the child waited, gets nothing, nothing is written for it", async () => {
      snapshot([session('ses_p')]);
      start();
      // The parent's PATCH is slow, then fails; the children's writes go through.
      const update = opencode.updateSession.bind(opencode);
      const slow = gate();
      opencode.updateSession = async (id, body) => {
        if (id !== 'ses_p') return update(id, body);
        await slow.promise;
        throw new OpenCodeError(504, 'Timeout', 'timed out', {});
      };
      const switched = modes.set('ses_p', 'unattended');
      await flush();
      created('ses_c', 'ses_p');
      // OpenCode's PATCH of the parent landed but its answer is lost: the child got a copy.
      created('ses_copy', 'ses_p', UNATTENDED);
      opencode.metadata.set('ses_copy', UNATTENDED);
      await flush();
      for (const id of ['ses_c', 'ses_copy']) {
        expect(modes.isUnattended(id), id).toBe(false);
        expect(modes.setElsewhere(id), id).toBe(false);
      }
      slow.open();
      expect(await switched).toEqual({ ok: false, error: 'timed out', failed: 1 });
      await flush();
      await flush();
      for (const id of ['ses_p', 'ses_c', 'ses_copy']) {
        expect(modes.isUnattended(id), id).toBe(false);
        expect(flag(id), id).toBe(false);
      }
      // Nothing written for the child that waited; the copy is written back.
      expect(opencode.writes.map((write) => write.sessionID)).toEqual(['ses_copy']);
      expect(opencode.metadata.get('ses_copy')).toEqual(AS_CONFIGURED);
      expect(widened).toEqual([]);
    });

    it('a child created while its parent widens gets unattended once the parent holds', async () => {
      snapshot([session('ses_p')]);
      start();
      opencode.hold = true;
      const switched = modes.set('ses_p', 'unattended');
      await flush();
      created('ses_c', 'ses_p');
      await flush();
      expect(modes.isUnattended('ses_c')).toBe(false);
      opencode.hold = false;
      opencode.holds.splice(0).forEach((held) => held.open());
      expect(await switched).toEqual({ ok: true });
      await flush();
      await flush();
      expect(modes.isUnattended('ses_p')).toBe(true);
      expect(modes.isUnattended('ses_c')).toBe(true);
      expect(opencode.metadata.get('ses_c')).toEqual(UNATTENDED);
    });

    it('a widening that fails for the root writes none of its 30 running children; all stay as configured', async () => {
      const children = Array.from({ length: 30 }, (_, index) => `ses_c${String(index)}`);
      snapshot([session('ses_p'), ...children.map((id) => session(id, { parentID: 'ses_p' }))], {
        active: Object.fromEntries(children.map((id) => [id, { type: 'running' }])),
      });
      start();
      opencode.failWith = new NotConnectedError();
      expect(await modes.set('ses_p', 'unattended')).toMatchObject({ ok: false, failed: 1 });
      await flush();
      expect(opencode.calls.filter((call) => call.startsWith('PATCH'))).toEqual(['PATCH ses_p']);
      for (const id of ['ses_p', ...children]) {
        expect(modes.isUnattended(id), id).toBe(false);
        expect(modes.intent(id), id).toBe('asConfigured');
      }
    });

    it('an older failed write does not undo a newer switch: unattended, as configured, unattended; the first fails last', async () => {
      snapshot([session('ses_a')]);
      start();
      opencode.hold = true;
      const w1 = modes.set('ses_a', 'unattended');
      await flush();
      const w2 = modes.set('ses_a', 'asConfigured');
      const w3 = modes.set('ses_a', 'unattended');
      expect(modes.intent('ses_a')).toBe('unattended');
      // W1's PATCH fails; W2 and W3 come after it in the queue.
      opencode.failWith = new OpenCodeError(500, 'UnknownError', 'boom', {});
      opencode.holds.splice(0).forEach((held) => held.open());
      await flush();
      opencode.failWith = undefined;
      opencode.hold = false;
      opencode.holds.splice(0).forEach((held) => held.open());
      expect(await w1).toMatchObject({ ok: false });
      await w2;
      expect(await w3).toEqual({ ok: true });
      await flush();
      expect(modes.isUnattended('ses_a')).toBe(true);
      expect(opencode.metadata.get('ses_a')).toEqual(UNATTENDED);
    });

    it('a child that a resync brings is adopted if created after its parent was opted in, with the copied mode; one created before and widened later elsewhere is not', async () => {
      const optIns = workspace();
      snapshot([session('ses_p', { metadata: UNATTENDED, time: { created: 1, updated: 1 } })]);
      opencode.metadata.set('ses_p', UNATTENDED);
      start({ optIns });
      clock = 5_000;
      expect(await modes.set('ses_p', 'unattended')).toEqual({ ok: true });
      await flush();
      expect(optIns.since('ses_p')).toBe(5_000);
      // The reload: the window was away while OpenCode made two children.
      reloaded(['ses_p']);
      modes.dispose();
      widened = [];
      start({ optIns });
      snapshot([
        session('ses_p', { metadata: UNATTENDED }),
        session('ses_new', {
          parentID: 'ses_p',
          metadata: UNATTENDED,
          time: { created: 6_000, updated: 6_000 },
        }),
        session('ses_old', {
          parentID: 'ses_p',
          metadata: UNATTENDED,
          time: { created: 4_000, updated: 7_000 },
        }),
        session('ses_back', {
          parentID: 'ses_p',
          metadata: AS_CONFIGURED,
          time: { created: 6_000, updated: 6_000 },
        }),
      ]);
      await flush();
      expect(
        ['ses_p', 'ses_new', 'ses_old', 'ses_back'].map((id) => modes.isUnattended(id)),
      ).toEqual([true, true, false, false]);
      expect(widened).toEqual([['ses_old']]);
      expect(opencode.writes.map((write) => write.sessionID)).toEqual([]);
    });

    it('a PATCH whose answer fails after OpenCode had it (the metadata came while it was on its way) holds: opted in, ok, nobody told', async () => {
      snapshot([session('ses_a')]);
      start();
      const update = opencode.updateSession.bind(opencode);
      opencode.updateSession = async (id, body) => {
        await update(id, body);
        throw new OpenCodeError(504, 'Timeout', 'timed out', {});
      };
      expect(await modes.set('ses_a', 'unattended')).toEqual({ ok: true });
      await flush();
      expect(modes.isUnattended('ses_a')).toBe(true);
      expect(widened).toEqual([]);
    });

    it('a switch back reports once its narrowing is saved in the workspace state', async () => {
      const held = gate();
      const saves: string[][] = [];
      snapshot([session('ses_a', { metadata: UNATTENDED })]);
      opencode.metadata.set('ses_a', UNATTENDED);
      start({
        optIns: optedIn('ses_a'),
        persist: {
          load: () => [],
          save: async (ids) => {
            saves.push([...ids]);
            await held.promise;
          },
        },
      });
      let done = false;
      void modes.set('ses_a', 'asConfigured').then(() => {
        done = true;
      });
      await flush();
      await flush();
      expect(opencode.metadata.get('ses_a')).toEqual(AS_CONFIGURED);
      expect(done).toBe(false);
      held.open();
      await flush();
      expect(done).toBe(true);
      expect(saves[0]).toEqual(['ses_a']);
    });
  });
  it('logs the session IDs and the mode only', async () => {
    snapshot([session('ses_a', { title: 'secret title' })]);
    start();
    ask('per_1', 'ses_a');
    await modes.set('ses_a', 'unattended');
    for (const line of lines) expect(line).not.toMatch(/secret/);
  });
});
