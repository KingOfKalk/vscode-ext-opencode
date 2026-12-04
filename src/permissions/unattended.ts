// Unattended mode (SPEC-PERM-04, FR-PERM-05, -07): every permission request of a session that runs
// unattended (modes.ts) is answered `once`, one request at a time, in the order they came, through
// the permission broker (`approveUnattended`). Nothing else:
// - only requests OpenCode asks about: a tool configured `deny` never asks, so it stays denied, and
//   one configured `allow` never reaches the extension (SPEC-PERM-03);
// - never `always`, never a rule for the session or for OpenCode;
// - questions and forms are no permission requests: they wait for the user (SPEC-PERM-07);
// - the mode is checked again right before each reply, so a switch back to "as configured" stops
//   the replies at once, also in the middle of a burst; the requests after it show cards;
// - a request answered elsewhere meanwhile (another client, the TUI, a card of this window) gets no
//   second reply and causes no error (the broker);
// - a request OpenCode refused to take is not tried again until the next resync: its card waits
//   for the user, who gets the approval notification for it (`onDidRefuse`). Without a connection nothing is sent; the resync after the reconnect (a snapshot
//   with the pending requests, also after a window reload) starts over.
// - while a Stop or Restart of the server is under way nothing is approved (SPEC-INST-08): the
//   sessions are being cancelled, and their requests end with the instance.
// No VS Code API here: the unit tests drive it with a real store and fakes.
import type { PermissionRequest } from '../store/model';
import type { StoreChange } from '../store/state';
import type { AutoOutcome } from './broker';

export interface UnattendedDeps {
  store: {
    permissions(): readonly PermissionRequest[];
    permission(id: string): PermissionRequest | undefined;
    onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
  };
  modes: { isUnattended(sessionID: string): boolean };
  broker: {
    approveUnattended(requestID: string): Promise<AutoOutcome>;
    replying(requestID: string): boolean;
    onDidChangeReplying(listener: (requestID: string) => void): { dispose(): void };
  };
  /**
   * A Stop or Restart of the server is under way (`InstanceManager.isStopping`, SPEC-INST-08): no
   * automatic reply, the sessions are being cancelled. Their requests end with the instance.
   */
  paused?(): boolean;
  /** Runs a scan after the current change (default `queueMicrotask`): one per burst of changes. */
  defer?: (run: () => void) => void;
}

export class UnattendedResponder {
  /** The requests to approve, oldest first. */
  private readonly queue: string[] = [];
  private readonly queued = new Set<string>();
  /** Requests OpenCode refused: not tried again until the next resync. */
  private readonly failed = new Set<string>();
  private readonly refuseListeners = new Set<(sessionID: string) => void>();
  private running = false;
  private scanScheduled = false;
  private disposed = false;
  private readonly subscriptions: { dispose(): void }[];

  constructor(private readonly deps: UnattendedDeps) {
    this.subscriptions = [
      deps.store.onDidChange((change) => {
        if (change.reset) this.failed.clear();
        // A new request, a mode that changed (the flag mirrors it), or a resync.
        if (
          change.reset ||
          change.kinds.has('permissions') ||
          change.kinds.has('flags') ||
          change.kinds.has('sessions')
        ) {
          this.schedule();
        }
      }),
      // A reply of this window ended without settling a request (an "Allow all" that stopped).
      deps.broker.onDidChangeReplying(() => this.schedule()),
    ];
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.queue.length = 0;
    this.queued.clear();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.refuseListeners.clear();
  }

  /**
   * Whether OpenCode refused the automatic reply to a request: its card waits for the user, who
   * gets the approval notification as for any other request (SPEC-PERM-07, the notifier).
   */
  refused(requestID: string): boolean {
    return this.failed.has(requestID);
  }

  /** Called with the session of a request whose automatic reply OpenCode refused. */
  onDidRefuse(listener: (sessionID: string) => void): { dispose(): void } {
    this.refuseListeners.add(listener);
    return { dispose: () => this.refuseListeners.delete(listener) };
  }

  /** Whether automatic replies are queued or on their way (for the tests). */
  get busy(): boolean {
    return this.running || this.queue.length > 0;
  }

  private schedule(): void {
    if (this.scanScheduled || this.disposed) return;
    this.scanScheduled = true;
    (this.deps.defer ?? queueMicrotask)(() => {
      this.scanScheduled = false;
      this.scan();
    });
  }

  /** Queues the pending requests of unattended sessions that are not queued or answered yet. */
  private scan(): void {
    if (this.disposed || this.deps.paused?.()) return;
    const { store, modes, broker } = this.deps;
    const pending = store.permissions();
    const ids = new Set<string>();
    for (const request of pending) {
      ids.add(request.id);
      if (this.queued.has(request.id) || this.failed.has(request.id)) continue;
      if (broker.replying(request.id) || !modes.isUnattended(request.sessionID)) continue;
      this.queue.push(request.id);
      this.queued.add(request.id);
    }
    // Refused requests that are gone are forgotten.
    for (const id of [...this.failed]) if (!ids.has(id)) this.failed.delete(id);
    void this.drain();
  }

  /** Approves the queued requests one after the other, each checked again at its turn. */
  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let id = this.queue.shift(); id !== undefined; id = this.queue.shift()) {
        // It stays `queued` until its outcome is known: a scan meanwhile (the broker reports the
        // end of the reply before the outcome comes back here) must not queue it a second time.
        try {
          if (this.disposed) return;
          const request = this.deps.store.permission(id);
          // Gone, answered from a card meanwhile, or the session is no longer unattended.
          if (!request || this.deps.broker.replying(id)) continue;
          if (!this.deps.modes.isUnattended(request.sessionID)) continue;
          // A Stop began meanwhile: nothing more goes out.
          if (this.deps.paused?.()) continue;
          const outcome = await this.deps.broker.approveUnattended(id);
          if (outcome === 'failed') {
            this.failed.add(id);
            for (const listener of [...this.refuseListeners]) listener(request.sessionID);
          }
          if (outcome === 'offline') {
            // The resync after the reconnect queues them again.
            for (const left of this.queue) this.queued.delete(left);
            this.queue.length = 0;
            return;
          }
        } finally {
          this.queued.delete(id);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
