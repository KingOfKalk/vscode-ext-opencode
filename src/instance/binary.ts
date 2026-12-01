// Finding the OpenCode binary and checking its version (SPEC-INST-01). No VS Code API here, so the
// unit tests run it against a fake `opencode`.
import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  MIN_SUPPORTED,
  parseVersion,
  type VersionVerdict,
  versionVerdict,
} from './opencodeVersion';

/** How long `opencode --version` may take. */
export const VERSION_TIMEOUT_MS = 10_000;

/** A binary to run: `shell` is set for a Windows `.cmd`, which Node runs only through a shell. */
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

/** Quotes a path for a Windows shell; only used for `.cmd` files, checked by shellPathProblem. */
function shellPath(binary: Command): string {
  return binary.shell ? `"${binary.path}"` : binary.path;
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
  return new Promise((done) => {
    execFile(
      shellPath(binary),
      ['--version'],
      {
        env,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
        shell: binary.shell,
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
