// The network test of SPEC-PLAT-05 AC-1 (NFR-SEC-04): records every outgoing connection of the
// process it runs in, through Node's diagnostics channels, and judges them. The Integration
// driver (driver.ts) runs it in the extension host of a real VS Code, next to the installed
// extension; nothing of it ships in the .vsix. No VS Code API here: the unit tests run it in Node.
//
// What it sees (decision 6 of #14: the extension host only, OpenCode's own connections are not
// checked):
// - `net.client.socket`: every client socket that connects (TCP, TLS included, and Unix sockets);
//   per attempt the address and port (`connectionAttempt`), a host name before its lookup;
// - `undici:client:beforeConnect`: `fetch` and `WebSocket`, also over TLS;
// - `http.client.request.start`: `http.request` and `https.request`;
// - `udp.socket`: any UDP socket.
// Name lookups (DNS) are not seen.
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { ClientRequest } from 'node:http';
import type { Socket } from 'node:net';

export interface ConnectionRecord {
  /** The diagnostics channel that saw it. */
  channel: string;
  /** A host name or an IP address; for a Unix socket its path is in `path`. */
  host?: string;
  port?: number;
  path?: string;
  /** Set for what has no address at all, e.g. a UDP socket. */
  kind?: 'udp';
  /** Milliseconds since the epoch. */
  at: number;
  /** Where it was opened, for the report: the stack of the call that published it. */
  stack: string;
}

/** The loopback literals the instance URL may have (SPEC-INST-03): `localhost` is not one. */
const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]']);

function stack(): string {
  return (new Error().stack ?? '').split('\n').slice(2, 14).join('\n');
}

/** The port of a `host:port` value, or of the default port of the protocol. */
function hostAndPort(value: string, protocol: string | undefined) {
  const match = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(value);
  const fallback = protocol === 'https:' || protocol === 'wss:' ? 443 : 80;
  return { host: match?.[1] ?? value, port: match?.[2] ? Number(match[2]) : fallback };
}

/**
 * Subscribes to the channels and hands every connection to `record`, also while it fails (a
 * refused connection is still an attempt). Returns the unsubscribe.
 */
export function recordConnections(record: (entry: ConnectionRecord) => void): () => void {
  const add = (entry: Omit<ConnectionRecord, 'at' | 'stack'>, trace: string) => {
    try {
      record({ ...entry, at: Date.now(), stack: trace });
    } catch {
      // A recorder that throws must not break the connection it watches.
    }
  };

  const onSocket = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    const trace = stack();
    // A host name: the lookup names it before the address it resolves to is tried.
    socket.on(
      'lookup',
      (_error: Error | null, _address: string, _family: unknown, host: string) => {
        add({ channel: 'net.client.socket', host }, trace);
      },
    );
    socket.on('connectionAttempt', (address: string, port: number | undefined) => {
      // A Unix socket or a named pipe is an attempt without a port; the address is its path.
      add(
        port === undefined
          ? { channel: 'net.client.socket', path: address }
          : { channel: 'net.client.socket', host: address, port },
        trace,
      );
    });
  };
  const onUndici = (message: unknown) => {
    const { connectParams } = message as {
      connectParams: { hostname: string; port: string | number; protocol: string };
    };
    const { hostname, port, protocol } = connectParams;
    add(
      {
        channel: 'undici:client:beforeConnect',
        host: hostname,
        port: port === '' ? hostAndPort('', protocol).port : Number(port),
      },
      stack(),
    );
  };
  const onRequest = (message: unknown) => {
    const { request } = message as { request: ClientRequest };
    const header = request.getHeader('host');
    const { host, port } = hostAndPort(
      typeof header === 'string' ? header : request.host,
      request.protocol,
    );
    add({ channel: 'http.client.request.start', host, port }, stack());
  };
  const onUdp = () => {
    add({ channel: 'udp.socket', kind: 'udp' }, stack());
  };

  const subscriptions: [string, (message: unknown) => void][] = [
    ['net.client.socket', onSocket],
    ['undici:client:beforeConnect', onUndici],
    ['http.client.request.start', onRequest],
    ['udp.socket', onUdp],
  ];
  for (const [name, listener] of subscriptions) subscribe(name, listener);
  return () => {
    for (const [name, listener] of subscriptions) unsubscribe(name, listener);
  };
}

/** One line per record, for a report. */
export function describeConnection(entry: ConnectionRecord): string {
  const target =
    entry.path !== undefined
      ? `the socket ${entry.path}`
      : entry.kind === 'udp'
        ? 'a UDP socket'
        : `${entry.host ?? '?'}${entry.port === undefined ? '' : `:${String(entry.port)}`}`;
  return `${target} (${entry.channel})`;
}

/**
 * SPEC-PLAT-05 AC-1: the problems of the connections of one session. Every connection must go to a
 * loopback literal and one of the instance's ports; a host name (even `localhost`), another port,
 * a Unix socket or UDP is a problem. Without any connection to the instance the recorder saw
 * nothing, which is a problem too: the test would pass without testing.
 * @param ports the ports of the instances of this session
 */
export function connectionProblems(
  entries: readonly ConnectionRecord[],
  ports: readonly number[],
): string[] {
  const allowed = (entry: ConnectionRecord) =>
    entry.path === undefined &&
    entry.kind === undefined &&
    entry.host !== undefined &&
    LOOPBACK.has(entry.host) &&
    entry.port !== undefined &&
    ports.includes(entry.port);
  const problems = entries
    .filter((entry) => !allowed(entry))
    .map(
      (entry) =>
        `a connection to ${describeConnection(entry)}, opened at:\n${entry.stack.replace(/^/gm, '  ')}`,
    );
  if (ports.length === 0) problems.push('no instance port is known');
  else if (!entries.some(allowed)) {
    problems.push(
      `no connection to the instance (ports ${ports.join(', ')}) was recorded: the recorder saw nothing`,
    );
  }
  return problems;
}

/**
 * Reads a file of JSON lines as written by the driver. A line that cannot be read becomes a record
 * that `connectionProblems` never allows: it may have been a connection.
 */
export function parseRecords(text: string): ConnectionRecord[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line): ConnectionRecord => {
      try {
        return JSON.parse(line) as ConnectionRecord;
      } catch {
        return { channel: 'an unreadable line of the record', at: 0, stack: line };
      }
    });
}
