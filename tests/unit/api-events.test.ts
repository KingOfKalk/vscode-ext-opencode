// SPEC-API-02: the event stream with fake timers and a fake byte stream.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApiEvent, EventStream } from '../../src/api/events';

/** One open connection: the test pushes bytes and ends it. */
class FakeBody {
  readonly stream: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  constructor() {
    this.stream = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
    });
  }
  send(text: string): void {
    this.controller.enqueue(new TextEncoder().encode(text));
  }
  end(): void {
    this.controller.close();
  }
}

const event = (type: string, data: Record<string, unknown> = {}, id = type) =>
  `data: ${JSON.stringify({ id, type, data })}\n\n`;

function setup(options: { failOpen?: () => boolean } = {}) {
  const bodies: FakeBody[] = [];
  const events: ApiEvent[] = [];
  const log: string[] = [];
  const opened: number[] = [];
  const closed: string[] = [];
  /** For each report of data (`onData`), how many events had been delivered then. */
  const data: number[] = [];
  const stream = new EventStream({
    open: () => {
      opened.push(Date.now());
      if (options.failOpen?.()) return Promise.reject(new Error('connect ECONNREFUSED'));
      const body = new FakeBody();
      bodies.push(body);
      return Promise.resolve(body.stream);
    },
    onEvent: (e) => events.push(e),
    onData: () => data.push(events.length),
    onClose: (reason) => closed.push(reason),
    log: {
      debug: (m) => log.push(`debug ${m}`),
      warn: (m) => log.push(`warn ${m}`),
      event: (type) => log.push(`event ${type}`),
    },
  });
  return { stream, bodies, events, log, opened, closed, data };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('reading', () => {
  it('delivers the events of the stream, whole or in pieces, and ignores heartbeats', async () => {
    const { stream, bodies, events, log } = setup();
    stream.start();
    await tick();
    const body = bodies[0]!;
    body.send(': heartbeat\n\n');
    body.send(event('server.connected'));
    const text = event('session.renamed', { sessionID: 'ses_1', title: 'New' }, 'evt_2');
    body.send(text.slice(0, 20));
    await tick();
    expect(events.map((e) => e.type)).toEqual(['server.connected']);
    body.send(text.slice(20));
    await tick();
    expect(events.map((e) => e.type)).toEqual(['server.connected', 'session.renamed']);
    expect(events[1]).toMatchObject({ id: 'evt_2', data: { sessionID: 'ses_1', title: 'New' } });
    // Events are logged by type only (SPEC-PLAT-04).
    expect(log).toContain('event session.renamed');
    expect(log.join('\n')).not.toContain('New');
    stream.stop();
  });

  it('drops an event that is no JSON or has no type, with a warning, and goes on', async () => {
    const { stream, bodies, events, log } = setup();
    stream.start();
    await tick();
    bodies[0]!.send('data: not json\n\ndata: {"id":"x"}\n\n');
    bodies[0]!.send(event('session.created'));
    await tick();
    expect(events.map((e) => e.type)).toEqual(['session.created']);
    expect(log.filter((line) => line.startsWith('warn'))).toEqual([
      'warn Dropped an event that is not JSON',
      'warn Dropped an event without a type',
    ]);
    stream.stop();
  });

  it('reports data after the events of each chunk, heartbeats too, never in the middle of a message (#266)', async () => {
    const { stream, bodies, events, data } = setup();
    stream.start();
    await tick();
    const body = bodies[0]!;
    // No chunk yet: no data (0).
    expect(data).toEqual([]);
    body.send(': heartbeat\n\n');
    await tick();
    expect(data).toEqual([0]);
    // One chunk of three events: one report, after all three (n).
    body.send(event('a') + event('b') + event('c'));
    await tick();
    expect(data).toEqual([0, 3]);
    // A message cut across chunks: only once it is whole, also when its last line has ended.
    const text = event('d');
    body.send(text.slice(0, 10));
    await tick();
    body.send(text.slice(10, -1));
    await tick();
    expect(data).toEqual([0, 3]);
    body.send(text.slice(-1));
    await tick();
    expect(events.map((e) => e.type)).toEqual(['a', 'b', 'c', 'd']);
    expect(data).toEqual([0, 3, 4]);
    // A heartbeat cut in two counts once it is whole (a comment line, no message).
    body.send(': heart');
    await tick();
    expect(data).toEqual([0, 3, 4]);
    body.send('beat\n\n');
    await tick();
    expect(data).toEqual([0, 3, 4, 4]);
    // A very large event (1 MB) in many chunks: one report, at its end.
    const large = event('e', { text: 'x'.repeat(1_000_000) });
    for (let at = 0; at < large.length; at += 65_536) {
      body.send(large.slice(at, at + 65_536));
      await tick();
    }
    expect(data).toEqual([0, 3, 4, 4, 5]);
    stream.stop();
  });
});

describe('the watchdog (SPEC-API-02 AC-1)', () => {
  it('reconnects when nothing arrives for 45 s, and heartbeats keep the stream alive', async () => {
    const { stream, bodies, opened, closed } = setup();
    stream.start();
    await tick();
    expect(bodies).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      await tick(15_000);
      bodies[0]!.send(': heartbeat\n\n');
    }
    await tick();
    expect(bodies).toHaveLength(1);
    expect(closed).toEqual([]);
    await tick(44_999);
    expect(closed).toEqual([]);
    await tick(1);
    expect(closed).toEqual(['no data for 45 s']);
    // The first reconnect waits 0.5 s.
    await tick(499);
    expect(bodies).toHaveLength(1);
    await tick(1);
    expect(bodies).toHaveLength(2);
    expect(opened.at(-1)! - opened[0]!).toBe(60_000 + 45_000 + 500);
    stream.stop();
  });
});

