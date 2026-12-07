// #189 (SPEC-CFG-07, SPEC-CFG-09): one reader of the model catalog for the provider check and the
// pickers. Driven with a fake client, the real store (its catalog events) and fake timers. Each
// case of the issue is named: 0, 1, n and very large (callers, models), and the burst of events.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { CatalogReader } from '../../src/api/catalogReader';
import type { ApiClient, Catalog } from '../../src/api/client';
import type { ConnectionStatus } from '../../src/api/connection';
import type { Json } from '../../src/api/json';
import { PICKER_DEBOUNCE_MS, PickerCatalog } from '../../src/api/pickers';
import { DEBOUNCE_MS, ProviderCheck, RETRY_DELAYS_MS } from '../../src/api/providers';
import { SessionStore } from '../../src/store/store';

const MODEL = { id: 'm', providerID: 'acme', name: 'M', enabled: true };
const catalog = (models: Json[] = [MODEL]): Catalog => ({
  models,
  providers: [{ id: 'acme', name: 'Acme', activation: 'enabled' }],
  integrations: [],
});
const EMPTY: Catalog = { models: [], providers: [], integrations: [] };
const agent = (id: string): Json => ({ id, mode: 'primary', hidden: false });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type CatalogCall = (directory: string, signal?: AbortSignal) => Promise<Catalog>;

class FakeConnection {
  status: ConnectionStatus = { state: 'disconnected' };
  client: ApiClient | undefined;
  readonly catalog: Mock<CatalogCall> = vi.fn<CatalogCall>();
  readonly agents: Mock<(directory: string, signal?: AbortSignal) => Promise<Json[]>> = vi.fn();
  private readonly listeners = new Set<(status: ConnectionStatus) => void>();

