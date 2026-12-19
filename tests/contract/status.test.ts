// SPEC-CFG-08 (FR-CFG-04, #428) against the released OpenCode binaries: what the Status view's
// readers make of the real `GET /api/mcp`, `GET /api/provider` and `GET /api/integration` and of
// the events, through the extension's own stack (instance manager, connection, store). MCP servers
// are the stdio and loopback fixtures of the probes (#426), the provider is the mock LLM, and the
// logins are made up by the test; nothing reaches the network and the backstop of #404 is on.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  // SPEC-CFG-08 AC-1
  it('SPEC-CFG-08: the view model of a connected, a failed, a needs-login and a disabled server, an error cut and redacted; a server that fails later updates without Refresh', async () => {
    const login = await startMcpHttp('unauthorized');
    https.push(login);
    const setup = await connect(binary, version, {
      beforeStart: (sandbox) =>
        addToUserConfig(sandbox, {
          connected: localServer('ok:2:Fixture title'),
          exits: localServer('exit:3'),
          // The arguments of a command that is not found are repeated in the error.
          missing2: {
            type: 'local',
            // The flag and its value are two arguments.
            command: ['/nonexistent/mcp-binary-probe', '--token', TOKEN],
          },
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
        ['connected', 'exits', 'missing', 'missing2', 'huge', 'login', 'off'].every(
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
    // The flag and its value as two arguments: the value is not shown either.
    const missing2 = row('missing2');
    expect(missing2.description).toBe('Failed');
    expect(missing2.tooltip).toContain('NotFound');
    expect(missing2.tooltip).not.toContain(TOKEN);
    expect(reader.state.value.find((server) => server.name === 'missing2')?.error).not.toContain(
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

  it('SPEC-CFG-08, Q7(a): `mcp auth <name> --server <url>` asks this instance: its user and project servers are found by a CLI that has no configuration of its own, and the same CLI without `--server` finds none (no real OAuth server, no LLM)', async () => {
    const login = await startMcpHttp('unauthorized');
    https.push(login);
    const setup = await connect(binary, version, {
      beforeStart: (sandbox) => {
        addToUserConfig(sandbox, { 'user server': remoteServer(login.url) });
        // A server of the project, in the workspace folder the instance runs in.
        writeFileSync(
          join(sandbox.work, 'opencode.json'),
          JSON.stringify({ mcp: { servers: { 'project server': remoteServer(login.url) } } }),
        );
      },
    });
    const instance = setup.manager.instance;
    if (!instance) throw new Error('no instance');
    const reader = mcpReader(setup, []);
    reader.setActive(true);
    await until('both servers are listed and settled', () =>
      ['user server', 'project server'].every((name) =>
        reader.state.value.some((server) => server.name === name && server.state !== 'pending'),
      ),
    );

    // A CLI of its own: its home, its XDG folders and its working folder hold no configuration, so
    // the only place that knows the servers is the instance.
    const alone = mkdtempSync(join(setup.sandbox.root, 'cli-'));
    const elsewhere = join(alone, 'elsewhere');
    mkdirSync(elsewhere);
    const bare = {
      ...cliEnvironment(setup.sandbox),
      HOME: alone,
      USERPROFILE: alone,
      XDG_CONFIG_HOME: join(alone, 'config'),
      XDG_DATA_HOME: join(alone, 'data'),
      XDG_STATE_HOME: join(alone, 'state'),
      XDG_CACHE_HOME: join(alone, 'cache'),
    };
    const withPassword = { ...bare, OPENCODE_PASSWORD: instance.password };
    assertBackstop(withPassword);
    const run = (
      args: string[],
      options: { cwd: string; env: Record<string, string>; timeout: number },
    ) => {
      expect(args.join(' ')).not.toContain(instance.password);
      const finished = spawnSync(binary, args, {
        cwd: options.cwd,
        env: options.env,
        encoding: 'utf8',
        input: '',
        timeout: options.timeout,
      });
      const output = `${finished.stdout}\n${finished.stderr}`;
      expect(output).not.toContain(instance.password);
      return output;
    };
    const asked = (name: string, cwd: string, timeout = 4000) =>
      run(mcpLoginArgs(name, instance.url), { cwd, env: withPassword, timeout });
    const notFound = (name: string) => `MCP server not found: ${name}`;

    // The user's server is found from a folder that holds no configuration.
    const user = asked('user server', elsewhere);
    expect(user, user).toContain('Starting authorization');
    expect(user, user).not.toContain('MCP server not found');
    // The project's server is found from the session root folder, where the instance runs.
    const project = asked('project server', setup.sandbox.work);
    expect(project, project).toContain('Starting authorization');
    expect(project, project).not.toContain('MCP server not found');
    // From another folder the command asks for that location: the project's server is not there.
    const other = asked('project server', elsewhere);
    expect(other, other).toContain(notFound('project server'));
    // A name this instance does not have, with what a shell would run: never run, never found.
    const unknown = asked('no such server; $(touch x)', setup.sandbox.work);
    expect(unknown).toContain(notFound('no such server; $(touch x)'));
    expect(existsSync(join(setup.sandbox.work, 'x'))).toBe(false);

    // The control: the same CLI, the same folder, without `--server` (its own private server, so
    // that no background service is left behind): the user's server is not there.
    const control = run(['mcp', 'auth', 'user server', '--standalone'], {
      cwd: elsewhere,
      env: bare,
      timeout: 30_000,
    });
    expect(control, control).toContain(notFound('user server'));

    // `--` before a name that starts with `-`: OpenCode takes the name as it is, not as an option.
    for (const name of ['-dashed', '--server', '--']) {
      const dashed = asked(name, setup.sandbox.work, 15_000);
      expect(dashed, dashed).toContain(notFound(name));
    }
  });
});
