// Send, Stop and Retry of the chat editor (SPEC-CHAT-05, -07, -16, SPEC-SUB-05) against the released
// OpenCode binaries and the mock LLM: the extension's actions, store and view on its own stack
// (stack.ts), with nothing faked but the model.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatActionRunner } from '../../src/chat/actions';
import { viewMessage, viewSession } from '../../src/chat/view';
import type { RetryInfo } from '../../src/store/store';
import { format } from '../unit/l10n-format';
import { cleanUp } from './harness';
import { afterTool, both, ERRORS, fromUser, notAfterTool } from './mock-llm';
import { closeStacks, connect, idle, lastAssistant, newSession, type Setup, until } from './stack';
import { TARGETS } from './versions';

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

/** The chat editor's actions on the stack's connection and store. */
function actionsOf(setup: Setup): ChatActionRunner {
  const { connection, store, lines } = setup;
  return new ChatActionRunner({
    store,
    client: () => (connection.state === 'connected' ? connection.client : undefined),
    log: {
      debug: (message) => lines.push(`debug ${message}`),
      warn: (message) => lines.push(`warn ${message}`),
    },
    t: format,
  });
}

/** What the chat editor shows of the last answer. */
const lastView = (setup: Setup, id: string) => viewMessage(lastAssistant(setup, id), format);

const subagentCall = (prompt: string) => ({
  name: 'subagent',
  args: { agent: 'general', description: 'Child task', prompt },
});