describe('reconnecting (SPEC-API-02)', () => {
  it('backs off 0.5, 1, 2, 4 s and then every 8 s while the connection fails', async () => {
    const { stream, opened } = setup({ failOpen: () => true });
    stream.start();
    await tick();
    await tick(60_000);
    const waits = opened.slice(1).map((time, index) => time - opened[index]!);
    expect(waits.slice(0, 8)).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000, 8000]);
    stream.stop();
  });

  it('starts the back-off over when the owner says the connection is healthy, not when an event arrived', async () => {
    const { stream, bodies, opened } = setup();
    stream.start();
    await tick();
    bodies[0]!.end();
    await tick(500);
    // Events on every connection, but the owner is never satisfied (its resync keeps failing).
    bodies[1]!.send(event('server.connected'));
    await tick();
    bodies[1]!.end();
    await tick(1000);
    expect(bodies).toHaveLength(3);
    bodies[2]!.send(event('server.connected'));
    await tick();
    bodies[2]!.end();
    await tick(1999);
    expect(bodies).toHaveLength(3);
    await tick(1);
    expect(bodies).toHaveLength(4);
    // Now the owner is satisfied: the next wait is 0.5 s again.
    bodies[3]!.send(event('server.connected'));
    await tick();
    stream.healthy();
    bodies[3]!.end();
    await tick(500);
    expect(bodies).toHaveLength(5);
    expect(opened.slice(1).map((time, index) => time - opened[index]!)).toEqual([
      500, 1000, 2000, 500,
    ]);
    stream.stop();
  });

  it('delivers nothing after stop or retryNow, also not the rest of a chunk', async () => {
    for (const interrupt of ['stop', 'retryNow'] as const) {
      const delivered: string[] = [];
      const bodies: FakeBody[] = [];
      const stream: EventStream = new EventStream({
        open: () => {
          const body = new FakeBody();
          bodies.push(body);
          return Promise.resolve(body.stream);
        },
        onEvent: (e) => {
          delivered.push(e.type);
          if (delivered.length === 1) stream[interrupt]();
        },
      });
      stream.start();
      await tick();
      bodies[0]!.send(event('first') + event('second') + event('third'));
      await tick();
      expect(delivered, interrupt).toEqual(['first']);
      stream.stop();
    }
  });

  it('retryNow connects at once and starts the back-off over', async () => {
    const { stream, bodies } = setup();
    stream.start();
    await tick();
    bodies[0]!.end();
    await tick(500);
    bodies[1]!.end();
    await tick();
    expect(bodies).toHaveLength(2);
    stream.retryNow();
    await tick();
    expect(bodies).toHaveLength(3);
    stream.stop();
  });

  it('fail ends the connection like a drop, with the reason, and reconnects', async () => {
    const { stream, bodies, closed } = setup();
    stream.start();
    await tick();
    bodies[0]!.send(event('server.connected'));
    stream.fail('the resync failed');
    await tick();
    expect(closed).toEqual(['the resync failed']);
    await tick(500);
    expect(bodies).toHaveLength(2);
    stream.stop();
  });

  it('stop ends everything: no reconnect, no callback', async () => {
    const { stream, bodies, closed, events } = setup();
    stream.start();
    await tick();
    stream.stop();
    await tick(120_000);
    expect(bodies).toHaveLength(1);
    expect(closed).toEqual([]);
    expect(events).toEqual([]);
  });
});
