// SPEC-CHAT-05, -07, -16: Send, Stop, Retry and Compact and retry with a fake client and a real
// store; the error type mapping of the error block.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import {
  type ActionClient,
  ChatActionRunner,
  COMPACTION_TIMEOUT_MS,
  CONTINUE_PROMPT,
} from '../../src/chat/actions';
import { errorCause, viewError } from '../../src/chat/errors';
import { RECHECK_MS } from '../../src/chat/cancel';
import { MAX_PROMPT_LENGTH } from '../../src/chat/protocol';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

describe('errorCause (SPEC-CHAT-16)', () => {
  it('maps the error types to a cause in words', () => {
    expect(
      [
        'provider.auth',
        'provider.rate-limit',
        'provider.quota',
        'provider.free-limit',
        'provider.go-limit',
        'provider.budget-limit',
        'provider.model-budget-limit',
        'provider.chatgpt-limit',
        'provider.chatgpt-workspace-limit',
        'provider.transport',
        'provider.timeout',
        'provider.content-filter',
        'provider.invalid-request',
        'tool.crashed',
      ].map((type) => errorCause(type, false, format)),
    ).toEqual([
      'Authentication with the provider failed',
      'Rate limit reached',
      'Quota exceeded',
      'Quota exceeded',
      'Quota exceeded',
      'Quota exceeded',
      'Quota exceeded',
      'Quota exceeded',
      'Quota exceeded',
      'Network failure or timeout',
      'Network failure or timeout',
      'The provider blocked the answer (content filter)',
      'OpenCode reported an error: provider.invalid-request',
      'OpenCode reported an error: tool.crashed',
    ]);
  });

  it('keeps the other provider errors without own wording as "other", with the type', () => {
    // 2.4.1-2.4.3 have no own type for an overloaded provider (SPEC-CHAT-16).
    expect(errorCause('provider.internal', false, format)).toBe(
      'OpenCode reported an error: provider.internal',
    );
  });

  it('names a context overflow only for the OS-3 sequence, and then offers Compact and retry', () => {
    expect(
      viewError({ type: 'provider.invalid-request', message: 'prompt is too long' }, true, format),
    ).toEqual({
      cause: 'Context window exceeded; compaction suggested',
      message: 'prompt is too long',
      type: 'provider.invalid-request',
      overflow: true,
    });
    expect(viewError({ type: 'provider.auth', message: 'Invalid API key' }, false, format)).toEqual(
      {
        cause: 'Authentication with the provider failed',
        message: 'Invalid API key',
        type: 'provider.auth',
      },
    );
    const blocked = { type: 'provider.content-filter', message: 'Output blocked' };
    expect(viewError(blocked, false, format, true)).toEqual({
      cause: 'The provider blocked the answer (content filter)',
      message: 'Output blocked',
      type: 'provider.content-filter',
      incomplete: true,
    });
    expect(viewError(blocked, false, format).incomplete).toBeUndefined();
  });
});

