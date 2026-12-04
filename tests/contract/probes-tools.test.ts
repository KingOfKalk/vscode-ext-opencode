// Probes for issue #64: can a tool call stay open (`streaming`/`running`) after its step ended?
// `finishParts` (src/store/reduce.ts) ends the part of an ended step but keeps the call's status,
// so such a call would show "Preparing" or "Running" for good. The probes pin what OpenCode does:
// a Stop or a failed step while a tool call streams its input, waits for a permission or runs
// always sends `session.tool.failed` for the call before `session.step.failed`, and the durable
// record has it as an error. The store test checks what the chat editor shows live and after a
// resync (SPEC-CHAT-04, SPEC-CHAT-07, SPEC-API-09).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatActionRunner } from '../../src/chat/actions';
import { viewMessage } from '../../src/chat/view';
import { format } from '../unit/l10n-format';
import {
  cleanUp,
  createSession,
  eventsOf,
  executionEnd,
  prepare,
  prompt,
  startOpencode,
} from './harness';
import { both, fromUser, type MockLlm, notAfterTool, type ToolCall } from './mock-llm';
import { closeStacks, connect, idle, lastAssistant, newSession, type Setup, until } from './stack';
import { TARGETS } from './versions';

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

const READ: ToolCall = { name: 'read', args: { path: '.env' } };
const SLEEP: ToolCall = { name: 'bash', args: { command: 'sleep 60', description: 'Wait' } };

/** A reply whose step the Stop or the cut ends while its tool call is in the given state. */
type Phase = 'input' | 'permission' | 'running';

/**
 * - `input`: the call's arguments streamed, the step's stream never ends (no `session.tool.called`)
 * - `permission`: the step ended with the call; it waits for a permission (`read` of `.env`)
 * - `running`: the step ended with the call; it runs (`sleep 60`)
 */
function script(mock: MockLlm, phase: Phase): void {
  const when = both(fromUser('GO'), notAfterTool);
  const call = phase === 'permission' ? READ : SLEEP;
  mock.script(
    phase === 'input'
      ? { kind: 'partial', when, text: '', calls: [call] }
      : { kind: 'tools', when, calls: [call] },
    // A retry after the cut, and the turn that follows a Stop, must not answer.
    { kind: 'hang', when: fromUser('GO') },
  );
}

/** The event that says the call is in its phase: the Stop or the cut comes after it. */
function ready(phase: Phase) {
  return phase === 'permission'
    ? (type: string) => type === 'permission.asked'
    : phase === 'running'
      ? (type: string) => type === 'session.tool.progress'
      : (type: string) => type === 'session.tool.input.started';
}

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  const cases: { phase: Phase; how: 'Stop' | 'cut'; error: string }[] = [
    { phase: 'input', how: 'Stop', error: 'aborted' },
    { phase: 'permission', how: 'Stop', error: 'aborted' },
    { phase: 'running', how: 'Stop', error: 'tool.execution' },
    // The provider's connection breaks while the step still streams its tool call.
    { phase: 'input', how: 'cut', error: 'provider.transport' },
  ];

  it.each(cases)(
    'SPEC-CHAT-04, SPEC-CHAT-07: $how while a tool call is in the $phase phase: session.tool.failed ($error) comes before session.step.failed, and the record has the call as an error',
    async ({ phase, how, error }) => {
      const { mock, sandbox } = await prepare();
      writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const session = await createSession(instance, sandbox.work);
      script(mock, phase);
      await prompt(instance, session.id, { text: 'GO' });
      const isReady = ready(phase);
      await stream.waitFor('the call is in its phase', (event) => isReady(event.type));
      const from = stream.mark();
      if (how === 'Stop')
        await instance.api('POST', `/api/session/${session.id as string}/interrupt`);
      else mock.release();
      await stream.waitFor(
        'the step failed',
        (event) => event.type === 'session.step.failed' && event.data.sessionID === session.id,
        { from },
      );
      // The events below are listed once the turn has ended or, after a cut, has scheduled its
      // retry, so that an event after the failure would show: before that, the stream may not have
      // caught up yet (#41).
      if (how === 'Stop') {
        expect((await executionEnd(stream, session.id, { from })).type).toBe(
          'session.execution.interrupted',
        );
      } else {
        await stream.waitFor(
          'the turn ends or schedules its retry',
          (event) =>
            event.data?.sessionID === session.id &&
            (event.type === 'session.retry.scheduled' ||
              /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)),
          { from },
        );
      }

      const events = eventsOf(stream, session.id);
      const failedStep = events.findIndex((event) => event.type === 'session.step.failed');
      const call = events.find((event) => event.type === 'session.tool.input.started')?.data
        .id as string;
      const failedCall = events.findIndex(
        (event) => event.type === 'session.tool.failed' && event.data.id === call,
      );
      expect(failedCall).toBeGreaterThan(-1);
      expect(failedCall).toBeLessThan(failedStep);
      expect(events[failedCall]?.data.error.type).toBe(error);
      // Nothing about the call after its failure, and no second ending.
      const later = events
        .slice(failedCall + 1)
        .filter((event) => event.type.startsWith('session.tool.') && event.data.id === call);
      expect(later).toEqual([]);
      expect(
        events.filter((event) => event.type === 'session.tool.success' && event.data.id === call),
      ).toEqual([]);

      const history = (await instance.api('GET', `/api/session/${session.id as string}/message`))
        .body.data as any[];
      const tools = history
        .flatMap((message) => (message.content ?? []) as any[])
        .filter((part) => part.type === 'tool');
      expect(tools).toHaveLength(1);
      expect(tools[0]).toMatchObject({
        id: call,
        state: { status: 'error', error: { type: error } },
        time: { completed: expect.any(Number) },
      });
    },
    60_000,
  );
});

