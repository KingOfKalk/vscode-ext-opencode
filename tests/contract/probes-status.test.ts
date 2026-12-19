// Probes for the Status view of v1.0.0 (#426, part of #20): what OpenCode reports about MCP servers
// (`GET /api/mcp`, `mcp.status.changed`) and about provider logins (`GET /api/integration`,
// `GET /api/provider`), before the view is built (FR-CFG-04, SPEC-CFG-08, SPEC-INST-05). The
// results are written into docs/specs/client-instructions-config.md (SPEC-CFG-08), api-client-state.md (the event row) and
// instance-lifecycle.md (SPEC-INST-05); the processes of MCP servers at stop are probed in
// tests/lifecycle/lifecycle.test.ts. The test names are cited by their start.
//
// Everything is local: the MCP servers are the stdio fixture and loopback HTTP endpoints, the
// provider is the mock LLM, the logins are made up by the probe (a value that is no credential of
// anyone), and the backstop of #404 is on for every start.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { type McpHttp, startMcpHttp } from './fixtures/mcp-http';
import {
  assertBackstop,
  cleanUp,
  cliEnvironment,
  eventually,
  KEY_VARIABLE,
  prepare,
  type Instance,
  type Sandbox,
  sleep,
  startOpencode,
} from './harness';
import {
  addToUserConfig,
  at,
  describeEvent,
  listMcp,
  localServer,
  type McpServer,
  mcpByName,
  mcpEvents,
  newMarker,
  remoteServer,
  settledMcp,
} from './mcp';
import { processesWith } from './processes';
import { atLeast, TARGETS } from './versions';

const https: McpHttp[] = [];
afterEach(async () => {
  await Promise.all(https.splice(0).map((server) => server.close()));
  await cleanUp();
});

async function http(
  mode: Parameters<typeof startMcpHttp>[0],
  options?: { size?: number; tools?: number },
) {
  const server = await startMcpHttp(mode, options);
  https.push(server);
  return server;
}

const state = (server: McpServer | undefined) => server?.status.status;

/** Starts an instance whose user config has `servers`; returns it with an event stream. */
async function startWith(
  binary: string,
  servers: Record<string, unknown> | undefined,
  options: {
    args?: string[];
    env?: Record<string, string | undefined>;
    extra?: Record<string, unknown>;
  } = {},
) {
  const { sandbox } = await prepare();
  if (servers !== undefined || options.extra !== undefined) {
    addToUserConfig(sandbox, servers, options.extra);
  }
  const instance = await startOpencode({ binary, sandbox, args: options.args, env: options.env });
  const stream = await instance.events();
  return { sandbox, instance, stream, work: sandbox.work };
}