describe('ChatActionRunner', () => {
  let store: SessionStore;
  let calls: [string, ...unknown[]][];
  let client: ActionClient | undefined;
  let fail: Partial<
    Record<'prompt' | 'interrupt' | 'compact' | 'cancelInbox' | 'steerInbox' | 'inbox', Error>
  >;
  let warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  let actions: ChatActionRunner;
  /** While set, a prompt waits for it: the message is on its way. */
  let gate: Promise<void> | undefined;
  /** What OpenCode does on a `DELETE .../inbox/{id}`: by default it sends `cancelled`. */
  let onCancel: (sessionID: string, inboxID: string) => void;
  /** The inbox IDs whose `DELETE` fails. */
  let failIds: Set<string>;
  /** What `GET .../inbox` lists. */
  let listed: Json[];

  beforeEach(() => {
    vi.useFakeTimers();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.registerOpenSessions(() => ['ses_a']);
    store.applySnapshot({
      sessions: [
        { id: 'ses_a', time: { created: 1, updated: 1 } },
        { id: 'ses_c', parentID: 'ses_a', time: { created: 2, updated: 2 } },
      ],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map([['ses_a', []]]),
      inbox: new Map(),
    });
    calls = [];
    fail = {};
    gate = undefined;
    failIds = new Set();
    listed = [];
    onCancel = (sessionID, inboxID) =>
      store.applyEvent(ev('session.inbox.cancelled', { sessionID, inboxID }));
    const call = (name: 'prompt' | 'interrupt' | 'compact' | 'steerInbox', ...args: unknown[]) => {
      calls.push([name, ...args]);
      const error = fail[name];
      if (error) return Promise.reject(error);
      return name === 'prompt' && gate ? gate.then(() => undefined) : Promise.resolve(undefined);
    };
    client = {
      prompt: (sessionID, body) => call('prompt', sessionID, body),
      interrupt: (sessionID) => call('interrupt', sessionID),
      compact: (sessionID) => call('compact', sessionID),
      permissionRequests: () => {
        calls.push(['permissionRequests']);
        return Promise.resolve([]);
      },
      cancelInbox: (sessionID, inboxID) => {
        calls.push(['cancelInbox', sessionID, inboxID]);
        const error = fail.cancelInbox;
        if (error) return Promise.reject(error);
        if (failIds.has(inboxID)) {
          return Promise.reject(new OpenCodeError(500, 'server.error', 'Failed', undefined));
        }
        onCancel(sessionID, inboxID);
        return Promise.resolve();
      },
      steerInbox: (sessionID, inboxID) => call('steerInbox', sessionID, inboxID),
      inbox: (sessionID) => {
        calls.push(['inbox', sessionID]);
        return fail.inbox ? Promise.reject(fail.inbox) : Promise.resolve(listed);
      },
    };
    warn = vi.fn<(message: string) => void>();
    actions = new ChatActionRunner({
      store,
      client: () => client,
      log: { debug: () => undefined, warn },
      t: format,
    });
  });

  afterEach(() => {
    actions.dispose();
    vi.useRealTimers();
  });

  /** A failed answer to "Fix it", and an earlier one that worked. */
  const history = () =>
    store.applyHistory(
      'ses_a',
      [
        {
          id: 'msg_4',
          type: 'assistant',
          time: { created: 4, completed: 5 },
          error: { type: 'provider.auth', message: 'Invalid API key' },
        },
        { id: 'msg_3', type: 'user', text: 'Fix it', time: { created: 3 } },
        { id: 'msg_2', type: 'assistant', time: { created: 2, completed: 2 } },
        { id: 'msg_1', type: 'user', text: 'Hello', time: { created: 1 } },
      ],
      [],
    );

  it('sends the text as it is with POST /prompt (SPEC-CHAT-05)', async () => {
    expect(await actions.send('ses_a', '  Fix the build\n')).toEqual({ ok: true });
    expect(calls).toEqual([['prompt', 'ses_a', { text: '  Fix the build\n' }]]);
  });

  it('refuses an empty or too long text, a deleted session and no connection; the draft stays', async () => {
    expect(await actions.send('ses_a', ' \n')).toEqual({
      ok: false,
      error: 'The message is empty.',
    });
    expect(await actions.send('ses_a', 'x'.repeat(MAX_PROMPT_LENGTH + 1))).toEqual({
      ok: false,
      error: 'The message is too long: 262144 characters at most.',
    });
    expect(await actions.send('ses_gone', 'hi')).toEqual({
      ok: false,
      error: 'This session was deleted.',
    });
    client = undefined;
    expect(await actions.send('ses_a', 'hi')).toEqual({
      ok: false,
      error: 'Not connected to OpenCode. Your message is kept.',
    });
    expect(calls).toEqual([]);
  });

  it('SPEC-CHAT-05, -16: sends and retries while only subagents work in the background; Compact and retry waits for them', async () => {
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
    expect(await actions.send('ses_a', 'meanwhile')).toEqual({ ok: true });
    history();
    expect(await actions.retry('ses_a', 'msg_4')).toEqual({ ok: true });
    expect(await actions.compactAndRetry('ses_a', 'msg_4')).toEqual({
      ok: false,
      error: 'OpenCode is still working on this session. Wait for it or stop it.',
    });
    expect(calls).toEqual([
      ['prompt', 'ses_a', { text: 'meanwhile' }],
      ['prompt', 'ses_a', { text: 'Fix it' }],
    ]);
  });

  it("reports OpenCode's error of a failed send, and logs its type only", async () => {
    fail.prompt = new OpenCodeError(400, 'session.busy', 'Session is busy', undefined);
    expect(await actions.send('ses_a', 'secret plan')).toEqual({
      ok: false,
      error: 'The message was not sent. OpenCode reported: Session is busy',
    });
    expect(warn.mock.calls).toEqual([['Sending a message failed: session.busy']]);
  });

  it('Stop runs the cascade and withdraws the requests of the tree that are gone (SPEC-CHAT-07)', async () => {
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
    store.applyEvent(
      ev('permission.asked', { id: 'per_1', sessionID: 'ses_c', action: 'read', resources: [] }),
    );
    expect(await actions.cancel('ses_a')).toEqual({ ok: true });
    expect(calls).toEqual([['interrupt', 'ses_a'], ['interrupt', 'ses_c'], ['permissionRequests']]);
    expect(store.permissions()).toEqual([]);
  });

  it('a second Stop while one is on its way joins it: one cascade', async () => {
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    const [first, second] = await Promise.all([actions.cancel('ses_a'), actions.cancel('ses_a')]);
    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: true });
    expect(calls).toEqual([['interrupt', 'ses_a']]);
  });

  it('Stop on an idle session does nothing; a failed interrupt is reported', async () => {
    expect(await actions.cancel('ses_a')).toEqual({ ok: true });
    expect(calls).toEqual([]);
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    fail.interrupt = new OpenCodeError(0, 'NetworkError', 'offline', undefined);
    expect(await actions.cancel('ses_a')).toEqual({
      ok: false,
      error: 'The session was not stopped. OpenCode reported: offline',
    });
  });

  it('SPEC-CHAT-07: stopping from the Stop until the 2 s re-check is over, and told to the listeners', async () => {
    const changes: string[] = [];
    actions.onDidChangeStopping((id) => changes.push(id));
    expect(actions.stopping('ses_a')).toBe(false);
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
    const cancel = actions.cancel('ses_a');
    expect(actions.stopping('ses_a')).toBe(true);
    expect(await cancel).toEqual({ ok: true });
    // The watch of the cascade still runs.
    expect(actions.stopping('ses_a')).toBe(true);
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(actions.stopping('ses_a')).toBe(false);
    expect(changes.length).toBeGreaterThan(0);
    expect(new Set(changes)).toEqual(new Set(['ses_a']));
  });

  it('SPEC-CHAT-07: a second Stop during the watch keeps stopping without a gap', async () => {
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
    const seen: boolean[] = [];
    actions.onDidChangeStopping((id) => seen.push(actions.stopping(id)));
    await actions.cancel('ses_a');
    store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_a', reason: 'user' }));
    // The cancelled subagent's result starts a parent turn; the watch interrupts it, and the user
    // presses Escape again meanwhile.
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    await vi.advanceTimersByTimeAsync(RECHECK_MS / 2);
    await actions.cancel('ses_a');
    expect(actions.stopping('ses_a')).toBe(true);
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(actions.stopping('ses_a')).toBe(false);
    // Told on every change; false only once, at the end.
    expect(seen.indexOf(false)).toBe(seen.length - 1);
  });

  it('SPEC-CHAT-07: stopping ends when the Stop fails, or with a message sent', async () => {
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    fail.interrupt = new OpenCodeError(0, 'NetworkError', 'offline', undefined);
    expect((await actions.cancel('ses_a')).ok).toBe(false);
    expect(actions.stopping('ses_a')).toBe(false);

    fail = {};
    store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_a', reason: 'user' }));
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
    await actions.cancel('ses_a');
    expect(actions.stopping('ses_a')).toBe(true);
    await actions.send('ses_a', 'next');
    expect(actions.stopping('ses_a')).toBe(false);
  });

  it('a send ends the watch of an earlier Stop: its turn is not interrupted', async () => {
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    await actions.cancel('ses_a');
    store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_a', reason: 'user' }));
    await actions.send('ses_a', 'next');
    calls = [];
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([]);
  });

  it('Retry sends the user message of the failed answer again (SPEC-CHAT-16)', async () => {
    history();
    expect(await actions.retry('ses_a', 'msg_4')).toEqual({ ok: true });
    // From the Command Palette: the last failed answer.
    expect(await actions.retry('ses_a', undefined)).toEqual({ ok: true });
    expect(calls).toEqual([
      ['prompt', 'ses_a', { text: 'Fix it' }],
      ['prompt', 'ses_a', { text: 'Fix it' }],
    ]);
    expect(await actions.retry('ses_a', 'msg_9')).toEqual({
      ok: false,
      error: 'There is no message to send again.',
    });
  });

  it('Retry does not look past the end of a turn or a subagent result: such an answer has no message', async () => {
    store.applyHistory(
      'ses_a',
      [
        {
          id: 'msg_6',
          type: 'assistant',
          time: { created: 6, completed: 7 },
          error: { type: 'provider.auth', message: 'Invalid API key' },
        },
        { id: 'msg_5', type: 'synthetic', time: { created: 5 } },
        {
          id: 'msg_4',
          type: 'assistant',
          time: { created: 4, completed: 5 },
          error: { type: 'provider.auth', message: 'Invalid API key' },
        },
        { id: 'msg_3', type: 'idle', time: { created: 3 } },
        { id: 'msg_1', type: 'user', text: 'Hello', time: { created: 1 } },
      ],
      [],
    );
    for (const messageID of ['msg_6', 'msg_4', undefined]) {
      expect(await actions.retry('ses_a', messageID), messageID).toEqual({
        ok: false,
        error: 'There is no message to send again.',
      });
    }
    expect(calls).toEqual([]);
  });

  it('Retry and Compact and retry while not connected say so in their own words', async () => {
    history();
    client = undefined;
    for (const outcome of [
      await actions.retry('ses_a', 'msg_4'),
      await actions.compactAndRetry('ses_a', 'msg_4'),
    ]) {
      expect(outcome).toEqual({
        ok: false,
        error: 'Not connected to OpenCode. Retry once it is connected again.',
      });
    }
  });

  describe('Continue of an interrupted session (SPEC-INST-07)', () => {
    it('sends "Continue where you left off." as a plain prompt and clears the flag; nothing else', async () => {
      store.setFlag('ses_a', 'interrupted', true);
      expect(await actions.continueInterrupted('ses_a')).toEqual({ ok: true });
      // The session's model, agent and approval mode stay as they are: the body is the text only.
      expect(calls).toEqual([['prompt', 'ses_a', { text: CONTINUE_PROMPT }]]);
      expect(CONTINUE_PROMPT).toBe('Continue where you left off.');
      expect(store.hasFlag('ses_a', 'interrupted')).toBe(false);
    });

    it('only a main session continues; its subagents’ flags clear with it', async () => {
      store.markInterrupted(['ses_a', 'ses_c']);
      expect(await actions.continueInterrupted('ses_c')).toEqual({
        ok: false,
        error: 'Continue the main session; its subagents go on from there.',
      });
      expect(calls).toEqual([]);
      expect(await actions.continueInterrupted('ses_a')).toEqual({ ok: true });
      expect(store.hasFlag('ses_a', 'interrupted')).toBe(false);
      expect(store.hasFlag('ses_c', 'interrupted')).toBe(false);
    });

    it('a message typed into an interrupted session clears the flag too, with its subagents’', async () => {
      store.markInterrupted(['ses_a', 'ses_c']);
      expect((await actions.send('ses_a', 'Go on')).ok).toBe(true);
      expect(store.hasFlag('ses_a', 'interrupted')).toBe(false);
      expect(store.hasFlag('ses_c', 'interrupted')).toBe(false);
    });

    it('refuses a session that is not interrupted, or is gone', async () => {
      expect(await actions.continueInterrupted('ses_a')).toEqual({
        ok: false,
        error: 'This session is not interrupted.',
      });
      expect(await actions.continueInterrupted('ses_gone')).toEqual({
        ok: false,
        error: 'This session is not interrupted.',
      });
      expect(calls).toEqual([]);
    });

    it('a double Continue sends one prompt', async () => {
      store.setFlag('ses_a', 'interrupted', true);
      let release = () => undefined as void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = actions.continueInterrupted('ses_a');
      expect(await actions.continueInterrupted('ses_a')).toEqual({
        ok: false,
        error: 'A message to this session is already on its way.',
      });
      release();
      expect(await first).toEqual({ ok: true });
      expect(calls).toHaveLength(1);
    });

    it('while not connected says so and keeps the flag; a failed prompt keeps it too', async () => {
      store.setFlag('ses_a', 'interrupted', true);
      const connected = client;
      client = undefined;
      expect(await actions.continueInterrupted('ses_a')).toEqual({
        ok: false,
        error: 'Not connected to OpenCode. Continue once it is connected again.',
      });
      client = connected;
      fail.prompt = new OpenCodeError(500, 'unknown', 'boom', undefined);
      expect((await actions.continueInterrupted('ses_a')).ok).toBe(false);
      expect(store.hasFlag('ses_a', 'interrupted')).toBe(true);
    });
  });

  it('one message at a time: a double Retry, or Retry and Send together, send one prompt', async () => {
    history();
    let release = () => undefined as void;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = actions.retry('ses_a', 'msg_4');
    expect(await actions.retry('ses_a', 'msg_4')).toEqual({
      ok: false,
      error: 'A message to this session is already on its way.',
    });
    expect(await actions.send('ses_a', 'Something else')).toEqual({
      ok: false,
      error: 'A message to this session is already on its way.',
    });
    release();
    expect(await first).toEqual({ ok: true });
    expect(calls).toEqual([['prompt', 'ses_a', { text: 'Fix it' }]]);
    // Once it is on its way, the next one goes.
    gate = undefined;
    expect(await actions.send('ses_a', 'Something else')).toEqual({ ok: true });
  });

  it('Compact and retry sends the message only once the compaction ended well', async () => {
    history();
    const outcome = actions.compactAndRetry('ses_a', 'msg_4');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([['compact', 'ses_a']]);
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    store.applyEvent(ev('session.compaction.ended', { sessionID: 'ses_a' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([['compact', 'ses_a']]);
    store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
    expect(await outcome).toEqual({ ok: true });
    expect(calls).toEqual([
      ['compact', 'ses_a'],
      ['prompt', 'ses_a', { text: 'Fix it' }],
    ]);
  });

  it('Compact and retry sends nothing when the compaction fails or is stopped, and says so', async () => {
    history();
    let outcome = actions.compactAndRetry('ses_a', 'msg_4');
    await vi.advanceTimersByTimeAsync(0);
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    store.applyEvent(
      ev('session.compaction.failed', {
        sessionID: 'ses_a',
        error: { type: 'provider.invalid-request', message: 'too long' },
      }),
    );
    store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
    const failed = {
      ok: false,
      error: 'The session was not compacted, so the message was not sent again.',
    };
    expect(await outcome).toEqual(failed);
    outcome = actions.compactAndRetry('ses_a', 'msg_4');
    await vi.advanceTimersByTimeAsync(0);
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_a', reason: 'user' }));
    expect(await outcome).toEqual(failed);
    expect(calls).toEqual([
      ['compact', 'ses_a'],
      ['compact', 'ses_a'],
    ]);
    calls = [];
    fail.compact = new OpenCodeError(400, 'session.busy', 'busy', undefined);
    expect(await actions.compactAndRetry('ses_a', 'msg_4')).toEqual({
      ok: false,
      error: 'The session was not compacted. OpenCode reported: busy',
    });
    expect(calls).toEqual([['compact', 'ses_a']]);
  });

  it('Compact and retry gives up when the compaction never ends', async () => {
    history();
    const outcome = actions.compactAndRetry('ses_a', 'msg_4');
    await vi.advanceTimersByTimeAsync(COMPACTION_TIMEOUT_MS);
    expect(await outcome).toEqual({
      ok: false,
      error: 'Compaction is taking long; it goes on in OpenCode.',
    });
    expect(calls).toEqual([['compact', 'ses_a']]);
  });

  /** A user message in the inbox of `ses_a`, as OpenCode sends it (SPEC-CHAT-05). */
  const enqueue = (id: string, text: string, payload: Json = {}) =>
    store.applyEvent(
      ev('session.inbox.enqueued', {
        sessionID: 'ses_a',
        inboxID: id,
        item: { type: 'user', payload: { text, ...payload }, delivery: 'queue' },
      }),
    );
  const ids = (n: number) => Array.from({ length: n }, (_, index) => `msg_q${String(index + 1)}`);
  const working = () => store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
  const stopped = () =>
    store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_a', reason: 'user' }));
  /** `n` messages queued while the session worked, then held after a Stop. */
  const held = (n: number) => {
    working();
    for (const id of ids(n)) enqueue(id, `Message ${id}`);
    stopped();
  };

  describe('the queue (SPEC-CHAT-05, -07)', () => {
    it('queues a message while the session works: delivery "queue", the result says queued', async () => {
      working();
      expect(await actions.send('ses_a', 'also add tests')).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'also add tests', delivery: 'queue' }]]);
      // The queued messages of a working session are not held.
      enqueue('msg_q1', 'also add tests');
      expect(actions.held('ses_a')).toEqual([]);
    });

    it('queues a message of 262,144 characters unchanged', async () => {
      working();
      const text = 'x'.repeat(MAX_PROMPT_LENGTH);
      expect(await actions.send('ses_a', text)).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text, delivery: 'queue' }]]);
    });

    it.each([0, 1, 3, 30])(
      'with %i held messages a send without a choice is refused and names how many',
      async (n) => {
        held(n);
        expect(actions.held('ses_a')).toHaveLength(n);
        const outcome = await actions.send('ses_a', 'next');
        if (n === 0) {
          expect(outcome).toEqual({ ok: true });
          expect(calls).toEqual([['prompt', 'ses_a', { text: 'next' }]]);
        } else {
          expect(outcome).toEqual({
            ok: false,
            error: 'Messages are held in this session. Choose whether they are sent first.',
            held: n,
          });
          expect(calls).toEqual([]);
        }
      },
    );

    it('holds the queued messages while a Stop is under way, also before the turn ended', async () => {
      working();
      enqueue('msg_q1', 'one');
      const cancel = actions.cancel('ses_a');
      expect(actions.stopping('ses_a')).toBe(true);
      expect(actions.held('ses_a').map((item) => item.id)).toEqual(['msg_q1']);
      expect((await actions.send('ses_a', 'next')).ok).toBe(false);
      await cancel;
    });

    it('"Send all": the message is queued after the held ones, so they go first', async () => {
      held(3);
      expect(await actions.send('ses_a', 'next', 'send')).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'next', delivery: 'queue' }]]);
    });

    it.each([1, 3, 30])(
      '"Remove held and send" with %i held: removes them, then sends the message alone',
      async (n) => {
        held(n);
        expect(await actions.send('ses_a', 'next', 'remove')).toEqual({ ok: true });
        expect(calls.filter(([name]) => name === 'cancelInbox')).toHaveLength(n);
        expect(calls.at(-1)).toEqual(['prompt', 'ses_a', { text: 'next' }]);
        expect(actions.held('ses_a')).toEqual([]);
      },
    );

    it('"Remove held and send" sends nothing when a held message is not removed', async () => {
      held(3);
      failIds.add('msg_q2');
      expect(await actions.send('ses_a', 'next', 'remove')).toEqual({
        ok: false,
        error: '1 of 3 held messages were not removed, so the message was not sent.',
      });
      expect(calls.some(([name]) => name === 'prompt')).toBe(false);
      expect(warn.mock.calls).toEqual([
        ['Removing queued messages failed for 1 of 3: server.error'],
      ]);
    });

    it('Remove: DELETE of the item, of the newest without an ID; an unknown one is no longer queued', async () => {
      working();
      enqueue('msg_q1', 'one');
      enqueue('msg_q2', 'two');
      expect(await actions.removeQueued('ses_a', 'msg_q1')).toEqual({ ok: true });
      expect(await actions.removeQueued('ses_a', undefined)).toEqual({ ok: true });
      expect(await actions.removeQueued('ses_a', 'msg_q1')).toEqual({
        ok: false,
        error: 'This message is no longer queued.',
      });
      expect(calls).toEqual([
        ['cancelInbox', 'ses_a', 'msg_q1'],
        ['cancelInbox', 'ses_a', 'msg_q2'],
      ]);
    });

    it("Remove reports OpenCode's error and logs its type only", async () => {
      working();
      enqueue('msg_q1', 'a secret plan');
      fail.cancelInbox = new OpenCodeError(400, 'inbox.invalid', 'Bad ID', undefined);
      expect(await actions.removeQueued('ses_a', 'msg_q1')).toEqual({
        ok: false,
        error: 'The queued message was not removed. OpenCode reported: Bad ID',
      });
      expect(warn.mock.calls).toEqual([['Removing a queued message failed: inbox.invalid']]);
    });

    it('Remove all: 0, 1, 200 and 1000 messages; a partial failure says how many stayed', async () => {
      expect(await actions.removeAllQueued('ses_a')).toEqual({
        ok: false,
        error: 'There are no queued messages.',
      });
      for (const n of [1, 200, 1000]) {
        calls = [];
        held(n);
        expect(await actions.removeAllQueued('ses_a')).toEqual({ ok: true });
        expect(calls).toHaveLength(n);
        expect(store.inbox('ses_a')).toEqual([]);
      }
      held(200);
      failIds.add('msg_q7').add('msg_q190');
      expect(await actions.removeAllQueued('ses_a')).toEqual({
        ok: false,
        error: '2 of 200 queued messages were not removed.',
      });
      expect(store.inbox('ses_a').map((item) => item.id)).toEqual(['msg_q7', 'msg_q190']);
    });

    it('Remove all sends at most 4 requests at a time', async () => {
      held(30);
      let running = 0;
      let most = 0;
      if (!client) throw new Error('no client');
      client.cancelInbox = async (sessionID, inboxID) => {
        running++;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 10));
        running--;
        onCancel(sessionID, inboxID);
      };
      const outcome = actions.removeAllQueued('ses_a');
      await vi.advanceTimersByTimeAsync(1000);
      expect(await outcome).toEqual({ ok: true });
      expect(most).toBe(4);
    });

    it('Edit gives back the text, the files as chips (file, folder, lines) and the subagents', async () => {
      working();
      enqueue('msg_q1', 'Check these', {
        files: [
          {
            mime: 'text/plain',
            name: 'a.ts',
            data: 'c2VjcmV0',
            source: { type: 'uri', uri: 'file:///w/a.ts' },
          },
          {
            mime: 'application/x-directory',
            name: 'src',
            source: { type: 'uri', uri: 'file:///w/src' },
          },
          {
            mime: 'text/plain',
            name: 'b.ts',
            source: { type: 'uri', uri: 'file:///w/b.ts?start=3&end=9' },
          },
          { mime: 'text/plain', name: 'web', source: { type: 'uri', uri: 'https://example.com/' } },
        ],
        agents: [{ name: 'explore', mention: { start: 0, end: 8 } }],
      });
      expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
        ok: true,
        text: 'Check these',
        contextItems: [
          { kind: 'file', uri: 'file:///w/a.ts', label: 'a.ts' },
          { kind: 'folder', uri: 'file:///w/src', label: 'src' },
          { kind: 'selection', uri: 'file:///w/b.ts', label: 'b.ts:3-9', start: 3, end: 9 },
          { kind: 'agent', name: 'explore', label: 'explore' },
        ],
      });
      expect(calls).toEqual([['cancelInbox', 'ses_a', 'msg_q1']]);
    });

    it('Edit of a message of 262,144 characters gives it back whole', async () => {
      working();
      const text = `${'y'.repeat(MAX_PROMPT_LENGTH - 1)}z`;
      enqueue('msg_q1', text);
      const outcome = await actions.editQueued('ses_a', undefined);
      expect(outcome.ok && outcome.text).toBe(text);
    });

    it('Edit racing the delivery: the message was sent, nothing is given back', async () => {
      working();
      enqueue('msg_q1', 'too late');
      // OpenCode delivered it just before the DELETE, which is 204 without an event (probe P3).
      onCancel = (sessionID, inboxID) =>
        store.applyEvent(ev('session.inbox.delivered', { sessionID, inboxID }));
      expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
        ok: false,
        error: 'The message was sent before it could be edited.',
      });
    });

    it('Edit without an event asks OpenCode for the inbox after 5 s', async () => {
      working();
      enqueue('msg_q1', 'one');
      onCancel = () => undefined;
      // Gone from the inbox, not delivered: the event was lost.
      let outcome = actions.editQueued('ses_a', 'msg_q1');
      await vi.advanceTimersByTimeAsync(5000);
      expect(await outcome).toEqual({ ok: true, text: 'one', contextItems: [] });
      // Still listed: not removed.
      listed = [{ id: 'msg_q1', type: 'user' }];
      outcome = actions.editQueued('ses_a', 'msg_q1');
      await vi.advanceTimersByTimeAsync(5000);
      expect(await outcome).toEqual({ ok: false, error: 'The queued message was not removed.' });
      // The list failed too.
      fail.inbox = new OpenCodeError(0, 'NetworkError', 'offline', undefined);
      outcome = actions.editQueued('ses_a', 'msg_q1');
      await vi.advanceTimersByTimeAsync(5000);
      expect(await outcome).toEqual({
        ok: false,
        error: 'It is not known whether the queued message was removed.',
      });
    });

    it('Edit of a message that is not queued, or without a connection, changes nothing', async () => {
      expect(await actions.editQueued('ses_a', 'msg_q9')).toEqual({
        ok: false,
        error: 'This message is no longer queued.',
      });
      client = undefined;
      expect(await actions.editQueued('ses_a', 'msg_q9')).toEqual({
        ok: false,
        error: 'Not connected to OpenCode.',
      });
      expect(calls).toEqual([]);
    });

    it.each([1, 3, 30])('"Send queue now" with %i held steers the oldest', async (n) => {
      held(n);
      expect(await actions.sendQueueNow('ses_a')).toEqual({ ok: true });
      expect(calls).toEqual([['steerInbox', 'ses_a', 'msg_q1']]);
    });

    it('"Send queue now" needs held messages, an idle session and no Stop under way', async () => {
      expect(await actions.sendQueueNow('ses_a')).toEqual({
        ok: false,
        error: 'There are no held messages.',
      });
      working();
      enqueue('msg_q1', 'one');
      expect(await actions.sendQueueNow('ses_a')).toEqual({
        ok: false,
        error: 'OpenCode is working on this session; the queue is sent after the answer.',
      });
      const cancel = actions.cancel('ses_a');
      expect(await actions.sendQueueNow('ses_a')).toEqual({
        ok: false,
        error: 'The session is still stopping. Try again once it stopped.',
      });
      await cancel;
      stopped();
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      fail.steerInbox = new OpenCodeError(409, 'inbox.conflict', 'Not held', undefined);
      expect(await actions.sendQueueNow('ses_a')).toEqual({
        ok: false,
        error: 'The held messages were already sent or removed.',
      });
      client = undefined;
      expect(await actions.sendQueueNow('ses_a')).toEqual({
        ok: false,
        error: 'Not connected to OpenCode.',
      });
    });
  });

  describe('Compact (SPEC-SES-02, FR-SES-06)', () => {
    it('compacts an idle session, answers once the compaction ended, and is quiet about it', async () => {
      history();
      const outcome = actions.compact('ses_a');
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([['compact', 'ses_a']]);
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.compaction.started', { sessionID: 'ses_a', reason: 'manual' }));
      expect(store.compacting('ses_a')).toBe(true);
      store.applyEvent(ev('session.compaction.ended', { sessionID: 'ses_a' }));
      expect(store.compacting('ses_a')).toBe(false);
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      expect(await outcome).toEqual({ ok: true });
      // No message is sent: only the compaction.
      expect(calls).toEqual([['compact', 'ses_a']]);
    });

    it('works on an empty session, 0 messages', async () => {
      const outcome = actions.compact('ses_a');
      await vi.advanceTimersByTimeAsync(0);
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.compaction.ended', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      expect(await outcome).toEqual({ ok: true });
    });

    it('is refused while the session or one of its subagents works: nothing is sent', async () => {
      history();
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      const refused = {
        ok: false,
        error: 'OpenCode is still working on this session. Wait for it or stop it.',
      };
      expect(await actions.compact('ses_a')).toEqual(refused);
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
      expect(await actions.compact('ses_a')).toEqual(refused);
      expect(calls).toEqual([]);
    });

    it('says so when the compaction fails or is stopped, and when OpenCode refuses it', async () => {
      history();
      let outcome = actions.compact('ses_a');
      await vi.advanceTimersByTimeAsync(0);
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.compaction.started', { sessionID: 'ses_a', reason: 'manual' }));
      store.applyEvent(
        ev('session.compaction.failed', {
          sessionID: 'ses_a',
          error: { type: 'compaction.failed', message: 'no summary' },
        }),
      );
      expect(store.compacting('ses_a')).toBe(false);
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      expect(await outcome).toEqual({ ok: false, error: 'The session was not compacted.' });
      outcome = actions.compact('ses_a');
      await vi.advanceTimersByTimeAsync(0);
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.compaction.started', { sessionID: 'ses_a', reason: 'manual' }));
      store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_a', reason: 'user' }));
      // An interrupt ends the execution: the compaction is over for the chat editor too.
      expect(store.compacting('ses_a')).toBe(false);
      expect(await outcome).toEqual({ ok: false, error: 'The session was not compacted.' });
      calls = [];
      fail.compact = new OpenCodeError(400, 'session.busy', 'busy', undefined);
      expect(await actions.compact('ses_a')).toEqual({
        ok: false,
        error: 'The session was not compacted. OpenCode reported: busy',
      });
    });

    it('says so when the session is deleted meanwhile, and when it is not connected', async () => {
      history();
      const outcome = actions.compact('ses_a');
      await vi.advanceTimersByTimeAsync(0);
      store.applyEvent(ev('session.deleted', { sessionID: 'ses_a' }));
      expect(await outcome).toEqual({ ok: false, error: 'This session was deleted.' });
      expect(store.compacting('ses_a')).toBe(false);
      client = undefined;
      expect(await actions.compact('ses_a')).toMatchObject({ ok: false });
    });

    it('one at a time: a second Compact while the first is on its way is refused, and a message waits too', async () => {
      history();
      const first = actions.compact('ses_a');
      await vi.advanceTimersByTimeAsync(0);
      expect(await actions.compact('ses_a')).toEqual({
        ok: false,
        error: 'A compaction of this session is already on its way.',
      });
      expect(await actions.send('ses_a', 'Meanwhile')).toEqual({
        ok: false,
        error: 'A compaction of this session is already on its way.',
      });
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.compaction.ended', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      expect(await first).toEqual({ ok: true });
      expect(calls).toEqual([['compact', 'ses_a']]);
    });

    it('gives up when the compaction never ends', async () => {
      history();
      const outcome = actions.compact('ses_a');
      await vi.advanceTimersByTimeAsync(COMPACTION_TIMEOUT_MS);
      // Its own outcome, not "not compacted": the compaction may still end well in OpenCode.
      expect(await outcome).toEqual({
        ok: false,
        error: 'Compaction is taking long; it goes on in OpenCode.',
      });
      // The wait is over: the next Compact is not refused as "already on its way".
      expect(store.compacting('ses_a')).toBe(false);
    });

    it('shows the message of OpenCode as plain text, and logs only a plain error type', async () => {
      history();
      fail.compact = new OpenCodeError(
        400,
        'bad [x](command:y)',
        'busy [x](command:y) $(zap) \u202e',
        undefined,
      );
      expect(await actions.compact('ses_a')).toEqual({
        ok: false,
        error:
          'The session was not compacted. OpenCode reported: busy ［x］(command:y) \\$(zap) \\u{202E}',
      });
      expect(warn.mock.calls).toEqual([['Compacting a session failed: Error']]);
    });

    it('a message during a compaction is told about the compaction, and Compact during a send about the message', async () => {
      history();
      let release = () => undefined as void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sending = actions.send('ses_a', 'First');
      expect(await actions.compact('ses_a')).toEqual({
        ok: false,
        error: 'A message to this session is already on its way.',
      });
      release();
      expect(await sending).toEqual({ ok: true });
    });
  });
});
