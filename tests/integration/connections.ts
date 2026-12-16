// The network test of SPEC-PLAT-05 AC-1 (NFR-SEC-04): records every outgoing connection and name
// lookup of the process it runs in, and judges them. The Integration driver (driver.ts) runs it in
// the extension host of a real VS Code, next to the installed extension; nothing of it ships in
// the .vsix. No VS Code API here: the unit tests run it in Node.
//
// What it sees (decision 6 of #14: the extension host only, OpenCode's own connections are not
// checked), through Node's diagnostics channels:
// - `net.client.socket`: client sockets, per attempt the address and port (`connectionAttempt`),
//   a host name before its lookup, Unix sockets with their path. Which sockets publish it depends
//   on Node: the Node of VS Code 1.149 publishes it for every socket that connects (TLS included),
//   Node 20 only from `net.connect`. The canaries of driver.ts find out on every run;
// - `undici:client:beforeConnect`: `fetch` and `WebSocket`, also over TLS;
// - `http.client.request.start`: `http.request` and `https.request`;
// - `udp.socket`: every UDP socket;
// and by wrapping the functions of `node:dns` (`lookup*`, `resolve*`, `reverse`, also on
// `dns.promises` and both `Resolver` prototypes): every name lookup through them.
// Not seen: worker threads (their own channels and modules), child processes (OpenCode itself),
// and native code that opens sockets without Node.
import dns from 'node:dns';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { ClientRequest } from 'node:http';
import type { Socket } from 'node:net';

export interface ConnectionRecord {
  /** The diagnostics channel that saw it, or `dns.<function>`. */
  channel: string;
  /** A host name or an IP address; for a Unix socket its path is in `path`. */
  host?: string;
  port?: number;
  path?: string;
  /** Set for what has no address to allow: a UDP socket or a name lookup. */
  kind?: 'udp' | 'dns';
  /** The canary (driver.ts) that opened it, if one was running. */
  canary?: string;
  /** Milliseconds since the epoch. */
  at: number;
  /** Where it was opened, for the report: the stack of the call that published it. */
  stack: string;
}

export interface Recorder {
  /** Unsubscribes and unwraps. */
  stop(): void;
  /** How many records could not be handed on (e.g. not written): each is a problem. */
  failures(): number;
}

type Entry = Omit<ConnectionRecord, 'at' | 'stack' | 'canary'>;

/** The loopback literals the instance URL may have (SPEC-INST-03): `localhost` is not one. */
const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]']);

function stack(): string {
  return (new Error().stack ?? '').split('\n').slice(3, 15).join('\n');
}

/** The port of a `host:port` value, or of the default port of the protocol. */
function hostAndPort(value: string, protocol: string | undefined) {
  const match = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(value);
  const fallback = protocol === 'https:' || protocol === 'wss:' ? 443 : 80;
  return { host: match?.[1] ?? value, port: match?.[2] ? Number(match[2]) : fallback };
}

/** The function names of `node:dns` that look up names or addresses. */
const LOOKUP = /^(lookup|resolve|reverse)/;

type Functions = Record<string, unknown>;

/**
 * Wraps the lookup functions of an object; returns the unwrap. A wrapper records the first
 * argument (the name or address) and calls the original.
 */
function wrapLookups(target: Functions, prefix: string, add: (entry: Entry) => void): () => void {
  const originals: [string, unknown][] = [];
  for (const name of Object.getOwnPropertyNames(target)) {
    const original = target[name];
    if (!LOOKUP.test(name) || typeof original !== 'function') continue;
    originals.push([name, original]);
    target[name] = function (this: unknown, ...args: unknown[]): unknown {
      add({ channel: `${prefix}.${name}`, kind: 'dns', host: String(args[0]) });
      return (original as (...values: unknown[]) => unknown).apply(this, args);
    };
  }
  return () => {
    for (const [name, original] of originals) target[name] = original;
  };
}

/**
 * Subscribes to the channels, wraps `node:dns` and hands every connection and lookup to `record`,
 * also while it fails (a refused connection is still an attempt). `tag` names the canary that runs
 * at the moment, if any; it is read when a channel publishes.
 */
