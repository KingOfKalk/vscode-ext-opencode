// Send, Stop and Retry of the chat editor (SPEC-CHAT-05, -07, -16, SPEC-SUB-05) against the released
// OpenCode binaries and the mock LLM: the extension's actions, store and view on its own stack
// (stack.ts), with nothing faked but the model.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatActionRunner } from '../../src/chat/actions';
import { RECHECK_MS } from '../../src/chat/cancel';
import { viewMessage, viewSession } from '../../src/chat/view';
import { type Signal, SignalDetector } from '../../src/notify/signals';
import type { RetryInfo } from '../../src/store/store';
import { format } from '../unit/l10n-format';
import { cleanUp, sleep } from './harness';
import { afterTool, both, ERRORS, fromUser, type LoggedRequest, notAfterTool } from './mock-llm';
import { closeStacks, connect, idle, lastAssistant, newSession, type Setup, until } from './stack';
import { deepConfig } from './subagents';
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

const SUMMARY_PROMPT = 'You MUST use this format for your response';
/** OpenCode's request for a compaction summary (its prompt asks for the template). */
const summaryRequest = (request: LoggedRequest) =>
  request.text.includes(SUMMARY_PROMPT) || fromUser(SUMMARY_PROMPT)(request);
/** A summary in OpenCode's template: one of its headings is enough. */
const SUMMARY = '## Objective\nAnswer the question that overflowed the context.';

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
      {
        kind: 'text',
        text: 'Hello there.',
        state: 'done',
        // The clock time and duration of the step, from the events it was written by (SPEC-CHAT-15).
        at: expect.any(Number),
        duration: expect.any(Number),
      },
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
    // SPEC-CHAT-07: "Stopping..." while the cascade watches.
    expect(actions.stopping(parent)).toBe(true);
    const tree = [parent, ...children()];
    await until('all three stopped', () => !store.treeBusy(parent), 3_000);
    expect(Date.now() - started).toBeLessThan(3_100);
    // They stay stopped: after the re-check at 2 s, no session of the tree works for 1 s.
    await until('the re-check is over', () => Date.now() - started > RECHECK_MS + 300, 3_000);
    const watched = Date.now();
    while (Date.now() - watched < 1_000) {
      expect(store.treeBusy(parent), 'a session of the tree works again').toBe(false);
      await sleep(50);
    }
    expect(actions.stopping(parent)).toBe(false);
    for (const id of tree) expect(store.displayStatus(id), id).toBe('cancelled');
    expect(store.permissions()).toEqual([]);
    mock.release();
    actions.dispose();
  });

  it('SPEC-SUB-05 AC-1 at depth 2 (#304): Stop on the root ends it, its subagent and the subagent of that subagent within 3 s, and the permission prompt of the grandchild goes', async () => {
    const setup = await connect(binary, version, { config: deepConfig(2) });
    const { store, mock, sandbox } = setup;
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    const root = await newSession(setup);
    store.registerOpenSessions(() => [root]);
    const actions = actionsOf(setup);
    mock.script(
      // The cancelled results of the subagents start turns of their parents: they would run on.
      { kind: 'hang', when: fromUser('background-result') },
      { kind: 'hang', when: fromUser('background-result') },
      { kind: 'hang', when: fromUser('background-result') },
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('LVL1X')],
      },
      { kind: 'hang', when: both(fromUser('PARENT'), afterTool) },
      {
        kind: 'tools',
        when: both(fromUser('LVL1X'), notAfterTool),
        calls: [subagentCall('LVL2X')],
      },
      { kind: 'hang', when: both(fromUser('LVL1X'), afterTool) },
      {
        kind: 'tools',
        when: both(fromUser('LVL2X'), notAfterTool),
        calls: [{ name: 'read', args: { path: '.env' } }],
      },
      { kind: 'hang', when: fromUser('LVL2X') },
    );
    await actions.send(root, 'PARENT');
    const tree = () => store.descendants(root).map((descendant) => descendant.id);
    await until(
      'both subagents work',
      () => tree().length === 2 && tree().every((id) => store.serverStatus(id) !== 'idle'),
    );
    const child = tree().find((id) => store.session(id)?.parentID === root);
    const grand = tree().find((id) => store.session(id)?.parentID === child);
    expect(child).toBeDefined();
    expect(grand).toBeDefined();
    await until('the permission is pending', () => store.permissions().length === 1);
    await until('the root works', () => store.serverStatus(root) !== 'idle');
    // The grandchild's request is in the root's pending area, with where it sits.
    expect(
      viewSession(store, { sessionID: root, deleted: false, folder: undefined, t: format }).pending,
    ).toEqual([
      expect.objectContaining({
        kind: 'permission',
        text: 'read .env',
        subagent: 'general',
        under: ['general'],
      }),
    ]);

    const started = Date.now();
    expect(await actions.cancel(root)).toEqual({ ok: true });
    expect(actions.stopping(root)).toBe(true);
    // OpenCode passes no interrupt on (probes P6): the three stop because the extension asked each.
    await until('all three stopped', () => !store.treeBusy(root), 3_000);
    expect(Date.now() - started).toBeLessThan(3_100);
    // They stay stopped: after the re-check at 2 s, no session of the tree works for 1 s.
    await until('the re-check is over', () => Date.now() - started > RECHECK_MS + 300, 3_000);
    const watched = Date.now();
    while (Date.now() - watched < 1_000) {
      expect(store.treeBusy(root), 'a session of the tree works again').toBe(false);
      await sleep(50);
    }
    expect(actions.stopping(root)).toBe(false);
    for (const id of [root, ...tree()]) expect(store.displayStatus(id), id).toBe('cancelled');
    expect(store.permissions()).toEqual([]);
    mock.release();
    actions.dispose();
  }, 120_000);

  it('SPEC-CHAT-05: sends to an idle parent while its background subagent works; the subagent runs on and its result comes after', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const parent = await newSession(setup);
    store.registerOpenSessions(() => [parent]);
    const actions = actionsOf(setup);
    let answerChild = () => {};
    const childMayAnswer = new Promise<void>((resolve) => {
      answerChild = resolve;
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD')],
      },
      { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started a subagent.' },
      { kind: 'text', when: fromUser('CHILD'), text: 'Child result.', after: childMayAnswer },
      { kind: 'text', when: fromUser('SECOND'), text: 'Second answer.' },
    );
    expect(await actions.send(parent, 'PARENT')).toEqual({ ok: true });
    const child = () => store.descendants(parent)[0]?.id ?? '';
    await until(
      'the parent is idle while its subagent works',
      () => idle(setup, parent)() && child() !== '' && store.serverStatus(child()) !== 'idle',
    );
    await until('the subagent asked the model', () => mock.turns().some(fromUser('CHILD')));
    const view = () =>
      viewSession(store, { sessionID: parent, deleted: false, folder: undefined, t: format });
    expect(view().busy).toBeUndefined();
    expect(view().subagents).toBe(1);

    expect(await actions.send(parent, 'SECOND')).toEqual({ ok: true });
    await until(
      'the second message was answered',
      () =>
        idle(setup, parent)() &&
        lastAssistant(setup, parent).parts.some(
          (part) => part.kind === 'text' && part.text === 'Second answer.',
        ),
    );
    // The subagent ran on.
    expect(store.serverStatus(child())).not.toBe('idle');
    expect(view().subagents).toBe(1);

    answerChild();
    await until('the subagent ended', () => store.serverStatus(child()) === 'idle');
    // Its result starts a parent turn of its own, after the second message.
    await until(
      'the parent answered the result',
      () => !store.treeBusy(parent) && mock.turns().some(fromUser('background-result')),
    );
    expect(store.messages(parent).filter((message) => message.kind === 'user')).toEqual([
      expect.objectContaining({ text: 'PARENT' }),
      expect.objectContaining({ text: 'SECOND' }),
    ]);
    // It ended well, and no chat editor showed it.
    expect(store.displayStatus(child())).toBe('done');
    actions.dispose();
  });

  describe('SPEC-SUB-02: the subagent row shows its child, live and after a resync', () => {
    /** The view of the parent's `subagent` call, as the chat editor builds it. */
    const subagentRow = (setup: Setup, parent: string) => {
      for (const message of setup.store.messages(parent)) {
        const part = viewMessage(message, format, setup.store)?.parts?.find(
          (entry) => entry.kind === 'tool' && entry.name === 'subagent',
        );
        if (part?.kind === 'tool') return part;
      }
      return undefined;
    };
    /** The child's run from its record: busy to idle. */
    const run = (setup: Setup, child: string) => {
      const { busy = 0, idle: end = 0 } = setup.store.session(child)?.time ?? {};
      return end - busy;
    };
    /** The stream drops and comes back: a full resync from the snapshot (SPEC-API-05). */
    const resync = async (setup: Setup) => {
      setup.network.sever();
      await until('the connection notices', () => setup.connection.state === 'connecting');
      setup.network.restore();
      setup.connection.retry();
      await until('the connection is back', () => setup.connection.state === 'connected');
    };

    it('a background child: "Working..." while it works, then "Done" with its run', async () => {
      const setup = await connect(binary, version);
      const { store, mock } = setup;
      const parent = await newSession(setup);
      store.registerOpenSessions(() => [parent]);
      const actions = actionsOf(setup);
      let answerChild = () => {};
      const childMayAnswer = new Promise<void>((resolve) => {
        answerChild = resolve;
      });
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('PARENT'), notAfterTool),
          calls: [subagentCall('CHILD')],
        },
        { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started a subagent.' },
        { kind: 'text', when: fromUser('CHILD'), text: 'Child result.', after: childMayAnswer },
      );
      await actions.send(parent, 'PARENT');
      const child = () => store.descendants(parent)[0]?.id ?? '';
      await until(
        'the parent is idle while its subagent works',
        () => idle(setup, parent)() && child() !== '' && store.serverStatus(child()) !== 'idle',
      );
      // The call itself ended at once; the row says the child works.
      expect(subagentRow(setup, parent)).toMatchObject({
        status: 'completed',
        subagent: 'working',
      });
      expect(subagentRow(setup, parent)?.duration).toBeUndefined();
      await resync(setup);
      expect(subagentRow(setup, parent)).toMatchObject({ subagent: 'working' });

      answerChild();
      await until('the subagent ended', () => store.serverStatus(child()) === 'idle');
      expect(subagentRow(setup, parent)).toMatchObject({
        subagent: 'done',
        duration: run(setup, child()),
      });
      await until('the parent answered the result', () => !store.treeBusy(parent));
      await resync(setup);
      expect(subagentRow(setup, parent)).toMatchObject({
        subagent: 'done',
        duration: run(setup, child()),
      });
      expect(run(setup, child())).toBeGreaterThan(0);
      actions.dispose();
    });

    it('SPEC-SUB-04 AC-1: the task ends 1 s after the subagent and the parent follow-up turn are both idle, not when the parent turn ends', async () => {
      const setup = await connect(binary, version);
      const { store, mock } = setup;
      const parent = await newSession(setup);
      store.registerOpenSessions(() => [parent]);
      const actions = actionsOf(setup);
      let answerChild = () => {};
      const childMayAnswer = new Promise<void>((resolve) => {
        answerChild = resolve;
      });
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('PARENT'), notAfterTool),
          calls: [subagentCall('CHILD')],
        },
        { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started a subagent.' },
        { kind: 'text', when: fromUser('CHILD'), text: 'Child result.', after: childMayAnswer },
      );
      const detector = new SignalDetector();
      const ended: Signal[] = [];
      detector.update(store, Date.now(), { quiet: true });
      store.onDidChange((change) => {
        detector.update(store, Date.now(), { reset: change.reset, sessionIDs: change.sessionIDs });
      });
      await actions.send(parent, 'PARENT');
      const child = () => store.descendants(parent)[0]?.id ?? '';
      await until(
        'the parent is idle while its subagent works',
        () => idle(setup, parent)() && child() !== '' && store.serverStatus(child()) !== 'idle',
      );
      // The parent turn ended, a subagent still works: no end, however long it takes.
      await sleep(1_500);
      expect(detector.due(store, Date.now())).toEqual([]);

      answerChild();
      await until('the subagent ended', () => store.serverStatus(child()) === 'idle');
      // The result starts a follow-up turn of the parent; the task ends with it.
      await until('the parent answered the result', () => !store.treeBusy(parent));
      await until('the task ended', () => {
        ended.push(...detector.due(store, Date.now()));
        return ended.length > 0;
      });
      expect(ended).toEqual([{ kind: 'finished', sessionID: parent, rootID: parent }]);
      // Not before the whole tree had been idle for 1 s.
      const lastIdle = Math.max(
        store.session(parent)?.time.idle ?? 0,
        store.session(child())?.time.idle ?? 0,
      );
      expect(Date.now() - lastIdle).toBeGreaterThanOrEqual(950);
      expect(store.session(parent)?.outcome).toBe('succeeded');
      actions.dispose();
    });

    it('a child that asks for a permission: "Waiting for you", then "Cancelled" with its run after a Stop', async () => {
      const setup = await connect(binary, version);
      const { store, mock, sandbox } = setup;
      writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
      const parent = await newSession(setup);
      store.registerOpenSessions(() => [parent]);
      const actions = actionsOf(setup);
      mock.script(
        // The cancelled result starts a parent turn; the cascade stops it.
        { kind: 'hang', when: fromUser('background-result') },
        {
          kind: 'tools',
          when: both(fromUser('PARENT'), notAfterTool),
          calls: [subagentCall('CHILD')],
        },
        { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started a subagent.' },
        {
          kind: 'tools',
          when: both(fromUser('CHILD'), notAfterTool),
          calls: [{ name: 'read', args: { path: '.env' } }],
        },
      );
      await actions.send(parent, 'PARENT');
      const child = () => store.descendants(parent)[0]?.id ?? '';
      await until('the permission is pending', () => store.permissions().length === 1);
      await until('the parent is idle', idle(setup, parent));
      expect(subagentRow(setup, parent)).toMatchObject({ subagent: 'waiting' });

      expect(await actions.cancel(parent)).toEqual({ ok: true });
      await until('the tree stopped', () => !store.treeBusy(parent), 3_000);
      // The interrupt sends no `permission.replied`: the request goes with the cascade's list of
      // the pending requests, after the subagents or at the re-check (SPEC-SUB-05).
      await until(
        'the row says cancelled',
        () => subagentRow(setup, parent)?.subagent === 'cancelled',
        RECHECK_MS + 2_000,
      );
      expect(subagentRow(setup, parent)).toMatchObject({
        status: 'completed',
        subagent: 'cancelled',
        duration: run(setup, child()),
      });
      await until('the Stop is over', () => !actions.stopping(parent), RECHECK_MS + 2_000);
      await resync(setup);
      expect(subagentRow(setup, parent)).toMatchObject({
        subagent: 'cancelled',
        duration: run(setup, child()),
      });
      mock.release();
      actions.dispose();
    });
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
      {
        kind: 'text',
        text: 'Now it works.',
        state: 'done',
        // The clock time and duration of the step, from the events it was written by (SPEC-CHAT-15).
        at: expect.any(Number),
        duration: expect.any(Number),
      },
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
      {
        kind: 'text',
        text: 'After the retry.',
        state: 'done',
        // The clock time and duration of the step, from the events it was written by (SPEC-CHAT-15).
        at: expect.any(Number),
        duration: expect.any(Number),
      },
    ]);
    actions.dispose();
  });

  /** A context overflow (OS-3) on a new session: the failed answer, with "Compact and retry". */
  const overflow = async () => {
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
    return { setup, id, actions, failed };
  };

  it('SPEC-CHAT-16, OS-3: a context overflow offers Compact and retry, which compacts and answers', async () => {
    const { setup, id, actions, failed } = await overflow();
    const { store, mock } = setup;
    // The history OpenCode keeps says the same after a resync.
    await setup.connection.loadHistory(id);
    expect(lastView(setup, id)?.error?.overflow).toBe(true);

    // OpenCode takes a summary only in its template (2.4.1–2.4.3).
    mock.script({ kind: 'text', when: summaryRequest, text: SUMMARY });
    expect(await actions.compactAndRetry(id, failed?.id)).toEqual({ ok: true });
    expect(store.compactionOf(id)).toBe('ended');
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

  it('SPEC-CHAT-16: when the compaction of Compact and retry fails, the message is not sent and the chat editor says so', async () => {
    const { setup, id, actions, failed } = await overflow();
    const { store, mock } = setup;
    // A summary out of the template fails the compaction; the execution still succeeds
    // (`session.compaction.failed`, then `session.execution.succeeded`; 2.4.1–2.4.3).
    expect(await actions.compactAndRetry(id, failed?.id)).toEqual({
      ok: false,
      error: 'The session was not compacted, so the message was not sent again.',
    });
    expect(store.compactionOf(id)).toBe('failed');
    const turns = mock.turns().length;
    await sleep(1_000);
    expect(mock.turns()).toHaveLength(turns);
    expect(store.messages(id).filter((message) => message.kind === 'user')).toHaveLength(1);
    actions.dispose();
  });
});
