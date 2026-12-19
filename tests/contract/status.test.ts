// SPEC-CFG-08 (FR-CFG-04, #428) against the released OpenCode binaries: what the Status view's
// readers make of the real `GET /api/mcp`, `GET /api/provider` and `GET /api/integration` and of
// the events, through the extension's own stack (instance manager, connection, store). MCP servers
// are the stdio and loopback fixtures of the probes (#426), the provider is the mock LLM, and the
// logins are made up by the test; nothing reaches the network and the backstop of #404 is on.
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { CatalogReader } from '../../src/api/catalogReader';
import { McpReader, mcpLoginArgs } from '../../src/status/mcp';
import { ProviderReader } from '../../src/status/providers';
import { statusRows } from '../../src/status/rows';
import { format } from '../unit/l10n-format';
import { type McpHttp, startMcpHttp } from './fixtures/mcp-http';
import { assertBackstop, cleanUp, cliEnvironment, KEY_VARIABLE, sleep } from './harness';
import { addToUserConfig, localServer, remoteServer } from './mcp';
import { closeStacks, connect, type Setup, until } from './stack';
import { TARGETS } from './versions';

const https: McpHttp[] = [];
const disposables: { dispose(): void }[] = [];
afterEach(async () => {
  for (const each of disposables.splice(0)) each.dispose();
  await Promise.all(https.splice(0).map((server) => server.close()));
  await closeStacks();
  await cleanUp();
});

const TOKEN = 'probe-token-secret-123';

