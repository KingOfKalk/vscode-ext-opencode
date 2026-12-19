// What the smoke tests and the live session share: a clean environment for VS Code, its command
// line, processes in their own groups (Windows: a process tree), and Xvfb (Linux only: Windows and
// macOS have a desktop).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vscodeCli, vscodeExecutable } from './vscode.mjs';

/** For a clean profile: no updates, no telemetry, nothing that opens on its own. */
export const QUIET_SETTINGS = {
  'chat.disableAIFeatures': true,
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': 'off',
  'telemetry.telemetryLevel': 'off',
  'update.mode': 'none',
  'workbench.startupEditor': 'none',
};

/** The same on the command line. An untrusted workspace would stop the extension. */
export const QUIET_FLAGS = [
  '--disable-telemetry',
  '--disable-updates',
  '--disable-workspace-trust',
  '--skip-release-notes',
  '--skip-welcome',
];

/** Variables that would let a surrounding VS Code, desktop or user setup change how ours starts. */
const DROPPED =
  /^(VSCODE|ELECTRON|WAYLAND|XDG_SESSION)_|^(NODE_OPTIONS|XDG_CONFIG_HOME|XDG_CACHE_HOME|XDG_DATA_HOME)$/;

/**
 * The environment for VS Code with its own HOME, so nothing of the real home (config, caches,
 * credentials) is read or written. On Windows the home is `USERPROFILE` (what `os.homedir()`
 * reads), `HOME` is kept for the tools that know it.
 * @param {string} home
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [platform] `process.platform`
 * @returns {NodeJS.ProcessEnv}
 */
export function cleanEnv(home, env = process.env, platform = process.platform) {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => !DROPPED.test(name))),
    HOME: home,
    ...(platform === 'win32' ? { USERPROFILE: home } : {}),
  };
}

/**
 * macOS: a keychain of its own in the isolated HOME, unlocked, without auto-lock and the default
 * of that HOME. VS Code keeps a key for its safe storage in the default keychain (Chromium's
 * "Code Key"); with its own HOME it finds none, and macOS asks in a modal dialog that blocks the
 * window (commands time out, no editor opens). The keychain is a file of the run directory, which
 * goes with it. The password is made up per run and only protects this empty keychain; it is a
 * command line argument, never printed (a failure prints the command name and the answer of
 * `security` with the password masked) and the run goes on, with a warning.
 * Only if the HOME is really the isolated one: `security` must not see the real default keychain
 * under it, or the setting would change the real one. Nothing happens on other systems.
 * @param {string} home the isolated HOME of the run
 * @param {object} [options]
 * @param {string} [options.platform] `process.platform`
 * @param {NodeJS.ProcessEnv} [options.env] the environment of VS Code, `cleanEnv(home)`
 * @param {string} [options.realHome] the real home, `os.homedir()`
 * @param {string} [options.password] default: made up
 * @param {(command: string, args: string[], options: { env: NodeJS.ProcessEnv, encoding: 'utf8', timeout: number }) => { status: number | null, stdout?: string, stderr?: string, error?: Error }} [options.exec]
 * @returns {boolean} whether the keychain is set up
 */
export function setUpKeychain(
  home,
  {
    platform = process.platform,
    env = cleanEnv(home, process.env, platform),
    realHome = homedir(),
    password = randomBytes(16).toString('hex'),
    exec = spawnSync,
  } = {},
) {
  if (platform !== 'darwin') return false;
  const keychain = join(home, 'Library', 'Keychains', 'login.keychain-db');
  mkdirSync(dirname(keychain), { recursive: true });
  const mask = (/** @type {string | undefined} */ text) =>
    (text ?? '').split(password).join('***').trim();
  const security = (/** @type {string[]} */ args) =>
    exec('security', args, { env, encoding: 'utf8', timeout: 30_000 });

  // The probe: with the isolated HOME the default keychain is none (or ours, from an earlier try);
  // if it is the real one, the HOME is not what `security` goes by.
  const probe = security(['default-keychain', '-d', 'user']);
  if (`${probe.stdout ?? ''}${probe.stderr ?? ''}`.includes(realHome)) {
    console.warn(
      'Keychain: security uses the real home, not the isolated one; no keychain of its own is set up.',
    );
    return false;
  }
  const steps = [
    ['create-keychain', '-p', password, keychain],
    ['set-keychain-settings', keychain],
    ['unlock-keychain', '-p', password, keychain],
    ['default-keychain', '-d', 'user', '-s', keychain],
    ['list-keychains', '-d', 'user', '-s', keychain],
  ];
  for (const args of steps) {
    const result = security(args);
    if (result.error !== undefined || result.status !== 0) {
      const why = mask(result.error?.message ?? result.stderr);
      console.warn(`Keychain: "security ${args[0]}" failed (${String(result.status)}): ${why}`);
      return false;
    }
  }
  return true;
}

