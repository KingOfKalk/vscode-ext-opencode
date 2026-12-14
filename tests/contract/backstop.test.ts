// No contract test reaches a real provider (#404, SPEC-DIST-04). The harness has three layers:
// `assertMockOnly` refuses a start whose config does not pin the mock LLM, the backstop
// (`BACKSTOP`) points HTTP_PROXY/HTTPS_PROXY at a closed local port with NO_PROXY for the loopback
// names, and a guard fails a test whose steps the mock did not serve. These tests prove the last
// two on every tested version.
//
// Measured on 2.4.1 to 2.4.3 before the backstop was built (#404): OpenCode sends provider requests
// through HTTP_PROXY (an absolute-URI request) and HTTPS_PROXY (CONNECT), upper or lower case,
// leaves the hosts of NO_PROXY out, and makes no request at its start. A refused connection is a
// `provider.transport` error that OpenCode retries without end, so the tests stop the turn.
//
// The proof never needs the network, also if the backstop fails: the provider of these starts is a
// local recorder on 127.0.0.2 (loopback, but not in NO_PROXY, so it stands in for any host of the
// internet) that never answers. A broken backstop shows as a connection to the recorder and a
// different error, never as a request that leaves the machine.
import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertBackstop,
  assertLocalProvidersOnly,
  BACKSTOP,
  cleanUp,
  createSandbox,
  createSession,
  type EventStream,
  eventsOf,
  eventually,
  executionEnd,
  type Instance,
  KEY_VARIABLE,
  MODEL,
  prepare,
  prompt,
  PROVIDER,
  runTurn,
  type Sandbox,
  startOpencode,
  startWithoutMock,
  takeViolations,
} from './harness';
import { startMockLlm } from './mock-llm';
import { TARGETS } from './versions';

afterEach(cleanUp);

/** Below 1024, so no test server gets it: nothing listens on it, on 127.0.0.2 either. */
const CLOSED = 'http://127.0.0.2:2/v1';

/** A provider of OPENCODE_CONFIG_CONTENT at `baseURL`, with one model `x`. */
const providerAt = (baseURL: string) => ({
  name: `Stray ${baseURL}`,
  env: [KEY_VARIABLE],
  package: '@opencode/ai/providers/openai-compatible',
  settings: { baseURL },
  models: { x: { name: 'x', limit: { context: 100_000, output: 4096 } } },
});

/** The config of a start without the mock: only the providers `at` (id → baseURL) are enabled. */
const strays = (at: Record<string, string>) => ({
  OPENCODE_CONFIG_CONTENT: JSON.stringify({
    providers: Object.fromEntries(Object.entries(at).map(([id, url]) => [id, providerAt(url)])),
    enabled_providers: Object.keys(at),
    model: `${Object.keys(at)[0] ?? ''}/x`,
  }),
});

