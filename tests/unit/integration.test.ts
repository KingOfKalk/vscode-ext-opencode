import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ConnectionRecord,
  connectionProblems,
  describeConnection,
  parseRecords,
  recordConnections,
} from '../integration/connections';
import { instancePorts, logDirs, readHostLog, readOwnLog } from '../integration/results.mjs';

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
  let stop: () => void;

  beforeEach(async () => {
    server = createServer((_request, response) => response.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    entries = [];
    stop = recordConnections((entry) => entries.push(entry));
  });

  afterEach(async () => {
    stop();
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

  it('stops recording when unsubscribed', async () => {
    stop();
    await (await fetch(`http://127.0.0.1:${String(port)}/`)).text();
    expect(entries).toEqual([]);
  });
});

describe('connectionProblems', () => {
  it('allows the loopback literals with an instance port', () => {
    const entries = [
      record({ host: '127.0.0.1', port: 4096 }),
      record({ host: '::1', port: 4097 }),
      record({ channel: 'undici:client:beforeConnect', host: '[::1]', port: 4097 }),
    ];
    expect(connectionProblems(entries, [4096, 4097])).toEqual([]);
  });

  it('fails on another port, a host name, a Unix socket and UDP', () => {
    const problems = connectionProblems(
      [
        record({ host: '127.0.0.1', port: 4096 }),
        record({ host: '127.0.0.1', port: 9 }),
        record({ host: 'localhost', port: 4096 }),
        record({ host: 'example.com' }),
        record({ path: '/run/some.sock' }),
        record({ channel: 'udp.socket', kind: 'udp' }),
      ],
      [4096],
    );
    expect(problems.map((problem) => problem.split('\n')[0])).toEqual([
      'a connection to 127.0.0.1:9 (net.client.socket), opened at:',
      'a connection to localhost:4096 (net.client.socket), opened at:',
      'a connection to example.com (net.client.socket), opened at:',
      'a connection to the socket /run/some.sock (net.client.socket), opened at:',
      'a connection to a UDP socket (udp.socket), opened at:',
    ]);
    expect(problems[0]).toContain('    at somewhere');
  });

  it('fails when nothing reached the instance: the recorder saw nothing', () => {
    expect(connectionProblems([], [4096])).toEqual([
      'no connection to the instance (ports 4096) was recorded: the recorder saw nothing',
    ]);
    expect(connectionProblems([record({ host: '127.0.0.1', port: 4096 })], [])).toEqual([
      expect.stringContaining('127.0.0.1:4096'),
      'no instance port is known',
    ]);
  });
});

describe('parseRecords', () => {
  it('reads JSON lines, and an unreadable line is a problem', () => {
    const entry = record({ host: '127.0.0.1', port: 4096 });
    const entries = parseRecords(`${JSON.stringify(entry)}\n{"chan\n`);
    expect(entries[0]).toEqual(entry);
    expect(connectionProblems(entries, [4096])[0]).toMatch(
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

  it('lists the log directories oldest first', () => {
    expect(logDirs(profile)).toEqual([]);
    write('20261203T101500/main.log', '');
    write('20261203T100000/main.log', '');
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