describe.each(TARGETS)('OpenCode $version: the chat editor', ({ binary, version }) => {
  /** The tool blocks of the last answer, as the chat editor builds them. */
  const tools = (setup: Setup, id: string) =>
    (viewMessage(lastAssistant(setup, id), format, setup.store)?.parts ?? []).filter(
      (part) => part.kind === 'tool',
    );
  /** The stream drops and comes back: a full resync from the snapshot (SPEC-API-05). */
  const resync = async (setup: Setup) => {
    setup.network.sever();
    await until('the connection notices', () => setup.connection.state === 'connecting');
    setup.network.restore();
    setup.connection.retry();
    await until('the connection is back', () => setup.connection.state === 'connected');
  };

  /** The status the store has for the call of the last answer. */
  const callStatus = (setup: Setup, id: string) => {
    const message = setup.store.messages(id).findLast((entry) => entry.kind === 'assistant');
    if (message?.kind !== 'assistant') return undefined;
    const part = message.parts.find((entry) => entry.kind === 'tool');
    return part?.kind === 'tool' ? part.status : undefined;
  };

  it.each([
    { phase: 'permission' as const, name: 'read' },
    { phase: 'running' as const, name: 'bash' },
  ])(
    'SPEC-CHAT-04, SPEC-CHAT-07: Stop while a tool call is in the $phase phase ends its block as failed, not running, live and after a resync',
    async ({ phase, name }) => {
      const setup = await connect(binary, version);
      const { store, mock, sandbox } = setup;
      writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
      const id = await newSession(setup);
      store.registerOpenSessions(() => [id]);
      const actions = new ChatActionRunner({
        store,
        client: () =>
          setup.connection.state === 'connected' ? setup.connection.client : undefined,
        log: { debug: () => undefined, warn: () => undefined },
        t: format,
      });
      script(mock, phase);
      await actions.send(id, 'GO');
      await until('the call runs', () => callStatus(setup, id) === 'running');
      if (phase === 'permission') {
        await until('the permission is pending', () => store.permissions().length === 1);
      }
      // #94: a call that waits for its permission says so; the store still has it as running.
      expect(tools(setup, id)[0]).toMatchObject({
        name,
        status: phase === 'permission' ? 'waiting' : 'running',
      });

      expect(await actions.cancel(id)).toEqual({ ok: true });
      await until('the turn ended', idle(setup, id), 3_000);
      const ended = {
        name,
        status: 'error',
        error: expect.stringMatching(/./),
      };
      expect(tools(setup, id)).toEqual([expect.objectContaining(ended)]);
      await resync(setup);
      expect(tools(setup, id)).toEqual([expect.objectContaining(ended)]);
      mock.release();
      actions.dispose();
    },
    30_000,
  );
});
