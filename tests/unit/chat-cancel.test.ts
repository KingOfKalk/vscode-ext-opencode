// SPEC-SUB-05, SPEC-CHAT-07: the cancel cascade with a fake store and fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    };
    for (const listener of [...this.listeners]) listener(change);
  }
}

describe('CancelCascade (SPEC-SUB-05)', () => {
  let store: FakeStore;
  let interrupted: string[];
  let relisted: number;
  let warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  let cascade: CancelCascade;

  beforeEach(() => {
    vi.useFakeTimers();
    store = new FakeStore();
    interrupted = [];
    relisted = 0;
    warn = vi.fn<(message: string) => void>();
    cascade = new CancelCascade({
      store,
      interrupt: (id) => {
        interrupted.push(id);
        return Promise.resolve();
      },
      relistPermissions: () => {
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

  it('fails when the session itself is not interrupted; a failed descendant is logged and the rest go on', async () => {
    const failing = new CancelCascade({
      store,
      interrupt: (id) => {
        interrupted.push(id);
        return id === 'R' || id === 'A1'
          ? Promise.reject(new Error(`no ${id}`))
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
      'Interrupting a session failed: no A1',
      'Listing the permission requests after a cancel failed: offline',
    ]);
    failing.dispose();
  });
});
