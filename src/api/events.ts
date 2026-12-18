// The event stream (SPEC-API-02): one `GET /api/event` connection per instance, read as SSE. A
// watchdog ends a stream that is silent for 45 s (OpenCode sends a heartbeat every 15 s), and every
// end, whatever the reason, is followed by a reconnect with the back-off 0.5, 1, 2, 4 and then 8 s.
// The stream has no replay: whoever owns it resyncs after every (re)connect (SPEC-API-05).
//
// No VS Code API here, and the connection comes in as a function, so the unit tests drive it with
// fake timers and a fake byte stream.
import { OpenCodeError } from './errors';
import { isRecord, type Json } from './json';
import { SseParser } from './sse';

/** No byte for this long: the stream is dead (SPEC-API-02 AC-1). */
export const WATCHDOG_MS = 45_000;
/** The waits before reconnect attempts 1, 2, 3, 4 and later (SPEC-API-02). */
export const BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;

/** One event as OpenCode sends it: `{id, created, type, data: {...}}`. Only `type` is required. */
export interface ApiEvent {
  type: string;
  id?: string;
  created?: number;
  data: Json;
  /** The whole decoded object, for readers of fields this type does not name (`durable`, ...). */
  raw: Json;
}

export interface StreamLog {
  debug(message: string): void;
  warn(message: string): void;
  /** One event at trace, by type only (SPEC-PLAT-04). */
  event(type: string): void;
}

export interface StreamOptions {
  /** Opens the response body of `GET /api/event`; rejects if it cannot. */
  open(signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  onEvent(event: ApiEvent): void;
  /** The HTTP response arrived. The first event of a stream is `server.connected`. */
  onOpen?(): void;
  /**
   * Bytes arrived and every message they completed was delivered (`onEvent`), with no message
   * begun and not ended: any byte counts, a heartbeat too (#266).
   */
  onData?(): void;
  /** The stream ended or could not be opened; the reconnect is already scheduled. */
  onClose?(reason: string, error?: unknown): void;
  log?: StreamLog;
  watchdogMs?: number;
  backoffMs?: readonly number[];
}

/** One connection attempt. */
interface Attempt {
  controller: AbortController;
  generation: number;
  /** Why this side ended the attempt (the watchdog, `fail`); unset if the server or network did. */
  endedBy: string | undefined;
}

export class EventStream {
  private attempt: Attempt | undefined;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  /** Attempts since the last `healthy` in a row: picks the wait of the next one. */
  private failures = 0;
  private running = false;
  private generation = 0;
  private readonly watchdogMs: number;
  private readonly backoff: readonly number[];

  constructor(private readonly options: StreamOptions) {
    this.watchdogMs = options.watchdogMs ?? WATCHDOG_MS;
    this.backoff = options.backoffMs ?? BACKOFF_MS;
  }

  get active(): boolean {
    return this.running;
  }

  /** Connects, and keeps reconnecting until `stop`. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.failures = 0;
    void this.connect();
  }

  /** Ends the connection and every timer; no callback runs after this. */
  stop(): void {
    this.running = false;
    this.generation++;
    this.attempt?.controller.abort();
    this.attempt = undefined;
    clearTimeout(this.watchdog);
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
  }

  /**
   * Ends the current connection from this side (the owner's resync failed): the usual end, with
   * `reason`, then the reconnect with its back-off. Nothing happens while no connection is open.
   */
  fail(reason: string): void {
    if (!this.attempt || this.attempt.endedBy !== undefined) return;
    this.attempt.endedBy = reason;
    this.attempt.controller.abort();
  }

  /**
   * The owner is satisfied with the connection (its resync worked): the back-off starts over. An
   * event alone does not count, or a server whose snapshot routes fail would be asked again every
   * 0.5 s for ever.
   */
  healthy(): void {
    this.failures = 0;
  }

  /** "Retry": an attempt now instead of after the wait; the back-off starts over. */
  retryNow(): void {
    if (!this.running) return;
    this.generation++;
    this.attempt?.controller.abort();
    clearTimeout(this.watchdog);
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    this.failures = 0;
    void this.connect();
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    const controller = new AbortController();
    const attempt: Attempt = { controller, generation, endedBy: undefined };
    this.attempt = attempt;
    const current = () => this.running && this.generation === generation;
    let reason: string;
    let error: unknown;
    try {
      // A server that accepts the connection and then says nothing is as dead as a silent stream.
      this.arm(attempt);
      const body = await this.options.open(controller.signal);
      if (!current()) {
        void body.cancel().catch(() => undefined);
        return;
      }
      this.options.onOpen?.();
      this.arm(attempt);
      reason = await this.read(body, attempt);
    } catch (caught) {
      if (!current()) return;
      error = caught;
      reason =
        attempt.endedBy ??
        (caught instanceof OpenCodeError ? `${caught.type}: ${caught.message}` : String(caught));
    }
    if (!current()) return;
    clearTimeout(this.watchdog);
    controller.abort();
    const delay = this.backoff[Math.min(this.failures, this.backoff.length - 1)] ?? 8_000;
    this.failures++;
    this.options.log?.debug(
      `Event stream ended (${reason}); reconnecting in ${String(delay / 1000)} s`,
    );
    this.options.onClose?.(reason, error);
    if (!current()) return;
    this.reconnect = setTimeout(() => {
      this.reconnect = undefined;
      if (current()) void this.connect();
    }, delay);
  }

  /** Reads until the body ends or the watchdog or `stop` aborts it; resolves the reason. */
  private async read(body: ReadableStream<Uint8Array>, attempt: Attempt): Promise<string> {
    const reader = body.getReader();
    const abort = () => void reader.cancel().catch(() => undefined);
    attempt.controller.signal.addEventListener('abort', abort, { once: true });
    const decoder = new TextDecoder();
    const parser = new SseParser();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return attempt.endedBy ?? 'the server closed the stream';
        if (this.generation !== attempt.generation) return 'stopped';
        this.arm(attempt);
        for (const message of parser.push(decoder.decode(value, { stream: true }))) {
          // A callback may have stopped or restarted the stream: nothing is delivered after that.
          if (this.generation !== attempt.generation) return 'stopped';
          this.deliver(message.data);
        }
        if (this.generation !== attempt.generation) return 'stopped';
        if (parser.between) this.options.onData?.();
      }
    } catch (error) {
      if (attempt.endedBy !== undefined) return attempt.endedBy;
      throw error;
    } finally {
      attempt.controller.signal.removeEventListener('abort', abort);
    }
  }

  /** (Re)starts the watchdog: any byte, also a `: heartbeat` comment, proves the stream is alive. */
  private arm(attempt: Attempt): void {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      if (this.generation !== attempt.generation) return;
      attempt.endedBy = `no data for ${String(this.watchdogMs / 1000)} s`;
      attempt.controller.abort();
    }, this.watchdogMs);
  }

  private deliver(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      this.options.log?.warn('Dropped an event that is not JSON');
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      this.options.log?.warn('Dropped an event without a type');
      return;
    }
    const event: ApiEvent = {
      type: parsed.type,
      data: isRecord(parsed.data) ? parsed.data : {},
      raw: parsed,
    };
    if (typeof parsed.id === 'string') event.id = parsed.id;
    if (typeof parsed.created === 'number') event.created = parsed.created;
    this.options.log?.event(event.type);
    this.options.onEvent(event);
  }
}
