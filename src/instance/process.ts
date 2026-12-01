// Spawning the own OpenCode instance and ending it (SPEC-INST-03, SPEC-INST-05). No VS Code API
// here: the unit tests run it against a fake `opencode`, the contract tests against the real one.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Command } from './binary';

/** The first stdout line must arrive within this time (SPEC-INST-03). */
export const READY_TIMEOUT_MS = 15_000;
/** `GET /api/info` after the URL line. */
export const INFO_TIMEOUT_MS = 5_000;
/** stdin closed, then SIGTERM after this time, then SIGKILL after the same time (SPEC-INST-05). */
export const GRACE_MS = 2_000;
/** Lines of stderr kept for error messages (SPEC-INST-03 AC-4). */
export const STDERR_TAIL_LINES = 20;

/** The values of `OPENCODE_LOG_LEVEL` that OpenCode 2.4.x accepts (SPEC-INST-13). */
export type OpencodeLogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export const SERVE_ARGS = ['serve', '--stdio', '--port', '0', '--print-logs'] as const;

export type StartFailure =
  | { kind: 'spawnFailed'; detail: string }
  | { kind: 'startTimeout'; stderrTail: string[] }
  | { kind: 'exitedEarly'; code: number | null; signal: string | null; stderrTail: string[] }
  | { kind: 'badUrlLine'; stderrTail: string[] }
  | { kind: 'notLoopback'; url: string }
  | { kind: 'infoFailed'; detail: string };

export class StartError extends Error {
  constructor(readonly failure: StartFailure) {
    super(`OpenCode did not start: ${failure.kind}`);
    this.name = 'StartError';
  }
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
}

export interface SpawnOptions {
  binary: Command;
  /** The session root folder (SPEC-INST-12). */
  cwd: string;
  /** `OPENCODE_DB`: the own database of this workspace. */
  db: string;
  /** The extension host environment; the variables of SPEC-INST-03 are added. */
  env: NodeJS.ProcessEnv;
  logLevel: OpencodeLogLevel;
  /** Default: a new random one (`newPassword`). */
  password?: string;
  /** Each stderr line, and each stdout line after the URL line, as received. */
  onLine?: (line: string, stream: 'stderr' | 'stdout') => void;
  readyTimeoutMs?: number;
  infoTimeoutMs?: number;
  graceMs?: number;
}

export interface RunningInstance {
  readonly url: string;
  /** In memory only: never logged, stored or sent to a webview (SPEC-INST-03). */
  readonly password: string;
  /** The `Authorization` header value for the instance. */
  readonly authorization: string;
  readonly pid: number | undefined;
  /** The version `GET /api/info` reports, if any. */
  readonly version: string | undefined;
  /** Resolves when the process has exited, for whatever reason. */
  readonly exited: Promise<ExitInfo>;
  /** The last lines of stderr. */
  stderrTail(): string[];
  /** Ends the lease (SPEC-INST-05): closes stdin, SIGTERM after 2 s, SIGKILL after 2 s more. */
  stop(): Promise<ExitInfo>;
}

/** 32 random bytes, base64url: a new password per spawn (SPEC-INST-03). */
export function newPassword(): string {
  return randomBytes(32).toString('base64url');
}

/** `Basic` auth for user `opencode`. */
export function basicAuthorization(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
}

/** The environment of the spawn: the extension host environment plus SPEC-INST-03. */
export function instanceEnvironment(
  base: NodeJS.ProcessEnv,
  values: { password: string; db: string; logLevel: OpencodeLogLevel },
): NodeJS.ProcessEnv {
  return {
    ...base,
    OPENCODE_PASSWORD: values.password,
    OPENCODE_DB: values.db,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_LOG_LEVEL: values.logLevel,
  };
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** Whether the URL line points at a loopback address (SPEC-INST-03). */
export function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname);
  } catch {
    return false;
  }
}

/** The `url` of the first stdout line `{"url": "http://127.0.0.1:<port>"}`, if it is one. */
export function parseUrlLine(line: string): string | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed === 'object' && parsed !== null && 'url' in parsed) {
      const { url } = parsed;
      return typeof url === 'string' ? url : undefined;
    }
  } catch {
    // Not JSON.
  }
  return undefined;
}

