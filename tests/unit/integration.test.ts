import { spawn } from 'node:child_process';
import dns from 'node:dns';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKSTOP, StepGuard } from '../contract/guard';
import {
  type ConnectionRecord,
  describeConnection,
  judgeConnections,
  parseRecords,
  type Recorder,
  recordConnections,
} from '../integration/connections';
import { guardInstance, instanceStarts, parseEnviron } from '../integration/guard';
import {
  firstLogTime,
  instancePids,
  instancePorts,
  logDirs,
  readHostLog,
  readOwnLog,
  withoutCredentials,
} from '../integration/results.mjs';

const record = (entry: Partial<ConnectionRecord>): ConnectionRecord => ({
  channel: 'net.client.socket',
  at: 0,
  stack: '    at somewhere',
  ...entry,
});

describe('recordConnections (SPEC-PLAT-05 AC-1)', () => {
  let server: Server;
  let port: number;
  let entries: ConnectionRecord[];
  let recorder: Recorder;

  beforeEach(async () => {
    server = createServer((_request, response) => response.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    entries = [];
    recorder = recordConnections((entry) => entries.push(entry));
  });

  afterEach(async () => {
    recorder.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const seen = (channel: string) =>
    entries.filter((entry) => entry.channel === channel).map(({ host, port }) => ({ host, port }));

  it('sees fetch through undici and its socket', async () => {
    await (await fetch(`http://127.0.0.1:${String(port)}/`)).text();
    expect(seen('undici:client:beforeConnect')).toEqual([{ host: '127.0.0.1', port }]);
    expect(seen('net.client.socket')).toContainEqual({ host: '127.0.0.1', port });
  });

  it('sees http.request', async () => {
    await new Promise<void>((resolve) => {
      get(`http://127.0.0.1:${String(port)}/`, (response) => {
        response.resume();
        response.on('end', resolve);
      });
    });
    expect(seen('http.client.request.start')).toEqual([{ host: '127.0.0.1', port }]);
  });

  it('sees a refused connection and a host name', async () => {
    const attempt = (options: { host: string; port: number }) =>
      new Promise<void>((resolve) => {
        const socket = connect(options);
        socket.on('connect', () => socket.end(resolve));
        socket.on('error', () => resolve());
      });
    await attempt({ host: '127.0.0.1', port: 1 });
    await attempt({ host: 'localhost', port });
    const hosts = seen('net.client.socket');
    expect(hosts).toContainEqual({ host: '127.0.0.1', port: 1 });
    expect(hosts).toContainEqual({ host: 'localhost', port: undefined });
  });

  it('sees a Unix socket', async () => {
    await new Promise<void>((resolve) => {
      connect('/nonexistent/integration.sock').on('error', () => resolve());
    });
    expect(entries).toContainEqual(
      expect.objectContaining({
        channel: 'net.client.socket',
        path: '/nonexistent/integration.sock',
      }),
    );
  });

  it('records where the connection was opened', async () => {
    await (await fetch(`http://127.0.0.1:${String(port)}/`)).text();
    expect(entries.every((entry) => entry.stack.includes('    at '))).toBe(true);
  });

  it('sees name lookups through node:dns', async () => {
    await dns.promises.lookup('localhost');
    await new Promise((resolve) => {
      dns.lookup('localhost', resolve);
    });
    expect(entries).toContainEqual(
      expect.objectContaining({ channel: 'dns.promises.lookup', kind: 'dns', host: 'localhost' }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({ channel: 'dns.lookup', kind: 'dns', host: 'localhost' }),
    );
  });

  it('wraps the resolvers too, and unwraps everything when stopped', () => {
    recorder.stop();
    const functions = () => [
      dns.lookup,
      dns.resolve4,
      dns.reverse,
      dns.promises.resolveAny,
      dns.Resolver.prototype.resolve6,
      dns.promises.Resolver.prototype.reverse,
    ];
    const originals = functions();
    recorder = recordConnections(() => {});
    functions().forEach((wrapped, index) => {
      expect(wrapped).not.toBe(originals[index]);
    });
    recorder.stop();
    expect(functions()).toEqual(originals);
    recorder = recordConnections(() => {});
  });

  it('tags what opens while a canary runs', async () => {
    recorder.stop();
    let canary: string | undefined;
    recorder = recordConnections((entry) => entries.push(entry), { tag: () => canary });
    canary = 'net.connect';
    const socket = connect(port, '127.0.0.1');
    canary = undefined;
    await new Promise<void>((resolve) => socket.on('connect', () => socket.end(resolve)));
    expect(entries).toContainEqual(
      expect.objectContaining({ host: '127.0.0.1', port, canary: 'net.connect' }),
    );
  });

  it('counts the records it could not hand on, and the connection still works', async () => {
    recorder.stop();
    recorder = recordConnections(() => {
      throw new Error('disk full');
    });
    expect(await (await fetch(`http://127.0.0.1:${String(port)}/`)).text()).toBe('ok');
    expect(recorder.failures()).toBeGreaterThan(0);
  });

  it('stops recording when unsubscribed', async () => {
    recorder.stop();
    await (await fetch(`http://127.0.0.1:${String(port)}/`)).text();
    await dns.promises.lookup('localhost');
    expect(entries).toEqual([]);
  });
});

const problemsOf = (...args: Parameters<typeof judgeConnections>) =>
  judgeConnections(...args).problems;

describe('judgeConnections', () => {
  it('allows the loopback literals with an instance port', () => {
    const entries = [
      record({ host: '127.0.0.1', port: 4096 }),
      record({ host: '::1', port: 4097 }),
      record({ channel: 'undici:client:beforeConnect', host: '[::1]', port: 4097 }),
    ];
    expect(problemsOf(entries, [4096, 4097])).toEqual([]);
  });

  it('fails on another port, a host name, a Unix socket and UDP', () => {
    const problems = problemsOf(
      [
        record({ host: '127.0.0.1', port: 4096 }),
        record({ host: '127.0.0.1', port: 9 }),
        record({ host: 'localhost', port: 4096 }),
        record({ host: 'example.com' }),
        record({ path: '/run/some.sock' }),
        record({ channel: 'udp.socket', kind: 'udp' }),
        record({ channel: 'dns.lookup', kind: 'dns', host: 'example.com' }),
      ],
      [4096],
    );
    expect(problems.map((problem) => problem.split('\n')[0])).toEqual([
      'a connection to 127.0.0.1:9 (net.client.socket), opened at:',
      'a connection to localhost:4096 (net.client.socket), opened at:',
      'a connection to example.com (net.client.socket), opened at:',
      'a connection to the socket /run/some.sock (net.client.socket), opened at:',
      'a connection to a UDP socket (udp.socket), opened at:',
      'a connection to a name lookup of example.com (dns.lookup), opened at:',
    ]);
    expect(problems[0]).toContain('    at somewhere');
  });

  it('fails when nothing reached the instance: the recorder saw nothing', () => {
    expect(problemsOf([], [4096])).toEqual([
      'no connection to the instance (ports 4096) was recorded: the recorder saw nothing',
    ]);
    expect(problemsOf([record({ host: '127.0.0.1', port: 4096 })], [])).toEqual([
      expect.stringContaining('127.0.0.1:4096'),
      'no instance port is known',
    ]);
  });

  it('names a built-in extension of VS Code as the origin, and still fails', () => {
    const stack = '    at x (/opt/vscode/resources/app/extensions/git/dist/main.js:1:1)';
    expect(problemsOf([record({ host: 'example.com', port: 443, stack })], [4096])).toEqual([
      expect.stringMatching(
        /^a connection to example\.com:443 \(net\.client\.socket\) \(from a built-in extension of VS Code\)/,
      ),
      expect.stringContaining('no connection to the instance'),
    ]);
  });

  it('needs every canary, leaves them out of the verdict and counts them', () => {
    const canaries = [
      { kind: 'net.connect', port: 5001 },
      { kind: 'fetch https', port: 5002 },
      { kind: 'dgram.send' },
    ];
    const instance = record({ host: '127.0.0.1', port: 4096 });
    const all = [
      instance,
      record({ host: '127.0.0.1', port: 5001 }),
      record({ channel: 'undici:client:beforeConnect', host: '127.0.0.1', port: 5002 }),
      record({ channel: 'udp.socket', kind: 'udp', canary: 'dgram.send' }),
    ];
    expect(judgeConnections(all, [4096], canaries)).toEqual({
      problems: [],
      counts: { total: 4, instance: 1, canaries: 3 },
    });
    expect(problemsOf([instance, all[2] as ConnectionRecord], [4096], canaries)).toEqual([
      'the canary net.connect was not recorded: the recorder does not see this kind of connection here',
      'the canary dgram.send was not recorded: the recorder does not see this kind of connection here',
    ]);
  });

  it('does not take an untagged UDP socket for the canary', () => {
    expect(
      problemsOf(
        [record({ host: '127.0.0.1', port: 4096 }), record({ channel: 'udp.socket', kind: 'udp' })],
        [4096],
        [{ kind: 'dgram.send' }],
      ).map((problem) => problem.split('\n')[0]),
    ).toEqual([
      'the canary dgram.send was not recorded: the recorder does not see this kind of connection here',
      'a connection to a UDP socket (udp.socket), opened at:',
    ]);
  });
});

describe('parseRecords', () => {
  it('reads JSON lines, and an unreadable line is a problem', () => {
    const entry = record({ host: '127.0.0.1', port: 4096 });
    const entries = parseRecords(`${JSON.stringify(entry)}\n{"chan\n`);
    expect(entries[0]).toEqual(entry);
    expect(problemsOf(entries, [4096])[0]).toMatch(
      /^a connection to \? \(an unreadable line of the record\)/,
    );
  });

  it('describes each kind of record', () => {
    expect(describeConnection(record({ host: '127.0.0.1', port: 1 }))).toBe(
      '127.0.0.1:1 (net.client.socket)',
    );
  });
});

describe('the logs of one start', () => {
  let profile: string;

  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(), 'integration-'));
  });

  afterEach(() => {
    rmSync(profile, { recursive: true });
  });

  const write = (file: string, text: string) => {
    mkdirSync(join(profile, 'logs', file, '..'), { recursive: true });
    writeFileSync(join(profile, 'logs', file), text);
  };

  it('lists the log directories of a window, oldest first', () => {
    expect(logDirs(profile)).toEqual([]);
    write('20261203T101500/window1/renderer.log', '');
    write('20261203T100000/window1/renderer.log', '');
    write('20261203T095900/cli.log', '');
    expect(logDirs(profile)).toEqual(['20261203T100000', '20261203T101500']);
  });

  it('reads the logs of one start only', () => {
    write('20261203T100000/window1/exthost/exthost.log', 'first\n');
    write('20261203T101500/window1/exthost/exthost.log', 'second\n');
    write('20261203T101500/window1/exthost/KingOfKalk.vscode-ext-opencode/OpenCode.log', 'own\n');
    write('20261203T101500/window1/exthost/other.extension/OpenCode.log', 'other\n');
    expect(readHostLog(profile, '20261203T101500')).toBe('second\n');
    expect(readOwnLog(profile, '20261203T101500')).toBe('own\n');
    expect(readOwnLog(profile, '20261203T100000')).toBe('');
  });
});

