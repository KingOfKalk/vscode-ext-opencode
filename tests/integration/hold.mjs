// The launcher of OpenCode in the integration run on macOS and Windows (and on Linux with
// INTEGRATION_LAUNCHER=node), where the sh script of `holdingBinary` (run.mjs) cannot be used or
// cannot show the environment of the instance (Linux reads it from /proc, the others cannot):
//   node hold.mjs <run directory> <the real OpenCode> [<arguments of OpenCode>...]
// It does what the sh script does and one thing more. Like the script, it holds the start of the
// server until the driver has written its recorder state of the phase (#370; `--version`, the
// check of the extension, is not held), and the hold ends after `HOLD_MS` whatever happens. Then it
// writes the environment it got to `environ-<pid>.json` of the run directory, named by the PID the
// extension knows: the one it started (this process; on Windows the `.cmd` that started it, its
// parent). The guard (guard.ts) reads that file where it cannot read the environment of the
// process itself. Then it starts the real OpenCode with the same environment and standard streams
// (so the lease, stdin, still ends it), passes signals on and ends with its exit code.
// The extension ends the instance as a group (Linux, macOS) or as a process tree (`taskkill /T`,
// Windows), so this process and OpenCode go together.
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { FILES, HOLD_MS } from './shared.mjs';

/**
 * Waits until the driver has written its recorder state of the current phase, but at most `ms`.
 * @param {string} dir the run directory
 * @param {number} [ms]
 * @returns {Promise<boolean>} whether the state is there
 */
export async function hold(dir, ms = HOLD_MS) {
  const phase = readFileSync(join(dir, FILES.phase), 'utf8').trim();
  const state = join(dir, FILES.recorder(phase));
  const end = Date.now() + ms;
  while (!existsSync(state) && Date.now() < end) await sleep(100);
  return existsSync(state);
}

/**
 * The PID the extension knows this instance by: of the process it started. On Windows that is the
 * `.cmd` that runs this script, its parent.
 * @param {string} [platform] `process.platform`
 */
export function launchedPid(platform = process.platform) {
  return platform === 'win32' ? process.ppid : process.pid;
}

/**
 * @param {readonly string[]} argv `<dir> <real> [<arguments>...]`
 * @returns {Promise<number>} the exit code
 */
export async function launch([dir, real, ...args]) {
  if (dir === undefined || real === undefined) {
    throw new Error('usage: node hold.mjs <run directory> <OpenCode> [<arguments>...]');
  }
  if (args[0] !== '--version') {
    await hold(dir);
    writeFileSync(join(dir, FILES.environ(launchedPid())), JSON.stringify(process.env));
  }
  const child = spawn(real, args, { stdio: 'inherit', env: process.env, windowsHide: true });
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT', 'SIGHUP'])) {
    process.on(signal, () => child.kill(signal));
  }
  return new Promise((resolve) => {
    child.once('error', (error) => {
      console.error(`cannot start ${real}: ${error.message}`);
      resolve(127);
    });
    child.once('exit', (code, signal) => {
      resolve(code ?? 128 + (signal === null ? 1 : (constants.signals[signal] ?? 1)));
    });
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await launch(process.argv.slice(2)));
}
