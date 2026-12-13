// SPEC-CHG-11, FR-CHG-12 (#360): a new session of a default review mode "per change" gets the mode
// once the store knows its record, within 5 s. Known at once, arriving at 4,999 ms, the timeout (no
// write, a warning, a log line with the ID only, the listener gone) and a failed switch. A fake
// store, fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NEW_SESSION_WAIT_MS,
  perChangeDefault,
  storeKnows,
} from '../../src/sessions/perChangeDefault';

const t = (message: string, ...args: (string | number | boolean)[]) =>
  message.replace(/\{(\d+)\}/gu, (_, index: string) => String(args[Number(index)]));

describe('perChangeDefault (#360)', () => {
  let known: Set<string>;
  let listeners: Set<() => void>;
  let sets: string[];
  let outcome: { ok: true } | { ok: false; error: string };
  let warnings: string[];
  let lines: string[];

  const store = {
    session: (id: string) => (known.has(id) ? { id } : undefined),
    onDidChange: (listener: () => void) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
  /** The store learns of a session. */
  const arrive = (id: string) => {
    known.add(id);
    for (const listener of [...listeners]) listener();
  };
  const enter = () =>
    perChangeDefault({
      store,
      set: (id) => {
        sets.push(id);
        return Promise.resolve(outcome);
      },
      warn: (message) => warnings.push(message),
      log: { warn: (message) => lines.push(message) },
      t,
    });

  beforeEach(() => {
    vi.useFakeTimers();
    known = new Set();
    listeners = new Set();
    sets = [];
    outcome = { ok: true };
    warnings = [];
    lines = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits 5 s by default', () => {
    expect(NEW_SESSION_WAIT_MS).toBe(5000);
  });

  it('a session the store knows at 0 ms: the mode is set at once, no listener, no warning', async () => {
    known.add('ses_a');
    await enter()('ses_a');
    expect(sets).toEqual(['ses_a']);
    expect(listeners.size).toBe(0);
    expect(warnings).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('a session that arrives at 4,999 ms: the mode is set, the listener and the timer go', async () => {
    const done = enter()('ses_a');
    // Other sessions arriving change nothing.
    arrive('ses_other');
    await vi.advanceTimersByTimeAsync(4999);
    expect(sets).toEqual([]);
    arrive('ses_a');
    await done;
    expect(sets).toEqual(['ses_a']);
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(warnings).toEqual([]);
  });

  it('a session that does not arrive within 5,000 ms: nothing is written; a warning, a log line with the ID only', async () => {
    const done = enter()('ses_a');
    await vi.advanceTimersByTimeAsync(NEW_SESSION_WAIT_MS);
    await done;
    expect(sets).toEqual([]);
    expect(listeners.size).toBe(0);
    expect(warnings).toEqual([
      'The new session is not in review mode "Per change": The session did not arrive from OpenCode in time.',
    ]);
    expect(lines).toEqual(['Review mode perChange of new session ses_a was not set']);
    // Arriving later writes nothing.
    arrive('ses_a');
    await vi.advanceTimersByTimeAsync(NEW_SESSION_WAIT_MS);
    expect(sets).toEqual([]);
  });

  it('a switch that fails: a warning with its error, as a notification shows it (no link)', async () => {
    known.add('ses_a');
    outcome = { ok: false, error: 'PATCH failed [x](command:y)' };
    await enter()('ses_a');
    expect(sets).toEqual(['ses_a']);
    expect(warnings).toEqual([
      'The new session is not in review mode "Per change": PATCH failed ［x］(command:y)',
    ]);
    expect(lines).toEqual(['Review mode perChange of new session ses_a was not set']);
  });

  it('storeKnows: false after the time, true when the session arrives first', async () => {
    const late = storeKnows(store, 'ses_b', 10);
    await vi.advanceTimersByTimeAsync(10);
    await expect(late).resolves.toBe(false);
    const soon = storeKnows(store, 'ses_c', 10);
    arrive('ses_c');
    await expect(soon).resolves.toBe(true);
    expect(listeners.size).toBe(0);
  });
});