describe('the instances and times in the "OpenCode" log', () => {
  it('finds the pid of each start of the instance', () => {
    const log = [
      '2026-12-03 10:00:00.000 [info] OpenCode 2.4.3 runs at http://127.0.0.1:4096 (pid 12)',
      '2026-12-03 10:01:00.000 [info] OpenCode 2.4.3 runs at http://[::1]:4097 (pid 13)',
      '2026-12-03 10:02:00.000 [info] OpenCode 2.4.3 runs at http://127.0.0.1:4096 (pid 12)',
    ].join('\n');
    expect(instancePids(log)).toEqual([12, 13]);
  });

  it('finds the local time of the first line with a text', () => {
    const log = [
      '2026-12-03 10:00:00.000 [info] OpenCode extension 0.2.0 activated; the server starts',
      '2026-12-03 10:00:01.250 [info] Instance state: checking',
      '2026-12-03 10:00:09.000 [info] Instance state: checking',
    ].join('\n');
    expect(firstLogTime(log, 'Instance state: checking')).toBe(
      new Date(2026, 11, 3, 10, 0, 1, 250).getTime(),
    );
    expect(firstLogTime(log, 'Instance state: running')).toBeUndefined();
  });
});

describe('withoutCredentials', () => {
  it("drops OpenCode's variables and provider credentials, and keeps the rest", () => {
    expect(
      withoutCredentials({
        PATH: '/usr/bin',
        HOME: '/home/x',
        DISPLAY: ':99',
        OPENCODE_CONFIG: '/x',
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        ANTHROPIC_API_KEY: 'x',
        OPENAI_BASE_URL: 'x',
        GITHUB_TOKEN: 'x',
        AWS_SECRET_ACCESS_KEY: 'x',
        AWS_REGION: 'x',
        GOOGLE_APPLICATION_CREDENTIALS: 'x',
        AZURE_OPENAI_ENDPOINT: 'x',
      }),
    ).toEqual({ PATH: '/usr/bin', HOME: '/home/x', DISPLAY: ':99' });
  });
});

