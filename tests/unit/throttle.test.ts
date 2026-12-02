// SPEC-API-10: native views refresh at most every 250 ms.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REFRESH_INTERVAL_MS, Throttle } from '../../src/ui/throttle';

describe('Throttle (SPEC-API-10)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is 250 ms', () => {
    expect(REFRESH_INTERVAL_MS).toBe(250);
  });

  it('runs the first trigger at once', () => {
    const run = vi.fn();
    new Throttle(run).trigger();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('collapses triggers inside the interval into one run at its end', () => {
    const run = vi.fn();
    const throttle = new Throttle(run);
    throttle.trigger();
    for (let i = 0; i < 50; i++) {
      vi.advanceTimersByTime(4);
      throttle.trigger();
    }
    // 200 ms in: still only the first run.
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(49);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('never runs more than once per 250 ms under a steady stream of triggers', () => {
    const times: number[] = [];
    const throttle = new Throttle(() => times.push(Date.now()));
    for (let i = 0; i < 1000; i++) {
      throttle.trigger();
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(250);
    expect(times.length).toBeGreaterThan(30);
    for (let i = 1; i < times.length; i++) {
      expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(250);
    }
    // 10 s of triggers, one run per 250 ms: at most 40 (plus the first and the trailing one).
    expect(times.length).toBeLessThanOrEqual(42);
  });

  it('runs a trigger after a quiet time at once again', () => {
    const run = vi.fn();
    const throttle = new Throttle(run);
    throttle.trigger();
    vi.advanceTimersByTime(300);
    throttle.trigger();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('is not fooled by a change of the wall clock', () => {
    const run = vi.fn();
    const throttle = new Throttle(run);
    throttle.trigger();
    // The clock jumps back an hour: the next trigger is still due 250 ms after the first.
    vi.setSystemTime(Date.now() - 3_600_000);
    vi.advanceTimersByTime(250);
    throttle.trigger();
    expect(run).toHaveBeenCalledTimes(2);
    // The clock jumps forward an hour: a trigger right after a run still waits.
    vi.setSystemTime(Date.now() + 3_600_000);
    throttle.trigger();
    expect(run).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(250);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('does not run after dispose, also not a trigger that waits', () => {
    const run = vi.fn();
    const throttle = new Throttle(run);
    throttle.trigger();
    throttle.trigger();
    throttle.dispose();
    vi.advanceTimersByTime(1000);
    throttle.trigger();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('flush runs at once inside the interval and drops the run that waited (SPEC-API-10 first token)', () => {
    const run = vi.fn();
    const throttle = new Throttle(run, 50);
    throttle.trigger();
    throttle.trigger();
    vi.advanceTimersByTime(10);
    throttle.flush();
    expect(run).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(2);
    // After the interval a trigger runs at once again.
    throttle.trigger();
    expect(run).toHaveBeenCalledTimes(3);
    throttle.dispose();
    throttle.flush();
    expect(run).toHaveBeenCalledTimes(3);
  });
});
