// SPEC-API-01: the HTTP client, against a fake `fetch`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { BusyError, OpenCodeError } from '../../src/api/errors';
import { Logger } from '../../src/log/logger';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

type Reply = Response | Error | ((signal: AbortSignal | undefined) => Promise<Response>);

/** A `fetch` that answers from `replies` in order and records every call. */
function fakeFetch(...replies: Reply[]) {
  const calls: Call[] = [];
  const impl: typeof fetch = (input, init) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: input instanceof Request ? input.url : String(input),
      headers: init?.headers as Record<string, string>,
      body: init?.body as string | undefined,
    });
    const reply = replies.shift() ?? json(200, {});
    if (reply instanceof Error) return Promise.reject(reply);
    if (typeof reply === 'function') return reply(init?.signal ?? undefined);
    return Promise.resolve(reply);
  };
  return { calls, impl };
}

const json = (status: number, body: unknown) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const AUTH = 'Basic b3BlbmNvZGU6c2VjcmV0LXBhc3N3b3Jk';

function client(replies: Reply[], extra: Partial<ConstructorParameters<typeof ApiClient>[0]> = {}) {
  const fake = fakeFetch(...replies);
  const api = new ApiClient({
    origin: 'http://127.0.0.1:4000',
    authorization: AUTH,
    fetch: fake.impl,
    ...extra,
  });
  return { api, calls: fake.calls };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('errors (SPEC-API-01)', () => {
  // SPEC-API-01 AC-1
  it('AC-1: a 409 with a _tag gives the type and the message', async () => {
    const { api } = client([
      json(409, { _tag: 'SessionBusyError', sessionID: 'ses_1', message: 'Session is busy' }),
    ]);
    const error = await api.request('POST', '/api/session/ses_1/compact').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpenCodeError);
    expect(error).toMatchObject({
      status: 409,
      type: 'SessionBusyError',
      message: 'Session is busy',
      raw: { _tag: 'SessionBusyError', sessionID: 'ses_1', message: 'Session is busy' },
    });
  });

  it('takes the type from _tag, then type, then name, then the status', async () => {
    const { api } = client([
      json(400, { type: 'provider.invalid-request', message: 'a' }),
      json(400, { name: 'SomeError', message: 'b' }),
      json(500, { message: 'c' }),
      json(502, 'Bad gateway'),
    ]);
    expect(await api.request('POST', '/x').catch((e: unknown) => e)).toMatchObject({
      type: 'provider.invalid-request',
    });
    expect(await api.request('POST', '/x').catch((e: unknown) => e)).toMatchObject({
      type: 'SomeError',
    });
    expect(await api.request('POST', '/x').catch((e: unknown) => e)).toMatchObject({
      type: 'http.500',
      message: 'c',
    });
    expect(await api.request('POST', '/x').catch((e: unknown) => e)).toMatchObject({
      type: 'http.502',
      message: 'Bad gateway',
    });
  });

  // SPEC-API-01 AC-2
  it('AC-2: a response with unknown extra fields decodes, and the known fields are used', async () => {
    const { api } = client([
      json(200, {
        data: [{ id: 'ses_1', title: 'T', future: { field: 1 }, time: { created: 1, updated: 2 } }],
        cursor: { next: null, previous: null, extra: true },
        another: 'thing',
      }),
    ]);
    expect((await api.sessions()).map((session) => session.id)).toEqual(['ses_1']);
  });

  it('asks for a resync on 401 and still fails the call', async () => {
    const onUnauthorized = vi.fn();
    const { api } = client([json(401, { _tag: 'UnauthorizedError', message: 'no' })], {
      onUnauthorized,
    });
    await expect(api.info()).rejects.toMatchObject({ status: 401, type: 'UnauthorizedError' });
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });
});

