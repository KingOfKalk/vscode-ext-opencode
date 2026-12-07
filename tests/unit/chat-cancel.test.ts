// SPEC-SUB-05, SPEC-CHAT-07: the cancel cascade with a fake store and fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import { CancelCascade, RECHECK_MS } from '../../src/chat/cancel';
import type { ServerStatus } from '../../src/store/model';
import type { Descendant, StoreChange } from '../../src/store/store';

/** A session tree with server statuses; `set` reports a change like the store does. */
class FakeStore {
  readonly status = new Map<string, ServerStatus>();
  readonly parents = new Map<string, string>();
  private readonly listeners = new Set<(change: StoreChange) => void>();

  add(id: string, parent: string | undefined, status: ServerStatus = 'idle'): void {
    if (parent !== undefined) this.parents.set(id, parent);
    this.status.set(id, status);
  }

  serverStatus(id: string): ServerStatus {
    return this.status.get(id) ?? 'idle';
  }

  descendants(id: string): Descendant[] {
    const found: Descendant[] = [];
    const walk = (parent: string, depth: number) => {
      for (const [child, of] of this.parents) {
        if (of !== parent) continue;
        found.push({ id: child, depth });
        walk(child, depth + 1);
      }
    };
    walk(id, 1);
    return found.sort((a, b) => b.depth - a.depth);
  }

