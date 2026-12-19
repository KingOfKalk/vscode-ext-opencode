// What the smoke tests and the live session share: a clean environment for VS Code, its command
// line, processes in their own groups (Windows: a process tree, and the processes of a run found by
// their command line), and Xvfb (Linux only: Windows and macOS have a desktop).
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
 * The environment for VS Code with its own home, so the tools it starts do not read the config or
 * credentials of the real home. On Linux and macOS that is `HOME`; on Windows `USERPROFILE`
 * (what `os.homedir()` reads) and `HOME` for the tools that know it. `APPDATA`, `LOCALAPPDATA`
 * and `TEMP` stay those of the real user on Windows, so caches of VS Code and of the system may
 * still be written there; the profile and the extensions of a run are its own folders.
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
 * macOS also keeps the built-in GitHub Authentication extension off: it reads its sessions from
 * the keychain at startup (VS Code 1.110 and later), and with the isolated home the test VS Code
 * has no keychain, so macOS shows the modal dialog "Keychain Not Found", which blocks the window
 * (commands time out, no editor opens). The tests do not sign in.
 * @param {string} profile
 * @param {string} extensions
 * @param {string} [platform] `process.platform`
 */
export function vscodeFlags(profile, extensions, platform = process.platform) {
  return [
    `--user-data-dir=${profile}`,
    `--extensions-dir=${extensions}`,
    '--no-sandbox',
    ...(platform === 'darwin' ? [] : ['--disable-gpu']),
    '--disable-dev-shm-usage',
    '--password-store=basic',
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
  ];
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
 * A process of a snapshot of the system (Windows: `Win32_Process`).
 * @typedef {{ pid: number, parent: number, name: string, created: string, command: string }} ProcessEntry
 *   created: the creation time as a decimal number (Windows: FILETIME ticks), '' if unknown;
 *   command: the whole command line, '' if unknown
 */

/** @param {string} text a path or command line, compared as Windows does: case-blind, `\` for `/` */
const comparable = (text) => text.replaceAll('/', '\\').toLowerCase();

/** @param {string} created */
const creationTime = (created) => (/^\d+$/.test(created) ? BigInt(created) : undefined);

/**
 * The processes of one run (#455): those whose command line names one of `markers`, the run's own
 * directories (unique to it), and every process they started, at any depth. A PID is no identity
 * on Windows: an ended process's PID goes to new ones. So a process counts as the child of another
 * only if it was created after it: an older process that names the reused PID as its parent is
 * not. A helper that outlived its parent still counts if its own command line names a marker.
 * Pure.
 * @param {readonly ProcessEntry[]} processes
 * @param {readonly string[]} markers absolute paths below a root (`C:\` alone would match all)
 * @param {number} [self] the process that asks, never listed
 * @returns {ProcessEntry[]} in the order of `processes`
 */
export function runProcesses(processes, markers, self = process.pid) {
  for (const marker of markers) {
    if (!/^(?:[A-Za-z]:[\\/]|[\\/]{1,2})[^\\/]/.test(marker)) {
      throw new Error(`${JSON.stringify(marker)} is no directory of a run`);
    }
  }
  if (markers.length === 0) return [];
  const wanted = markers.map(comparable);
  /** @type {Map<number, ProcessEntry>} */
  const found = new Map();
  for (const entry of processes) {
    const command = comparable(entry.command);
    if (entry.pid !== self && wanted.some((marker) => command.includes(marker))) {
      found.set(entry.pid, entry);
    }
  }
  for (let added = true; added;) {
    added = false;
    for (const entry of processes) {
      const parent = found.get(entry.parent);
      if (parent === undefined || found.has(entry.pid)) continue;
      if (entry.pid === self || entry.pid === entry.parent) continue;
      const born = creationTime(entry.created);
      const parentBorn = creationTime(parent.created);
      if (born === undefined || parentBorn === undefined || born < parentBorn) continue;
      found.set(entry.pid, entry);
      added = true;
    }
  }
  return processes.filter((entry) => found.has(entry.pid));
}

/**
 * Runs a PowerShell script (Windows), passed encoded so that no quoting can change it. Its output
 * is UTF-8, so command lines with any characters come back as they are.
 * @param {string} script
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} its standard output
 */
function powershell(script, env = process.env) {
  const full = [
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
    script,
  ].join('\n');
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      Buffer.from(full, 'utf16le').toString('base64'),
    ],
    { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, timeout: 60_000, windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `powershell.exe failed (exit ${String(result.status)}): ${result.stderr.trim()}`,
    );
  }
  return result.stdout;
}

