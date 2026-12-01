// The extension log (SPEC-PLAT-04): every line passes the redaction. API calls are logged with
// method, route without query, status and duration; events by type only. Prompt text, model
// output, file contents, tool input and output and credentials have no way in.
import { redact } from './redact';

/** The methods of a VS Code `LogOutputChannel` that the logger uses. */
export interface LogSink {
  trace(message: string): void;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export class Logger {
  private readonly secrets = new Set<string>();

  constructor(private readonly sink: LogSink) {}

  /** Redacts `secret` from every later line until the returned function is called. */
  addSecret(secret: string): () => void {
    this.secrets.add(secret);
    return () => this.secrets.delete(secret);
  }

  redact(text: string): string {
    return redact(text, this.secrets);
  }

  trace(message: string): void {
    this.sink.trace(this.redact(message));
  }

  debug(message: string): void {
    this.sink.debug(this.redact(message));
  }

  info(message: string): void {
    this.sink.info(this.redact(message));
  }

  warn(message: string): void {
    this.sink.warn(this.redact(message));
  }

  /** An error with its stack, if `error` has one. */
  error(message: string, error?: unknown): void {
    const detail =
      error === undefined
        ? ''
        : `\n${error instanceof Error ? (error.stack ?? error.message) : JSON.stringify(error)}`;
    this.sink.error(this.redact(message + detail));
  }

  /** One API call at debug: the route keeps its IDs, but no query value (it may hold user text). */
  apiCall(method: string, route: string, status: number, ms: number): void {
    const path = route.split(/[?#]/, 1)[0] ?? '';
    this.debug(`${method} ${path} ${String(status)} ${String(Math.round(ms))} ms`);
  }

  /** One event at trace, by type only. */
  event(type: string): void {
    this.trace(`event ${type}`);
  }
}

/** The channel method for a line of the OpenCode server log, by its logfmt `level=`. */
export function serverLineLevel(line: string): keyof LogSink {
  switch (/\blevel=(\w+)/.exec(line)?.[1]?.toUpperCase()) {
    case 'DEBUG':
      return 'debug';
    case 'WARN':
    case 'WARNING':
      return 'warn';
    case 'ERROR':
      return 'error';
    default:
      return 'info';
  }
}
