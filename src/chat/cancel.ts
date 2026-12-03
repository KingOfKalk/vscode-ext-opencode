// Cancel including subagents (SPEC-SUB-05, SPEC-CHAT-07): Stop interrupts the session and every
// session below it that works, and keeps them stopped for 2 s, because an interrupted subagent
// hands a "cancelled" background result to its parent, which starts a new parent turn (2.4.1–2.4.3).
// No VS Code API here: the unit tests drive it with a fake store and fake timers.
import { OpenCodeError } from '../api/errors';
import type { ServerStatus } from '../store/model';
import type { Descendant, StoreChange } from '../store/store';

/** SPEC-SUB-05 step 3: how long after the cancel the sessions are checked again. */
export const RECHECK_MS = 2_000;

/** What the cascade needs of the session store (`SessionStore` has all of it). */
export interface CascadeStore {
  serverStatus(id: string): ServerStatus;
  /** Every session below `id`, deepest first. */
  descendants(id: string): Descendant[];
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

export interface CascadeDeps {
  store: CascadeStore;
  /** `POST /api/session/{sessionID}/interrupt`. */
  interrupt(sessionID: string): Promise<void>;
  /**
   * Lists the pending permission requests again and withdraws the prompts of those of the tree
   * (the session and its descendants) that are gone; it adds none and touches no other session:
   * an interrupt emits no `permission.replied` (SPEC-CHAT-07).
   */
  relistPermissions(tree: readonly string[]): Promise<void>;
  log: { debug(message: string): void; warn(message: string): void };
  /** {@link CancelCascade.cancelling} of the session may have changed. */
  changed?(sessionID: string): void;
}

interface Watch {
  timer: ReturnType<typeof setTimeout>;
  subscription: { dispose(): void };
  /** The sessions of the tree and whether each worked when last seen. */
  working: Map<string, boolean>;
}

const works = (status: ServerStatus) => status !== 'idle';

/** The error type for the log: OpenCode's type, never its message (it may quote the session). */
const typeOf = (error: unknown) =>
  error instanceof OpenCodeError ? error.type : error instanceof Error ? error.name : 'unknown';

/**
 * The cancel cascade. Steps of SPEC-SUB-05:
 * 1. interrupt the session, so it starts no new subagents;
 * 2. interrupt its descendants that work (`busy` or `retry`), deepest first;
 * 3. for 2 s, interrupt the session or a descendant again as soon as it starts working again (a
 *    new turn, or a new subagent), and at the end interrupt whatever still works.
 * After steps 2 and 3 the permission requests of the tree are listed again. A message the user
 * sends to the session (`endWatch`) ends its watch, also one a running cancel would start later:
 * that turn is wanted. The subagents of the stopped turn are interrupted all the same.
 */
export class CancelCascade {
  private readonly watches = new Map<string, Watch>();
  /** Counts the messages the user sent per session; a cancel stops when it changes. */
  private readonly sends = new Map<string, number>();
  /** The steps 1 and 2 and the re-checks under way per session. */
  private readonly running = new Map<string, number>();

  constructor(private readonly deps: CascadeDeps) {}

  /**
   * Steps 1 and 2, then the watch of step 3. Fails only if the session itself worked and was not
   * interrupted: a Stop on an idle parent goes on with its working subagents.
   */
  async cancel(sessionID: string): Promise<void> {
    const { store } = this.deps;
    this.enter(sessionID);
    try {
      this.stopWatch(sessionID);
      const generation = this.generation(sessionID);
      const working = works(store.serverStatus(sessionID));
      try {
        await this.deps.interrupt(sessionID);
      } catch (error) {
        if (working) throw error;
        this.deps.log.warn(`Interrupting a session failed: ${typeOf(error)}`);
      }
      // A message sent meanwhile does not keep these working: they belong to the stopped turn.
      for (const descendant of store.descendants(sessionID)) {
        if (works(store.serverStatus(descendant.id))) await this.interrupt(descendant.id);
      }
      // A message sent meanwhile: its turn runs, nothing watches it.
      if (this.generation(sessionID) === generation) this.watch(sessionID, generation);
      await this.relist(sessionID);
    } finally {
      this.leave(sessionID);
    }
  }

  /** The user sent a message to the session: its new turn is not cancelled. */
  endWatch(sessionID: string): void {
    this.sends.set(sessionID, this.generation(sessionID) + 1);
    this.stopWatch(sessionID);
  }

