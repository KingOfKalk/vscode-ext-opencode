// SPEC-API-02, -04, -05 and the 401 rule of SPEC-API-01: the connection against a fake instance
// source and a fake OpenCode (`fetch`), with fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connection, type ConnectionStatus, type InstanceSource } from '../../src/api/connection';
import type { Json } from '../../src/api/json';
import type { InstanceFailure, InstanceState, StateChange } from '../../src/instance/manager';
import type { RunningInstance } from '../../src/instance/process';
import { Logger } from '../../src/log/logger';
import type { AssistantMessage } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';

class FakeSource implements InstanceSource {
  state: InstanceState = 'idle';
  instance: RunningInstance | undefined;
  failure: InstanceFailure | undefined;
  private readonly listeners = new Set<(change: StateChange) => void>();

  onDidChangeState(listener: (change: StateChange) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  set(state: InstanceState, instance?: RunningInstance, failure?: InstanceFailure): void {
    this.state = state;
    this.instance = state === 'running' ? instance : undefined;
    this.failure = failure;
    for (const listener of [...this.listeners]) listener({ state });
  }
}

const instanceAt = (port: number): RunningInstance =>
  ({
    url: `http://127.0.0.1:${String(port)}`,
    password: `password-${String(port)}`,
    authorization: `Basic cGFzc3dvcmQtJHtwb3J0fQ${String(port)}`,
    version: '2.4.2',
  }) as RunningInstance;

/** One open event stream of the fake. */
class FakeStream {
  readonly stream: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private closed = false;
  constructor(readonly origin: string) {
    this.stream = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
      cancel: () => {
        this.closed = true;
      },
    });
  }
  send(text: string): void {
    if (!this.closed) this.controller.enqueue(new TextEncoder().encode(text));
  }
  event(type: string, data: Json, id = `evt_${type}_${String(Math.random())}`): void {
    this.send(`data: ${JSON.stringify({ id, type, created: Date.now(), data })}\n\n`);
  }
  end(): void {
    if (!this.closed) this.controller.close();
    this.closed = true;
  }
}

/** A fake OpenCode: the routes the connection calls, and switches for what goes wrong. */
class FakeServer {
  sessions: Json[] = [];
  active: Json = {};
  permissions: Json[] = [];
  forms: Json[] = [];
  histories = new Map<string, Json[]>();
  streams: FakeStream[] = [];
  requests: string[] = [];
  bodies: string[] = [];
  /** Origins that answer 401. */
  unauthorized = new Set<string>();
  /** Origins that do not accept connections. */
  down = new Set<string>();
  /** Snapshot calls wait for this. */
  gate: Promise<void> | undefined;
  /** The next snapshot calls fail with a 500 this many times. */
  failSnapshots = 0;

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    this.requests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (typeof init?.body === 'string') this.bodies.push(init.body);
    if (this.down.has(url.origin)) throw new TypeError('fetch failed');
    if (this.unauthorized.has(url.origin)) {
      return reply(401, { _tag: 'UnauthorizedError', message: 'Unauthorized' });
    }
    if (url.pathname === '/api/event') {
      const stream = new FakeStream(url.origin);
      this.streams.push(stream);
      return new Response(stream.stream, { status: 200 });
    }
    await this.gate;
    if (this.failSnapshots > 0 && url.pathname === '/api/session') {
      this.failSnapshots--;
      return reply(500, { message: 'broken' });
    }
    const history = /^\/api\/session\/([^/]+)\/(message|inbox)$/.exec(url.pathname);
    if (history) {
      const id = history[1] ?? '';
      if (id === 'ses_deleted')
        return reply(404, { _tag: 'SessionNotFoundError', message: 'gone' });
      return reply(200, { data: history[2] === 'message' ? (this.histories.get(id) ?? []) : [] });
    }
    switch (url.pathname) {
      case '/api/session':
        return reply(200, { data: this.sessions, cursor: { next: null } });
      case '/api/session/active':
        return reply(200, { data: this.active });
      case '/api/permission/request':
        return reply(200, { data: this.permissions });
      case '/api/form':
        return reply(200, { data: this.forms });
      case '/api/session/ses_1/prompt':
        return reply(200, { data: { id: 'msg_1', type: 'user' } });
      default:
        return reply(404, { message: 'no such route' });
    }
  };

  get stream(): FakeStream {
    const stream = this.streams.at(-1);
    if (!stream) throw new Error('no stream open');
    return stream;
  }

  count(request: string): number {
    return this.requests.filter((entry) => entry === request).length;
  }
}

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const session = (id: string, extra: Json = {}): Json => ({
  id,
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  location: { directory: '/work' },
  ...extra,
});

