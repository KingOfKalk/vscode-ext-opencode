// The canaries of the network test (SPEC-PLAT-05 AC-1): one connection of each kind of
// shared.mjs `CANARIES` to a loopback port of the runner, where nothing answers but a close, and
// a lookup of a loopback address. The
// runner fails the phase if the recorder missed one, so a recorder that is blind to a kind of
// connection on some VS Code (its Node) cannot pass. No VS Code API here.
import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { CANARIES, type CanaryKind, type CanaryPorts } from './shared.mjs';

const HOST = '127.0.0.1';
const WAIT_MS = 5000;

/** Resolves when an emitter closes or fails, or after a while; then destroys it. */
function settle(target: {
  once(event: string, listener: () => void): unknown;
  destroy(): unknown;
}): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      target.destroy();
      resolve();
    };
    const timer = setTimeout(done, WAIT_MS);
    target.once('close', done);
    target.once('error', done);
  });
}

/**
 * Opens the connection of one canary. Everything that publishes happens before this returns, so
 * a tag set around the call reaches the records of the synchronous channels.
 */
function open(kind: CanaryKind, port: number): Promise<void> {
  switch (kind) {
    case 'net.connect':
      return settle(net.connect(port, HOST));
    case 'net.Socket.connect':
      return settle(new net.Socket().connect(port, HOST));
    case 'tls.connect':
      return settle(tls.connect({ host: HOST, port, rejectUnauthorized: false }));
    case 'http.get':
      return settle(http.get({ host: HOST, port, path: '/' }));
    case 'https.get':
      return settle(https.get({ host: HOST, port, path: '/', rejectUnauthorized: false }));
    case 'fetch http':
    case 'fetch https': {
      const scheme = kind === 'fetch http' ? 'http' : 'https';
      return fetch(`${scheme}://${HOST}:${String(port)}/`, {
        signal: AbortSignal.timeout(WAIT_MS),
      }).then(
        () => undefined,
        () => undefined,
      );
    }
    case 'dns.lookup':
      // An address: answered without a name server.
      return new Promise((resolve) => {
        dns.lookup(HOST, () => resolve());
      });
    case 'dgram.send': {
      const socket = dgram.createSocket('udp4');
      return new Promise((resolve) => {
        socket.send('canary', port, HOST, () => {
          socket.close();
          resolve();
        });
      });
    }
  }
}

/**
 * Runs every canary in turn. `tag` is set to the kind while its connection is opened.
 * @param ports the port of each canary, from the runner
 */
export async function runCanaries(
  ports: CanaryPorts,
  tag: (kind: CanaryKind | undefined) => void,
): Promise<void> {
  for (const kind of CANARIES) {
    tag(kind);
    let opened: Promise<void>;
    try {
      opened = open(kind, ports[kind] ?? 0);
    } finally {
      tag(undefined);
    }
    await opened;
  }
}
