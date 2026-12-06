// SPEC-PERM-02, -03, -08, SPEC-SUB-03: the permission broker with a real session store and a fake
// client: what it answers and on which route, what it refuses, and which note a tool call keeps
// when its request went without an answer from this window.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PermissionReplyBody } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { viewMessages } from '../../src/chat/view';
import {
  canSave,
  groupKeyOf,
  groupsOf,
  PermissionBroker,
  REMEMBERED,
  sameGroup,
  stepOf,
} from '../../src/permissions/broker';
import { parsePermission, type PermissionRequest } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

const request = (id: string, data: Record<string, unknown> = {}): Json => ({
  id,
  sessionID: 'ses_a',
  action: 'shell',
  resources: [`secret-command ${id}`],
  save: [`secret-command *`],
  source: { type: 'tool', messageID: 'msg_1', id: `call_${id}` },
  ...data,
});

const parsed = (raw: Json): PermissionRequest => {
  const result = parsePermission(raw);
  if (!result) throw new Error('not a request');
  return result;
};

/** A reply the fake client got, and how to end it. */
interface Sent {
  sessionID: string;
  requestID: string;
  body: PermissionReplyBody;
  resolve: () => void;
  reject: (error: unknown) => void;
}

describe('canSave and stepOf', () => {
  it('offers "Save for this project" for narrow patterns only: never for edits, `*` or none (decisions 4, 17)', () => {
    expect(canSave(parsed(request('a', { save: ['npm test *'] })))).toBe(true);
    expect(canSave(parsed(request('a', { save: ['echo *', 'ls *'] })))).toBe(true);
    expect(canSave(parsed(request('a', { action: 'read', save: ['*'] })))).toBe(false);
    expect(canSave(parsed(request('a', { save: ['git *', '*'] })))).toBe(false);
    // Wildcards and blanks only allow everything too.
    for (const save of [['* *'], ['**'], ['?*'], [' '], ['']]) {
      expect(canSave(parsed(request('a', { save }))), JSON.stringify(save)).toBe(false);
    }
    expect(canSave(parsed(request('a', { save: ['?s *'] })))).toBe(true);
    expect(canSave(parsed(request('a', { action: 'edit', save: ['a.ts'] })))).toBe(false);
    expect(canSave(parsed(request('a', { save: [] })))).toBe(false);
    expect(canSave(parsed(request('a', { save: undefined })))).toBe(false);
  });

  it('a step is the pending requests of one session and one assistant message', () => {
    const a = parsed(request('a'));
    const b = parsed(request('b'));
    const other = parsed(request('c', { sessionID: 'ses_b' }));
    const later = parsed(request('d', { source: { type: 'tool', messageID: 'msg_2', id: 'x' } }));
    const loose = parsed(request('e', { source: undefined }));
    const all = [a, b, other, later, loose];
    expect(stepOf(all, a).map((r) => r.id)).toEqual(['a', 'b']);
    expect(stepOf(all, later).map((r) => r.id)).toEqual(['d']);
    expect(stepOf(all, loose).map((r) => r.id)).toEqual(['e']);
  });

  it('#98: a card is the requests of one session, step and action, in the order of their first request; at most 1000', () => {
    const cards = (requests: PermissionRequest[]) =>
      groupsOf(requests).map((group) => group.map((r) => r.id));
    // 0 and 1.
    expect(groupsOf([])).toEqual([]);
    expect(cards([parsed(request('a'))])).toEqual([['a']]);
    // n, mixed: another action, another step, a subagent's session, no step at all.
    const mixed = [
      parsed(request('a', { action: 'read' })),
      parsed(request('b')),
      parsed(request('c', { action: 'read' })),
      parsed(request('d', { source: { type: 'tool', messageID: 'msg_2', id: 'x' } })),
      parsed(request('e', { sessionID: 'ses_c' })),
      parsed(request('f', { source: undefined })),
      parsed(request('g', { source: undefined })),
      parsed(request('h', { action: 'read' })),
    ];
    expect(cards(mixed)).toEqual([['a', 'c', 'h'], ['b'], ['d'], ['e'], ['f'], ['g']]);
    expect(groupKeyOf(mixed[0] as PermissionRequest)).toBe(
      groupKeyOf(mixed[2] as PermissionRequest),
    );
    expect(groupKeyOf(mixed[5] as PermissionRequest)).toBeUndefined();
    expect(sameGroup(mixed[0] as PermissionRequest, mixed[7] as PermissionRequest)).toBe(true);
    expect(sameGroup(mixed[0] as PermissionRequest, mixed[1] as PermissionRequest)).toBe(false);
    expect(sameGroup(mixed[5] as PermissionRequest, mixed[6] as PermissionRequest)).toBe(false);
    expect(sameGroup(mixed[5] as PermissionRequest, mixed[5] as PermissionRequest)).toBe(true);
    // Very large: 1001 requests of one step are a card of 1000 and one of 1.
    const many = Array.from({ length: 1001 }, (_, index) => parsed(request(`r${String(index)}`)));
    expect(groupsOf(many).map((group) => group.length)).toEqual([1000, 1]);
    expect(groupsOf(many)[1]?.[0]?.id).toBe('r1000');
  });
});

