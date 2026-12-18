// The connection (SPEC-API-02, -04, -05): follows the instance manager, opens the event stream of
// the running instance, resyncs the session store after every (re)connect, and publishes the
// connection state (`connecting`, `connected`, `disconnected`, `error`) for the Status Bar and later
// the chat editors. No VS Code API here: the unit tests drive it with a fake instance source and a
// fake `fetch`, the contract tests with the real instance manager and a real OpenCode.
import type { InstanceFailure, InstanceState, StateChange } from '../instance/manager';
import type { RunningInstance } from '../instance/process';
import type { SessionStore } from '../store/store';
import { ApiClient, type ApiLog } from './client';
import { OpenCodeError } from './errors';
import { type ApiEvent, EventStream, type StreamLog } from './events';
import { type Json, str } from './json';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'error';

/** Why the state is `error` (SPEC-API-04). */
export type ErrorReason = { kind: 'untrusted' } | { kind: 'failed'; failure: InstanceFailure };

export interface ConnectionStatus {
  state: ConnectionState;
  reason?: ErrorReason;
  /** The OpenCode version the instance reports, while there is an instance. */
  version?: string;
}

/** After this long in `connecting` the state becomes `disconnected` (SPEC-API-04). */
export const DISCONNECT_AFTER_MS = 30_000;

/** The part of `InstanceManager` the connection follows. */
export interface InstanceSource {
  readonly state: InstanceState;
  readonly instance: RunningInstance | undefined;
  readonly failure: InstanceFailure | undefined;
  onDidChangeState(listener: (change: StateChange) => void): { dispose(): void };
  /**
   * The API answered 401 to the password of the instance (SPEC-API-01): the instance manager ends
   * it and starts a new one like after a crash (SPEC-INST-06).
   */
  credentialsRejected(): void;
}

export interface ConnectionLog extends ApiLog, StreamLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface ConnectionOptions {
  source: InstanceSource;
  store: SessionStore;
  log: ConnectionLog;
  fetch?: typeof fetch;
  /** Overrides for the tests: SPEC-API-02 timings. */
  watchdogMs?: number;
  backoffMs?: readonly number[];
  disconnectAfterMs?: number;
  /**
   * Called in the batch of every resync, right after the snapshot and before the buffered events:
   * `newInstance` for the first resync with an instance (a start, a restart, a reload), when the
   * statuses are those of `GET /api/session/active` alone. SPEC-INST-07 marks interrupted sessions
   * there (instance/recovery.ts).
   */
  afterSnapshot?(newInstance: boolean): void;
}

type Listener = (status: ConnectionStatus) => void;

export class Connection {
  private current: ConnectionStatus;
  private attached: RunningInstance | undefined;
  private apiClient: ApiClient | undefined;
  private stream: EventStream | undefined;
  private readonly listeners = new Set<Listener>();
  private readonly subscription: { dispose(): void };
  private disconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Events that arrive between the opening of the stream and the end of the resync. */
  private buffer: ApiEvent[] = [];
  private syncing = false;
  private syncRun = 0;
  /** The running resync; resolves when it is over, for whatever reason. */
  private resyncing: Promise<void> | undefined;
  /** Histories being fetched for chat editors, and the events of their sessions meanwhile. */
  private readonly loads = new Map<string, Promise<void>>();
  private readonly loading = new Map<string, ApiEvent[]>();
  /** The instance of the last resync that was applied: the next one with another is a new instance. */
  private synced: RunningInstance | undefined;
  private disposed = false;

  constructor(private readonly options: ConnectionOptions) {
    this.current = { state: 'disconnected' };
    this.subscription = options.source.onDidChangeState(() => this.follow());
    this.follow();
  }

  get status(): ConnectionStatus {
    return this.current;
  }

  get state(): ConnectionState {
    return this.current.state;
  }

  /** The client of the running instance, for views that call OpenCode; undefined without one. */
  get client(): ApiClient | undefined {
    return this.apiClient;
  }

