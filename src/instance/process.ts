// Spawning the own OpenCode instance and ending it (SPEC-INST-03, SPEC-INST-05). No VS Code API
// here: the unit tests run it against a fake `opencode`, the contract tests against the real one.
import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { type Command, launchCommand, shellPathProblem } from './binary';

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

/**
 * `MAX_PATH` of Windows: 260 characters, the terminating null included (Microsoft Learn, "Maximum
 * Path Length Limitation": "the maximum length for a path is MAX_PATH, which is defined as 260
 * characters"). The working directory of a process is shorter still: `SetCurrentDirectory` adds a
 * backslash and the null ("specify MAX_PATH-2 characters for the path unless you include the
 * trailing backslash"), and "setting a current directory longer than MAX_PATH causes
 * CreateProcessW to fail". Node reports the failed spawn as `ENOENT` (libuv, `src/win/process.c`:
 * a `cwd` of `MAX_PATH` or more is shortened with `GetShortPathNameW` first). Observed on
 * windows-2025 with LongPathsEnabled=1 and Node 26 (lifecycle test): 258 characters start, 259
 * fail, with or without a trailing backslash counted in. SPEC-INST-15.
 */
export const WINDOWS_MAX_PATH = 260;

/** The longest working directory Windows starts a process in, in UTF-16 code units. */
export const WINDOWS_MAX_CWD = WINDOWS_MAX_PATH - 2;

/**
 * Whether `cwd` is past what a spawn on Windows takes (SPEC-INST-15). Only used to explain a
 * failed spawn: a long path may start on a machine with long path support, so it is no reason to
 * refuse the spawn up front.
 */
export function cwdTooLongForWindows(cwd: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && cwd.length > WINDOWS_MAX_CWD;
}

export const SERVE_ARGS = ['serve', '--stdio', '--port', '0', '--print-logs'] as const;

export type StartFailure =
  | { kind: 'spawnFailed'; detail: string }
  /** Windows, a working directory past MAX_PATH, and the spawn says `ENOENT` (SPEC-INST-15). */
  | { kind: 'pathTooLong'; length: number; limit: number }
  | { kind: 'startTimeout'; stderrTail: string[] }
  | { kind: 'exitedEarly'; code: number | null; signal: string | null; stderrTail: string[] }
  | { kind: 'badUrlLine'; stderrTail: string[] }
  | { kind: 'notLoopback'; url: string }
  | { kind: 'infoFailed'; detail: string }
  | { kind: 'aborted' };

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
  /**
   * `OPENCODE_CONFIG_CONTENT`: the extension's layer (SPEC-CFG-01, `configContent.ts`), already
   * merged with a user's own value. Undefined leaves the variable as `env` has it.
   */
  configContent?: string | undefined;
  /** Default: a new random one (`newPassword`). */
  password?: string;
  /** Each stderr line, and each stdout line after the URL line, as received. */
  onLine?: (line: string, stream: 'stderr' | 'stdout') => void;
  /** Problems of the spawn code itself, such as a failed `taskkill` (#430). */
  log?: { warn(message: string): void };
  /** Aborting it while the instance starts ends it and throws a StartError `aborted`. */
  signal?: AbortSignal;
  readyTimeoutMs?: number;
  infoTimeoutMs?: number;
  graceMs?: number;
  platform?: NodeJS.Platform;
}

export interface RunningInstance {
  /** The origin of the instance, e.g. `http://127.0.0.1:4096`. */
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
  values: {
    password: string;
    db: string;
    logLevel: OpencodeLogLevel;
    configContent?: string | undefined;
  },
): NodeJS.ProcessEnv {
  return {
    ...base,
    OPENCODE_PASSWORD: values.password,
    OPENCODE_DB: values.db,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_LOG_LEVEL: values.logLevel,
    ...(values.configContent === undefined
      ? {}
      : { OPENCODE_CONFIG_CONTENT: values.configContent }),
  };
}

/**
 * IP literals only: OpenCode 2.4.1–2.4.3 print `http://127.0.0.1:<port>` (contract `baseline`
 * "serves /api/info with Basic auth only, on loopback"). A name like `localhost` would depend on
 * name resolution.
 */
const LOOPBACK = new Set(['127.0.0.1', '[::1]']);

/**
 * The origin of the URL line if it is a plain loopback server address (SPEC-INST-03): http, an IP
 * loopback literal, a port, and nothing else (no user info, path, query or fragment).
 */