/**
 * A new directory for one run, below a short path: VS Code does not start with a profile under a
 * long one (the sockets of macOS and Linux hold 104 characters at most). `/tmp` on Linux and
 * macOS (not `os.tmpdir()`, which is long on macOS), the temporary directory on Windows. The
 * path is resolved (`/private/tmp` on macOS, the long name for `RUNNER~1` on Windows), the way VS
 * Code reports the paths below it.
 * @param {string} prefix
 * @param {string} [platform] `process.platform`
 */
export function makeRunDir(prefix, platform = process.platform) {
  const root = platform === 'win32' ? tmpdir() : '/tmp';
  return realpathSync.native(mkdtempSync(join(root, prefix)));
}

/**
 * The flags VS Code needs in a container, with its own profile and extensions. Both paths must be
 * short: VS Code does not start with a profile under a long one. On Windows and macOS the window
 * has no user in front of it: Chromium would take it for hidden or covered and stop its renderer
 * (no animation frames, throttled timers), and every command that waits for an editor to open
 * would time out; these flags keep it running. macOS draws with the GPU of the runner (the latest
 * stable VS Code did not answer with `--disable-gpu` there, the minimum did).
 * `VSCODE_FLAGS_DROP` and `VSCODE_FLAGS_ADD` (space separated) take flags out and put others in,
 * to find which ones a system needs.
 * @param {string} profile
 * @param {string} extensions
 * @param {string} [platform] `process.platform`
 * @param {NodeJS.ProcessEnv} [env]
 */
export function vscodeFlags(profile, extensions, platform = process.platform, env = process.env) {
  const words = (/** @type {string | undefined} */ text) =>
    (text ?? '').split(/\s+/).filter(Boolean);
  const drop = words(env.VSCODE_FLAGS_DROP);
  return [
    `--user-data-dir=${profile}`,
    `--extensions-dir=${extensions}`,
    '--no-sandbox',
    ...(platform === 'darwin' ? [] : ['--disable-gpu']),
    '--disable-dev-shm-usage',
    '--password-store=basic',
    // macOS: the built-in GitHub Authentication extension reads its sessions from the keychain at
    // startup (VS Code 1.110 and later), and a missing keychain makes macOS show a modal dialog
    // that blocks the window. The tests do not sign in; see `setUpKeychain` for the rest.
    ...(platform === 'darwin' ? ['--disable-extension=vscode.github-authentication'] : []),
    ...(platform === 'linux'
      ? []
      : [
          '--disable-renderer-backgrounding',
          '--disable-backgrounding-occluded-windows',
          '--disable-background-timer-throttling',
          platform === 'win32'
            ? '--disable-features=CalculateNativeWinOcclusion'
            : '--disable-features=MacWebContentsOcclusion',
        ]),
  ]
    .filter((flag) => !drop.includes(flag))
    .concat(words(env.VSCODE_FLAGS_ADD));
}

/**
 * Runs a command to its end; throws if it fails or takes too long.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} [options]
 */