describe('instancePorts', () => {
  it('finds the port of each start of the instance', () => {
    const log = [
      '2026-12-03 10:00:00.000 [info] OpenCode 2.4.3 runs at http://127.0.0.1:4096 (pid 12)',
      '2026-12-03 10:01:00.000 [info] OpenCode 2.4.3 runs at http://[::1]:4097 (pid 13)',
      '2026-12-03 10:02:00.000 [info] OpenCode 2.4.3 runs at http://127.0.0.1:4096 (pid 14)',
      '2026-12-03 10:03:00.000 [info] Something runs at http://example.com:80 (pid 15)',
    ].join('\n');
    expect(instancePorts(log)).toEqual([4096, 4097]);
  });
});

describe('the guard of the integration run (#411)', () => {
  it('finds each start of the instance once, with its address: none, one, several', () => {
    expect(instanceStarts('')).toEqual([]);
    const line = (url: string, pid: number) =>
      `2026-12-03 10:00:00.000 [info] OpenCode 2.4.3 runs at ${url} (pid ${String(pid)})`;
    expect(instanceStarts(line('http://127.0.0.1:4096', 12))).toEqual([
      { url: 'http://127.0.0.1:4096', pid: 12 },
    ]);
    const log = [
      line('http://127.0.0.1:4096', 12),
      line('http://[::1]:4097', 13),
      line('http://127.0.0.1:4096', 12),
      // Not an instance address.
      '2026-12-03 10:03:00.000 [info] Something runs at http://example.com:80 (pid 15)',
    ].join('\n');
    expect(instanceStarts(log)).toEqual([
      { url: 'http://127.0.0.1:4096', pid: 12 },
      { url: 'http://[::1]:4097', pid: 13 },
    ]);
  });

  it('reads the environment of a process: none, one, many variables, a value with = and a very long one', () => {
    expect(parseEnviron('')).toEqual({});
    expect(parseEnviron('A=1\0')).toEqual({ A: '1' });
    const long = 'x'.repeat(100_000);
    expect(
      parseEnviron(`A=1\0OPENCODE_CONFIG_CONTENT={"a":"b=c"}\0EMPTY=\0LONG=${long}\0`),
    ).toEqual({ A: '1', OPENCODE_CONFIG_CONTENT: '{"a":"b=c"}', EMPTY: '', LONG: long });
  });

  it('the step guard counts the steps against the mock, reports the first violation and checks again after take', () => {
    let served = 0;
    const reported: string[] = [];
    const guard = new StepGuard({ served: () => served }, (violation) => reported.push(violation));
    const step = (type: string, providerID = 'mock') =>
      guard.see({ type, data: { sessionID: 'ses_1', model: { providerID } } });
    // No step: nothing to find.
    expect(guard.violation).toBeUndefined();
    served = 1;
    step('session.step.started');
    step('session.step.ended');
    expect(guard.violation).toBeUndefined();
    step('session.step.started', 'stray');
    expect(reported).toEqual([
      '#404 guard: a step of ses_1 started on the provider stray, not the mock',
    ]);
    // Seen once: the guard waits for `take`.
    step('session.step.started', 'other');
    expect(reported).toHaveLength(1);
    expect(guard.take()).toBe(reported[0]);
    expect(guard.violation).toBeUndefined();
    // Step 2 ended, but the mock served only 1.
    step('session.step.ended');
    expect(guard.violation).toBe(
      '#404 guard: step 2 of the instance ended (ses_1), but the mock LLM served 1 model requests: another provider answered',
    );
  });
});