describe('requests (SPEC-API-01)', () => {
  it('sends Basic auth, JSON and the query on every request', async () => {
    const { api, calls } = client([json(200, { data: [] }), json(200, { data: { id: 's' } })]);
    await api.messages('ses_a/b');
    await api.createSession({ location: { directory: '/work' } });
    expect(calls.map((call) => call.headers.authorization)).toEqual([AUTH, AUTH]);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: 'http://127.0.0.1:4000/api/session/ses_a%2Fb/message?limit=50',
    });
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: 'http://127.0.0.1:4000/api/session',
      body: JSON.stringify({ location: { directory: '/work' } }),
    });
    expect(calls[1]?.headers['content-type']).toBe('application/json');
  });

  it('replies to a permission request on the route of its session, once, and a 404 is PermissionNotFoundError (SPEC-PERM-02)', async () => {
    const { api, calls } = client([
      json(200, { data: true }),
      json(404, { _tag: 'PermissionNotFoundError', message: 'Permission request not found' }),
    ]);
    await api.replyPermission('ses_c', 'per/1', { decision: 'reject', message: 'No' });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://127.0.0.1:4000/api/session/ses_c/permission/per%2F1/reply',
      body: JSON.stringify({ decision: 'reject', message: 'No' }),
    });
    await expect(api.replyPermission('ses_c', 'per_2', { decision: 'once' })).rejects.toMatchObject(
      { status: 404, type: 'PermissionNotFoundError' },
    );
    expect(calls).toHaveLength(2);
  });

  it('answers a form on the route of its session, and dismisses it with or without a reason (SPEC-PERM-05)', async () => {
    const { api, calls } = client([
      json(204, undefined),
      json(204, undefined),
      json(204, undefined),
      json(409, { _tag: 'FormAlreadySettledError', message: 'Form already settled' }),
    ]);
    await api.replyForm('ses_c', 'frm/1', { q0: 'B', n: 2, m: ['x'] });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://127.0.0.1:4000/api/session/ses_c/form/frm%2F1/reply',
      body: JSON.stringify({ answer: { q0: 'B', n: 2, m: ['x'] } }),
    });
    await api.cancelForm('ses_c', 'frm_1', 'Not now & later');
    expect(calls[1]).toMatchObject({
      method: 'DELETE',
      url: 'http://127.0.0.1:4000/api/session/ses_c/form/frm_1?message=Not+now+%26+later',
    });
    await api.cancelForm('ses_c', 'frm_2', '');
    expect(calls[2]).toMatchObject({
      method: 'DELETE',
      url: 'http://127.0.0.1:4000/api/session/ses_c/form/frm_2',
    });
    await expect(api.cancelForm('ses_c', 'frm_3')).rejects.toMatchObject({
      status: 409,
      type: 'FormAlreadySettledError',
    });
    expect(calls).toHaveLength(4);
  });

  it('reads an empty answer (204) as undefined', async () => {
    const { api } = client([json(204, undefined)]);
    expect(
      await api.request('PATCH', '/api/session/ses_1', { body: { title: 'x' } }),
    ).toBeUndefined();
  });

  it('reads models, providers and integrations of a location, and only their lists (SPEC-CFG-09)', async () => {
    const { api, calls } = client([
      json(200, { location: { directory: '/work/a b' }, data: [{ id: 'm', extra: 1 }, 'junk'] }),
      json(200, { data: [{ id: 'p' }] }),
      json(200, { data: [{ id: 'i', connections: [] }] }),
      json(200, { unexpected: true }),
      json(200, null),
      json(200, { data: 'nope' }),
    ]);
    expect(await api.catalog('/work/a b')).toEqual({
      models: [{ id: 'm', extra: 1 }],
      providers: [{ id: 'p' }],
      integrations: [{ id: 'i', connections: [] }],
    });
    expect(calls.map((call) => call.url)).toEqual([
      'http://127.0.0.1:4000/api/model?location%5Bdirectory%5D=%2Fwork%2Fa+b',
      'http://127.0.0.1:4000/api/provider?location%5Bdirectory%5D=%2Fwork%2Fa+b',
      'http://127.0.0.1:4000/api/integration?location%5Bdirectory%5D=%2Fwork%2Fa+b',
    ]);
    // An answer of another shape is an empty list, not an error.
    expect(await api.catalog('/work')).toEqual({ models: [], providers: [], integrations: [] });
  });

  it('reads the agents of a location, an answer of another shape is an empty list (SPEC-CFG-07)', async () => {
    const { api, calls } = client([
      json(200, { data: [{ id: 'build', mode: 'primary' }, 'junk', { id: 'plan' }] }),
      json(200, { unexpected: true }),
      json(200, { data: [] }),
    ]);
    expect(await api.agents('/work/a b')).toEqual([
      { id: 'build', mode: 'primary' },
      { id: 'plan' },
    ]);
    expect(calls[0]?.url).toBe(
      'http://127.0.0.1:4000/api/agent?location%5Bdirectory%5D=%2Fwork%2Fa+b',
    );
    expect(await api.agents('/work')).toEqual([]);
    expect(await api.agents('/work')).toEqual([]);
  });

  it('switches the model and the agent of a session, once, without a retry (SPEC-CFG-07)', async () => {
    const { api, calls } = client([json(204, null), json(204, null), json(503, { _tag: 'X' })]);
    await api.switchModel('ses_1/x', { providerID: 'p', id: 'm' });
    await api.switchModel('ses_1', { providerID: 'p', id: 'm', variant: 'high' });
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
      [
        'POST',
        'http://127.0.0.1:4000/api/session/ses_1%2Fx/model',
        JSON.stringify({ model: { providerID: 'p', id: 'm' } }),
      ],
      [
        'POST',
        'http://127.0.0.1:4000/api/session/ses_1/model',
        JSON.stringify({ model: { providerID: 'p', id: 'm', variant: 'high' } }),
      ],
    ]);
    await expect(api.switchAgent('ses_1', 'plan')).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(3);
    expect(calls[2]).toMatchObject({
      method: 'POST',
      url: 'http://127.0.0.1:4000/api/session/ses_1/agent',
      body: JSON.stringify({ agent: 'plan' }),
    });
  });

  it('reads the commands of a location, an answer of another shape is an empty list (SPEC-CHAT-08)', async () => {
    const { api, calls } = client([
      json(200, {
        data: [{ name: 'init', description: 'Create AGENTS.md' }, 'junk', { name: 'review' }],
      }),
      json(200, { unexpected: true }),
    ]);
    expect(await api.commands('/work/a b')).toEqual([
      { name: 'init', description: 'Create AGENTS.md' },
      { name: 'review' },
    ]);
    expect(calls[0]?.url).toBe(
      'http://127.0.0.1:4000/api/command?location%5Bdirectory%5D=%2Fwork%2Fa+b',
    );
    expect(await api.commands('/work')).toEqual([]);
  });

  it('runs a command in a session once, without a retry; a 404 is an error (SPEC-CHAT-08)', async () => {
    const { api, calls } = client([
      json(204, null),
      json(404, { _tag: 'CommandNotFoundError', data: { message: 'Command not found: x' } }),
    ]);
    await api.command('ses_1/x', { name: 'review', text: 'src', agents: [{ name: 'explore' }] });
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
      [
        'POST',
        'http://127.0.0.1:4000/api/session/ses_1%2Fx/command',
        JSON.stringify({ name: 'review', text: 'src', agents: [{ name: 'explore' }] }),
      ],
    ]);
    await expect(api.command('ses_1', { name: 'x', text: '' })).rejects.toMatchObject({
      status: 404,
    });
    expect(calls).toHaveLength(2);
  });

  it('follows the cursor through all pages of the session list', async () => {
    const { api, calls } = client([
      json(200, { data: [{ id: 'a' }], cursor: { next: 'c1' } }),
      json(200, { data: [{ id: 'b' }], cursor: { next: 'c2' } }),
      json(200, { data: [{ id: 'c' }], cursor: { next: null } }),
    ]);
    expect((await api.sessions()).map((session) => session.id)).toEqual(['a', 'b', 'c']);
    expect(calls.map((call) => call.url.split('?')[1])).toEqual([
      'limit=200',
      'limit=200&cursor=c1',
      'limit=200&cursor=c2',
    ]);
  });
  it('pages the history: 50 messages, an older cursor only after a full page (SPEC-API-10)', async () => {
    const full = Array.from({ length: 50 }, (_, index) => ({ id: `m${String(index)}` }));
    const { api, calls } = client([
      json(200, { data: full, cursor: { next: 'older-1', previous: 'p' } }),
      json(200, { data: [{ id: 'm50' }], cursor: { next: 'older-2' } }),
      json(200, { data: full, cursor: { next: null } }),
    ]);
    expect((await api.messagePage('ses_a')).older).toBe('older-1');
    // OpenCode gives a cursor on the last page too: a page that is not full has nothing older.
    expect(await api.messagePage('ses_a', { cursor: 'older-1' })).toEqual({
      messages: [{ id: 'm50' }],
    });
    expect((await api.messagePage('ses_a')).older).toBeUndefined();
    expect(calls.map((call) => call.url.split('?')[1])).toEqual([
      'limit=50',
      'limit=50&cursor=older-1',
      'limit=50',
    ]);
  });
});