  /** Whether a cancel of the session is still watching (for tests and the log). */
  watching(sessionID: string): boolean {
    return this.watches.has(sessionID);
  }

  /**
   * Whether a cancel of the session is under way: its steps 1 and 2, its watch or its re-check
   * (the chat editor's "Stopping...", SPEC-CHAT-07). A message the user sends ends it.
   */
  cancelling(sessionID: string): boolean {
    return (this.running.get(sessionID) ?? 0) > 0 || this.watches.has(sessionID);
  }

  dispose(): void {
    for (const sessionID of [...this.watches.keys()]) this.stopWatch(sessionID);
  }

  private generation(sessionID: string): number {
    return this.sends.get(sessionID) ?? 0;
  }

  private stopWatch(sessionID: string): void {
    const watch = this.watches.get(sessionID);
    if (!watch) return;
    this.watches.delete(sessionID);
    clearTimeout(watch.timer);
    watch.subscription.dispose();
    this.deps.changed?.(sessionID);
  }

  private enter(sessionID: string): void {
    this.running.set(sessionID, (this.running.get(sessionID) ?? 0) + 1);
    this.deps.changed?.(sessionID);
  }

  private leave(sessionID: string): void {
    const count = (this.running.get(sessionID) ?? 0) - 1;
    if (count > 0) this.running.set(sessionID, count);
    else this.running.delete(sessionID);
    this.deps.changed?.(sessionID);
  }

  /** The session and its descendants, deepest first, the session last. */
  private tree(sessionID: string): string[] {
    return [...this.deps.store.descendants(sessionID).map((d) => d.id), sessionID];
  }

  private watch(sessionID: string, generation: number): void {
    const { store } = this.deps;
    // One watch per session: a second cancel replaces the first one's, which ends for good.
    this.stopWatch(sessionID);
    // A session that still works now is one whose interrupt has not ended yet: only a change from
    // idle to working (or a new session) is a new turn. The final re-check catches the rest.
    const working = new Map(this.tree(sessionID).map((id) => [id, works(store.serverStatus(id))]));
    const watch: Watch = {
      working,
      subscription: store.onDidChange(() => {
        if (this.watches.get(sessionID) !== watch) return;
        for (const id of this.tree(sessionID)) {
          const now = works(store.serverStatus(id));
          const before = watch.working.get(id);
          watch.working.set(id, now);
          if (now && before !== true) {
            this.deps.log.debug('Interrupted a session that started again after a cancel');
            void this.interrupt(id);
          }
        }
      }),
      timer: setTimeout(() => {
        // Only its own watch: a later cancel's watch runs to its own end.
        if (this.watches.get(sessionID) !== watch) return;
        // The re-check takes over from the watch: the cancel stays under way without a gap.
        this.enter(sessionID);
        this.stopWatch(sessionID);
        void this.recheck(sessionID, generation).finally(() => this.leave(sessionID));
      }, RECHECK_MS),
    };
    this.watches.set(sessionID, watch);
    this.deps.changed?.(sessionID);
  }

  /** Step 3 at 2 s: whatever of the tree still works is interrupted, deepest first. */
  private async recheck(sessionID: string, generation: number): Promise<void> {
    let interrupted = false;
    for (const id of this.tree(sessionID)) {
      // A message sent meanwhile starts a turn of the session that is wanted; the subagents
      // listed here belong to the stopped turn.
      if (id === sessionID && this.generation(sessionID) !== generation) continue;
      if (!works(this.deps.store.serverStatus(id))) continue;
      interrupted = true;
      await this.interrupt(id);
    }
    if (interrupted) this.deps.log.debug('The re-check after a cancel interrupted a session again');
    await this.relist(sessionID);
  }

  private async interrupt(sessionID: string): Promise<void> {
    try {
      await this.deps.interrupt(sessionID);
    } catch (error) {
      this.deps.log.warn(`Interrupting a session failed: ${typeOf(error)}`);
    }
  }

  private async relist(sessionID: string): Promise<void> {
    try {
      await this.deps.relistPermissions(this.tree(sessionID));
    } catch (error) {
      this.deps.log.warn(`Listing the permission requests after a cancel failed: ${typeOf(error)}`);
    }
  }
}