/** A server on 127.0.0.2 that counts connections and closes each at once, without an answer. */
async function recorder() {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.2', resolve));
  const { port } = server.address() as { port: number };
  return {
    port,
    connections: () => connections,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Sends a prompt with `providerID/x` and resolves the first retry or the end of the execution,
 * with the milliseconds it took; stops a turn that retries.
 */
async function firstAttempt(
  instance: Instance,
  stream: EventStream,
  id: string,
  providerID: string,
) {
  const selected = await instance.api('POST', `/api/session/${id}/model`, {
    model: { providerID, id: 'x' },
  });
  expect(selected.status).toBe(204);
  const from = stream.mark();
  const started = Date.now();
  await prompt(instance, id, { text: `TO ${providerID}` });
  const first = await stream.waitFor(
    `the first attempt of ${providerID}`,
    (event) =>
      event.data?.sessionID === id &&
      (event.type === 'session.retry.scheduled' ||
        /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)),
    { from, ms: 10_000 },
  );
  const ms = Date.now() - started;
  if (first.type === 'session.retry.scheduled') {
    expect((await instance.api('POST', `/api/session/${id}/interrupt`)).status).toBeLessThan(300);
    expect((await executionEnd(stream, id, { from })).type).toBe('session.execution.interrupted');
  }
  return { first, ms, events: eventsOf(stream, id, from) };
}

async function startStrays(binary: string, sandbox: Sandbox, at: Record<string, string>) {
  const instance = await startWithoutMock({ binary, sandbox, env: strays(at) });
  const stream = await instance.events();
  const id = (await createSession(instance, sandbox.work)).id as string;
  return { instance, stream, id };
}

const REFUSED = {
  type: 'session.retry.scheduled',
  data: expect.objectContaining({
    error: {
      type: 'provider.transport',
      message: expect.stringContaining('ECONNREFUSED') as unknown,
    },
  }) as unknown,
};

describe.each(TARGETS)(
  'OpenCode $version: no request reaches a real provider (#404)',
  ({ binary }) => {
    it('a start without the mock provider reaches no network: its request to a host outside NO_PROXY, http or https, goes to the closed proxy (a recorder at the host gets no connection), is refused at once and only retried, no step ends', async () => {
      const target = await recorder();
      try {
        const sandbox = createSandbox();
        const url = `http://127.0.0.2:${String(target.port)}/v1`;
        const { instance, stream, id } = await startStrays(binary, sandbox, {
          'watched-http': url,
          'watched-https': url.replace('http:', 'https:'),
        });
        for (const provider of ['watched-http', 'watched-https']) {
          const { first, ms, events } = await firstAttempt(instance, stream, id, provider);
          // A direct connection would reach the recorder, which closes it: ECONNRESET, not REFUSED.
          expect(first, provider).toMatchObject(REFUSED);
          expect(target.connections(), provider).toBe(0);
          // A refused connection, not a timeout: the first attempt fails within milliseconds
          // (about 20 ms measured).
          expect(ms, provider).toBeLessThan(5_000);
          expect(events.map((event) => event.type)).not.toContain('session.step.ended');
        }
      } finally {
        await target.close();
      }
    });

    // The "other provider" is a second mock LLM on this machine: a stand-in for a real one.
    it('the guard fails a test whose step ran on another provider', async () => {
      const other = await startMockLlm();
      try {
        const { mock, sandbox } = await prepare();
        const instance = await startOpencode({
          binary,
          sandbox,
          env: {
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              providers: { [PROVIDER]: providerAt(mock.url), other: providerAt(other.url) },
              model: `${PROVIDER}/x`,
            }),
          },
        });
        const stream = await instance.events();
        const id = (await createSession(instance, sandbox.work)).id as string;
        await instance.api('POST', `/api/session/${id}/model`, {
          model: { providerID: 'other', id: 'x' },
        });
        // The turn itself may end before the guard's own stream sees the step: the guard's verdict
        // fails the test in any case (`cleanUp`).
        await runTurn(instance, stream, id, 'OTHER').catch(() => undefined);
        const found = await eventually('the guard saw the step', () => {
          const taken = takeViolations();
          return taken.length > 0 ? taken : undefined;
        });
        expect(found).toEqual([
          expect.stringMatching(
            /^#404 guard: a step of ses_\S+ started on the provider other, not the mock$/,
          ),
        ]);
        expect(other.served()).toBeGreaterThan(0);
      } finally {
        await other.close();
      }
    });

    it('the guard fails a turn the mock did not serve: the mock provider pointed at another server', async () => {
      const other = await startMockLlm();
      try {
        const { mock, sandbox } = await prepare();
        const instance = await startOpencode({
          binary,
          sandbox,
          env: {
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              providers: { [PROVIDER]: { settings: { baseURL: other.url } } },
              model: `${PROVIDER}/${MODEL}`,
            }),
          },
        });
        const stream = await instance.events();
        const id = (await createSession(instance, sandbox.work)).id as string;
        // The step names the mock provider, so only the count of the mock of the test shows it.
        await expect(runTurn(instance, stream, id, 'ELSEWHERE')).rejects.toThrow('#404 guard');
        const found = await eventually('the guard saw the step', () => {
          const taken = takeViolations();
          return taken.length > 0 ? taken : undefined;
        });
        expect(found).toEqual([
          expect.stringMatching(
            /but the mock LLM served 0 model requests: another provider answered$/,
          ),
        ]);
        expect(mock.served()).toBe(0);
        expect(other.served()).toBeGreaterThan(0);
      } finally {
        await other.close();
      }
    });
  },
);