  onDidChangeState(listener: Listener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * "Retry" (SPEC-API-04): an attempt now, instead of the background attempt every 8 s. Starting
   * an instance that is not running is the instance manager's part.
   */
  retry(): void {
    if (!this.stream) return;
    this.options.log.info('Retrying the connection');
    // A resync of the connection that is ended now must not report on the next one.
    this.syncRun++;
    this.syncing = false;
    this.buffer = [];
    this.setState({ state: 'connecting', ...this.versionOf(this.attached) }, true);
    this.stream.retryNow();
  }

  /**
   * The chat editor of a session opened (or its history may lack a message): fetches its messages
   * and inbox into the store. A resync does this for every registered open session (SPEC-API-05),
   * so a call during one waits for it. The events of the session that arrive while the history is
   * on its way are held and replayed on top of it, so a turn that starts meanwhile is not lost.
   */
  loadHistory(sessionID: string): Promise<void> {
    const running = this.loads.get(sessionID);
    if (running) return running;
    const load = this.fetchHistory(sessionID).finally(() => this.loads.delete(sessionID));
    this.loads.set(sessionID, load);
    return load;
  }

  private async fetchHistory(sessionID: string): Promise<void> {
    while (this.syncing && this.resyncing) await this.resyncing;
    const client = this.apiClient;
    if (!client) return;
    const run = this.syncRun;
    const held: ApiEvent[] = [];
    const store = this.options.store;
    this.hold(sessionID, held);
    try {
      const [page, inbox] = await Promise.all([
        client.messagePage(sessionID),
        client.inbox(sessionID),
      ]);
      // A resync that started meanwhile fetches this session too and supersedes this answer.
      if (client !== this.apiClient || run !== this.syncRun) return;
      store.batch(() => {
        this.loading.delete(sessionID);
        store.applyHistory(sessionID, page.messages, inbox, page.older);
        store.replay(held);
        store.releaseEvents(sessionID);
      });
    } catch (error) {
      if (client === this.apiClient && run === this.syncRun) {
        store.batch(() => {
          this.loading.delete(sessionID);
          store.replay(held);
          store.releaseEvents(sessionID);
        });
      }
      throw error;
    } finally {
      if (this.loading.get(sessionID) === held) this.loading.delete(sessionID);
      // The held events were replayed above, or are dropped: the store's hold ends too, also when
      // a replay failed (once per hold: the store ignores a second release).
      store.releaseEvents(sessionID);
    }
  }

  /**
   * Holds the session's events while its history is on its way: a turn may begin or end in them,
   * so the store counts the user's saves meanwhile like those of an outage (#266).
   */
  private hold(sessionID: string, held: ApiEvent[]): void {
    this.loading.set(sessionID, held);
    this.options.store.holdEvents(sessionID);
  }

  /** Ends every hold: a resync, or the end of the instance, drops the held events. */
  private releaseAll(): void {
    const sessions = [...this.loading.keys()];
    this.loading.clear();
    for (const sessionID of sessions) this.options.store.releaseEvents(sessionID);
  }

  /**
   * The next older page of a session's history, when the chat editor is scrolled to the top
   * (SPEC-API-10). Nothing to do without a connection or older messages; a resync meanwhile
   * drops the answer (the user scrolls up again).
   */
  async loadOlder(sessionID: string): Promise<void> {
    const client = this.apiClient;
    const cursor = this.options.store.olderCursor(sessionID);
    if (!client || cursor === undefined || this.syncing) return;
    const run = this.syncRun;
    const page = await client.messagePage(sessionID, { cursor });
    if (client !== this.apiClient || run !== this.syncRun || this.syncing) return;
    // Another load (or a resync) moved the cursor on meanwhile.
    if (this.options.store.olderCursor(sessionID) !== cursor) return;
    this.options.store.prependHistory(sessionID, page.messages, page.older);
  }

  /**
   * A page of a session's history from `cursor`, read without putting it into the store: the
   * read-back of the latest todo list (SPEC-CHAT-13, #392). Fails without a connection.
   */
  async historyPage(
    sessionID: string,
    cursor: string,
    signal: AbortSignal,
  ): Promise<{ messages: Json[]; older?: string }> {
    const client = this.apiClient;
    if (!client) throw new Error('Not connected');
    return client.messagePage(sessionID, { cursor, signal });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.subscription.dispose();
    this.detach();
    this.listeners.clear();
  }

  /** Reads the instance manager's state and sets the connection to match (SPEC-API-04). */
  private follow(): void {
    if (this.disposed) return;
    const { source } = this.options;
    const state = source.state;
    switch (state) {
      case 'running': {
        const instance = source.instance;
        if (instance && instance !== this.attached) this.attach(instance);
        return;
      }
      case 'idle':
      case 'stopped':
        this.end({ state: 'disconnected' });
        return;
      case 'untrusted':
        this.end({ state: 'error', reason: { kind: 'untrusted' } });
        return;
      case 'failed':
        this.end(
          source.failure
            ? { state: 'error', reason: { kind: 'failed', failure: source.failure } }
            : { state: 'disconnected' },
        );
        return;
      case 'checking':
      case 'starting':
      case 'restarting':
        this.end({ state: 'connecting' });
        return;
    }
  }

  /** The instance is gone or not there yet: nothing to connect to. */
  private end(status: ConnectionStatus): void {
    if (this.attached) this.options.store.instanceEnded();
    this.detach();
    this.setState(status, status.state === 'connecting');
  }

  private attach(instance: RunningInstance): void {
    const { store, log } = this.options;
    // A new instance replaces the old one (restart, or a 401 told us so).
    if (this.attached) store.instanceEnded();
    this.detach();
    this.attached = instance;
    const client = new ApiClient({
      origin: instance.url,
      authorization: instance.authorization,
      fetch: this.options.fetch,
      log,
      onUnauthorized: () => this.unauthorized(client),
    });
    this.apiClient = client;
    const stream = new EventStream({
      open: (signal) => client.openEventStream(signal),
      onOpen: () => this.opened(client),
      onEvent: (event) => this.received(event),
      onData: () => this.data(client),
      onClose: (reason) => this.closed(client, reason),
      log,
      watchdogMs: this.options.watchdogMs,
      backoffMs: this.options.backoffMs,
    });
    this.stream = stream;
    this.setState({ state: 'connecting', ...this.versionOf(instance) }, true);
    stream.start();
  }

  private detach(): void {
    this.syncRun++;
    this.syncing = false;
    this.buffer = [];
    this.releaseAll();
    this.stream?.stop();
    this.stream = undefined;
    this.apiClient?.stop();
    this.apiClient = undefined;
    this.attached = undefined;
    clearTimeout(this.disconnectTimer);
    this.disconnectTimer = undefined;
  }

  /**
   * 401 (SPEC-API-01): the instance was replaced. If the instance manager has a new one, follow
   * it. Otherwise this one refuses the password it was started with: stop talking to it (client
   * and stream end, so nothing loops) and ask the manager to end and restart it. The state is
   * "connecting" until the manager reports the new instance, and the usual 30 s rule applies.
   */
  private unauthorized(client: ApiClient): void {
    if (client !== this.apiClient || this.disposed) return;
    const { source, log } = this.options;
    log.warn('OpenCode rejected the credentials: the instance was replaced');
    const { instance } = source;
    if (instance && instance !== this.attached) {
      this.attach(instance);
      return;
    }
    this.end({ state: 'connecting' });
    source.credentialsRejected();
  }

  // The stream

  private opened(client: ApiClient): void {
    if (client !== this.apiClient) return;
    this.syncing = true;
    this.buffer = [];
    this.releaseAll();
    this.resyncing = this.resync(client, ++this.syncRun);
  }

  private received(event: ApiEvent): void {
    if (this.syncing) {
      this.buffer.push(event);
      return;
    }
    const sessionID = str(event.data.sessionID);
    const held = sessionID === undefined ? undefined : this.loading.get(sessionID);
    if (held) {
      held.push(event);
      return;
    }
    this.options.store.applyEvent(event);
    this.options.store.streamData(this.syncRun);
  }

  /**
   * Bytes of the stream arrived and every event they completed was handled (a heartbeat too): with
   * no resync running, the store had all data up to now (#266).
   */
  private data(client: ApiClient): void {
    if (client !== this.apiClient || this.syncing) return;
    this.options.store.streamData(this.syncRun);
  }

  private closed(client: ApiClient, reason: string): void {
    if (client !== this.apiClient) return;
    this.syncRun++;
    this.syncing = false;
    this.buffer = [];
    // A disconnected state stays until the stream is back (SPEC-API-04): "connecting" is for the first 30 s.
    if (this.current.state === 'connected') {
      this.options.log.info(`Connection lost: ${reason}`);
      this.setState({ state: 'connecting', ...this.versionOf(this.attached) }, true);
    }
  }

  // The resync (SPEC-API-05); the stream is already open and buffering.

  private async resync(client: ApiClient, run: number): Promise<void> {
    const { store, log } = this.options;
    const current = () => run === this.syncRun && client === this.apiClient;
    try {
      const [sessions, active, permissions, forms] = await Promise.all([
        client.sessions(),
        client.activeSessions(),
        client.permissionRequests(),
        client.forms(),
      ]);
      // The open sessions are read when the snapshot is applied, not when the resync began: a chat
      // editor that opened meanwhile is fetched too, or its history would be cleared.
      const messages = new Map<string, Json[]>();
      const inbox = new Map<string, Json[]>();
      const older = new Map<string, string>();
      const gone = new Set<string>();
      for (let round = 0; round < 5; round++) {
        const missing = store.openSessions().filter((id) => !messages.has(id) && !gone.has(id));
        if (missing.length === 0) break;
        await Promise.all(
          missing.map(async (sessionID) => {
            try {
              const [history, queued] = await Promise.all([
                client.messagePage(sessionID),
                client.inbox(sessionID),
              ]);
              messages.set(sessionID, history.messages);
              if (history.older !== undefined) older.set(sessionID, history.older);
              inbox.set(sessionID, queued);
            } catch (error) {
              // A session deleted in the meantime has no history; anything else fails the resync.
              if (!(error instanceof OpenCodeError) || error.status !== 404) throw error;
              gone.add(sessionID);
            }
          }),
        );
        if (!current()) return;
      }
      if (!current()) return;
      const newInstance = this.synced !== this.attached;
      store.batch(() => {
        store.applySnapshot({ sessions, active, permissions, forms, messages, inbox, older });
        try {
          this.options.afterSnapshot?.(newInstance);
        } catch (error) {
          log.warn(
            `Checking for interrupted sessions failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        store.replay(this.buffer);
        // What each session knows now bounds the saves the resync moved (#266).
        store.endResync(run);
      });
      this.synced = this.attached;
      this.buffer = [];
      this.syncing = false;
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = undefined;
      // Satisfied: from here a lost connection starts the back-off over (SPEC-API-02).
      this.stream?.healthy();
      log.info(`Connected to OpenCode, ${String(sessions.length)} sessions`);
      this.setState({ state: 'connected', ...this.versionOf(this.attached) });
      // Histories that miss a message come after "connected": the Status Bar must not wait for them.
      for (const sessionID of store.takeStaleSessions()) {
        this.loadHistory(sessionID).catch((error: unknown) => {
          log.warn(
            `The history of a session could not be fetched: ${error instanceof OpenCodeError ? `${error.type} (${String(error.status)})` : String(error)}`,
          );
        });
      }
    } catch (error) {
      if (!current()) return;
      log.warn(
        `The resync failed: ${error instanceof OpenCodeError ? `${error.type} (${String(error.status)})` : String(error)}`,
      );
      // The usual end of a connection: back-off, reconnect, resync again.
      this.stream?.fail('the resync failed');
    }
  }

  // The state

  private versionOf(instance: RunningInstance | undefined): { version?: string } {
    return instance?.version === undefined ? {} : { version: instance.version };
  }

  /**
   * Publishes a state. `connecting` starts the 30 s after which it becomes `disconnected`, unless
   * it runs already; `restart` starts them anew (a new episode: a retry, a new instance).
   */
  private setState(status: ConnectionStatus, restart = false): void {
    if (status.state === 'connecting') {
      if (restart || this.disconnectTimer === undefined) {
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = setTimeout(() => {
          this.disconnectTimer = undefined;
          if (this.current.state === 'connecting') {
            this.options.log.info('No connection after 30 s');
            this.setState({ state: 'disconnected', ...this.versionOf(this.attached) });
          }
        }, this.options.disconnectAfterMs ?? DISCONNECT_AFTER_MS);
      }
    } else {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = undefined;
    }
    const unchanged =
      status.state === this.current.state &&
      status.version === this.current.version &&
      status.reason === this.current.reason;
    if (unchanged) return;
    this.current = status;
    for (const listener of [...this.listeners]) listener(status);
  }
}