// Reads /proc/<pid>/environ: Linux only, as the Integration job.
describe.runIf(process.platform === 'linux')('guardInstance (#411)', () => {
  const home = { home: '/nowhere/home', config: '/nowhere/home/.config' };
  const pinned = JSON.stringify({
    providers: { mock: { settings: { baseURL: 'http://127.0.0.1:9/v1' } } },
    model: 'mock/mock-model',
  });
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  /**
   * A process that runs with exactly `env`, as the extension's OpenCode would. Resolves once the
   * process has exec'd (Node's `spawn` event) and `/proc/<pid>/environ` shows its environment:
   * during the exec itself, after the old fds are closed but before the kernel records the new
   * environment, `environ` reads as empty (#421). `PATH` is always set, so it marks the end of
   * that window.
   */
  async function processWith(env: Record<string, string>): Promise<number> {
    const child = spawn('sleep', ['30'], { env: { PATH: process.env.PATH, ...env } });
    stops.push(() => child.kill('SIGKILL'));
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    const pid = child.pid!;
    const deadline = Date.now() + 2000;
    while (!readFileSync(`/proc/${String(pid)}/environ`, 'utf8').includes('PATH=')) {
      if (Date.now() > deadline) {
        throw new Error(`/proc/${String(pid)}/environ had no environment 2 s after the spawn`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return pid;
  }

  it('refuses an instance without the backstop or the mock pinned, and sends it nothing', async () => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    stops.push(() => server.close());
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const refused = async (env: Record<string, string>) =>
      guardInstance({ url, pid: await processWith(env) }, home, () => 0);
    const password = { OPENCODE_PASSWORD: 'secret' };
    await expect(refused(password)).rejects.toThrow(/gets nothing from the suite: .*HTTP_PROXY/);
    const withoutOne = Object.fromEntries(
      Object.entries(BACKSTOP).filter(([key]) => key !== 'NO_PROXY'),
    );
    await expect(
      refused({ ...withoutOne, ...password, OPENCODE_CONFIG_CONTENT: pinned }),
    ).rejects.toThrow('NO_PROXY');
    await expect(
      refused({ ...BACKSTOP, ...password, OPENCODE_CONFIG_CONTENT: '{"instructions":[]}' }),
    ).rejects.toThrow('HOME is not the sandbox home');
    expect(requests).toBe(0);
  });

  it('guards an instance with both: its own password opens the stream, and the guard sees each step', async () => {
    let authorization: string | undefined;
    const server = createServer((request, response) => {
      authorization = request.headers.authorization;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const step = (type: string) =>
        `data: ${JSON.stringify({ type, data: { sessionID: 'ses_1', model: { providerID: 'mock' } } })}\n\n`;
      response.write(step('session.step.started') + step('session.step.ended'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    stops.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const pid = await processWith({
      ...BACKSTOP,
      OPENCODE_PASSWORD: 'secret',
      OPENCODE_CONFIG_CONTENT: pinned,
    });
    // The mock served nothing: the step that ended is a violation.
    const guarded = await guardInstance({ url, pid }, home, () => 0);
    expect(authorization).toBe(`Basic ${Buffer.from('opencode:secret').toString('base64')}`);
    await vi.waitFor(() => expect(guarded.events).toHaveLength(2));
    expect(guarded.guard.violation).toBe(
      '#404 guard: step 1 of the instance ended (ses_1), but the mock LLM served 0 model requests: another provider answered',
    );
  });
});
