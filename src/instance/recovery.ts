// Interrupted sessions (SPEC-INST-07) and the session side of Stop and Restart (SPEC-INST-08).
//
// - The running set: the IDs of the sessions with server status `busy` or `retry`, kept in the
//   workspace state (`opencode.runningSessions`). It follows every status change of the store while
//   the instance whose first snapshot it saw runs, written at most every 500 ms (a burst of status
//   events is one write). An instance end (a crash, a reload) sets every status idle in the store;
//   that change is not taken, so the set keeps what ran.
// - On the first snapshot of a new instance (`afterSnapshot`, inside the resync's batch, before
//   the buffered events): every session of the running set, and every root session whose
//   `time.busy` is later than its `time.idle` (or has no `time.idle`; the fallback for a lost
//   write), that does not run now is marked interrupted; their pending requests are withdrawn.
//   The record's `outcome` is that of the turn before and is not read.
// - Telling a cancel from an instance end: only this step marks a session interrupted, and only
//   for a new instance. An execution that ends `interrupted` while the instance runs (a Stop, or
//   a reject or dismiss without a message, whose reason is `shutdown`) is a cancel: its status
//   goes idle while the instance is live, so it leaves the running set and shows "Cancelled".
// - Stop and Restart (`prepareStop`): the working sessions are interrupted deepest first, then
//   the next level up; for at most 3 s, until none works, a session that starts working again is
//   interrupted again. Then the running set is cleared, so these sessions show "Cancelled", not
//   "Interrupted". A session whose turn had not ended by then keeps a `time.busy` later than its
//   `time.idle` in OpenCode: it goes into the stopped set (`opencode.stoppedSessions`) with the
//   time of the stop, and the fallback skips it until its next turn.
// No VS Code API here: the unit tests drive it with a real store and fake timers.
import type { InstanceState } from './manager';
import type { RunningInstance } from './process';
import type { ServerStatus, SessionRecord } from '../store/model';
import type { StoreChange } from '../store/state';
import { Throttle } from '../ui/throttle';

/** The running set is written at most this often (a burst of status events is one write). */
export const RUNNING_SET_WRITE_MS = 500;
/** SPEC-INST-08: how long a Stop waits for the working sessions to end. */
export const STOP_WAIT_MS = 3_000;
/** More IDs than this in the workspace state are not read: the newest are kept. */
export const MAX_STORED_IDS = 1_000;
/** IDs longer than this are no session IDs. */
const MAX_ID_LENGTH = 256;

/** A value in the workspace state: read once, written with `save` (`undefined` removes it). */
export interface Persisted<T> {
  load(): unknown;
  save(value: T | undefined): PromiseLike<void> | void;
}

/** What the recovery needs of the session store (`SessionStore` has all of it). */
export interface RecoveryStore {
  sessions(): SessionRecord[];
  session(id: string): SessionRecord | undefined;
  serverStatus(id: string): ServerStatus;
  ancestry(id: string): string[];
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
  markInterrupted(candidates: Iterable<string>): string[];
}

export interface RecoveryDeps {
  store: RecoveryStore;
  /** The instance manager: whose instance runs now. */
  source: { readonly state: InstanceState; readonly instance: RunningInstance | undefined };
  running: Persisted<string[]>;
  stopped: Persisted<Record<string, number>>;
  log: { info(message: string): void; warn(message: string): void; debug(message: string): void };
  now?: () => number;
  writeMs?: number;
  stopWaitMs?: number;
}

/** What a Stop did to the sessions, for the log and the tests. */
export interface StopReport {
  /** The sessions that worked when the Stop began. */
  working: number;
  /** Those that still worked after the wait: their turn had not ended. */
  left: number;
}

const works = (status: ServerStatus) => status !== 'idle';

/** A list of session IDs from the workspace state: strings only, each once, the newest at most. */
export function readIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter(
    (id): id is string => typeof id === 'string' && id !== '' && id.length <= MAX_ID_LENGTH,
  );
  return [...new Set(ids)].slice(-MAX_STORED_IDS);
}

