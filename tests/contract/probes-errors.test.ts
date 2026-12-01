// Probes for the error types of SPEC-CHAT-16 and the context overflow (overview §7 OS-3): what
// OpenCode reports in `session.retry.scheduled`, `session.step.failed` and
// `session.execution.failed` for each provider error the mock LLM sends.
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanUp,
  createSession,
  eventsOf,
  prepare,
  runTurn,
  startOpencode,
  typesOf,
} from './harness';
import { ERRORS, type Reply } from './mock-llm';
import { TARGETS } from './versions';

afterEach(cleanUp);

async function turnWith(
  binary: string,
  replies: Reply[],
  providerSettings: Record<string, unknown> = {},
) {
  const { mock, sandbox } = await prepare({ providerSettings });
  const instance = await startOpencode({ binary, sandbox });
  const stream = await instance.events();
  const session = await createSession(instance, sandbox.work);
  mock.script(...replies);
  const end = await runTurn(instance, stream, session.id, 'ERROR');
  const events = eventsOf(stream, session.id);
  const of = (type: string) =>
    events.filter((event) => event.type === type).map((event) => event.data);
  return { mock, end, of, types: typesOf(stream, session.id) };
}

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  it('SPEC-CHAT-16: an invalid API key fails the turn with provider.auth, without retry', async () => {
    const { mock, end, of, types } = await turnWith(binary, [ERRORS.unauthorized]);
    expect(end.type).toBe('session.execution.failed');
    expect(end.data.error).toMatchObject({
      type: 'provider.auth',
      message: 'Incorrect API key provided.',
      status: 401,
    });
    expect(of('session.step.failed')[0]?.error).toEqual(end.data.error);
    expect(types).not.toContain('session.retry.scheduled');
    expect(mock.turns()).toHaveLength(1);
  });

  it('SPEC-CHAT-16: a rate limit schedules a retry with provider.rate-limit and retryAfterMs', async () => {
    const { mock, end, of } = await turnWith(binary, [
      ERRORS.rateLimit,
      { kind: 'text', text: 'After the retry.' },
    ]);
    expect(end.type).toBe('session.execution.succeeded');
    expect(of('session.retry.scheduled')).toEqual([
      expect.objectContaining({
        attempt: 2,
        at: expect.any(Number),
        error: expect.objectContaining({
          type: 'provider.rate-limit',
          status: 429,
          retryAfterMs: 200,
        }),
      }),
    ]);
    expect(mock.turns()).toHaveLength(2);
  });

  it('SPEC-CHAT-16: an exhausted quota fails the turn with provider.quota, without retry', async () => {
    const { mock, end, types } = await turnWith(binary, [ERRORS.quota]);
    expect(end.type).toBe('session.execution.failed');
    expect(end.data.error).toMatchObject({ type: 'provider.quota', status: 429 });
    expect(types).not.toContain('session.retry.scheduled');
    expect(mock.turns()).toHaveLength(1);
  });

  it('OS-3: a context overflow first tries compaction, then fails with provider.invalid-request', async () => {
    const { end, of, types } = await turnWith(binary, [
      ERRORS.contextOverflow,
      ERRORS.contextOverflow,
      ERRORS.contextOverflow,
    ]);
    expect(end.type).toBe('session.execution.failed');
    // No own type: the overflow is a 400 invalid request after a failed compaction.
    expect(end.data.error).toMatchObject({
      type: 'provider.invalid-request',
      status: 400,
      message: expect.stringContaining('maximum context length'),
    });
    expect(of('session.compaction.started')).toEqual([expect.objectContaining({ reason: 'auto' })]);
    expect(of('session.compaction.failed')).toEqual([
      expect.objectContaining({
        reason: 'auto',
        error: expect.objectContaining({ type: 'compaction.failed' }),
      }),
    ]);
    const order = [
      'session.compaction.started',
      'session.compaction.failed',
      'session.execution.failed',
    ];
    expect(types.filter((type) => order.includes(type))).toEqual(order);
    expect(types).not.toContain('session.retry.scheduled');
  });

  it('SPEC-CHAT-16: a stalled stream times out as provider.transport and is retried', async () => {
    const { mock, end, of } = await turnWith(
      binary,
      [{ kind: 'stall' }, { kind: 'text', text: 'After the timeout.' }],
      { chunkTimeout: 1000 },
    );
    expect(end.type).toBe('session.execution.succeeded');
    expect(of('session.retry.scheduled')).toEqual([
      expect.objectContaining({
        attempt: 2,
        error: expect.objectContaining({
          type: 'provider.transport',
          message: 'Timed out waiting for response data',
        }),
      }),
    ]);
    expect(mock.turns()[0]?.aborted).toBe(true);
  });
});