describe('timeout and retry (SPEC-API-01)', () => {
  it('retries a GET once after 1 s', async () => {
    const { api, calls } = client([new TypeError('fetch failed'), json(200, { data: {} })]);
    const result = api.activeSessions();
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({});
    expect(calls).toHaveLength(2);
  });

  it('retries a GET after a 5xx but not after a 4xx, and only once', async () => {
    const first = client([json(503, { message: 'x' }), json(503, { message: 'y' })]);
    const failing = first.api.info().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await failing).toMatchObject({ status: 503, message: 'y' });
    expect(first.calls).toHaveLength(2);

    const second = client([json(404, { _tag: 'SessionNotFoundError', message: 'n' })]);
    await expect(second.api.info()).rejects.toMatchObject({ status: 404 });
    expect(second.calls).toHaveLength(1);
  });

  it.each(['POST', 'PATCH', 'DELETE'])('never retries a %s', async (method) => {
    const { api, calls } = client([json(503, { message: 'x' }), json(200, {})]);
    await expect(api.request(method, '/api/session/ses_1')).rejects.toMatchObject({ status: 503 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toHaveLength(1);
  });

  it('reads one message on the route of its session, undefined without one; the signal aborts it (#145)', async () => {
    const message = { id: 'msg/1', type: 'assistant', content: [] };
    const hang = (signal: AbortSignal | undefined): Promise<Response> =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const { api, calls } = client([
      json(200, { data: message }),
      json(200, { data: [message] }),
      json(404, { _tag: 'MessageNotFoundError', message: 'Message not found: msg_x' }),
      hang,
    ]);
    expect(await api.message('ses_c', 'msg/1')).toEqual(message);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: 'http://127.0.0.1:4000/api/session/ses_c/message/msg%2F1',
    });
    expect(await api.message('ses_c', 'msg_2')).toBeUndefined();
    await expect(api.message('ses_c', 'msg_x')).rejects.toMatchObject({
      status: 404,
      type: 'MessageNotFoundError',
    });
    const controller = new AbortController();
    const aborted = api.message('ses_c', 'msg_3', controller.signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    expect(await aborted).toMatchObject({ status: 0, type: 'AbortError' });
    expect(calls).toHaveLength(4);
  });

  it('gives up on a call after 30 s with a TimeoutError', async () => {
    const hang = (signal: AbortSignal | undefined): Promise<Response> =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const { api, calls } = client([hang, hang]);
    const failing = api.request('POST', '/api/session').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls[0]).toBeDefined();
    let settled = false;
    void failing.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await failing).toMatchObject({ status: 0, type: 'TimeoutError' });
  });

  it('ends a call in flight, and an open event stream, when it is stopped', async () => {
    const hang = (signal: AbortSignal | undefined): Promise<Response> =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const { api, calls } = client([hang, hang]);
    const call = api.request('GET', '/api/info').catch((e: unknown) => e);
    const stream = api.openEventStream(new AbortController().signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toHaveLength(2);
    api.stop();
    expect(await call).toMatchObject({ type: 'AbortError', status: 0 });
    expect(await stream).toMatchObject({ type: 'AbortError' });
    // Not retried either: no wait of 1 s, no second call.
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toHaveLength(2);
  });

  it('fails every call at once after stop', async () => {
    const { api, calls } = client([json(200, {})]);
    api.stop();
    await expect(api.info()).rejects.toMatchObject({ type: 'AbortError' });
    expect(calls).toHaveLength(0);
  });
});