let source: FakeSource;
let server: FakeServer;
let store: SessionStore;
let connection: Connection;
let states: ConnectionStatus[];
let lines: string[];
const logger = new Logger({
  trace: (m) => lines.push(`trace ${m}`),
  debug: (m) => lines.push(`debug ${m}`),
  info: (m) => lines.push(`info ${m}`),
  warn: (m) => lines.push(`warn ${m}`),
  error: (m) => lines.push(`error ${m}`),
});

const settle = async () => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
};

const A = instanceAt(4001);
const B = instanceAt(4002);

function start(): void {
  connection = new Connection({ source, store, log: logger, fetch: server.fetch });
  connection.onDidChangeState((status) => states.push(status));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  lines = [];
  states = [];
  source = new FakeSource();
  server = new FakeServer();
  store = new SessionStore(logger);
});

afterEach(() => {
  connection.dispose();
  vi.useRealTimers();
});

describe('following the instance (SPEC-API-04)', () => {
  it('is disconnected before an instance exists, connecting while it starts, connected after the resync', async () => {
    start();
    expect(connection.status).toEqual({ state: 'disconnected' });
    source.set('checking');
    expect(connection.state).toBe('connecting');
    source.set('starting');
    server.sessions = [session('ses_1', { title: 'One' })];
    source.set('running', A);
    expect(connection.state).toBe('connecting');
    await settle();
    expect(connection.status).toEqual({ state: 'connected', version: '2.4.2' });
    expect(store.session('ses_1')?.title).toBe('One');
    expect(states.map((status) => status.state)).toEqual(['connecting', 'connecting', 'connected']);
  });

  it('shows error for an untrusted workspace and a failed instance, with the reason', () => {
    start();
    source.set('untrusted');
    expect(connection.status).toEqual({ state: 'error', reason: { kind: 'untrusted' } });
    source.set('idle');
    expect(connection.state).toBe('disconnected');
    const failure: InstanceFailure = { kind: 'notFound', configured: '' };
    source.set('failed', undefined, failure);
    expect(connection.status).toEqual({ state: 'error', reason: { kind: 'failed', failure } });
    source.set('stopped');
    expect(connection.state).toBe('disconnected');
  });

  it('starts in the state of an instance that already runs', async () => {
    source.set('running', A);
    start();
    await settle();
    expect(connection.state).toBe('connected');
  });
});

