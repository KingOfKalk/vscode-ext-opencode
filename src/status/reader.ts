// What the Status view reads from OpenCode, and when (SPEC-CFG-08): one list per reader, read only
// while the view is shown (`setActive`), on connect, on the events of its kind (once per burst), on
// Refresh, and, for a list that is empty only because OpenCode has not loaded it yet, again after
// a few waits. Reading some of the lists starts OpenCode's MCP servers (#426, P2), so a collapsed
// or hidden view reads nothing. Not polling: a remote MCP server that goes away stays `connected`
// and no event says so; the view cannot show it (SPEC-CFG-08, "A gap of OpenCode").
//
// At most one read is in flight. A request that comes while one is (an event, Refresh) is joined:
// the read runs once more when the first one is back, so nothing is shown that is older than the
// request. A failed read keeps the list it has and says why (`failure`); the next read clears it.
// No VS Code API here: the unit tests drive it with fakes and fake timers.
import type { ApiClient } from '../api/client';
import type { ConnectionStatus } from '../api/connection';
import { OpenCodeError } from '../api/errors';
import type { StoreChange } from '../store/store';
import { cleanReason } from './errorText';

/** Events within this time of each other start one read (3 events in 100 ms: one read). */
export const READ_DEBOUNCE_MS = 250;
/** A burst that goes on is read at the latest this long after its first event. */
export const READ_MAX_WAIT_MS = 2_000;

export interface ReaderState<T> {
  /** The list as of the last successful read of this connection; `empty` before the first one. */
  readonly value: T;
  /** A read of this connection succeeded. */
  readonly loaded: boolean;
  /** Why the last read failed (cleaned, cut), until the next one succeeds. */
  readonly failure: string | undefined;
}

export interface StatusReaderOptions<T> {
  connection: {
    readonly status: ConnectionStatus;
    readonly client: ApiClient | undefined;
    onDidChangeState(listener: (status: ConnectionStatus) => void): { dispose(): void };
  };
  store: { onDidChange(listener: (change: StoreChange) => void): { dispose(): void } };
  /** The session root folder: the location that is read (SPEC-INST-12). */
  directory(): string;
  /** The kind of store change that starts a read. */
  kind: 'mcp' | 'catalog';
  /** What the list is before the first read and after the connection ended. */
  empty: T;
  /** One read; it rejects when `signal` aborts. */
  fetch(client: ApiClient, directory: string, signal: AbortSignal): Promise<T>;
  /**
   * For a list that is empty only because OpenCode has not loaded it: an empty answer is read
   * again after each of these waits, then it stands.
   */
  isEmpty?: (value: T) => boolean;
  retryDelaysMs?: readonly number[];
  /** Names the list in the log, which carries no list content. */
  name: string;
  log: { debug(message: string): void; warn(message: string): void };
  debounceMs?: number;
  maxWaitMs?: number;
}

export class StatusReader<T> {
  private current: ReaderState<T>;
  private active = false;
  private run = 0;
  private abort = new AbortController();
  private debounce: ReturnType<typeof setTimeout> | undefined;
  /** When the first event of the burst not read yet came. */
  private burst: number | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  /** The last successful read answered with an empty list (see `isEmpty`). */
  private emptyAnswer = false;
  private requesting = false;
  /** A request came while a read was in flight: read again once it is back. */
  private again = false;
  private disposed = false;
  private readonly listeners = new Set<(state: ReaderState<T>) => void>();
  private readonly subscriptions: { dispose(): void }[];

  constructor(private readonly options: StatusReaderOptions<T>) {
    this.current = { value: options.empty, loaded: false, failure: undefined };
    this.subscriptions = [
      options.connection.onDidChangeState((status) => this.follow(status)),
      options.store.onDidChange((change) => {
        if (!this.active || !this.connected()) return;
        // A resync replaced the state of the store: whatever was read may be stale.
        if (change.reset || change.kinds.has(options.kind)) this.schedule();
      }),
    ];
  }

  get state(): ReaderState<T> {
    return this.current;
  }

  /** Whether the view is shown: only then the reader reads. */
  get isActive(): boolean {
    return this.active;
  }