/** The readers log counts only: collect what they log to check that. */
function logOf(lines: string[]) {
  return {
    debug: (message: string) => lines.push(`debug ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };
}

function mcpReader(setup: Setup, lines: string[]): McpReader {
  const reader = new McpReader({
    connection: setup.connection,
    store: setup.store,
    directory: () => setup.sandbox.work,
    log: logOf(lines),
  });
  disposables.push(reader);
  return reader;
}

/** Counts the requests for `GET /api/mcp` the stack's client sends. */
function countMcpReads(setup: Setup): { count: () => number } {
  let count = 0;
  setup.network.hold = (url) => {
    if (url.pathname === '/api/mcp') count++;
    return undefined;
  };
  return { count: () => count };
}

describe.each(TARGETS)('OpenCode $version: the Status view reads', ({ binary, version }) => {
  it('SPEC-CFG-08: the view model of a connected, a failed, a needs-login and a disabled server, an error cut and redacted; a server that fails later updates without Refresh', async () => {
    const login = await startMcpHttp('unauthorized');
    https.push(login);
    const setup = await connect(binary, version, {
      beforeStart: (sandbox) =>
        addToUserConfig(sandbox, {
          connected: localServer('ok:2:Fixture title'),
          exits: localServer('exit:3'),
          // The arguments of a command that is not found are repeated in the error.
          missing: {
            type: 'local',
            command: ['/nonexistent/mcp-binary-probe', `--token=${TOKEN}`],
          },
          huge: localServer('rpcerror:50000'),
          login: remoteServer(login.url),
          off: localServer('ok:1', undefined, { disabled: true }),
          dies: localServer('die:1500'),
        }),
    });
    const lines: string[] = [];
    const reads = countMcpReads(setup);
    const reader = mcpReader(setup, lines);
    reader.setActive(true);
    const state = (name: string) =>
      reader.state.value.find((server) => server.name === name)?.state;

    // No Refresh from here on: events alone bring every state.
    await until(
      'every server but `dies` has settled',
      () =>
        ['connected', 'exits', 'missing', 'huge', 'login', 'off'].every(
          (name) => state(name) !== undefined && state(name) !== 'pending',
        ) && state('dies') !== undefined,
    );
    const rowsOf = () =>
      statusRows({
        mcp: { servers: reader.state.value, loaded: reader.state.loaded },
        providers: { list: [], loaded: false },
        canLogin: true,
        language: 'en',
        t: format,
      })[0]?.children ?? [];
    const row = (name: string) => {
      const found = rowsOf().find((each) => each.id === `mcp:${name}`);
      if (!found) throw new Error(`no row ${name}`);
      return found;
    };

    expect(row('connected')).toMatchObject({
      label: 'Fixture title',
      description: 'Connected',
      accessibleLabel: 'Fixture title, Connected',
    });
    expect(row('connected').tooltip).toContain('Configured as: connected');
    expect(row('off')).toMatchObject({ description: 'Off', icon: 'circle-slash' });
    expect(row('exits')).toMatchObject({ description: 'Failed', icon: 'error' });
    expect(row('exits').tooltip).toContain('exited with code 3');
    // `needs_auth` since the first tested version: a 401 with a `WWW-Authenticate` challenge.
    expect(row('login')).toMatchObject({ description: 'Needs login', icon: 'lock' });
    expect(row('login').tooltip).toContain('Use "Log In to MCP Server" on this row');

    // What is never shown: the token of the arguments, and 50,000 characters of an error.
    const missing = row('missing');
    expect(missing.description).toBe('Failed');
    expect(missing.tooltip).toContain('NotFound');
    expect(missing.tooltip).not.toContain(TOKEN);
    expect(reader.state.value.find((server) => server.name === 'missing')?.error).not.toContain(
      TOKEN,
    );
    const huge = row('huge');
    expect(huge.description).toBe('Failed');
    expect(huge.tooltip.length).toBeLessThan(700);
    expect(JSON.stringify(rowsOf())).not.toContain('r'.repeat(600));

    // A server that fails later: connected first, then failed, with no call of `refresh`.
    await until('`dies` has failed after it connected', () => state('dies') === 'failed');
    expect(row('dies')).toMatchObject({ description: 'Failed' });
    expect(reads.count()).toBeGreaterThanOrEqual(2);
    // The log names counts, never a server, a title, an error or the token.
    const logged = lines.join('\n');
    expect(logged).toContain('MCP servers read:');
    for (const secret of [
      TOKEN,
      'Fixture title',
      'mcp-binary-probe',
      'exited',
      'exits',
      'missing',
      'huge',
    ]) {
      expect(logged).not.toContain(secret);
    }
    expect(setup.lines.join('\n')).not.toContain(TOKEN);
  });

  it('SPEC-CFG-08: a collapsed view reads nothing while the events come; showing it reads, and a server that starts later appears with one event', async () => {
    const setup = await connect(binary, version, {
      beforeStart: (sandbox) =>
        addToUserConfig(sandbox, {
          one: localServer('ok:1'),
          slow: localServer('slow:1500'),
        }),
    });
    const reads = countMcpReads(setup);
    const reader = mcpReader(setup, []);
    // The provider check reads the catalog at connect, which starts the servers and sends events
    // that the store reports as `mcp` changes: wait for them with the view hidden.
    let events = 0;
    disposables.push(
      setup.store.onDidChange((change) => {
        if (change.kinds.has('mcp')) events++;
      }),
    );
    await until('events of the MCP servers came', () => events >= 2);
    await sleep(600);
    expect(reads.count()).toBe(0);
    expect(reader.state.loaded).toBe(false);

    reader.setActive(true);
    await until('both servers are read', () => reader.state.value.length === 2);
    expect(reads.count()).toBeGreaterThanOrEqual(1);
    // `slow` answers `initialize` after 1.5 s: it shows as starting, then connected, by events.
    await until('both servers are connected', () =>
      reader.state.value.every((server) => server.state === 'connected'),
    );

    // Collapsed again: the events of a config change are not read.
    reader.setActive(false);
    const before = reads.count();
    const base = events;
    addToUserConfig(setup.sandbox, {
      one: localServer('ok:1'),
      slow: localServer('slow:1500'),
      added: localServer('ok:1'),
    });
    await until('the change of the config reached the store', () => events > base, 20_000);
    await sleep(600);
    expect(reads.count()).toBe(before);
    expect(reader.state.value.map((server) => server.name)).toEqual(['one', 'slow']);
    reader.setActive(true);
    await until('the new server is there', () =>
      reader.state.value.some((server) => server.name === 'added'),
    );
  });

  it('SPEC-CFG-08: the providers of the real catalog with their login kinds, and no key, label or ID in the view model', async () => {
    const setup = await connect(binary, version);
    const lines: string[] = [];
    const reader = new ProviderReader({
      connection: setup.connection,
      store: setup.store,
      directory: () => setup.sandbox.work,
      log: logOf(lines),
      catalogs: new CatalogReader({ connection: setup.connection, store: setup.store }),
    });
    disposables.push(reader);
    reader.setActive(true);
    const find = (id: string) => reader.state.value.find((provider) => provider.id === id);
    await until(
      'the mock and the free provider are listed',
      () => !!find('mock') && !!find('opencode'),
    );
    // The mock has its key in an environment variable; the free provider needs no login.
    expect(find('mock')).toMatchObject({ login: 'logged-in', kinds: ['env'], name: 'Mock LLM' });
    expect(find('opencode')).toMatchObject({ login: 'free', kinds: [] });

    // A key login made by the test: the catalog events read again, with no Refresh.
    const client = setup.second();
    const directory = setup.sandbox.work;
    let known = false;
    for (let attempt = 0; attempt < 100 && !known; attempt++) {
      known = (await client.catalog(directory)).integrations.some(
        (each) => each.id === 'anthropic',
      );
      if (!known) await sleep(100);
    }
    expect(known).toBe(true);
    await client.request('POST', '/api/integration/anthropic/connect/key', {
      body: { key: 'probe-key-secret-1', label: 'my work key' },
    });
    await until('anthropic is logged in with an API key', () => {
      const found = find('anthropic');
      return found?.login === 'logged-in' && found.kinds.join() === 'key';
    });
    const everything = JSON.stringify([
      reader.state,
      statusRows({
        mcp: { servers: [], loaded: true },
        providers: { list: reader.state.value, loaded: true },
        language: 'en',
        t: format,
      }),
      lines,
    ]);
    for (const secret of ['probe-key-secret-1', 'my work key', 'cred_', KEY_VARIABLE]) {
      expect(everything, secret).not.toContain(secret);
    }
    expect(setup.lines.join('\n')).not.toContain('probe-key-secret-1');
  });

  it('SPEC-CFG-08, Q7(a): the login command of the Status view, `mcp auth <name> --server <url>` with the password in the environment, asks this instance (no real OAuth server, no LLM)', async () => {
    const login = await startMcpHttp('unauthorized');
    https.push(login);
    const setup = await connect(binary, version, {
      beforeStart: (sandbox) =>
        addToUserConfig(sandbox, { 'needs login': remoteServer(login.url) }),
    });
    const instance = setup.manager.instance;
    if (!instance) throw new Error('no instance');
    // The server is known to this instance, and to no other: it is the only one that lists it.
    const reader = mcpReader(setup, []);
    reader.setActive(true);
    await until('the server needs a login', () =>
      reader.state.value.some(
        (server) => server.name === 'needs login' && server.state !== 'pending',
      ),
    );

    const env = { ...cliEnvironment(setup.sandbox), OPENCODE_PASSWORD: instance.password };
    assertBackstop(env);
    const run = (name: string, timeout: number) => {
      const args = mcpLoginArgs(name, instance.url);
      // The password is in the environment only, never in the arguments.
      expect(args.join(' ')).not.toContain(instance.password);
      const finished = spawnSync(binary, args, {
        cwd: setup.sandbox.work,
        env,
        encoding: 'utf8',
        input: '',
        timeout,
      });
      return `${finished.stdout}\n${finished.stderr}`;
    };

    // A name this instance does not have: its list is the one the command reads.
    const unknown = run('no such server; $(touch x)', 15_000);
    expect(unknown).toContain('MCP server not found: no such server; $(touch x)');
    // A name that only this instance has (a name with a space is one argument) is found, whatever
    // the command makes of it next: it needs a real OAuth server and a browser to go on.
    const known = run('needs login', 5000);
    expect(known).not.toContain('MCP server not found');
    expect(known).not.toContain(instance.password);
  });
});