describe.each(TARGETS)('OpenCode $version', ({ binary, version }) => {
  // ---------------------------------------------------------------------------------------------
  // P1: the states
  // ---------------------------------------------------------------------------------------------

  describe('P1 (SPEC-CFG-08): the states of GET /api/mcp', () => {
    it('a server is connected, disabled, failed, needs_auth or pending: `status` is an object with `status`, and `error` only for failed and needs_auth; `title` is the server`s own, `integrationID` only a remote server has; the list is sorted by name and the read does not wait for a starting server', async () => {
      const login = await http('unauthorized');
      const marker = { off: newMarker(), starting: newMarker() };
      const { instance, work } = await startWith(binary, {
        connected: localServer('ok:3:Fixture title'),
        plain: localServer('ok:1'),
        off: localServer('ok:1', marker.off, { disabled: true }),
        exits: localServer('exit:3'),
        missing: { type: 'local', command: ['/nonexistent/mcp-binary-probe'] },
        login: remoteServer(login.url),
        starting: localServer('hang', marker.starting),
      });
      const first = await listMcp(instance, work);
      expect(first.location).toEqual({ directory: work });
      const servers = await settledMcp(
        instance,
        work,
        'every server but `starting` has settled',
        (list) =>
          ['connected', 'plain', 'off', 'exits', 'missing', 'login'].every(
            (name) => list[name] !== undefined && state(list[name]) !== 'pending',
          ),
      );
      const started = Date.now();
      const { data } = await listMcp(instance, work);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(data.map((server) => server.name)).toEqual([
        'connected',
        'exits',
        'login',
        'missing',
        'off',
        'plain',
        'starting',
      ]);

      expect(servers.connected).toEqual({
        name: 'connected',
        title: 'Fixture title',
        status: { status: 'connected' },
      });
      expect(servers.plain).toEqual({ name: 'plain', status: { status: 'connected' } });
      expect(servers.off).toEqual({ name: 'off', status: { status: 'disabled' } });
      expect(servers.starting).toEqual({ name: 'starting', status: { status: 'pending' } });
      expect(servers.exits?.status).toEqual({
        status: 'failed',
        error:
          'Connection closed: MCP server process exited with code 3: mcp-stdio fixture: exiting at once',
      });
      expect(servers.missing?.status).toEqual({
        status: 'failed',
        // The command and its arguments are joined with a space: no argument leaves one behind.
        error: 'NotFound: ChildProcess.spawn (/nonexistent/mcp-binary-probe )',
      });
      expect(servers.login?.status).toEqual({ status: 'needs_auth', error: 'Unauthorized' });
      expect(servers.login?.integrationID).toMatch(/^mcp_[0-9a-f]{16}$/);
      expect(servers.login?.title).toBeUndefined();
      // Only these keys, and a local server has no integrationID.
      for (const server of data) {
        expect(
          Object.keys(server).filter(
            (key) => !['name', 'title', 'integrationID', 'status'].includes(key),
          ),
        ).toEqual([]);
        if (server.name !== 'login') expect(server.integrationID).toBeUndefined();
      }
      // A disabled server starts no process; the one that hangs has one.
      expect(await processesWith(marker.off)).toEqual([]);
      expect((await processesWith(marker.starting)).length).toBe(1);
      // The discovery stayed on this machine: the 401 fixture saw OpenCode, nothing else was asked.
      expect(login.requests.length).toBeGreaterThan(0);
      expect(
        login.requests.every((request) => String(request.headers.host).startsWith('127.0.0.1:')),
      ).toBe(true);
    });

    it('a remote server that answers is connected with an integrationID and no title unless it names one', async () => {
      const remote = await http('ok', { tools: 2 });
      const { instance, work } = await startWith(binary, { remote: remoteServer(remote.url) });
      await listMcp(instance, work);
      const servers = await settledMcp(
        instance,
        work,
        'remote is connected',
        (list) => state(list.remote) === 'connected',
      );
      expect(servers.remote?.integrationID).toMatch(/^mcp_[0-9a-f]{16}$/);
      expect(servers.remote?.title).toBeUndefined();
      expect(servers.remote?.status).toEqual({ status: 'connected' });
      // `tools/list` ran: there is no tool count in /api (F2), only the server's state.
      expect(remote.requests.some((request) => request.body.includes('tools/list'))).toBe(true);
    });

    it('a 401 with `oauth: false` is `needs_auth` from 2.4.6 on and `failed` before (the error text is the same)', async () => {
      const login = await http('unauthorized');
      const { instance, work } = await startWith(binary, {
        noOauth: remoteServer(login.url, { oauth: false }),
      });
      await listMcp(instance, work);
      const servers = await settledMcp(instance, work, 'the 401 is read', (list) => {
        const found = state(list.noOauth);
        return found !== undefined && found !== 'pending';
      });
      expect(servers.noOauth?.status).toEqual({
        status: atLeast(version, '2.4.6') ? 'needs_auth' : 'failed',
        error: 'Version negotiation failed: the server requires authorization (HTTP 401)',
      });
    });

    it('a startup that does not end is pending until `timeout.startup`, then failed with "Request timed out"; a server slower than the timeout is failed too', async () => {
      const { instance, work, stream } = await startWith(binary, {
        hangs: localServer('hang', undefined, { timeout: { startup: 1000 } }),
        slow: localServer('slow:2500', undefined, { timeout: { startup: 500 } }),
      });
      await listMcp(instance, work);
      const from = stream.mark();
      await eventually('both are pending', async () => {
        const list = await mcpByName(instance, work);
        return state(list.hangs) === 'pending' ? true : undefined;
      });
      const servers = await settledMcp(
        instance,
        work,
        'both have timed out',
        (list) => state(list.hangs) === 'failed' && state(list.slow) === 'failed',
        30_000,
      );
      expect(servers.hangs?.status).toEqual({ status: 'failed', error: 'Request timed out' });
      expect(servers.slow?.status).toEqual({ status: 'failed', error: 'Request timed out' });
      await eventually('an event', () => (mcpEvents(stream, from).length > 0 ? true : undefined));
    });
  });

  // ---------------------------------------------------------------------------------------------
  // P2: refresh
  // ---------------------------------------------------------------------------------------------

  describe('P2 (SPEC-CFG-08): when the servers start and what the events say', () => {
    it.each([
      '/api/mcp',
      '/api/mcp/resource',
      '/api/provider',
      '/api/integration',
      '/api/agent',
      '/api/config',
      '/api/model',
    ])('the first read of a location starts its servers: GET %s', async (route) => {
      const marker = newMarker();
      const { instance, stream, work } = await startWith(binary, {
        one: localServer('ok:1', marker),
      });
      expect(await processesWith(marker)).toEqual([]);
      const read = await instance.api('GET', `${route}${at(work)}`);
      expect(read.status).toBe(200);
      if (route === '/api/mcp') {
        // The read that starts the servers does not list them yet.
        expect(read.body.data).toEqual([]);
      }
      await eventually('the server runs', async () =>
        (await processesWith(marker)).length === 1 ? true : undefined,
      );
      await eventually('an event names it', () =>
        mcpEvents(stream).some((event) => event.data?.server === 'one') ? true : undefined,
      );
      expect(
        (
          await settledMcp(
            instance,
            work,
            'it is connected',
            (list) => state(list.one) === 'connected',
          )
        ).one,
      ).toBeDefined();
    });

    const quiet: [string, (instance: Instance, sandbox: Sandbox) => Promise<unknown>][] = [
      ['no read at all', () => Promise.resolve()],
      [
        'GET /api/session',
        async (instance: Instance, sandbox: Sandbox) =>
          instance.api('GET', `/api/session${at(sandbox.work)}`),
      ],
      [
        'POST /api/session',
        async (instance: Instance, sandbox: Sandbox) =>
          instance.api('POST', '/api/session', { location: { directory: sandbox.work } }),
      ],
    ];
    it.each(quiet)('nothing starts them: %s', async (_name, act) => {
      const marker = newMarker();
      const { sandbox } = await prepare();
      addToUserConfig(sandbox, { one: localServer('ok:1', marker) });
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      await act(instance, sandbox);
      await sleep(2000);
      expect(mcpEvents(stream)).toEqual([]);
      expect(await processesWith(marker)).toEqual([]);
    });

    it('every transition is an event with the location, and a poll sees no state without an event: pending, then connected (also late), failed after a timeout, failed when the process dies later', async () => {
      const login = await http('unauthorized');
      const { instance, stream, work } = await startWith(binary, {
        quick: localServer('ok:1'),
        late: localServer('slow:1500'),
        dies: localServer('die:1500'),
        hangs: localServer('hang', undefined, { timeout: { startup: 1000 } }),
        exits: localServer('exit:3'),
        off: localServer('ok:1', undefined, { disabled: true }),
        login: remoteServer(login.url),
      });
      const names = ['dies', 'exits', 'hangs', 'late', 'login', 'off', 'quick'];
      const seen: Record<string, { state: string; at: number }[]> = {};
      const poll = async () => {
        const list = await mcpByName(instance, work);
        for (const name of names) {
          const now = state(list[name]);
          if (now === undefined) continue;
          const history = (seen[name] ??= []);
          if (history.at(-1)?.state !== now) history.push({ state: now, at: Date.now() });
        }
        return list;
      };
      const first = await poll();
      expect(Object.keys(first)).toEqual([]);
      const end = Date.now() + 30_000;
      for (;;) {
        const list = await poll();
        if (state(list.dies) === 'failed' && state(list.hangs) === 'failed') break;
        if (Date.now() > end) throw new Error('the servers did not settle');
        await sleep(40);
      }
      await sleep(500);
      await poll();

      // The stream may be behind (CONTRACT_STREAM_DELAY_MS): wait for an event per state seen.
      const events = await eventually('an event for every state the poll saw', () => {
        const found = mcpEvents(stream);
        const enough = names.every(
          (name) =>
            found.filter((event) => event.data.server === name).length >= (seen[name]?.length ?? 0),
        );
        return enough ? found : undefined;
      });
      // Each carries the location of the read and only `server` as data.
      for (const event of events) {
        expect((event as { location?: unknown }).location).toEqual({ directory: work });
        expect(Object.keys(event.data as object)).toEqual(['server']);
        expect(names).toContain(event.data.server);
      }
      const byServer = (name: string) => events.filter((event) => event.data.server === name);
      const finalState: Record<string, string> = {
        dies: 'failed',
        exits: 'failed',
        hangs: 'failed',
        late: 'connected',
        login: 'needs_auth',
        off: 'disabled',
        quick: 'connected',
      };
      for (const name of names) {
        expect(seen[name]?.at(-1)?.state).toBe(finalState[name]);
        // At least one event per state the poll saw, and none of the states came without one.
        expect(byServer(name).length).toBeGreaterThanOrEqual(seen[name]?.length ?? 0);
        const last = byServer(name).at(-1);
        expect(last).toBeDefined();
        expect(Number(last?.created)).toBeGreaterThanOrEqual((seen[name]?.at(-1)?.at ?? 0) - 1500);
      }
      // The ones that start slowly or die show both states.
      expect(seen.late?.map((entry) => entry.state)).toEqual(['pending', 'connected']);
      expect(seen.dies?.map((entry) => entry.state).filter((entry) => entry !== 'pending')).toEqual(
        ['connected', 'failed'],
      );
      expect(seen.hangs?.map((entry) => entry.state)).toEqual(['pending', 'failed']);
      expect(byServer('dies').length).toBeGreaterThanOrEqual(2);
      expect(new Set(events.map(describeEvent))).toEqual(
        new Set(names.map((name) => `${name}@${work}`)),
      );
    });

    it('a server of a second location is started again for that location, with its own events', async () => {
      const marker = newMarker();
      const { sandbox, instance, stream, work } = await startWith(binary, {
        one: localServer('ok:1', marker),
      });
      const other = `${sandbox.root}/other`;
      await instance.api('POST', '/api/session', { location: { directory: work } });
      await listMcp(instance, work);
      await settledMcp(instance, work, 'connected', (list) => state(list.one) === 'connected');
      expect((await processesWith(marker)).length).toBe(1);
      mkdirSync(other);
      // Longer than CONTRACT_STREAM_DELAY_MS: the events of the first location have arrived.
      await sleep(1500);
      const from = stream.mark();
      await listMcp(instance, other);
      await settledMcp(
        instance,
        other,
        'connected there',
        (list) => state(list.one) === 'connected',
      );
      expect((await processesWith(marker)).length).toBe(2);
      const there = await eventually('an event of the second location', () => {
        const found = mcpEvents(stream, from).map(describeEvent);
        return found.length > 0 ? found : undefined;
      });
      expect(new Set(there)).toEqual(new Set([`one@${other}`]));
    });

    it('a change of the user config is read without a restart: `config.updated`, the new server starts, the removed one is gone from the list and its process ends', async () => {
      const marker = { keep: newMarker(), gone: newMarker(), added: newMarker() };
      const { sandbox, instance, stream, work } = await startWith(binary, {
        keep: localServer('ok:1', marker.keep),
        gone: localServer('ok:1', marker.gone),
      });
      await listMcp(instance, work);
      await settledMcp(
        instance,
        work,
        'both connected',
        (list) => state(list.keep) === 'connected' && state(list.gone) === 'connected',
      );
      const from = stream.mark();
      addToUserConfig(sandbox, {
        keep: localServer('ok:1', marker.keep),
        added: localServer('ok:1', marker.added),
      });
      await eventually('config.updated', () =>
        stream.events.slice(from).some((event) => event.type === 'config.updated')
          ? true
          : undefined,
      );
      const servers = await settledMcp(
        instance,
        work,
        'the list follows the config',
        (list) => state(list.added) === 'connected' && list.gone === undefined,
      );
      expect(Object.keys(servers).sort()).toEqual(['added', 'keep']);
      await eventually('an event names the added server', () =>
        mcpEvents(stream, from).some((event) => event.data.server === 'added') ? true : undefined,
      );
      await eventually('the removed server ends', async () =>
        (await processesWith(marker.gone)).length === 0 ? true : undefined,
      );
      expect((await processesWith(marker.added)).length).toBe(1);
      expect((await processesWith(marker.keep)).length).toBe(1);
    });

    it('a remote server that goes away later stays connected and no event says so (a gap: the view can only know on the next read of a failed call)', async () => {
      const remote = await http('ok');
      const { instance, stream, work } = await startWith(binary, {
        remote: remoteServer(remote.url),
      });
      await listMcp(instance, work);
      await settledMcp(instance, work, 'connected', (list) => state(list.remote) === 'connected');
      // Longer than CONTRACT_STREAM_DELAY_MS: the events of the start have arrived before the mark.
      await sleep(1500);
      const from = stream.mark();
      await remote.close();
      await sleep(4000);
      expect(state((await mcpByName(instance, work)).remote)).toBe('connected');
      expect(mcpEvents(stream, from)).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // P3: sizes, and what an error carries
  // ---------------------------------------------------------------------------------------------

  describe('P3 (SPEC-CFG-08): 0, 1, n and very large', () => {
    it.each([
      ['no `mcp` in the config', undefined],
      ['an empty `mcp.servers`', {}],
    ])(
      '0 servers: %s lists none, before and after the read that starts them, and sends no event',
      async (_name, servers) => {
        const { instance, stream, work } = await startWith(binary, servers);
        expect((await listMcp(instance, work)).data).toEqual([]);
        await sleep(1500);
        expect((await listMcp(instance, work)).data).toEqual([]);
        expect(mcpEvents(stream)).toEqual([]);
      },
    );

    it.each([1, 3, 20])(
      '%i servers are all listed, sorted by name, all connected, each with a process',
      async (count) => {
        const marker = newMarker();
        const config: Record<string, unknown> = {};
        for (let n = 1; n <= count; n += 1)
          config[`s${String(n).padStart(2, '0')}`] = localServer('ok:2', marker);
        const { instance, stream, work } = await startWith(binary, config);
        await listMcp(instance, work);
        const started = Date.now();
        const servers = await settledMcp(
          instance,
          work,
          `${String(count)} servers connected`,
          (list) =>
            Object.values(list).length === count &&
            Object.values(list).every((server) => state(server) === 'connected'),
          40_000,
        );
        console.log(
          `${version}: ${String(count)} servers connected after ${String(Date.now() - started)} ms`,
        );
        expect(Object.keys(servers)).toEqual(Object.keys(config));
        expect((await processesWith(marker)).length).toBe(count);
        // Every server has at least one event, none from another location.
        const named = await eventually('every server has an event', () => {
          const found = new Set(mcpEvents(stream).map((event) => event.data.server));
          return found.size === count ? [...found].sort() : undefined;
        });
        expect(named).toEqual(Object.keys(config));
      },
    );

    it('a server name of 1,000 characters is listed and named in its events as it is', async () => {
      const name = `n${'x'.repeat(999)}`;
      const { instance, stream, work } = await startWith(binary, {
        [name]: localServer('ok:1'),
        short: localServer('ok:1'),
      });
      await listMcp(instance, work);
      const servers = await settledMcp(
        instance,
        work,
        'both connected',
        (list) => state(list[name]) === 'connected' && state(list.short) === 'connected',
      );
      expect(Object.keys(servers).sort()).toEqual(['short', name].sort());
      await eventually('an event names it', () =>
        mcpEvents(stream).some((event) => event.data.server === name) ? true : undefined,
      );
    });

    it('an error of 50,000 characters from the server is not cut by OpenCode; the text a process writes to stderr is cut to about 1,000 characters', async () => {
      const { instance, work } = await startWith(binary, {
        big: localServer('rpcerror:50000'),
        noisy: localServer('stderr:50000'),
      });
      await listMcp(instance, work);
      const servers = await settledMcp(
        instance,
        work,
        'both failed',
        (list) => state(list.big) === 'failed' && state(list.noisy) === 'failed',
      );
      expect(servers.big?.status.error).toBe('r'.repeat(50_000));
      const noisy = servers.noisy?.status.error ?? '';
      expect(noisy.startsWith('Connection closed: MCP server process exited with code 1: ')).toBe(
        true,
      );
      expect(noisy.length).toBeGreaterThan(1000);
      expect(noisy.length).toBeLessThan(1200);
    });

    it('the body of an HTTP 500 is part of the error from 2.4.6 on (50,000 characters, not cut); 2.4.1 names only the status', async () => {
      const remote = await http('error', { size: 50_000 });
      const { instance, work } = await startWith(binary, { remote: remoteServer(remote.url) });
      await listMcp(instance, work);
      const servers = await settledMcp(
        instance,
        work,
        'failed',
        (list) => state(list.remote) === 'failed',
        40_000,
      );
      const error = servers.remote?.status.error ?? '';
      if (atLeast(version, '2.4.6')) {
        expect(error).toBe(
          `Error POSTing to endpoint: server error ${'x'.repeat(50_000)} (HTTP 500)`,
        );
      } else {
        expect(error).toBe(
          'Version negotiation failed: the server answered the probe with HTTP 500',
        );
      }
    });

    it('what an error repeats of the config: the command and its arguments (not found) and an invalid URL, in full; never an `environment` value, a header value or the token of a URL that was reached', async () => {
      const login = await http('unauthorized');
      const refused = await http('ok');
      const refusedUrl = `${refused.url}?token=probe-url-token-3`;
      await refused.close();
      const { instance, work } = await startWith(
        binary,
        {
          args: {
            type: 'local',
            command: ['/nonexistent/mcp-binary-probe', '--token=probe-arg-token-1'],
            environment: { PROBE_ENV: 'probe-env-value-2' },
          },
          exits: localServer('exit:2', undefined, {
            environment: { PROBE_ENV: 'probe-env-value-2' },
          }),
          invalid: { type: 'remote', url: 'not a url?token=probe-invalid-token-4' },
          login: remoteServer(`${login.url}?token=probe-url-token-5`, {
            headers: { Authorization: 'Bearer probe-header-token-6' },
          }),
          refused: remoteServer(refusedUrl, {
            headers: { Authorization: 'Bearer probe-header-token-7' },
          }),
        },
        { args: ['--print-logs'], env: { OPENCODE_LOG_LEVEL: 'DEBUG' } },
      );
      await listMcp(instance, work);
      const servers = await settledMcp(instance, work, 'all settled', (list) =>
        ['args', 'exits', 'invalid', 'login', 'refused'].every(
          (name) => list[name] !== undefined && state(list[name]) !== 'pending',
        ),
      );
      const errors = Object.fromEntries(
        Object.entries(servers).map(([name, server]) => [name, server.status.error ?? '']),
      );
      expect(errors.args).toBe(
        'NotFound: ChildProcess.spawn (/nonexistent/mcp-binary-probe --token=probe-arg-token-1)',
      );
      expect(errors.invalid).toBe('Invalid MCP server URL: not a url?token=probe-invalid-token-4');
      const all = JSON.stringify(errors);
      for (const value of [
        'probe-env-value-2',
        'probe-url-token-3',
        'probe-url-token-5',
        'probe-header-token-6',
        'probe-header-token-7',
      ]) {
        expect(all).not.toContain(value);
      }
      // The header did reach the server: it is the value that must not come back.
      expect(
        login.requests.some(
          (request) => request.headers.authorization === 'Bearer probe-header-token-6',
        ),
      ).toBe(true);
      // OpenCode's own log, at DEBUG, repeats none of the values of `environment` and `headers`.
      for (const value of ['probe-env-value-2', 'probe-header-token-6', 'probe-header-token-7']) {
        expect(instance.stderr()).not.toContain(value);
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  // P5: provider logins
  // ---------------------------------------------------------------------------------------------

  describe('P5 (SPEC-CFG-08): provider logins', () => {
    /** The catalog loads in the background: the first read is empty, then it fills. */
    async function catalog(instance: Instance, directory: string) {
      const first = await instance.api('GET', `/api/integration${at(directory)}`);
      await instance.api('GET', `/api/provider${at(directory)}`);
      await eventually('the integration and provider catalogs are loaded', async () => {
        const read = await instance.api('GET', `/api/integration${at(directory)}`);
        const ids = (read.body.data as { id: string }[]).map((entry) => entry.id);
        const loaded = ids.includes('mock') && ids.includes('anthropic');
        const active = await instance.api('GET', `/api/provider${at(directory)}`);
        const ready = (active.body.data as { id: string }[]).some((entry) => entry.id === 'mock');
        return loaded && ready ? true : undefined;
      });
      return first;
    }
    const entry = <T>(record: Record<string, T>, id: string): T => {
      const found = record[id];
      if (found === undefined) throw new Error(`no entry `);
      return found;
    };
    interface Integration {
      id: string;
      methods: { id?: string; type: string }[];
      connections: { type: string; status?: unknown }[];
    }
    const integrations = async (
      instance: Instance,
      directory: string,
    ): Promise<Record<string, Integration>> =>
      Object.fromEntries(
        (
          (await instance.api('GET', `/api/integration${at(directory)}`)).body.data as Integration[]
        ).map((entry) => [entry.id, entry]),
      );
    const providers = async (instance: Instance, directory: string): Promise<Record<string, any>> =>
      Object.fromEntries(
        (
          (await instance.api('GET', `/api/provider${at(directory)}`)).body.data as { id: string }[]
        ).map((entry) => [entry.id, entry]),
      );
    const bodies = async (instance: Instance, directory: string) =>
      JSON.stringify([
        (await instance.api('GET', `/api/integration${at(directory)}`)).body,
        (await instance.api('GET', `/api/provider${at(directory)}`)).body,
      ]);

    it('with no login: the first read of the catalog is empty; the mock (env key) and the free `opencode` provider are the active providers, both `enabled`; `opencode` has no connection', async () => {
      const { instance, work } = await startWith(binary, undefined);
      const first = await catalog(instance, work);
      expect(first.body.data).toEqual([]);
      const active = await providers(instance, work);
      expect(Object.keys(active).sort()).toEqual(['mock', 'opencode']);
      expect(active.mock).toMatchObject({ activation: 'enabled', name: 'Mock LLM' });
      expect(active.mock.integrationID).toBeUndefined();
      expect(active.opencode).toMatchObject({
        activation: 'enabled',
        integrationID: 'opencode',
        settings: { apiKey: 'public' },
      });
      const found = await integrations(instance, work);
      expect(entry(found, 'mock').connections).toEqual([{ type: 'env', name: KEY_VARIABLE }]);
      expect(entry(found, 'opencode').connections).toEqual([]);
      expect(
        entry(found, 'opencode').methods.map((method: { type: string }) => method.type),
      ).toEqual(['key', 'env', 'oauth']);
    });

    it('a key login is a `credential` connection with `method: key`, the credential ID and the label the user typed, and no `status`; the provider turns `auto`; no response and no log line repeats the key', async () => {
      const { instance, work } = await startWith(binary, undefined, {
        args: ['--print-logs'],
        env: { OPENCODE_LOG_LEVEL: 'DEBUG' },
      });
      await catalog(instance, work);
      expect(
        (
          await instance.api('POST', '/api/integration/anthropic/connect/key', {
            key: 'probe-key-secret-1',
            label: 'my work key',
          })
        ).status,
      ).toBe(204);
      const found = await integrations(instance, work);
      expect(entry(found, 'anthropic').connections).toEqual([
        {
          type: 'credential',
          id: expect.stringMatching(/^cred_/),
          label: 'my work key',
          method: 'key',
        },
      ]);
      expect((await providers(instance, work)).anthropic).toMatchObject({
        activation: 'auto',
        integrationID: 'anthropic',
      });
      expect(await bodies(instance, work)).not.toContain('probe-key-secret-1');
      expect(instance.stderr()).not.toContain('probe-key-secret-1');
    });

    it('an OAuth credential (made by the probe, valid or expired) is a `credential` connection with `method: oauth`; the tokens are in no response of the catalog and in no log line; no case of this probe makes a `status` of `needs_auth` (that needs a refresh that fails: not offline)', async () => {
      const { instance, work } = await startWith(binary, undefined, {
        args: ['--print-logs'],
        env: { OPENCODE_LOG_LEVEL: 'DEBUG' },
      });
      await catalog(instance, work);
      const found = await integrations(instance, work);
      const method = (id: string) =>
        entry(found, id).methods.find((entry: { type: string }) => entry.type === 'oauth');
      const oauth = (id: string, label: string, expires: number, tag: string) =>
        instance.api('POST', '/api/credential', {
          integrationID: id,
          label,
          value: {
            type: 'oauth',
            methodID: method(id)?.id,
            refresh: `probe-refresh-${tag}`,
            access: `probe-access-${tag}`,
            expires,
          },
        });
      expect(
        (await oauth('digitalocean', 'my oauth login', Date.now() + 86_400_000, 'valid')).status,
      ).toBe(200);
      expect((await oauth('opencode', 'my expired login', 1000, 'expired')).status).toBe(200);
      const after = await integrations(instance, work);
      expect(entry(after, 'digitalocean').connections).toEqual([
        {
          type: 'credential',
          id: expect.stringMatching(/^cred_/),
          label: 'my oauth login',
          method: 'oauth',
        },
      ]);
      expect(entry(after, 'opencode').connections).toEqual([
        {
          type: 'credential',
          id: expect.stringMatching(/^cred_/),
          label: 'my expired login',
          method: 'oauth',
        },
      ]);
      const everything = await bodies(instance, work);
      for (const value of [
        'probe-refresh-valid',
        'probe-access-valid',
        'probe-refresh-expired',
        'probe-access-expired',
      ]) {
        expect(everything).not.toContain(value);
        expect(instance.stderr()).not.toContain(value);
      }
      expect((await providers(instance, work)).digitalocean).toMatchObject({ activation: 'auto' });
      for (const entry of Object.values(after)) {
        for (const connection of entry.connections) expect(connection.status).toBeUndefined();
      }
    });

    it('an external credential is a `credential` connection with `method: external`', async () => {
      const { instance, work } = await startWith(binary, undefined);
      await catalog(instance, work);
      const found = await integrations(instance, work);
      const method = entry(found, 'amazon-bedrock').methods.find(
        (entry: { type: string }) => entry.type === 'external',
      );
      expect(
        (
          await instance.api('POST', '/api/credential', {
            integrationID: 'amazon-bedrock',
            label: 'my profile',
            value: { type: 'external', methodID: method?.id },
          })
        ).status,
      ).toBe(200);
      expect(entry(await integrations(instance, work), 'amazon-bedrock').connections).toEqual([
        {
          type: 'credential',
          id: expect.stringMatching(/^cred_/),
          label: 'my profile',
          method: 'external',
        },
      ]);
    });

    it('a key in the environment is an `env` connection with the variable name and no value, for a catalog provider (`auto`) and a configured one (`enabled`)', async () => {
      const { sandbox } = await prepare();
      addToUserConfig(sandbox, undefined, {
        providers: {
          keyed: {
            name: 'Env keyed',
            env: ['PROBE_ENV_KEY'],
            package: '@opencode/ai/providers/openai-compatible',
            settings: { baseURL: 'http://127.0.0.1:9/v1' },
            models: { m: { name: 'M', limit: { context: 1000, output: 100 } } },
          },
        },
      });
      const instance = await startOpencode({
        binary,
        sandbox,
        args: ['--print-logs'],
        env: {
          OPENCODE_LOG_LEVEL: 'DEBUG',
          PROBE_ENV_KEY: 'probe-env-key-1',
          OPENAI_API_KEY: 'probe-openai-env-2',
        },
      });
      await catalog(instance, sandbox.work);
      const found = await integrations(instance, sandbox.work);
      expect(entry(found, 'keyed').connections).toEqual([{ type: 'env', name: 'PROBE_ENV_KEY' }]);
      expect(entry(found, 'openai').connections).toEqual([{ type: 'env', name: 'OPENAI_API_KEY' }]);
      const active = await providers(instance, sandbox.work);
      expect(active.keyed.activation).toBe('enabled');
      expect(active.openai.activation).toBe('auto');
      for (const value of ['probe-env-key-1', 'probe-openai-env-2']) {
        expect(await bodies(instance, sandbox.work)).not.toContain(value);
        expect(instance.stderr()).not.toContain(value);
      }
    });

    it('a provider with only a `baseURL` needs no login: `enabled`, no connection, the key method only; its config `headers` come back in clear text in /api/provider', async () => {
      const { sandbox } = await prepare();
      addToUserConfig(sandbox, undefined, {
        providers: {
          local: {
            name: 'Local model',
            package: '@opencode/ai/providers/openai-compatible',
            settings: { baseURL: 'http://127.0.0.1:9/v1' },
            headers: { 'X-Probe': 'probe-config-header-1' },
            models: { m: { name: 'M', limit: { context: 1000, output: 100 } } },
          },
        },
      });
      const instance = await startOpencode({ binary, sandbox });
      await catalog(instance, sandbox.work);
      const found = await integrations(instance, sandbox.work);
      expect(entry(found, 'local').connections).toEqual([]);
      expect(entry(found, 'local').methods.map((method: { type: string }) => method.type)).toEqual([
        'key',
      ]);
      const active = await providers(instance, sandbox.work);
      expect(active.local).toMatchObject({
        activation: 'enabled',
        name: 'Local model',
        settings: { baseURL: 'http://127.0.0.1:9/v1' },
        headers: { 'X-Probe': 'probe-config-header-1' },
      });
    });

    it('`disabled_providers` takes a provider out of /api/provider (also the free one), and /api/integration still lists it', async () => {
      const { instance, work } = await startWith(binary, undefined, {
        extra: { disabled_providers: ['opencode', 'anthropic'] },
      });
      await catalog(instance, work);
      await eventually('the providers are loaded', async () =>
        Object.keys(await providers(instance, work)).length > 0 ? true : undefined,
      );
      expect(Object.keys(await providers(instance, work))).toEqual(['mock']);
      const found = await integrations(instance, work);
      expect(entry(found, 'opencode')).toBeDefined();
      expect(entry(found, 'anthropic')).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------------------------
  // P6: the command to log in to an MCP server
  // ---------------------------------------------------------------------------------------------

  describe('P6 (SPEC-CFG-08): the MCP login command', () => {
    const cli = (sandbox: Sandbox, args: string[]) => {
      const env = cliEnvironment(sandbox);
      assertBackstop(env);
      const run = spawnSync(binary, args, {
        cwd: sandbox.work,
        env,
        encoding: 'utf8',
        input: '',
        timeout: 30_000,
      });
      return { status: run.status, stdout: run.stdout, stderr: run.stderr };
    };

    it('`opencode mcp auth --help` exists offline and takes the server name as an optional argument; `opencode mcp --help` lists `auth`', async () => {
      const { sandbox } = await prepare();
      const auth = cli(sandbox, ['mcp', 'auth', '--help']);
      expect(auth.status).toBe(0);
      expect(auth.stdout).toContain('opencode mcp auth [flags] [<name>]');
      expect(auth.stdout).toContain('Authenticate with an OAuth-capable remote MCP server');
      // `--server` is a global flag of the command: the login of the Status view targets an instance (Q7(a)).
      expect(auth.stdout).toContain('--server');
      const mcp = cli(sandbox, ['mcp', '--help']);
      expect(mcp.status).toBe(0);
      expect(mcp.stdout).toMatch(/\n {2}auth\s+/);
      expect(mcp.stdout).toMatch(/\n {2}list\s+/);
    });
  });
});