describe.each(TARGETS)('OpenCode $version: send, stop and retry', ({ binary, version }) => {
  it('SPEC-CHAT-05: sends the draft and shows the answer; the prompt is not logged', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const actions = actionsOf(setup);
    mock.script({ kind: 'text', when: fromUser('HELLO'), text: 'Hello there.' });
    expect(await actions.send(id, 'HELLO secret plan')).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(store.messages(id).map((message) => message.kind)).toEqual(['user', 'assistant']);
    expect(store.messages(id)[0]).toMatchObject({ kind: 'user', text: 'HELLO secret plan' });
    expect(lastView(setup, id)?.parts).toEqual([
      { kind: 'text', text: 'Hello there.', state: 'done' },
    ]);
    expect(setup.lines.join('\n')).not.toMatch(/secret plan/);
    actions.dispose();
  });

  it('SPEC-CHAT-07: Stop ends a hanging turn: it shows "Cancelled" and the status is cancelled', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const actions = actionsOf(setup);
    mock.script({ kind: 'partial', when: fromUser('LONG'), text: 'Working on it' });
    await actions.send(id, 'LONG');
    await until('the answer streams', () =>
      store
        .messages(id)
        .some(
          (message) =>
            message.kind === 'assistant' && message.parts.some((part) => part.kind === 'text'),
        ),
    );
    expect(
      viewSession(store, { sessionID: id, deleted: false, folder: undefined, t: format }).busy,
    ).toBe(true);
    expect(await actions.cancel(id)).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id), 3_000);
    expect(store.displayStatus(id)).toBe('cancelled');
    expect(lastView(setup, id)).toMatchObject({ cancelled: true });
    expect(lastView(setup, id)?.error).toBeUndefined();
    mock.release();
    actions.dispose();
  });

  it('SPEC-SUB-05 AC-1, SPEC-CHAT-07 AC-1: Stop on a parent ends it and its two subagents within 3 s, and the permission prompt goes', async () => {
    const setup = await connect(binary, version);
    const { store, mock, sandbox } = setup;
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    const parent = await newSession(setup);
    store.registerOpenSessions(() => [parent]);
    const actions = actionsOf(setup);
    mock.script(
      // The cancelled results of the subagents start a parent turn: it would run on.
      { kind: 'hang', when: fromUser('background-result') },
      { kind: 'hang', when: fromUser('background-result') },
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD-ONE'), subagentCall('CHILD-TWO')],
      },
      { kind: 'hang', when: both(fromUser('PARENT'), afterTool) },
      {
        kind: 'tools',
        when: both(fromUser('CHILD-ONE'), notAfterTool),
        calls: [{ name: 'read', args: { path: '.env' } }],
      },
      { kind: 'hang', when: fromUser('CHILD-TWO') },
    );
    await actions.send(parent, 'PARENT');
    const children = () => store.descendants(parent).map((descendant) => descendant.id);
    await until(
      'both subagents work',
      () => children().length === 2 && children().every((id) => store.serverStatus(id) !== 'idle'),
    );
    await until('the permission is pending', () => store.permissions().length === 1);
    await until('the parent works', () => store.serverStatus(parent) !== 'idle');
    const pending = viewSession(store, {
      sessionID: parent,
      deleted: false,
      folder: undefined,
      t: format,
    }).pending;
    expect(pending).toEqual([expect.objectContaining({ kind: 'permission', text: 'read .env' })]);

    const started = Date.now();
    expect(await actions.cancel(parent)).toEqual({ ok: true });
    const tree = [parent, ...children()];
    await until('all three stopped', () => !store.treeBusy(parent), 3_000);
    // They stay stopped: the re-check after 2 s finds nothing working.
    await until('the re-check is over', () => Date.now() - started > 2_500, 3_000);
    await until('still stopped after the re-check', () => !store.treeBusy(parent), 500);
    expect(Date.now() - started).toBeLessThan(3_100);
    for (const id of tree) expect(store.displayStatus(id), id).toBe('cancelled');
    expect(store.permissions()).toEqual([]);
    mock.release();
    actions.dispose();
  });

  it('SPEC-CHAT-16 AC-1: an invalid API key shows "Authentication with the provider failed" with Retry, and Retry works once it is fixed', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const actions = actionsOf(setup);
    mock.script(ERRORS.unauthorized);
    await actions.send(id, 'KEY');
    await until('the turn failed', idle(setup, id));
    const failed = lastView(setup, id);
    expect(failed?.error).toEqual({
      cause: 'Authentication with the provider failed',
      message: 'Incorrect API key provided.',
      type: 'provider.auth',
    });
    expect(store.displayStatus(id)).toBe('error');

    mock.script({ kind: 'text', when: fromUser('KEY'), text: 'Now it works.' });
    expect(await actions.retry(id, failed?.id)).toEqual({ ok: true });
    await until(
      'the retry answered',
      () => idle(setup, id)() && lastAssistant(setup, id).id !== failed?.id,
    );
    expect(lastView(setup, id)?.parts).toEqual([
      { kind: 'text', text: 'Now it works.', state: 'done' },
    ]);
    expect(store.messages(id).filter((message) => message.kind === 'user')).toEqual([
      expect.objectContaining({ text: 'KEY' }),
      expect.objectContaining({ text: 'KEY' }),
    ]);
    actions.dispose();
  });

  it('SPEC-CHAT-16: a rate limit shows the retry OpenCode scheduled, then the answer', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const actions = actionsOf(setup);
    const retries: RetryInfo[] = [];
    store.onDidChange(() => {
      const retry = store.retryOf(id);
      if (retry) retries.push(retry);
    });
    mock.script(ERRORS.rateLimit, { kind: 'text', text: 'After the retry.' });
    await actions.send(id, 'LIMIT');
    await until('the turn ended', idle(setup, id));
    expect(retries[0]).toEqual({ attempt: 2, at: expect.any(Number) as number });
    expect(store.retryOf(id)).toBeUndefined();
    expect(store.displayStatus(id)).not.toBe('error');
    expect(lastView(setup, id)?.parts).toEqual([
      { kind: 'text', text: 'After the retry.', state: 'done' },
    ]);
    actions.dispose();
  });

  it('SPEC-CHAT-16, OS-3: a context overflow offers Compact and retry, which compacts and answers', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const actions = actionsOf(setup);
    // A failed step, and the compaction OpenCode tries before it gives up (2.4.1–2.4.3).
    mock.script(ERRORS.contextOverflow, ERRORS.contextOverflow);
    await actions.send(id, 'OVERFLOW');
    await until('the turn failed', idle(setup, id));
    expect(mock.pending()).toBe(0);
    const failed = lastView(setup, id);
    expect(failed?.error).toMatchObject({
      cause: 'Context window exceeded; compaction suggested',
      type: 'provider.invalid-request',
      overflow: true,
    });
    // The history OpenCode keeps says the same after a resync.
    await setup.connection.loadHistory(id);
    expect(lastView(setup, id)?.error?.overflow).toBe(true);

    expect(await actions.compactAndRetry(id, failed?.id)).toEqual({ ok: true });
    await until(
      'the message was answered after the compaction',
      () =>
        idle(setup, id)() &&
        store.messages(id).filter((message) => message.kind === 'user').length === 2 &&
        lastAssistant(setup, id).error === undefined &&
        lastAssistant(setup, id).complete,
    );
    expect(store.displayStatus(id)).not.toBe('error');
    actions.dispose();
  });
});