export function recordConnections(
  record: (entry: ConnectionRecord) => void,
  { tag = () => undefined }: { tag?: () => string | undefined } = {},
): Recorder {
  let failures = 0;
  const add = (entry: Entry, trace = stack(), canary = tag()) => {
    try {
      record({
        ...entry,
        ...(canary === undefined ? {} : { canary }),
        at: Date.now(),
        stack: trace,
      });
    } catch {
      // A recorder that throws must not break the connection it watches; the run fails instead.
      failures++;
    }
  };

  const onSocket = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    const trace = stack();
    const canary = tag();
    // A host name: the lookup names it before the address it resolves to is tried.
    socket.on(
      'lookup',
      (_error: Error | null, _address: string, _family: unknown, host: string) => {
        add({ channel: 'net.client.socket', host }, trace, canary);
      },
    );
    socket.on('connectionAttempt', (address: string, port: number | undefined) => {
      // A Unix socket or a named pipe is an attempt without a port; the address is its path.
      add(
        port === undefined
          ? { channel: 'net.client.socket', path: address }
          : { channel: 'net.client.socket', host: address, port },
        trace,
        canary,
      );
    });
  };
  const onUndici = (message: unknown) => {
    const { connectParams } = message as {
      connectParams: { hostname: string; port: string | number; protocol: string };
    };
    const { hostname, port, protocol } = connectParams;
    add({
      channel: 'undici:client:beforeConnect',
      host: hostname,
      port: port === '' ? hostAndPort('', protocol).port : Number(port),
    });
  };
  const onRequest = (message: unknown) => {
    const { request } = message as { request: ClientRequest };
    const header = request.getHeader('host');
    const { host, port } = hostAndPort(
      typeof header === 'string' ? header : request.host,
      request.protocol,
    );
    add({ channel: 'http.client.request.start', host, port });
  };
  const onUdp = () => {
    add({ channel: 'udp.socket', kind: 'udp' });
  };

  const subscriptions: [string, (message: unknown) => void][] = [
    ['net.client.socket', onSocket],
    ['undici:client:beforeConnect', onUndici],
    ['http.client.request.start', onRequest],
    ['udp.socket', onUdp],
  ];
  for (const [name, listener] of subscriptions) subscribe(name, listener);
  const lookup = (entry: Entry) => add(entry);
  const unwraps = [
    wrapLookups(dns, 'dns', lookup),
    wrapLookups(dns.promises, 'dns.promises', lookup),
    wrapLookups(dns.Resolver.prototype as unknown as Functions, 'dns.Resolver', lookup),
    wrapLookups(
      dns.promises.Resolver.prototype as unknown as Functions,
      'dns.promises.Resolver',
      lookup,
    ),
  ];
  return {
    stop: () => {
      for (const [name, listener] of subscriptions) unsubscribe(name, listener);
      for (const unwrap of unwraps) unwrap();
    },
    failures: () => failures,
  };
}

/** One line per record, for a report. */
export function describeConnection(entry: ConnectionRecord): string {
  const target =
    entry.path !== undefined
      ? `the socket ${entry.path}`
      : entry.kind === 'udp'
        ? 'a UDP socket'
        : entry.kind === 'dns'
          ? `a name lookup of ${entry.host ?? '?'}`
          : `${entry.host ?? '?'}${entry.port === undefined ? '' : `:${String(entry.port)}`}`;
  return `${target} (${entry.channel})`;
}

/** The stack of a record points into a built-in extension of VS Code. */
const BUILT_IN = /[\\/]resources[\\/]app[\\/]extensions[\\/]/i;

/** A canary of driver.ts: its kind, and the loopback port it connects to (none for UDP). */
export interface Canary {
  kind: string;
  port?: number;
}

export interface Verdict {
  problems: string[];
  /** All records, those to an instance port, and those of the canaries. */
  counts: { total: number; instance: number; canaries: number };
}

/**
 * SPEC-PLAT-05 AC-1: the problems of the connections of one session. Every connection must go to a
 * loopback literal and one of the instance's ports; a host name (even `localhost`), another port,
 * a Unix socket, UDP or a name lookup is a problem. Without any connection to the instance the
 * recorder saw nothing, which is a problem too: the test would pass without testing.
 *
 * The canaries are the control: each must have been recorded (to its own port, or tagged for UDP),
 * else the recorder is blind to that kind of connection on this Node. Their records are left out.
 * @param ports the ports of the instances of this session
 */
export function judgeConnections(
  entries: readonly ConnectionRecord[],
  ports: readonly number[],
  canaries: readonly Canary[] = [],
): Verdict {
  const loopback = (entry: ConnectionRecord) =>
    entry.path === undefined &&
    entry.kind === undefined &&
    entry.host !== undefined &&
    LOOPBACK.has(entry.host);
  const canaryPorts = new Set(canaries.flatMap(({ port }) => (port === undefined ? [] : [port])));
  const isCanary = (entry: ConnectionRecord) =>
    entry.canary !== undefined ||
    (loopback(entry) && entry.port !== undefined && canaryPorts.has(entry.port));
  const allowed = (entry: ConnectionRecord) =>
    loopback(entry) && entry.port !== undefined && ports.includes(entry.port);

  const problems = canaries
    .filter(
      ({ kind, port }) =>
        !entries.some((entry) =>
          port === undefined ? entry.canary === kind : loopback(entry) && entry.port === port,
        ),
    )
    .map(
      ({ kind }) =>
        `the canary ${kind} was not recorded: the recorder does not see this kind of connection here`,
    );
  const rest = entries.filter((entry) => !isCanary(entry));
  problems.push(
    ...rest
      .filter((entry) => !allowed(entry))
      .map((entry) => {
        const origin = BUILT_IN.test(entry.stack) ? ' (from a built-in extension of VS Code)' : '';
        const where = entry.stack.replace(/^/gm, '  ');
        return `a connection to ${describeConnection(entry)}${origin}, opened at:\n${where}`;
      }),
  );
  if (ports.length === 0) problems.push('no instance port is known');
  else if (!rest.some(allowed)) {
    problems.push(
      `no connection to the instance (ports ${ports.join(', ')}) was recorded: the recorder saw nothing`,
    );
  }
  return {
    problems,
    counts: {
      total: entries.length,
      instance: rest.filter(allowed).length,
      canaries: entries.length - rest.length,
    },
  };
}

/**
 * Reads a file of JSON lines as written by the driver. A line that cannot be read becomes a record
 * that `judgeConnections` never allows: it may have been a connection.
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
