// Interrupted sessions (SPEC-INST-07) and the session side of Stop and Restart (SPEC-INST-08).
//
// - The running set: the IDs of the sessions with server status `busy` or `retry`, kept in the
//   workspace state (`opencode.runningSessions`). It follows the status changes of the store while
//   the instance whose first snapshot it checked runs, written at most every 500 ms (a burst of
//   status events is one write). An instance end (a crash, a reload) sets every status idle in the
//   store; that change is not taken, so the set keeps what ran.
// - On the first snapshot of a new instance (`afterSnapshot`, inside the resync's batch, before
//   the buffered events): every session of the running set, every root session whose `time.busy`
//   is later than its `time.idle` (or has no `time.idle`; the fallback for a lost write), and
//   every session still marked from before whose last turn is still the cut-off one, that does not
//   run now is marked interrupted; their pending requests are withdrawn. The record's `outcome` is
//   that of the turn before and is not read.
// - The marked sessions stay in the workspace state (`opencode.interruptedSessions`, with the
//   `time.busy` of the cut-off turn) until the flag goes (Continue, a new message, the session
//   deleted), so "Interrupted" outlives a second reload or restart.
// - Telling a cancel from an instance end: only this step marks a session interrupted, and only
//   for a new instance. An execution that ends `interrupted` while the instance runs (a Stop, or
//   a reject or dismiss without a message, whose reason is `shutdown`) is a cancel: its status
//   goes idle while the instance is live, so it leaves the running set and shows "Cancelled".
//   OpenCode writes no `time.idle` for a turn that ends so (2.4.1–2.4.3): a root whose turn ends
//   other than `succeeded` while the instance runs goes into the stopped set (below), so the
//   fallback does not take it for a cut-off turn after the next restart.
// - Stop and Restart (`prepareStop`): the working sessions are interrupted deepest first, then
//   the next level up, at most 8 at a time; for at most 3 s, until none works, a session that
//   starts working again is interrupted again. Then the running set is cleared, so these sessions
//   show "Cancelled", not "Interrupted". A session whose turn had not ended by then (or when the
//   process ended by itself during the wait) keeps a `time.busy` later than its `time.idle` in
//   OpenCode: it goes into the stopped set (`opencode.stoppedSessions`) with the time of the stop,
//   and the fallback skips it until its next turn. The time is the extension host's clock; the
//   server runs on the same machine (it is spawned by this extension host), so the clocks agree.
// - A window without workspace storage (no folder) shares its database with every other such
//   window (`no-workspace.db`): another window's working session would look interrupted here, and
//   Continue would run its turn twice. There nothing is detected and nothing is stored.
// No VS Code API here: the unit tests drive it with a real store and fake timers.
import type { InstanceState } from './manager';
import type { RunningInstance } from './process';
import type { Flag, StoreChange } from '../store/state';
import type { ServerStatus, SessionRecord } from '../store/model';
import { Throttle } from '../ui/throttle';

/** The running set is written at most this often (a burst of status events is one write). */
export const RUNNING_SET_WRITE_MS = 500;
/** SPEC-INST-08: how long a Stop waits for the working sessions to end. */
export const STOP_WAIT_MS = 3_000;
/** More IDs than this in the workspace state are not read: the newest are kept. */
export const MAX_STORED_IDS = 1_000;
/** SPEC-INST-08: interrupts of one level of the tree that are on their way at once. */
export const STOP_CONCURRENCY = 8;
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
  hasFlag(id: string, flag: Flag): boolean;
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
  interrupted: Persisted<Record<string, number>>;
  /**
   * False in a window without workspace storage: its database is shared (SPEC-INST-07, OS-5), so
   * nothing is detected or stored. Default true.
   */
  detect?: boolean;
  log: { info(message: string): void; warn(message: string): void; debug(message: string): void };
  now?: () => number;
  writeMs?: number;
  stopWaitMs?: number;
}

/** What a Stop did to the sessions, for the log and the tests. */
export interface StopReport {
  /** The sessions that worked when the Stop began. */
  working: number;
  /** Those that still worked after the wait, or when the process ended by itself. */
  left: number;
}

