// SPEC-CFG-09: the check "is there a model of a logged-in provider?", after the start and after
// every credential or provider change. Driven with a fake connection and client, the real store
// (its catalog events) and fake timers.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { ApiClient, Catalog } from '../../src/api/client';
import type { ConnectionStatus } from '../../src/api/connection';
import { OpenCodeError } from '../../src/api/errors';
import {
  judgeCatalog,
  ProviderCheck,
  type ProviderState,
  RETRY_DELAYS_MS,
} from '../../src/api/providers';
import { SessionStore } from '../../src/store/store';

const MODEL = { id: 'm', modelID: 'm', providerID: 'acme', name: 'M', enabled: true };
const PROVIDER = { id: 'acme', name: 'Acme', activation: 'enabled' };
const KEY = { type: 'env', name: 'ACME_API_KEY' };

const catalog = (extra: Partial<Catalog> = {}): Catalog => ({
  models: [MODEL],
  providers: [PROVIDER],
  integrations: [{ id: 'acme', connections: [KEY] }],
  ...extra,
});
/** Models listed, nobody logged in: what a user without a login gets. */
const LOGGED_OUT = catalog({ integrations: [{ id: 'acme', connections: [] }] });
/** The catalog of the location has not loaded yet. */
const LOADING: Catalog = { models: [], providers: [], integrations: [] };

describe('judgeCatalog (SPEC-CFG-09)', () => {
  it('is loading until models and integrations are there', () => {
    expect(judgeCatalog(LOADING)).toBe('loading');
    expect(judgeCatalog(catalog({ models: [] }))).toBe('loading');
    expect(judgeCatalog(catalog({ integrations: [] }))).toBe('loading');
  });

  it('is ok for a model of a provider whose integration has a key in the environment or a stored credential', () => {
    expect(judgeCatalog(catalog())).toBe('ok');
    expect(
      judgeCatalog(
        catalog({
          integrations: [
            { id: 'acme', connections: [{ type: 'credential', id: 'cred_1', label: 'API key' }] },
          ],
        }),
      ),
    ).toBe('ok');
  });

  it('is none when models are listed but nobody is logged in: the free built-in provider does not count', () => {
    expect(judgeCatalog(LOGGED_OUT)).toBe('none');
    expect(
      judgeCatalog({
        models: [{ id: 'free', providerID: 'opencode', enabled: true }],
        providers: [{ id: 'opencode', integrationID: 'opencode' }],
        integrations: [
          { id: 'opencode', connections: [] },
          { id: 'acme', connections: [KEY] },
        ],
      }),
    ).toBe('none');
  });

  it('follows provider.integrationID to the integration, else uses the provider ID', () => {
    const logins = [{ id: 'acme-login', connections: [KEY] }];
    expect(
      judgeCatalog({
        models: [MODEL],
        providers: [{ id: 'acme', integrationID: 'acme-login' }],
        integrations: logins,
      }),
    ).toBe('ok');
    expect(
      judgeCatalog({
        models: [MODEL],
        providers: [{ id: 'acme', integrationID: 'elsewhere' }],
        integrations: logins,
      }),
    ).toBe('none');
    // No provider record: the model's provider ID is the integration ID.
    expect(
      judgeCatalog({
        models: [MODEL],
        providers: [],
        integrations: [{ id: 'acme', connections: [KEY] }],
      }),
    ).toBe('ok');
  });

  it('ignores models that are not enabled, and connections that need authentication', () => {
    expect(judgeCatalog(catalog({ models: [{ ...MODEL, enabled: false }] }))).toBe('none');
    expect(
      judgeCatalog(
        catalog({
          integrations: [
            {
              id: 'acme',
              connections: [{ ...KEY, status: { status: 'needs_auth', message: 'log in' } }],
            },
          ],
        }),
      ),
    ).toBe('none');
    // A model without the field counts (NFR-COMP-02).
    expect(judgeCatalog(catalog({ models: [{ id: 'm', providerID: 'acme' }] }))).toBe('ok');
  });

  it('reads leniently: unknown connection types and odd values are no login', () => {
    expect(
      judgeCatalog(
        catalog({
          integrations: [{ id: 'acme', connections: [{ type: 'future' }, 'junk', null] }],
        }),
      ),
    ).toBe('none');
    expect(judgeCatalog(catalog({ integrations: [{ id: 'acme' }] }))).toBe('none');
  });
});