describe('PermissionBroker', () => {
  let store: SessionStore;
  let broker: PermissionBroker;
  let sent: Sent[];
  let connected: boolean;
  let lines: string[];
  /** Ends each reply as it is sent, if set (the fake client answers at once). */
  let respond: ((reply: Sent) => void) | undefined;

  const note = (id: string) => store.permissionNote('msg_1', `call_${id}`);
  const replied = (id: string, reply: string, sessionID = 'ses_a') =>
    store.applyEvent(ev('permission.replied', { sessionID, requestID: id, reply }));
  /** The steps that have a tool call so far: `session.step.started` once each. */
  let steps: Set<string>;
  /**
   * Asks. A shell request of `ses_a` (whose messages the store keeps) gets its tool call first,
   * its command its resources joined by ` && `: OpenCode asks about all of it, so Save stays
   * offered (#138). `call: false` leaves the tool call out; `input` is its input instead.
   */
  const ask = (
    id: string,
    data: Record<string, unknown> = {},
    { call = true, input }: { call?: boolean; input?: Json } = {},
  ) => {
    const raw = request(id, data);
    const asked = parsePermission(raw);
    if (call && asked?.action === 'shell' && asked.source && asked.sessionID === 'ses_a') {
      const { messageID, toolID } = asked.source;
      const base = { sessionID: asked.sessionID, assistantMessageID: messageID };
      if (!steps.has(messageID)) {
        steps.add(messageID);
        store.applyEvent(ev('session.step.started', { ...base, started: 5 }));
      }
      store.applyEvent(ev('session.tool.input.started', { ...base, id: toolID, name: 'shell' }));
      const command = asked.resources.join(' && ');
      store.applyEvent(
        ev('session.tool.called', { ...base, id: toolID, input: input ?? { command } }),
      );
    }
    store.applyEvent(ev('permission.asked', raw));
  };
  /** Lets the reply's promise go on after the fake client ended it. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    steps = new Set();
    store.registerOpenSessions(() => ['ses_a']);
    store.applySnapshot({
      sessions: [
        { id: 'ses_a', time: { created: 1, updated: 1 } },
        { id: 'ses_c', parentID: 'ses_a', time: { created: 2, updated: 2 } },
        { id: 'ses_b', time: { created: 3, updated: 3 } },
      ],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map([['ses_a', []]]),
      inbox: new Map(),
    });
    sent = [];
    connected = true;
    lines = [];
    respond = undefined;
    broker = new PermissionBroker({
      store,
      client: () =>
        connected
          ? {
              replyPermission: (sessionID, requestID, body) =>
                new Promise<void>((resolve, reject) => {
                  const reply = { sessionID, requestID, body, resolve, reject };
                  sent.push(reply);
                  respond?.(reply);
                }),
            }
          : undefined,
      log: {
        debug: (message) => lines.push(`debug ${message}`),
        info: (message) => lines.push(`info ${message}`),
        warn: (message) => lines.push(`warn ${message}`),
      },
      t: format,
    });
  });

  afterEach(() => broker.dispose());

  it("replies on the route of the session that asked, also a subagent's, and waits while it is on its way", async () => {
    ask('per_1', { sessionID: 'ses_c' });
    const changed: string[] = [];
    broker.onDidChangeReplying((id) => changed.push(id));
    const reply = broker.reply('ses_a', 'per_1', 'once');
    expect(broker.replying('per_1')).toBe(true);
    // A second click while the first is on its way sends nothing.
    expect(await broker.reply('ses_a', 'per_1', 'once')).toEqual({ ok: true });
    expect(sent.map(({ sessionID, requestID, body }) => ({ sessionID, requestID, body }))).toEqual([
      { sessionID: 'ses_c', requestID: 'per_1', body: { decision: 'once' } },
    ]);
    sent[0]?.resolve();
    expect(await reply).toEqual({ ok: true });
    // Answered: the card waits for the event, and a click meanwhile sends nothing (no 404).
    expect(broker.replying('per_1')).toBe(true);
    expect(await broker.reply('ses_a', 'per_1', 'reject')).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    replied('per_1', 'once', 'ses_c');
    expect(broker.replying('per_1')).toBe(false);
    expect(changed).toEqual(['per_1', 'per_1', 'per_1']);
    expect(store.permissions()).toEqual([]);
    expect(store.permissionNote('msg_1', 'call_per_1')).toBeUndefined();
  });

  it('ignores a request that is not pending in the tree of the chat editor', async () => {
    ask('per_b', { sessionID: 'ses_b' });
    ask('per_c', { sessionID: 'ses_c' });
    expect(broker.pendingIn('ses_a', 'per_b')).toBeUndefined();
    expect(broker.pendingIn('ses_a', 'per_c')?.id).toBe('per_c');
    // A child's chat editor does not answer its parent's requests.
    ask('per_a');
    expect(broker.pendingIn('ses_c', 'per_a')).toBeUndefined();
    expect(await broker.reply('ses_a', 'per_b', 'once')).toEqual({ ok: true });
    expect(await broker.reply('ses_a', 'per_unknown', 'once')).toEqual({ ok: true });
    expect(await broker.reply('ses_c', 'per_a', 'reject')).toEqual({ ok: true });
    expect(sent).toEqual([]);
  });

  it('refuses `always` where saving is not offered, a deny of a changed step, too long feedback, and no connection', async () => {
    ask('per_r', {
      action: 'read',
      save: ['*'],
      source: { type: 'tool', messageID: 'm', id: 'r' },
    });
    ask('per_e', {
      action: 'edit',
      save: ['a.ts'],
      source: { type: 'tool', messageID: 'm2', id: 'e' },
    });
    ask('per_1');
    ask('per_2');
    expect(await broker.reply('ses_a', 'per_r', 'always')).toEqual({
      ok: false,
      error: 'This request cannot be saved for the project.',
    });
    expect(await broker.reply('ses_a', 'per_e', 'always')).toMatchObject({ ok: false });
    // The confirmed requests must be exactly those of the step.
    for (const step of [
      undefined,
      ['per_1'],
      ['per_1', 'per_x'],
      ['per_1', 'per_1'],
      ['per_1', 'per_2', 'per_r'],
    ]) {
      expect(await broker.reply('ses_a', 'per_1', 'reject', step ? { step } : {})).toEqual({
        ok: false,
        error: 'The requests of this step changed. Check them and deny again.',
      });
    }
    expect(
      await broker.reply('ses_a', 'per_1', 'reject', {
        step: ['per_2', 'per_1'],
        message: 'x'.repeat(10_001),
      }),
    ).toEqual({ ok: false, error: 'The feedback is too long: 10000 characters at most.' });
    connected = false;
    expect(await broker.reply('ses_a', 'per_r', 'once')).toEqual({
      ok: false,
      error: 'Not connected to OpenCode. Answer again once it is connected.',
    });
    expect(sent).toEqual([]);
  });

  it('a deny with feedback sends it trimmed; without feedback (or blank) none; the cascade of its step gets no note', async () => {
    ask('per_1');
    ask('per_2');
    const deny = broker.reply('ses_a', 'per_1', 'reject', {
      step: ['per_1', 'per_2'],
      message: '  Use the other file.  ',
    });
    expect(sent[0]?.body).toEqual({ decision: 'reject', message: 'Use the other file.' });
    // OpenCode settles both, before its answer comes.
    replied('per_1', 'reject');
    replied('per_2', 'reject');
    sent[0]?.resolve();
    await deny;
    expect(note('per_1')).toBeUndefined();
    expect(note('per_2')).toBeUndefined();
    ask('per_3', { source: { type: 'tool', messageID: 'msg_3', id: 'c3' } });
    const blank = broker.reply('ses_a', 'per_3', 'reject', { message: ' \n ' });
    expect(sent[1]?.body).toEqual({ decision: 'reject' });
    sent[1]?.resolve();
    await blank;
    // Neither the target nor the feedback is logged.
    expect(lines.join('\n')).not.toMatch(/secret-command|other file/);
    expect(lines).toContain('debug Replied reject to permission request per_1');
  });

  describe('races (no wrong note, no second answer)', () => {
    it('answered here, then withdrawn before its event (a resync after a dropped stream): no note', async () => {
      ask('per_1');
      const once = broker.reply('ses_a', 'per_1', 'once');
      sent[0]?.resolve();
      await once;
      store.withdrawPermissions(['per_1'], []);
      expect(note('per_1')).toBeUndefined();
      expect(broker.replying('per_1')).toBe(false);
    });

    it('withdrawn while the answer is on its way, which then works: no note; which then fails: "Withdrawn"', async () => {
      ask('per_1');
      ask('per_2', { source: { type: 'tool', messageID: 'msg_2', id: 'call_per_2' } });
      const once = broker.reply('ses_a', 'per_1', 'once');
      const other = broker.reply('ses_a', 'per_2', 'once');
      store.withdrawPermissions(['per_1', 'per_2'], []);
      sent[0]?.resolve();
      sent[1]?.reject(new OpenCodeError(0, 'NetworkError', 'fetch failed', undefined));
      await once;
      await other;
      expect(note('per_1')).toBeUndefined();
      expect(store.permissionNote('msg_2', 'call_per_2')).toBe('withdrawn');
    });

    it("this window's deny of a step: the other requests wait while it is on its way, and none gets a note, also when withdrawn", async () => {
      ask('per_1');
      ask('per_2');
      ask('per_3');
      const changed: string[] = [];
      broker.onDidChangeReplying((id) => changed.push(id));
      const deny = broker.reply('ses_a', 'per_1', 'reject', {
        step: ['per_1', 'per_2', 'per_3'],
      });
      expect(['per_1', 'per_2', 'per_3'].map((id) => broker.replying(id))).toEqual([
        true,
        true,
        true,
      ]);
      expect(changed).toEqual(['per_1', 'per_2', 'per_3']);
      // A click on another card of the step meanwhile sends nothing.
      expect(await broker.reply('ses_a', 'per_2', 'once')).toEqual({ ok: true });
      expect(sent).toHaveLength(1);
      replied('per_1', 'reject');
      replied('per_2', 'reject');
      sent[0]?.resolve();
      await deny;
      // per_3's event is lost; a resync withdraws it.
      store.withdrawPermissions(['per_3'], []);
      expect(['per_1', 'per_2', 'per_3'].map(note)).toEqual([undefined, undefined, undefined]);
      expect(['per_1', 'per_2', 'per_3'].map((id) => broker.replying(id))).toEqual([
        false,
        false,
        false,
      ]);
    });

    it('a deny that fails releases the other requests of its step: answered elsewhere later, they get the note', async () => {
      ask('per_1');
      ask('per_2');
      const deny = broker.reply('ses_a', 'per_1', 'reject', { step: ['per_1', 'per_2'] });
      sent[0]?.reject(new OpenCodeError(0, 'NetworkError', 'fetch failed', undefined));
      expect(await deny).toMatchObject({ ok: false });
      expect(broker.replying('per_2')).toBe(false);
      replied('per_2', 'once');
      expect(note('per_2')).toBe('answered-elsewhere');
    });

    it("a 404 of a deny: another client's settlements of the step that came meanwhile say how", async () => {
      ask('per_1');
      ask('per_2');
      const deny = broker.reply('ses_a', 'per_1', 'reject', { step: ['per_1', 'per_2'] });
      // Another client allowed per_1; per_2 was then allowed by a saved approval.
      replied('per_1', 'once');
      sent[0]?.reject(new OpenCodeError(404, 'PermissionNotFoundError', 'gone', {}));
      expect(await deny).toEqual({ ok: true });
      replied('per_2', 'always');
      expect(note('per_1')).toBe('answered-elsewhere');
      expect(note('per_2')).toBe('saved-approval');
    });
  });

  it('notes a request answered elsewhere, an `always` cascade as the saved approval, and a withdrawn one', () => {
    ask('per_1');
    ask('per_2', { source: { type: 'tool', messageID: 'msg_1', id: 'call_per_2' } });
    ask('per_3');
    replied('per_1', 'once');
    replied('per_2', 'always');
    expect(note('per_1')).toBe('answered-elsewhere');
    expect(note('per_2')).toBe('saved-approval');
    // A resync finds it gone without a reply.
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1, updated: 1 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map([['ses_a', []]]),
      inbox: new Map(),
    });
    expect(note('per_3')).toBe('withdrawn');
    // A reject elsewhere is answered elsewhere too.
    ask('per_4');
    replied('per_4', 'reject');
    expect(note('per_4')).toBe('answered-elsewhere');
  });

  it("our `always` gets no note; the requests its saved patterns settle get 'Allowed by your saved approval'", async () => {
    ask('per_1');
    ask('per_2', { source: { type: 'tool', messageID: 'msg_2', id: 'call_per_2' } });
    ask('per_x', { sessionID: 'ses_b', source: { type: 'tool', messageID: 'msg_x', id: 'x' } });
    const save = broker.reply('ses_a', 'per_1', 'always');
    replied('per_1', 'always');
    sent[0]?.resolve();
    await save;
    replied('per_2', 'always');
    replied('per_x', 'always', 'ses_b');
    expect(note('per_1')).toBeUndefined();
    expect(store.permissionNote('msg_2', 'call_per_2')).toBe('saved-approval');
    expect(store.permissionNote('msg_x', 'x')).toBe('saved-approval');
  });

  it('a 404 is "Answered in another client", no error: the card goes even if the event never comes', async () => {
    ask('per_1');
    const late = broker.reply('ses_a', 'per_1', 'once');
    sent[0]?.reject(
      new OpenCodeError(404, 'PermissionNotFoundError', 'Permission request not found: per_1', {}),
    );
    expect(await late).toEqual({ ok: true });
    expect(store.permission('per_1')).toBeUndefined();
    expect(note('per_1')).toBe('answered-elsewhere');
  });

  it('a 404 after an `always` of the request came meanwhile: the saved approval', async () => {
    ask('per_1');
    const late = broker.reply('ses_a', 'per_1', 'once');
    replied('per_1', 'always');
    sent[0]?.reject(new OpenCodeError(404, 'PermissionNotFoundError', 'gone', {}));
    await late;
    expect(note('per_1')).toBe('saved-approval');
  });

  it("another failure is an error with OpenCode's message, logged by type only; the card stays", async () => {
    ask('per_1');
    const failed = broker.reply('ses_a', 'per_1', 'once');
    sent[0]?.reject(new OpenCodeError(0, 'NetworkError', 'fetch failed', undefined));
    expect(await failed).toEqual({
      ok: false,
      error: 'The answer was not sent. OpenCode reported: fetch failed',
    });
    expect(store.permission('per_1')?.id).toBe('per_1');
    expect(note('per_1')).toBeUndefined();
    expect(lines).toContain('warn Replying to a permission request failed: NetworkError');
  });

  it('the tool call shows its note in the history (SPEC-PERM-08)', async () => {
    store.applyHistory(
      'ses_a',
      [
        {
          id: 'msg_1',
          type: 'assistant',
          time: { created: 2 },
          content: [
            {
              type: 'tool',
              id: 'call_per_1',
              name: 'shell',
              state: { status: 'running', input: {} },
            },
          ],
        },
      ],
      [],
    );
    ask('per_1');
    const version = store.messageVersion('ses_a', 'msg_1');
    replied('per_1', 'once');
    await settle();
    // The message is built again, so a chat editor sends it.
    expect(store.messageVersion('ses_a', 'msg_1')).not.toBe(version);
    const [message] = viewMessages(store.messages('ses_a'), format, store);
    expect(message?.parts?.[0]).toMatchObject({
      kind: 'tool',
      id: 'call_per_1',
      permissionNote: 'answered-elsewhere',
    });
  });

  describe('Allow all of a card of several requests (#98)', () => {
    const ids = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => `per_${String(from + index)}`);
    const routes = () => sent.map(({ sessionID, requestID, body }) => [sessionID, requestID, body]);

    it('replies `once` to each request of the card, one after the other, on the route of the session that asked; the card waits until all are sent', async () => {
      for (const id of ids(1, 3)) ask(id, { sessionID: 'ses_c' });
      const changed = new Set<string>();
      broker.onDidChangeReplying((id) => changed.add(id));
      const all = broker.replyAll('ses_a', ids(1, 3), 'once');
      // Every request of the card waits, also those not sent yet.
      expect(ids(1, 3).map((id) => broker.replying(id))).toEqual([true, true, true]);
      expect([...changed].sort()).toEqual(ids(1, 3));
      // One at a time: the next goes when the one before is answered.
      expect(routes()).toEqual([['ses_c', 'per_1', { decision: 'once' }]]);
      // A second click sends nothing more.
      expect(await broker.replyAll('ses_a', ids(1, 3), 'once')).toEqual({ ok: true });
      expect(await broker.reply('ses_a', 'per_2', 'once')).toEqual({ ok: true });
      sent[0]?.resolve();
      await settle();
      sent[1]?.resolve();
      await settle();
      sent[2]?.resolve();
      expect(await all).toEqual({ ok: true });
      expect(routes()).toEqual(ids(1, 3).map((id) => ['ses_c', id, { decision: 'once' }]));
      // Answered here: they wait for their events, and none gets a note.
      expect(ids(1, 3).map((id) => broker.replying(id))).toEqual([true, true, true]);
      for (const id of ids(1, 3)) replied(id, 'once', 'ses_c');
      expect(ids(1, 3).map((id) => broker.replying(id))).toEqual([false, false, false]);
      expect(ids(1, 3).map((id) => note(id))).toEqual([undefined, undefined, undefined]);
      // The log names the decision and the request IDs, never a target.
      expect(lines.join('\n')).not.toContain('secret-command');
      expect(lines).toContain('debug Replied once to permission request per_2');
    });

    it('skips requests settled meanwhile, unknown ones and those of another tree, without an error; nothing at all is no error either', async () => {
      respond = (reply) => reply.resolve();
      for (const id of ids(1, 4)) ask(id);
      ask('per_x', { sessionID: 'ses_b', source: { type: 'tool', messageID: 'msg_1', id: 'x' } });
      // Another client answered per_2 before: it went.
      replied('per_2', 'once');
      const all = broker.replyAll('ses_a', [...ids(1, 4), 'per_gone', 'per_x', 'per_1'], 'once');
      // per_3 is answered elsewhere while per_1 is on its way: its turn is skipped.
      replied('per_3', 'once');
      expect(await all).toEqual({ ok: true });
      expect(routes()).toEqual([
        ['ses_a', 'per_1', { decision: 'once' }],
        ['ses_a', 'per_4', { decision: 'once' }],
      ]);
      expect(note('per_2')).toBe('answered-elsewhere');
      expect(note('per_3')).toBe('answered-elsewhere');
      expect(store.permission('per_x')?.id).toBe('per_x');
      // 0: no request, or none pending.
      expect(await broker.replyAll('ses_a', [], 'once')).toEqual({ ok: true });
      expect(await broker.replyAll('ses_a', ['per_2', 'per_gone'], 'once')).toEqual({ ok: true });
      expect(sent).toHaveLength(2);
    });

    it('refuses requests of more than one card, `always` where one of them offers no Save, more than 1000, and no connection: nothing is sent', async () => {
      ask('per_1');
      ask('per_2', { action: 'read', save: ['*'] });
      ask('per_3', { source: { type: 'tool', messageID: 'msg_2', id: 'call_per_3' } });
      ask('per_4', { sessionID: 'ses_c' });
      ask('per_5', { save: ['*'] });
      const changed = {
        ok: false,
        error: 'The requests of this card changed. Check them and answer again.',
      };
      // Another tool, another step, another session.
      expect(await broker.replyAll('ses_a', ['per_1', 'per_2'], 'once')).toEqual(changed);
      expect(await broker.replyAll('ses_a', ['per_1', 'per_3'], 'once')).toEqual(changed);
      expect(await broker.replyAll('ses_a', ['per_1', 'per_4'], 'once')).toEqual(changed);
      // A request without a step is a card of its own.
      ask('per_6', { source: undefined });
      ask('per_7', { source: undefined });
      expect(await broker.replyAll('ses_a', ['per_6', 'per_7'], 'once')).toEqual(changed);
      expect(await broker.replyAll('ses_a', ['per_1', 'per_5'], 'always')).toEqual({
        ok: false,
        error: 'This request cannot be saved for the project.',
      });
      expect(await broker.replyAll('ses_a', ids(1, 1001), 'once')).toEqual({
        ok: false,
        error: 'At most 1000 requests can be answered at once.',
      });
      connected = false;
      expect(await broker.replyAll('ses_a', ['per_1', 'per_5'], 'once')).toEqual({
        ok: false,
        error: 'Not connected to OpenCode. Answer again once it is connected.',
      });
      expect(sent).toEqual([]);
      expect(['per_1', 'per_5'].map((id) => broker.replying(id))).toEqual([false, false]);
    });

    it('a 404 is answered elsewhere and it goes on; another failure stops it and says how many were not answered', async () => {
      for (const id of ids(1, 4)) ask(id);
      respond = (reply) => {
        if (reply.requestID === 'per_2') {
          reply.reject(new OpenCodeError(404, 'PermissionNotFoundError', 'gone', {}));
        } else if (reply.requestID === 'per_3') {
          reply.reject(new OpenCodeError(500, 'UnknownError', 'boom', {}));
        } else reply.resolve();
      };
      expect(await broker.replyAll('ses_a', ids(1, 4), 'once')).toEqual({
        ok: false,
        error:
          '2 of 4 requests were not answered. The answer was not sent. OpenCode reported: boom',
      });
      expect(sent.map((reply) => reply.requestID)).toEqual(ids(1, 3));
      expect(note('per_2')).toBe('answered-elsewhere');
      // The two not answered wait for the user again.
      expect(['per_3', 'per_4'].map((id) => broker.replying(id))).toEqual([false, false]);
      expect(['per_3', 'per_4'].map((id) => store.permission(id)?.id)).toEqual(['per_3', 'per_4']);
      // A later answer elsewhere gets its note.
      replied('per_4', 'once');
      expect(note('per_4')).toBe('answered-elsewhere');
    });

    it('Save of a card: `always` to each; those its saved patterns settle first are skipped, and none gets a note', async () => {
      for (const id of ids(1, 3)) ask(id, { save: ['secret-command *'] });
      const save = broker.replyAll('ses_a', ids(1, 3), 'always');
      // OpenCode settles the whole card with the first `always` (SPEC-PERM-08).
      for (const id of ids(1, 3)) replied(id, 'always');
      sent[0]?.resolve();
      expect(await save).toEqual({ ok: true });
      expect(routes()).toEqual([['ses_a', 'per_1', { decision: 'always' }]]);
      expect(ids(1, 3).map((id) => note(id))).toEqual([undefined, undefined, undefined]);
      // The settlement came only after the 404 of the second: no note either.
      for (const id of ids(4, 2)) ask(id, { save: ['secret-command *'] });
      respond = (reply) => {
        if (reply.requestID === 'per_5') {
          reply.reject(new OpenCodeError(404, 'PermissionNotFoundError', 'gone', {}));
        } else reply.resolve();
      };
      expect(await broker.replyAll('ses_a', ids(4, 2), 'always')).toEqual({ ok: true });
      replied('per_4', 'always');
      expect(['per_4', 'per_5'].map((id) => note(id))).toEqual([undefined, undefined]);
      expect(store.permissions()).toEqual([]);
    });

    it('a Save that fails leaves the rest of the card unexpected: a later answer elsewhere gets its note', async () => {
      for (const id of ids(1, 2)) ask(id, { save: ['secret-command *'] });
      respond = (reply) => reply.reject(new OpenCodeError(0, 'NetworkError', 'fetch failed', {}));
      expect(await broker.replyAll('ses_a', ids(1, 2), 'always')).toEqual({
        ok: false,
        error:
          '2 of 2 requests were not answered. The answer was not sent. OpenCode reported: fetch failed',
      });
      replied('per_1', 'always');
      replied('per_2', 'always');
      expect(['per_1', 'per_2'].map((id) => note(id))).toEqual([
        'saved-approval',
        'saved-approval',
      ]);
    });

    it('race: a deny of another card of the step while Allow all runs: the requests its cascade settles are skipped, none gets a note', async () => {
      for (const id of ids(1, 3)) ask(id);
      ask('per_r', { action: 'read', save: ['*'] });
      const all = broker.replyAll('ses_a', ids(1, 3), 'once');
      expect(routes()).toEqual([['ses_a', 'per_1', { decision: 'once' }]]);
      // The read card of the same step: its deny names the whole step, the queued ones included.
      const deny = broker.reply('ses_a', 'per_r', 'reject', { step: [...ids(1, 3), 'per_r'] });
      expect(routes()).toEqual([
        ['ses_a', 'per_1', { decision: 'once' }],
        ['ses_a', 'per_r', { decision: 'reject' }],
      ]);
      sent[1]?.resolve();
      expect(await deny).toEqual({ ok: true });
      sent[0]?.resolve();
      expect(await all).toEqual({ ok: true });
      // per_2 and per_3 wait for the cascade of the deny: nothing more was sent.
      expect(sent).toHaveLength(2);
      expect(['per_2', 'per_3'].map((id) => broker.replying(id))).toEqual([true, true]);
      replied('per_1', 'once');
      for (const id of ['per_r', 'per_2', 'per_3']) replied(id, 'reject');
      expect([...ids(1, 3), 'per_r'].map((id) => note(id))).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      expect(store.permissions()).toEqual([]);
    });

    it('race: the connection goes at request k of n: n-k+1 of n are not answered, and they wait for the user again', async () => {
      for (const id of ids(1, 5)) ask(id);
      respond = (reply) => {
        reply.resolve();
        // The second reply is the last before the instance goes.
        if (reply.requestID === 'per_2') connected = false;
      };
      expect(await broker.replyAll('ses_a', ids(1, 5), 'once')).toEqual({
        ok: false,
        error:
          '3 of 5 requests were not answered. Not connected to OpenCode. Answer again once it is connected.',
      });
      expect(sent.map((reply) => reply.requestID)).toEqual(ids(1, 2));
      expect(ids(3, 3).map((id) => broker.replying(id))).toEqual([false, false, false]);
    });

    it('after a failure, counts only the requests still pending: those settled meanwhile are neither answered nor not', async () => {
      for (const id of ids(1, 4)) ask(id);
      respond = (reply) => {
        if (reply.requestID !== 'per_2') {
          reply.resolve();
          return;
        }
        // While per_2 is on its way, another client answers per_3; then per_2 fails.
        replied('per_3', 'once');
        reply.reject(new OpenCodeError(500, 'UnknownError', 'boom', {}));
      };
      expect(await broker.replyAll('ses_a', ids(1, 4), 'once')).toEqual({
        ok: false,
        error:
          '2 of 3 requests were not answered. The answer was not sent. OpenCode reported: boom',
      });
      expect(note('per_3')).toBe('answered-elsewhere');
    });

    it('refuses Save of a card for a crafted subset: the host checks every pending request of the card, also for a single reply', async () => {
      ask('per_1', { save: ['npm test *'] });
      ask('per_2', { save: ['npm run lint *'] });
      // The same session, step and tool, but `*`: the card offers no Save.
      ask('per_3', { save: ['*'] });
      const refused = { ok: false, error: 'This request cannot be saved for the project.' };
      expect(await broker.replyAll('ses_a', ['per_1', 'per_2'], 'always')).toEqual(refused);
      expect(await broker.reply('ses_a', 'per_1', 'always')).toEqual(refused);
      // Allow once of the subset stays possible.
      respond = (reply) => reply.resolve();
      expect(await broker.replyAll('ses_a', ['per_1'], 'once')).toEqual({ ok: true });
      replied('per_1', 'once');
      expect(sent.map((reply) => reply.body.decision)).toEqual(['once']);
      // Once the request without Save went, the rest of the card may be saved.
      replied('per_3', 'once');
      expect(await broker.reply('ses_a', 'per_2', 'always')).toEqual({ ok: true });
      expect(sent.map((reply) => reply.body.decision)).toEqual(['once', 'always']);
      // A request without a step is a card of its own (not shell: without its tool call a shell
      // request offers no Save, #138).
      ask('per_4', { action: 'webfetch', save: ['https://example.com/*'], source: undefined });
      ask('per_5', { action: 'webfetch', save: ['*'], source: undefined });
      expect(await broker.reply('ses_a', 'per_4', 'always')).toEqual({ ok: true });
    });

    it('two Saves of 1000 requests each evict no expectation of a reply still waiting for its event', async () => {
      expect(REMEMBERED).toBeGreaterThanOrEqual(2000);
      respond = (reply) => reply.resolve();
      ask('per_x', { source: { type: 'tool', messageID: 'msg_9', id: 'call_per_x' } });
      expect(await broker.reply('ses_a', 'per_x', 'once')).toEqual({ ok: true });
      for (const [from, messageID] of [
        [1, 'msg_1'],
        [1001, 'msg_2'],
      ] as const) {
        for (const id of ids(from, 1000)) {
          ask(id, {
            save: ['secret-command *'],
            source: { type: 'tool', messageID, id: `call_${id}` },
          });
        }
        // A card of 1000 shows 200 commands: Save as confirmed in the card (issue 135).
        expect(
          await broker.replyAll('ses_a', ids(from, 1000), 'always', { unlisted: true }),
        ).toEqual({ ok: true });
      }
      expect(sent).toHaveLength(2001);
      // The events come only now: none of them gets a note.
      replied('per_x', 'once');
      expect(store.permissionNote('msg_9', 'call_per_x')).toBeUndefined();
      for (const id of ids(1, 2000)) replied(id, 'always');
      expect(ids(1, 1000).some((id) => note(id) !== undefined)).toBe(false);
      expect(store.permissions()).toEqual([]);
    });

    it('1000 requests of one card: each answered once, in order', async () => {
      respond = (reply) => reply.resolve();
      for (const id of ids(1, 1000)) ask(id);
      // A shell card of more than 200 requests lists 200 commands: confirmed in the card (#135).
      expect(await broker.replyAll('ses_a', ids(1, 1000), 'once', { unlisted: true })).toEqual({
        ok: true,
      });
      expect(sent.map((reply) => reply.requestID)).toEqual(ids(1, 1000));
      expect(new Set(sent.map((reply) => reply.body.decision))).toEqual(new Set(['once']));
    });

    describe('a shell card that lists fewer commands than it allows (#135)', () => {
      const unlisted = {
        ok: false,
        error:
          'This card does not show all of its commands. Allow all on the card and confirm there.',
      };
      const saveRefused = {
        ok: false,
        error: 'This card does not show all it would save. Save on the card and confirm there.',
      };

      it('refuses "Allow all" of more than 200 shell requests without the confirmation, and sends nothing', async () => {
        respond = (reply) => reply.resolve();
        for (const id of ids(1, 201)) ask(id);
        expect(await broker.replyAll('ses_a', ids(1, 201), 'once')).toEqual(unlisted);
        // Naming only those the card does not list is no way round.
        expect(await broker.replyAll('ses_a', ids(201, 1), 'once')).toEqual(unlisted);
        expect(sent).toEqual([]);
        expect(ids(1, 201).some((id) => broker.replying(id))).toBe(false);
        // Confirmed: each goes.
        expect(await broker.replyAll('ses_a', ids(1, 201), 'once', { unlisted: true })).toEqual({
          ok: true,
        });
        expect(sent.map((reply) => reply.requestID)).toEqual(ids(1, 201));
      });

      it('Allow once of one request the card does not list is refused too; a listed one goes', async () => {
        respond = (reply) => reply.resolve();
        for (const id of ids(1, 201)) ask(id);
        expect(await broker.reply('ses_a', 'per_201', 'once')).toEqual(unlisted);
        expect(sent).toEqual([]);
        expect(await broker.reply('ses_a', 'per_200', 'once')).toEqual({ ok: true });
        expect(sent.map((reply) => reply.requestID)).toEqual(['per_200']);
      });

      it('the confirmation answers only the requests it names; unknown ones are not answered', async () => {
        respond = (reply) => reply.resolve();
        for (const id of ids(1, 203)) ask(id);
        // The webview confirmed 201 of them; two more came after: they wait for their own answer.
        expect(
          await broker.replyAll('ses_a', [...ids(1, 201), 'per_x', 'per_999'], 'once', {
            unlisted: true,
          }),
        ).toEqual({ ok: true });
        expect(sent.map((reply) => reply.requestID)).toEqual(ids(1, 201));
        expect(ids(202, 2).some((id) => broker.replying(id))).toBe(false);
      });

      it('0, 1 and n: a card that lists all its commands (up to 200) needs no confirmation', async () => {
        respond = (reply) => reply.resolve();
        // 0: no request pending, nothing to refuse.
        expect(await broker.replyAll('ses_a', ids(1, 201), 'once')).toEqual({ ok: true });
        // 1, then 200 on one card (per_1 is on it until it settles, as on the card).
        ask('per_1');
        expect(await broker.replyAll('ses_a', ['per_1'], 'once')).toEqual({ ok: true });
        for (const id of ids(2, 199)) ask(id);
        expect(await broker.replyAll('ses_a', ids(2, 199), 'once')).toEqual({ ok: true });
        expect(sent).toHaveLength(200);
        // One more joins the card: it is not listed.
        ask('per_201');
        expect(await broker.replyAll('ses_a', ['per_201'], 'once')).toEqual(unlisted);
      });

      it('the first 200 of a larger card are listed: they go without it', async () => {
        respond = (reply) => reply.resolve();
        for (const id of ids(1, 250)) ask(id);
        expect(await broker.replyAll('ses_a', ids(1, 200), 'once')).toEqual({ ok: true });
        expect(sent).toHaveLength(200);
      });

      describe('a shell card without the commands: as the view shows their resources (one budget of 200)', () => {
        const bare = (id: string, resources: string[]) =>
          ask(id, { resources, save: [] }, { call: false });

        it('101 requests of 2 resources: the 101st is not shown; Allow all, its Allow once and the grant are refused without the confirmation', async () => {
          respond = (reply) => reply.resolve();
          for (const id of ids(1, 101)) bare(id, [`a ${id}`, `b ${id}`]);
          expect(await broker.replyAll('ses_a', ids(1, 101), 'once')).toEqual(unlisted);
          expect(await broker.reply('ses_a', 'per_101', 'once')).toEqual(unlisted);
          expect(sent).toEqual([]);
          // The first 100 are shown.
          expect(await broker.reply('ses_a', 'per_100', 'once')).toEqual({ ok: true });
          expect(await broker.replyAll('ses_a', ids(1, 101), 'once', { unlisted: true })).toEqual({
            ok: true,
          });
          expect(sent).toHaveLength(101);
        });

        it('1 request of 200 resources is shown; of 201 it is not', async () => {
          respond = (reply) => reply.resolve();
          const resources = (n: number) => Array.from({ length: n }, (_, i) => `r ${String(i)}`);
          bare('per_1', resources(200));
          expect(await broker.reply('ses_a', 'per_1', 'once')).toEqual({ ok: true });
          ask('per_2', { resources: resources(201), save: [], source: undefined }, { call: false });
          expect(await broker.reply('ses_a', 'per_2', 'once')).toEqual(unlisted);
        });

        it('mixed: those with their command take none of the budget', async () => {
          respond = (reply) => reply.resolve();
          // Odd ones with their command, even ones without it and with 3 resources each: the
          // 67th of those (per_134) shows 2 of its 3, it and those after it are not shown.
          for (const [index, id] of ids(1, 200).entries()) {
            if (index % 2 === 0) ask(id);
            else bare(id, [`x ${id}`, `y ${id}`, `z ${id}`]);
          }
          expect(await broker.reply('ses_a', 'per_132', 'once')).toEqual({ ok: true });
          expect(await broker.reply('ses_a', 'per_134', 'once')).toEqual(unlisted);
          expect(await broker.reply('ses_a', 'per_200', 'once')).toEqual(unlisted);
          expect(await broker.reply('ses_a', 'per_199', 'once')).toEqual({ ok: true });
        });
      });

      describe('another tool: its card shows the first 200 targets of its requests', () => {
        const requests = {
          ok: false,
          error:
            'This card does not show all of its requests. Allow all on the card and confirm there.',
        };
        const read = (id: string, resources = [`f_${id}.ts`]) =>
          ask(id, {
            action: 'read',
            resources,
            save: ['src/*'],
            source: { type: 'tool', messageID: 'msg_2', id: `call_${id}` },
          });

        it('0, 1 and 200 targets: no confirmation; 201: Allow all, Allow once of the 201st and Save are refused without it', async () => {
          respond = (reply) => reply.resolve();
          // 0 targets: nothing to hide.
          read('per_0', []);
          expect(await broker.reply('ses_a', 'per_0', 'once')).toEqual({ ok: true });
          for (const id of ids(1, 200)) read(id);
          expect(await broker.replyAll('ses_a', ['per_1'], 'once')).toEqual({ ok: true });
          read('per_201');
          expect(await broker.replyAll('ses_a', ids(2, 200), 'once')).toEqual(requests);
          expect(await broker.reply('ses_a', 'per_201', 'once')).toEqual(requests);
          expect(await broker.replyAll('ses_a', ids(2, 200), 'always')).toEqual(saveRefused);
          expect(await broker.reply('ses_a', 'per_2', 'always')).toEqual({ ok: true });
          expect(sent.map((reply) => reply.requestID)).toEqual(['per_0', 'per_1', 'per_2']);
          // Confirmed: all of them.
          expect(await broker.replyAll('ses_a', ids(3, 199), 'once', { unlisted: true })).toEqual({
            ok: true,
          });
          expect(sent).toHaveLength(202);
        });

        it('a request of two targets, one of them after the 200th, is not shown in full', async () => {
          respond = (reply) => reply.resolve();
          for (const id of ids(1, 199)) read(id);
          read('per_200', ['a.ts', 'b.ts']);
          expect(await broker.reply('ses_a', 'per_200', 'once')).toEqual(requests);
          expect(await broker.replyAll('ses_a', ids(1, 199), 'once')).toEqual({ ok: true });
        });

        it('very large: 1000 requests, 800 not shown, refused without the confirmation, all with it', async () => {
          respond = (reply) => reply.resolve();
          for (const id of ids(1, 1000)) read(id);
          expect(await broker.replyAll('ses_a', ids(1, 1000), 'once')).toEqual(requests);
          expect(sent).toEqual([]);
          expect(await broker.replyAll('ses_a', ids(1, 1000), 'once', { unlisted: true })).toEqual({
            ok: true,
          });
          expect(sent).toHaveLength(1000);
        });
      });

      describe('Save: the card shows the first 200 of its patterns', () => {
        const pattern = (n: number) => `tool-${String(n)} *`;
        /** A request of its own pattern, all of one card. */
        const saving = (from: number, count: number) => {
          for (const id of ids(from, count)) {
            ask(id, {
              resources: [`tool-${id.slice(4)}`],
              save: [pattern(Number(id.slice(4)))],
            });
          }
        };

        it('0, 1 and 200 patterns: Save without a confirmation', async () => {
          respond = (reply) => reply.resolve();
          expect(await broker.replyAll('ses_a', ['per_1'], 'always')).toEqual({ ok: true });
          saving(1, 1);
          expect(await broker.reply('ses_a', 'per_1', 'always')).toEqual({ ok: true });
          saving(2, 199);
          expect(await broker.replyAll('ses_a', ids(2, 199), 'always')).toEqual({ ok: true });
          expect(sent).toHaveLength(200);
          expect(new Set(sent.map((reply) => reply.body.decision))).toEqual(new Set(['always']));
        });

        it('201 patterns of 201 requests: Save of the card, or of the request of the 201st pattern alone, refused without it; Allow once of the shown ones goes', async () => {
          respond = (reply) => reply.resolve();
          saving(1, 201);
          expect(await broker.replyAll('ses_a', ids(1, 201), 'always')).toEqual(saveRefused);
          expect(await broker.reply('ses_a', 'per_201', 'always')).toEqual(saveRefused);
          expect(sent).toEqual([]);
          // A shown request with a shown pattern: Save goes.
          expect(await broker.reply('ses_a', 'per_1', 'always')).toEqual({ ok: true });
          expect(await broker.replyAll('ses_a', ids(2, 200), 'always', { unlisted: true })).toEqual(
            { ok: true },
          );
          expect(sent).toHaveLength(201);
        });

        it('201 patterns of one request: its Save is refused without it, Allow once goes', async () => {
          respond = (reply) => reply.resolve();
          ask('per_1', {
            resources: ['tool-1'],
            save: Array.from({ length: 201 }, (_, index) => pattern(index)),
          });
          expect(await broker.reply('ses_a', 'per_1', 'always')).toEqual(saveRefused);
          expect(await broker.reply('ses_a', 'per_1', 'once')).toEqual({ ok: true });
        });

        it('very large: 1000 patterns of 1000 requests: refused without the confirmation, all with it', async () => {
          respond = (reply) => reply.resolve();
          saving(1, 1000);
          expect(await broker.replyAll('ses_a', ids(1, 1000), 'always')).toEqual(saveRefused);
          expect(sent).toEqual([]);
          expect(
            await broker.replyAll('ses_a', ids(1, 1000), 'always', { unlisted: true }),
          ).toEqual({ ok: true });
          expect(sent).toHaveLength(1000);
        });
      });

      it('very large: a group of more than 1000 is two cards; the second lists its own commands', async () => {
        respond = (reply) => reply.resolve();
        for (const id of ids(1, 1005)) ask(id);
        // The second card has 5 requests, all listed.
        expect(await broker.replyAll('ses_a', ids(1001, 5), 'once')).toEqual({ ok: true });
        expect(await broker.replyAll('ses_a', ids(1, 1000), 'once')).toEqual(unlisted);
        expect(sent).toHaveLength(5);
      });

      it('very large: the cards split anew as the first request settles; an answer that now spans two cards says the card changed', async () => {
        respond = (reply) => reply.resolve();
        for (const id of ids(1, 1005)) ask(id);
        replied('per_1', 'once');
        // per_1001 moved onto the first card; the second card's answer names it.
        expect(await broker.replyAll('ses_a', ids(1001, 5), 'once')).toEqual({
          ok: false,
          error: 'The requests of this card changed. Check them and answer again.',
        });
        // Confirmed or not: the confirmation named another card.
        expect(await broker.replyAll('ses_a', ids(1001, 5), 'once', { unlisted: true })).toEqual({
          ok: false,
          error: 'The requests of this card changed. Check them and answer again.',
        });
        expect(sent).toEqual([]);
        // The second card as it is now: its 4 go.
        expect(await broker.replyAll('ses_a', ids(1002, 4), 'once')).toEqual({ ok: true });
      });
    });
  });

  describe('Save of a shell request: only for a command OpenCode asks about in full (#138)', () => {
    const ids = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => `per_${String(from + index)}`);
    const refused = { ok: false, error: 'This request cannot be saved for the project.' };

    it('refuses Save where more runs or the command is not available; Allow once still goes', async () => {
      respond = (reply) => reply.resolve();
      // One: `cd sub` runs besides `npm test`.
      ask('per_1', { resources: ['npm test'] }, { input: { command: 'cd sub && npm test' } });
      expect(await broker.reply('ses_a', 'per_1', 'always')).toEqual(refused);
      // Without its tool call (a subagent's that could not be loaded, #145): not available.
      ask('per_2', { source: { type: 'tool', messageID: 'msg_2', id: 'c2' } }, { call: false });
      expect(await broker.reply('ses_a', 'per_2', 'always')).toEqual(refused);
      ask('per_3', { sessionID: 'ses_c', source: { type: 'tool', messageID: 'msg_3', id: 'c3' } });
      expect(await broker.reply('ses_a', 'per_3', 'always')).toEqual(refused);
      // A `command` that is no text: not available, though `cmd` has one.
      ask(
        'per_4',
        { resources: ['ls'], source: { type: 'tool', messageID: 'msg_4', id: 'c4' } },
        { input: { command: 1, cmd: 'ls' } },
      );
      expect(await broker.reply('ses_a', 'per_4', 'always')).toEqual(refused);
      expect(sent).toEqual([]);
      expect(await broker.reply('ses_a', 'per_1', 'once')).toEqual({ ok: true });
      expect(sent.map((reply) => reply.body.decision)).toEqual(['once']);
    });

    it('saves a command OpenCode asks about in full: one resource, several, input keys it does not run', async () => {
      respond = (reply) => reply.resolve();
      ask('per_1', { resources: ['npm test'] }, { input: { command: 'npm test' } });
      expect(await broker.reply('ses_a', 'per_1', 'always')).toEqual({ ok: true });
      ask(
        'per_2',
        {
          resources: ['git status', 'git diff'],
          source: { type: 'tool', messageID: 'msg_2', id: 'c2' },
        },
        { input: { command: 'git status && git diff', timeout: 5, cwd: '/tmp' } },
      );
      expect(await broker.reply('ses_a', 'per_2', 'always')).toEqual({ ok: true });
      expect(sent.map((reply) => reply.body.decision)).toEqual(['always', 'always']);
    });

    it('a card of several: no Save if one request runs more, for the whole card and for a subset; 1000 requests', async () => {
      for (const id of ids(1, 999)) ask(id);
      ask('per_1000', { resources: ['ls'] }, { input: { command: 'export X=1; ls' } });
      expect(await broker.replyAll('ses_a', ids(1, 1000), 'always')).toEqual(refused);
      expect(await broker.replyAll('ses_a', ids(1, 2), 'always')).toEqual(refused);
      expect(await broker.reply('ses_a', 'per_1', 'always')).toEqual(refused);
      expect(sent).toEqual([]);
      // Once it went, the rest of the card may be saved.
      replied('per_1000', 'once');
      respond = (reply) => reply.resolve();
      expect(await broker.replyAll('ses_a', ids(1, 2), 'always')).toEqual({ ok: true });
    });
  });
});