describe('logging (SPEC-PLAT-04)', () => {
  it('logs method, route, status and duration at debug, without query, body or credentials', async () => {
    const lines: string[] = [];
    const logger = new Logger({
      trace: (m) => lines.push(`trace ${m}`),
      debug: (m) => lines.push(`debug ${m}`),
      info: (m) => lines.push(`info ${m}`),
      warn: (m) => lines.push(`warn ${m}`),
      error: (m) => lines.push(`error ${m}`),
    });
    logger.addSecret('secret-password');
    const { api } = client(
      [
        json(200, { data: { id: 'msg_1', type: 'user' } }),
        json(200, { data: [{ key: 'sk-abcdefghijklmnopqrstuvwxyz' }] }),
      ],
      { log: logger },
    );
    await api.prompt('ses_1', { text: 'the secret plan' });
    await api.request('GET', '/api/credential', { query: { search: 'the secret plan' } });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^debug POST \/api\/session\/ses_1\/prompt 200 \d+ ms$/);
    expect(lines[1]).toMatch(/^debug GET \/api\/credential 200 \d+ ms$/);
    const text = lines.join('\n');
    expect(text).not.toContain('secret plan');
    expect(text).not.toContain(AUTH);
    expect(text).not.toContain('sk-abc');
  });

  it('never logs an answer or the reason of a dismiss (SPEC-PERM-05)', async () => {
    const lines: string[] = [];
    const logger = new Logger({
      trace: (m) => lines.push(`trace ${m}`),
      debug: (m) => lines.push(`debug ${m}`),
      info: (m) => lines.push(`info ${m}`),
      warn: (m) => lines.push(`warn ${m}`),
      error: (m) => lines.push(`error ${m}`),
    });
    const { api } = client([json(204, undefined), json(204, undefined)], { log: logger });
    await api.replyForm('ses_1', 'frm_1', { q0: 'the secret answer' });
    await api.cancelForm('ses_1', 'frm_2', 'the secret reason');
    expect(lines[0]).toMatch(/^debug POST \/api\/session\/ses_1\/form\/frm_1\/reply 204 \d+ ms$/);
    expect(lines[1]).toMatch(/^debug DELETE \/api\/session\/ses_1\/form\/frm_2 204 \d+ ms$/);
    expect(lines.join('\n')).not.toMatch(/secret/);
  });
});

