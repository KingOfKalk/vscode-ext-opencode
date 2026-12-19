// SPEC-CHAT-05, -07, -16: Send, Stop, Retry and Compact and retry with a fake client and a real
// store; the error type mapping of the error block.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import {
  type ActionClient,
  ChatActionRunner,
  type ContextPreparer,
  COMPACTION_TIMEOUT_MS,
  CONTINUE_PROMPT,
} from '../../src/chat/actions';
import { errorCause, viewError } from '../../src/chat/errors';
import { RECHECK_MS } from '../../src/chat/cancel';
import type { ContextRecheck } from '../../src/chat/contextCommands';
import { type ContextItem, MAX_PROMPT_LENGTH } from '../../src/chat/protocol';
import { type RevertClient, RevertPlanner } from '../../src/review/revert';
import { RevertGate, SEND_MARK_MS } from '../../src/review/revertGate';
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
    Record<
      'prompt' | 'interrupt' | 'compact' | 'cancelInbox' | 'steerInbox' | 'inbox' | 'command',
      Error
    >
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
  /** The sessions a chat editor has open: the store reduces the history of these only. */
  let open: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    open = ['ses_a'];
    store.registerOpenSessions(() => open);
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
    const call = (
      name: 'prompt' | 'interrupt' | 'compact' | 'steerInbox' | 'command',
      ...args: unknown[]
    ) => {
      calls.push([name, ...args]);
      const error = fail[name];
      if (error) return Promise.reject(error);
      return (name === 'prompt' || name === 'command') && gate
        ? gate.then(() => undefined)
        : Promise.resolve(undefined);
    };
    client = {
      prompt: (sessionID, body) => call('prompt', sessionID, body),
      interrupt: (sessionID) => call('interrupt', sessionID),
      compact: (sessionID) => call('compact', sessionID),
      command: (sessionID, body) => call('command', sessionID, body).then(() => undefined),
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

  describe('context items (SPEC-CHAT-09, #168)', () => {
    const a: ContextItem = { kind: 'file', uri: 'file:///work/a.ts', label: 'a.ts' };
    const agent: ContextItem = { kind: 'agent', name: 'explore', label: 'explore' };
    let asked: { text: string; items: readonly ContextItem[]; inline: boolean }[];
    let answer: Awaited<ReturnType<ContextPreparer>>;
    const withContext = () =>
      new ChatActionRunner({
        store,
        client: () => client,
        log: { debug: () => undefined, warn },
        t: format,
        context: (text, items, { inline }) => {
          asked.push({ text, items, inline });
          return Promise.resolve(answer);
        },
      });

    beforeEach(() => {
      asked = [];
      answer = {
        ok: true,
        text: 'Look\n\nb.ts (unsaved)',
        files: [{ uri: 'file:///work/a.ts' }],
        agents: [{ name: 'explore' }],
      };
    });

    it('sends the checked files and agents with the text, unsaved text inline', async () => {
      const runner = withContext();
      expect(await runner.send('ses_a', 'Look', [a, agent])).toEqual({ ok: true });
      expect(asked).toEqual([{ text: 'Look', items: [a, agent], inline: true }]);
      expect(calls).toEqual([
        [
          'prompt',
          'ses_a',
          {
            text: 'Look\n\nb.ts (unsaved)',
            files: [{ uri: 'file:///work/a.ts' }],
            agents: [{ name: 'explore' }],
          },
        ],
      ]);
      runner.dispose();
    });

    it('sends 0 items as the text alone, without asking the check', async () => {
      const runner = withContext();
      expect(await runner.send('ses_a', 'Look', [])).toEqual({ ok: true });
      expect(asked).toEqual([]);
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'Look' }]]);
      runner.dispose();
    });

    it('sends nothing when the check refuses an item, and says why; nothing without a check', async () => {
      answer = { ok: false, error: 'a.ts is no file or folder in the workspace.' };
      const runner = withContext();
      expect(await runner.send('ses_a', 'Look', [a])).toEqual({
        ok: false,
        error: 'a.ts is no file or folder in the workspace.',
      });
      expect(await actions.send('ses_a', 'Look', [a])).toEqual({
        ok: false,
        error: 'Context items cannot be sent from here.',
      });
      expect(calls).toEqual([]);
      runner.dispose();
    });

    it('Retry sends the stored files and agents again, by URI, checked again (F11)', async () => {
      store.applyHistory(
        'ses_a',
        [
          {
            id: 'msg_4',
            type: 'assistant',
            time: { created: 4, completed: 5 },
            error: { type: 'provider.auth', message: 'Invalid API key' },
          },
          {
            id: 'msg_3',
            type: 'user',
            text: 'Fix it',
            time: { created: 3 },
            files: [
              {
                data: 'QQ==',
                mime: 'text/plain',
                name: 'a.ts',
                source: { type: 'uri', uri: 'file:///work/a.ts?start=2&end=4' },
              },
            ],
            agents: [{ name: 'explore' }],
          },
        ],
        [],
      );
      const runner = withContext();
      expect(await runner.retry('ses_a', 'msg_4')).toEqual({ ok: true });
      expect(asked).toEqual([
        {
          text: 'Fix it',
          items: [
            { kind: 'selection', uri: 'file:///work/a.ts', label: 'a.ts', start: 2, end: 4 },
            agent,
          ],
          inline: false,
        },
      ]);
      answer = { ok: false, error: 'gone' };
      expect(await runner.retry('ses_a', 'msg_4')).toEqual({ ok: false, error: 'gone' });
      expect(calls.filter(([name]) => name === 'prompt')).toHaveLength(1);
      runner.dispose();
    });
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

  describe("a message to a subagent's session (SPEC-SUB-06, FR-SUB-07.4, #299)", () => {
    const refused = {
      ok: false,
      error: 'The subagent is working. Send your message when it is done, or stop it first.',
    };

    it('refuses a send and a command to a subagent that works (busy), however the page thinks; nothing is posted', async () => {
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
      expect(await actions.send('ses_c', 'hello')).toEqual(refused);
      expect(await actions.command('ses_c', 'init', '')).toEqual(refused);
      expect(calls).toEqual([]);
    });

    it('refuses while it retries too (server status retry)', async () => {
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
      store.applyEvent(
        ev('session.retry.scheduled', {
          sessionID: 'ses_c',
          attempt: 2,
          at: 5000,
          error: { type: 'provider.transport', message: 'x' },
        }),
      );
      expect(store.serverStatus('ses_c')).toBe('retry');
      expect(await actions.send('ses_c', 'hello')).toEqual(refused);
      expect(calls).toEqual([]);
    });

    it('sends to an idle subagent as a plain prompt, not queued', async () => {
      expect(await actions.send('ses_c', 'one more thing')).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_c', { text: 'one more thing' }]]);
    });

    it('a working -> idle -> working subagent: the send goes only while it is idle', async () => {
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
      expect(await actions.send('ses_c', 'a')).toEqual(refused);
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_c' }));
      expect(await actions.send('ses_c', 'b')).toEqual({ ok: true });
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
      expect(await actions.send('ses_c', 'c')).toEqual(refused);
      expect(calls).toEqual([['prompt', 'ses_c', { text: 'b' }]]);
    });

    it('a main session that works still queues; a main session with a working subagent still sends', async () => {
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      expect(await actions.send('ses_a', 'queued')).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'queued', delivery: 'queue' }]]);
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
      expect(await actions.send('ses_a', 'meanwhile')).toEqual({ ok: true });
      expect(calls.at(-1)).toEqual(['prompt', 'ses_a', { text: 'meanwhile' }]);
    });

    it('a working grandchild is refused the same way', async () => {
      store.applyEvent(ev('session.created', { sessionID: 'ses_g', parentID: 'ses_c' }));
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_g' }));
      expect(await actions.send('ses_g', 'hello')).toEqual(refused);
    });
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

  it('SPEC-CHAT-07, issue 219: Escape or Stop in an idle session is never "stopping", not for a moment either; nor is one while not connected', async () => {
    const seen: boolean[] = [];
    actions.onDidChangeStopping((id) => seen.push(actions.stopping(id)));
    // Idle (0 working sessions): nothing to stop, nothing told, no hold on the queue.
    const idle = actions.cancel('ses_a');
    expect(actions.stopping('ses_a')).toBe(false);
    expect(await idle).toEqual({ ok: true });
    expect(await actions.cancel('ses_a')).toEqual({ ok: true });
    // Not connected: the same, with its own error.
    const connected = client;
    client = undefined;
    const offline = actions.cancel('ses_a');
    expect(actions.stopping('ses_a')).toBe(false);
    expect(await offline).toEqual({ ok: false, error: 'Not connected to OpenCode.' });
    expect(seen).toEqual([]);
    expect(calls).toEqual([]);
    // One subagent working, a Stop that is real: told on, and told off again.
    client = connected;
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
    const real = actions.cancel('ses_a');
    expect(actions.stopping('ses_a')).toBe(true);
    await real;
    expect(seen[0]).toBe(true);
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

  describe('a revert call of the session still runs (SPEC-CHG-07, #354)', () => {
    const STILL = 'A revert of this session is still running. Try again once it has finished.';
    const HELD =
      'The outcome of a revert of this session is not known yet. Try again once it is clear (2 minutes at most).';
    let reverts: RevertGate;
    let stage: { finish(): void; fail(error: Error): void };
    /** A runner that waits for `reverts`; the stage of `ses_a` is on its way. */
    let runner: ChatActionRunner;

    const start = (sessionID = 'ses_a') => {
      let finish: () => void = () => undefined;
      let fail: (error: Error) => void = () => undefined;
      const call = new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      const tracked = reverts.track(sessionID, () => call);
      void tracked.catch(() => undefined);
      stage = { finish, fail };
    };

    /** The revert the stage stores, as `session.revert.staged` or its answer has it. */
    const staged = (messageID: string) =>
      store.applyEvent(
        ev('session.revert.staged', {
          sessionID: 'ses_a',
          revert: { messageID, files: [] },
        }),
      );

    beforeEach(() => {
      reverts = new RevertGate({ store });
      runner = new ChatActionRunner({
        store,
        client: () => client,
        log: { debug: () => undefined, warn },
        t: format,
        revertGate: reverts,
        revertWaitMs: 5_000,
      });
      const base = client;
      if (!base) throw new Error('no client');
      client = {
        ...base,
        revertCommit: (sessionID) => {
          calls.push(['revertCommit', sessionID]);
          return Promise.resolve();
        },
      };
    });

    afterEach(() => {
      runner.dispose();
      reverts.dispose();
    });

    it('sends at once when none runs (0)', async () => {
      expect(await runner.send('ses_a', 'Now')).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'Now' }]]);
    });

    it('holds the message until the stage has answered, then sends it (1)', async () => {
      start();
      const sent = runner.send('ses_a', 'During the stage');
      await vi.advanceTimersByTimeAsync(4_000);
      expect(calls).toEqual([]);
      stage.finish();
      expect(await sent).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'During the stage' }]]);
    });

    /** The real planner on the same store and gate; its calls to OpenCode as given. */
    const plannerWith = (calls: Partial<RevertClient>) =>
      new RevertPlanner({
        store,
        client: () => ({
          sessionDiff: () => Promise.resolve([]),
          revertStage: () => Promise.resolve(undefined),
          revertClear: () => Promise.resolve(),
          revertCommit: () => Promise.resolve(),
          ...calls,
        }),
        files: {
          root: () => Promise.resolve('/work'),
          read: () => Promise.resolve({ state: 'missing' }),
        },
        log: { debug: () => undefined, warn: () => undefined },
        gate: reverts,
      });

    it('commits the revert the stage stored before the gate freed, then queues the message (planner and runner, review 1, N7)', async () => {
      history();
      let answer: (value: Json) => void = () => undefined;
      const planner = plannerWith({
        revertStage: () =>
          new Promise<Json>((resolve) => {
            answer = resolve;
          }),
      });
      const staging = planner.stage('ses_a', 'msg_3');
      const sent = runner.send('ses_a', 'During the stage');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([]);
      // No `session.revert.staged` yet: only the stage's answer puts the revert in the store.
      answer({ messageID: 'msg_3', files: [] });
      expect(await staging).toEqual({ ok: true });
      expect(await sent).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([
        ['revertCommit', 'ses_a'],
        ['prompt', 'ses_a', { text: 'During the stage', delivery: 'queue' }],
      ]);
    });

    it('sends after a stage that failed, as if none had run', async () => {
      start();
      const sent = runner.send('ses_a', 'During the stage');
      stage.fail(new OpenCodeError(400, 'BadRequest', 'No snapshot', undefined));
      expect(await sent).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'During the stage' }]]);
    });

    it('a stage that timed out keeps the message from going until its event comes (review 1, N2)', async () => {
      start();
      const sent = runner.send('ses_a', 'During the stage');
      await vi.advanceTimersByTimeAsync(1_000);
      stage.fail(new OpenCodeError(0, 'TimeoutError', 'No answer within 30 s.', undefined));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reverts.held('ses_a')).toBe(true);
      expect(calls).toEqual([]);
      // OpenCode finished the stage after all: its event ends the hold, the message commits it.
      staged('msg_1');
      expect(await sent).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([
        ['revertCommit', 'ses_a'],
        ['prompt', 'ses_a', { text: 'During the stage', delivery: 'queue' }],
      ]);
    });

    it('a stage that timed out without an event: the message is refused at the end of its wait', async () => {
      start();
      const sent = runner.send('ses_a', 'During the stage');
      stage.fail(new OpenCodeError(0, 'NetworkError', 'fetch failed', undefined));
      await vi.advanceTimersByTimeAsync(5_000);
      // No call runs any more: the message names the unknown outcome, not a running revert.
      expect(await sent).toEqual({ ok: false, error: HELD });
      expect(warn).toHaveBeenCalledWith(
        'The outcome of a revert of session ses_a is not known: not sending after waiting for it',
      );
      expect(calls).toEqual([]);
      expect(reverts.held('ses_a')).toBe(true);
    });

    it('lets one message wait and refuses the others as a second message always is (n)', async () => {
      start();
      const first = runner.send('ses_a', 'First');
      const others = await Promise.all(
        Array.from({ length: 30 }, (_, index) => runner.send('ses_a', `Other ${String(index)}`)),
      );
      expect(others).toEqual(
        Array.from({ length: 30 }, () => ({
          ok: false,
          error: 'A message to this session is already on its way.',
        })),
      );
      expect(await runner.compact('ses_a')).toEqual({
        ok: false,
        error: 'A message to this session is already on its way.',
      });
      stage.finish();
      expect(await first).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'First' }]]);
    });

    it('gives up after the wait: nothing is sent, the reason is named, the next send works', async () => {
      start();
      const sent = runner.send('ses_a', 'Too late');
      await vi.advanceTimersByTimeAsync(4_999);
      expect(calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await sent).toEqual({ ok: false, error: STILL });
      expect(calls).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        'A revert of session ses_a still runs: not sending after waiting for it',
      );
      expect(reverts.sending('ses_a')).toBe(false);
      // The stage ends late: sends go again.
      stage.finish();
      expect(await runner.send('ses_a', 'Later')).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'Later' }]]);
    });

    it('a stage on its way for another session makes no session wait', async () => {
      start('ses_other');
      expect(await runner.send('ses_a', 'Not blocked')).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'Not blocked' }]]);
      stage.finish();
    });

    it('refuses a message that is too long at once, and sends one of the longest length after the wait', async () => {
      start();
      expect(await runner.send('ses_a', 'x'.repeat(MAX_PROMPT_LENGTH + 1))).toEqual({
        ok: false,
        error: `The message is too long: ${String(MAX_PROMPT_LENGTH)} characters at most.`,
      });
      const longest = 'x'.repeat(MAX_PROMPT_LENGTH);
      const sent = runner.send('ses_a', longest);
      stage.finish();
      expect(await sent).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: longest }]]);
    });

    it('marks the send from the end of the wait until OpenCode answered it: a revert call is refused meanwhile (review 1, N1)', async () => {
      let release = () => undefined as void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sent = runner.send('ses_a', 'On its way');
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'On its way' }]]);
      expect(reverts.sending('ses_a')).toBe(true);
      expect(reverts.sending('ses_other')).toBe(false);
      release();
      expect(await sent).toEqual({ ok: true });
      // OpenCode answered; the mark stays until the store shows the turn (review 2, finding 3).
      expect(reverts.sending('ses_a')).toBe(true);
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      expect(reverts.sending('ses_a')).toBe(false);
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      // A send that fails ends its mark too.
      gate = undefined;
      fail.prompt = new OpenCodeError(500, 'unknown', 'boom', undefined);
      expect((await runner.send('ses_a', 'Fails')).ok).toBe(false);
      expect(reverts.sending('ses_a')).toBe(false);
    });

    it('a command, a Continue, Retry, Compact and "Compact and retry" wait for it too', async () => {
      start();
      const command = runner.command('ses_a', 'init', 'now');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([]);
      stage.finish();
      expect(await command).toEqual({ ok: true });
      expect(calls.map(([name]) => name)).toEqual(['command']);

      calls.length = 0;
      store.setFlag('ses_a', 'interrupted', true);
      start();
      const resumed = runner.continueInterrupted('ses_a');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([]);
      stage.finish();
      expect(await resumed).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: CONTINUE_PROMPT }]]);

      calls.length = 0;
      history();
      start();
      const retried = runner.retry('ses_a', 'msg_4');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([]);
      stage.finish();
      expect(await retried).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'Fix it' }]]);

      calls.length = 0;
      start();
      const compacting = runner.compact('ses_a');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([]);
      stage.finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([['compact', 'ses_a']]);
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.compaction.ended', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      expect(await compacting).toEqual({ ok: true });

      calls.length = 0;
      start();
      const again = runner.compactAndRetry('ses_a', 'msg_4');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await again).toEqual({ ok: false, error: STILL });
      expect(calls).toEqual([]);
      stage.finish();
    });

    it('Retry and "Compact and retry" choose their message after the wait: one the revert reverted is not sent (review 1, N4)', async () => {
      history();
      for (const action of [
        () => runner.retry('ses_a', 'msg_4'),
        () => runner.compactAndRetry('ses_a', 'msg_4'),
      ]) {
        store.applyEvent(ev('session.revert.cleared', { sessionID: 'ses_a' }));
        start();
        const outcome = action();
        await vi.advanceTimersByTimeAsync(1_000);
        // `/undo` back to before the failed turn's message.
        staged('msg_3');
        stage.finish();
        expect(await outcome).toEqual({ ok: false, error: 'This message was reverted.' });
        expect(calls).toEqual([]);
      }
      // A boundary after the message leaves it: it is sent again (its prompt commits the revert).
      staged('msg_4');
      expect(await runner.retry('ses_a', 'msg_4')).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'Fix it' }]]);
    });

    it('held messages go once the stage has answered, after the commit; they are refused when the wait ends first', async () => {
      held(3);
      start();
      const queue = runner.sendQueueNow('ses_a');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([]);
      staged('msg_1');
      stage.finish();
      expect(await queue).toEqual({ ok: true });
      expect(calls).toEqual([
        ['revertCommit', 'ses_a'],
        ['steerInbox', 'ses_a', 'msg_q1'],
      ]);

      calls.length = 0;
      start();
      const late = runner.sendQueueNow('ses_a');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await late).toEqual({ ok: false, error: STILL });
      expect(calls).toEqual([]);
      stage.finish();
    });

    it('waits for an Undo revert: after its 204 the store has no revert, so nothing is made final (review 1, N7, N8)', async () => {
      staged('msg_1');
      let answer: () => void = () => undefined;
      const planner = plannerWith({
        revertClear: () =>
          new Promise<void>((resolve) => {
            answer = resolve;
          }),
      });
      const clearing = planner.clear('ses_a');
      const sent = runner.send('ses_a', 'After the undo');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([]);
      answer();
      expect(await clearing).toEqual({ ok: true });
      expect(await sent).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'After the undo' }]]);
      expect(store.session('ses_a')?.revert).toBeUndefined();
    });

    it('waits for a commit of the revert too', async () => {
      staged('msg_1');
      let answer: () => void = () => undefined;
      const planner = plannerWith({
        revertCommit: () =>
          new Promise<void>((resolve) => {
            answer = resolve;
          }),
      });
      const committing = planner.commit('ses_a');
      const sent = runner.send('ses_a', 'After the commit');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([]);
      // `session.revert.committed` came with the 204.
      store.applyEvent(ev('session.revert.committed', { sessionID: 'ses_a', to: 'msg_1' }));
      answer();
      expect(await committing).toEqual({ ok: true });
      expect(await sent).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'After the commit' }]]);
    });

    it('a revert from the planner is refused while the message is still on its way, and goes once it was answered (review 1, N1)', async () => {
      history();
      let release = () => undefined as void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stages: string[] = [];
      const planner = plannerWith({
        revertStage: (_sessionID, messageID) => {
          stages.push(messageID);
          return Promise.resolve({ messageID, files: [] });
        },
      });
      const sent = runner.send('ses_a', 'On its way');
      await vi.advanceTimersByTimeAsync(0);
      expect(await planner.stage('ses_a', 'msg_3')).toEqual({ ok: false, reason: 'sending' });
      expect(await planner.clear('ses_a')).toEqual({ ok: false, reason: 'sending' });
      expect(stages).toEqual([]);
      release();
      expect(await sent).toEqual({ ok: true });
      // Answered, but the stream has not told the turn yet: still refused (review 2, finding 3).
      expect(await planner.stage('ses_a', 'msg_3')).toEqual({ ok: false, reason: 'sending' });
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      expect(await planner.stage('ses_a', 'msg_3')).toEqual({ ok: true });
      expect(stages).toEqual(['msg_3']);
    });

    describe('the mark lasts until the store shows the turn (review 2, finding 3)', () => {
      it('keeps it SEND_MARK_MS at most when the stream tells nothing, then frees it', async () => {
        expect(await runner.send('ses_a', 'Quiet stream')).toEqual({ ok: true });
        expect(reverts.sending('ses_a')).toBe(true);
        await vi.advanceTimersByTimeAsync(SEND_MARK_MS - 1);
        expect(reverts.sending('ses_a')).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
        expect(reverts.sending('ses_a')).toBe(false);
        // Another session's turn ends nothing.
        expect(await runner.send('ses_a', 'Again')).toEqual({ ok: true });
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
        expect(reverts.sending('ses_a')).toBe(true);
      });

      it('frees it at once when the session works already, or its turn ended during the call', async () => {
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
        expect(await runner.send('ses_a', 'Queued')).toEqual({ ok: true, queued: true });
        expect(reverts.sending('ses_a')).toBe(false);
        store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));

        let release = () => undefined as void;
        gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const sent = runner.send('ses_a', 'Fast turn');
        await vi.advanceTimersByTimeAsync(1);
        // The whole turn ran before OpenCode's answer came.
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
        store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
        expect(reverts.sending('ses_a')).toBe(true);
        release();
        expect(await sent).toEqual({ ok: true });
        expect(reverts.sending('ses_a')).toBe(false);
      });

      it('a command and held messages keep it too; a send that failed or timed out frees it at once', async () => {
        expect(await runner.command('ses_a', 'init', 'now')).toEqual({ ok: true });
        expect(reverts.sending('ses_a')).toBe(true);
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
        expect(reverts.sending('ses_a')).toBe(false);
        store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));

        held(2);
        expect(await runner.sendQueueNow('ses_a')).toEqual({ ok: true });
        expect(reverts.sending('ses_a')).toBe(true);
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
        expect(reverts.sending('ses_a')).toBe(false);
        store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));

        for (const error of [
          new OpenCodeError(500, 'unknown', 'boom', undefined),
          new OpenCodeError(0, 'TimeoutError', 'No answer within 30 s.', undefined),
        ]) {
          fail.prompt = error;
          expect((await runner.send('ses_a', 'Fails')).ok).toBe(false);
          expect(reverts.sending('ses_a')).toBe(false);
        }
        fail.command = new OpenCodeError(500, 'unknown', 'boom', undefined);
        expect((await runner.command('ses_a', 'init', 'now')).ok).toBe(false);
        expect(reverts.sending('ses_a')).toBe(false);
      });

      it('frees it when the session is gone', async () => {
        expect(await runner.send('ses_a', 'Then deleted')).toEqual({ ok: true });
        expect(reverts.sending('ses_a')).toBe(true);
        store.applyEvent(ev('session.deleted', { sessionID: 'ses_a' }));
        expect(reverts.sending('ses_a')).toBe(false);
      });

      it('ends every mark on dispose, and leaves no timer (n sessions)', async () => {
        const ids = Array.from({ length: 50 }, (_, index) => `ses_n${String(index)}`);
        store.applySnapshot({
          sessions: ids.map((id, index) => ({ id, time: { created: index, updated: index } })),
          active: {},
          permissions: [],
          forms: [],
          messages: new Map(),
          inbox: new Map(),
        });
        const before = vi.getTimerCount();
        for (const id of ids) expect(await runner.send(id, 'Hello')).toEqual({ ok: true });
        expect(ids.every((id) => reverts.sending(id))).toBe(true);
        expect(vi.getTimerCount()).toBe(before + ids.length);
        runner.dispose();
        expect(ids.some((id) => reverts.sending(id))).toBe(false);
        expect(vi.getTimerCount()).toBe(before);
      });
    });

    it('waits for nothing without a gate (the tests above, and every other runner)', async () => {
      start();
      expect(await actions.send('ses_a', 'No gate')).toEqual({ ok: true });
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

  describe('a staged revert is made final before a send (SPEC-CHG-07, decision 12 of #16)', () => {
    let commitFails: Error | undefined;
    /** The commit wakes the session (a waiting subagent result goes on). */
    let commitWakes = false;
    const staged = () =>
      store.applyEvent(
        ev('session.revert.staged', {
          sessionID: 'ses_a',
          revert: { messageID: 'msg_1', files: [] },
        }),
      );

    beforeEach(() => {
      commitFails = undefined;
      commitWakes = false;
      const base = client;
      if (!base) throw new Error('no client');
      client = {
        ...base,
        revertCommit: (sessionID) => {
          calls.push(['revertCommit', sessionID]);
          if (commitFails) return Promise.reject(commitFails);
          if (commitWakes) working();
          return Promise.resolve();
        },
      };
    });

    it('commits nothing without a staged revert', async () => {
      expect(await actions.send('ses_a', 'next')).toEqual({ ok: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'next' }]]);
    });

    it('commits the revert, then queues the message: the commit may wake the session', async () => {
      staged();
      expect(await actions.send('ses_a', 'next')).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([
        ['revertCommit', 'ses_a'],
        ['prompt', 'ses_a', { text: 'next', delivery: 'queue' }],
      ]);
    });

    it('queues the message when the wake-up after the commit arrives after its answer (U1, #41)', async () => {
      staged();
      const base = client;
      if (!base) throw new Error('no client');
      client = {
        ...base,
        revertCommit: (sessionID) => {
          calls.push(['revertCommit', sessionID]);
          // The stream lags behind the API: the wake-up comes after the 204.
          setTimeout(working, 0);
          return Promise.resolve();
        },
      };
      const outcome = actions.send('ses_a', 'next');
      await vi.advanceTimersByTimeAsync(0);
      expect(await outcome).toEqual({ ok: true, queued: true });
      expect(calls.at(-1)).toEqual(['prompt', 'ses_a', { text: 'next', delivery: 'queue' }]);
    });

    it('queues the message after "Remove held and send" committed a revert', async () => {
      held(2);
      staged();
      expect(await actions.send('ses_a', 'next', [], 'remove')).toEqual({ ok: true, queued: true });
      expect(calls.at(-1)).toEqual(['prompt', 'ses_a', { text: 'next', delivery: 'queue' }]);
    });

    it.each([1, 3, 30])('commits it before "Send queue now" steers %i held', async (n) => {
      held(n);
      staged();
      expect(await actions.sendQueueNow('ses_a')).toEqual({ ok: true });
      expect(calls).toEqual([
        ['revertCommit', 'ses_a'],
        ['steerInbox', 'ses_a', 'msg_q1'],
      ]);
    });

    it('commits it before "Send all" and after "Remove held and send" removed them', async () => {
      held(3);
      staged();
      expect(await actions.send('ses_a', 'next', [], 'send')).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([
        ['revertCommit', 'ses_a'],
        ['prompt', 'ses_a', { text: 'next', delivery: 'queue' }],
      ]);
    });

    it('commits it before "Remove held and send" removes the held ones', async () => {
      held(2);
      staged();
      expect(await actions.send('ses_a', 'next', [], 'remove')).toEqual({ ok: true, queued: true });
      expect(calls.map(([name]) => name)).toEqual([
        'revertCommit',
        'cancelInbox',
        'cancelInbox',
        'prompt',
      ]);
    });

    it.each([1, 3, 30])(
      'a failed commit before "Remove held and send" keeps the %i held messages',
      async (n) => {
        held(n);
        staged();
        commitFails = new OpenCodeError(400, 'BadRequest', 'No revert', undefined);
        expect(await actions.send('ses_a', 'next', [], 'remove')).toMatchObject({ ok: false });
        expect(calls).toEqual([['revertCommit', 'ses_a']]);
        expect(actions.held('ses_a')).toHaveLength(n);
      },
    );

    it('reads whether the session works after the commit: one the commit woke gets the message queued', async () => {
      staged();
      commitWakes = true;
      expect(await actions.send('ses_a', 'next')).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([
        ['revertCommit', 'ses_a'],
        ['prompt', 'ses_a', { text: 'next', delivery: 'queue' }],
      ]);
    });

    it('commits it before a compaction; a failed commit compacts nothing', async () => {
      staged();
      const outcome = actions.compact('ses_a');
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([
        ['revertCommit', 'ses_a'],
        ['compact', 'ses_a'],
      ]);
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.compaction.ended', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      expect(await outcome).toEqual({ ok: true });
      calls.length = 0;
      staged();
      commitFails = new OpenCodeError(400, 'BadRequest', 'No revert', undefined);
      expect(await actions.compact('ses_a')).toMatchObject({ ok: false });
      expect(calls).toEqual([['revertCommit', 'ses_a']]);
    });

    it('sends nothing when the commit fails, and says why', async () => {
      held(2);
      staged();
      commitFails = new OpenCodeError(400, 'BadRequest', 'No revert', undefined);
      const refused = {
        ok: false,
        error:
          'The revert could not be made final, so nothing was sent. OpenCode reported: No revert',
      };
      expect(await actions.send('ses_a', 'next', [], 'send')).toEqual(refused);
      expect(await actions.sendQueueNow('ses_a')).toEqual(refused);
      expect(calls).toEqual([
        ['revertCommit', 'ses_a'],
        ['revertCommit', 'ses_a'],
      ]);
      expect(warn).toHaveBeenCalledWith('Making a revert final failed: BadRequest');
    });

    it('commits nothing while the session works: a queued message waits for the answer', async () => {
      staged();
      working();
      expect(await actions.send('ses_a', 'next')).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'next', delivery: 'queue' }]]);
    });
  });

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
      expect(await actions.send('ses_a', 'next', [], 'send')).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([['prompt', 'ses_a', { text: 'next', delivery: 'queue' }]]);
    });

    it.each([1, 3, 30])(
      '"Remove held and send" with %i held: removes them, then sends the message alone',
      async (n) => {
        held(n);
        expect(await actions.send('ses_a', 'next', [], 'remove')).toEqual({ ok: true });
        expect(calls.filter(([name]) => name === 'cancelInbox')).toHaveLength(n);
        expect(calls.at(-1)).toEqual(['prompt', 'ses_a', { text: 'next' }]);
        expect(actions.held('ses_a')).toEqual([]);
      },
    );

    it('"Remove held and send" sends nothing when a held message is not removed', async () => {
      held(3);
      failIds.add('msg_q2');
      expect(await actions.send('ses_a', 'next', [], 'remove')).toEqual({
        ok: false,
        error: '1 of 3 held messages were not removed, so the message was not sent.',
      });
      expect(calls.some(([name]) => name === 'prompt')).toBe(false);
      expect(warn.mock.calls).toEqual([
        ['Removing queued messages failed for 1 of 3: server.error'],
      ]);
    });

    describe('a queued send with context chips (SPEC-CHAT-05, -09)', () => {
      const chip = (index: number) => ({
        kind: 'file' as const,
        uri: `file:///work/f${String(index)}.ts`,
        label: `f${String(index)}.ts`,
      });
      const chips = (n: number) => Array.from({ length: n }, (_, index) => chip(index));
      let asked: number[];
      let refuse: string | undefined;
      let runner: ChatActionRunner;

      beforeEach(() => {
        asked = [];
        refuse = undefined;
        runner = new ChatActionRunner({
          store,
          client: () => client,
          log: { debug: () => undefined, warn },
          t: format,
          // The check passes each file by its URI, or refuses the whole message.
          context: (text, items) => {
            asked.push(items.length);
            return Promise.resolve(
              refuse === undefined
                ? {
                    ok: true,
                    text,
                    files: items.flatMap((item) =>
                      item.kind === 'agent' ? [] : [{ uri: item.uri }],
                    ),
                    agents: [],
                  }
                : { ok: false, error: refuse },
            );
          },
        });
      });

      afterEach(() => runner.dispose());

      it.each([0, 1, 20, 100])(
        'queues the message with its %i chips: the checked files go with delivery "queue"',
        async (n) => {
          working();
          expect(await runner.send('ses_a', 'Look', chips(n))).toEqual({ ok: true, queued: true });
          // 0 chips: the text alone, the check is not asked.
          expect(asked).toEqual(n === 0 ? [] : [n]);
          expect(calls).toEqual([
            [
              'prompt',
              'ses_a',
              n === 0
                ? { text: 'Look', delivery: 'queue' }
                : {
                    text: 'Look',
                    files: chips(n).map((item) => ({ uri: item.uri })),
                    delivery: 'queue',
                  },
            ],
          ]);
        },
      );

      it('a chip the check refuses refuses the queued send: nothing is sent or queued', async () => {
        working();
        refuse = 'f0.ts is no file or folder in the workspace.';
        expect(await runner.send('ses_a', 'Look', chips(1))).toEqual({ ok: false, error: refuse });
        expect(calls).toEqual([]);
      });

      it('with held messages, the chips are checked first, then the choice is asked; "Send all" queues them after the held ones', async () => {
        held(3);
        expect(await runner.send('ses_a', 'Look', chips(2))).toEqual({
          ok: false,
          error: 'Messages are held in this session. Choose whether they are sent first.',
          held: 3,
        });
        expect(calls).toEqual([]);
        expect(await runner.send('ses_a', 'Look', chips(2), 'send')).toEqual({
          ok: true,
          queued: true,
        });
        expect(asked).toEqual([2, 2]);
        expect(calls).toEqual([
          [
            'prompt',
            'ses_a',
            {
              text: 'Look',
              files: [{ uri: chip(0).uri }, { uri: chip(1).uri }],
              delivery: 'queue',
            },
          ],
        ]);
      });

      it('"Remove held and send" with a refused chip removes no held message', async () => {
        held(3);
        refuse = 'f0.ts is larger than 1 MB. Send some lines of it instead.';
        expect(await runner.send('ses_a', 'Look', chips(1), 'remove')).toEqual({
          ok: false,
          error: refuse,
        });
        expect(calls).toEqual([]);
        expect(runner.held('ses_a')).toHaveLength(3);
        // Checked: the held ones go first, then the message alone with its chip.
        refuse = undefined;
        expect(await runner.send('ses_a', 'Look', chips(1), 'remove')).toEqual({ ok: true });
        expect(calls.filter(([name]) => name === 'cancelInbox')).toHaveLength(3);
        expect(calls.at(-1)).toEqual([
          'prompt',
          'ses_a',
          { text: 'Look', files: [{ uri: chip(0).uri }] },
        ]);
      });

      it.each([1, 100])(
        'Edit gives back a queued message sent with %i chips, as OpenCode stores it, as those chips (#194)',
        async (n) => {
          const checked: number[] = [];
          const editor = new ChatActionRunner({
            store,
            client: () => client,
            log: { debug: () => undefined, warn },
            t: format,
            restore: (items) => {
              checked.push(items.length);
              return Promise.resolve({
                moved: items.map((item) => ({ item, from: item })),
                failed: [],
              });
            },
          });
          working();
          expect(await runner.send('ses_a', 'Look', chips(n))).toEqual({ ok: true, queued: true });
          // OpenCode keeps each file with its content in the inbox item (probe of SPEC-CHAT-09).
          enqueue('msg_q1', 'Look', {
            files: chips(n).map((item) => ({
              data: 'QUJD',
              mime: 'text/plain',
              name: item.label,
              source: { type: 'uri', uri: item.uri },
            })),
          });
          expect(store.inbox('ses_a')[0]?.attachments).toBe(n);
          calls = [];
          expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
            ok: true,
            text: 'Look',
            item: 'msg_q1',
            context: chips(n),
          });
          expect(checked).toEqual([n]);
          expect(calls).toEqual([['cancelInbox', 'ses_a', 'msg_q1']]);
          expect(store.inbox('ses_a')).toEqual([]);
          editor.dispose();
        },
      );
    });

    it('Remove: DELETE of the item, of the newest without an ID; an unknown one is no longer queued', async () => {
      working();
      enqueue('msg_q1', 'one');
      enqueue('msg_q2', 'two');
      expect(await actions.removeQueued('ses_a', 'msg_q1')).toEqual({ ok: true, item: 'msg_q1' });
      expect(await actions.removeQueued('ses_a', undefined)).toEqual({ ok: true, item: 'msg_q2' });
      expect(await actions.removeQueued('ses_a', 'msg_q1')).toEqual({
        ok: false,
        error: 'This message is no longer queued.',
        item: 'msg_q1',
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
        item: 'msg_q1',
      });
      expect(warn.mock.calls).toEqual([['Removing a queued message failed: inbox.invalid']]);
    });

    it('Remove racing the delivery: the message was sent, "removed" is not said (N2)', async () => {
      working();
      enqueue('msg_q1', 'too late');
      enqueue('msg_q2', 'later');
      // OpenCode delivered it just before the DELETE, which is 204 (probe P3).
      onCancel = (sessionID, inboxID) =>
        store.applyEvent(ev('session.inbox.delivered', { sessionID, inboxID }));
      expect(await actions.removeQueued('ses_a', 'msg_q1')).toEqual({
        ok: false,
        error: 'The message was sent before it could be removed.',
        item: 'msg_q1',
      });
      expect(store.messages('ses_a').filter((message) => message.id === 'msg_q1')).toHaveLength(1);
      // The other message is removed as usual.
      onCancel = (sessionID, inboxID) =>
        store.applyEvent(ev('session.inbox.cancelled', { sessionID, inboxID }));
      expect(await actions.removeQueued('ses_a', 'msg_q2')).toEqual({ ok: true, item: 'msg_q2' });
    });

    // SPEC-CHAT-05 AC-4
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

    it('Edit gives back the text of a message and removes it with one DELETE', async () => {
      working();
      enqueue('msg_q1', 'Check these');
      expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
        ok: true,
        text: 'Check these',
        item: 'msg_q1',
      });
      expect(calls).toEqual([['cancelInbox', 'ses_a', 'msg_q1']]);
      expect(store.inbox('ses_a')).toEqual([]);
    });

    it('Edit of a message of 262,144 characters gives it back whole', async () => {
      working();
      const text = `${'y'.repeat(MAX_PROMPT_LENGTH - 1)}z`;
      enqueue('msg_q1', text);
      const outcome = await actions.editQueued('ses_a', undefined);
      expect(outcome.ok && outcome.text).toBe(text);
    });

    describe('Edit gives back the files and subagents as chips (#194, SPEC-CHAT-05, -09)', () => {
      const refusal =
        'A message with skills or with files from outside the workspace can only be removed, not edited.';
      const uncertain =
        'It is not certain that the queued message was removed, it may have been sent. Its text is in the input box.';
      const uncertainWithChips =
        'It is not certain that the queued message was removed, it may have been sent. Its text and attachments are in the input box: check them before you send, or they may go twice.';
      /** What the check refuses, by URI or agent name, with its error. */
      let refused: Map<string, string>;
      /** While set, the check waits for it. */
      let checkGate: Promise<void> | undefined;
      /** What happens while the check runs (a delivery, a lost connection). */
      let duringCheck: () => void;
      /** The check throws this. */
      let checkError: Error | undefined;
      /** Changes the check's answer (a check that answers for other items). */
      let alter: ((recheck: ContextRecheck) => ContextRecheck) | undefined;
      /** The items of each check. */
      let checked: ContextItem[][];
      let editor: ChatActionRunner;
      const keyOf = (item: ContextItem) => (item.kind === 'agent' ? item.name : item.uri);
      /** The copy the check makes of a path: its label and badge as of now. */
      const copy = (item: ContextItem): ContextItem =>
        item.kind === 'agent' ? item : { ...item, label: `checked ${item.label}`, ignored: true };
      const fileOf = (i: number) => ({ source: { type: 'uri', uri: `file:///w/${String(i)}.ts` } });
      const files = (n: number) => Array.from({ length: n }, (_, i) => fileOf(i));
      const fileItem = (i: number): ContextItem => ({
        kind: 'file',
        uri: `file:///w/${String(i)}.ts`,
        label: `file:///w/${String(i)}.ts`,
      });

      beforeEach(() => {
        refused = new Map();
        checkGate = undefined;
        duringCheck = () => undefined;
        checkError = undefined;
        alter = undefined;
        checked = [];
        editor = new ChatActionRunner({
          store,
          client: () => client,
          log: { debug: () => undefined, warn },
          t: format,
          restore: async (items) => {
            checked.push([...items]);
            calls.push(['restore', items.length]);
            if (checkGate) await checkGate;
            duringCheck();
            if (checkError) throw checkError;
            const recheck: ContextRecheck = { moved: [], failed: [] };
            for (const item of items) {
              const error = refused.get(keyOf(item));
              if (error === undefined) recheck.moved.push({ item: copy(item), from: item });
              else recheck.failed.push({ item, error });
            }
            return alter ? alter(recheck) : recheck;
          },
        });
      });

      afterEach(() => {
        editor.dispose();
      });

      it('0: a message without attachments checks nothing and gives back its text alone', async () => {
        working();
        enqueue('msg_q1', 'Plain');
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: true,
          text: 'Plain',
          item: 'msg_q1',
        });
        expect(calls).toEqual([['cancelInbox', 'ses_a', 'msg_q1']]);
      });

      const restorable: [string, Json, ContextItem][] = [
        [
          'a file',
          {
            files: [
              { mime: 'text/plain', name: 'a.ts', source: { type: 'uri', uri: 'file:///w/a.ts' } },
            ],
          },
          { kind: 'file', uri: 'file:///w/a.ts', label: 'a.ts' },
        ],
        [
          'a folder',
          {
            files: [
              { mime: 'application/x-directory', source: { type: 'uri', uri: 'file:///w/src' } },
            ],
          },
          { kind: 'folder', uri: 'file:///w/src', label: 'file:///w/src' },
        ],
        [
          'a line range',
          { files: [{ source: { type: 'uri', uri: 'file:///w/b.ts?start=3&end=9' } }] },
          {
            kind: 'selection',
            uri: 'file:///w/b.ts',
            label: 'file:///w/b.ts?start=3&end=9',
            start: 3,
            end: 9,
          },
        ],
        [
          'a subagent only',
          { agents: [{ name: 'explore', mention: { start: 0, end: 8 } }] },
          { kind: 'agent', name: 'explore', label: 'explore' },
        ],
        [
          'a name of 4,096 characters',
          { files: [{ name: 'n'.repeat(4096), source: { type: 'uri', uri: 'file:///w/a.ts' } }] },
          { kind: 'file', uri: 'file:///w/a.ts', label: 'n'.repeat(4096) },
        ],
        [
          'a name of 4,097 characters (not kept: labelled by its URI)',
          { files: [{ name: 'n'.repeat(4097), source: { type: 'uri', uri: 'file:///w/a.ts' } }] },
          { kind: 'file', uri: 'file:///w/a.ts', label: 'file:///w/a.ts' },
        ],
        [
          'a subagent name of 4,096 characters',
          { agents: [{ name: 'a'.repeat(4096) }] },
          { kind: 'agent', name: 'a'.repeat(4096), label: 'a'.repeat(4096) },
        ],
        [
          'a subagent name with hidden characters (shown as escapes, sent as it is)',
          { agents: [{ name: 'rev\u202Eiew\u200B' }] },
          { kind: 'agent', name: 'rev\u202Eiew\u200B', label: 'rev\\u{202E}iew\\u{200B}' },
        ],
        [
          'a file URI of another computer (left to the check, which refuses it)',
          { files: [{ source: { type: 'uri', uri: 'file://host/x' } }] },
          { kind: 'file', uri: 'file://host/x', label: 'file://host/x' },
        ],
      ];

      it.each(restorable)(
        '1: a message with %s is checked before its DELETE, then the checked copy comes back as a chip',
        async (_name, payload, item) => {
          working();
          enqueue('msg_q1', 'Look at this', payload);
          expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
            ok: true,
            text: 'Look at this',
            item: 'msg_q1',
            context: [copy(item)],
          });
          expect(checked).toEqual([[item]]);
          expect(calls).toEqual([
            ['restore', 1],
            ['cancelInbox', 'ses_a', 'msg_q1'],
          ]);
          expect(store.inbox('ses_a')).toEqual([]);
        },
      );

      it('n: files, a folder, lines and subagents come back in their order, files first', async () => {
        working();
        enqueue('msg_q1', '', {
          agents: [{ name: 'explore' }, { name: 'review' }],
          files: [
            fileOf(1),
            { mime: 'application/x-directory', source: { type: 'uri', uri: 'file:///w/src' } },
            { source: { type: 'uri', uri: 'file:///w/b.ts?start=7&end=7' } },
          ],
        });
        const items: ContextItem[] = [
          fileItem(1),
          { kind: 'folder', uri: 'file:///w/src', label: 'file:///w/src' },
          {
            kind: 'selection',
            uri: 'file:///w/b.ts',
            label: 'file:///w/b.ts?start=7&end=7',
            start: 7,
            end: 7,
          },
          { kind: 'agent', name: 'explore', label: 'explore' },
          { kind: 'agent', name: 'review', label: 'review' },
        ];
        // A message of attachments only gives back an empty text and its chips.
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: true,
          text: '',
          item: 'msg_q1',
          context: items.map(copy),
        });
        expect(checked).toEqual([items]);
      });

      it('very large: 100 files are checked at once and all come back', async () => {
        working();
        enqueue('msg_q1', 'Many', { files: files(100) });
        const outcome = await editor.editQueued('ses_a', 'msg_q1');
        const items = Array.from({ length: 100 }, (_, i) => fileItem(i));
        expect(outcome).toEqual({
          ok: true,
          text: 'Many',
          item: 'msg_q1',
          context: items.map(copy),
        });
        expect(calls).toEqual([
          ['restore', 100],
          ['cancelInbox', 'ses_a', 'msg_q1'],
        ]);
      });

      const notRestorable: [string, Json][] = [
        [
          'an http link',
          { files: [{ source: { type: 'uri', uri: 'https://example.com/a.png' } }] },
        ],
        [
          'a data: URI',
          { files: [{ source: { type: 'uri', uri: 'data:text/plain;base64,aGk=' } }] },
        ],
        ['an inline image with no URI', { files: [{ mime: 'image/png', data: 'aGk=' }] }],
        ['a file URI without a path', { files: [{ source: { type: 'uri', uri: 'file:///' } }] }],
        [
          'a URI of 4,097 characters',
          { files: [{ source: { type: 'uri', uri: `file:///${'u'.repeat(4089)}` } }] },
        ],
        ['a skill only', { skills: [{ id: 'skill_a', name: 'review' }] }],
        ['a file and a skill', { files: [fileOf(0)], skills: [{ id: 'skill_a' }] }],
        ['an array of an unknown kind', { widgets: [{ id: 'w1' }] }],
        [
          'a subagent name of 4,097 characters (not kept)',
          { agents: [{ name: 'a'.repeat(4097) }] },
        ],
        ...[
          '?start=5',
          '?start=9&end=3',
          '?start=0&end=2',
          '?line=4',
          '?start=1&end=2&x=1',
          '?start=1&start=2&end=3',
          '#L3-L9',
          '?start=3&end=9#L3',
          '?',
        ].map((tail): [string, Json] => [
          `a URI ending in ${tail}`,
          { files: [{ source: { type: 'uri', uri: `file:///w/b.ts${tail}` } }] },
        ]),
        [
          'a folder with a range',
          {
            files: [
              {
                mime: 'application/x-directory',
                source: { type: 'uri', uri: 'file:///w/src?start=1&end=2' },
              },
            ],
          },
        ],
      ];

      const tooMany: [string, Json][] = [
        ['101 files, 100 of them kept', { files: files(101) }],
        ['200 files', { files: files(200) }],
        ['100 files and a subagent', { files: files(100), agents: [{ name: 'explore' }] }],
      ];

      it.each(tooMany)(
        'a message with %s is refused as more than one message holds; it can be removed',
        async (_name, payload) => {
          working();
          enqueue('msg_q1', 'Look at this', payload);
          expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
            ok: false,
            error: 'A message with more than 100 attachments can only be removed, not edited.',
            item: 'msg_q1',
          });
          expect(calls).toEqual([]);
          expect(await editor.removeQueued('ses_a', 'msg_q1')).toEqual({
            ok: true,
            item: 'msg_q1',
          });
        },
      );

      it('a file listed twice comes back twice (the chips row keeps one)', async () => {
        working();
        enqueue('msg_q1', 'Twice', { files: [fileOf(3), fileOf(3)] });
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: true,
          text: 'Twice',
          item: 'msg_q1',
          context: [copy(fileItem(3)), copy(fileItem(3))],
        });
        expect(checked).toEqual([[fileItem(3), fileItem(3)]]);
      });

      it.each(notRestorable)(
        'a message with %s is refused before anything is checked or removed: it can only be removed',
        async (_name, payload) => {
          working();
          enqueue('msg_q1', 'Look at this', payload);
          expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
            ok: false,
            error: refusal,
            item: 'msg_q1',
          });
          expect(checked).toEqual([]);
          expect(calls).toEqual([]);
          expect(store.inbox('ses_a').map((item) => item.id)).toEqual(['msg_q1']);
          // Remove still works.
          expect(await editor.removeQueued('ses_a', 'msg_q1')).toEqual({
            ok: true,
            item: 'msg_q1',
          });
        },
      );

      it('without the check, a message with a file is refused and nothing is removed', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: [fileOf(0)] });
        expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: refusal,
          item: 'msg_q1',
        });
        expect(calls).toEqual([]);
        expect(store.inbox('ses_a').map((item) => item.id)).toEqual(['msg_q1']);
      });

      it('1 of 3 fails the check: refused, nothing removed; once it passes, the Edit works', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(2), agents: [{ name: 'explore' }] });
        refused.set('file:///w/1.ts', '1.ts is no file or folder in the workspace.');
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: '1.ts is no file or folder in the workspace. The message stays in the queue.',
          item: 'msg_q1',
        });
        expect(calls).toEqual([['restore', 3]]);
        expect(store.inbox('ses_a').map((item) => item.id)).toEqual(['msg_q1']);
        // The file is back: the same message is edited, its chips are the copies of this check.
        refused.clear();
        calls = [];
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: true,
          text: 'Look at this',
          item: 'msg_q1',
          context: [
            copy(fileItem(0)),
            copy(fileItem(1)),
            { kind: 'agent', name: 'explore', label: 'explore' },
          ],
        });
        expect(calls).toEqual([
          ['restore', 3],
          ['cancelInbox', 'ses_a', 'msg_q1'],
        ]);
      });

      describe('the room of the chips row (review 1: an Edit from the Command Palette)', () => {
        it('a full row refuses before anything is checked or removed; a plain message still goes', async () => {
          working();
          enqueue('msg_q1', 'Look at this', { files: files(2) });
          const full = {
            ok: false,
            error: 'The input box would have too many context items: 100 at most.',
            item: 'msg_q1',
          };
          expect(await editor.editQueued('ses_a', 'msg_q1', () => 1)).toEqual(full);
          expect(await editor.editQueued('ses_a', 'msg_q1', () => 0)).toEqual(full);
          expect(calls).toEqual([]);
          enqueue('msg_q2', 'Plain');
          expect(await editor.editQueued('ses_a', 'msg_q2', () => 0)).toEqual({
            ok: true,
            text: 'Plain',
            item: 'msg_q2',
          });
          // Exactly enough room: it goes.
          calls = [];
          expect(await editor.editQueued('ses_a', 'msg_q1', () => 2)).toMatchObject({ ok: true });
          expect(calls).toEqual([
            ['restore', 2],
            ['cancelInbox', 'ses_a', 'msg_q1'],
          ]);
        });

        it('chips added during the check fill the row: refused right before the DELETE', async () => {
          working();
          enqueue('msg_q1', 'Look at this', { files: files(50) });
          let room = 60;
          duringCheck = () => {
            room = 49;
          };
          expect(await editor.editQueued('ses_a', 'msg_q1', () => room)).toEqual({
            ok: false,
            error: 'The input box would have too many context items: 100 at most.',
            item: 'msg_q1',
          });
          expect(calls).toEqual([['restore', 50]]);
          expect(store.inbox('ses_a').map((item) => item.id)).toEqual(['msg_q1']);
        });
      });

      describe('"Remove all" while an Edit is checked (review 1)', () => {
        it('the Edit gives nothing back and sends no second DELETE, also before the event', async () => {
          working();
          enqueue('msg_q1', 'Look at this', { files: files(1) });
          enqueue('msg_q2', 'Other');
          let release: () => void = () => undefined;
          checkGate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const edit = editor.editQueued('ses_a', 'msg_q1');
          await vi.advanceTimersByTimeAsync(0);
          // OpenCode removes them; the events have not come yet.
          onCancel = () => undefined;
          expect(await editor.removeAllQueued('ses_a')).toEqual({ ok: true });
          release();
          expect(await edit).toEqual({
            ok: false,
            error: 'This message is already being edited or removed.',
            item: 'msg_q1',
          });
          expect(calls.filter(([name]) => name === 'cancelInbox')).toEqual([
            ['cancelInbox', 'ses_a', 'msg_q1'],
            ['cancelInbox', 'ses_a', 'msg_q2'],
          ]);
          // An Edit after it is refused too, until the row leaves the queue.
          expect(await editor.editQueued('ses_a', 'msg_q2')).toMatchObject({ ok: false });
          store.applyEvent(
            ev('session.inbox.cancelled', { sessionID: 'ses_a', inboxID: 'msg_q2' }),
          );
          expect(await editor.editQueued('ses_a', 'msg_q2')).toEqual({
            ok: false,
            error: 'This message is no longer queued.',
            item: 'msg_q2',
          });
        });

        it('a message whose removal failed can be edited again', async () => {
          working();
          enqueue('msg_q1', 'Look at this', { files: files(1) });
          failIds.add('msg_q1');
          expect(await editor.removeAllQueued('ses_a')).toMatchObject({ ok: false });
          failIds.clear();
          expect(await editor.editQueued('ses_a', 'msg_q1')).toMatchObject({
            ok: true,
            context: [copy(fileItem(0))],
          });
        });
      });

      it('the check passes, then the DELETE fails and the list still has it: nothing comes back', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(1) });
        failIds.add('msg_q1');
        listed = [{ id: 'msg_q1' }];
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: 'The queued message was not removed. OpenCode reported: Failed',
          item: 'msg_q1',
        });
        expect(calls).toEqual([
          ['restore', 1],
          ['cancelInbox', 'ses_a', 'msg_q1'],
          ['inbox', 'ses_a'],
        ]);
      });

      it('several fail the check: the count and the first, nothing removed', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(30) });
        refused.set('file:///w/3.ts', '3.ts is larger than 1 MB.');
        refused.set('file:///w/20.ts', '20.ts is larger than 1 MB.');
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error:
            '2 attachments did not pass the check; the message stays in the queue. The first: 3.ts is larger than 1 MB.',
          item: 'msg_q1',
        });
        expect(calls).toEqual([['restore', 30]]);
      });

      it('the check throws: refused, logged by type only, nothing removed', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(1) });
        checkError = new Error('EACCES /home/someone/secret.ts');
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: 'The attachments of this message could not be checked. It stays in the queue.',
          item: 'msg_q1',
        });
        expect(warn.mock.calls).toEqual([
          ['Checking the attachments of a queued message failed: Error'],
        ]);
        expect(calls).toEqual([['restore', 1]]);
      });

      it.each<[string, (recheck: ContextRecheck) => ContextRecheck]>([
        ['leaves one out', (recheck) => ({ moved: recheck.moved.slice(1), failed: [] })],
        [
          'answers for another file',
          (recheck) => ({
            moved: recheck.moved.map((one, index) =>
              index === 0 ? { item: fileItem(9), from: fileItem(9) } : one,
            ),
            failed: [],
          }),
        ],
        [
          'answers in another order',
          (recheck) => ({ moved: [...recheck.moved].reverse(), failed: [] }),
        ],
      ])('a check that %s grants nothing and removes nothing', async (_name, change) => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(2) });
        alter = change;
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: refusal,
          item: 'msg_q1',
        });
        expect(calls).toEqual([['restore', 2]]);
      });

      it('delivered while it is checked: no DELETE, nothing comes back', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(1) });
        duringCheck = () =>
          store.applyEvent(
            ev('session.inbox.delivered', { sessionID: 'ses_a', inboxID: 'msg_q1' }),
          );
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: 'This message is no longer queued.',
          item: 'msg_q1',
        });
        expect(calls).toEqual([['restore', 1]]);
      });

      it('the connection goes while it is checked: no DELETE, nothing comes back', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(1) });
        duringCheck = () => {
          client = undefined;
        };
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: 'Not connected to OpenCode.',
          item: 'msg_q1',
        });
        expect(calls).toEqual([['restore', 1]]);
      });

      it('delivered just before its DELETE: "sent before", no chips', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(1) });
        onCancel = (sessionID, inboxID) =>
          store.applyEvent(ev('session.inbox.delivered', { sessionID, inboxID }));
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: 'The message was sent before it could be edited.',
          item: 'msg_q1',
        });
      });

      it('an outcome that is not certain: text and chips come back with the warning', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(1), agents: [{ name: 'explore' }] });
        onCancel = () => undefined;
        const outcome = editor.editQueued('ses_a', 'msg_q1');
        await vi.advanceTimersByTimeAsync(5000);
        expect(await outcome).toEqual({
          ok: true,
          text: 'Look at this',
          item: 'msg_q1',
          context: [copy(fileItem(0)), { kind: 'agent', name: 'explore', label: 'explore' }],
          warning: uncertainWithChips,
        });
      });

      it('not certain and the list fails: a second Edit says the text and attachments are back', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(1) });
        enqueue('msg_q2', 'Plain');
        onCancel = () => undefined;
        fail.inbox = new OpenCodeError(0, 'NetworkError', 'offline', undefined);
        const first = editor.editQueued('ses_a', 'msg_q1');
        const plain = editor.editQueued('ses_a', 'msg_q2');
        await vi.advanceTimersByTimeAsync(5000);
        expect(await first).toMatchObject({ ok: true, warning: uncertainWithChips });
        expect(await plain).toMatchObject({ ok: true, warning: uncertain });
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error:
            'The text and attachments of this message are already in the input box. Remove the message, or wait until it is gone.',
          item: 'msg_q1',
        });
        expect(await editor.editQueued('ses_a', 'msg_q2')).toEqual({
          ok: false,
          error:
            'The text of this message is already in the input box. Remove the message, or wait until it is gone.',
          item: 'msg_q2',
        });
      });

      it('a second Edit while the first is checked is refused; the first goes on', async () => {
        working();
        enqueue('msg_q1', 'Look at this', { files: files(1) });
        let release: () => void = () => undefined;
        checkGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const first = editor.editQueued('ses_a', 'msg_q1');
        await vi.advanceTimersByTimeAsync(0);
        expect(await editor.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: 'This message is already being edited or removed.',
          item: 'msg_q1',
        });
        release();
        expect(await first).toEqual({
          ok: true,
          text: 'Look at this',
          item: 'msg_q1',
          context: [copy(fileItem(0))],
        });
        expect(checked).toHaveLength(1);
      });
    });

    it('Edit refuses a message of attachments only, without text: nothing is removed or duplicated (N4)', async () => {
      working();
      enqueue('msg_q1', '', { files: [{ source: { type: 'uri', uri: 'file:///w/a.ts' } }] });
      // It is delivered meanwhile: its user message is in the history once, and Edit changes nothing.
      store.applyEvent(ev('session.inbox.delivered', { sessionID: 'ses_a', inboxID: 'msg_q1' }));
      expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
        ok: false,
        error: 'This message is no longer queued.',
        item: 'msg_q1',
      });
      expect(store.messages('ses_a').filter((message) => message.id === 'msg_q1')).toHaveLength(1);
      expect(calls).toEqual([]);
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
        item: 'msg_q1',
      });
    });

    describe('an Edit whose outcome is not certain (S1, S4)', () => {
      const uncertain =
        'It is not certain that the queued message was removed, it may have been sent. Its text is in the input box.';

      it('without an event, gone from the list: the text comes back with a warning, and the row goes', async () => {
        working();
        enqueue('msg_q1', 'one');
        onCancel = () => undefined;
        const outcome = actions.editQueued('ses_a', 'msg_q1');
        await vi.advanceTimersByTimeAsync(5000);
        expect(await outcome).toEqual({
          ok: true,
          text: 'one',
          item: 'msg_q1',
          warning: uncertain,
        });
        expect(calls).toEqual([
          ['cancelInbox', 'ses_a', 'msg_q1'],
          ['inbox', 'ses_a'],
        ]);
        // The event was missed: the store drops the item itself, so the queue shows no row.
        expect(store.inbox('ses_a')).toEqual([]);
      });

      it('without an event, still listed: not removed, nothing is given back, the row stays', async () => {
        working();
        enqueue('msg_q1', 'one');
        enqueue('msg_q2', 'two');
        onCancel = () => undefined;
        listed = [{ id: 'msg_q1', type: 'user' }];
        const outcome = actions.editQueued('ses_a', 'msg_q1');
        await vi.advanceTimersByTimeAsync(5000);
        expect(await outcome).toEqual({
          ok: false,
          error: 'The queued message was not removed.',
          item: 'msg_q1',
        });
        // msg_q2 is not in the list, but only the item of the Edit is ever dropped.
        expect(store.inbox('ses_a').map((item) => item.id)).toEqual(['msg_q1', 'msg_q2']);
      });

      it('without an event and with the list failing: the text comes back with a warning', async () => {
        working();
        enqueue('msg_q1', 'one');
        onCancel = () => undefined;
        fail.inbox = new OpenCodeError(0, 'NetworkError', 'offline', undefined);
        const outcome = actions.editQueued('ses_a', 'msg_q1');
        await vi.advanceTimersByTimeAsync(5000);
        expect(await outcome).toEqual({
          ok: true,
          text: 'one',
          item: 'msg_q1',
          warning: uncertain,
        });
        expect(warn.mock.calls).toEqual([
          ['Listing the queued messages after an edit failed: NetworkError'],
        ]);
      });

      it('a resync shows it delivered while Edit waits: it was sent', async () => {
        working();
        enqueue('msg_q1', 'one');
        onCancel = () => undefined;
        const outcome = actions.editQueued('ses_a', 'msg_q1');
        await vi.advanceTimersByTimeAsync(4000);
        store.applyHistory(
          'ses_a',
          [{ id: 'msg_q1', type: 'user', text: 'one', time: { created: 9 } }],
          [],
        );
        await vi.advanceTimersByTimeAsync(1000);
        expect(await outcome).toEqual({
          ok: false,
          error: 'The message was sent before it could be edited.',
          item: 'msg_q1',
        });
      });

      it("DELETE fails and the list still has the item: confirmed queued, OpenCode's error, no text", async () => {
        working();
        enqueue('msg_q1', 'one');
        fail.cancelInbox = new OpenCodeError(500, 'server.error', 'Failed', undefined);
        listed = [{ id: 'msg_q1', type: 'user' }];
        expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: 'The queued message was not removed. OpenCode reported: Failed',
          item: 'msg_q1',
        });
        expect(store.inbox('ses_a')).toHaveLength(1);
        expect(warn.mock.calls).toEqual([
          ['Removing a queued message to edit it failed: server.error'],
        ]);
      });

      it('DELETE fails (a timeout, say) but the item is gone from the list: the text comes back with a warning', async () => {
        working();
        enqueue('msg_q1', 'one');
        fail.cancelInbox = new OpenCodeError(0, 'TimeoutError', 'timed out', undefined);
        expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: true,
          text: 'one',
          item: 'msg_q1',
          warning: uncertain,
        });
        expect(store.inbox('ses_a')).toEqual([]);
      });

      it('DELETE fails and the list fails: not known, the text comes back with a warning', async () => {
        working();
        enqueue('msg_q1', 'one');
        fail.cancelInbox = new OpenCodeError(0, 'NetworkError', 'offline', undefined);
        fail.inbox = new OpenCodeError(0, 'NetworkError', 'offline', undefined);
        expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: true,
          text: 'one',
          item: 'msg_q1',
          warning: uncertain,
        });
      });

      it('DELETE fails but the delivery event came: it was sent', async () => {
        working();
        enqueue('msg_q1', 'one');
        if (!client) throw new Error('no client');
        client.cancelInbox = (sessionID, inboxID) => {
          store.applyEvent(ev('session.inbox.delivered', { sessionID, inboxID }));
          return Promise.reject(new OpenCodeError(0, 'NetworkError', 'cut', undefined));
        };
        expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
          ok: false,
          error: 'The message was sent before it could be edited.',
          item: 'msg_q1',
        });
      });

      describe('the chat editor is closed while Edit waits', () => {
        const closeAndDeliver = (sessionID: string, inboxID: string) => {
          // The editor closes; OpenCode had delivered the item: a closed session reduces no history,
          // so the event only removes the row, as a removal would.
          open = [];
          store.applyEvent(ev('session.inbox.delivered', { sessionID, inboxID }));
        };

        it('DELETE ok, the item delivered: the text comes back with the warning, never silently', async () => {
          working();
          enqueue('msg_q1', 'one');
          onCancel = closeAndDeliver;
          expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
            ok: true,
            text: 'one',
            item: 'msg_q1',
            warning: uncertain,
          });
          expect(calls).toEqual([
            ['cancelInbox', 'ses_a', 'msg_q1'],
            ['inbox', 'ses_a'],
          ]);
        });

        it('DELETE ok, the item cancelled: the same warning (delivery cannot be seen)', async () => {
          working();
          enqueue('msg_q1', 'one');
          onCancel = (sessionID, inboxID) => {
            open = [];
            store.applyEvent(ev('session.inbox.cancelled', { sessionID, inboxID }));
          };
          const outcome = await actions.editQueued('ses_a', 'msg_q1');
          expect(outcome).toEqual({ ok: true, text: 'one', item: 'msg_q1', warning: uncertain });
        });

        it('closed with no event and the list failing: the text comes back with the warning', async () => {
          working();
          enqueue('msg_q1', 'one');
          onCancel = () => {
            open = [];
          };
          fail.inbox = new OpenCodeError(0, 'NetworkError', 'offline', undefined);
          const outcome = actions.editQueued('ses_a', 'msg_q1');
          await vi.advanceTimersByTimeAsync(5000);
          expect(await outcome).toEqual({
            ok: true,
            text: 'one',
            item: 'msg_q1',
            warning: uncertain,
          });
        });

        it('DELETE failed and the list still has the item: not removed, no text', async () => {
          working();
          enqueue('msg_q1', 'one');
          fail.cancelInbox = new OpenCodeError(500, 'server.error', 'Failed', undefined);
          listed = [{ id: 'msg_q1', type: 'user' }];
          open = [];
          expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
            ok: false,
            error: 'The queued message was not removed. OpenCode reported: Failed',
            item: 'msg_q1',
          });
        });

        describe('closed and opened again before the DELETE response', () => {
          /** The `DELETE` waits until `respond()`: the test closes and reopens meanwhile. */
          const deferDelete = () => {
            let respond: () => void = () => undefined;
            if (!client) throw new Error('no client');
            client.cancelInbox = (sessionID, inboxID) => {
              calls.push(['cancelInbox', sessionID, inboxID]);
              return new Promise<void>((resolve) => {
                respond = resolve;
              });
            };
            return () => respond();
          };
          const delivered = (inboxID: string) =>
            store.applyEvent(ev('session.inbox.delivered', { sessionID: 'ses_a', inboxID }));
          const cancelled = (inboxID: string) =>
            store.applyEvent(ev('session.inbox.cancelled', { sessionID: 'ses_a', inboxID }));

          it('delivered while closed, its history not fetched yet: the text comes back with the warning, never silently', async () => {
            working();
            history();
            enqueue('msg_q1', 'one');
            const respond = deferDelete();
            const outcome = actions.editQueued('ses_a', 'msg_q1');
            open = [];
            delivered('msg_q1');
            open = ['ses_a'];
            // The reopened editor still shows the history from before the close: no msg_q1.
            expect(store.messages('ses_a').some((message) => message.id === 'msg_q1')).toBe(false);
            respond();
            expect(await outcome).toEqual({
              ok: true,
              text: 'one',
              item: 'msg_q1',
              warning: uncertain,
            });
            // The list decides, not the stale history.
            expect(calls).toEqual([
              ['cancelInbox', 'ses_a', 'msg_q1'],
              ['inbox', 'ses_a'],
            ]);
            expect(store.inbox('ses_a')).toEqual([]);
          });

          it('delivered while closed, the history of the reopened editor landed with it: it was sent, no text', async () => {
            working();
            enqueue('msg_q1', 'one');
            const respond = deferDelete();
            const outcome = actions.editQueued('ses_a', 'msg_q1');
            open = [];
            delivered('msg_q1');
            open = ['ses_a'];
            store.applyHistory(
              'ses_a',
              [{ id: 'msg_q1', type: 'user', text: 'one', time: { created: 9 } }],
              [],
            );
            respond();
            expect(await outcome).toEqual({
              ok: false,
              error: 'The message was sent before it could be edited.',
              item: 'msg_q1',
            });
          });

          it('delivered while closed, not opened again: the warning', async () => {
            working();
            enqueue('msg_q1', 'one');
            const respond = deferDelete();
            const outcome = actions.editQueued('ses_a', 'msg_q1');
            open = [];
            delivered('msg_q1');
            respond();
            expect(await outcome).toEqual({
              ok: true,
              text: 'one',
              item: 'msg_q1',
              warning: uncertain,
            });
          });

          it('delivered while open, then closed, a resync and opened again: the warning (the history went)', async () => {
            working();
            enqueue('msg_q1', 'one');
            const respond = deferDelete();
            const outcome = actions.editQueued('ses_a', 'msg_q1');
            delivered('msg_q1');
            expect(store.messages('ses_a').some((message) => message.id === 'msg_q1')).toBe(true);
            open = [];
            // A resync while closed: no history is fetched for the session, so it loses its own.
            store.applySnapshot({
              sessions: [{ id: 'ses_a', time: { created: 1, updated: 1 } }],
              active: {},
              permissions: [],
              forms: [],
              messages: new Map(),
              inbox: new Map(),
            });
            open = ['ses_a'];
            respond();
            expect(await outcome).toEqual({
              ok: true,
              text: 'one',
              item: 'msg_q1',
              warning: uncertain,
            });
          });

          it('delivered while open (unchanged): it was sent, no list', async () => {
            working();
            enqueue('msg_q1', 'one');
            const respond = deferDelete();
            const outcome = actions.editQueued('ses_a', 'msg_q1');
            delivered('msg_q1');
            respond();
            expect(await outcome).toEqual({
              ok: false,
              error: 'The message was sent before it could be edited.',
              item: 'msg_q1',
            });
            expect(calls).toEqual([['cancelInbox', 'ses_a', 'msg_q1']]);
          });

          it('removed while open after a close and reopen: certain, no list, no warning', async () => {
            working();
            enqueue('msg_q1', 'one');
            const respond = deferDelete();
            const outcome = actions.editQueued('ses_a', 'msg_q1');
            open = [];
            // A store change while closed, before the item left, hides nothing.
            stopped();
            open = ['ses_a'];
            cancelled('msg_q1');
            respond();
            expect(await outcome).toEqual({ ok: true, text: 'one', item: 'msg_q1' });
            expect(calls).toEqual([['cancelInbox', 'ses_a', 'msg_q1']]);
          });

          it('removed while open, then closed and opened again with no store change: certain, no warning', async () => {
            working();
            enqueue('msg_q1', 'one');
            const respond = deferDelete();
            const outcome = actions.editQueued('ses_a', 'msg_q1');
            cancelled('msg_q1');
            open = [];
            open = ['ses_a'];
            respond();
            expect(await outcome).toEqual({ ok: true, text: 'one', item: 'msg_q1' });
          });

          it('n queued, the edited one delivered while closed: the warning, the other rows stay', async () => {
            working();
            enqueue('msg_q1', 'one');
            enqueue('msg_q2', 'two');
            enqueue('msg_q3', 'three');
            const respond = deferDelete();
            const outcome = actions.editQueued('ses_a', 'msg_q2');
            open = [];
            delivered('msg_q2');
            open = ['ses_a'];
            respond();
            expect(await outcome).toEqual({
              ok: true,
              text: 'two',
              item: 'msg_q2',
              warning: uncertain,
            });
            expect(store.inbox('ses_a').map((item) => item.id)).toEqual(['msg_q1', 'msg_q3']);
          });

          it('n queued, another one delivered while closed, the edited one removed once open again: certain', async () => {
            working();
            enqueue('msg_q1', 'one');
            enqueue('msg_q2', 'two');
            enqueue('msg_q3', 'three');
            const respond = deferDelete();
            const outcome = actions.editQueued('ses_a', 'msg_q3');
            open = [];
            delivered('msg_q1');
            open = ['ses_a'];
            cancelled('msg_q3');
            respond();
            expect(await outcome).toEqual({ ok: true, text: 'three', item: 'msg_q3' });
            expect(store.inbox('ses_a').map((item) => item.id)).toEqual(['msg_q2']);
          });

          it('a very long text delivered while closed comes back whole, with the warning', async () => {
            working();
            const text = 'x'.repeat(100_000);
            enqueue('msg_q1', text);
            const respond = deferDelete();
            const outcome = actions.editQueued('ses_a', 'msg_q1');
            open = [];
            delivered('msg_q1');
            open = ['ses_a'];
            respond();
            expect(await outcome).toEqual({ ok: true, text, item: 'msg_q1', warning: uncertain });
          });
        });
      });

      describe('a second Edit after an uncertain outcome (N1)', () => {
        const failing = () => {
          onCancel = () => undefined;
          fail.inbox = new OpenCodeError(0, 'NetworkError', 'offline', undefined);
        };

        it('the row stays (the list failed): a second Edit is refused and sends no DELETE; Remove still works', async () => {
          working();
          enqueue('msg_q1', 'one');
          failing();
          const first = actions.editQueued('ses_a', 'msg_q1');
          await vi.advanceTimersByTimeAsync(5000);
          expect(await first).toMatchObject({ ok: true, text: 'one' });
          expect(store.inbox('ses_a').map((item) => item.id)).toEqual(['msg_q1']);
          calls = [];
          const again = {
            ok: false,
            error:
              'The text of this message is already in the input box. Remove the message, or wait until it is gone.',
            item: 'msg_q1',
          };
          expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual(again);
          expect(await actions.editQueued('ses_a', undefined)).toEqual(again);
          expect(calls).toEqual([]);
          onCancel = (sessionID, inboxID) =>
            store.applyEvent(ev('session.inbox.cancelled', { sessionID, inboxID }));
          expect(await actions.removeQueued('ses_a', 'msg_q1')).toEqual({
            ok: true,
            item: 'msg_q1',
          });
        });

        it('another message of the queue can still be edited', async () => {
          working();
          enqueue('msg_q1', 'one');
          enqueue('msg_q2', 'two');
          failing();
          const first = actions.editQueued('ses_a', 'msg_q1');
          await vi.advanceTimersByTimeAsync(5000);
          expect(await first).toMatchObject({ ok: true, text: 'one' });
          onCancel = (sessionID, inboxID) =>
            store.applyEvent(ev('session.inbox.cancelled', { sessionID, inboxID }));
          expect(await actions.editQueued('ses_a', 'msg_q2')).toEqual({
            ok: true,
            text: 'two',
            item: 'msg_q2',
          });
        });

        it('once the row is gone, Edit says it is no longer queued, not that the text is in the input box', async () => {
          working();
          enqueue('msg_q1', 'one');
          failing();
          const first = actions.editQueued('ses_a', 'msg_q1');
          await vi.advanceTimersByTimeAsync(5000);
          expect(await first).toMatchObject({ ok: true });
          store.applyEvent(
            ev('session.inbox.cancelled', { sessionID: 'ses_a', inboxID: 'msg_q1' }),
          );
          expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
            ok: false,
            error: 'This message is no longer queued.',
            item: 'msg_q1',
          });
        });

        it('a certain Edit (the row goes) leaves no memory', async () => {
          working();
          enqueue('msg_q1', 'one');
          expect(await actions.editQueued('ses_a', 'msg_q1')).toMatchObject({ ok: true });
          expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual({
            ok: false,
            error: 'This message is no longer queued.',
            item: 'msg_q1',
          });
        });
      });
    });

    describe('one Edit or Remove per message (S3)', () => {
      /** A DELETE that waits until `release()`, counted. */
      const gated = () => {
        let release = () => undefined as void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        if (!client) throw new Error('no client');
        client.cancelInbox = async (sessionID, inboxID) => {
          calls.push(['cancelInbox', sessionID, inboxID]);
          await gate;
          onCancel(sessionID, inboxID);
        };
        return release;
      };
      const already = (item: string) => ({
        ok: false,
        error: 'This message is already being edited or removed.',
        item,
      });

      it('a second Edit or Remove of the message while the first is on its way is refused; one DELETE', async () => {
        working();
        enqueue('msg_q1', 'one');
        enqueue('msg_q2', 'two');
        const release = gated();
        const first = actions.editQueued('ses_a', 'msg_q1');
        expect(await actions.editQueued('ses_a', 'msg_q1')).toEqual(already('msg_q1'));
        expect(await actions.removeQueued('ses_a', 'msg_q1')).toEqual(already('msg_q1'));
        release();
        expect(await first).toEqual({ ok: true, text: 'one', item: 'msg_q1' });
        expect(calls.filter(([name]) => name === 'cancelInbox')).toEqual([
          ['cancelInbox', 'ses_a', 'msg_q1'],
        ]);
      });

      it('a double Remove sends one DELETE; the other messages are not blocked', async () => {
        working();
        enqueue('msg_q1', 'one');
        enqueue('msg_q2', 'two');
        const release = gated();
        const first = actions.removeQueued('ses_a', 'msg_q1');
        expect(await actions.removeQueued('ses_a', 'msg_q1')).toEqual(already('msg_q1'));
        const other = actions.removeQueued('ses_a', 'msg_q2');
        release();
        expect(await first).toEqual({ ok: true, item: 'msg_q1' });
        expect(await other).toEqual({ ok: true, item: 'msg_q2' });
        expect(calls).toEqual([
          ['cancelInbox', 'ses_a', 'msg_q1'],
          ['cancelInbox', 'ses_a', 'msg_q2'],
        ]);
      });

      it('the Command Palette Edit without an ID is refused for the newest message while it is on its way', async () => {
        working();
        enqueue('msg_q1', 'one');
        const release = gated();
        const first = actions.editQueued('ses_a', undefined);
        expect(await actions.editQueued('ses_a', undefined)).toEqual(already('msg_q1'));
        release();
        expect((await first).ok).toBe(true);
      });

      it('after a failed Edit the message can be edited or removed again', async () => {
        working();
        enqueue('msg_q1', 'one');
        fail.cancelInbox = new OpenCodeError(500, 'server.error', 'Failed', undefined);
        listed = [{ id: 'msg_q1', type: 'user' }];
        expect((await actions.editQueued('ses_a', 'msg_q1')).ok).toBe(false);
        delete fail.cancelInbox;
        expect(await actions.removeQueued('ses_a', 'msg_q1')).toEqual({ ok: true, item: 'msg_q1' });
      });

      it('"Remove all" twice at once: the second is refused, so the DELETEs stay at 4 at a time', async () => {
        held(30);
        let running = 0;
        let most = 0;
        let started = 0;
        if (!client) throw new Error('no client');
        client.cancelInbox = async (sessionID, inboxID) => {
          started++;
          running++;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, 10));
          running--;
          onCancel(sessionID, inboxID);
        };
        const first = actions.removeAllQueued('ses_a');
        expect(await actions.removeAllQueued('ses_a')).toEqual({
          ok: false,
          error: 'The queued messages are already being removed.',
        });
        await vi.advanceTimersByTimeAsync(1000);
        expect(await first).toEqual({ ok: true });
        expect(started).toBe(30);
        expect(most).toBe(4);
        // Done: a new one is accepted (and finds nothing).
        expect(await actions.removeAllQueued('ses_a')).toEqual({
          ok: false,
          error: 'There are no queued messages.',
        });
      });
    });

    it('Edit of a message that is not queued, or without a connection, changes nothing', async () => {
      expect(await actions.editQueued('ses_a', 'msg_q9')).toEqual({
        ok: false,
        error: 'This message is no longer queued.',
        item: 'msg_q9',
      });
      expect(await actions.editQueued('ses_a', undefined)).toEqual({
        ok: false,
        error: 'This message is no longer queued.',
      });
      client = undefined;
      expect(await actions.editQueued('ses_a', 'msg_q9')).toEqual({
        ok: false,
        error: 'Not connected to OpenCode.',
        item: 'msg_q9',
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

  describe('OpenCode commands (SPEC-CHAT-08, #170)', () => {
    it('runs a command with POST /command: the name, the argument as `text`, no delivery', async () => {
      expect(await actions.command('ses_a', 'review', 'src/a.ts')).toEqual({ ok: true });
      expect(calls).toEqual([['command', 'ses_a', { name: 'review', text: 'src/a.ts' }]]);
    });

    it('runs one with an empty argument, one of many lines, and one of MAX_PROMPT_LENGTH; refuses a longer one', async () => {
      expect(await actions.command('ses_a', 'init', '')).toEqual({ ok: true });
      expect(await actions.command('ses_a', 'ship', 'one\ntwo\nthree')).toEqual({ ok: true });
      expect(await actions.command('ses_a', 'ship', 'x'.repeat(MAX_PROMPT_LENGTH))).toEqual({
        ok: true,
      });
      expect(await actions.command('ses_a', 'ship', 'x'.repeat(MAX_PROMPT_LENGTH + 1))).toEqual({
        ok: false,
        error: 'The message is too long: 262144 characters at most.',
      });
      expect(calls.map((call) => (call[2] as { text: string }).text.length)).toEqual([
        0,
        13,
        MAX_PROMPT_LENGTH,
      ]);
    });

    it('queues a command while the session works: delivery "queue", the result says queued (probe P4)', async () => {
      working();
      expect(await actions.command('ses_a', 'review', 'src')).toEqual({ ok: true, queued: true });
      expect(calls).toEqual([
        ['command', 'ses_a', { name: 'review', text: 'src', delivery: 'queue' }],
      ]);
    });

    it.each([1, 3, 30])(
      'with %i held messages: asks first; "Send all" queues it after them; "Remove held and send" runs it alone',
      async (n) => {
        held(n);
        expect(await actions.command('ses_a', 'review', '')).toEqual({
          ok: false,
          error: 'Messages are held in this session. Choose whether they are sent first.',
          held: n,
        });
        expect(calls).toEqual([]);
        expect(await actions.command('ses_a', 'review', '', [], 'send')).toEqual({
          ok: true,
          queued: true,
        });
        expect(calls).toEqual([
          ['command', 'ses_a', { name: 'review', text: '', delivery: 'queue' }],
        ]);
        calls.length = 0;
        expect(await actions.command('ses_a', 'review', '', [], 'remove')).toEqual({ ok: true });
        expect(calls.filter(([name]) => name === 'cancelInbox')).toHaveLength(n);
        expect(calls.at(-1)).toEqual(['command', 'ses_a', { name: 'review', text: '' }]);
      },
    );

    it('runs while only a subagent works, as a message does', async () => {
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
      expect(await actions.command('ses_a', 'review', '')).toEqual({ ok: true });
    });

    it('refuses without a connection, and for a deleted session', async () => {
      client = undefined;
      expect(await actions.command('ses_a', 'review', '')).toEqual({
        ok: false,
        error: 'Not connected to OpenCode. Your message is kept.',
      });
      client = {
        prompt: () => Promise.resolve(undefined),
        interrupt: () => Promise.resolve(),
        compact: () => Promise.resolve(),
        command: () => Promise.resolve(),
        permissionRequests: () => Promise.resolve([]),
        cancelInbox: () => Promise.resolve(),
        steerInbox: () => Promise.resolve(),
        inbox: () => Promise.resolve([]),
      };
      expect(await actions.command('ses_gone', 'review', '')).toEqual({
        ok: false,
        error: 'This session was deleted.',
      });
    });

    it("says OpenCode's error, escaped, and logs the type only, never the name or the text", async () => {
      fail.command = new OpenCodeError(
        404,
        'CommandNotFoundError',
        'Command not found: secret-name [x](command:y) $(zap) \u202e',
        undefined,
      );
      expect(await actions.command('ses_a', 'secret-name', 'secret text')).toEqual({
        ok: false,
        error:
          'The command was not run. OpenCode reported: Command not found: secret-name ［x］(command:y) \\$(zap) \\u{202E}',
      });
      expect(warn.mock.calls).toEqual([['Running a command failed: CommandNotFoundError']]);
    });

    it('one at a time with the messages: a command while a message is on its way is refused', async () => {
      let release = () => undefined as void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sending = actions.send('ses_a', 'First');
      expect(await actions.command('ses_a', 'review', '')).toEqual({
        ok: false,
        error: 'A message to this session is already on its way.',
      });
      release();
      expect(await sending).toEqual({ ok: true });
    });

    it('clears "Interrupted" once a command is sent (SPEC-INST-07)', async () => {
      const cleared = vi.spyOn(store, 'clearInterrupted');
      await actions.command('ses_a', 'review', '');
      expect(cleared).toHaveBeenCalledWith('ses_a');
    });

    it('sends the files and agents of the chips, checked again, with the argument', async () => {
      const a: ContextItem = { kind: 'file', uri: 'file:///work/a.ts', label: 'a.ts' };
      const runner = new ChatActionRunner({
        store,
        client: () => client,
        log: { debug: () => undefined, warn },
        t: format,
        context: (text) =>
          Promise.resolve({
            ok: true,
            text,
            files: [{ uri: 'file:///work/a.ts' }],
            agents: [{ name: 'explore' }],
          }),
      });
      expect(await runner.command('ses_a', 'review', 'this', [a])).toEqual({ ok: true });
      expect(calls).toEqual([
        [
          'command',
          'ses_a',
          {
            name: 'review',
            text: 'this',
            files: [{ uri: 'file:///work/a.ts' }],
            agents: [{ name: 'explore' }],
          },
        ],
      ]);
      // Without the check, items refuse the command, as they do a message.
      expect(await actions.command('ses_a', 'review', 'this', [a])).toEqual({
        ok: false,
        error: 'Context items cannot be sent from here.',
      });
      runner.dispose();
    });
  });
});
