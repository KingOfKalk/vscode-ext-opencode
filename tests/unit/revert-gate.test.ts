// SPEC-CHG-07, #354: the gate that marks the revert calls on their way, per session. 0, 1 and n
// calls, a call that fails, the bounded wait, two sessions that never wait for each other.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REVERT_WAIT_MS, RevertGate } from '../../src/review/revertGate';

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

describe('RevertGate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is idle at once when no call runs (0)', async () => {
    const gate = new RevertGate();
    expect(gate.busy('ses_a')).toBe(false);
    expect(await gate.idle('ses_a')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is busy from the call to its end, and gives the call’s own result (1)', async () => {
    const gate = new RevertGate();
    const call = pending<string>();
    const tracked = gate.track('ses_a', () => call.promise);
    expect(gate.busy('ses_a')).toBe(true);
    let idle: boolean | undefined;
    void gate.idle('ses_a').then((value) => (idle = value));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(idle).toBeUndefined();
    call.finish('staged');
    expect(await tracked).toBe('staged');
    await vi.advanceTimersByTimeAsync(0);
    expect(idle).toBe(true);
    expect(gate.busy('ses_a')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for every one of n calls, however they end', async () => {
    const gate = new RevertGate();
    const calls = Array.from({ length: 30 }, () => pending());
    const tracked = calls.map((call) => gate.track('ses_a', () => call.promise));
    let idle: boolean | undefined;
    void gate.idle('ses_a').then((value) => (idle = value));
    for (const [index, call] of calls.entries()) {
      if (index % 2 === 0) call.finish();
      else call.fail(new Error('rejected'));
      await vi.advanceTimersByTimeAsync(0);
      if (index < calls.length - 1) expect(idle).toBeUndefined();
    }
    expect(idle).toBe(true);
    const settled = await Promise.allSettled(tracked);
    expect(settled.filter((one) => one.status === 'rejected')).toHaveLength(15);
    expect(gate.busy('ses_a')).toBe(false);
  });

  it('a call that fails ends the wait too, and its error reaches its caller', async () => {
    const gate = new RevertGate();
    const call = pending();
    const tracked = gate.track('ses_a', () => call.promise);
    const caught = expect(tracked).rejects.toThrow('boom');
    const idle = gate.idle('ses_a');
    call.fail(new Error('boom'));
    await caught;
    expect(await idle).toBe(true);
  });

  it('ends the wait after the time given, and says the call still runs', async () => {
    const gate = new RevertGate();
    const call = pending();
    const tracked = gate.track('ses_a', () => call.promise);
    let idle: boolean | undefined;
    void gate.idle('ses_a', 1_000).then((value) => (idle = value));
    await vi.advanceTimersByTimeAsync(999);
    expect(idle).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(idle).toBe(false);
    expect(gate.busy('ses_a')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    // The call ended late: a later wait is free again.
    call.finish();
    await tracked;
    expect(await gate.idle('ses_a', 1_000)).toBe(true);
  });

  it('waits REVERT_WAIT_MS by default: past the 30 s of the call itself', async () => {
    expect(REVERT_WAIT_MS).toBeGreaterThan(30_000);
    const gate = new RevertGate();
    const call = pending();
    void gate.track('ses_a', () => call.promise);
    let idle: boolean | undefined;
    void gate.idle('ses_a').then((value) => (idle = value));
    await vi.advanceTimersByTimeAsync(REVERT_WAIT_MS - 1);
    expect(idle).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(idle).toBe(false);
  });

  it('a call of one session never makes another wait', async () => {
    const gate = new RevertGate();
    const call = pending();
    void gate.track('ses_a', () => call.promise);
    expect(gate.busy('ses_b')).toBe(false);
    expect(await gate.idle('ses_b')).toBe(true);
    call.finish();
  });

  it('keeps nothing of a session once its calls ended (very large: 1,000 sessions)', async () => {
    const gate = new RevertGate();
    const ids = Array.from({ length: 1_000 }, (_, index) => `ses_${String(index)}`);
    const calls = ids.map((id) => ({ id, call: pending() }));
    for (const { id, call } of calls) void gate.track(id, () => call.promise);
    expect(ids.every((id) => gate.busy(id))).toBe(true);
    for (const { call } of calls) call.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(ids.some((id) => gate.busy(id))).toBe(false);
  });
});
