// SPEC-PERM-04, FR-PERM-05, -07: unattended mode answers every permission request of a session
// that runs unattended with `once`, one at a time, through the permission broker; never `always`,
// never a rule; questions wait; a switch back stops it at once; a request answered elsewhere gets
// no second reply and no error. A real session store, the real broker and modes, a fake client.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PermissionReplyBody, UpdateSessionBody } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { PermissionBroker } from '../../src/permissions/broker';
import { ApprovalModes, approvalOf, MetadataWriter, MODES_KEY } from '../../src/permissions/modes';
import { UnattendedResponder } from '../../src/permissions/unattended';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

const UNATTENDED = { [MODES_KEY]: { approval: 'unattended' } };

/** Lets queued microtasks and promise chains run. */
const flush = async (times = 3) => {
  for (let index = 0; index < times; index++)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A reply the fake client got, and how to end it. */
interface Sent {
  sessionID: string;
  requestID: string;
  body: PermissionReplyBody;
  resolve: () => void;
  reject: (error: unknown) => void;
}

describe('UnattendedResponder', () => {
  let store: SessionStore;
  let broker: PermissionBroker;
  let modes: ApprovalModes;
  let responder: UnattendedResponder;
  /** The opt-ins the modes saved last; undefined: those OpenCode has unattended at the start. */
  let optIns: Record<string, number> | undefined;
  let sent: Sent[];
  let connected: boolean;
  let lines: string[];
  /** The fake OpenCode answers each reply at once and sends its `permission.replied`. */
  let auto: boolean;
  /** A Stop or Restart is under way (SPEC-INST-08). */
  let stopping: boolean;
  const metadata = new Map<string, Json>();

  const session = (id: string, extra: Record<string, unknown> = {}): Json => ({
    id,
    time: { created: 1, updated: 1 },
    ...extra,
  });
  const request = (id: string, sessionID = 'ses_a'): Json => ({
    id,
    sessionID,
    action: 'shell',
    resources: [`secret-command ${id}`],
    save: ['secret-command *'],
    source: { type: 'tool', messageID: 'msg_1', id: `call_${id}` },
  });
  const ask = (id: string, sessionID = 'ses_a') =>
    store.applyEvent(ev('permission.asked', request(id, sessionID)));
  const replied = (id: string, reply: string, sessionID = 'ses_a') =>
    store.applyEvent(ev('permission.replied', { sessionID, requestID: id, reply }));
  const snapshot = (sessions: Json[], permissions: Json[] = [], forms: Json[] = []) =>
    store.applySnapshot({
      sessions,
      active: {},
      permissions,
      forms,
      messages: new Map(),
      inbox: new Map(),
    });
  const note = (id: string) => store.permissionNote('msg_1', `call_${id}`);
  const replies = () => sent.map((reply) => `${reply.requestID} ${reply.body.decision}`);

  const startAll = () => {
    const log = {
      debug: (message: string) => lines.push(`debug ${message}`),
      info: (message: string) => lines.push(`info ${message}`),
      warn: (message: string) => lines.push(`warn ${message}`),
    };
    broker = new PermissionBroker({
      store,
      client: () =>
        connected
          ? {
              replyPermission: (sessionID, requestID, body) =>
                new Promise<void>((resolve, reject) => {
                  const reply = { sessionID, requestID, body, resolve, reject };
                  sent.push(reply);
                  if (auto) {
                    resolve();
                    queueMicrotask(() => replied(requestID, body.decision, sessionID));
                  }
                }),
            }
          : undefined,
      log,
      t: format,
    });
    modes = new ApprovalModes({
      store,
      writer: new MetadataWriter(() => ({
        session: (id: string) => Promise.resolve({ id, metadata: metadata.get(id) ?? {} }),
        updateSession: (id: string, body: UpdateSessionBody) => {
          metadata.set(id, body.metadata as Json);
          store.applyEvent(
            ev('session.metadata.updated', { sessionID: id, metadata: body.metadata }),
          );
          return Promise.resolve();
        },
      })),
      log,
      // The sessions OpenCode has unattended were made so in this workspace (the local opt-in);
      // what the modes save is what a reloaded window loads.
      optIns: {
        load: () =>
          optIns ??
          store
            .sessions()
            .filter((each) => approvalOf(each.metadata) === 'unattended')
            .reduce<Record<string, number>>((all, each) => ({ ...all, [each.id]: 0 }), {}),
        save: (next) => {
          optIns = { ...next };
        },
      },
    });
    responder = new UnattendedResponder({ store, modes, broker, paused: () => stopping });
  };
  const stopAll = () => {
    responder.dispose();
    modes.dispose();
    broker.dispose();
  };

  beforeEach(() => {
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    sent = [];
    connected = true;
    lines = [];
    auto = true;
    stopping = false;
    metadata.clear();
    optIns = undefined;
  });

  afterEach(() => stopAll());

  it('AC-1: three requests of an unattended session are each answered `once`, one after the other; no rule, no `always`', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    startAll();
    auto = false;
    ask('per_1');
    ask('per_2');
    ask('per_3');
    await flush();
    // One at a time: the second waits for the first.
    expect(replies()).toEqual(['per_1 once']);
    for (let index = 0; index < 3; index++) {
      const reply = sent[index];
      reply?.resolve();
      replied(reply?.requestID ?? '', 'once');
      await flush();
    }
    expect(replies()).toEqual(['per_1 once', 'per_2 once', 'per_3 once']);
    expect(store.permissions()).toEqual([]);
    expect(['per_1', 'per_2', 'per_3'].map(note)).toEqual([
      'unattended',
      'unattended',
      'unattended',
    ]);
    expect(responder.busy).toBe(false);
  });

  it('logs the tool and the request ID of each automatic approval, never the target', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    startAll();
    ask('per_1');
    await flush();
    expect(lines).toContain(
      'info Approved permission request per_1 automatically (unattended): shell',
    );
    for (const line of lines) expect(line).not.toMatch(/secret/);
  });

  it('answers nothing in a session as configured, and no question (SPEC-PERM-07)', async () => {
    snapshot(
      [session('ses_a'), session('ses_u', { metadata: UNATTENDED })],
      [request('per_1')],
      [{ id: 'frm_1', sessionID: 'ses_u', title: 'Which branch?', fields: [] }],
    );
    startAll();
    ask('per_2');
    await flush();
    expect(sent).toEqual([]);
    expect(store.forms('ses_u')).toHaveLength(1);
    expect(store.permissions().map((each) => each.id)).toEqual(['per_1', 'per_2']);
  });

  it('a subagent of an unattended session: its requests are answered on its own route', async () => {
    snapshot([
      session('ses_a', { metadata: UNATTENDED }),
      session('ses_c', { parentID: 'ses_a', metadata: UNATTENDED }),
    ]);
    startAll();
    ask('per_1', 'ses_c');
    await flush();
    expect(sent.map((reply) => [reply.sessionID, reply.requestID, reply.body])).toEqual([
      ['ses_c', 'per_1', { decision: 'once' }],
    ]);
  });

  it('a switch to unattended approves the pending requests: 0, 1, 30 and 200, in the order they came, one at a time', async () => {
    for (const count of [0, 1, 30, 200]) {
      store = new SessionStore({ debug: () => undefined, warn: () => undefined });
      sent = [];
      metadata.clear();
      const pending = Array.from({ length: count }, (_, index) => request(`per_${String(index)}`));
      snapshot([session('ses_a')], pending);
      startAll();
      await flush();
      expect(sent, String(count)).toEqual([]);
      expect(modes.pendingAt('ses_a')).toBe(count);
      let most = 0;
      let open = 0;
      auto = false;
      const answer = (reply: Sent) => {
        open++;
        most = Math.max(most, open);
        queueMicrotask(() => {
          open--;
          reply.resolve();
          replied(reply.requestID, 'once');
        });
      };
      const seen = new Set<Sent>();
      const pump = async () => {
        for (let round = 0; round < count * 3 + 3; round++) {
          for (const reply of sent) {
            if (seen.has(reply)) continue;
            seen.add(reply);
            answer(reply);
          }
          await flush(1);
          if (store.permissions().length === 0 && !responder.busy) return;
        }
      };
      expect(await modes.set('ses_a', 'unattended')).toEqual({ ok: true });
      await pump();
      expect(replies(), String(count)).toEqual(pending.map((each) => `${String(each.id)} once`));
      expect(most, String(count)).toBeLessThanOrEqual(1);
      expect(store.permissions()).toEqual([]);
      stopAll();
    }
    startAll();
  });

  it('a burst while unattended: every request once, none twice', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    startAll();
    for (let index = 0; index < 50; index++) ask(`per_${String(index)}`);
    await flush(20);
    expect(replies()).toEqual(
      Array.from({ length: 50 }, (_, index) => `per_${String(index)} once`),
    );
    expect(new Set(sent.map((reply) => reply.requestID)).size).toBe(50);
  });

  it('a switch back in the middle of a burst stops the replies at once; the rest wait as cards, and later requests too', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    metadata.set('ses_a', UNATTENDED);
    startAll();
    auto = false;
    for (let index = 0; index < 5; index++) ask(`per_${String(index)}`);
    await flush();
    expect(replies()).toEqual(['per_0 once']);
    // Switched back while the first reply is on its way.
    const back = modes.set('ses_a', 'asConfigured');
    sent[0]?.resolve();
    replied('per_0', 'once');
    await back;
    await flush();
    ask('per_5');
    await flush();
    expect(replies()).toEqual(['per_0 once']);
    expect(store.permissions().map((each) => each.id)).toEqual([
      'per_1',
      'per_2',
      'per_3',
      'per_4',
      'per_5',
    ]);
  });

  it('a request answered elsewhere before its turn gets no reply; one answered while ours is on its way (404) gets no error and no second reply', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    startAll();
    auto = false;
    ask('per_1');
    ask('per_2');
    ask('per_3');
    await flush();
    expect(replies()).toEqual(['per_1 once']);
    // per_2 is answered in another client (the TUI) before its turn.
    replied('per_2', 'reject');
    // per_1 was answered elsewhere meanwhile: OpenCode no longer has it.
    sent[0]?.reject(new OpenCodeError(404, 'PermissionNotFoundError', 'not found', {}));
    await flush();
    expect(replies()).toEqual(['per_1 once', 'per_3 once']);
    expect(note('per_1')).toBe('answered-elsewhere');
    expect(note('per_2')).toBe('answered-elsewhere');
    expect(lines.filter((line) => line.startsWith('warn'))).toEqual([]);
    sent[1]?.resolve();
    replied('per_3', 'once');
    await flush();
    expect(note('per_3')).toBe('unattended');
    // The event of per_1 that comes late changes nothing.
    replied('per_1', 'reject');
    await flush();
    expect(sent).toHaveLength(2);
  });

  it("another client's answer that comes while ours is on its way keeps its note", async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    startAll();
    auto = false;
    ask('per_1');
    await flush();
    replied('per_1', 'reject');
    sent[0]?.resolve();
    await flush();
    expect(sent).toHaveLength(1);
    expect(note('per_1')).toBe('answered-elsewhere');
  });

  it('a card answered in this window meanwhile ("Allow once") is skipped, no double reply', async () => {
    snapshot([session('ses_a')], [request('per_1'), request('per_2')]);
    startAll();
    auto = false;
    // The user clicks Allow once on per_2 right before the switch.
    const click = broker.reply('ses_a', 'per_2', 'once');
    await modes.set('ses_a', 'unattended');
    await flush();
    expect(replies()).toEqual(['per_2 once', 'per_1 once']);
    for (const reply of sent) reply.resolve();
    await click;
    replied('per_2', 'once');
    replied('per_1', 'once');
    await flush();
    expect(sent).toHaveLength(2);
    expect(note('per_2')).toBeUndefined();
  });

  it('a reply OpenCode refuses leaves the card, tells the notifier, is not tried again until a resync, then once more', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    startAll();
    const told: string[] = [];
    responder.onDidRefuse((sessionID) => told.push(sessionID));
    auto = false;
    ask('per_1');
    await flush();
    sent[0]?.reject(new OpenCodeError(500, 'UnknownError', 'boom', {}));
    await flush();
    ask('per_2');
    await flush();
    expect(replies()).toEqual(['per_1 once', 'per_2 once']);
    expect(store.permission('per_1')?.id).toBe('per_1');
    expect(lines).toContain('warn Replying to a permission request failed: UnknownError');
    expect(responder.refused('per_1')).toBe(true);
    expect(responder.refused('per_2')).toBe(false);
    expect(told).toEqual(['ses_a']);
    sent[1]?.resolve();
    replied('per_2', 'once');
    // The resync after a reconnect: per_1 is still pending.
    snapshot([session('ses_a', { metadata: UNATTENDED })], [request('per_1')]);
    await flush();
    expect(replies()).toEqual(['per_1 once', 'per_2 once', 'per_1 once']);
    expect(responder.refused('per_1')).toBe(false);
  });

  it('without a connection nothing is sent; the resync after the reconnect approves what still waits', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    connected = false;
    startAll();
    ask('per_1');
    ask('per_2');
    await flush();
    expect(sent).toEqual([]);
    connected = true;
    snapshot([session('ses_a', { metadata: UNATTENDED })], [request('per_1'), request('per_2')]);
    await flush();
    expect(replies()).toEqual(['per_1 once', 'per_2 once']);
  });

  it('a window reload in the middle of a burst: the new window approves what is left, nothing twice', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    startAll();
    auto = false;
    for (let index = 0; index < 4; index++) ask(`per_${String(index)}`);
    await flush();
    sent[0]?.resolve();
    replied('per_0', 'once');
    await flush();
    expect(replies()).toEqual(['per_0 once', 'per_1 once']);
    // The window reloads while per_1 is on its way; OpenCode takes it.
    stopAll();
    sent[1]?.resolve();
    replied('per_1', 'once');
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    snapshot([session('ses_a', { metadata: UNATTENDED })], [request('per_2'), request('per_3')]);
    auto = true;
    startAll();
    await flush();
    expect(replies()).toEqual(['per_0 once', 'per_1 once', 'per_2 once', 'per_3 once']);
  });

  it('SPEC-INST-07: the requests of an unattended session interrupted by an instance end are withdrawn, never approved; the mode stays', async () => {
    snapshot([
      session('ses_a', { metadata: UNATTENDED }),
      session('ses_b', { metadata: UNATTENDED }),
    ]);
    startAll();
    auto = false;
    connected = false;
    ask('per_1');
    ask('per_2', 'ses_b');
    await flush();
    expect(sent).toEqual([]);
    // A new instance: its snapshot still lists the requests; the recovery marks both sessions
    // interrupted in the same batch, before any scan of the responder.
    connected = true;
    store.batch(() => {
      snapshot(
        [session('ses_a', { metadata: UNATTENDED }), session('ses_b', { metadata: UNATTENDED })],
        [request('per_1'), request('per_2', 'ses_b')],
      );
      store.markInterrupted(['ses_a', 'ses_b']);
    });
    await flush();
    expect(sent).toEqual([]);
    expect(store.permissions()).toEqual([]);
    // The mode is neither switched off nor written: still unattended after Continue.
    expect(modes.isUnattended('ses_a')).toBe(true);
    expect(metadata.size).toBe(0);
    // Continue starts a new turn; its first request is approved as before.
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    auto = true;
    ask('per_3');
    await flush();
    expect(replies()).toEqual(['per_3 once']);
  });

  it('SPEC-INST-08: a request that comes while a Stop or Restart is under way is not approved; the next resync goes on', async () => {
    snapshot([session('ses_a', { metadata: UNATTENDED })]);
    startAll();
    stopping = true;
    ask('per_1');
    ask('per_2');
    await flush();
    expect(sent).toEqual([]);
    expect(store.permissions().map((each) => each.id)).toEqual(['per_1', 'per_2']);
    // The process went on (the Stop failed): the resync approves what still waits.
    stopping = false;
    snapshot([session('ses_a', { metadata: UNATTENDED })], [request('per_2')]);
    await flush();
    expect(replies()).toEqual(['per_2 once']);
  });
});