  onDidChange(listener: (state: ReaderState<T>) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * The view became visible (read now) or hidden or collapsed (no read from now on; one in flight
   * ends). What was read stays and is shown again, and read again, when the view comes back.
   */
  setActive(active: boolean): void {
    if (this.disposed || active === this.active) return;
    this.active = active;
    if (active) {
      this.attempts = 0;
      this.request();
    } else {
      this.cancel();
    }
  }

  /** Refresh: reads now, even if a read is in flight (it is read once more when that is back). */
  refresh(): void {
    if (this.active) this.request();
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.listeners.clear();
  }

  private connected(): boolean {
    return this.options.connection.status.state === 'connected';
  }

  private follow(status: ConnectionStatus): void {
    if (this.disposed) return;
    this.cancel();
    this.attempts = 0;
    if (status.state === 'connected') {
      if (this.active) this.request();
    } else if (this.current.loaded || this.current.failure !== undefined) {
      // The servers and providers of the instance that is gone are not shown as if they ran.
      this.set({ value: this.options.empty, loaded: false, failure: undefined });
    }
  }

  /** Ends the read in flight, a waiting debounce and a waiting re-read. */
  private cancel(): void {
    this.run++;
    clearTimeout(this.debounce);
    clearTimeout(this.retry);
    this.debounce = undefined;
    this.retry = undefined;
    this.burst = undefined;
    this.requesting = false;
    this.again = false;
    this.abort.abort();
    this.abort = new AbortController();
  }

  /** One read per burst: after `debounceMs` without an event, at the latest `maxWaitMs` after the first. */
  private schedule(): void {
    const now = Date.now();
    this.burst ??= now;
    const debounceMs = this.options.debounceMs ?? READ_DEBOUNCE_MS;
    const maxWaitMs = this.options.maxWaitMs ?? READ_MAX_WAIT_MS;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(
      () => {
        this.debounce = undefined;
        this.burst = undefined;
        this.request();
      },
      Math.max(0, Math.min(debounceMs, this.burst + maxWaitMs - now)),
    );
  }

  private request(): void {
    if (this.disposed || !this.active || !this.connected()) return;
    if (this.requesting) {
      this.again = true;
      return;
    }
    clearTimeout(this.retry);
    this.retry = undefined;
    void this.read(this.run, this.abort.signal);
  }

  private async read(run: number, signal: AbortSignal): Promise<void> {
    const client = this.options.connection.client;
    if (!client) return;
    this.requesting = true;
    let value: T | undefined;
    let failure: string | undefined;
    try {
      value = await this.options.fetch(client, this.options.directory(), signal);
    } catch (error) {
      if (run !== this.run) return;
      failure = cleanReason(error);
      // Counts and the kind of error only: the message can carry an MCP server's output.
      this.options.log.warn(
        `The ${this.options.name} could not be read: ${error instanceof OpenCodeError ? `${error.type} (${String(error.status)})` : 'error'}`,
      );
    }
    if (run !== this.run) return;
    this.requesting = false;
    if (value === undefined) {
      this.set({ ...this.current, failure });
    } else {
      const { isEmpty, retryDelaysMs } = this.options;
      this.emptyAnswer = isEmpty?.(value) === true;
      // An empty answer is not believed before the waits are over, unless an earlier read of this
      // connection already stood: OpenCode lists nothing while it loads, so "none configured"
      // would show for a moment and then be wrong (#426 P2).
      const unconfirmed =
        this.emptyAnswer && !this.current.loaded && this.attempts < (retryDelaysMs ?? []).length;
      this.set({ value, loaded: !unconfirmed, failure: undefined });
    }
    if (this.again) {
      this.again = false;
      this.request();
      return;
    }
    this.retryEmpty();
  }

  /** A list that is empty because OpenCode has not loaded it yet is read again, a few times. */
  private retryEmpty(): void {
    const { isEmpty, retryDelaysMs } = this.options;
    if (!isEmpty || !this.emptyAnswer) {
      this.attempts = 0;
      return;
    }
    const delay = (retryDelaysMs ?? [])[this.attempts];
    if (delay === undefined) return;
    this.attempts++;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.request();
    }, delay);
  }

  /** Listeners hear of a state that differs; a read that finds the same list is no change. */
  private set(state: ReaderState<T>): void {
    const before = this.current;
    this.current = state;
    if (
      before.loaded === state.loaded &&
      before.failure === state.failure &&
      JSON.stringify(before.value) === JSON.stringify(state.value)
    ) {
      // Same content: keep the old value object, so a view compares by identity.
      this.current = before;
      return;
    }
    for (const listener of [...this.listeners]) listener(state);
  }
}
