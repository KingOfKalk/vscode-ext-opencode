// Finding the OpenCode binary and checking its version (SPEC-INST-01). No VS Code API here, so the
// unit tests run it against a fake `opencode`.
import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import {
  MIN_SUPPORTED,
  parseVersion,
  type VersionVerdict,
  versionVerdict,
} from './opencodeVersion';

/** How long `opencode --version` may take. */
export const VERSION_TIMEOUT_MS = 10_000;

/** A binary to run: `shell` is set for a Windows `.cmd`, which Windows runs only through `cmd.exe`. */
export interface Command {
  path: string;
  shell: boolean;
}

export interface CheckedBinary extends Command {
  version: string;
  verdict: Exclude<VersionVerdict, 'tooOld'>;
}

export type CheckFailure =
  | { kind: 'notFound'; configured: string }
  | { kind: 'unsafePath'; path: string }
  | { kind: 'versionFailed'; path: string; detail: string }
  | { kind: 'versionTimeout'; path: string }
  | { kind: 'versionUnreadable'; path: string; output: string }
  | { kind: 'tooOld'; path: string; version: string; minimum: string };

export type CheckOutcome = ({ ok: true } & CheckedBinary) | { ok: false; failure: CheckFailure };

export interface ResolveOptions {
  /** The setting `opencode.binaryPath`; empty means `opencode` from `PATH`. */
  configured: string;
  /** `PATH` of the extension host. */
  envPath: string | undefined;
  platform?: NodeJS.Platform;
}