class FakeConnection {
  status: ConnectionStatus = { state: 'disconnected' };
  client: ApiClient | undefined;
  private readonly listeners = new Set<(status: ConnectionStatus) => void>();
  readonly catalog: Mock<(directory: string) => Promise<Catalog>> =
    vi.fn<(directory: string) => Promise<Catalog>>();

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

  it('knows nothing until the connection is up, and blocks nothing', () => {
    expect(check.state).toBe('unknown');
    expect(check.blocksSending).toBe(false);
    expect(connection.catalog).not.toHaveBeenCalled();
  });

  it('is ok when a model of a logged-in provider is listed, read for the session root folder', async () => {
    connection.catalog.mockResolvedValue(catalog());
    await connect();
    expect(connection.catalog).toHaveBeenCalledExactlyOnceWith('/work/api');
    expect(states).toEqual(['checking', 'ok']);
    expect(check.blocksSending).toBe(false);
  });

  it('is none at once when the catalog is loaded and nobody is logged in, and then blocks sending', async () => {
    connection.catalog.mockResolvedValue(LOGGED_OUT);
    await connect();
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    expect(states).toEqual(['checking', 'none']);
    expect(check.blocksSending).toBe(true);
  });

  it('reads an empty catalog again before it counts: the catalog loads in the background', async () => {
    connection.catalog.mockResolvedValue(LOADING);
    await connect();
    for (const delay of RETRY_DELAYS_MS) {
      expect(check.state).toBe('checking');
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(connection.catalog).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
    expect(states).toEqual(['checking', 'none']);
  });

  it('does not flash "none" when the catalog arrives on a later read', async () => {
    connection.catalog.mockResolvedValueOnce(LOADING).mockResolvedValue(catalog());
    await connect();
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    expect(states).toEqual(['checking', 'ok']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.catalog).toHaveBeenCalledTimes(2);
  });

  it('reads again after a credential or provider change, and keeps its answer meanwhile', async () => {
    connection.catalog.mockResolvedValue(LOGGED_OUT);
    await connect();
    expect(check.state).toBe('none');

    // The user logs in (the login terminal): OpenCode announces it.
    connection.catalog.mockResolvedValue(catalog());
    store.applyEvent({ type: 'credential.updated', data: {}, raw: {} });
    expect(check.state).toBe('none');
    await vi.advanceTimersByTimeAsync(0);
    expect(check.state).toBe('ok');
    expect(states).toEqual(['checking', 'none', 'ok']);

    // The login is removed again.
    connection.catalog.mockResolvedValue(LOGGED_OUT);
    store.applyEvent({ type: 'credential.updated', data: {}, raw: {} });
    expect(check.state).toBe('ok');
    await vi.advanceTimersByTimeAsync(0);
    expect(check.state).toBe('none');
  });

  it.each(['model.updated', 'provider.updated', 'integration.updated', 'credential.switched'])(
    'reads again after %s',
    async (type) => {
      connection.catalog.mockResolvedValue(catalog());
      await connect();
      store.applyEvent({ type, data: {}, raw: {} });
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.catalog).toHaveBeenCalledTimes(2);
    },
  );

  it('does not read on events of sessions, or while not connected', async () => {
    connection.catalog.mockResolvedValue(catalog());
    store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.catalog).not.toHaveBeenCalled();
    await connect();
    store.applyEvent({ type: 'session.created', data: { sessionID: 'ses_1' }, raw: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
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

  it('stops reading when the connection ends in the middle of the retries', async () => {
    connection.catalog.mockResolvedValue(LOADING);
    await connect();
    connection.set({ state: 'disconnected' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    expect(check.state).toBe('unknown');
  });

  it('does not take a failed call for "none": it stays unknown and logs the error type only', async () => {
    connection.catalog.mockRejectedValue(
      new OpenCodeError(503, 'ServiceUnavailableError', 'later', undefined),
    );
    await connect();
    expect(check.state).toBe('unknown');
    expect(check.blocksSending).toBe(false);
    expect(warnings).toEqual(['The provider check failed: ServiceUnavailableError (503)']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
  });

  it('can be asked to read again, for instance after the login terminal', async () => {
    connection.catalog.mockResolvedValue(LOGGED_OUT);
    await connect();
    connection.catalog.mockResolvedValue(catalog());
    check.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(check.state).toBe('ok');
  });

  it('reads nothing after dispose', async () => {
    connection.catalog.mockResolvedValue(LOADING);
    await connect();
    check.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
    expect(connection.catalog).toHaveBeenCalledTimes(1);
  });
});
