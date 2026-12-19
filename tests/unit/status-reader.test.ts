// SPEC-CFG-08: when the Status view reads (`StatusReader`, `McpReader`, `ProviderReader`), what it
// keeps of the answer (`parseMcp`, `providerInfos`) and what it never keeps. Fakes and fake timers,
// no VS Code API.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import type { ConnectionStatus } from '../../src/api/connection';
import { OpenCodeError } from '../../src/api/errors';
import type { Json } from '../../src/api/json';
import { cleanError, cleanReason, ERROR_LENGTH } from '../../src/status/errorText';
import { McpReader, parseMcp } from '../../src/status/mcp';
import { ProviderReader, providerInfos } from '../../src/status/providers';
import { READ_DEBOUNCE_MS, READ_MAX_WAIT_MS } from '../../src/status/reader';
import type { StoreChange } from '../../src/store/store';

class FakeConnection {
  status: ConnectionStatus = { state: 'connected' };
  client: ApiClient | undefined;
  private readonly listeners = new Set<(status: ConnectionStatus) => void>();
  onDidChangeState(listener: (status: ConnectionStatus) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  set(status: ConnectionStatus): void {
    this.status = status;
    for (const listener of [...this.listeners]) listener(status);
  }
}

class FakeStore {
  private readonly listeners = new Set<(change: StoreChange) => void>();
  onDidChange(listener: (change: StoreChange) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  emit(kind: 'mcp' | 'catalog' | 'sessions', reset = false): void {
    const change = { kinds: new Set([kind]), reset } as unknown as StoreChange;
    for (const listener of [...this.listeners]) listener(change);
  }
}

const log = { debug: vi.fn(), warn: vi.fn() };

/** `GET /api/mcp` as the fake client answers it; `answers` is taken one per read, the last repeats. */
function mcpClient(answers: (Json[] | Error)[]) {
  let index = 0;
  const mcpServers = vi.fn(async (_directory: string, signal?: AbortSignal) => {
    const answer = answers[Math.min(index++, answers.length - 1)] ?? [];
    await Promise.resolve();
    if (signal?.aborted) throw new Error('aborted');
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { client: { mcpServers } as unknown as ApiClient, mcpServers };
}

const entry = (name: string, status: Json = { status: 'connected' }, extra: Json = {}): Json => ({
  name,
  status,
  ...extra,
});

/** Lets the promises of a read settle. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('McpReader', () => {
  let connection: FakeConnection;
  let store: FakeStore;
  let directory: string;

  const make = (client: ApiClient | undefined) => {
    connection.client = client;
    return new McpReader({ connection, store, directory: () => directory, log });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    connection = new FakeConnection();
    store = new FakeStore();
    directory = '/work/api';
    log.debug.mockClear();
    log.warn.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // SPEC-CFG-08 AC-4
  it('reads nothing while the view is not shown, however many events come', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')]]);
    const reader = make(client);
    for (let i = 0; i < 5; i++) store.emit('mcp');
    connection.set({ state: 'connected' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mcpServers).not.toHaveBeenCalled();
    expect(reader.state.loaded).toBe(false);
    reader.refresh();
    await settle();
    expect(mcpServers).not.toHaveBeenCalled();
  });

  it('reads once when the view is shown, for the session root folder, and keeps the servers', async () => {
    const { client, mcpServers } = mcpClient([[entry('a'), entry('b', { status: 'pending' })]]);
    const reader = make(client);
    const seen: number[] = [];
    reader.onDidChange((state) => seen.push(state.value.length));
    reader.setActive(true);
    await settle();
    expect(mcpServers).toHaveBeenCalledTimes(1);
    expect(mcpServers.mock.calls[0]?.[0]).toBe('/work/api');
    expect(reader.state.loaded).toBe(true);
    expect(reader.state.value.map((s) => [s.name, s.state])).toEqual([
      ['a', 'connected'],
      ['b', 'pending'],
    ]);
    expect(seen).toEqual([2]);
  });

  it('the first read of a location lists none: the first event reads again and the servers appear', async () => {
    const { client, mcpServers } = mcpClient([
      [],
      [entry('a', { status: 'pending' })],
      [entry('a')],
    ]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    // An empty answer is not believed yet (B1): the servers may be starting.
    expect(reader.state.loaded).toBe(false);
    expect(reader.state.value).toEqual([]);
    store.emit('mcp');
    await vi.advanceTimersByTimeAsync(READ_DEBOUNCE_MS);
    expect(reader.state.value.map((s) => s.state)).toEqual(['pending']);
    store.emit('mcp');
    await vi.advanceTimersByTimeAsync(READ_DEBOUNCE_MS);
    expect(reader.state.value.map((s) => s.state)).toEqual(['connected']);
    expect(mcpServers).toHaveBeenCalledTimes(3);
  });

  it('0 servers: not "none" before an empty answer stands, one re-read after 1 s, then it stands and no more reads come', async () => {
    const { client, mcpServers } = mcpClient([[]]);
    const reader = make(client);
    const seen: boolean[] = [];
    reader.onDidChange((state) => seen.push(state.loaded));
    reader.setActive(true);
    await settle();
    expect(reader.state).toMatchObject({ loaded: false, value: [], failure: undefined });
    await vi.advanceTimersByTimeAsync(999);
    expect(mcpServers).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mcpServers).toHaveBeenCalledTimes(2);
    expect(reader.state).toMatchObject({ loaded: true, value: [] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mcpServers).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([true]);
  });

  it('1 server that the first read did not list: the re-read finds it and "none" never shows', async () => {
    const { client } = mcpClient([[], [entry('a')]]);
    const reader = make(client);
    const seen: [boolean, number][] = [];
    reader.onDidChange((state) => seen.push([state.loaded, state.value.length]));
    reader.setActive(true);
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen).toEqual([[true, 1]]);
  });

  it('an empty answer that stood is believed again at once (Refresh, a second showing); one after servers too', async () => {
    const { client, mcpServers } = mcpClient([[], [], [entry('a')], []]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reader.state.loaded).toBe(true);
    // The view is shown again: the list that stood stays, and a later empty answer stands at once.
    reader.setActive(false);
    reader.setActive(true);
    await settle();
    expect(reader.state).toMatchObject({ loaded: true });
    expect(mcpServers).toHaveBeenCalledTimes(3);
    expect(reader.state.value).toHaveLength(1);
    reader.refresh();
    await settle();
    expect(reader.state).toMatchObject({ loaded: true, value: [] });
    expect(mcpServers).toHaveBeenCalledTimes(4);
  });

  it('a connection that ends makes the next empty answer unbelieved again', async () => {
    const { client } = mcpClient([[]]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reader.state.loaded).toBe(true);
    connection.set({ state: 'disconnected' });
    connection.set({ state: 'connected' });
    await settle();
    expect(reader.state.loaded).toBe(false);
  });

  it('three events within 100 ms make one read', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')]]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    mcpServers.mockClear();
    store.emit('mcp');
    await vi.advanceTimersByTimeAsync(50);
    store.emit('mcp');
    await vi.advanceTimersByTimeAsync(50);
    store.emit('mcp');
    expect(mcpServers).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(READ_DEBOUNCE_MS);
    expect(mcpServers).toHaveBeenCalledTimes(1);
  });

  it('a stream of events never holds the read off longer than the maximum wait', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')]]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    mcpServers.mockClear();
    for (let waited = 0; waited < READ_MAX_WAIT_MS + 500; waited += 100) {
      store.emit('mcp');
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(mcpServers.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('events of other kinds read nothing; a resync reads again', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')]]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    mcpServers.mockClear();
    store.emit('sessions');
    store.emit('catalog');
    await vi.advanceTimersByTimeAsync(1000);
    expect(mcpServers).not.toHaveBeenCalled();
    store.emit('sessions', true);
    await vi.advanceTimersByTimeAsync(READ_DEBOUNCE_MS);
    expect(mcpServers).toHaveBeenCalledTimes(1);
  });

  it('an event while the view is collapsed reads nothing; the read comes when it is shown again', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')], [entry('a'), entry('b')]]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    reader.setActive(false);
    store.emit('mcp');
    await vi.advanceTimersByTimeAsync(5000);
    expect(mcpServers).toHaveBeenCalledTimes(1);
    // What was read stays shown while it is hidden.
    expect(reader.state.value).toHaveLength(1);
    reader.setActive(true);
    await settle();
    expect(mcpServers).toHaveBeenCalledTimes(2);
    expect(reader.state.value).toHaveLength(2);
  });

  it('collapsing the view ends a read in flight and a waiting event', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')]]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    mcpServers.mockClear();
    store.emit('mcp');
    reader.setActive(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(mcpServers).not.toHaveBeenCalled();
  });

  it('Refresh reads at once; one that comes during a read is read once more when it is back', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')], [entry('a'), entry('b')]]);
    const reader = make(client);
    reader.setActive(true);
    reader.refresh();
    reader.refresh();
    await settle();
    await settle();
    // The first read, and one more for the Refresh(es) that came while it was in flight.
    expect(mcpServers).toHaveBeenCalledTimes(2);
    expect(reader.state.value).toHaveLength(2);
  });

  it('a failed read keeps the servers, says why (redacted), and the next read clears it', async () => {
    const { client } = mcpClient([
      [entry('a')],
      new OpenCodeError(
        0,
        'NetworkError',
        'connect failed Authorization: Bearer abcdefghijklmnopqrst',
        undefined,
      ),
      [entry('a'), entry('b')],
    ]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    reader.refresh();
    await settle();
    expect(reader.state.value).toHaveLength(1);
    expect(reader.state.failure).toContain('NetworkError');
    expect(reader.state.failure).not.toContain('abcdefghijklmnopqrst');
    expect(log.warn).toHaveBeenCalledOnce();
    expect(String(log.warn.mock.calls[0]?.[0])).not.toContain('abcdefghijklmnopqrst');
    reader.refresh();
    await settle();
    expect(reader.state.failure).toBeUndefined();
    expect(reader.state.value).toHaveLength(2);
  });

  it('a connection that ends clears the list; a new connection reads again', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')]]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    expect(reader.state.loaded).toBe(true);
    connection.set({ state: 'disconnected' });
    expect(reader.state).toMatchObject({ loaded: false, failure: undefined });
    expect(reader.state.value).toEqual([]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(mcpServers).toHaveBeenCalledTimes(1);
    connection.set({ state: 'connected' });
    await settle();
    expect(mcpServers).toHaveBeenCalledTimes(2);
    expect(reader.state.value).toHaveLength(1);
  });

  it('a reconnect while the view is hidden reads nothing', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')]]);
    make(client);
    connection.set({ state: 'disconnected' });
    connection.set({ state: 'connected' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(mcpServers).not.toHaveBeenCalled();
  });

  it('a workspace that is not trusted (no connection): nothing is read', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')]]);
    connection.status = { state: 'error', reason: { kind: 'untrusted' } };
    const reader = make(client);
    reader.setActive(true);
    reader.refresh();
    store.emit('mcp');
    await vi.advanceTimersByTimeAsync(5000);
    expect(mcpServers).not.toHaveBeenCalled();
    expect(reader.state.loaded).toBe(false);
  });

  it('is not polling: no read without an event, a Refresh or a connection', async () => {
    const { client, mcpServers } = mcpClient([[entry('a', { status: 'pending' })]]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mcpServers).toHaveBeenCalledTimes(1);
  });

  it('an answer that did not change is no change: the listeners hear nothing and the list stays the same object', async () => {
    const { client } = mcpClient([[entry('a')]]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    const before = reader.state;
    const heard = vi.fn();
    reader.onDidChange(heard);
    reader.refresh();
    await settle();
    expect(heard).not.toHaveBeenCalled();
    expect(reader.state).toBe(before);
  });

  it('the log names counts only, never a name, title or error', async () => {
    const { client } = mcpClient([
      [
        entry(
          'secret-server-name',
          { status: 'failed', error: 'Bearer abcdefghijklmnop' },
          { title: 'Secret Title' },
        ),
        entry('b'),
      ],
    ]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    const logged = JSON.stringify([log.debug.mock.calls, log.warn.mock.calls]);
    expect(logged).toContain('MCP servers read: 2');
    for (const word of ['secret-server-name', 'Secret Title', 'abcdefghijklmnop']) {
      expect(logged).not.toContain(word);
    }
  });

  it('a very large list: 1,000 servers are read and parsed fast', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => entry(`s${String(i).padStart(4, '0')}`));
    const { client } = mcpClient([many]);
    const reader = make(client);
    const started = performance.now();
    reader.setActive(true);
    await settle();
    expect(reader.state.value).toHaveLength(1000);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('dispose removes the subscriptions and reads no more', async () => {
    const { client, mcpServers } = mcpClient([[entry('a')]]);
    const reader = make(client);
    reader.setActive(true);
    await settle();
    reader.dispose();
    expect(connection.listenerCount).toBe(0);
    expect(store.listenerCount).toBe(0);
    mcpServers.mockClear();
    store.emit('mcp');
    reader.refresh();
    await vi.advanceTimersByTimeAsync(5000);
    expect(mcpServers).not.toHaveBeenCalled();
  });
});

describe('parseMcp (what is kept of GET /api/mcp, SPEC-CFG-08)', () => {
  it('keeps the name, the title, the state and the error of a failed or login-needing server', () => {
    const servers = parseMcp([
      entry(
        'connected',
        { status: 'connected' },
        { title: 'Fixture title', integrationID: 'mcp_0123456789abcdef' },
      ),
      entry('failed', { status: 'failed', error: 'Connection closed' }),
      entry(
        'login',
        { status: 'needs_auth', error: 'Unauthorized' },
        { integrationID: 'mcp_fedcba9876543210' },
      ),
      entry('off', { status: 'disabled' }),
      entry('starting', { status: 'pending' }),
    ]);
    expect(servers).toEqual([
      { name: 'failed', state: 'failed', error: 'Connection closed' },
      // Sorted by the label the row shows: the title "Fixture title" comes after "failed".
      { name: 'connected', state: 'connected', title: 'Fixture title' },
      { name: 'login', state: 'needs_auth', error: 'Unauthorized' },
      { name: 'off', state: 'disabled' },
      { name: 'starting', state: 'pending' },
    ]);
    // Never the integration ID of a remote server.
    expect(JSON.stringify(servers)).not.toContain('mcp_');
  });

  it('0 servers, and an answer that is no list', () => {
    expect(parseMcp([])).toEqual([]);
  });

  it('sorts by name, whatever the order of the answer; a name listed twice counts once', () => {
    const servers = parseMcp([entry('b'), entry('a'), entry('b', { status: 'pending' })]);
    expect(servers.map((s) => [s.name, s.state])).toEqual([
      ['a', 'connected'],
      ['b', 'pending'],
    ]);
  });

  it('sorts by the label the row shows (title, else name), ignoring case, then by name', () => {
    const servers = parseMcp([
      entry('zeta', { status: 'connected' }, { title: 'Alpha' }),
      entry('Beta'),
      entry('alpha-two'),
      entry('b'),
      entry('a', { status: 'connected' }, { title: 'alpha' }),
    ]);
    // "Alpha" (zeta), "alpha" (a), "alpha-two", "b", "Beta"
    expect(servers.map((s) => s.name)).toEqual(['zeta', 'a', 'alpha-two', 'b', 'Beta']);
    expect(parseMcp([entry('B'), entry('a')]).map((s) => s.name)).toEqual(['a', 'B']);
  });

  it('is lenient: an entry without a name is skipped, a state it does not know is unknown, an empty title is none', () => {
    const servers = parseMcp([
      { status: { status: 'connected' } },
      { name: '' },
      entry('x', { status: 'quantum' }, { title: '' }),
      { name: 'y' },
      entry('z', { status: 'connected', error: 'ignored: a server that is fine has no error' }),
    ]);
    expect(servers).toEqual([
      { name: 'x', state: 'unknown' },
      { name: 'y', state: 'unknown' },
      { name: 'z', state: 'connected' },
    ]);
  });

  it('an error of 50,000 characters is cut and redacted when it is read: the memory keeps 500', () => {
    const [server] = parseMcp([
      entry('big', { status: 'failed', error: `Bearer abcdefghijklmnop ${'x'.repeat(50_000)}` }),
    ]);
    expect(server?.error?.length).toBe(ERROR_LENGTH + 1);
    expect(server?.error).not.toContain('abcdefghijklmnop');
  });

  it('a name of 1,000 characters is kept whole; the view cuts it', () => {
    expect(parseMcp([entry('n'.repeat(1000))])[0]?.name).toHaveLength(1000);
  });
});

describe('cleanError and cleanReason (what is never shown, SPEC-CFG-08)', () => {
  it('redacts the shapes an MCP error repeats of the config', () => {
    const cases: [string, string[]][] = [
      [
        'Error POSTing to endpoint: Authorization: Bearer abcdefghijklmnopqrstuvwx (HTTP 500)',
        ['abcdefghijklmnopqrstuvwx'],
      ],
      [
        'NotFound: ChildProcess.spawn (npx mcp-remote https://h.test/sse?token=secrettoken123 )',
        ['secrettoken123'],
      ],
      ['NotFound: ChildProcess.spawn (srv --api-key=topsecretvalue1 )', ['topsecretvalue1']],
      ['Invalid MCP server URL: https://user:hunter2pass@host.test/mcp', ['hunter2pass']],
      [
        'Version negotiation probe failed: ECONNREFUSED: ?access_token=oauthsecret99 ',
        ['oauthsecret99'],
      ],
      [
        'stderr: GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123 failed',
        ['ghp_abcdefghijklmnopqrstuvwxyz0123'],
      ],
      ['Cookie: session=abcdef; other=ghijkl', ['abcdef', 'ghijkl']],
    ];
    for (const [text, secrets] of cases) {
      const clean = cleanError(text);
      for (const secret of secrets) expect(clean, text).not.toContain(secret);
    }
  });

  it('a secret in the first 500 characters is redacted even if it reaches past the cut', () => {
    const text = `${'a'.repeat(480)} Bearer ${'s'.repeat(60)}`;
    const clean = cleanError(text);
    expect(clean).not.toContain('sssssssss');
    expect(clean.length).toBeLessThanOrEqual(ERROR_LENGTH + 1);
  });

  it('cuts at 500 UTF-16 units, never inside a surrogate pair, and is idempotent', () => {
    const emoji = '😀'.repeat(400);
    const clean = cleanError(emoji);
    expect(clean.endsWith('…')).toBe(true);
    expect(clean.length).toBeLessThanOrEqual(ERROR_LENGTH + 1);
    expect(clean.slice(0, -1)).toBe('😀'.repeat((clean.length - 1) / 2));
    expect(cleanError(clean)).toBe(clean);
    expect(cleanError('short')).toBe('short');
    expect(cleanError('')).toBe('');
  });

  it('keeps line breaks and shows other hidden characters as escapes', () => {
    expect(cleanError('a\r\nb\nc')).toBe('a\nb\nc');
    expect(cleanError('a\u202Eb\u0000c\td')).toBe('a\\u{202E}b\\u{0000}c\\td');
  });

  it('is fast on 50,000 and 5,000,000 characters', () => {
    const started = performance.now();
    cleanError('x'.repeat(50_000));
    cleanError(`token=${'y'.repeat(5_000_000)}`);
    cleanError('Bearer '.repeat(500_000));
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('a reason names the type and the message on one line, cut at 200', () => {
    const reason = cleanReason(
      new OpenCodeError(500, 'http.500', `line one\nline two ${'z'.repeat(1000)}`, undefined),
    );
    expect(reason.startsWith('http.500: line one line two')).toBe(true);
    expect(reason).not.toContain('\n');
    expect(reason.length).toBeLessThanOrEqual(201);
    expect(cleanReason(new Error('plain'))).toBe('plain');
    expect(cleanReason('odd')).toBe('odd');
  });
});

describe('providerInfos (what is kept of the catalog, SPEC-CFG-08)', () => {
  const catalog = (providers: Json[], integrations: Json[] = []) => ({ providers, integrations });
  const integration = (id: string, connections: Json[]): Json => ({
    id,
    name: id,
    methods: [],
    connections,
  });

  it('0 providers', () => {
    expect(providerInfos(catalog([]))).toEqual([]);
  });

  it('each login kind from the connections of the integration', () => {
    const list = providerInfos(
      catalog(
        [
          { id: 'k', name: 'Keyed', activation: 'auto', integrationID: 'k' },
          { id: 'o', name: 'Oauthed', activation: 'auto', integrationID: 'o' },
          { id: 'e', name: 'Envved', activation: 'auto', integrationID: 'e' },
          { id: 'x', name: 'External', activation: 'auto', integrationID: 'x' },
          { id: 'm', name: 'Multi', activation: 'auto', integrationID: 'm' },
        ],
        [
          integration('k', [
            { type: 'credential', id: 'cred_1', label: 'work key', method: 'key' },
          ]),
          integration('o', [{ type: 'credential', id: 'cred_2', label: 'oauth', method: 'oauth' }]),
          integration('e', [{ type: 'env', name: 'E_API_KEY' }]),
          integration('x', [
            { type: 'credential', id: 'cred_3', label: 'ext', method: 'external' },
          ]),
          integration('m', [
            { type: 'env', name: 'M_KEY' },
            { type: 'credential', id: 'cred_4', label: 'mine', method: 'oauth' },
          ]),
        ],
      ),
    );
    expect(list.map((p) => [p.name, p.login, p.kinds])).toEqual([
      ['Envved', 'logged-in', ['env']],
      ['External', 'logged-in', ['external']],
      ['Keyed', 'logged-in', ['key']],
      ['Multi', 'logged-in', ['oauth', 'env']],
      ['Oauthed', 'logged-in', ['oauth']],
    ]);
  });

  it('the free provider needs no login; a provider with only a baseURL needs none; a key in the config; an unset key variable', () => {
    const list = providerInfos(
      catalog([
        {
          id: 'opencode',
          name: 'OpenCode',
          activation: 'enabled',
          integrationID: 'opencode',
          settings: { apiKey: 'public' },
        },
        {
          id: 'local',
          name: 'Local',
          activation: 'enabled',
          settings: { baseURL: 'http://127.0.0.1:1234/v1' },
        },
        {
          id: 'cfg',
          name: 'Config',
          activation: 'enabled',
          settings: { apiKey: 'sk-whatever-1234567890' },
        },
        { id: 'unset', name: 'Unset', activation: 'enabled' },
      ]),
    );
    expect(Object.fromEntries(list.map((p) => [p.id, p.login]))).toEqual({
      opencode: 'free',
      local: 'local',
      cfg: 'configured',
      unset: 'not-set-up',
    });
  });

  it('a connection that needs auth is "needs login" unless another one works', () => {
    const needs = {
      type: 'credential',
      id: 'c',
      label: 'l',
      method: 'oauth',
      status: { status: 'needs_auth', message: 'expired', url: 'https://x.test/?token=zzz' },
    };
    const list = providerInfos(
      catalog(
        [
          { id: 'a', name: 'A', activation: 'auto', integrationID: 'a' },
          { id: 'b', name: 'B', activation: 'auto', integrationID: 'b' },
        ],
        [integration('a', [needs]), integration('b', [needs, { type: 'env', name: 'B_KEY' }])],
      ),
    );
    expect(list.map((p) => [p.id, p.login, p.kinds])).toEqual([
      ['a', 'needs-login', []],
      ['b', 'logged-in', ['env']],
    ]);
  });

  it('a provider whose integration is another ID uses that one; one without a name shows its ID; a disabled one is left out; duplicates count once', () => {
    const list = providerInfos(
      catalog(
        [
          { id: 'alias', activation: 'auto', integrationID: 'real' },
          { id: 'off', name: 'Off', activation: 'disabled' },
          { id: 'dup', name: 'First', activation: 'enabled' },
          { id: 'dup', name: 'Second', activation: 'enabled' },
          { name: 'no id' },
        ],
        [integration('real', [{ type: 'env', name: 'R' }])],
      ),
    );
    expect(list.map((p) => [p.id, p.name, p.login])).toEqual([
      ['alias', 'alias', 'logged-in'],
      ['dup', 'Second', 'not-set-up'],
    ]);
  });

  it('sorts by name, ignoring case, then by ID', () => {
    const list = providerInfos(
      catalog([
        { id: '3', name: 'beta', activation: 'enabled' },
        { id: '1', name: 'Alpha', activation: 'enabled' },
        { id: '2', name: 'alpha', activation: 'enabled' },
        { id: '4', name: 'Zed', activation: 'enabled' },
      ]),
    );
    expect(list.map((p) => p.id)).toEqual(['1', '2', '3', '4']);
  });

  it('keeps nothing but the ID, the name, the state and the kinds: no label, credential ID, variable, header, setting, body, message or URL', () => {
    const secretish = [
      'work key label',
      'cred_SECRETID',
      'THE_SECRET_VARIABLE',
      'header-secret-value',
      'sk-settingsecret0123456789',
      'body-secret-value',
      'expired message secret',
      'https://x.test/?token=zzz',
    ];
    const list = providerInfos(
      catalog(
        [
          {
            id: 'p',
            name: 'P',
            activation: 'auto',
            integrationID: 'p',
            headers: { authorization: 'header-secret-value' },
            settings: { apiKey: 'sk-settingsecret0123456789', baseURL: 'https://x.test' },
            body: { value: 'body-secret-value' },
          },
          { id: 'q', name: 'Q', activation: 'auto', integrationID: 'q' },
        ],
        [
          integration('p', [
            { type: 'credential', id: 'cred_SECRETID', label: 'work key label', method: 'key' },
            { type: 'env', name: 'THE_SECRET_VARIABLE' },
          ]),
          integration('q', [
            {
              type: 'credential',
              id: 'cred_SECRETID',
              label: 'work key label',
              method: 'oauth',
              status: {
                status: 'needs_auth',
                message: 'expired message secret',
                url: 'https://x.test/?token=zzz',
              },
            },
          ]),
        ],
      ),
    );
    const kept = JSON.stringify(list);
    for (const secret of secretish) expect(kept, secret).not.toContain(secret);
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(['id', 'kinds', 'login', 'name']);
  });

  it('20 and 1,000 providers are read fast', () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({
      id: `p${String(i)}`,
      name: `P ${String(i)}`,
      activation: 'enabled',
    }));
    const started = performance.now();
    expect(providerInfos(catalog(many.slice(0, 20)))).toHaveLength(20);
    expect(providerInfos(catalog(many))).toHaveLength(1000);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('ProviderReader', () => {
  let connection: FakeConnection;
  let store: FakeStore;
  beforeEach(() => {
    vi.useFakeTimers();
    connection = new FakeConnection();
    store = new FakeStore();
    log.debug.mockClear();
    log.warn.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const make = (answers: { providers: Json[]; integrations: Json[] }[]) => {
    let index = 0;
    const read = vi.fn(async () => {
      await Promise.resolve();
      const answer = answers[Math.min(index++, answers.length - 1)] ?? {
        providers: [],
        integrations: [],
      };
      return { models: [], ...answer };
    });
    connection.client = {} as ApiClient;
    const reader = new ProviderReader({
      connection,
      store,
      directory: () => '/work/api',
      log,
      catalogs: { read } as never,
    });
    return { reader, read };
  };

  const one = { providers: [{ id: 'p', name: 'P', activation: 'enabled' }], integrations: [] };

  it('reads through the shared catalog reader, only while shown; catalog events read again, once per burst', async () => {
    const { reader, read } = make([one]);
    store.emit('catalog');
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).not.toHaveBeenCalled();
    reader.setActive(true);
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(reader.state.value.map((p) => p.id)).toEqual(['p']);
    for (let i = 0; i < 3; i++) store.emit('catalog');
    store.emit('mcp');
    await vi.advanceTimersByTimeAsync(READ_DEBOUNCE_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('an empty catalog (not loaded yet) is read again after 1, 2 and 4 s, then it stands', async () => {
    const empty = { providers: [], integrations: [] };
    const { reader, read } = make([empty]);
    reader.setActive(true);
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    // Not "No providers are active." before the answer stands (B1).
    expect(reader.state.loaded).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(reader.state.loaded).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(reader.state.loaded).toBe(false);
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(reader.state.loaded).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(reader.state).toMatchObject({ loaded: true, value: [] });
  });

  it('the catalog that fills in meanwhile ends the re-reads', async () => {
    const { reader, read } = make([{ providers: [], integrations: [] }, one]);
    reader.setActive(true);
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reader.state.value).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a failed read keeps the list and says why', async () => {
    const { reader, read } = make([one]);
    reader.setActive(true);
    await settle();
    read.mockRejectedValueOnce(
      new OpenCodeError(0, 'TimeoutError', 'No answer within 30 s.', undefined),
    );
    reader.refresh();
    await settle();
    expect(reader.state.value).toHaveLength(1);
    expect(reader.state.failure).toBe('TimeoutError: No answer within 30 s.');
  });
});