/** The stopped set from the workspace state: session IDs with a finite time. */
export function readStopped(value: unknown): Map<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return new Map();
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, number] =>
      entry[0] !== '' &&
      entry[0].length <= MAX_ID_LENGTH &&
      typeof entry[1] === 'number' &&
      Number.isFinite(entry[1]),
  );
  return new Map(entries.slice(-MAX_STORED_IDS));
}

/**
 * The fallback check of SPEC-INST-07: a root session whose last turn started and never ended (a
 * busy time later than its idle time, or none), unless a Stop at `stoppedAt` or later cancelled it.
 */
export function looksRunning(session: SessionRecord, stoppedAt: number | undefined): boolean {
  const { busy, idle } = session.time;
  if (session.parentID !== undefined || busy === undefined) return false;
  if (idle !== undefined && busy <= idle) return false;
  return stoppedAt === undefined || busy > stoppedAt;
}

export class SessionRecovery {
  private ids: Set<string>;
  private stopped: Map<string, number>;
  /** The instance whose first snapshot was checked: its status changes are the running set's. */
  private live: RunningInstance | undefined;
  private written: string;
  private readonly throttle: Throttle;
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: RecoveryDeps) {
    const stored = deps.running.load();
    this.ids = new Set(readIds(stored));
    if (stored !== undefined && !Array.isArray(stored)) {
      deps.log.warn('The stored running sessions were not a list; they are ignored');
    }
    // A stored value that is not what was read (another type, duplicates, too many) is written
    // again, clean, with the first write.
    const clean = JSON.stringify([...this.ids]);
    this.written = stored === undefined || JSON.stringify(stored) === clean ? clean : '';
    this.stopped = readStopped(deps.stopped.load());
    this.throttle = new Throttle(() => void this.write(), deps.writeMs ?? RUNNING_SET_WRITE_MS);
    this.subscription = deps.store.onDidChange((change) => {
      if (change.reset || change.kinds.has('status') || change.kinds.has('sessions')) this.sync();
    });
  }

  /** The running set as it is now (for the tests and the log). */
  get runningIds(): readonly string[] {
    return [...this.ids];
  }

  /** The stopped set as it is now (for the tests). */
  get stoppedIds(): ReadonlyMap<string, number> {
    return this.stopped;
  }

  /**
   * `Connection.afterSnapshot`: in the batch of a resync, after the snapshot. For a new instance,
   * the sessions that ran when the previous one ended and do not run now are marked interrupted.
   */
  afterSnapshot(newInstance: boolean): void {
    if (this.disposed) return;
    if (newInstance) {
      this.detect();
      this.live = this.deps.source.instance;
    }
    this.sync();
    // The set started over: written once it differs from what is stored.
    if (newInstance) this.throttle.trigger();
  }

  /**
   * SPEC-INST-08, before a Stop or Restart ends the process: interrupts the working sessions,
   * deepest first, waits until none works (at most 3 s), and clears the running set. `interrupt`
   * fails when there is no connection; the time box holds all the same.
   */
  async prepareStop(interrupt: (sessionID: string) => Promise<void>): Promise<StopReport> {
    const { store, log } = this.deps;
    const now = this.deps.now ?? Date.now;
    const working = store
      .sessions()
      .filter((session) => works(store.serverStatus(session.id)))
      .map((session) => session.id);
    // From here the instance ends: no status change is the running set's any more.
    this.live = undefined;
    if (working.length > 0) {
      log.info(`Stopping ${String(working.length)} working sessions before the server ends`);
      await this.cancelAll(working, interrupt);
    }
    const left = store
      .sessions()
      .filter((session) => works(store.serverStatus(session.id)))
      .map((session) => session.id);
    // The process ends next: these never get their end in OpenCode's record.
    const at = now();
    for (const id of left) {
      this.stopped.delete(id);
      this.stopped.set(id, at);
    }
    while (this.stopped.size > MAX_STORED_IDS) {
      const oldest = this.stopped.keys().next().value;
      if (oldest === undefined) break;
      this.stopped.delete(oldest);
    }
    if (left.length > 0) {
      log.info(`${String(left.length)} sessions still worked when the server ended`);
      await this.saveStopped();
    }
    this.ids.clear();
    await this.write();
    return { working: working.length, left: left.length };
  }

  /** Writes what is pending and stops (`deactivate`). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.subscription.dispose();
    this.throttle.dispose();
    await this.write();
  }

  /** Children first, level by level; then the watch until nothing works or the time is up. */
  private async cancelAll(
    working: readonly string[],
    interrupt: (sessionID: string) => Promise<void>,
  ): Promise<void> {
    const { store, log } = this.deps;
    const send = async (id: string) => {
      try {
        await interrupt(id);
      } catch (error) {
        log.debug(
          `Interrupting a session before the stop failed: ${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
    };
    let done = () => {};
    const finished = new Promise<void>((resolve) => (done = resolve));
    const timer = setTimeout(done, this.deps.stopWaitMs ?? STOP_WAIT_MS);
    // A session that starts working again (a cancelled subagent's result starts its parent) is
    // interrupted again; nothing is to run any more.
    const seen = new Map(store.sessions().map((s) => [s.id, works(store.serverStatus(s.id))]));
    const check = () => {
      let any = false;
      for (const session of store.sessions()) {
        const now = works(store.serverStatus(session.id));
        if (now && seen.get(session.id) === false) void send(session.id);
        seen.set(session.id, now);
        any ||= now;
      }
      if (!any) done();
    };
    const subscription = store.onDidChange(check);
    try {
      const levels = new Map<number, string[]>();
      for (const id of working) {
        const depth = store.ancestry(id).length;
        levels.set(depth, [...(levels.get(depth) ?? []), id]);
      }
      const order = [...levels.keys()].sort((a, b) => b - a);
      const sending = (async () => {
        for (const depth of order) await Promise.all((levels.get(depth) ?? []).map(send));
      })();
      await Promise.race([sending.then(check), finished]);
      await finished;
    } finally {
      clearTimeout(timer);
      subscription.dispose();
    }
  }

  /** Marks the sessions of the running set and of the fallback check that do not run now. */
  private detect(): void {
    const { store, log } = this.deps;
    const candidates = new Set(this.ids);
    for (const session of store.sessions()) {
      if (looksRunning(session, this.stopped.get(session.id))) candidates.add(session.id);
    }
    const marked = store.markInterrupted(candidates);
    log.info(`Sessions interrupted when OpenCode ended: ${String(marked.length)}`);
    // The running set starts over from the statuses of the new instance (`sync`).
    this.ids.clear();
    this.pruneStopped();
  }

  /** Forgets stopped sessions that are gone or ran again since. */
  private pruneStopped(): void {
    let changed = false;
    for (const [id, at] of [...this.stopped]) {
      const session = this.deps.store.session(id);
      const busy = session?.time.busy;
      const idle = session?.time.idle;
      const ended = busy === undefined || (idle !== undefined && idle >= busy);
      if (!session || ended || busy > at) {
        this.stopped.delete(id);
        changed = true;
      }
    }
    if (changed) void this.saveStopped();
  }

  /** The running set follows the statuses of the live instance. */
  private sync(): void {
    if (this.disposed) return;
    const { source, store } = this.deps;
    const instance = source.instance;
    if (source.state !== 'running' || instance === undefined || instance !== this.live) return;
    let changed = false;
    for (const id of [...this.ids]) {
      if (!store.session(id) || !works(store.serverStatus(id))) {
        this.ids.delete(id);
        changed = true;
      }
    }
    for (const session of store.sessions()) {
      if (works(store.serverStatus(session.id)) && !this.ids.has(session.id)) {
        this.ids.add(session.id);
        changed = true;
      }
    }
    if (changed) this.throttle.trigger();
  }

  private async write(): Promise<void> {
    const ids = [...this.ids].slice(-MAX_STORED_IDS);
    const text = JSON.stringify(ids);
    if (text === this.written) return;
    this.written = text;
    try {
      await this.deps.running.save(ids.length > 0 ? ids : undefined);
    } catch (error) {
      this.deps.log.warn(
        `Saving the running sessions failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async saveStopped(): Promise<void> {
    try {
      await this.deps.stopped.save(
        this.stopped.size > 0 ? Object.fromEntries(this.stopped) : undefined,
      );
    } catch (error) {
      this.deps.log.warn(
        `Saving the stopped sessions failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