  constructor() {
    this.client = { catalog: this.catalog, agents: this.agents } as unknown as ApiClient;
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

const log = { debug: () => undefined, warn: () => undefined };

describe('CatalogReader (#189)', () => {
  let connection: FakeConnection;
  let store: SessionStore;
  let reader: CatalogReader;
  let client: ApiClient;
  let signal: AbortSignal;

  beforeEach(() => {
    connection = new FakeConnection();
    store = new SessionStore(log);
    reader = new CatalogReader({ connection, store });
    client = connection.client as ApiClient;
    signal = new AbortController().signal;
  });

  afterEach(() => reader.dispose());

  it('1 caller: one read of the location, and a later call asks again (nothing is kept)', async () => {
    connection.catalog.mockResolvedValue(catalog());
    expect(await reader.read(client, '/w', signal)).toEqual(catalog());
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    expect(connection.catalog.mock.calls[0]?.[0]).toBe('/w');
    await reader.read(client, '/w', signal);
    expect(connection.catalog).toHaveBeenCalledTimes(2);
  });

  it('0 callers: nothing is read, and an aborted signal reads nothing', async () => {
    expect(connection.catalog).not.toHaveBeenCalled();
    const controller = new AbortController();
    controller.abort(new Error('gone'));
    await expect(reader.read(client, '/w', controller.signal)).rejects.toThrow('gone');
    expect(connection.catalog).not.toHaveBeenCalled();
  });

  it('100 callers that overlap: one read, the same answer for all of them', async () => {
    const hold = deferred<Catalog>();
    connection.catalog.mockReturnValue(hold.promise);
    const calls = Array.from({ length: 100 }, () => reader.read(client, '/w', signal));
    hold.resolve(catalog());
    const answers = await Promise.all(calls);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    expect(new Set(answers).size).toBe(1);
  });

  it('a very large catalog (20,000 models) is read once and handed on as it is', async () => {
    const models = Array.from({ length: 20_000 }, (_, n) => ({ ...MODEL, id: `m${n}` }));
    connection.catalog.mockResolvedValue(catalog(models));
    const [a, b] = await Promise.all([
      reader.read(client, '/w', signal),
      reader.read(client, '/w', signal),
    ]);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    expect(a.models).toHaveLength(20_000);
    expect(b).toBe(a);
  });

  it('another location or another instance is another read', () => {
    connection.catalog.mockReturnValue(deferred<Catalog>().promise);
    void reader.read(client, '/a', signal);
    void reader.read(client, '/b', signal);
    expect(connection.catalog).toHaveBeenCalledTimes(2);
    const other = { catalog: vi.fn(() => new Promise<Catalog>(() => undefined)) };
    void reader.read(other as unknown as ApiClient, '/b', signal);
    expect(other.catalog).toHaveBeenCalledTimes(1);
  });

  it('`fresh` does not join a read that began before it; later callers join the fresh read', async () => {
    const old = deferred<Catalog>();
    const newer = deferred<Catalog>();
    connection.catalog.mockReturnValueOnce(old.promise).mockReturnValueOnce(newer.promise);
    const first = reader.read(client, '/w', signal);
    const fresh = reader.read(client, '/w', signal, { fresh: true });
    const after = reader.read(client, '/w', signal);
    expect(connection.catalog).toHaveBeenCalledTimes(2);
    old.resolve(catalog([]));
    newer.resolve(catalog());
    expect((await first).models).toHaveLength(0);
    expect((await fresh).models).toHaveLength(1);
    expect(await after).toBe(await fresh);
  });

  it('a catalog event or a change of the connection ends the sharing of the read in flight', () => {
    connection.catalog.mockReturnValue(deferred<Catalog>().promise);
    void reader.read(client, '/w', signal);
    void reader.read(client, '/w', signal);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
    void reader.read(client, '/w', signal);
    expect(connection.catalog).toHaveBeenCalledTimes(2);
    connection.set({ state: 'connected', version: '2.4.2' });
    void reader.read(client, '/w', signal);
    expect(connection.catalog).toHaveBeenCalledTimes(3);
  });

  it('an event that is no catalog event leaves the read shared', () => {
    connection.catalog.mockReturnValue(deferred<Catalog>().promise);
    void reader.read(client, '/w', signal);
    store.applyEvent({ type: 'nothing.happened', data: {}, raw: {} });
    void reader.read(client, '/w', signal);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
  });

  it('a read that was left behind still answers those who wait for it', async () => {
    const old = deferred<Catalog>();
    connection.catalog.mockReturnValueOnce(old.promise).mockResolvedValueOnce(catalog());
    const waiting = reader.read(client, '/w', signal);
    store.applyEvent({ type: 'model.updated', data: {}, raw: {} });
    await reader.read(client, '/w', signal);
    old.resolve(catalog([]));
    expect((await waiting).models).toHaveLength(0);
  });

  describe('abort', () => {
    it('one of two callers gives up: it rejects, the other keeps the read', async () => {
      const hold = deferred<Catalog>();
      connection.catalog.mockReturnValue(hold.promise);
      const quitter = new AbortController();
      const kept = reader.read(client, '/w', signal);
      const gone = reader.read(client, '/w', quitter.signal);
      quitter.abort(new Error('cancelled'));
      await expect(gone).rejects.toThrow('cancelled');
      const requestSignal = connection.catalog.mock.calls[0]?.[1];
      expect(requestSignal?.aborted).toBe(false);
      hold.resolve(catalog());
      expect((await kept).models).toHaveLength(1);
    });

    it('the last one gives up: the request is aborted, and the next call reads again', async () => {
      connection.catalog.mockReturnValue(deferred<Catalog>().promise);
      const a = new AbortController();
      const b = new AbortController();
      const callA = reader.read(client, '/w', a.signal);
      const callB = reader.read(client, '/w', b.signal);
      a.abort();
      b.abort();
      await expect(callA).rejects.toBeDefined();
      await expect(callB).rejects.toBeDefined();
      expect(connection.catalog.mock.calls[0]?.[1]?.aborted).toBe(true);
      void reader.read(client, '/w', signal);
      expect(connection.catalog).toHaveBeenCalledTimes(2);
    });
  });

  it('a failed read fails every caller of it, and the next call reads again', async () => {
    const hold = deferred<Catalog>();
    connection.catalog.mockReturnValueOnce(hold.promise).mockResolvedValueOnce(catalog());
    const a = reader.read(client, '/w', signal);
    const b = reader.read(client, '/w', signal);
    hold.reject(new Error('boom'));
    await expect(a).rejects.toThrow('boom');
    await expect(b).rejects.toThrow('boom');
    expect((await reader.read(client, '/w', signal)).models).toHaveLength(1);
    expect(connection.catalog).toHaveBeenCalledTimes(2);
  });

  it('dispose stops following the store and the connection', () => {
    reader.dispose();
    reader.dispose();
    connection.catalog.mockReturnValue(deferred<Catalog>().promise);
    void reader.read(client, '/w', signal);
    store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
    void reader.read(client, '/w', signal);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
  });
});

describe('ProviderCheck and PickerCatalog on one reader (#189)', () => {
  let connection: FakeConnection;
  let store: SessionStore;
  let reader: CatalogReader;
  let check: ProviderCheck;
  let pickers: PickerCatalog;

  const build = (shared: boolean) => {
    const common = { connection, store, directory: () => '/w', log };
    reader = new CatalogReader({ connection, store });
    check = new ProviderCheck({ ...common, ...(shared ? { reader } : {}) });
    pickers = new PickerCatalog({ ...common, ...(shared ? { reader } : {}) });
  };
  const connect = async () => {
    connection.set({ state: 'connected', version: '2.4.2' });
    await vi.advanceTimersByTimeAsync(0);
  };
  const loaded = () => {
    connection.catalog.mockResolvedValue(catalog());
    connection.agents.mockResolvedValue([agent('build')]);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    connection = new FakeConnection();
    store = new SessionStore(log);
  });

  afterEach(() => {
    check.dispose();
    pickers.dispose();
    reader.dispose();
    vi.useRealTimers();
  });

  it('connecting: one read of the catalog for both, and both have their answer', async () => {
    build(true);
    loaded();
    await connect();
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    expect(connection.agents).toHaveBeenCalledTimes(1);
    expect(check.state).toBe('ok');
    expect(pickers.state.models.models).toHaveLength(1);
  });

  it('control: without the shared reader each reads on its own (two reads)', async () => {
    build(false);
    loaded();
    await connect();
    expect(connection.catalog).toHaveBeenCalledTimes(2);
  });

  /** An answer that takes 10 ms, as a call over HTTP does: reads that start together overlap. */
  const slow = (value: Catalog) => () =>
    new Promise<Catalog>((resolve) => setTimeout(() => resolve(value), 10));

  it('a burst of 1 event and of 10 events: one read after the debounce, for both', async () => {
    build(true);
    loaded();
    await connect();
    connection.catalog.mockReset();
    connection.catalog.mockImplementation(slow(catalog()));
    store.applyEvent({ type: 'agent.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(Math.max(DEBOUNCE_MS, PICKER_DEBOUNCE_MS) + 20);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    connection.catalog.mockClear();
    for (let n = 0; n < 10; n++) {
      store.applyEvent({ type: 'model.updated', data: {}, raw: {} });
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(Math.max(DEBOUNCE_MS, PICKER_DEBOUNCE_MS) + 20);
    expect(connection.catalog).toHaveBeenCalledTimes(1);
  });

  it('an empty catalog: the 1, 2 and 4 s re-reads are one read each for both', async () => {
    build(true);
    connection.catalog.mockImplementation(slow(EMPTY));
    connection.agents.mockResolvedValue([]);
    await connect();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.catalog).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length);
    expect(check.state).toBe('none');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refresh of the pickers while the check reads: it asks again (#210 keeps one in flight and one after it)', async () => {
    build(true);
    const first = deferred<Catalog>();
    connection.catalog.mockReturnValueOnce(first.promise);
    connection.agents.mockResolvedValue([agent('build')]);
    await connect();
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    connection.catalog.mockResolvedValue(catalog());
    let done = 0;
    for (let n = 0; n < 100; n++) void pickers.refresh().then(() => done++);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(0);
    first.resolve(catalog());
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(100);
    // The connect read, and one read after it for the 100 callers.
    expect(connection.catalog).toHaveBeenCalledTimes(2);
  });

  it('the check refresh (the way back from the login terminal) is not answered by an older read', async () => {
    build(true);
    const first = deferred<Catalog>();
    connection.catalog.mockReturnValueOnce(first.promise);
    connection.agents.mockResolvedValue([agent('build')]);
    await connect();
    connection.catalog.mockResolvedValue(catalog());
    check.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.catalog).toHaveBeenCalledTimes(2);
    expect(check.state).toBe('ok');
  });

  it('a failed read: both keep what they had, and the next event reads again', async () => {
    build(true);
    loaded();
    await connect();
    connection.catalog.mockRejectedValueOnce(new Error('down'));
    store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(check.state).toBe('unknown');
    expect(pickers.state.models.models).toHaveLength(1);
    store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(check.state).toBe('ok');
  });

  it('disposing the check does not end the read of the pickers', async () => {
    build(true);
    const hold = deferred<Catalog>();
    connection.catalog.mockReturnValueOnce(hold.promise);
    connection.agents.mockResolvedValue([agent('build')]);
    await connect();
    check.dispose();
    expect(connection.catalog.mock.calls[0]?.[1]?.aborted).toBe(false);
    hold.resolve(catalog());
    await vi.advanceTimersByTimeAsync(0);
    expect(pickers.state.loaded).toBe(true);
  });
});