/** `GET /api/info` with Basic auth; the reported version, or a StartFailure text. */
async function readInfo(
  url: string,
  authorization: string,
  timeoutMs: number,
): Promise<{ version: string | undefined } | { error: string }> {
  try {
    const response = await fetch(`${url}/api/info`, {
      headers: { authorization },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { error: `GET /api/info: HTTP ${String(response.status)}` };
    const body = (await response.json()) as { version?: unknown };
    return { version: typeof body.version === 'string' ? body.version : undefined };
  } catch (error) {
    return { error: `GET /api/info: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Spawns `<binary> serve --stdio --port 0 --print-logs` and waits until it runs: the URL line
 * within 15 s, a loopback host, and `GET /api/info` with the password. Any failure kills the
 * process and throws a StartError.
 */
export async function spawnInstance(options: SpawnOptions): Promise<RunningInstance> {
  const password = options.password ?? newPassword();
  const authorization = basicAuthorization(password);
  const graceMs = options.graceMs ?? GRACE_MS;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(
      options.binary.shell ? `"${options.binary.path}"` : options.binary.path,
      [...SERVE_ARGS],
      {
        cwd: options.cwd,
        env: instanceEnvironment(options.env, {
          password,
          db: options.db,
          logLevel: options.logLevel,
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: options.binary.shell,
      },
    );
  } catch (error) {
    throw new StartError({
      kind: 'spawnFailed',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  // The lease: stdin stays open and is never written to. A closed pipe must not throw.
  child.stdin.on('error', () => undefined);

  const tail: string[] = [];
  createInterface({ input: child.stderr }).on('line', (line) => {
    tail.push(line);
    if (tail.length > STDERR_TAIL_LINES) tail.shift();
    options.onLine?.(line, 'stderr');
  });

  let exit: ExitInfo | undefined;
  const exited = new Promise<ExitInfo>((resolveExit) => {
    child.once('exit', (code, signal) => {
      exit = { code, signal };
      resolveExit(exit);
    });
  });

  const fail = (failure: StartFailure): never => {
    child.kill('SIGKILL');
    throw new StartError(failure);
  };

  const stdout = createInterface({ input: child.stdout });
  const first = await new Promise<{ line: string } | { failure: StartFailure } | { error: string }>(
    (resolveFirst) => {
      const timer = setTimeout(() => {
        resolveFirst({ failure: { kind: 'startTimeout', stderrTail: [...tail] } });
      }, options.readyTimeoutMs ?? READY_TIMEOUT_MS);
      stdout.once('line', (line) => {
        clearTimeout(timer);
        stdout.on('line', (rest) => options.onLine?.(rest, 'stdout'));
        resolveFirst({ line });
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        resolveFirst({ error: error.message });
      });
      void exited.then(({ code, signal }) => {
        clearTimeout(timer);
        // Let the last stderr lines arrive first.
        setImmediate(() => {
          resolveFirst({ failure: { kind: 'exitedEarly', code, signal, stderrTail: [...tail] } });
        });
      });
    },
  );
  if ('error' in first) return fail({ kind: 'spawnFailed', detail: first.error });
  if ('failure' in first) return fail(first.failure);

  const url = parseUrlLine(first.line);
  if (url === undefined) return fail({ kind: 'badUrlLine', stderrTail: [...tail] });
  if (!isLoopbackUrl(url)) return fail({ kind: 'notLoopback', url });
  const info = await readInfo(url, authorization, options.infoTimeoutMs ?? INFO_TIMEOUT_MS);
  if ('error' in info) return fail({ kind: 'infoFailed', detail: info.error });

  let stopping: Promise<ExitInfo> | undefined;
  return {
    url,
    password,
    authorization,
    pid: child.pid,
    version: info.version,
    exited,
    stderrTail: () => [...tail],
    stop: () => {
      if (exit) return Promise.resolve(exit);
      stopping ??= (async () => {
        child.stdin.end();
        const term = setTimeout(() => child.kill('SIGTERM'), graceMs);
        const kill = setTimeout(() => child.kill('SIGKILL'), 2 * graceMs);
        const result = await exited;
        clearTimeout(term);
        clearTimeout(kill);
        return result;
      })();
      return stopping;
    },
  };
}