describe('the resync (SPEC-API-05)', () => {
  it('opens the stream first and buffers its events until the snapshot is in, then replays them', async () => {
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    server.sessions = [session('ses_1', { title: 'Old title' })];
    start();
    source.set('running', A);
    await settle();
    expect(server.requests[0]).toBe('GET /api/event');
    expect(connection.state).toBe('connecting');
    // Events during the snapshot fetch: a rename and a new session.
    server.stream.event('session.renamed', { sessionID: 'ses_1', title: 'New title' });
    server.stream.event('session.created', {
      sessionID: 'ses_2',
      location: { directory: '/work' },
    });
    await settle();
    expect(store.sessions()).toEqual([]);
    release();
    await settle();
    expect(store.session('ses_1')?.title).toBe('New title');
    expect(store.session('ses_2')).toBeDefined();
    expect(connection.state).toBe('connected');
    // From now on events are reduced at once.
    server.stream.event('session.renamed', { sessionID: 'ses_1', title: 'Live title' });
    await settle();
    expect(store.session('ses_1')?.title).toBe('Live title');
    // All four snapshot calls ran, and none for a history nobody asked for.
    for (const route of [
      'GET /api/session',
      'GET /api/session/active',
      'GET /api/permission/request',
      'GET /api/form',
    ]) {
      expect(server.count(route), route).toBe(1);
    }
    expect(server.requests.filter((request) => request.endsWith('/message'))).toEqual([]);
  });

  it('fetches messages and inbox of the sessions with an open chat editor, and skips a deleted one', async () => {
    server.sessions = [session('ses_1'), session('ses_2')];
    server.histories.set('ses_1', [
      { id: 'msg_u', type: 'user', text: 'Question', time: { created: 5 } },
    ]);
    store.registerOpenSessions(() => ['ses_1', 'ses_deleted']);
    start();
    source.set('running', A);
    await settle();
    expect(connection.state).toBe('connected');
    expect(server.requests).toContain('GET /api/session/ses_1/message');
    expect(server.requests).toContain('GET /api/session/ses_1/inbox');
    expect(store.messages('ses_1')).toMatchObject([{ kind: 'user', text: 'Question' }]);
    expect(store.messages('ses_2')).toEqual([]);
  });

  it('withdraws a permission request that was answered elsewhere during the disconnect (AC-2)', async () => {
    server.sessions = [session('ses_1')];
    server.permissions = [{ id: 'per_1', sessionID: 'ses_1', action: 'read', resources: [] }];
    start();
    source.set('running', A);
    await settle();
    expect(store.permissions().map((p) => p.id)).toEqual(['per_1']);
    server.stream.end();
    server.permissions = [];
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(store.permissions()).toEqual([]);
    expect(connection.state).toBe('connected');
  });

  it('shows the final answer of a turn that ended during the disconnect (AC-3), and keeps the client state', async () => {
    server.sessions = [session('ses_1')];
    store.registerOpenSessions(() => ['ses_1']);
    start();
    source.set('running', A);
    await settle();
    store.setFlag('ses_1', 'unattended', true);
    const live = server.stream;
    live.event('session.execution.started', { sessionID: 'ses_1' });
    live.event('session.step.started', {
      sessionID: 'ses_1',
      assistantMessageID: 'msg_a',
      started: 5,
    });
    live.event('session.text.delta', {
      sessionID: 'ses_1',
      assistantMessageID: 'msg_a',
      ordinal: 0,
      delta: 'Half',
    });
    await settle();
    expect(store.serverStatus('ses_1')).toBe('busy');
    live.end();
    await settle();
    expect(connection.state).toBe('connecting');
    // The turn finishes while the stream is down.
    server.sessions = [session('ses_1', { outcome: 'succeeded' })];
    server.histories.set('ses_1', [
      {
        id: 'msg_a',
        type: 'assistant',
        time: { created: 5, completed: 9 },
        content: [{ type: 'text', text: 'Half and the rest.' }],
        finish: 'stop',
      },
    ]);
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(connection.state).toBe('connected');
    expect(store.serverStatus('ses_1')).toBe('idle');
    expect((store.messages('ses_1')[0] as AssistantMessage).parts).toMatchObject([
      { text: 'Half and the rest.', state: 'done' },
    ]);
    expect(store.hasFlag('ses_1', 'unattended')).toBe(true);
  });

  it('fetches the history of a session again when a delivered message was never seen enqueued', async () => {
    server.sessions = [session('ses_1')];
    store.registerOpenSessions(() => ['ses_1']);
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    start();
    source.set('running', A);
    await settle();
    server.stream.event('session.inbox.delivered', { sessionID: 'ses_1', inboxID: 'msg_u' });
    server.histories.set('ses_1', [
      { id: 'msg_u', type: 'user', text: 'Hi', time: { created: 5 } },
    ]);
    release();
    await settle();
    expect(server.count('GET /api/session/ses_1/message')).toBe(2);
    expect(store.messages('ses_1')).toMatchObject([{ id: 'msg_u', text: 'Hi' }]);
  });

  it('retries the connection, with the back-off, when the snapshot fails', async () => {
    server.sessions = [session('ses_1')];
    // The client tries a GET twice, 1 s apart; both fail.
    server.failSnapshots = 2;
    start();
    source.set('running', A);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(connection.state).toBe('connecting');
    expect(lines.some((line) => line.startsWith('warn The resync failed'))).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(connection.state).toBe('connected');
    expect(server.streams).toHaveLength(2);
  });
});

describe('connection loss (SPEC-API-04)', () => {
  it('AC-1: shows connecting at once, and disconnected after 30 s of failing reconnects', async () => {
    server.sessions = [session('ses_1')];
    start();
    source.set('running', A);
    await settle();
    expect(connection.state).toBe('connected');
    server.down.add(A.url);
    server.stream.end();
    await settle();
    expect(connection.state).toBe('connecting');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(connection.state).toBe('connecting');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connection.state).toBe('disconnected');
    // The content stays, and the attempts go on in the background every 8 s.
    expect(store.session('ses_1')).toBeDefined();
    const attempts = server.count('GET /api/event');
    await vi.advanceTimersByTimeAsync(8_000);
    expect(server.count('GET /api/event')).toBe(attempts + 1);
    expect(connection.state).toBe('disconnected');
    // A background attempt that works brings the connection back.
    server.down.clear();
    await vi.advanceTimersByTimeAsync(8_000);
    await settle();
    expect(connection.state).toBe('connected');
  });

  it('AC-2: Retry makes an attempt at once, and the state becomes connected after the resync', async () => {
    start();
    source.set('running', A);
    await settle();
    server.down.add(A.url);
    server.stream.end();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(connection.state).toBe('disconnected');
    server.down.clear();
    const attempts = server.count('GET /api/event');
    connection.retry();
    expect(connection.state).toBe('connecting');
    await settle();
    expect(server.count('GET /api/event')).toBe(attempts + 1);
    expect(connection.state).toBe('connected');
  });

  it('reconnects and resyncs when no data arrives for 45 s (SPEC-API-02 AC-1)', async () => {
    server.sessions = [session('ses_1')];
    start();
    source.set('running', A);
    await settle();
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      server.stream.send(': heartbeat\n\n');
    }
    await settle();
    expect(server.streams).toHaveLength(1);
    expect(connection.state).toBe('connected');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(connection.state).toBe('connecting');
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(server.streams).toHaveLength(2);
    expect(server.count('GET /api/session')).toBe(2);
    expect(connection.state).toBe('connected');
  });

  it('shows a rename by a second client within 1 s (SPEC-API-02 AC-2, as far as the stream goes)', async () => {
    server.sessions = [session('ses_1', { title: 'Old' })];
    start();
    source.set('running', A);
    await settle();
    server.stream.event('session.renamed', { sessionID: 'ses_1', title: 'By the TUI' });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.session('ses_1')?.title).toBe('By the TUI');
  });
});