/**
 * Every process of the system with its command line and creation time (Windows only).
 * @returns {ProcessEntry[]}
 */
export function listProcesses() {
  return parseProcessList(
    powershell(
      [
        "$ErrorActionPreference = 'Stop'",
        '$all = @(Get-CimInstance Win32_Process | ForEach-Object {',
        '  [pscustomobject]@{',
        '    pid = [int64]$_.ProcessId',
        '    parent = [int64]$_.ParentProcessId',
        '    name = [string]$_.Name',
        "    created = $(if ($_.CreationDate) { [string]$_.CreationDate.ToFileTimeUtc() } else { '' })",
        '    command = [string]$_.CommandLine',
        '  }',
        '})',
        'ConvertTo-Json -InputObject $all -Compress -Depth 2',
      ].join('\n'),
    ),
  );
}

/**
 * Reads the JSON of `listProcesses`: an array, empty for no output. Pure.
 * @param {string} text
 * @returns {ProcessEntry[]}
 */
export function parseProcessList(text) {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  /** @type {unknown} */
  const parsed = trimmed === '' ? [] : JSON.parse(trimmed);
  if (!Array.isArray(parsed)) throw new Error('the process list is no array');
  return parsed.map((/** @type {Record<string, unknown>} */ entry) => ({
    pid: Number(entry.pid),
    parent: Number(entry.parent),
    name: typeof entry.name === 'string' ? entry.name : '',
    created: typeof entry.created === 'string' ? entry.created : '',
    command: typeof entry.command === 'string' ? entry.command : '',
  }));
}

/**
 * Ends each process, unless its PID now belongs to another one, created at another time (Windows
 * only). Not `taskkill /T`: the tree it walks follows PIDs, which may have been reused.
 * @param {readonly ProcessEntry[]} targets
 */
export function killVerified(targets) {
  const list = targets
    .filter(({ pid, created }) => Number.isInteger(pid) && pid > 0 && /^\d+$/.test(created))
    .map(({ pid, created }) => `${String(pid)}:${created}`);
  if (list.length === 0) return;
  powershell(
    [
      "foreach ($entry in ($env:SWEEP_TARGETS -split ',')) {",
      "  $id, $created = $entry -split ':'",
      '  $p = Get-CimInstance Win32_Process -Filter "ProcessId = $id" -ErrorAction SilentlyContinue',
      '  if ($null -ne $p -and $null -ne $p.CreationDate -and [string]$p.CreationDate.ToFileTimeUtc() -eq $created) {',
      '    Stop-Process -Id ([int]$id) -Force -ErrorAction SilentlyContinue',
      '  }',
      '}',
    ].join('\n'),
    { ...process.env, SWEEP_TARGETS: list.join(',') },
  );
}

/** @param {number} ms */
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Ends the processes of a run (`runProcesses`), found by their command line, never by a PID of
 * the past (#455). On Windows only; elsewhere the runs end process groups. Synchronous, so it
 * can run on `exit`. Up to `rounds` rounds, for what a process started while it was ended.
 * @param {readonly string[]} markers see `runProcesses`
 * @param {{
 *   platform?: string,
 *   list?: () => ProcessEntry[],
 *   kill?: (targets: readonly ProcessEntry[]) => void,
 *   wait?: (ms: number) => void,
 *   rounds?: number,
 * }} [options] defaults: this machine, `listProcesses`, `killVerified`, 3 rounds
 * @returns {{ ended: ProcessEntry[], left: ProcessEntry[] }} ended: each process it ended, once;
 *   left: what still ran after the last round
 */
export function sweepProcesses(
  markers,
  {
    platform = process.platform,
    list = listProcesses,
    kill = killVerified,
    wait = pause,
    rounds = 3,
  } = {},
) {
  if (platform !== 'win32' || markers.length === 0) return { ended: [], left: [] };
  /** @type {Map<string, ProcessEntry>} */
  const ended = new Map();
  for (let round = 0; ; round++) {
    const targets = runProcesses(list(), markers);
    if (targets.length === 0 || round === rounds) {
      return { ended: [...ended.values()], left: targets };
    }
    kill(targets);
    for (const entry of targets) ended.set(`${String(entry.pid)}:${entry.created}`, entry);
    wait(300);
  }
}

/**
 * The processes for a log line, by name and count: `Code.exe (3), node.exe`.
 * @param {readonly ProcessEntry[]} processes
 */
export function describeProcesses(processes) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const { name } of processes) counts.set(name || '?', (counts.get(name || '?') ?? 0) + 1);
  return [...counts]
    .map(([name, count]) => (count === 1 ? name : `${name} (${String(count)})`))
    .join(', ');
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
