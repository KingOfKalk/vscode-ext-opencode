// The provider check (SPEC-CFG-09, FR-CFG-13): does OpenCode have a provider set up? The Sessions
// view shows "No model provider is set up" with "How to set one up" and "Log in" from the result,
// and the chat editor (later sub-issues) shows the same hint. The result is a hint only: nothing
// is blocked, whatever `state` is (owner decision 2026-12-02).
//
// What OpenCode 2.4.1–2.4.3 does (contract tests `store` "SPEC-CFG-09: ..." on all three versions,
// probed with the mock LLM and without a network):
// - `GET /api/provider` lists the active providers of the location, `GET /api/model` their models,
//   `GET /api/integration` all integrations with their `connections`. The first call for a location
//   starts the load in the background: the lists are empty until it is done.
// - Every provider listed is `activation: "enabled"`: the free built-in `opencode` provider (listed
//   from the bundled catalog, offline), a provider of the user's config with only a `baseURL` (a
//   local model), one with an API key in its config, and one whose key variable is unset. None of
//   them has a connection; only a key in an environment variable (`type: "env"`) or a stored
//   login (`type: "credential"`) makes one.
// A provider counts as set up when (a) its integration has a connection (`provider.integrationID`,
// else its own ID) that is not `needs_auth`, (b) it is the built-in `opencode` provider with a
// model, or (c) OpenCode reports it `enabled`. On 2.4.x (c) holds for everything listed, so `none`
// needs a catalog that lists models of providers that are not enabled and have no login.
// The free provider is always active unless the config disables it (`disabled_providers`); with it
// disabled and nothing else configured, providers and models are both empty, which looks the same
// as a catalog that has not loaded. An empty catalog is read again a few times; if it stays empty
// the state is `none` (owner decision 2026-12-03), and the catalog events (`models-dev.refreshed`
// among them) read it again when it loads late. A catalog with only one of the two lists is a
// load in progress and ends `unknown`. No VS Code API here: the unit tests drive it with fakes
// and fake timers.
import type { StoreChange } from '../store/store';
import { CatalogReader } from './catalogReader';
import type { ApiClient, Catalog } from './client';
import type { ConnectionStatus } from './connection';
import { OpenCodeError } from './errors';
import { isRecord, type Json, records, str } from './json';

/**
 * `unknown`: not connected, the last call failed, or the catalog stayed half loaded; `checking`:
 * the first answer of this connection is on its way; `ok`: a provider is set up; `none`: none is
 * (the catalog lists no usable model, or stayed empty after the re-reads: the free provider is
 * off and nothing else is configured), so the view says how to set one up (SPEC-CFG-09). Nothing
 * is blocked in any state.
 */
export type ProviderState = 'unknown' | 'checking' | 'ok' | 'none';

/** An empty catalog is asked for again after these waits; if it stays empty the state is `none`. */
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

/**
 * `empty`: neither providers nor models (not loaded yet, or the free provider is off and nothing
 * else is configured; only the re-reads tell); `loading`: only one of the two lists is there, a
 * load in progress.
 */
export type Verdict = 'empty' | 'loading' | 'ok' | 'none';

/** The free provider that OpenCode ships; it needs no login. */
export const FREE_PROVIDER = 'opencode';

/** A connection that works: a key in the environment or a stored credential, not "needs auth". */
function isUsable(connection: unknown): boolean {
  if (!isRecord(connection)) return false;
  const status = isRecord(connection.status) ? str(connection.status.status) : undefined;
  return status !== 'needs_auth' && ['env', 'credential'].includes(str(connection.type) ?? '');
}

/**
 * Whether a model can be used: it is not `enabled: false` and its provider is set up, by the rules
 * of the header comment ((a) a login, (b) the free provider, (c) reported `enabled`). The model
 * picker offers these only (SPEC-CFG-07, probe P8: OpenCode checks nothing itself).
 */
export function modelUsable(catalog: Catalog): (model: Json) => boolean {
  const connected = new Set(
    catalog.integrations
      .filter((integration) => records(integration.connections).some(isUsable))
      .map((integration) => str(integration.id)),
  );
  const providers = new Map(catalog.providers.map((provider) => [str(provider.id), provider]));
  return (model) => {
    if (model.enabled === false) return false;
    const providerID = str(model.providerID);
    // (b) the free provider, (c) a provider OpenCode reports as enabled.
    if (providerID === FREE_PROVIDER) return true;
    const provider = providers.get(providerID);
    if (str(provider?.activation) === 'enabled') return true;
    // (a) a login: the integration of the provider has a connection.
    return connected.has(str(provider?.integrationID) ?? providerID);
  };
}

/**
 * Whether a model of a provider that is set up exists (SPEC-CFG-09). Lenient (NFR-COMP-02): only
 * the fields named above are read, a model counts unless it says `enabled: false`.
 */