describe('an instance that ends and a new one (SPEC-INST-06 AC-1, SPEC-SES-03 AC-2)', () => {
  it('shows connecting when the instance exits, keeps the half answer incomplete, and connects to the next instance', async () => {
    server.sessions = [session('ses_1', { title: 'Keep me' })];
    store.registerOpenSessions(() => ['ses_1']);
    start();
    source.set('running', A);
    await settle();
    server.stream.event('session.execution.started', { sessionID: 'ses_1' });
    server.stream.event('session.step.started', {
      sessionID: 'ses_1',
      assistantMessageID: 'msg_a',
      started: 5,
    });
    server.stream.event('session.text.delta', {
      sessionID: 'ses_1',
      assistantMessageID: 'msg_a',
      ordinal: 0,
      delta: 'Half answer',
    });
    await settle();
    source.set('restarting');
    expect(connection.state).toBe('connecting');
    expect(store.serverStatus('ses_1')).toBe('idle');
    const half = store.messages('ses_1')[0] as AssistantMessage;
    expect(half).toMatchObject({
      incomplete: true,
      parts: [{ text: 'Half answer', state: 'incomplete' }],
    });
    expect(server.streams[0]?.origin).toBe(A.url);
    server.histories.set('ses_1', [
      {
        id: 'msg_a',
        type: 'assistant',
        time: { created: 5 },
        content: [{ type: 'text', text: '' }],
      },
    ]);
    source.set('running', B);
    await settle();
    expect(connection.state).toBe('connected');
    expect(server.streams.at(-1)?.origin).toBe(B.url);
    expect(store.session('ses_1')?.title).toBe('Keep me');
    expect(store.messages('ses_1')[0]).toMatchObject({
      incomplete: true,
      parts: [{ text: 'Half answer', state: 'incomplete' }],
    });
  });

  it('does not talk to the old instance any more after it ended', async () => {
    start();
    source.set('running', A);
    await settle();
    const client = connection.client;
    source.set('restarting');
    expect(connection.client).toBeUndefined();
    await expect(client?.info()).rejects.toMatchObject({ type: 'AbortError' });
  });
});

describe('401: the instance was replaced (SPEC-API-01)', () => {
  it('follows the instance manager to the new instance and resyncs', async () => {
    server.sessions = [session('ses_1')];
    start();
    source.set('running', A);
    await settle();
    // The manager started a new instance; its state change has not reached us, the old one answers 401.
    server.unauthorized.add(A.url);
    source.instance = B;
    server.stream.end();
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(connection.client).toBeDefined();
    expect(server.streams.at(-1)?.origin).toBe(B.url);
    expect(connection.state).toBe('connected');
  });
});

describe('logging (SPEC-PLAT-04)', () => {
  it('logs no prompt text, password or credentials, whatever the log level', async () => {
    server.sessions = [session('ses_1')];
    logger.addSecret(A.password);
    start();
    source.set('running', A);
    await settle();
    server.stream.event('session.inbox.enqueued', {
      sessionID: 'ses_1',
      inboxID: 'i1',
      item: { type: 'user', payload: { text: 'secret plan' }, delivery: 'steer' },
    });
    await connection.client?.prompt('ses_1', { text: 'secret plan' });
    await settle();
    expect(server.bodies).toEqual([JSON.stringify({ text: 'secret plan' })]);
    const text = lines.join('\n');
    expect(text).toContain('debug POST /api/session/ses_1/prompt 200');
    expect(text).toContain('trace event session.inbox.enqueued');
    expect(text).not.toContain('secret plan');
    expect(text).not.toContain(A.password);
    expect(text).not.toContain('Basic');
  });
});
