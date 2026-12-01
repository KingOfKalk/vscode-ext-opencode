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
    this.setState({ state: 'connecting', ...this.versionOf(this.attached) }, true);
    this.stream.retryNow();
  }

  /**
   * The chat editor of a session opened (or its history may lack a message): fetches its messages
   * and inbox into the store. A resync does this for every registered open session (SPEC-API-05).
   */
  async loadHistory(sessionID: string): Promise<void> {
    const client = this.apiClient;
    if (!client) return;
    const [messages, inbox] = await Promise.all([
      client.messages(sessionID),
      client.inbox(sessionID),
    ]);
    if (client === this.apiClient) this.options.store.applyHistory(sessionID, messages, inbox);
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
    this.stream?.stop();
    this.stream = undefined;
    this.apiClient?.stop();
    this.apiClient = undefined;
    this.attached = undefined;
    clearTimeout(this.disconnectTimer);
    this.disconnectTimer = undefined;
  }

  /** 401: the instance was replaced (SPEC-API-01). Follow the manager to the new one, or reconnect. */
  private unauthorized(client: ApiClient): void {
    if (client !== this.apiClient || this.disposed) return;
    this.options.log.warn('OpenCode rejected the credentials: the instance was replaced');
    const { instance } = this.options.source;
    if (instance && instance !== this.attached) this.attach(instance);
    else this.stream?.fail('the instance rejected the credentials (401)');
  }

  // The stream

  private opened(client: ApiClient): void {
    if (client !== this.apiClient) return;
    this.syncing = true;
    this.buffer = [];
    void this.resync(client, ++this.syncRun);
  }

  private received(event: ApiEvent): void {
    if (this.syncing) this.buffer.push(event);
    else this.options.store.applyEvent(event);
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
      const open = store.openSessions();
      const messages = new Map<string, Awaited<ReturnType<ApiClient['messages']>>>();
      const inbox = new Map<string, Awaited<ReturnType<ApiClient['inbox']>>>();
      await Promise.all(
        open.map(async (sessionID) => {
          try {
            const [history, queued] = await Promise.all([
              client.messages(sessionID),
              client.inbox(sessionID),
            ]);
            messages.set(sessionID, history);
            inbox.set(sessionID, queued);
          } catch (error) {
            // A session deleted in the meantime has no history; anything else fails the resync.
            if (!(error instanceof OpenCodeError) || error.status !== 404) throw error;
          }
        }),
      );
      if (!current()) return;
      store.batch(() => {
        store.applySnapshot({ sessions, active, permissions, forms, messages, inbox });
        for (const event of this.buffer) store.applyEvent(event);
      });
      this.buffer = [];
      this.syncing = false;
      for (const sessionID of store.takeStaleSessions()) {
        if (open.includes(sessionID)) await this.loadHistory(sessionID).catch(() => undefined);
      }
      if (!current()) return;
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = undefined;
      log.info(`Connected to OpenCode, ${String(sessions.length)} sessions`);
      this.setState({ state: 'connected', ...this.versionOf(this.attached) });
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