export function judgeCatalog(catalog: Catalog): Verdict {
  if (catalog.models.length === 0 && catalog.providers.length === 0) return 'empty';
  if (catalog.models.length === 0 || catalog.providers.length === 0) return 'loading';
  return catalog.models.some(modelUsable(catalog)) ? 'ok' : 'none';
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
  /**
   * Called with every catalog the check reads, whatever its verdict: the store keeps the context
   * limits of the models from it (SPEC-CHAT-14).
   */
  onCatalog?: (catalog: Catalog) => void;
  /**
   * The reader of the catalog that the pickers share (#189): both read at the same moments, so
   * they make one set of requests. Without one the check reads on its own.
   */
  reader?: CatalogReader;
  /** Overrides for the tests. */
  retryDelaysMs?: readonly number[];
  /** Catalog events come in bursts (a load sends several); they start one read after this. */
  debounceMs?: number;
}

/** Catalog events within this time of each other start one read. */
export const DEBOUNCE_MS = 300;

/** Waits `ms`, or less: it ends at once when `signal` aborts, and leaves no timer behind. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

type Listener = (state: ProviderState) => void;

export class ProviderCheck {
  private current: ProviderState = 'unknown';
  private run = 0;
  /** Ends the calls and the wait of the running read. */
  private abort = new AbortController();
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<Listener>();
  private readonly subscriptions: { dispose(): void }[];
  private disposed = false;
  private readonly reader: CatalogReader;
  /** The reader the check made itself, to dispose with it. */
  private readonly ownReader: CatalogReader | undefined;

  constructor(private readonly options: ProviderCheckOptions) {
    this.ownReader = options.reader ? undefined : new CatalogReader(options);
    this.reader = options.reader ?? (this.ownReader as CatalogReader);
    this.subscriptions = [
      options.connection.onDidChangeState((status) => this.follow(status)),
      options.store.onDidChange((change) => {
        // After every credential or provider change (SPEC-CFG-09), once per burst of events.
        if (change.kinds.has('catalog') && options.connection.status.state === 'connected') {
          this.schedule();
        }
      }),
    ];
    this.follow(options.connection.status);
  }

  get state(): ProviderState {
    return this.current;
  }

  onDidChange(listener: Listener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Reads the catalog again, e.g. after the user came back from the login terminal. */
  refresh(): void {
    if (this.options.connection.status.state === 'connected') this.check(true);
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.ownReader?.dispose();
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

  /** Ends the running read (its calls and its wait) and a pending debounced one. */
  private cancel(): void {
    this.run++;
    clearTimeout(this.debounce);
    this.debounce = undefined;
    this.abort.abort();
    this.abort = new AbortController();
  }

  private schedule(): void {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      this.check();
    }, this.options.debounceMs ?? DEBOUNCE_MS);
  }

  /** `fresh`: a read of the catalog that is in flight began before this call and is not joined. */
  private check(fresh = false): void {
    this.cancel();
    const run = this.run;
    // A later check keeps the answer it has until the new one is there: no flicker on a change.
    if (this.current === 'unknown') this.set('checking');
    void this.read(run, this.abort.signal, fresh);
  }

  private async read(run: number, signal: AbortSignal, fresh: boolean): Promise<void> {
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS;
    let pending!: 'empty' | 'loading';
    for (let attempt = 0; ; attempt++) {
      const client = this.options.connection.client;
      if (!client) return;
      try {
        // Only the first try asks for newer data than a read in flight; a re-read of an empty
        // catalog may join one that began after its wait.
        const catalog = await this.reader.read(client, this.options.directory(), signal, {
          fresh: fresh && attempt === 0,
        });
        if (run !== this.run) return;
        this.options.onCatalog?.(catalog);
        const verdict = judgeCatalog(catalog);
        if (verdict !== 'empty' && verdict !== 'loading') {
          if (verdict === 'none') {
            this.options.log.debug('No provider of OpenCode is set up');
          }
          this.set(verdict);
          return;
        }
        pending = verdict;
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
      await abortableSleep(delay, signal);
      if (run !== this.run) return;
    }
    // Still empty after the re-reads: the free provider is off and nothing else is configured
    // (owner decision 2026-12-03), so the hint shows. If the catalog only loads late, the catalog
    // events (`models-dev.refreshed` and the others) read it again and correct this. A half
    // loaded one says nothing about the providers. Nothing is blocked either way.
    if (pending === 'empty') {
      this.options.log.debug('The catalog of OpenCode stayed empty: no provider is set up');
      this.set('none');
    } else {
      this.options.log.debug('The catalog of OpenCode is only partly loaded');
      this.set('unknown');
    }
  }

  private set(state: ProviderState): void {
    if (state === this.current) return;
    this.current = state;
    for (const listener of [...this.listeners]) listener(state);
  }
}
