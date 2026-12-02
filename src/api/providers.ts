// The provider check (SPEC-CFG-09, FR-CFG-13): does OpenCode offer at least one model of a provider
// the user is logged in to? The Sessions view shows its welcome content from the result, and the
// chat editor (later sub-issues) reads `state` / `blocksSending` to disable Send with the same hint.
//
// What OpenCode 2.4.1–2.4.3 does (contract tests `store` "lists the models of the mock provider"
// and "lists models but no login without a provider"):
// - `GET /api/model` lists the models of every provider of the catalog, logged in or not (the
//   free built-in `opencode` provider, configured providers). It is empty only until the catalog
//   of the location has loaded, which the first call starts in the background.
// - A provider is logged in when its integration has a connection: a key in an environment
//   variable (`type: "env"`) or a stored credential (`type: "credential"`), see
//   `GET /api/integration`. The integration is `provider.integrationID`, else the provider's own
//   ID (a provider from the user's config has none).
// So the check needs the models, the providers and the integrations, and an empty list is read
// again a few times before it counts. No VS Code API here: the unit tests drive it with fakes and
// fake timers.
import type { StoreChange } from '../store/store';
import type { ApiClient, Catalog } from './client';
import type { ConnectionStatus } from './connection';
import { OpenCodeError } from './errors';
import { isRecord, records, str } from './json';

/**
 * `unknown`: not connected, or the last check failed (never blocks anything); `checking`: the
 * first answer of this connection is on its way; `ok`: a model of a logged-in provider exists;
 * `none`: it does not, so the user has to log in (SPEC-CFG-09).
 */
export type ProviderState = 'unknown' | 'checking' | 'ok' | 'none';

/** An empty catalog is asked for again after these waits before it counts as "none". */
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

/** `loading`: the catalog of the location has not loaded yet (no models or no integrations). */
export type Verdict = 'loading' | 'ok' | 'none';

/** A connection that works: a key in the environment or a stored credential, not "needs auth". */
function isUsable(connection: unknown): boolean {
  if (!isRecord(connection)) return false;
  const status = isRecord(connection.status) ? str(connection.status.status) : undefined;
  return status !== 'needs_auth' && ['env', 'credential'].includes(str(connection.type) ?? '');
}

/**
 * Whether a model of a logged-in provider exists (SPEC-CFG-09). Lenient (NFR-COMP-02): only the
 * fields named above are read, a model counts unless it says `enabled: false`.
 */
export function judgeCatalog(catalog: Catalog): Verdict {
  if (catalog.models.length === 0 || catalog.integrations.length === 0) return 'loading';
  const loggedIn = new Set(
    catalog.integrations
      .filter((integration) => records(integration.connections).some(isUsable))
      .map((integration) => str(integration.id)),
  );
  const integrationOf = new Map(
    catalog.providers.map((provider) => [str(provider.id), str(provider.integrationID)]),
  );
  const usable = catalog.models.some((model) => {
    if (model.enabled === false) return false;
    const providerID = str(model.providerID);
    return loggedIn.has(integrationOf.get(providerID) ?? providerID);
  });
  return usable ? 'ok' : 'none';
}

export interface ProviderCheckOptions {
  connection: {
    readonly status: ConnectionStatus;
    readonly client: ApiClient | undefined;
    onDidChangeState(listener: (status: ConnectionStatus) => void): { dispose(): void };
  };
  store: { onDidChange(listener: (change: StoreChange) => void): { dispose(): void } };
  /** The session root folder: the location whose catalog is read (SPEC-INST-12). */
  directory(): string;
  log: { debug(message: string): void; warn(message: string): void };
  /** Overrides for the tests. */
  retryDelaysMs?: readonly number[];
}

type Listener = (state: ProviderState) => void;

export class ProviderCheck {
  private current: ProviderState = 'unknown';
  private run = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wake: (() => void) | undefined;
  private readonly listeners = new Set<Listener>();
  private readonly subscriptions: { dispose(): void }[];
  private disposed = false;

  constructor(private readonly options: ProviderCheckOptions) {
    this.subscriptions = [
      options.connection.onDidChangeState((status) => this.follow(status)),
      options.store.onDidChange((change) => {
        // After every credential or provider change (SPEC-CFG-09).
        if (change.kinds.has('catalog') && options.connection.status.state === 'connected') {
          this.check();
        }
      }),
    ];
    this.follow(options.connection.status);
  }

  get state(): ProviderState {
    return this.current;
  }

  /** True while no model of a logged-in provider is known to exist: Send is disabled (SPEC-CFG-09). */
  get blocksSending(): boolean {
    return this.current === 'none';
  }

  onDidChange(listener: Listener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Reads the catalog again, e.g. after the user came back from the login terminal. */
  refresh(): void {
    if (this.options.connection.status.state === 'connected') this.check();
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.listeners.clear();
  }

  private follow(status: ConnectionStatus): void {
    if (this.disposed) return;
    if (status.state === 'connected') {
      this.check();
    } else {
      this.cancel();
      this.set('unknown');
    }
  }

  private cancel(): void {
    this.run++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.wake?.();
    this.wake = undefined;
  }

  private check(): void {
    this.cancel();
    const run = this.run;
    // A later check keeps the answer it has until the new one is there: no flicker on a change.
    if (this.current === 'unknown') this.set('checking');
    void this.read(run);
  }

  private async read(run: number): Promise<void> {
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      const client = this.options.connection.client;
      if (!client) return;
      try {
        const verdict = judgeCatalog(await client.catalog(this.options.directory()));
        if (run !== this.run) return;
        if (verdict !== 'loading') {
          if (verdict === 'none') {
            this.options.log.debug('OpenCode lists no model of a provider that is set up');
          }
          this.set(verdict);
          return;
        }
      } catch (error) {
        if (run !== this.run) return;
        this.options.log.warn(
          `The provider check failed: ${error instanceof OpenCodeError ? `${error.type} (${String(error.status)})` : String(error)}`,
        );
        // Not "none": a failed call says nothing about the providers.
        this.set('unknown');
        return;
      }
      const delay = delays[attempt];
      if (delay === undefined) break;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        this.timer = setTimeout(resolve, delay);
      });
      if (run !== this.run) return;
    }
    // The catalog never loaded: nothing is offered.
    this.options.log.debug('OpenCode lists no models');
    this.set('none');
  }

  private set(state: ProviderState): void {
    if (state === this.current) return;
    this.current = state;
    for (const listener of [...this.listeners]) listener(state);
  }
}
