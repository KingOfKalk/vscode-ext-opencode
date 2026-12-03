// SPEC-PERM-02, -03, -08, SPEC-SUB-03: the permission broker with a real session store and a fake
// client: what it answers and on which route, what it refuses, and which note a tool call keeps
// when its request went without an answer from this window.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PermissionReplyBody } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { viewMessages } from '../../src/chat/view';
import { canSave, PermissionBroker, stepOf } from '../../src/permissions/broker';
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
});

describe('PermissionBroker', () => {
  let store: SessionStore;
  let broker: PermissionBroker;
  let sent: Sent[];
  let connected: boolean;
  let lines: string[];

  const note = (id: string) => store.permissionNote('msg_1', `call_${id}`);
  const replied = (id: string, reply: string, sessionID = 'ses_a') =>
    store.applyEvent(ev('permission.replied', { sessionID, requestID: id, reply }));
  const ask = (id: string, data: Record<string, unknown> = {}) =>
    store.applyEvent(ev('permission.asked', request(id, data)));
  /** Lets the reply's promise go on after the fake client ended it. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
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
    broker = new PermissionBroker({
      store,
      client: () =>
        connected
          ? {
              replyPermission: (sessionID, requestID, body) =>
                new Promise<void>((resolve, reject) => {
                  sent.push({ sessionID, requestID, body, resolve, reject });
                }),
            }
          : undefined,
      log: {
        debug: (message) => lines.push(`debug ${message}`),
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
});