export function loopbackOrigin(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const plain =
    parsed.protocol === 'http:' &&
    LOOPBACK.has(parsed.hostname) &&
    parsed.port !== '' &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.pathname === '/' &&
    !/[?#@]/.test(url);
  return plain ? parsed.origin : undefined;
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

/**
 * The failure for a spawn error. In a working directory past MAX_PATH Windows reports `ENOENT`
 * (libuv cannot shorten the directory and stops with "file not found"), which reads like a missing
 * binary. The binary was checked before the spawn, so there that error is about the path. Any
 * other error, and `ENOENT` in a short path, stays `spawnFailed` with Node's text.
 */
function spawnFailure(
  error: { message: string; code?: unknown },
  cwd: string,
  platform: NodeJS.Platform,
): StartFailure {
  if (error.code === 'ENOENT' && cwdTooLongForWindows(cwd, platform)) {
    return { kind: 'pathTooLong', length: cwd.length, limit: WINDOWS_MAX_CWD };
  }
  return { kind: 'spawnFailed', detail: error.message };
}

/** `GET /api/info` with Basic auth; the reported version, or a StartFailure text. */
async function readInfo(
  origin: string,
  authorization: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ version: string | undefined } | { error: string }> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(`${origin}/api/info`, {
      headers: { authorization },
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) return { error: `GET /api/info: HTTP ${String(response.status)}` };
    const body = (await response.json()) as { version?: unknown };
    return { version: typeof body.version === 'string' ? body.version : undefined };
  } catch (error) {
    return { error: `GET /api/info: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Ends the process and what it started. On Linux and macOS the instance leads its own process
 * group (`detached`), and the whole group gets the signal, so a wrapper (a launcher script) cannot
 * leave the real OpenCode behind. On Windows `taskkill /T /F` ends the tree, e.g. `cmd.exe` and
 * its child for a `.cmd`; it leaves out a process created before the process its parent PID
 * names, so a reused parent PID adds no unrelated process (SPEC-INST-05, issue #144). Nothing
 * left to signal is fine. A `taskkill` that fails is logged with the PID, its exit code and the
 * first line of its stderr (#430); the next step of a stop runs it again while the process has
 * not exited.
 */
function killTree(
  child: ChildProcessWithoutNullStreams,
  signal: 'SIGTERM' | 'SIGKILL',
  platform: NodeJS.Platform,
  log?: { warn(message: string): void },
): void {
  const { pid } = child;
  if (pid === undefined) return;
  if (platform === 'win32') {
    // After the exit Node has closed its handle of the process, and Windows may already have given
    // the PID to another process: `taskkill /PID` would end that one and its tree (issue #144).
    if (child.exitCode !== null || child.signalCode !== null) return;
    execFile(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true },
      (error, _stdout, stderr) => {
        if (!error) return;
        // The exit code (or the spawn error's code) and what taskkill wrote, not "Command failed".
        const code = (error as { code?: unknown }).code;
        const why = firstLine(String(stderr)) || firstLine(error.message);
        log?.warn(
          `taskkill /PID ${String(pid)} /T /F failed (${typeof code === 'number' ? `exit code ${String(code)}` : typeof code === 'string' ? code : 'no exit code'}): ${why}`,
        );
      },
    );
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Gone.
    }
  }
}

/** The first non-empty line of a text, such as an error that quotes a command's whole output. */
function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== '') ?? ''
  );
}

/**
 * Spawns `<binary> serve --stdio --port 0 --print-logs` and waits until it runs: the URL line
 * within 15 s, a loopback origin, and `GET /api/info` with the password. Any failure closes stdin,
 * ends the process with what it started, and throws a StartError once it has exited.
 */
export async function spawnInstance(options: SpawnOptions): Promise<RunningInstance> {
  const platform = options.platform ?? process.platform;
  const password = options.password ?? newPassword();
  const authorization = basicAuthorization(password);
  const graceMs = options.graceMs ?? GRACE_MS;
  if (options.signal?.aborted) throw new StartError({ kind: 'aborted' });
  const problem = shellPathProblem(options.binary);
  if (problem) throw new StartError({ kind: 'spawnFailed', detail: problem });
  let child: ChildProcessWithoutNullStreams;
  try {
    const env = instanceEnvironment(options.env, {
      password,
      db: options.db,
      logLevel: options.logLevel,
      configContent: options.configContent,
    });
    const launch = launchCommand(options.binary, SERVE_ARGS, env);
    child = spawn(launch.file, launch.args, {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      // Own process group on Linux and macOS, for killTree. The lease does not depend on it:
      // stdin is a pipe that closes when the extension host ends, however it ends.
      detached: platform !== 'win32',
    });
  } catch (error) {
    throw new StartError(
      error instanceof Error
        ? spawnFailure(error, options.cwd, platform)
        : { kind: 'spawnFailed', detail: String(error) },
    );
  }
  // The lease: stdin stays open and is never written to. A closed pipe must not throw.
  child.stdin.on('error', () => undefined);
  // On Windows a failed spawn (e.g. a working directory longer than MAX_PATH) also fails the
  // reads of stdout and stderr (`read ENOTCONN`, issue #85): without these listeners that is an
  // uncaught exception in the extension host. The failure itself comes as the `error` of `child`.
  // The first stream error goes to the server log once, so one during a run is not silent; the
  // readline interfaces pass on the same error and share the listener.
  let streamFailed = false;
  const streamError = (stream: 'stdout' | 'stderr') => (error: Error) => {
    if (streamFailed) return;
    streamFailed = true;
    options.onLine?.(`OpenCode ${stream} stream error: ${error.message}`, 'stderr');
  };
  child.stdout.on('error', streamError('stdout'));
  child.stderr.on('error', streamError('stderr'));

  const tail: string[] = [];
  createInterface({ input: child.stderr })
    .on('line', (line) => {
      tail.push(line);
      if (tail.length > STDERR_TAIL_LINES) tail.shift();
      options.onLine?.(line, 'stderr');
    })
    .on('error', streamError('stderr'));

  let exit: ExitInfo | undefined;
  const exited = new Promise<ExitInfo>((resolveExit) => {
    child.once('exit', (code, signal) => {
      exit = { code, signal };
      // What the instance started in its group goes with it (Linux, macOS).
      if (platform !== 'win32') killTree(child, 'SIGKILL', platform);
      resolveExit(exit);
    });
  });
  // `spawn` reports a missing binary as `error`, without `exit`.
  const spawnError = new Promise<StartFailure>((resolveError) => {
    child.once('error', (error: NodeJS.ErrnoException) => {
      resolveError(spawnFailure(error, options.cwd, platform));
    });
  });

  const fail = async (failure: StartFailure): Promise<never> => {
    // A wrapper may hold the real OpenCode, which ends on stdin EOF: close it, then kill the tree.
    child.stdin.destroy();
    killTree(child, 'SIGKILL', platform, options.log);
    await Promise.race([exited, spawnError]);
    throw new StartError(failure);
  };

  const stdout = createInterface({ input: child.stdout }).on('error', streamError('stdout'));
  const first = await new Promise<{ line: string } | { failure: StartFailure }>((resolveFirst) => {
    const timer = setTimeout(() => {
      resolveFirst({ failure: { kind: 'startTimeout', stderrTail: [...tail] } });
    }, options.readyTimeoutMs ?? READY_TIMEOUT_MS);
    const onAbort = () => resolveFirst({ failure: { kind: 'aborted' } });
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    stdout.once('line', (line) => {
      done();
      stdout.on('line', (rest) => options.onLine?.(rest, 'stdout'));
      resolveFirst({ line });
    });
    void spawnError.then((failure) => {
      done();
      resolveFirst({ failure });
    });
    void exited.then(({ code, signal }) => {
      done();
      // Let the last stderr lines arrive first.
      setImmediate(() => {
        resolveFirst({ failure: { kind: 'exitedEarly', code, signal, stderrTail: [...tail] } });
      });
    });
  });
  if ('failure' in first) return fail(first.failure);

  const url = parseUrlLine(first.line);
  if (url === undefined) return fail({ kind: 'badUrlLine', stderrTail: [...tail] });
  const origin = loopbackOrigin(url);
  if (origin === undefined) return fail({ kind: 'notLoopback', url });
  const info = await readInfo(
    origin,
    authorization,
    options.infoTimeoutMs ?? INFO_TIMEOUT_MS,
    options.signal,
  );
  if (options.signal?.aborted) return fail({ kind: 'aborted' });
  if ('error' in info) return fail({ kind: 'infoFailed', detail: info.error });

  let stopping: Promise<ExitInfo> | undefined;
  return {
    url: origin,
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
        // Windows has no SIGTERM for a console process: the first step ends the tree there.
        const term = setTimeout(() => killTree(child, 'SIGTERM', platform, options.log), graceMs);
        const kill = setTimeout(
          () => killTree(child, 'SIGKILL', platform, options.log),
          2 * graceMs,
        );
        const result = await exited;
        clearTimeout(term);
        clearTimeout(kill);
        return result;
      })();
      return stopping;
    },
  };
}
