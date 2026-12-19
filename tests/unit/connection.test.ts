// SPEC-API-02, -04, -05 and the 401 rule of SPEC-API-01: the connection against a fake instance
// source and a fake OpenCode (`fetch`), with fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connection, type ConnectionStatus, type InstanceSource } from '../../src/api/connection';
import type { Json } from '../../src/api/json';
import type { InstanceFailure, InstanceState, StateChange } from '../../src/instance/manager';
import type { RunningInstance } from '../../src/instance/process';
import { Logger } from '../../src/log/logger';
import { type FileNow, isClean, RevertPlanner } from '../../src/review/revert';
import { SaveRecorder } from '../../src/review/saves';
import type { AssistantMessage } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';

class FakeSource implements InstanceSource {
  state: InstanceState = 'idle';
  instance: RunningInstance | undefined;
  failure: InstanceFailure | undefined;
  private readonly listeners = new Set<(change: StateChange) => void>();
  readonly credentialsRejected = vi.fn<() => void>();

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
  /** SPEC-API-10: the `cursor.next` of the latest page of a session, and the pages it points to. */
  nextCursors = new Map<string, string>();
  olderPages = new Map<string, Json[]>();
  streams: FakeStream[] = [];
  requests: string[] = [];
  bodies: string[] = [];
  /** Origins that answer 401. */
  unauthorized = new Set<string>();
  /** Origins that do not accept connections. */
  down = new Set<string>();
  /** History calls (messages, inbox) wait for this too. */
  historyGate: Promise<void> | undefined;
  /** Snapshot calls wait for this. */
  gate: Promise<void> | undefined;
  /** The next snapshot calls fail with a 500 this many times. */
  failSnapshots = 0;
  /** The snapshot routes answer this status (an error without a retry, e.g. 404) while it is set. */
  snapshotStatus: number | undefined;
  /** Every route but the event stream answers 401. */
  rejectCalls = false;
  /** The history routes answer 500 while it is set. */
  failHistories = false;
  /** The history routes answer 500 from the call after this many history calls on. */
  failHistoriesAfter: number | undefined;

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
      // OpenCode sends this first on every connection.
      stream.event('server.connected', {});
      return new Response(stream.stream, { status: 200 });
    }
    // The answer is what the server knows when the request arrives; the gate only delays it.
    const response = this.answer(url);
    await this.gate;
    if (/^\/api\/session\/[^/]+\/(message|inbox)$/.test(url.pathname)) await this.historyGate;
    return response;
  };

  private answer(url: URL): Response {
    if (this.rejectCalls) {
      return reply(401, { _tag: 'UnauthorizedError', message: 'Unauthorized' });
    }
    if (this.snapshotStatus !== undefined && url.pathname === '/api/session') {
      return reply(this.snapshotStatus, { message: 'broken for good' });
    }
    if (this.failSnapshots > 0 && url.pathname === '/api/session') {
      this.failSnapshots--;
      return reply(500, { message: 'broken' });
    }
    const history = /^\/api\/session\/([^/]+)\/(message|inbox)$/.exec(url.pathname);
    if (history) {
      const id = history[1] ?? '';
      const calls = this.requests.filter((request) => request.endsWith('/message')).length;
      const tooMany = this.failHistoriesAfter !== undefined && calls > this.failHistoriesAfter;
      if (this.failHistories || tooMany) return reply(500, { message: 'history broken' });
      if (id === 'ses_deleted')
        return reply(404, { _tag: 'SessionNotFoundError', message: 'gone' });
      if (history[2] !== 'message') return reply(200, { data: [] });
      const cursor = url.searchParams.get('cursor');
      if (cursor !== null) return reply(200, { data: this.olderPages.get(cursor) ?? [] });
      const next = this.nextCursors.get(id);
      return reply(200, { data: this.histories.get(id) ?? [], cursor: { next: next ?? null } });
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
  }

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

  it('a permission request asked while the resync runs is not live, one asked after it is (#368)', async () => {
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    server.sessions = [session('ses_1')];
    // The snapshot lists per_listed; per_buffered came after that list was read.
    server.permissions = [{ id: 'per_listed', sessionID: 'ses_1', action: 'edit', resources: [] }];
    start();
    source.set('running', A);
    await settle();
    for (const id of ['per_listed', 'per_buffered']) {
      server.stream.event('permission.asked', {
        id,
        sessionID: 'ses_1',
        action: 'edit',
        resources: [],
      });
    }
    release();
    await settle();
    expect(store.permissions().map((request) => request.id)).toEqual([
      'per_listed',
      'per_buffered',
    ]);
    expect(store.permissionLive('per_listed')).toBe(false);
    expect(store.permissionLive('per_buffered')).toBe(false);
    server.stream.event('permission.asked', {
      id: 'per_after',
      sessionID: 'ses_1',
      action: 'edit',
      resources: [],
    });
    await settle();
    expect(store.permissionLive('per_after')).toBe(true);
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

  it('loads older pages of an open session on request, oldest first in the store (SPEC-API-10)', async () => {
    server.sessions = [session('ses_1')];
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `msg_${String(from - index).padStart(3, '0')}`,
        type: 'user',
        text: 'x',
        time: { created: from - index },
      }));
    server.histories.set('ses_1', page(200, 50));
    server.olderPages.set('cursor-1', page(150, 20));
    server.nextCursors.set('ses_1', 'cursor-1');
    store.registerOpenSessions(() => ['ses_1']);
    start();
    source.set('running', A);
    await settle();
    expect(store.olderCursor('ses_1')).toBe('cursor-1');
    await connection.loadOlder('ses_1');
    const ids = store.messages('ses_1').map((message) => message.id);
    expect(ids).toHaveLength(70);
    expect(ids[0]).toBe('msg_131');
    expect(ids.at(-1)).toBe('msg_200');
    expect(server.requests.filter((request) => request.endsWith('/message'))).toHaveLength(2);
    // The last page was not full: nothing older, and nothing more to ask.
    expect(store.olderCursor('ses_1')).toBeUndefined();
    await connection.loadOlder('ses_1');
    expect(server.requests.filter((request) => request.endsWith('/message'))).toHaveLength(2);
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
  // SPEC-API-04 AC-1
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

  // SPEC-API-04 AC-2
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

/** Opens `A` and waits until the connection is connected; a chat editor has `ses_1` open. */
async function connected(sessions: Json[] = [session('ses_1')]): Promise<void> {
  server.sessions = sessions;
  start();
  source.set('running', A);
  await settle();
  expect(connection.state).toBe('connected');
}

const ASSISTANT = (text: string, extra: Json = {}): Json => ({
  id: 'msg_a',
  type: 'assistant',
  time: { created: 5 },
  content: [{ type: 'text', text }],
  ...extra,
});

describe('a resync that the connection outlives', () => {
  it('drops the answer of a resync when the stream drops meanwhile, and resyncs again', async () => {
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    server.sessions = [session('ses_old')];
    start();
    source.set('running', A);
    await settle();
    expect(server.streams).toHaveLength(1);
    server.stream.end();
    server.sessions = [session('ses_new')];
    await vi.advanceTimersByTimeAsync(500);
    release();
    await settle();
    expect(server.streams).toHaveLength(2);
    expect(connection.state).toBe('connected');
    // Only the answer of the second resync was applied: the first one was older than the drop.
    expect(store.sessions().map((s) => s.id)).toEqual(['ses_new']);
    expect(server.count('GET /api/session')).toBe(2);
  });

  it('drops the answer of a resync when Retry starts a new connection meanwhile', async () => {
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    server.sessions = [session('ses_old')];
    start();
    source.set('running', A);
    await settle();
    expect(server.streams).toHaveLength(1);
    server.sessions = [session('ses_new')];
    connection.retry();
    await settle();
    expect(server.streams).toHaveLength(2);
    release();
    await settle();
    expect(connection.state).toBe('connected');
    expect(store.sessions().map((s) => s.id)).toEqual(['ses_new']);
    expect(states.filter((status) => status.state === 'connected')).toHaveLength(1);
  });

  it('stops at a 401 during a resync: no endless loop, the instance manager is asked once', async () => {
    server.rejectCalls = true;
    start();
    source.set('running', A);
    await settle();
    expect(connection.state).toBe('connecting');
    expect(connection.client).toBeUndefined();
    expect(source.credentialsRejected).toHaveBeenCalledOnce();
    // Nothing connects again by itself; after 30 s the state is disconnected.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.streams).toHaveLength(1);
    expect(source.credentialsRejected).toHaveBeenCalledOnce();
    expect(connection.state).toBe('disconnected');
    // The manager's new instance is followed.
    server.rejectCalls = false;
    source.set('restarting');
    source.set('running', B);
    await settle();
    expect(connection.state).toBe('connected');
    expect(server.streams.at(-1)?.origin).toBe(B.url);
  });

  it('marks the half answer incomplete when the instance rejects the credentials', async () => {
    await connected();
    store.registerOpenSessions(() => ['ses_1']);
    server.stream.event('session.execution.started', { sessionID: 'ses_1' });
    server.stream.event('session.step.started', {
      sessionID: 'ses_1',
      assistantMessageID: 'msg_a',
      started: 5,
    });
    server.stream.event('session.text.started', {
      sessionID: 'ses_1',
      assistantMessageID: 'msg_a',
      ordinal: 0,
    });
    server.stream.event('session.text.delta', {
      sessionID: 'ses_1',
      assistantMessageID: 'msg_a',
      ordinal: 0,
      delta: 'Half',
    });
    await settle();
    server.rejectCalls = true;
    await connection.loadHistory('ses_1').catch(() => undefined);
    expect(source.credentialsRejected).toHaveBeenCalledOnce();
    expect(connection.state).toBe('connecting');
    expect(store.serverStatus('ses_1')).toBe('idle');
    expect(store.messages('ses_1')).toMatchObject([
      { incomplete: true, parts: [{ text: 'Half', state: 'incomplete' }] },
    ]);
  });

  it('backs off 0.5, 1, 2, 4 and then 8 s while the resync keeps failing, and starts over after a good one', async () => {
    // 404 is not retried by the client: each resync fails at once.
    server.snapshotStatus = 404;
    start();
    source.set('running', A);
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    const opened = server.streams.length;
    // 0, 0.5, 1.5, 3.5, 7.5, 15.5, 23.5, 31.5, 39.5, 47.5, 55.5 s: eleven connections in 60 s.
    expect(opened).toBe(11);
    expect(connection.state).toBe('disconnected');
    // The server heals: the next attempt connects, and a later drop is retried after 0.5 s again.
    server.snapshotStatus = undefined;
    await vi.advanceTimersByTimeAsync(8_000);
    await settle();
    expect(connection.state).toBe('connected');
    const connections = server.streams.length;
    server.stream.end();
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(server.streams).toHaveLength(connections + 1);
    expect(connection.state).toBe('connected');
  });
});

describe('loading the history of a chat editor', () => {
  const base = { sessionID: 'ses_1', assistantMessageID: 'msg_b' };

  it('keeps a turn that starts while the history is on its way', async () => {
    await connected();
    store.registerOpenSessions(() => ['ses_1']);
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    server.histories.set('ses_1', []);
    const loading = connection.loadHistory('ses_1');
    await settle();
    // The turn starts after the history was read (the answer above is empty) and before it arrives.
    const live = server.stream;
    live.event('session.inbox.enqueued', {
      sessionID: 'ses_1',
      inboxID: 'msg_u',
      item: { type: 'user', payload: { text: 'HELLO' }, delivery: 'steer' },
    });
    live.event('session.execution.started', { sessionID: 'ses_1' });
    live.event('session.inbox.delivered', { sessionID: 'ses_1', inboxID: 'msg_u' });
    live.event('session.step.started', { ...base, started: 6 });
    live.event('session.text.started', { ...base, ordinal: 0 });
    live.event('session.text.delta', { ...base, ordinal: 0, delta: 'Hel' });
    await settle();
    expect(store.messages('ses_1')).toEqual([]);
    release();
    await loading;
    await settle();
    expect(store.messages('ses_1')).toMatchObject([
      { kind: 'user', id: 'msg_u', text: 'HELLO' },
      { kind: 'assistant', id: 'msg_b', parts: [{ text: 'Hel', state: 'streaming' }] },
    ]);
    // More deltas append to what was kept, and the status is as the events said.
    live.event('session.text.delta', { ...base, ordinal: 0, delta: 'lo' });
    await settle();
    expect((store.messages('ses_1')[1] as AssistantMessage).parts[0]).toMatchObject({
      text: 'Hello',
    });
    expect(store.serverStatus('ses_1')).toBe('busy');
  });

  it('puts a history that arrives in the middle of a stream under the events that came after it', async () => {
    await connected();
    store.registerOpenSessions(() => ['ses_1']);
    server.stream.event('session.execution.started', { sessionID: 'ses_1' });
    server.stream.event('session.step.started', { ...base, started: 6 });
    server.stream.event('session.text.started', { ...base, ordinal: 0 });
    await settle();
    server.histories.set('ses_1', [ASSISTANT('', { id: 'msg_b' })]);
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    const loading = connection.loadHistory('ses_1');
    await settle();
    server.stream.event('session.text.delta', { ...base, ordinal: 0, delta: 'Hel' });
    release();
    await loading;
    await settle();
    expect((store.messages('ses_1')[0] as AssistantMessage).parts).toMatchObject([
      { text: 'Hel', state: 'streaming' },
    ]);
  });

  it('applies the held events even when the history cannot be fetched, and logs it', async () => {
    await connected();
    store.registerOpenSessions(() => ['ses_1']);
    server.failHistories = true;
    const loading = connection.loadHistory('ses_1').catch((error: unknown) => error);
    await settle();
    server.stream.event('session.renamed', { sessionID: 'ses_1', title: 'Held' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await loading).toMatchObject({ status: 500 });
    expect(store.session('ses_1')?.title).toBe('Held');
  });

  it('waits for a resync that is running: it fetches the open sessions itself', async () => {
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    server.sessions = [session('ses_1')];
    start();
    source.set('running', A);
    await settle();
    store.registerOpenSessions(() => ['ses_1']);
    server.histories.set('ses_1', [
      { id: 'msg_u', type: 'user', text: 'Hi', time: { created: 5 } },
    ]);
    const loading = connection.loadHistory('ses_1');
    await settle();
    // Nothing of the history was asked for yet: the resync is not over.
    expect(server.requests.filter((r) => r.endsWith('/message'))).toEqual([]);
    release();
    await loading;
    await settle();
    expect(connection.state).toBe('connected');
    expect(store.messages('ses_1')).toMatchObject([{ id: 'msg_u', text: 'Hi' }]);
  });

  it('fetches a chat editor that registered during a resync, so its history is not cleared', async () => {
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    server.sessions = [session('ses_1')];
    server.histories.set('ses_1', [
      { id: 'msg_u', type: 'user', text: 'Hi', time: { created: 5 } },
    ]);
    start();
    source.set('running', A);
    await settle();
    // The editor opens while the snapshot is on its way: the open sessions were empty before.
    store.registerOpenSessions(() => ['ses_1']);
    release();
    await settle();
    expect(connection.state).toBe('connected');
    expect(server.requests).toContain('GET /api/session/ses_1/message');
    expect(store.messages('ses_1')).toMatchObject([{ id: 'msg_u', text: 'Hi' }]);
  });

  it('fetches a chat editor that registered while the histories of the others were on their way', async () => {
    let release!: () => void;
    server.historyGate = new Promise((resolve) => (release = resolve));
    server.sessions = [session('ses_1'), session('ses_2')];
    server.histories.set('ses_1', [
      { id: 'msg_1', type: 'user', text: 'One', time: { created: 5 } },
    ]);
    server.histories.set('ses_2', [
      { id: 'msg_2', type: 'user', text: 'Two', time: { created: 5 } },
    ]);
    store.registerOpenSessions(() => ['ses_1']);
    start();
    source.set('running', A);
    await settle();
    expect(server.requests).toContain('GET /api/session/ses_1/message');
    // The second editor opens while the first history is on its way.
    store.registerOpenSessions(() => ['ses_2']);
    release();
    await settle();
    expect(connection.state).toBe('connected');
    expect(store.messages('ses_1')).toMatchObject([{ text: 'One' }]);
    expect(store.messages('ses_2')).toMatchObject([{ text: 'Two' }]);
  });

  it('is connected before the stale histories are loaded, and logs one that fails', async () => {
    server.sessions = [session('ses_1')];
    store.registerOpenSessions(() => ['ses_1']);
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    // The resync fetches the history once; the refetch for the stale session fails.
    server.failHistoriesAfter = 1;
    start();
    source.set('running', A);
    await settle();
    // A message delivered before the stream opened: its enqueued item is unknown.
    server.stream.event('session.inbox.delivered', { sessionID: 'ses_1', inboxID: 'msg_u' });
    await settle();
    release();
    await settle();
    // Connected at once, while the refetch still waits for its retry.
    expect(connection.state).toBe('connected');
    expect(lines.some((line) => line.startsWith('warn The history of a session'))).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(connection.state).toBe('connected');
    expect(
      lines.filter((line) => line.startsWith('warn The history of a session could not be fetched')),
    ).toHaveLength(1);
  });
});

describe('a read that holds the text streamed so far (#444, SPEC-API-09, OpenCode 2.4.5+)', () => {
  const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a', ordinal: 0 };
  const textOf = () => (store.messages('ses_1')[0] as AssistantMessage).parts[0];

  it('shows each character once when the editor opens mid-step and deltas come while the history is read', async () => {
    await connected();
    const open: string[] = [];
    store.registerOpenSessions(() => open);
    const live = server.stream;
    live.event('session.execution.started', { sessionID: 'ses_1' });
    live.event('session.step.started', { ...base, started: 5 });
    live.event('session.text.started', base);
    live.event('session.text.delta', { ...base, delta: 'Hello ' });
    await settle();
    // The server reads the history after it published "world": the read holds it.
    server.histories.set('ses_1', [ASSISTANT('Hello world')]);
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    open.push('ses_1');
    const loading = connection.loadHistory('ses_1');
    await settle();
    live.event('session.text.delta', { ...base, delta: 'world' });
    live.event('session.text.delta', { ...base, delta: '!' });
    await settle();
    release();
    await loading;
    await settle();
    expect(textOf()).toMatchObject({ text: 'Hello world!', state: 'streaming' });
    expect(textOf()).not.toHaveProperty('gap');
    live.event('session.text.delta', { ...base, delta: ' Bye.' });
    await settle();
    expect(textOf()).toMatchObject({ text: 'Hello world! Bye.' });
  });

  it('never shows text twice after a reconnect: buffered deltas the snapshot may hold make a gap, later ones append', async () => {
    server.sessions = [session('ses_1')];
    store.registerOpenSessions(() => ['ses_1']);
    start();
    source.set('running', A);
    await settle();
    const live = server.stream;
    live.event('session.execution.started', { sessionID: 'ses_1' });
    live.event('session.step.started', { ...base, started: 5 });
    live.event('session.text.started', base);
    live.event('session.text.delta', { ...base, delta: 'Hello ' });
    await settle();
    live.end();
    await settle();
    // "brave " is missed; the snapshot is read after "new " and "world" were published.
    server.active = { ses_1: { type: 'busy' } };
    server.histories.set('ses_1', [ASSISTANT('Hello brave new world')]);
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    const again = server.stream;
    expect(again).not.toBe(live);
    again.event('session.text.delta', { ...base, delta: 'new ' });
    again.event('session.text.delta', { ...base, delta: 'world' });
    again.event('session.text.delta', { ...base, delta: '!' });
    await settle();
    release();
    await settle();
    expect(connection.state).toBe('connected');
    // Missed deltas leave the start of the buffer unknown: which ones the snapshot holds is not
    // guessed. The part shows the buffered rest, marked, until `.ended` brings the whole text.
    expect(textOf()).toMatchObject({ text: 'new world!', state: 'streaming', gap: true });
    again.event('session.text.ended', { ...base, text: 'Hello brave new world!' });
    await settle();
    expect(textOf()).toMatchObject({ text: 'Hello brave new world!', state: 'done' });
    expect(textOf()).not.toHaveProperty('gap');
  });

  it('keeps the text of the snapshot without a gap after a reconnect when no buffered delta can be in it', async () => {
    server.sessions = [session('ses_1')];
    store.registerOpenSessions(() => ['ses_1']);
    start();
    source.set('running', A);
    await settle();
    const live = server.stream;
    live.event('session.execution.started', { sessionID: 'ses_1' });
    live.event('session.step.started', { ...base, started: 5 });
    live.event('session.text.started', base);
    live.event('session.text.delta', { ...base, delta: 'Hello ' });
    await settle();
    live.end();
    await settle();
    server.active = { ses_1: { type: 'busy' } };
    server.histories.set('ses_1', [ASSISTANT('Hello brave new world')]);
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    server.stream.event('session.text.delta', { ...base, delta: '!' });
    await settle();
    release();
    await settle();
    expect(connection.state).toBe('connected');
    expect(textOf()).toMatchObject({ text: 'Hello brave new world!', state: 'streaming' });
    expect(textOf()).not.toHaveProperty('gap');
  });

  it('keeps the gap of an empty read (OpenCode 2.4.4 and earlier): the replayed deltas are the rest', async () => {
    await connected();
    const open: string[] = [];
    store.registerOpenSessions(() => open);
    const live = server.stream;
    live.event('session.execution.started', { sessionID: 'ses_1' });
    live.event('session.step.started', { ...base, started: 5 });
    live.event('session.text.started', base);
    live.event('session.text.delta', { ...base, delta: 'Hello ' });
    await settle();
    server.histories.set('ses_1', [ASSISTANT('')]);
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    open.push('ses_1');
    const loading = connection.loadHistory('ses_1');
    await settle();
    live.event('session.text.delta', { ...base, delta: 'world' });
    await settle();
    release();
    await loading;
    await settle();
    expect(textOf()).toMatchObject({ text: 'world', state: 'streaming', gap: true });
  });
});

describe('saves during a stream outage while the session is idle (#266, SPEC-CHG-07)', () => {
  /** A turn of the history: its user message, one step with `files`; `ended` false: it runs. */
  interface Turn {
    id: string;
    files: string[];
    ended?: boolean;
  }

  /** The history as OpenCode lists it (newest first). */
  function historyOf(turns: readonly Turn[]): Json[] {
    let at = 0;
    const raw: Json[] = [];
    for (const turn of turns) {
      raw.push({ id: turn.id, type: 'user', text: 'go', time: { created: ++at } });
      raw.push({
        id: `${turn.id}a`,
        type: 'assistant',
        time: { created: ++at, completed: at },
        snapshot: { files: turn.files },
        content: [],
      });
      if (turn.ended !== false)
        raw.push({ id: `${turn.id}i`, type: 'idle', time: { created: ++at } });
    }
    return raw.reverse();
  }

  /** The user saves files in VS Code: every file of `/work` is in the workspace and the repo. */
  const recorder = () =>
    new SaveRecorder({
      store,
      root: () => Promise.resolve('/work'),
      inWorkspace: (path) => path.startsWith('/work/'),
      log: { debug: () => undefined },
    });

  /**
   * A revert planner on the real store: every turn's diff lists its files, and each file on disk
   * is the agent's "after", which a step's snapshot took the user's save into (C1b).
   */
  function plannerOf(turns: readonly Turn[]): RevertPlanner {
    const patch = (path: string) =>
      `Index: ${path}\n${'='.repeat(67)}\n--- ${path}\n+++ ${path}\n@@ -1,1 +1,1 @@\n-old\n+new\n`;
    const diffs = new Map(
      turns.map((turn) => [
        turn.id,
        turn.files.map((file): Json => ({
          file,
          status: 'modified',
          additions: 1,
          deletions: 1,
          patch: patch(file),
        })),
      ]),
    );
    return new RevertPlanner({
      store,
      client: () => ({
        sessionDiff: (_sessionID, query) => Promise.resolve(diffs.get(query.from ?? '') ?? []),
        revertStage: () => Promise.resolve(undefined),
        revertClear: () => Promise.resolve(),
        revertCommit: () => Promise.resolve(),
      }),
      files: {
        root: () => Promise.resolve('/work'),
        read: (): Promise<FileNow> =>
          Promise.resolve({ state: 'text', text: 'new\n', dirty: false }),
      },
      log: { debug: () => undefined, warn: () => undefined },
    });
  }

  /** A turn that runs and ends while the stream is live, as OpenCode 2.4.x sends it. */
  function liveTurn(sessionID: string, id: string, files: string[]): void {
    const live = server.stream;
    live.event('session.inbox.enqueued', {
      sessionID,
      inboxID: id,
      item: { type: 'user', payload: { text: 'go' }, delivery: 'steer' },
    });
    live.event('session.execution.started', { sessionID });
    live.event('session.inbox.delivered', { sessionID, inboxID: id });
    live.event('session.step.started', { sessionID, assistantMessageID: `${id}a`, started: 9 });
    live.event('session.step.ended', {
      sessionID,
      assistantMessageID: `${id}a`,
      finish: 'stop',
      cost: 0,
      tokens: {},
      snapshot: 'snap',
      files,
    });
    live.event('session.execution.succeeded', { sessionID });
  }

  const names = (count: number) =>
    Array.from({ length: count }, (_, i) => `n${String(i).padStart(4, '0')}.txt`);

  /** Connected to `A` with `ses_1` (and `more`) open in chat editors, `turns` in its history. */
  async function open(turns: readonly Turn[], more: Json[] = []): Promise<void> {
    const ids = ['ses_1', ...more.map((one) => String((one as { id: string }).id))];
    store.registerOpenSessions(() => ids);
    server.histories.set('ses_1', historyOf(turns));
    await connected([session('ses_1'), ...more]);
  }

  it.each([0, 1, 30, 1_001])(
    'silent death: names %i saves made while a turn the store did not see ran',
    async (count) => {
      const before: Turn[] = [{ id: 'msg_u1', files: ['a.ts'] }];
      await open(before);
      const saves = recorder();
      await vi.advanceTimersByTimeAsync(15_000);
      server.stream.send(': heartbeat\n\n');
      await settle();
      // The stream dies without a word; OpenCode runs msg_u2 (another client) meanwhile.
      await vi.advanceTimersByTimeAsync(20_000);
      const files = names(count);
      for (const file of files) await saves.saved(`/work/${file}`);
      const turns: Turn[] = [...before, { id: 'msg_u2', files: [...files, 'other.ts'] }];
      server.histories.set('ses_1', historyOf(turns));
      // The watchdog ends the stream 45 s after the last byte; the reconnect follows in 0.5 s.
      await vi.advanceTimersByTimeAsync(25_000);
      await vi.advanceTimersByTimeAsync(500);
      await settle();
      expect(server.streams).toHaveLength(2);
      expect(connection.state).toBe('connected');
      expect(store.serverStatus('ses_1')).toBe('idle');
      const planner = plannerOf(turns);
      const kept = files.slice(0, 1_000);
      for (const target of ['msg_u2', 'msg_u1']) {
        const check = await planner.checkRevert('ses_1', target);
        expect(check.changed, target).toEqual(kept);
        // Past the cap, every other file at stake cannot be compared (msg_u1's a.ts too).
        const others = [...(target === 'msg_u1' ? ['a.ts'] : []), ...files.slice(1_000)];
        expect(check.unchecked, target).toEqual(count > 1_000 ? [...others, 'other.ts'] : []);
      }
    },
  );

  it('visible close: names a save made while the stream was down and a turn ran', async () => {
    const before: Turn[] = [{ id: 'msg_u1', files: ['a.ts'] }];
    await open(before);
    const saves = recorder();
    server.down.add(A.url);
    server.stream.end();
    await settle();
    expect(connection.state).toBe('connecting');
    await saves.saved('/work/notes.txt');
    const turns: Turn[] = [...before, { id: 'msg_u2', files: ['notes.txt'] }];
    server.histories.set('ses_1', historyOf(turns));
    await vi.advanceTimersByTimeAsync(2_000);
    server.down.clear();
    await vi.advanceTimersByTimeAsync(8_000);
    await settle();
    expect(connection.state).toBe('connected');
    expect((await plannerOf(turns).checkRevert('ses_1', 'msg_u2')).changed).toEqual(['notes.txt']);
  });

  it('names no save made while the stream was live and the session idle (0)', async () => {
    const before: Turn[] = [{ id: 'msg_u1', files: ['a.ts'] }];
    await open(before);
    const saves = recorder();
    await saves.saved('/work/notes.txt');
    // Data after the save: the store knew the session was idle when the user saved.
    server.stream.send(': heartbeat\n\n');
    await settle();
    liveTurn('ses_1', 'msg_u2', ['notes.txt']);
    await settle();
    const turns: Turn[] = [...before, { id: 'msg_u2', files: ['notes.txt'] }];
    expect(isClean(await plannerOf(turns).checkRevert('ses_1', 'msg_u2'))).toBe(true);
  });

  it('activation: names a save made before the first snapshot', async () => {
    const turns: Turn[] = [{ id: 'msg_u1', files: ['notes.txt'] }];
    store.registerOpenSessions(() => ['ses_1']);
    server.histories.set('ses_1', historyOf(turns));
    server.sessions = [session('ses_1')];
    const saves = recorder();
    // The extension starts while OpenCode (already running) works on msg_u1; the user saves.
    await saves.saved('/work/notes.txt');
    start();
    source.set('running', A);
    await settle();
    expect(connection.state).toBe('connected');
    expect((await plannerOf(turns).checkRevert('ses_1', 'msg_u1')).changed).toEqual(['notes.txt']);
  });

  it('two sessions in one folder, one working and one idle: both name the save', async () => {
    await open([], [session('ses_2')]);
    server.histories.set('ses_2', []);
    const live = server.stream;
    live.event('session.inbox.enqueued', {
      sessionID: 'ses_1',
      inboxID: 'msg_a1',
      item: { type: 'user', payload: { text: 'go' }, delivery: 'steer' },
    });
    live.event('session.execution.started', { sessionID: 'ses_1' });
    live.event('session.inbox.delivered', { sessionID: 'ses_1', inboxID: 'msg_a1' });
    await settle();
    expect(store.serverStatus('ses_1')).toBe('busy');
    expect(store.serverStatus('ses_2')).toBe('idle');
    const saves = recorder();
    // Silent death; ses_2 runs msg_b1 meanwhile, and the user saves notes.txt.
    await vi.advanceTimersByTimeAsync(20_000);
    await saves.saved('/work/notes.txt');
    const two: Turn[] = [{ id: 'msg_b1', files: ['notes.txt'] }];
    server.histories.set('ses_1', historyOf([{ id: 'msg_a1', files: ['a.ts'] }]));
    server.histories.set('ses_2', historyOf(two));
    await vi.advanceTimersByTimeAsync(25_500);
    await settle();
    expect(connection.state).toBe('connected');
    expect((await plannerOf(two).checkRevert('ses_2', 'msg_b1')).changed).toEqual(['notes.txt']);
    const ones: Turn[] = [{ id: 'msg_a1', files: ['a.ts', 'notes.txt'] }];
    expect((await plannerOf(ones).checkRevert('ses_1', 'msg_a1')).changed).toEqual(['notes.txt']);
  });

  it('held history: names a save made while a turn ran in the events held for a chat editor', async () => {
    const before: Turn[] = [{ id: 'msg_u1', files: ['a.ts'] }];
    const editors: string[] = [];
    store.registerOpenSessions(() => editors);
    server.histories.set('ses_1', historyOf(before));
    await connected();
    const saves = recorder();
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    editors.push('ses_1');
    const loading = connection.loadHistory('ses_1');
    await settle();
    // msg_u2 starts and ends while the history is on its way: its events are held.
    const live = server.stream;
    live.event('session.inbox.enqueued', {
      sessionID: 'ses_1',
      inboxID: 'msg_u2',
      item: { type: 'user', payload: { text: 'go' }, delivery: 'steer' },
    });
    live.event('session.execution.started', { sessionID: 'ses_1' });
    live.event('session.inbox.delivered', { sessionID: 'ses_1', inboxID: 'msg_u2' });
    live.event('session.step.started', {
      sessionID: 'ses_1',
      assistantMessageID: 'msg_u2a',
      started: 9,
    });
    await settle();
    expect(store.serverStatus('ses_1')).toBe('idle');
    await saves.saved('/work/notes.txt');
    // Live data of another session and a heartbeat after the save.
    live.event('session.created', { sessionID: 'ses_9', location: { directory: '/elsewhere' } });
    live.send(': heartbeat\n\n');
    live.event('session.step.ended', {
      sessionID: 'ses_1',
      assistantMessageID: 'msg_u2a',
      finish: 'stop',
      cost: 0,
      tokens: {},
      snapshot: 'snap',
      files: ['notes.txt'],
    });
    live.event('session.execution.succeeded', { sessionID: 'ses_1' });
    await settle();
    release();
    await loading;
    await settle();
    expect(store.reviewTurn('ses_1', 'msg_u2')?.open).toBe(false);
    const turns: Turn[] = [...before, { id: 'msg_u2', files: ['notes.txt'] }];
    expect((await plannerOf(turns).checkRevert('ses_1', 'msg_u2')).changed).toEqual(['notes.txt']);
  });

  it.each([1, 1_001])(
    'lifetime: %i outage saves count for a revert to a turn before the resync, not to one after it',
    async (count) => {
      const before: Turn[] = [{ id: 'msg_u1', files: ['a.ts'], ended: false }];
      await open(before);
      server.stream.event('session.execution.started', { sessionID: 'ses_1' });
      await settle();
      expect(store.serverStatus('ses_1')).toBe('busy');
      const saves = recorder();
      await vi.advanceTimersByTimeAsync(20_000);
      const files = names(count);
      for (const file of files) await saves.saved(`/work/${file}`);
      const outage: Turn[] = [{ id: 'msg_u1', files: ['a.ts', ...files] }];
      server.histories.set('ses_1', historyOf(outage));
      await vi.advanceTimersByTimeAsync(25_500);
      await settle();
      expect(connection.state).toBe('connected');
      // A later turn, seen live, changes one of those files and another one.
      liveTurn('ses_1', 'msg_u3', ['n0000.txt', 'b.ts']);
      await settle();
      const turns: Turn[] = [...outage, { id: 'msg_u3', files: ['n0000.txt', 'b.ts'] }];
      const planner = plannerOf(turns);
      // Before the resync: the outage saves count.
      expect((await planner.checkRevert('ses_1', 'msg_u1')).changed).toEqual(files.slice(0, 1_000));
      // After it: msg_u3 started after the saves, so its snapshots have them; nothing is named.
      expect(isClean(await planner.checkRevert('ses_1', 'msg_u3'))).toBe(true);
    },
  );

  it('names a save of a turn a history read shows while the stream is silent (before the watchdog)', async () => {
    const before: Turn[] = [{ id: 'msg_u1', files: ['a.ts'] }];
    await open(before);
    const saves = recorder();
    await vi.advanceTimersByTimeAsync(15_000);
    server.stream.send(': heartbeat\n\n');
    await settle();
    // The stream dies without a word; another client runs msg_u2, the user saves meanwhile.
    await vi.advanceTimersByTimeAsync(10_000);
    await saves.saved('/work/notes.txt');
    const turns: Turn[] = [...before, { id: 'msg_u2', files: ['notes.txt'] }];
    server.histories.set('ses_1', historyOf(turns));
    // The chat editor reads the history again (reopened, or a stale session): msg_u2 shows.
    await connection.loadHistory('ses_1');
    await settle();
    // Still "connected": the watchdog waits 45 s, so a revert may run now.
    expect(connection.state).toBe('connected');
    const check = await plannerOf(turns).checkRevert('ses_1', 'msg_u2');
    expect(check.changed).toEqual(['notes.txt']);
  });

  it('lets an `enqueued` before the `delivered` in one chunk drop a save made before both', async () => {
    const before: Turn[] = [{ id: 'msg_u1', files: ['a.ts'] }];
    await open(before);
    const saves = recorder();
    await saves.saved('/work/notes.txt');
    const enqueued = JSON.stringify({
      id: 'e1',
      type: 'session.inbox.enqueued',
      created: 1,
      data: {
        sessionID: 'ses_1',
        inboxID: 'msg_u2',
        item: { type: 'user', payload: { text: 'go' }, delivery: 'steer' },
      },
    });
    const delivered = JSON.stringify({
      id: 'e2',
      type: 'session.inbox.delivered',
      created: 2,
      data: { sessionID: 'ses_1', inboxID: 'msg_u2' },
    });
    server.stream.send(`data: ${enqueued}\n\ndata: ${delivered}\n\n`);
    await settle();
    // The data is reported per event: the `enqueued` drops the save, the turn does not take it.
    expect(store.reviewTurn('ses_1', 'msg_u2')).toBeDefined();
    expect([...(store.reviewTurn('ses_1', 'msg_u2')?.saved ?? [])]).toEqual([]);
  });

  describe('every way a history read ends releases the held session', () => {
    const heldNow = () => store.runningTurns().filter((one) => one.held === true).length;

    it('a failed read', async () => {
      await open([{ id: 'msg_u1', files: ['a.ts'] }]);
      server.failHistories = true;
      let failed = false;
      const loading = connection.loadHistory('ses_1').catch(() => (failed = true));
      await settle();
      expect(heldNow()).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await loading;
      expect(failed).toBe(true);
      await settle();
      expect(heldNow()).toBe(0);
    });

    it('a reconnect (resync) during the read', async () => {
      await open([{ id: 'msg_u1', files: ['a.ts'] }]);
      let release!: () => void;
      server.historyGate = new Promise((resolve) => (release = resolve));
      const loading = connection.loadHistory('ses_1');
      await settle();
      expect(heldNow()).toBe(1);
      server.stream.end();
      await vi.advanceTimersByTimeAsync(500);
      await settle();
      expect(heldNow()).toBe(0);
      release();
      await loading.catch(() => undefined);
      await settle();
      expect(heldNow()).toBe(0);
    });

    it('the end of the instance during the read', async () => {
      await open([{ id: 'msg_u1', files: ['a.ts'] }]);
      let release!: () => void;
      server.historyGate = new Promise((resolve) => (release = resolve));
      const loading = connection.loadHistory('ses_1');
      await settle();
      expect(heldNow()).toBe(1);
      source.set('stopped');
      await settle();
      expect(heldNow()).toBe(0);
      release();
      await loading.catch(() => undefined);
      expect(heldNow()).toBe(0);
    });
  });

  it('keeps a save while a resync runs, also past heartbeats and events it buffers', async () => {
    const before: Turn[] = [{ id: 'msg_u1', files: ['a.ts'] }];
    await open(before);
    const saves = recorder();
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    server.stream.end();
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(server.streams).toHaveLength(2);
    // The snapshot is on its way: data arrives, but the store does not have it yet.
    await saves.saved('/work/notes.txt');
    server.stream.send(': heartbeat\n\n');
    server.stream.event('session.renamed', { sessionID: 'ses_1', title: 'Buffered' });
    await settle();
    expect(connection.state).toBe('connecting');
    release();
    await settle();
    expect(connection.state).toBe('connected');
    const counted = store.looseSaves('ses_1', 'msg_u1').flatMap((one) => [...(one.saved ?? [])]);
    expect(counted).toEqual(['/work/notes.txt']);
    // A save after the resync goes with the next data of the stream.
    await saves.saved('/work/later.txt');
    server.stream.send(': heartbeat\n\n');
    await settle();
    await vi.advanceTimersByTimeAsync(45_000);
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    const after = store.looseSaves('ses_1', 'msg_u1').flatMap((one) => [...(one.saved ?? [])]);
    expect(after).toEqual(['/work/notes.txt']);
  });
});
