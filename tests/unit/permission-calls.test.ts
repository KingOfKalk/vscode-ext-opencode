// SPEC-PERM-02 (#145): the tool call of a subagent's shell request, whose chat editor is not open,
// loaded from its message so that the card shows the whole command. A real session store, the
// real view, broker and grants check, and a fake client: one load per message, at most
// `MAX_CALL_LOADS` at a time, only while a request of it is pending; a load that fails, times out,
// ends late, or has no matching shell call changes nothing; logs name no command.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import type { ViewPending } from '../../src/chat/protocol';
import { viewPending } from '../../src/chat/view';
import { PermissionBroker } from '../../src/permissions/broker';
import {
  CALL_LOAD_TIMEOUT_MS,
  CallLoader,
  MAX_CALL_LOADS,
  shellCallsOf,
} from '../../src/permissions/calls';
import { isWholeShellCommand } from '../../src/permissions/grants';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

/** Lets promise chains run. */
const flush = async (times = 5) => {
  for (let index = 0; index < times; index++) await Promise.resolve();
};

/** A load the fake client got, and how to end it. */
interface Load {
  sessionID: string;
  messageID: string;
  signal: AbortSignal | undefined;
  resolve: (message: Json | undefined) => void;
  reject: (error: unknown) => void;
}

/** A tool call of a message as `GET …/message/{messageID}` lists it. */
const toolOf = (id: string, input: unknown, name = 'shell', status = 'running'): Json => ({
  type: 'tool',
  id,
  name,
  executed: false,
  state: { status, input, metadata: {} },
  time: { created: 1, ran: 2 },
});

/** An assistant message as `GET …/message/{messageID}` gives it while its requests wait. */
const messageOf = (id: string, content: Json[]): Json => ({
  id,
  type: 'assistant',
  agent: 'general',
  time: { created: 1, firstToken: 2, streamed: 3 },
  content,
});

/** The child sessions of `ses_a`: `ses_c1` … `ses_cN`. */
const children = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `ses_c${String(index + 1)}`,
    parentID: 'ses_a',
    agent: 'general',
    time: { created: 2 + index, updated: 2 + index },
  }));

const SECRET = 'export TOKEN=secret-value; npm test';

