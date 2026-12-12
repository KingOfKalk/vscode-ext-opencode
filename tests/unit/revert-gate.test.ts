// SPEC-CHG-07, #354: the gate between the revert calls and the sends of a session. 0, 1 and n
// calls, a call that fails or throws at once, the bounded wait, a send that holds off a revert
// call, a call whose outcome is not known (timeout, network) and what ends its hold, two sessions
// that never wait for each other, 1,000 sessions that leave nothing behind.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REQUEST_TIMEOUT_MS } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import {
  type GateStore,
  outcomeUnknown,
  REVERT_HOLD_MS,
  REVERT_WAIT_MS,
  RevertGate,
} from '../../src/review/revertGate';

/** A call that ends when `finish` or `fail` is called. */
function pending<T = void>() {
  let finish!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { promise, finish, fail };
}

const timeout = () => new OpenCodeError(0, 'TimeoutError', 'No answer within 30 s.', undefined);
const network = () => new OpenCodeError(0, 'NetworkError', 'fetch failed', undefined);

type Change = Parameters<Parameters<GateStore['onDidChange']>[0]>[0];

/** A store of sessions with a revert, and its change events. */
function storeOf() {
  const sessions = new Map<string, { revert?: { messageID: string; snapshot?: string } }>();
  const listeners = new Set<(change: Change) => void>();
  const store: GateStore = {
    session: (id) => sessions.get(id),
    onDidChange: (listener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
  const emit = (change: Partial<Change>) => {
    for (const listener of [...listeners]) {
      listener({ sessionIDs: new Set(), reset: false, committed: [], ...change });
    }
  };
  return { sessions, store, emit, listeners };
}

/** The outcome of `acquire`: a release function, false when it gave up, undefined while it waits. */
function watch(promise: Promise<(() => void) | undefined>) {
  const seen: { value: (() => void) | false | undefined } = { value: undefined };
  void promise.then((release) => (seen.value = release ?? false));
  return seen;
}

describe('RevertGate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lets a send go at once when no call runs (0), and marks it until it ends', async () => {
    const gate = new RevertGate();
    expect(gate.busy('ses_a')).toBe(false);
    const release = await gate.acquire('ses_a');
    expect(vi.getTimerCount()).toBe(0);
    expect(release).toBeTypeOf('function');
    expect(gate.sending('ses_a')).toBe(true);
    expect(gate.sending('ses_b')).toBe(false);
    release?.();
    expect(gate.sending('ses_a')).toBe(false);
    // A second call of the same release changes nothing.
    const other = await gate.acquire('ses_a');
    release?.();
    expect(gate.sending('ses_a')).toBe(true);
    other?.();
    expect(gate.sending('ses_a')).toBe(false);
  });

  it('is busy from the call to its end, gives the call’s own result, and the send waits (1)', async () => {
    const gate = new RevertGate();
    const call = pending<string>();
    const tracked = gate.track('ses_a', () => call.promise);
    expect(gate.busy('ses_a')).toBe(true);
    const send = watch(gate.acquire('ses_a'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send.value).toBeUndefined();
    expect(gate.sending('ses_a')).toBe(false);
    call.finish('staged');
    expect(await tracked).toBe('staged');
    await vi.advanceTimersByTimeAsync(0);
    expect(send.value).toBeTypeOf('function');
    expect(gate.busy('ses_a')).toBe(false);
    expect(gate.sending('ses_a')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for every one of n calls, however they end', async () => {
    const gate = new RevertGate();
    const calls = Array.from({ length: 30 }, () => pending());
    const tracked = calls.map((call) => gate.track('ses_a', () => call.promise));
    // Their callers see every result: the rejected ones are handled from the start.
    const results = Promise.allSettled(tracked);
    const send = watch(gate.acquire('ses_a'));
    for (const [index, call] of calls.entries()) {
      if (index % 2 === 0) call.finish();
      else call.fail(new Error('rejected'));
      await vi.advanceTimersByTimeAsync(0);
      if (index < calls.length - 1) expect(send.value).toBeUndefined();
    }
    expect(send.value).toBeTypeOf('function');
    const settled = await results;
    expect(settled.filter((one) => one.status === 'rejected')).toHaveLength(15);
    expect(gate.busy('ses_a')).toBe(false);
  });

  it('a call that OpenCode refused ends the wait too, and its error reaches its caller', async () => {
    const gate = new RevertGate();
    const call = pending();
    const tracked = gate.track('ses_a', () => call.promise);
    const caught = expect(tracked).rejects.toThrow('boom');
    const send = gate.acquire('ses_a');
    call.fail(new OpenCodeError(400, 'BadRequest', 'boom', undefined));
    await caught;
    expect(await send).toBeTypeOf('function');
    expect(gate.held('ses_a')).toBe(false);
  });

  it('a call that throws at once, or gives no promise, leaves nothing behind (review 1, N3)', async () => {
    const gate = new RevertGate();
    const thrown = gate.track('ses_a', () => {
      throw new Error('sync');
    });
    await expect(thrown).rejects.toThrow('sync');
    expect(gate.busy('ses_a')).toBe(false);
    const plain = gate.track('ses_a', () => 'done' as unknown as Promise<string>);
    expect(await plain).toBe('done');
    expect(gate.busy('ses_a')).toBe(false);
    expect(await gate.acquire('ses_a', 1_000)).toBeTypeOf('function');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends the wait after the time given, sends nothing, and marks no send', async () => {
    const gate = new RevertGate();
    const call = pending();
    const tracked = gate.track('ses_a', () => call.promise);
    const send = watch(gate.acquire('ses_a', 1_000));
    await vi.advanceTimersByTimeAsync(999);
    expect(send.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(send.value).toBe(false);
    expect(gate.busy('ses_a')).toBe(true);
    expect(gate.sending('ses_a')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    // The call ended late: a later send is free again.
    call.finish();
    await tracked;
    expect(await gate.acquire('ses_a', 1_000)).toBeTypeOf('function');
  });

  it('a send that is not allowed to wait at all gives up at once while a call runs', async () => {
    const gate = new RevertGate();
    const call = pending();
    void gate.track('ses_a', () => call.promise);
    const send = watch(gate.acquire('ses_a', 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(send.value).toBe(false);
    call.finish();
  });

  it('waits REVERT_WAIT_MS by default: past the call’s own timeout, short of the hold', async () => {
    expect(REVERT_WAIT_MS).toBeGreaterThan(REQUEST_TIMEOUT_MS);
    expect(REVERT_HOLD_MS).toBeGreaterThan(REVERT_WAIT_MS);
    const gate = new RevertGate();
    const call = pending();
    void gate.track('ses_a', () => call.promise);
    const send = watch(gate.acquire('ses_a'));
    await vi.advanceTimersByTimeAsync(REVERT_WAIT_MS - 1);
    expect(send.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(send.value).toBe(false);
  });

  it('a call of one session never makes another wait (two sessions)', async () => {
    const gate = new RevertGate();
    const call = pending();
    void gate.track('ses_a', () => call.promise);
    expect(gate.busy('ses_b')).toBe(false);
    expect(await gate.acquire('ses_b')).toBeTypeOf('function');
    call.finish();
  });

  it('keeps nothing of a session once its calls and sends ended (very large: 1,000 sessions)', async () => {
    const gate = new RevertGate();
    const ids = Array.from({ length: 1_000 }, (_, index) => `ses_${String(index)}`);
    const calls = ids.map((id) => ({ id, call: pending() }));
    for (const { id, call } of calls) void gate.track(id, () => call.promise);
    expect(ids.every((id) => gate.busy(id))).toBe(true);
    const sends = ids.map((id) => gate.acquire(id));
    for (const { call } of calls) call.finish();
    const releases = await Promise.all(sends);
    expect(ids.every((id) => gate.sending(id))).toBe(true);
    for (const release of releases) release?.();
    expect(ids.some((id) => gate.busy(id) || gate.sending(id))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('a call whose outcome is not known (review 1, N2)', () => {
    it('tells a timeout and a network failure from an answer and a cancel', () => {
      expect(outcomeUnknown(timeout())).toBe(true);
      expect(outcomeUnknown(network())).toBe(true);
      expect(outcomeUnknown(new OpenCodeError(0, 'AbortError', 'closed', undefined))).toBe(false);
      expect(outcomeUnknown(new OpenCodeError(500, 'server.error', 'boom', undefined))).toBe(false);
      expect(outcomeUnknown(new OpenCodeError(409, 'SessionBusyError', 'busy', undefined))).toBe(
        false,
      );
      expect(outcomeUnknown(new Error('TimeoutError'))).toBe(false);
    });

    it('holds the session after a timeout: the waiting send is refused at the end of its wait', async () => {
      const gate = new RevertGate();
      const call = pending();
      const tracked = gate.track('ses_a', () => call.promise);
      void tracked.catch(() => undefined);
      const send = watch(gate.acquire('ses_a', REVERT_WAIT_MS));
      // The client gives up after its 30 s; OpenCode may still be in the stage's Git work.
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      call.fail(timeout());
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.held('ses_a')).toBe(true);
      expect(gate.busy('ses_a')).toBe(true);
      expect(send.value).toBeUndefined();
      await vi.advanceTimersByTimeAsync(REVERT_WAIT_MS - REQUEST_TIMEOUT_MS);
      expect(send.value).toBe(false);
      expect(gate.sending('ses_a')).toBe(false);
    });

    it('ends the hold when the store shows the revert changed (its event, or a resync), and the send goes', async () => {
      const { sessions, store, emit } = storeOf();
      sessions.set('ses_a', {});
      sessions.set('ses_b', {});
      const gate = new RevertGate({ store });
      for (const error of [timeout(), network()]) {
        sessions.set('ses_a', {});
        const call = pending();
        void gate.track('ses_a', () => call.promise).catch(() => undefined);
        call.fail(error);
        await vi.advanceTimersByTimeAsync(0);
        expect(gate.held('ses_a')).toBe(true);
        const send = watch(gate.acquire('ses_a', 10_000));
        // Other sessions' changes, and a change of this one that leaves its revert, end nothing.
        emit({ sessionIDs: new Set(['ses_b']) });
        emit({ sessionIDs: new Set(['ses_a']) });
        emit({ reset: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(send.value).toBeUndefined();
        // `session.revert.staged` of the stage that timed out.
        sessions.set('ses_a', { revert: { messageID: 'msg_2', snapshot: 'snap' } });
        emit({ sessionIDs: new Set(['ses_a']) });
        await vi.advanceTimersByTimeAsync(0);
        expect(gate.held('ses_a')).toBe(false);
        expect(send.value).toBeTypeOf('function');
        if (typeof send.value === 'function') send.value();
      }
      // A resync that read a cleared revert ends it too, and so does a commit, and a session gone.
      for (const ended of [
        () => {
          sessions.set('ses_a', {});
          emit({ reset: true });
        },
        () => {
          sessions.set('ses_a', {});
          emit({ committed: [{ sessionID: 'ses_a' }] });
        },
        () => {
          sessions.delete('ses_a');
          emit({ sessionIDs: new Set(['ses_a']) });
        },
      ]) {
        sessions.set('ses_a', { revert: { messageID: 'msg_2', snapshot: 'snap' } });
        const call = pending();
        void gate.track('ses_a', () => call.promise).catch(() => undefined);
        call.fail(timeout());
        await vi.advanceTimersByTimeAsync(0);
        expect(gate.held('ses_a')).toBe(true);
        ended();
        expect(gate.held('ses_a')).toBe(false);
      }
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not hold when the event came before the timeout', async () => {
      const { sessions, store } = storeOf();
      sessions.set('ses_a', {});
      const gate = new RevertGate({ store });
      const call = pending();
      void gate.track('ses_a', () => call.promise).catch(() => undefined);
      sessions.set('ses_a', { revert: { messageID: 'msg_2' } });
      call.fail(timeout());
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.busy('ses_a')).toBe(false);
    });

    it('ends the hold after REVERT_HOLD_MS without an event, and logs it with the session', async () => {
      const warn = vi.fn<(message: string) => void>();
      const gate = new RevertGate({ log: { warn } });
      const call = pending();
      void gate.track('ses_a', () => call.promise).catch(() => undefined);
      call.fail(timeout());
      await vi.advanceTimersByTimeAsync(REVERT_HOLD_MS - 1);
      expect(gate.held('ses_a')).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(gate.held('ses_a')).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        'The outcome of a revert of session ses_a is still not known: not waiting',
      );
      expect(await gate.acquire('ses_a', 0)).toBeTypeOf('function');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('holds one session only, and dispose ends every hold and the subscription', async () => {
      const { sessions, store, listeners } = storeOf();
      sessions.set('ses_a', {});
      const gate = new RevertGate({ store, holdMs: 1_000 });
      expect(listeners.size).toBe(1);
      const call = pending();
      void gate.track('ses_a', () => call.promise).catch(() => undefined);
      call.fail(network());
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.held('ses_a')).toBe(true);
      expect(gate.busy('ses_b')).toBe(false);
      gate.dispose();
      expect(gate.held('ses_a')).toBe(false);
      expect(listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('tells a call on its way (`calling`) from a hold (`held`): both are busy', async () => {
      const gate = new RevertGate();
      const call = pending();
      void gate.track('ses_a', () => call.promise).catch(() => undefined);
      expect([gate.calling('ses_a'), gate.held('ses_a'), gate.busy('ses_a')]).toEqual([
        true,
        false,
        true,
      ]);
      call.fail(timeout());
      await vi.advanceTimersByTimeAsync(0);
      expect([gate.calling('ses_a'), gate.held('ses_a'), gate.busy('ses_a')]).toEqual([
        false,
        true,
        true,
      ]);
      expect(gate.calling('ses_b')).toBe(false);
      gate.dispose();
    });

    it('logs when a hold starts and when an event ends it, with the session only (review 2, N8)', async () => {
      const { sessions, store, emit } = storeOf();
      sessions.set('ses_a', {});
      const debug = vi.fn<(message: string) => void>();
      const warn = vi.fn<(message: string) => void>();
      const gate = new RevertGate({ store, log: { warn, debug } });
      const call = pending();
      void gate.track('ses_a', () => call.promise).catch(() => undefined);
      call.fail(timeout());
      await vi.advanceTimersByTimeAsync(0);
      expect(debug.mock.calls).toEqual([
        ['The outcome of a revert of session ses_a is not known: holding it'],
      ]);
      sessions.set('ses_a', { revert: { messageID: 'msg_2', snapshot: 'snap' } });
      emit({ sessionIDs: new Set(['ses_a']) });
      expect(debug.mock.calls.at(-1)).toEqual([
        'The outcome of a revert of session ses_a is known now',
      ]);
      expect(debug).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();
      gate.dispose();
    });

    it('a call that settles after dispose starts no hold and no timer (review 2, N4)', async () => {
      const gate = new RevertGate({ holdMs: 1_000 });
      const call = pending();
      const tracked = gate.track('ses_a', () => call.promise);
      void tracked.catch(() => undefined);
      gate.dispose();
      call.fail(timeout());
      await expect(tracked).rejects.toThrow('No answer within 30 s.');
      expect(gate.held('ses_a')).toBe(false);
      expect(gate.busy('ses_a')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('mark: a send that needs no wait (review 2, finding 3)', () => {
    it('marks the session at once, each mark counts, and a second release changes nothing', () => {
      const gate = new RevertGate();
      const one = gate.mark('ses_a');
      const two = gate.mark('ses_a');
      expect(gate.sending('ses_a')).toBe(true);
      expect(gate.sending('ses_b')).toBe(false);
      one();
      one();
      expect(gate.sending('ses_a')).toBe(true);
      two();
      expect(gate.sending('ses_a')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('marks nothing after dispose', () => {
      const gate = new RevertGate();
      gate.dispose();
      const release = gate.mark('ses_a');
      expect(gate.sending('ses_a')).toBe(false);
      release();
      expect(gate.sending('ses_a')).toBe(false);
    });
  });
});