describe('the start checks of the harness (#404)', () => {
  const sandbox = (): Sandbox => createSandbox();
  const env = (extra: Record<string, string | undefined> = {}) => ({ ...BACKSTOP, ...extra });

  it('assertBackstop takes the backstop and refuses each variable missing or changed', () => {
    expect(() => assertBackstop(env())).not.toThrow();
    for (const key of Object.keys(BACKSTOP)) {
      expect(() => assertBackstop(env({ [key]: undefined })), key).toThrow(key);
      expect(() => assertBackstop(env({ [key]: 'http://127.0.0.1:8080' })), key).toThrow(key);
    }
  });

  it('a start that drops the backstop is refused before anything runs', async () => {
    const { sandbox: prepared } = await prepare();
    await expect(
      startOpencode({ binary: 'not-run', sandbox: prepared, env: { HTTPS_PROXY: undefined } }),
    ).rejects.toThrow('HTTPS_PROXY');
    await expect(
      startOpencode({ binary: 'not-run', sandbox: prepared, env: { no_proxy: '*' } }),
    ).rejects.toThrow('no_proxy');
  });

  it('assertLocalProvidersOnly takes only enabled providers on loopback with a model of one of them', () => {
    const box = sandbox();
    const ok = (at: Record<string, string>) =>
      assertLocalProvidersOnly(
        box,
        { HOME: box.home, XDG_CONFIG_HOME: box.config, ...strays(at) },
        box.work,
      );
    expect(() => ok({ a: CLOSED })).not.toThrow();
    expect(() => ok({ a: 'http://localhost:9/v1', b: 'https://127.0.0.1:9/v1' })).not.toThrow();
    expect(() => ok({})).toThrow('enables no list of providers');
    expect(() => ok({ a: 'https://api.example.com/v1' })).toThrow('no loopback baseURL');
    expect(() => ok({ a: 'http://127.0.0.2.example.com/v1' })).toThrow('no loopback baseURL');
    expect(() => ok({ a: 'http://localhost.example.com/v1' })).toThrow('no loopback baseURL');
    const check =
      (content: unknown, extra: Record<string, string> = {}) =>
      () =>
        assertLocalProvidersOnly(
          box,
          {
            HOME: box.home,
            XDG_CONFIG_HOME: box.config,
            OPENCODE_CONFIG_CONTENT: JSON.stringify(content),
            ...extra,
          },
          box.work,
        );
    const one = { providers: { a: providerAt(CLOSED) }, enabled_providers: ['a'] };
    expect(check({ ...one, model: 'opencode/x' })).toThrow('no model of an enabled provider');
    expect(check({ ...one, enabled_providers: ['a', 'opencode'], model: 'a/x' })).toThrow(
      '"opencode" has no loopback baseURL',
    );
    expect(check({ ...one, model: 'a/x' }, { OPENCODE_CONFIG_DIR: box.root })).toThrow(
      'OPENCODE_CONFIG_DIR',
    );
  });

  it('the mock counts model requests, not title requests: a title is no step', async () => {
    const mock = await startMockLlm();
    try {
      const post = (system: string) =>
        fetch(`${mock.url}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: MODEL,
            stream: true,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: 'hello' },
            ],
          }),
        }).then((response) => response.text());
      await post('You name conversations.');
      expect(mock.served()).toBe(0);
      await post('You are a coding agent.');
      expect(mock.served()).toBe(1);
      expect(mock.requests.map((request) => request.title)).toEqual([true, false]);
    } finally {
      await mock.close();
    }
  });

  it('a start without the mock is refused while a user config could add a provider', async () => {
    const { sandbox: prepared } = await prepare();
    await expect(
      startWithoutMock({ binary: 'not-run', sandbox: prepared, env: strays({ a: CLOSED }) }),
    ).rejects.toThrow('adds a config layer');
  });
});