export function run(command, args, { cwd, env = process.env, timeoutMs } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const line = `${command} ${args.join(' ')}`;
  if (result.error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (result.error);
    if (code === 'ETIMEDOUT') {
      throw new Error(`${line} did not finish within ${String((timeoutMs ?? 0) / 1000)} s`);
    }
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${line} failed (${result.signal ?? `exit ${String(result.status)}`})`);
  }
}

/**
 * Installs a .vsix with the command line of VS Code. Not bin/code: it may ask, or call the one of
 * another VS Code.
 * @param {string} vscode the directory of VS Code
 * @param {string[]} flags see `vscodeFlags`
 * @param {string} vsix
 * @param {NodeJS.ProcessEnv} env
 * @param {{ force?: boolean, timeoutMs?: number }} [options] force: also over the same version
 */
export function installVsix(vscode, flags, vsix, env, { force = false, timeoutMs = 120_000 } = {}) {
  run(
    vscodeExecutable(vscode),
    [vscodeCli(vscode), ...flags, '--install-extension', vsix, ...(force ? ['--force'] : [])],
    { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, timeoutMs },
  );
}

/**
 * Starts a process that `killGroup` ends with everything it started: on Linux and macOS in a
 * group of its own, on Windows a tree (its children name it as parent).
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {{ output?: 'pipe' | number, fd3?: 'pipe' | 'ignore' }} [options] output: a file
 *   descriptor for stdout and stderr
 */
export function spawnGroup(command, args, env, { output = 'pipe', fd3 = 'ignore' } = {}) {
  return spawn(command, args, {
    detached: process.platform !== 'win32',
    env,
    stdio: ['ignore', output, output, fd3],
  });
}

/**
 * Sends a signal to a process group; on Windows ends the process tree (`taskkill /T /F`, whatever
 * the signal). A group that is gone is not an error. On Windows call it only for a process that has
 * not exited: Windows may have given its PID to another process since.
 * @param {number | undefined} pid the first process of the group
 * @param {NodeJS.Signals} [signal]
 */
export function killGroup(pid, signal = 'SIGKILL') {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

/**
 * Whether the machine needs Xvfb for VS Code: Linux does, Windows and macOS have a desktop.
 * @param {string} [platform] `process.platform`
 */
export function needsXvfb(platform = process.platform) {
  return platform === 'linux';
}

/**
 * Starts Xvfb on a free display and waits until it is ready. Xvfb picks the display itself, so a
 * lock that an unclean stop left behind (/tmp/.X99-lock) is in nobody's way. Nothing is ended here
 * if this fails; the caller knows the process from `onSpawn`.
 * @param {{
 *   onSpawn: (child: import('node:child_process').ChildProcess) => void,
 *   env?: NodeJS.ProcessEnv,
 *   output?: 'pipe' | number,
 *   screen?: string,
 *   timeoutMs?: number,
 * }} options output: a file descriptor for stdout and stderr
 * @returns {Promise<string>} the display
 */
export function startXvfb({
  onSpawn,
  env = process.env,
  output = 'pipe',
  screen = '1280x800x24',
  timeoutMs = 30_000,
}) {
  const xvfb = spawnGroup(
    'Xvfb',
    ['-displayfd', '3', '-screen', '0', screen, '-nolisten', 'tcp'],
    env,
    { output, fd3: 'pipe' },
  );
  onSpawn(xvfb);
  return new Promise((resolve, reject) => {
    let errors = '';
    let display = '';
    const timer = setTimeout(() => {
      reject(new Error(`Xvfb was not ready within ${String(timeoutMs / 1000)} s ${errors}`.trim()));
    }, timeoutMs);
    const fail = (/** @type {string} */ message) => {
      clearTimeout(timer);
      reject(new Error(message));
    };
    xvfb.stderr?.on('data', (data) => (errors += String(data)));
    xvfb.stdio[3]?.on('data', (data) => {
      // The number may come in pieces; the line is complete with its end.
      display += String(data);
      if (!display.includes('\n')) return;
      clearTimeout(timer);
      resolve(`:${display.trim()}`);
    });
    xvfb.once('error', (error) => {
      fail(`cannot start Xvfb (${error.message}); run scripts/install-system-deps.sh`);
    });
    xvfb.once('exit', (code, signal) => {
      fail(`Xvfb ended (${signal ?? `exit ${String(code)}`}): ${errors}`);
    });
  });
}