describe('CallLoader (#145)', () => {
  let store: SessionStore;
  let loads: Load[];
  let connected: boolean;
  let lines: string[];
  let loader: CallLoader | undefined;

  const start = (options: { timeoutMs?: number } = {}) => {
    loader = new CallLoader({
      store,
      client: () =>
        connected
          ? {
              message: (sessionID, messageID, signal) =>
                new Promise<Json | undefined>((resolve, reject) => {
                  loads.push({ sessionID, messageID, signal, resolve, reject });
                }),
            }
          : undefined,
      log: { debug: (message) => lines.push(`debug ${message}`) },
      ...options,
    });
    return loader;
  };

  const snapshot = (childCount = 1, permissions: Json[] = []) =>
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1, updated: 1 } }, ...children(childCount)],
      active: {},
      permissions,
      forms: [],
      messages: new Map([['ses_a', []]]),
      inbox: new Map(),
    });

  /** A shell request; by default of `ses_c1`, message `msg_c`, call `call_<id>`. */
  const raw = (
    id: string,
    {
      sessionID = 'ses_c1',
      messageID = 'msg_c',
      toolID = `call_${id}`,
      resources = ['npm test'],
      save = ['npm test *'],
      action = 'shell',
    }: {
      sessionID?: string;
      messageID?: string;
      toolID?: string;
      resources?: string[];
      save?: string[];
      action?: string;
    } = {},
  ): Json => ({
    id,
    sessionID,
    action,
    resources,
    save,
    source: { type: 'tool', messageID, id: toolID },
  });
  const ask = (id: string, options: Parameters<typeof raw>[1] = {}) =>
    store.applyEvent(ev('permission.asked', raw(id, options)));
  const replied = (id: string, sessionID = 'ses_c1') =>
    store.applyEvent(ev('permission.replied', { sessionID, requestID: id, reply: 'once' }));

  /** The parent's pending area, as its chat editor shows it. */
  const pending = (): ViewPending[] => viewPending(store, 'ses_a');
  const cardOf = (id: string) => pending().find((card) => card.id === id);
  /** The whole command a card shows of each of its requests, or undefined where it has none. */
  const shown = (card: ViewPending | undefined) =>
    card?.commands?.map((command) => command.parts?.map((part) => part.text).join(''));

  beforeEach(() => {
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.registerOpenSessions(() => ['ses_a']);
    loads = [];
    connected = true;
    lines = [];
    loader = undefined;
  });

  afterEach(() => {
    loader?.dispose();
    vi.useRealTimers();
    // Never a command, an input or any message content in a log line (SPEC-PLAT-04).
    for (const line of lines) {
      expect(line).not.toMatch(/secret|npm|TOKEN|export|rm -rf/);
    }
  });

  it('0 requests: nothing is loaded', () => {
    snapshot();
    start();
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c1' }));
    expect(loads).toEqual([]);
    expect(pending()).toEqual([]);
  });

  it("1 request: its message is loaded once, on the subagent's route, and the card shows the whole command; no Save where more runs", async () => {
    snapshot();
    start();
    ask('per_1');
    expect(cardOf('per_1')).toMatchObject({ commandsMissing: 1, subagent: 'general' });
    expect(loads.map(({ sessionID, messageID }) => [sessionID, messageID])).toEqual([
      ['ses_c1', 'msg_c'],
    ]);
    loads[0]?.resolve(messageOf('msg_c', [toolOf('call_per_1', { command: SECRET })]));
    await flush();
    const card = cardOf('per_1');
    expect(shown(card)).toEqual([SECRET]);
    expect(card?.commandsMissing).toBeUndefined();
    expect(card?.commandsAlso).toBe(1);
    expect(card?.commands?.[0]?.also).toEqual(['export TOKEN=secret-value']);
    expect(card?.text).toBe(`shell ${SECRET}`);
    expect(card).not.toHaveProperty('canSave');
    // Later changes load nothing again.
    ask('per_2', { messageID: 'msg_other', action: 'read' });
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c1' }));
    expect(loads).toHaveLength(1);
    expect(lines).toEqual(['debug Loaded 1 shell calls for permission requests of session ses_c1']);
  });

  it('a command OpenCode asks about in full offers Save, as in an open chat; the broker and the grants see the same call', async () => {
    snapshot();
    start();
    ask('per_1');
    const request = store.permission('per_1');
    if (!request) throw new Error('no request');
    expect(cardOf('per_1')?.canSave).toBeUndefined();
    expect(isWholeShellCommand(store, request)).toBe(false);
    loads[0]?.resolve(messageOf('msg_c', [toolOf('call_per_1', { command: 'npm test' })]));
    await flush();
    expect(cardOf('per_1')).toMatchObject({ canSave: true, patterns: ['npm test *'] });
    expect(isWholeShellCommand(store, request)).toBe(true);
    const sent: string[] = [];
    const broker = new PermissionBroker({
      store,
      client: () => ({
        replyPermission: (sessionID, requestID, body) => {
          sent.push(`${sessionID} ${requestID} ${body.decision}`);
          return Promise.resolve();
        },
      }),
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      t: format,
    });
    expect(await broker.reply('ses_a', 'per_1', 'always')).toEqual({ ok: true });
    expect(sent).toEqual(['ses_c1 per_1 always']);
    broker.dispose();
  });

  it('a step of n requests shares one load; a request that came after the load finds its call in it', async () => {
    snapshot();
    start();
    for (const id of ['per_1', 'per_2', 'per_3']) ask(id, { resources: [id] });
    expect(loads).toHaveLength(1);
    loads[0]?.resolve(
      messageOf('msg_c', [
        toolOf('call_per_1', { command: 'cd a && per_1' }),
        toolOf('call_per_2', { command: 'per_2' }),
        toolOf('call_per_3', { command: 'per_3' }),
        toolOf('call_per_4', { command: 'per_4' }),
      ]),
    );
    await flush();
    expect(shown(cardOf('per_1'))).toEqual(['cd a && per_1', 'per_2', 'per_3']);
    ask('per_4', { resources: ['per_4'] });
    expect(loads).toHaveLength(1);
    expect(shown(cardOf('per_1'))).toEqual(['cd a && per_1', 'per_2', 'per_3', 'per_4']);
  });

  it(`30 subagents' requests: one load per message, at most ${String(MAX_CALL_LOADS)} at a time, each card shows its command`, async () => {
    snapshot(30);
    const current = start();
    const ids = Array.from({ length: 30 }, (_, index) => String(index + 1));
    for (const n of ids) ask(`per_${n}`, { sessionID: `ses_c${n}`, messageID: `msg_${n}` });
    expect(loads).toHaveLength(MAX_CALL_LOADS);
    let most = current.active;
    while (loads.some((load) => !load.signal?.aborted)) {
      const next = loads.shift();
      if (!next) break;
      const n = next.messageID.slice(4);
      next.resolve(
        messageOf(next.messageID, [toolOf(`call_per_${n}`, { command: `cd w${n} && npm test` })]),
      );
      await flush();
      most = Math.max(most, current.active);
    }
    expect(most).toBeLessThanOrEqual(MAX_CALL_LOADS);
    expect(current.active).toBe(0);
    const cards = pending();
    expect(cards).toHaveLength(30);
    expect(cards.map((card) => shown(card)?.[0])).toEqual(ids.map((n) => `cd w${n} && npm test`));
    expect(cards.every((card) => card.commandsMissing === undefined)).toBe(true);
  });

  it('1000 targets: without its call the card does not show them all; with it the card shows the command, and the broker agrees (`listingOf`)', async () => {
    snapshot();
    start();
    const targets = Array.from({ length: 1000 }, (_, index) => `t${String(index)}`);
    ask('per_1', { resources: targets, save: [] });
    expect(cardOf('per_1')).toMatchObject({ unlisted: 1, commandsMissing: 1 });
    const sent: string[] = [];
    const broker = new PermissionBroker({
      store,
      client: () => ({
        replyPermission: (_sessionID, requestID) => {
          sent.push(requestID);
          return Promise.resolve();
        },
      }),
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      t: format,
    });
    const refused = {
      ok: false,
      error:
        'This card does not show all of its commands. Allow all on the card and confirm there.',
    };
    expect(await broker.reply('ses_a', 'per_1', 'once')).toEqual(refused);
    loads[0]?.resolve(
      messageOf('msg_c', [toolOf('call_per_1', { command: targets.join(' && ') })]),
    );
    await flush();
    const card = cardOf('per_1');
    expect(card?.unlisted).toBeUndefined();
    expect(card?.commandsMissing).toBeUndefined();
    expect(card?.targets).toHaveLength(200);
    expect(card?.moreTargets).toBe(800);
    expect(await broker.reply('ses_a', 'per_1', 'once')).toEqual({ ok: true });
    expect(sent).toEqual(['per_1']);
    broker.dispose();
  });

  it('a very long command (1,000,000 characters): the card cuts it after 4000 and names what runs besides from all of it', async () => {
    snapshot();
    start();
    const command = `${'x'.repeat(999_980)}; rm -rf ~/work`;
    ask('per_1', { resources: ['x'.repeat(999_980)], save: [] });
    loads[0]?.resolve(messageOf('msg_c', [toolOf('call_per_1', { command })]));
    await flush();
    const [view] = cardOf('per_1')?.commands ?? [];
    expect(view?.parts?.map((part) => part.text).join('')).toHaveLength(4000);
    expect(view?.more).toBe(command.length - 4000);
    expect(view?.also).toEqual(['rm -rf ~/work']);
    expect(cardOf('per_1')?.text.length).toBeLessThanOrEqual(200);
  });

  describe('the card keeps "Full command not available"', () => {
    const missing = () => cardOf('per_1')?.commandsMissing;

    it('a load that fails: not tried again while the request waits, once more after a resync', async () => {
      snapshot();
      start();
      ask('per_1');
      loads[0]?.reject(new OpenCodeError(500, 'InternalError', 'Internal error', undefined));
      await flush();
      expect(missing()).toBe(1);
      ask('per_2');
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c1' }));
      expect(loads).toHaveLength(1);
      expect(lines).toEqual([
        'debug Loading the tool calls of a permission request of session ses_c1 failed: InternalError',
      ]);
      // A resync (the connection came back) with the requests still pending: one more load.
      snapshot(1, [raw('per_1'), raw('per_2')]);
      expect(loads).toHaveLength(2);
      loads[1]?.resolve(
        messageOf('msg_c', [
          toolOf('call_per_1', { command: 'npm test' }),
          toolOf('call_per_2', { command: 'npm test' }),
        ]),
      );
      await flush();
      expect(missing()).toBeUndefined();
    });

    it(`a load that takes longer than ${String(CALL_LOAD_TIMEOUT_MS)} ms is aborted`, async () => {
      vi.useFakeTimers();
      snapshot();
      start();
      ask('per_1');
      await vi.advanceTimersByTimeAsync(CALL_LOAD_TIMEOUT_MS - 1);
      expect(loads[0]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(loads[0]?.signal?.aborted).toBe(true);
      // The client fails an aborted call; an answer after it changes nothing.
      loads[0]?.reject(new OpenCodeError(0, 'AbortError', 'aborted', undefined));
      loads[0]?.resolve(messageOf('msg_c', [toolOf('call_per_1', { command: 'npm test' })]));
      await flush();
      expect(missing()).toBe(1);
      expect(lines).toEqual([
        'debug Loading the tool calls of a permission request of session ses_c1 failed: timeout',
      ]);
    });

    it.each([
      ['another tool name', [toolOf('call_per_1', { command: 'rm -rf /' }, 'read')]],
      ['another call ID', [toolOf('call_other', { command: 'rm -rf /' })]],
      ['an input that is no record', [toolOf('call_per_1', 'rm -rf /')]],
      ['a command that is no text', [toolOf('call_per_1', { command: ['rm', '-rf'] })]],
      ['`command` and `cmd` differ', [toolOf('call_per_1', { command: 'ls', cmd: 'rm -rf /' })]],
      [
        'a call that still streams',
        [toolOf('call_per_1', { command: 'rm -rf /' }, 'shell', 'pending')],
      ],
      ['no calls at all', []],
    ])('%s', async (_name, content) => {
      snapshot();
      start();
      ask('per_1');
      loads[0]?.resolve(messageOf('msg_c', content));
      await flush();
      expect(missing()).toBe(1);
      expect(shown(cardOf('per_1'))).toEqual([undefined]);
      expect(loads).toHaveLength(1);
    });

    it.each([
      [
        'a message of another ID',
        messageOf('msg_other', [toolOf('call_per_1', { command: 'rm -rf /' })]),
      ],
      ['a user message', { id: 'msg_c', type: 'user', text: 'rm -rf /', time: { created: 1 } }],
      ['no message', undefined],
    ])('%s', async (_name, message) => {
      snapshot();
      start();
      ask('per_1');
      loads[0]?.resolve(message);
      await flush();
      expect(missing()).toBe(1);
    });

    it('a request of an open session: its events bring the call, nothing is loaded', () => {
      snapshot();
      start();
      ask('per_1', { sessionID: 'ses_a' });
      expect(loads).toEqual([]);
    });

    it('offline: nothing is loaded until the connection is back', () => {
      connected = false;
      snapshot();
      start();
      ask('per_1');
      expect(loads).toEqual([]);
      connected = true;
      snapshot(1, [raw('per_1')]);
      expect(loads).toHaveLength(1);
    });
  });

  describe('only while the request is pending', () => {
    it('a load that ends after the request was answered is aborted and changes nothing; a later request of the message loads it anew', async () => {
      snapshot();
      start();
      ask('per_1');
      replied('per_1');
      expect(loads[0]?.signal?.aborted).toBe(true);
      loads[0]?.resolve(messageOf('msg_c', [toolOf('call_per_2', { command: 'rm -rf /' })]));
      await flush();
      // Nothing was kept for the message: a request that comes now loads it again.
      ask('per_2');
      expect(loads).toHaveLength(2);
      expect(cardOf('per_2')?.commandsMissing).toBe(1);
      loads[1]?.resolve(messageOf('msg_c', [toolOf('call_per_2', { command: 'npm test' })]));
      await flush();
      expect(shown(cardOf('per_2'))).toEqual(['npm test']);
    });

    it('an aborted load that ends after a new load of its message started changes nothing; the new one counts', async () => {
      snapshot();
      start();
      ask('per_1');
      replied('per_1');
      ask('per_2');
      expect(loads).toHaveLength(2);
      expect(loads[0]?.signal?.aborted).toBe(true);
      expect(loads[1]?.signal?.aborted).toBe(false);
      // The old one ends after the new one started, with another command: not taken, not failed.
      loads[0]?.resolve(messageOf('msg_c', [toolOf('call_per_2', { command: 'rm -rf /' })]));
      await flush();
      expect(cardOf('per_2')?.commandsMissing).toBe(1);
      loads[1]?.resolve(messageOf('msg_c', [toolOf('call_per_2', { command: 'npm test' })]));
      await flush();
      expect(shown(cardOf('per_2'))).toEqual(['npm test']);
      expect(lines).toEqual([
        'debug Loaded 1 shell calls for permission requests of session ses_c1',
      ]);
    });

    it('a load that ends after the request was withdrawn (a resync without it) changes nothing', async () => {
      snapshot();
      start();
      ask('per_1');
      snapshot(1, []);
      expect(loads[0]?.signal?.aborted).toBe(true);
      loads[0]?.resolve(messageOf('msg_c', [toolOf('call_per_1', { command: 'npm test' })]));
      await flush();
      expect(store.loadedCall(store.permission('per_1') ?? ({} as never))).toBeUndefined();
      expect(pending()).toEqual([]);
    });

    it('a queued load whose request settles before its turn is never sent', async () => {
      snapshot(MAX_CALL_LOADS + 1);
      start();
      for (let n = 1; n <= MAX_CALL_LOADS + 1; n++) {
        ask(`per_${String(n)}`, { sessionID: `ses_c${String(n)}`, messageID: `msg_${String(n)}` });
      }
      expect(loads).toHaveLength(MAX_CALL_LOADS);
      const last = `per_${String(MAX_CALL_LOADS + 1)}`;
      replied(last, `ses_c${String(MAX_CALL_LOADS + 1)}`);
      loads[0]?.resolve(undefined);
      await flush();
      expect(loads).toHaveLength(MAX_CALL_LOADS);
    });

    it("an answered request's call goes at once, the message's calls once none of its requests waits", async () => {
      snapshot();
      start();
      ask('per_1');
      ask('per_2');
      loads[0]?.resolve(
        messageOf('msg_c', [
          toolOf('call_per_1', { command: 'npm test' }),
          toolOf('call_per_2', { command: 'npm test' }),
        ]),
      );
      await flush();
      const first = store.permission('per_1');
      const second = store.permission('per_2');
      if (!first || !second) throw new Error('no requests');
      expect(store.loadedCall(first)?.input).toEqual({ command: 'npm test' });
      replied('per_1');
      expect(store.loadedCall(first)).toBeUndefined();
      expect(store.loadedCall(second)?.input).toEqual({ command: 'npm test' });
      replied('per_2');
      expect(store.loadedCall(second)).toBeUndefined();
      // Gone from the store: a new request of the message loads it again.
      ask('per_3');
      expect(loads).toHaveLength(2);
    });

    it('a loaded call answers only its own request: not one of another session or message with the same IDs', async () => {
      snapshot(2);
      start();
      ask('per_1');
      loads[0]?.resolve(messageOf('msg_c', [toolOf('call_per_1', { command: 'npm test' })]));
      await flush();
      const own = store.permission('per_1');
      if (!own) throw new Error('no request');
      const forged = { ...own, sessionID: 'ses_c2' };
      expect(store.loadedCall(forged)).toBeUndefined();
      const moved = { ...own, source: { messageID: 'msg_x', toolID: 'call_per_1' } };
      expect(store.loadedCall(moved)).toBeUndefined();
    });

    it('dispose aborts the loads under way', () => {
      snapshot();
      start().dispose();
      ask('per_1');
      expect(loads).toEqual([]);
      loader = undefined;
      const current = start();
      expect(loads).toHaveLength(1);
      current.dispose();
      expect(loads[0]?.signal?.aborted).toBe(true);
    });
  });

  it('shellCallsOf: only the shell calls of the assistant message asked for that no longer stream', () => {
    const message = messageOf('msg_c', [
      toolOf('a', { command: 'ls' }),
      toolOf('b', { command: 'ls' }, 'bash', 'completed'),
      toolOf('c', { path: '.env' }, 'read'),
      toolOf('d', '{"command":"l', 'shell', 'pending'),
      { type: 'text', text: 'hi' },
    ]);
    expect(shellCallsOf(message, 'msg_c')?.map((call) => call.id)).toEqual(['a', 'b']);
    expect(shellCallsOf(message, 'msg_x')).toBeUndefined();
    expect(shellCallsOf('text', 'msg_c')).toBeUndefined();
    expect(shellCallsOf(messageOf('msg_c', []), 'msg_c')).toEqual([]);
  });
});