const works = (status: ServerStatus) => status !== 'idle';
const validId = (id: string) => id !== '' && id.length <= MAX_ID_LENGTH;

/** A list of session IDs from the workspace state: strings only, each once, the newest at most. */
export function readIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter((id): id is string => typeof id === 'string' && validId(id));
  return [...new Set(ids)].slice(-MAX_STORED_IDS);
}

/** Session IDs with a finite number from the workspace state (the stopped and marked sets). */
export function readTimes(value: unknown): Map<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return new Map();
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, number] =>
      validId(entry[0]) && typeof entry[1] === 'number' && Number.isFinite(entry[1]),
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

/** Runs `work` for every item, at most `limit` at a time. */
async function pooled<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      if (item !== undefined) await work(item);
    }
  });
  await Promise.all(lanes);
}

/** A map as stored: the newest `MAX_STORED_IDS` entries, as a JSON text to tell a change. */
const mapText = (map: ReadonlyMap<string, number>) =>
  JSON.stringify([...map].slice(-MAX_STORED_IDS));

export class SessionRecovery {
  private readonly enabled: boolean;
  private ids: Set<string>;
  private stopped: Map<string, number>;
  /** The sessions marked interrupted, with the `time.busy` of the cut-off turn (0: none). */
  private marked: Map<string, number>;
  /** The instance whose first snapshot was checked: its status changes are the running set's. */
  private live: RunningInstance | undefined;
  private written: { running: string; marked: string };
  private readonly throttle: Throttle;
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: RecoveryDeps) {
    this.enabled = deps.detect ?? true;
    const stored = this.enabled ? deps.running.load() : undefined;
    this.ids = new Set(readIds(stored));
    if (stored !== undefined && !Array.isArray(stored)) {
      deps.log.warn('The stored running sessions were not a list; they are ignored');
    }
    // A stored value that is not what was read (another type, duplicates, too many) is written
    // again, clean, with the first write.
    const clean = JSON.stringify([...this.ids]);
    const markedStored = this.enabled ? deps.interrupted.load() : undefined;
    this.marked = readTimes(markedStored);
    this.written = {
      running: stored === undefined || JSON.stringify(stored) === clean ? clean : '',
      marked:
        markedStored === undefined ||
        JSON.stringify(markedStored) === JSON.stringify(Object.fromEntries(this.marked))
          ? mapText(this.marked)
          : '',
    };
    const stoppedStored = this.enabled ? deps.stopped.load() : undefined;
    this.stopped = readTimes(stoppedStored);
    for (const [name, value] of [
      ['interrupted', markedStored],
      ['stopped', stoppedStored],
    ] as const) {
      if (
        value !== undefined &&
        (typeof value !== 'object' || value === null || Array.isArray(value))
      )
        deps.log.warn(`The stored ${name} sessions were not a map; they are ignored`);
    }
    if (!this.enabled) {
      deps.log.info(
        'No workspace folder: interrupted sessions are not detected (the database is shared by all windows without a folder)',
      );
    }
    this.throttle = new Throttle(() => void this.write(), deps.writeMs ?? RUNNING_SET_WRITE_MS);
    this.subscription = deps.store.onDidChange((change) => {
      if (
        change.reset ||
        change.kinds.has('status') ||
        change.kinds.has('sessions') ||
        change.kinds.has('flags')
      ) {
        this.sync(change);
      }
    });
  }

  /** Whether this window detects interrupted sessions (it has workspace storage). */
  get detects(): boolean {
    return this.enabled;
  }

  /** The running set as it is now (for the tests and the log). */
  get runningIds(): readonly string[] {
    return [...this.ids];
  }

  /** The stopped set as it is now (for the tests). */
  get stoppedIds(): ReadonlyMap<string, number> {
    return this.stopped;
  }

  /** The marked sessions as they are stored (for the tests). */
  get markedIds(): ReadonlyMap<string, number> {
    return this.marked;
  }

  /**
   * `Connection.afterSnapshot`: in the batch of a resync, after the snapshot. For a new instance,
   * the sessions that ran when the previous one ended and do not run now are marked interrupted.
   */
  afterSnapshot(newInstance: boolean): void {
    if (this.disposed) return;
    if (newInstance) {
      if (this.enabled) this.detect();
      this.live = this.deps.source.instance;
    }
    this.sync();
    // The set started over: written once it differs from what is stored.
    if (newInstance) this.throttle.trigger();
  }

  /**
   * SPEC-INST-08, before a Stop or Restart ends the process: interrupts the working sessions,
   * deepest first, waits until none works (at most 3 s, or until `ended`: the process ended by
   * itself), and clears the running set. `interrupt` fails when there is no connection; the time
   * box holds all the same. Before the first snapshot of this instance was checked, the running
   * set is still that of the instance before (a reload): it stays, for the next instance.
   */
  async prepareStop(
    interrupt: (sessionID: string) => Promise<void>,
    ended?: PromiseLike<unknown>,
  ): Promise<StopReport> {
    const { store, log, source } = this.deps;
    const now = this.deps.now ?? Date.now;
    const instance = source.instance;
    const checked = this.live !== undefined && this.live === instance;
    // From here the instance ends: no status change is the running set's any more.
    this.live = undefined;
    const working = store
      .sessions()
      .filter((session) => works(store.serverStatus(session.id)))
      .map((session) => session.id);
    let left: string[] = [];
    if (working.length > 0) {
      log.info(`Stopping ${String(working.length)} working sessions before the server ends`);
      left = await this.cancelAll(working, interrupt, instance, ended);
    }
    if (!this.enabled || this.disposed) return { working: working.length, left: left.length };
    // The process ends next: these never get their end in OpenCode's record.
    const at = now();
    for (const id of left) {
      this.stopped.delete(id);
      this.stopped.set(id, at);
    }
    this.trimStopped();
    if (left.length > 0) {
      log.info(`${String(left.length)} sessions still worked when the server ended`);
      await this.saveStopped();
    }
    if (checked) {
      this.ids.clear();
      await this.write();
    }
    return { working: working.length, left: left.length };
  }

  /** Writes what is pending and stops (`deactivate`, before the instance is ended). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.subscription.dispose();
    this.throttle.dispose();
    await this.write();
  }

  /**
   * Children first, level by level, at most 8 at a time; then the watch until nothing works, the
   * time is up or the process ended. Resolves the sessions that still worked at that moment, as
   * the store saw them while the instance lived: an instance end afterwards sets them idle.
   */
  private async cancelAll(
    working: readonly string[],
    interrupt: (sessionID: string) => Promise<void>,
    instance: RunningInstance | undefined,
    ended: PromiseLike<unknown> | undefined,
  ): Promise<string[]> {
    const { store, log, source } = this.deps;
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
    void ended?.then(done, done);
    const still = new Set(working);
    const alive = () => instance !== undefined && source.instance === instance;
    // A session that starts working again (a cancelled subagent's result starts its parent) is
    // interrupted again; nothing is to run any more. Only the sessions a change names are read.
    const check = (change?: StoreChange) => {
      if (!alive()) {
        done();
        return;
      }
      const ids =
        change === undefined || change.reset
          ? store.sessions().map((session) => session.id)
          : change.sessionIDs;
      for (const id of ids) {
        if (works(store.serverStatus(id))) {
          if (!still.has(id)) {
            still.add(id);
            void send(id);
          }
        } else {
          still.delete(id);
        }
      }
      if (still.size === 0) done();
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
        for (const depth of order) await pooled(levels.get(depth) ?? [], STOP_CONCURRENCY, send);
      })();
      await Promise.race([sending.then(() => check()), finished]);
      await finished;
    } finally {
      clearTimeout(timer);
      subscription.dispose();
    }
    return [...still];
  }

  /** Marks the sessions of the running set, the fallback check and the marked set. */
  private detect(): void {
    const { store, log } = this.deps;
    const candidates = new Set(this.ids);
    for (const session of store.sessions()) {
      if (looksRunning(session, this.stopped.get(session.id))) candidates.add(session.id);
    }
    // Marked before and not continued: still the cut-off turn (no newer turn started meanwhile,
    // in another client or while the window was closed).
    for (const [id, busy] of this.marked) {
      const session = store.session(id);
      if (session && (session.time.busy ?? 0) === busy) candidates.add(id);
    }
    const marked = store.markInterrupted(candidates);
    log.info(`Sessions interrupted when OpenCode ended: ${String(marked.length)}`);
    // The running set starts over from the statuses of the new instance (`sync`).
    this.ids.clear();
    this.marked = new Map(marked.map((id) => [id, store.session(id)?.time.busy ?? 0]));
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

  /**
   * The running set follows the statuses of the live instance; the marked set forgets sessions
   * whose flag went. Only the sessions a change names are read, all of them after a resync.
   */
  private sync(change?: StoreChange): void {
    if (this.disposed || !this.enabled) return;
    const { source, store } = this.deps;
    const instance = source.instance;
    if (source.state !== 'running' || instance === undefined || instance !== this.live) return;
    const all = change === undefined || change.reset;
    const ids = all
      ? new Set([...this.ids, ...this.marked.keys(), ...store.sessions().map((s) => s.id)])
      : change.sessionIDs;
    let changed = false;
    let ended = false;
    for (const id of ids) {
      const session = store.session(id);
      const known = session !== undefined;
      const running = known && works(store.serverStatus(id));
      if (running !== this.ids.has(id)) {
        if (running) this.ids.add(id);
        else this.ids.delete(id);
        changed = true;
        // A root's turn that ended other than `succeeded` while the instance runs (a reject or
        // dismiss without a message ends it `interrupted`, reason `shutdown`): OpenCode writes no
        // `time.idle` then (2.4.1–2.4.3, contract recovery.test), so the fallback would take it
        // for a cut-off turn. The stopped set skips it until its next turn.
        if (
          session &&
          !running &&
          session.parentID === undefined &&
          session.outcome !== 'succeeded'
        ) {
          this.stopped.delete(id);
          this.stopped.set(id, (this.deps.now ?? Date.now)());
          ended = true;
        }
      }
      if (this.marked.has(id) && (!known || !store.hasFlag(id, 'interrupted'))) {
        this.marked.delete(id);
        changed = true;
      }
    }
    if (changed) this.throttle.trigger();
    if (ended) {
      this.trimStopped();
      void this.saveStopped();
    }
  }

  /** The stopped set keeps the newest 1000. */
  private trimStopped(): void {
    while (this.stopped.size > MAX_STORED_IDS) {
      const oldest = this.stopped.keys().next().value;
      if (oldest === undefined) break;
      this.stopped.delete(oldest);
    }
  }

  private async write(): Promise<void> {
    if (!this.enabled) return;
    const ids = [...this.ids].slice(-MAX_STORED_IDS);
    const running = JSON.stringify(ids);
    const marked = mapText(this.marked);
    const saves: Promise<void>[] = [];
    if (running !== this.written.running) {
      this.written.running = running;
      saves.push(this.save('running', ids.length > 0 ? ids : undefined));
    }
    if (marked !== this.written.marked) {
      this.written.marked = marked;
      const entries = [...this.marked].slice(-MAX_STORED_IDS);
      saves.push(
        this.save('interrupted', entries.length > 0 ? Object.fromEntries(entries) : undefined),
      );
    }
    await Promise.all(saves);
  }

  private async save(
    key: 'running' | 'interrupted',
    value: string[] | Record<string, number> | undefined,
  ): Promise<void> {
    try {
      if (key === 'running') await this.deps.running.save(value as string[] | undefined);
      else await this.deps.interrupted.save(value as Record<string, number> | undefined);
    } catch (error) {
      this.deps.log.warn(
        `Saving the ${key} sessions failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async saveStopped(): Promise<void> {
    if (!this.enabled) return;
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