  onDidChange(listener: (change: StoreChange) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  get listening(): number {
    return this.listeners.size;
  }

  set(id: string, status: ServerStatus, parent?: string): void {
    if (parent !== undefined) this.parents.set(id, parent);
    this.status.set(id, status);
    const change: StoreChange = {
      kinds: new Set(['status']),
      sessionIDs: new Set([id]),
      reset: false,
      withdrawn: { permissions: [], forms: [] },
      settled: [],
      settledForms: [],
      filesystem: [],
      committed: [],
      stepped: [],
    };
    for (const listener of [...this.listeners]) listener(change);
  }
}

describe('CancelCascade (SPEC-SUB-05)', () => {
  let store: FakeStore;
  let interrupted: string[];
  let relisted: number;
  let trees: string[][];
  let warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  let cascade: CancelCascade;

  beforeEach(() => {
    vi.useFakeTimers();
    store = new FakeStore();
    interrupted = [];
    relisted = 0;
    trees = [];
    warn = vi.fn<(message: string) => void>();
    cascade = new CancelCascade({
      store,
      interrupt: (id) => {
        interrupted.push(id);
        return Promise.resolve();
      },
      relistPermissions: (tree) => {
        trees.push([...tree]);
        relisted++;
        return Promise.resolve();
      },
      log: { debug: () => undefined, warn },
    });
    // R works with two subagents; one of them has a working subagent of its own, one is idle.
    store.add('R', undefined, 'busy');
    store.add('A', 'R', 'busy');
    store.add('A1', 'A', 'retry');
    store.add('B', 'R', 'busy');
    store.add('C', 'R', 'idle');
    store.add('X', undefined, 'busy');
  });

  afterEach(() => {
    cascade.dispose();
    vi.useRealTimers();
  });

  it('interrupts the session first, then its working descendants deepest first, never idle or other trees', async () => {
    await cascade.cancel('R');
    expect(interrupted).toEqual(['R', 'A1', 'A', 'B']);
    expect(relisted).toBe(1);
    // Only the requests of the cancelled tree are looked at.
    expect(trees).toEqual([['A1', 'A', 'B', 'C', 'R']]);
  });

  it('in a subagent, stops only that subagent and those below it', async () => {
    await cascade.cancel('A');
    expect(interrupted).toEqual(['A', 'A1']);
  });

  it('interrupts again what starts working within 2 s: a parent turn from a cancelled result, a new subagent', async () => {
    await cascade.cancel('R');
    interrupted = [];
    // The interrupts end; a status that stays working is no new turn.
    for (const id of ['A1', 'A', 'B']) store.set(id, 'idle');
    store.set('R', 'busy');
    expect(interrupted).toEqual([]);
    store.set('R', 'idle');
    // The background result of a cancelled subagent starts a parent turn.
    store.set('R', 'busy');
    expect(interrupted).toEqual(['R']);
    // That turn started a new subagent before the interrupt reached it.
    store.set('D', 'busy', 'R');
    expect(interrupted).toEqual(['R', 'D']);
    expect(cascade.watching('R')).toBe(true);
  });

  it('re-checks after 2 s: whatever of the tree still works is interrupted, deepest first', async () => {
    await cascade.cancel('R');
    interrupted = [];
    store.status.set('A', 'idle');
    store.status.set('B', 'idle');
    vi.advanceTimersByTime(RECHECK_MS - 1);
    expect(interrupted).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(interrupted).toEqual(['A1', 'R']);
    expect(relisted).toBe(2);
    expect(cascade.watching('R')).toBe(false);
    expect(store.listening).toBe(0);
    // After the re-check a new turn is the user's own.
    interrupted = [];
    store.set('R', 'idle');
    store.set('R', 'busy');
    expect(interrupted).toEqual([]);
  });

  it('a message the user sends ends the watch: its turn runs', async () => {
    await cascade.cancel('R');
    for (const id of ['R', 'A1', 'A', 'B']) store.set(id, 'idle');
    interrupted = [];
    cascade.endWatch('R');
    store.set('R', 'busy');
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(interrupted).toEqual([]);
  });

  it('fails when the working session itself is not interrupted; a failed descendant is logged by its type and the rest go on', async () => {
    const failing = new CancelCascade({
      store,
      interrupt: (id) => {
        interrupted.push(id);
        return id === 'R' || id === 'A1'
          ? Promise.reject(
              new OpenCodeError(0, 'NetworkError', `no ${id} in ses_secret`, undefined),
            )
          : Promise.resolve();
      },
      relistPermissions: () => Promise.reject(new Error('offline')),
      log: { debug: () => undefined, warn },
    });
    await expect(failing.cancel('R')).rejects.toThrow('no R');
    expect(interrupted).toEqual(['R']);
    interrupted = [];
    await failing.cancel('A');
    expect(interrupted).toEqual(['A', 'A1']);
    expect(warn.mock.calls.map(([line]) => line)).toEqual([
      'Interrupting a session failed: NetworkError',
      'Listing the permission requests after a cancel failed: Error',
    ]);
    failing.dispose();
  });

  it('Stop on an idle parent goes on with its working subagents when the parent cannot be interrupted', async () => {
    store.status.set('R', 'idle');
    const failing = new CancelCascade({
      store,
      interrupt: (id) => {
        interrupted.push(id);
        return id === 'R' ? Promise.reject(new Error('idle')) : Promise.resolve();
      },
      relistPermissions: () => Promise.resolve(),
      log: { debug: () => undefined, warn },
    });
    await failing.cancel('R');
    expect(interrupted).toEqual(['R', 'A1', 'A', 'B']);
    expect(warn.mock.calls.map(([line]) => line)).toEqual(['Interrupting a session failed: Error']);
    failing.dispose();
  });

  it('two cancels at once leave one watch, which ends at 2 s: the next turn runs and nothing listens', async () => {
    await Promise.all([cascade.cancel('R'), cascade.cancel('R')]);
    expect(store.listening).toBe(1);
    for (const id of ['R', 'A1', 'A', 'B']) store.set(id, 'idle');
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(cascade.watching('R')).toBe(false);
    expect(store.listening).toBe(0);
    interrupted = [];
    // A later turn of the tree is the user's own.
    store.set('R', 'busy');
    store.set('D', 'busy', 'R');
    await vi.advanceTimersByTimeAsync(RECHECK_MS * 2);
    expect(interrupted).toEqual([]);
  });

  it('a cancel during the watch of another replaces it; the first timer ends nothing of the second', async () => {
    await cascade.cancel('R');
    await vi.advanceTimersByTimeAsync(RECHECK_MS / 2);
    for (const id of ['R', 'A1', 'A', 'B']) store.set(id, 'busy');
    await cascade.cancel('R');
    expect(store.listening).toBe(1);
    // The first watch would have ended here; the second one still watches.
    await vi.advanceTimersByTimeAsync(RECHECK_MS / 2);
    expect(cascade.watching('R')).toBe(true);
    await vi.advanceTimersByTimeAsync(RECHECK_MS / 2);
    expect(cascade.watching('R')).toBe(false);
    expect(store.listening).toBe(0);
  });

  it('a message sent while the cascade runs: no watch starts and its turn is not interrupted', async () => {
    const sending = new CancelCascade({
      store,
      interrupt: (id) => {
        interrupted.push(id);
        // The user sends while the last subagent is being interrupted.
        if (id === 'B') sending.endWatch('R');
        return Promise.resolve();
      },
      relistPermissions: () => Promise.resolve(),
      log: { debug: () => undefined, warn },
    });
    await sending.cancel('R');
    expect(interrupted).toEqual(['R', 'A1', 'A', 'B']);
    expect(sending.watching('R')).toBe(false);
    expect(store.listening).toBe(0);
    interrupted = [];
    store.set('R', 'idle');
    store.set('R', 'busy');
    await vi.advanceTimersByTimeAsync(RECHECK_MS * 2);
    expect(interrupted).toEqual([]);
    sending.dispose();
  });

  it('a message sent during step 2: the remaining subagents are interrupted all the same, no watch starts', async () => {
    let relists = 0;
    const sending = new CancelCascade({
      store,
      interrupt: (id) => {
        interrupted.push(id);
        // The parent is idle while its background subagents run: the user sends during step 2.
        if (id === 'A1') sending.endWatch('R');
        return Promise.resolve();
      },
      relistPermissions: () => {
        relists++;
        return Promise.resolve();
      },
      log: { debug: () => undefined, warn },
    });
    await sending.cancel('R');
    expect(interrupted).toEqual(['R', 'A1', 'A', 'B']);
    expect(sending.watching('R')).toBe(false);
    expect(sending.cancelling('R')).toBe(false);
    expect(relists).toBe(1);
    sending.dispose();
  });

  it('a message sent while the re-check runs: its turn is not interrupted, the stopped subagents are', async () => {
    let rechecking = false;
    const sending = new CancelCascade({
      store,
      interrupt: (id) => {
        interrupted.push(id);
        // During the re-check, the user sends while A1 is interrupted.
        if (rechecking && id === 'A1') sending.endWatch('R');
        return Promise.resolve();
      },
      relistPermissions: () => Promise.resolve(),
      log: { debug: () => undefined, warn },
    });
    await sending.cancel('R');
    interrupted = [];
    rechecking = true;
    // A1, B and R still work at 2 s: the re-check interrupts A1, then the send comes.
    store.status.set('A', 'idle');
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    // B belongs to the stopped turn; R, which still works, is the user's new turn now.
    expect(interrupted).toEqual(['A1', 'B']);
    sending.dispose();
  });
});
