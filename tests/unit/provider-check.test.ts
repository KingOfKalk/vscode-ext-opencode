// SPEC-CFG-09: the check "is a provider set up?", after the start and after every credential or
// provider change. Driven with a fake connection and client, the real store (its catalog events)
// and fake timers. `none` is a hint only; nothing is blocked in any state.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { ApiClient, Catalog } from '../../src/api/client';
import type { ConnectionStatus } from '../../src/api/connection';
import { OpenCodeError } from '../../src/api/errors';
import {
  abortableSleep,
  DEBOUNCE_MS,
  judgeCatalog,
  ProviderCheck,
  type ProviderState,
  RETRY_DELAYS_MS,
} from '../../src/api/providers';
import { SessionStore } from '../../src/store/store';

const MODEL = { id: 'm', modelID: 'm', providerID: 'acme', name: 'M', enabled: true };
const ENABLED = { id: 'acme', name: 'Acme', activation: 'enabled' };
const AUTO = { id: 'acme', name: 'Acme', activation: 'auto' };
const KEY = { type: 'env', name: 'ACME_API_KEY' };

/** Models of a provider OpenCode reports as enabled (a configured one, as 2.4.x lists them). */
const catalog = (extra: Partial<Catalog> = {}): Catalog => ({
  models: [MODEL],
  providers: [ENABLED],
  integrations: [{ id: 'acme', connections: [] }],
  ...extra,
});
/** Models of a provider that is not enabled, has no login and is not the free one. */
const NOT_SET_UP = catalog({ providers: [AUTO] });
/** Nothing listed: not loaded yet, or the free provider is off and nothing else is configured. */
const EMPTY: Catalog = { models: [], providers: [], integrations: [] };

describe('judgeCatalog (SPEC-CFG-09)', () => {
  it('is empty without models and providers, loading with only one of them', () => {
    expect(judgeCatalog(EMPTY)).toBe('empty');
    // Integrations alone do not make a model: nothing is listed.
    expect(judgeCatalog({ ...EMPTY, integrations: [{ id: 'acme', connections: [KEY] }] })).toBe(
      'empty',
    );
    expect(judgeCatalog(catalog({ models: [] }))).toBe('loading');
    expect(judgeCatalog(catalog({ providers: [] }))).toBe('loading');
    // The integrations are not needed to know a provider is enabled.
    expect(judgeCatalog(catalog({ integrations: [] }))).toBe('ok');
  });

  describe('(c) OpenCode reports the provider enabled', () => {
    it('counts a provider without a key or login: a local model with only a baseURL, one with a key in its config', () => {
      // What 2.4.1–2.4.3 list for such providers (contract probes): enabled, no connection.
      expect(judgeCatalog(catalog())).toBe('ok');
      expect(
        judgeCatalog(
          catalog({ providers: [{ ...ENABLED, integrationID: null }], integrations: [] }),
        ),
      ).toBe('ok');
    });

    it('does not count an auto or disabled provider, or one OpenCode does not name', () => {
      expect(judgeCatalog(NOT_SET_UP)).toBe('none');
      expect(judgeCatalog(catalog({ providers: [{ ...ENABLED, activation: 'disabled' }] }))).toBe(
        'none',
      );
      expect(judgeCatalog(catalog({ providers: [{ id: 'acme' }] }))).toBe('none');
      expect(judgeCatalog(catalog({ providers: [{ id: 'other', activation: 'enabled' }] }))).toBe(
        'none',
      );
    });
  });

  describe('(b) the free built-in provider', () => {
    const FREE_MODEL = { id: 'free-1', providerID: 'opencode', enabled: true };

    it('counts with one model, whatever its record says', () => {
      for (const provider of [
        { id: 'opencode', integrationID: 'opencode', activation: 'enabled' },
        { id: 'opencode', activation: 'auto' },
        { id: 'opencode' },
      ]) {
        expect(
          judgeCatalog({ models: [FREE_MODEL], providers: [provider], integrations: [] }),
        ).toBe('ok');
      }
    });

    it('does not count without a model of its own, or with models that are not enabled', () => {
      expect(
        judgeCatalog({
          models: [MODEL],
          providers: [{ id: 'opencode', activation: 'enabled' }, AUTO],
          integrations: [],
        }),
      ).toBe('none');
      expect(
        judgeCatalog({
          models: [{ ...FREE_MODEL, enabled: false }],
          providers: [{ id: 'opencode' }],
          integrations: [],
        }),
      ).toBe('none');
    });
  });

  describe('(a) a login: the integration has a connection', () => {
    it('counts a key in the environment and a stored credential', () => {
      for (const connection of [KEY, { type: 'credential', id: 'cred_1', label: 'API key' }]) {
        expect(
          judgeCatalog(
            catalog({
              providers: [AUTO],
              integrations: [{ id: 'acme', connections: [connection] }],
            }),
          ),
        ).toBe('ok');
      }
    });

    it('follows provider.integrationID to the integration, else uses the provider ID', () => {
      const logins = [{ id: 'acme-login', connections: [KEY] }];
      expect(
        judgeCatalog(
          catalog({ providers: [{ ...AUTO, integrationID: 'acme-login' }], integrations: logins }),
        ),
      ).toBe('ok');
      expect(
        judgeCatalog(
          catalog({ providers: [{ ...AUTO, integrationID: 'elsewhere' }], integrations: logins }),
        ),
      ).toBe('none');
      expect(
        judgeCatalog(
          catalog({ providers: [AUTO], integrations: [{ id: 'acme', connections: [KEY] }] }),
        ),
      ).toBe('ok');
    });

    it('does not count a connection that needs authentication, or one of an unknown type', () => {
      const needsAuth = { ...KEY, status: { status: 'needs_auth', message: 'log in' } };
      for (const connections of [[needsAuth], [{ type: 'future' }, 'junk', null]]) {
        expect(
          judgeCatalog(catalog({ providers: [AUTO], integrations: [{ id: 'acme', connections }] })),
        ).toBe('none');
      }
      expect(judgeCatalog(catalog({ providers: [AUTO], integrations: [{ id: 'acme' }] }))).toBe(
        'none',
      );
    });
  });

  it('ignores models that are not enabled, and is ok if any other model counts', () => {
    expect(judgeCatalog(catalog({ models: [{ ...MODEL, enabled: false }] }))).toBe('none');
    expect(judgeCatalog(catalog({ models: [{ ...MODEL, enabled: false }, MODEL] }))).toBe('ok');
    // A model without the field counts (NFR-COMP-02).
    expect(judgeCatalog(catalog({ models: [{ id: 'm', providerID: 'acme' }] }))).toBe('ok');
    expect(
      judgeCatalog({
        models: [MODEL, { id: 'x', providerID: 'other' }],
        providers: [AUTO, { id: 'other', activation: 'enabled' }],
        integrations: [],
      }),
    ).toBe('ok');
  });
});