describe('the review routes (SPEC-CHG-01, -05, -07; #227)', () => {
  it('GET …/diff: from, to and context in the query, the data as plain JSON; none without a body', async () => {
    const entry = { file: 'a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@' };
    const { api, calls } = client([
      json(200, { data: [entry] }),
      json(200, { data: [] }),
      json(200, {}),
    ]);
    expect(await api.sessionDiff('ses 1', { from: 'msg_u1', context: 3 })).toEqual([entry]);
    expect(await api.sessionDiff('ses_1', { from: 'msg_u1', to: 'msg_u3', context: 0 })).toEqual(
      [],
    );
    expect(await api.sessionDiff('ses_1', {})).toEqual([]);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET http://127.0.0.1:4000/api/session/ses%201/diff?from=msg_u1&context=3',
      'GET http://127.0.0.1:4000/api/session/ses_1/diff?from=msg_u1&to=msg_u3&context=0',
      'GET http://127.0.0.1:4000/api/session/ses_1/diff',
    ]);
  });

  it('revert stage, clear and commit, and synthetic: their routes and bodies', async () => {
    const revert = { messageID: 'msg_u2', snapshot: 's', files: [] };
    const item = { id: 'msg_s', type: 'synthetic', delivery: 'steer' };
    const { api, calls } = client([
      json(200, { data: revert }),
      json(204, undefined),
      json(204, undefined),
      json(200, { data: item }),
      json(200, { data: revert }),
    ]);
    expect(await api.revertStage('ses_1', 'msg_u2')).toEqual(revert);
    await api.revertClear('ses_1');
    await api.revertCommit('ses_1');
    expect(await api.synthetic('ses_1', { text: 'note', resume: false })).toEqual(item);
    await api.revertStage('ses_1', 'msg_u2', false);
    expect(
      calls.map((call) => [call.method, call.url.slice('http://127.0.0.1:4000'.length), call.body]),
    ).toEqual([
      [
        'POST',
        '/api/session/ses_1/revert/stage',
        JSON.stringify({ messageID: 'msg_u2', files: true }),
      ],
      ['DELETE', '/api/session/ses_1/revert', undefined],
      ['POST', '/api/session/ses_1/revert/commit', undefined],
      ['POST', '/api/session/ses_1/synthetic', JSON.stringify({ text: 'note', resume: false })],
      [
        'POST',
        '/api/session/ses_1/revert/stage',
        JSON.stringify({ messageID: 'msg_u2', files: false }),
      ],
    ]);
  });

  it('SessionBusyError (409) is a typed BusyError with the session, still an OpenCodeError; never retried', async () => {
    const body = { _tag: 'SessionBusyError', sessionID: 'ses_1', message: 'Session is busy' };
    const { api, calls } = client([json(409, body), json(409, { _tag: 'SessionBusyError' })]);
    const error = await api.revertStage('ses_1', 'msg_u2').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BusyError);
    expect(error).toBeInstanceOf(OpenCodeError);
    expect(error).toMatchObject({
      status: 409,
      type: 'SessionBusyError',
      sessionID: 'ses_1',
      raw: body,
    });
    const bare = await api.revertClear('ses_1').catch((e: unknown) => e);
    expect(bare).toBeInstanceOf(BusyError);
    expect((bare as BusyError).sessionID).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it('a 409 of another type, and a SessionBusyError with another status, are no BusyError', async () => {
    const { api } = client([
      json(409, { _tag: 'FormAlreadySettledError', message: 'settled' }),
      json(500, { _tag: 'SessionBusyError', message: 'odd' }),
    ]);
    const settled = await api.revertCommit('ses_1').catch((e: unknown) => e);
    expect(settled).toBeInstanceOf(OpenCodeError);
    expect(settled).not.toBeInstanceOf(BusyError);
    const odd = await api.revertCommit('ses_1').catch((e: unknown) => e);
    expect(odd).not.toBeInstanceOf(BusyError);
  });

  it('logs the route only: no query, no patch, no synthetic text', async () => {
    const lines: string[] = [];
    const logger = new Logger({
      trace: (m) => lines.push(`trace ${m}`),
      debug: (m) => lines.push(`debug ${m}`),
      info: (m) => lines.push(`info ${m}`),
      warn: (m) => lines.push(`warn ${m}`),
      error: (m) => lines.push(`error ${m}`),
    });
    const { api } = client(
      [
        json(200, { data: [{ file: 'secret.ts', patch: '+the secret line' }] }),
        json(200, { data: {} }),
      ],
      { log: logger },
    );
    await api.sessionDiff('ses_1', { from: 'msg_secret', context: 3 });
    await api.synthetic('ses_1', { text: 'the secret note', resume: false });
    expect(lines[0]).toMatch(/^debug GET \/api\/session\/ses_1\/diff 200 \d+ ms$/);
    expect(lines[1]).toMatch(/^debug POST \/api\/session\/ses_1\/synthetic 200 \d+ ms$/);
    expect(lines.join('\n')).not.toMatch(/secret/);
  });
});