function isExecutable(file: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function names(name: string, platform: NodeJS.Platform): string[] {
  // Windows: `opencode.exe` and `opencode.cmd` (SPEC-INST-01); a name with an extension as is.
  if (platform !== 'win32' || /\.[^\\/]+$/.test(name)) return [name];
  return [`${name}.exe`, `${name}.cmd`];
}

function command(path: string, platform: NodeJS.Platform): Command {
  return { path, shell: platform === 'win32' && /\.(cmd|bat)$/i.test(path) };
}

/**
 * The binary to run: the configured path (`~` is the home directory), or a configured bare name,
 * or `opencode`, searched in `PATH`. Undefined if there is no such executable file.
 */
export function resolveBinary(options: ResolveOptions): Command | undefined {
  const platform = options.platform ?? process.platform;
  let wanted = options.configured.trim();
  if (wanted === '~' || wanted.startsWith('~/') || wanted.startsWith('~\\')) {
    wanted = join(homedir(), wanted.slice(1));
  }
  if (wanted !== '' && (isAbsolute(wanted) || /[\\/]/.test(wanted))) {
    const file = resolve(wanted);
    return isExecutable(file, platform) ? command(file, platform) : undefined;
  }
  const name = wanted === '' ? 'opencode' : wanted;
  for (const dir of (options.envPath ?? '').split(platform === 'win32' ? ';' : ':')) {
    if (dir === '' || !isAbsolute(dir)) continue;
    for (const candidate of names(name, platform)) {
      const file = join(dir, candidate);
      if (isExecutable(file, platform)) return command(file, platform);
    }
  }
  return undefined;
}

/**
 * Why a `.cmd` path cannot go through the Windows shell, if it cannot: inside the quotes, `"`
 * would end the quoting and `%` expands variables. Undefined for a path that is safe or needs no
 * shell.
 */
export function shellPathProblem(binary: Command): string | undefined {
  return binary.shell && /[%"]/.test(binary.path)
    ? `${binary.path} contains % or ", which the Windows shell would interpret`
    : undefined;
}

/** The longest command line `cmd.exe` takes, in characters (Microsoft documents 8191). */
export const CMD_LINE_LIMIT = 8191;

/** What `cmd.exe` interprets even inside quotes (`%`, `"`), or cannot carry at all. */
const CMD_UNQUOTABLE = /[%"\0\r\n]/;

/** An argument must not carry `!` either: a shim that enables delayed expansion expands it. */
const CMD_ARG_UNQUOTABLE = /[%"!\0\r\n]/;

/** A word that `cmd.exe` and a batch file's `%*` pass on unchanged without quotes. */
const CMD_PLAIN = /^[\w\-.:/+@\\]+$/;

/**
 * Quotes one word for a `cmd.exe /s /c "..."` command line, or throws if it cannot be quoted
 * safely. Inside double quotes `& | < > ^ ( ) ; , =` and spaces are literal. `%` expands
 * variables and `"` ends the quoting: both are rejected, not escaped, because no escape works
 * everywhere in a batch file's argument list. A trailing backslash is rejected too: a program that
 * reads its command line like the C runtime would take it and the closing quote for an escaped
 * quote.
 *
 * `!` is literal while delayed expansion is off (`/v:off` starts `cmd.exe` that way), but a shim
 * that runs `setlocal EnableDelayedExpansion` would expand `!VAR!` inside quotes, even from its
 * `%*`. So an argument (`kind` `arg`, the default) with `!` is rejected. The path (`kind`
 * `path`) is always quoted and may have `!`: it is the user's own setting or `PATH` entry, not
 * data that comes from elsewhere, and `!` is a legal character of a Windows folder name; the
 * shim that is the file at that path is the user's own, too. A word of plain characters
 * (`--stdio`) stays as it is when it is an argument.
 */
export function cmdQuote(word: string, kind: 'path' | 'arg' = 'arg'): string {
  const unquotable = kind === 'path' ? CMD_UNQUOTABLE : CMD_ARG_UNQUOTABLE;
  if (unquotable.test(word) || word.endsWith('\\')) {
    throw new Error(`${JSON.stringify(word)} cannot be quoted for the Windows shell`);
  }
  return kind === 'arg' && CMD_PLAIN.test(word) ? word : `"${word}"`;
}

/** How to start a command, as `execFile` and `spawn` take it. */
export interface Launch {
  file: string;
  args: string[];
  /** Set for `cmd.exe`: the command line is quoted already and Node must not quote it again. */
  windowsVerbatimArguments: boolean;
}

/** A drive-letter or UNC path. Not `\cmd.exe` (root-relative) or `C:cmd.exe` (drive-relative). */
const WINDOWS_ABSOLUTE = /^(?:[a-z]:\\|\\\\)/i;

/**
 * The system `cmd.exe`: `<SystemRoot>\System32\cmd.exe`, with `SystemRoot` (or `windir`) from
 * `env` if it is a drive-letter or UNC path, else `C:\Windows`. Never `ComSpec`, which may name
 * another shell (e.g. TCC) whose syntax the quoting does not know, and never a bare `cmd.exe`,
 * which is searched in the working directory first, a workspace folder.
 */
export function windowsShell(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [env['SystemRoot'], env['SYSTEMROOT'], env['windir'], env['WINDIR']];
  const root = candidates.find((value) => value !== undefined && WINDOWS_ABSOLUTE.test(value));
  return win32.join(root ?? 'C:\\Windows', 'System32', 'cmd.exe');
}

/**
 * How to run `<binary> <args>`. A native binary is started directly. A Windows `.cmd` or `.bat`
 * cannot be: Windows runs it only through `cmd.exe`, so it runs as
 * `cmd.exe /d /s /v:off /c ""<path>" <arg> ..."` with every word quoted by cmdQuote, and
 * nothing in the path or an argument reaches the shell as syntax. That is `shell: true` without
 * the `args` array that Node deprecates (DEP0190: the values are not escaped). Throws if a word
 * cannot be quoted (an argument with `!` among them) or the command line is longer than `cmd.exe`
 * takes. `env` is the environment of the child: `SystemRoot` is read from it.
 */
export function launchCommand(
  binary: Command,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Launch {
  if (!binary.shell) {
    return { file: binary.path, args: [...args], windowsVerbatimArguments: false };
  }
  // The outer quotes are the ones `/s` strips.
  const quoted = [cmdQuote(binary.path, 'path'), ...args.map((arg) => cmdQuote(arg))];
  const line = `"${quoted.join(' ')}"`;
  if (line.length > CMD_LINE_LIMIT) {
    throw new Error(`The command line is longer than ${String(CMD_LINE_LIMIT)} characters`);
  }
  return {
    file: windowsShell(env),
    // `/d` skips the AutoRun commands of the registry, `/v:off` starts with delayed expansion off.
    args: ['/d', '/s', '/v:off', '/c', line],
    windowsVerbatimArguments: true,
  };
}

/** What `vscode.window.createTerminal` takes to start a command: `shellPath` and `shellArgs`. */
export interface TerminalLaunch {
  shellPath: string;
  /** A string is a Windows command line that VS Code appends to `shellPath` as it is. */
  shellArgs: string[] | string;
}

/**
 * How to start `<binary> <args>` in a VS Code terminal (SPEC-INST-01). A native binary is the
 * `shellPath` with the arguments as an array. A Windows `.cmd` or `.bat` never is the `shellPath`:
 * that would leave the quoting to VS Code (it hands an array to node-pty, which quotes it like the
 * C runtime does, and `cmd.exe` parses the result differently). The `shellPath` is `cmd.exe`
 * (launchCommand) and `shellArgs` the one command line launchCommand built, as a string: on
 * Windows VS Code and node-pty append a string to the executable unchanged, so `cmd.exe` gets
 * exactly `/d /s /v:off /c "..."` with every word quoted by cmdQuote. VS Code also replaces
 * `${...}` variables in `shellPath` and in a string `shellArgs`; in a shim's command line that
 * could put text from the environment into the quotes, so a `${` there throws. Throws for
 * whatever launchCommand throws.
 */
export function terminalLaunch(
  binary: Command,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): TerminalLaunch {
  const launch = launchCommand(binary, args, env);
  if (!launch.windowsVerbatimArguments) return { shellPath: launch.file, shellArgs: launch.args };
  const line = launch.args.join(' ');
  if (line.includes('${')) {
    throw new Error('The command line contains "${", which VS Code would replace');
  }
  return { shellPath: launch.file, shellArgs: line };
}

export type VersionRun =
  | { ok: true; output: string }
  | { ok: false; timeout: true }
  | { ok: false; timeout: false; detail: string };

/** Runs `<binary> --version` with a timeout; `signal` cancels it. */
export function runVersion(
  binary: Command,
  env: NodeJS.ProcessEnv,
  timeoutMs = VERSION_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<VersionRun> {
  let launch: Launch;
  try {
    launch = launchCommand(binary, ['--version'], env);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return Promise.resolve({ ok: false, timeout: false, detail });
  }
  return new Promise((done) => {
    execFile(
      launch.file,
      launch.args,
      {
        env,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        signal,
      },
      (error, stdout, stderr) => {
        if (!error) {
          done({ ok: true, output: `${stdout}\n${stderr}` });
          return;
        }
        if ((error as { killed?: boolean }).killed) {
          done({ ok: false, timeout: true });
          return;
        }
        const output = `${stdout}\n${stderr}`.trim();
        done({ ok: false, timeout: false, detail: output || error.message });
      },
    );
  });
}

export interface CheckOptions extends ResolveOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  minimum?: string;
  tested?: string;
  signal?: AbortSignal;
}

/** Resolves the binary and applies the version policy (SPEC-INST-01). Starts no server. */
export async function checkBinary(options: CheckOptions): Promise<CheckOutcome> {
  const binary = resolveBinary(options);
  if (!binary) return { ok: false, failure: { kind: 'notFound', configured: options.configured } };
  if (shellPathProblem(binary))
    return { ok: false, failure: { kind: 'unsafePath', path: binary.path } };
  const run = await runVersion(binary, options.env, options.timeoutMs, options.signal);
  if (!run.ok) {
    return {
      ok: false,
      failure: run.timeout
        ? { kind: 'versionTimeout', path: binary.path }
        : { kind: 'versionFailed', path: binary.path, detail: run.detail },
    };
  }
  const version = parseVersion(run.output);
  if (!version) {
    return {
      ok: false,
      failure: { kind: 'versionUnreadable', path: binary.path, output: run.output.trim() },
    };
  }
  const minimum = options.minimum ?? MIN_SUPPORTED;
  const verdict = versionVerdict(version, minimum, options.tested);
  if (verdict === 'tooOld') {
    return { ok: false, failure: { kind: 'tooOld', path: binary.path, version, minimum } };
  }
  return { ok: true, ...binary, version, verdict };
}