class FakeConnection {
  status: ConnectionStatus = { state: 'disconnected' };
  client: ApiClient | undefined;
  private readonly listeners = new Set<(status: ConnectionStatus) => void>();
  readonly catalog: Mock<(directory: string, signal?: AbortSignal) => Promise<Catalog>> =
    vi.fn<(directory: string, signal?: AbortSignal) => Promise<Catalog>>();

  constructor() {
    this.client = { catalog: this.catalog } as unknown as ApiClient;
  }

  onDidChangeState(listener: (status: ConnectionStatus) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  set(status: ConnectionStatus): void {
    this.status = status;
    for (const listener of [...this.listeners]) listener(status);
  }
}

/** A promise that the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('abortableSleep', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits the time', async () => {
    const controller = new AbortController();
    let done = false;
    void abortableSleep(1000, controller.signal).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it('ends at once when the signal aborts, and leaves no timer behind', async () => {
    const controller = new AbortController();
    let done = false;
    void abortableSleep(60_000, controller.signal).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait at all on a signal that is aborted already', async () => {
    const controller = new AbortController();
    controller.abort();
    await abortableSleep(60_000, controller.signal);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('ProviderCheck (SPEC-CFG-09)', () => {
  let connection: FakeConnection;
  let store: SessionStore;
  let warnings: string[];
  let check: ProviderCheck;
  let states: ProviderState[];

  beforeEach(() => {
    vi.useFakeTimers();
    connection = new FakeConnection();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    warnings = [];
    check = new ProviderCheck({
      connection,
      store,
      directory: () => '/work/api',
      log: { debug: () => undefined, warn: (message) => warnings.push(message) },
    });
    states = [];
    check.onDidChange((state) => states.push(state));
  });

  afterEach(() => {
    check.dispose();
    vi.useRealTimers();
  });

  const connect = async () => {
    connection.set({ state: 'connected', version: '2.4.2' });
    await vi.advanceTimersByTimeAsync(0);
  };

  /** A catalog event, and the time the check waits before it reads. */
  const catalogEvent = async (type = 'credential.updated') => {
    store.applyEvent({ type, data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
  };

  describe('the catalog it reads, for the model limits (SPEC-CHAT-14)', () => {
    const watched = () => {
      const seen: Catalog[] = [];
      const other = new ProviderCheck({
        connection,
        store,
        directory: () => '/work/api',
        log: { debug: () => undefined, warn: () => undefined },
        onCatalog: (read) => seen.push(read),
      });
      return { seen, other };
    };

    it('hands every catalog it read to the owner, once per read, before it judges', async () => {
      const { seen, other } = watched();
      check.dispose();
      const first = catalog();
      connection.catalog.mockResolvedValue(first);
      connection.set({ state: 'connected', version: '2.4.2' });
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toEqual([first]);
      other.dispose();
    });

    it('hands over nothing when the read fails, and nothing from a read that was replaced', async () => {
      const { seen, other } = watched();
      check.dispose();
      const slow = deferred<Catalog>();
      connection.catalog
        .mockReturnValueOnce(slow.promise)
        .mockRejectedValueOnce(
          new OpenCodeError(503, 'ServiceUnavailableError', 'later', undefined),
        )
        .mockResolvedValue(catalog());
      connection.set({ state: 'connected', version: '2.4.2' });
      await vi.advanceTimersByTimeAsync(0);
      store.applyEvent({ type: 'credential.updated', data: {}, raw: {} });
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      slow.resolve(NOT_SET_UP);
      await vi.advanceTimersByTimeAsync(0);
      // The replaced read ended after the newer one began: its catalog is dropped.
      expect(seen).not.toContainEqual(NOT_SET_UP);
      other.dispose();
    });
  });

  it('knows nothing until the connection is up, and blocks nothing', () => {
    expect(check.state).toBe('unknown');
    expect(connection.catalog).not.toHaveBeenCalled();
  });

  it('is ok when a model of a provider that is set up is listed, read for the session root folder', async () => {
    connection.catalog.mockResolvedValue(catalog());
    await connect();
    expect(connection.catalog).toHaveBeenCalledExactlyOnceWith(
      '/work/api',
      expect.any(AbortSignal),
    );
    expect(states).toEqual(['checking', 'ok']);
  });

  it('is none at once when the catalog is loaded and no provider is set up, and blocks nothing', async () => {
    connection.catalog.mockResolvedValue(NOT_SET_UP);
    await connect();
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    expect(states).toEqual(['checking', 'none']);
    // A hint only (owner decision 2026-12-02): there is no state that blocks sending.
    expect(check).not.toHaveProperty('blocksSending');
  });

  describe('a catalog that has not loaded', () => {
    // SPEC-CFG-09 AC-3
    it('is read again before anything is said, and is none if it stays empty (the free provider is off, nothing else is configured)', async () => {
      connection.catalog.mockResolvedValue(EMPTY);
      await connect();
      for (const delay of RETRY_DELAYS_MS) {
        expect(check.state).toBe('checking');
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(connection.catalog).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
      expect(states).toEqual(['checking', 'none']);
      // A hint only (owner decision 2026-12-02): there is no state that blocks sending.
      expect(check).not.toHaveProperty('blocksSending');
    });

    it('stays unknown (not none) if only one of the two lists is there after the re-reads', async () => {
      connection.catalog.mockResolvedValue(catalog({ models: [] }));
      await connect();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(connection.catalog).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
      expect(states).toEqual(['checking', 'unknown']);
    });

    it('does not flash none when the catalog arrives on a later read', async () => {
      connection.catalog
        .mockResolvedValueOnce(EMPTY)
        .mockResolvedValueOnce(EMPTY)
        .mockResolvedValue(catalog());
      await connect();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(states).toEqual(['checking', 'ok']);
    });

    it('is read again when it loads late: models-dev.refreshed and the other catalog events correct a none', async () => {
      connection.catalog.mockResolvedValue(EMPTY);
      await connect();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(check.state).toBe('none');
      connection.catalog.mockResolvedValue(catalog());
      await catalogEvent('models-dev.refreshed');
      expect(check.state).toBe('ok');
    });

    it('stays none when it loads late with providers that are not set up', async () => {
      connection.catalog.mockResolvedValue(EMPTY);
      await connect();
      await vi.advanceTimersByTimeAsync(10_000);
      connection.catalog.mockResolvedValue(NOT_SET_UP);
      await catalogEvent('models-dev.refreshed');
      expect(check.state).toBe('none');
    });

    it('does not flash anything when the catalog arrives on a later read', async () => {
      connection.catalog.mockResolvedValueOnce(EMPTY).mockResolvedValue(catalog());
      await connect();
      await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
      expect(states).toEqual(['checking', 'ok']);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connection.catalog).toHaveBeenCalledTimes(2);
    });
  });

  describe('after a credential or provider change', () => {
    it('reads again, and keeps its answer meanwhile', async () => {
      connection.catalog.mockResolvedValue(NOT_SET_UP);
      await connect();
      expect(check.state).toBe('none');

      // The user logs in (the login terminal): OpenCode announces it.
      connection.catalog.mockResolvedValue(catalog());
      store.applyEvent({ type: 'credential.updated', data: {}, raw: {} });
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1);
      expect(check.state).toBe('none');
      await vi.advanceTimersByTimeAsync(1);
      expect(check.state).toBe('ok');
      expect(states).toEqual(['checking', 'none', 'ok']);

      // The login is removed again.
      connection.catalog.mockResolvedValue(NOT_SET_UP);
      await catalogEvent();
      expect(check.state).toBe('none');
    });

    it.each([
      'model.updated',
      'provider.updated',
      'integration.updated',
      'credential.updated',
      'credential.switched',
      'models-dev.refreshed',
    ])('reads again after %s', async (type) => {
      connection.catalog.mockResolvedValue(catalog());
      await connect();
      await catalogEvent(type);
      expect(connection.catalog).toHaveBeenCalledTimes(2);
    });

    it('coalesces a burst of events into one read, after the last of them', async () => {
      connection.catalog.mockResolvedValue(catalog());
      await connect();
      connection.catalog.mockClear();
      for (let i = 0; i < 20; i++) {
        store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
        store.applyEvent({ type: 'model.updated', data: {}, raw: {} });
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS / 2);
      }
      // 20 x 150 ms of events: no read yet, each event moved the read back.
      expect(connection.catalog).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      expect(connection.catalog).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connection.catalog).toHaveBeenCalledTimes(1);
    });

    it('does not read on events of sessions, or while not connected', async () => {
      connection.catalog.mockResolvedValue(catalog());
      await catalogEvent('provider.updated');
      expect(connection.catalog).not.toHaveBeenCalled();
      await connect();
      store.applyEvent({ type: 'session.created', data: { sessionID: 'ses_1' }, raw: {} });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(connection.catalog).toHaveBeenCalledTimes(1);
    });

    it('drops a read that waits for its debounce when the connection ends', async () => {
      connection.catalog.mockResolvedValue(catalog());
      await connect();
      connection.catalog.mockClear();
      store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
      connection.set({ state: 'connecting' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(connection.catalog).not.toHaveBeenCalled();
    });
  });

  describe('reads that overlap', () => {
    it('ignores a slow read that ends after a newer one: the newer answer stays', async () => {
      const slow = deferred<Catalog>();
      connection.catalog.mockReturnValueOnce(slow.promise).mockResolvedValue(catalog());
      await connect();
      expect(check.state).toBe('checking');
      // A login arrives while the first read is still on its way.
      await catalogEvent();
      expect(check.state).toBe('ok');
      // The first read now ends with the old, logged-out catalog.
      slow.resolve(NOT_SET_UP);
      await vi.advanceTimersByTimeAsync(0);
      expect(check.state).toBe('ok');
      expect(states).toEqual(['checking', 'ok']);
    });

    it('aborts the calls of the older read, and of every read when the connection ends', async () => {
      const first = deferred<Catalog>();
      connection.catalog
        .mockReturnValueOnce(first.promise)
        .mockReturnValue(new Promise(() => undefined));
      await connect();
      const signals = () => connection.catalog.mock.calls.map(([, signal]) => signal?.aborted);
      expect(signals()).toEqual([false]);
      await catalogEvent();
      expect(signals()).toEqual([true, false]);
      connection.set({ state: 'disconnected' });
      expect(signals()).toEqual([true, true]);
    });

    it('leaves no timer behind when the connection ends during the waits', async () => {
      connection.catalog.mockResolvedValue(EMPTY);
      await connect();
      expect(vi.getTimerCount()).toBe(1);
      connection.set({ state: 'disconnected' });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connection.catalog).toHaveBeenCalledTimes(1);
    });
  });

  it('reads again on every (re)connect, and forgets the answer when the connection ends', async () => {
    connection.catalog.mockResolvedValue(catalog());
    await connect();
    connection.set({ state: 'connecting' });
    expect(check.state).toBe('unknown');
    await connect();
    expect(connection.catalog).toHaveBeenCalledTimes(2);
    expect(check.state).toBe('ok');
  });

  it('does not take a failed call for "none": it stays unknown and logs the error type only', async () => {
    connection.catalog.mockRejectedValue(
      new OpenCodeError(503, 'ServiceUnavailableError', 'later', undefined),
    );
    await connect();
    expect(check.state).toBe('unknown');
    expect(warnings).toEqual(['The provider check failed: ServiceUnavailableError (503)']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
  });

  it('can be asked to read again at once, for instance after the login terminal', async () => {
    connection.catalog.mockResolvedValue(NOT_SET_UP);
    await connect();
    connection.catalog.mockResolvedValue(catalog());
    check.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(check.state).toBe('ok');
  });

  it('reads nothing after dispose', async () => {
    connection.catalog.mockResolvedValue(EMPTY);
    await connect();
    store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
    check.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
  });
});
