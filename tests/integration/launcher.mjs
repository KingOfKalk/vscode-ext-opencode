// The file the extension starts as OpenCode in the integration run (`opencode.binaryPath`), per
// system: what run.mjs writes. Pure, for the unit tests.
import { join } from 'node:path';
import { FILES, HOLD_MS } from './shared.mjs';

/**
 * Which launcher the run uses: `sh`, a POSIX script that holds the start and `exec`s OpenCode (the
 * environment of the instance is read from /proc, Linux), or `node`, `hold.mjs` (macOS, Windows,
 * and Linux with INTEGRATION_LAUNCHER=node).
 * @param {string} [platform] `process.platform`
 * @param {string | undefined} [override] INTEGRATION_LAUNCHER
 * @returns {'sh' | 'node'}
 */
export function launcherKind(
  platform = process.platform,
  override = process.env.INTEGRATION_LAUNCHER,
) {
  if (override !== undefined && override !== 'sh' && override !== 'node') {
    throw new Error(`INTEGRATION_LAUNCHER is ${JSON.stringify(override)}, expected sh or node`);
  }
  if (platform !== 'linux') return 'node';
  return override === 'node' ? 'node' : 'sh';
}

/** @param {string} text */
const shQuote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The POSIX script of `holdingBinary` (#370): holds the start of the server until the driver has
 * written its recorder state of the phase, then replaces itself with the real binary (`exec`: same
 * process, same group, same environment). `--version` is not held.
 * @param {{ dir: string, binary: string }} options the run directory, the real OpenCode
 */
export function shScript({ dir, binary }) {
  return [
    '#!/bin/sh',
    'set -eu',
    `real=${shQuote(binary)}`,
    `state=${shQuote(join(dir, 'recorder-'))}"$(cat ${shQuote(join(dir, FILES.phase))})".json`,
    'if [ "${1:-}" != "--version" ]; then',
    '  waited=0',
    `  while [ ! -e "$state" ] && [ "$waited" -lt ${String(HOLD_MS / 100)} ]; do`,
    '    sleep 0.1',
    '    waited=$((waited + 1))',
    '  done',
    'fi',
    'exec "$real" "$@"',
    '',
  ].join('\n');
}

/**
 * The variables the Windows `.cmd` reads its paths from (#455), by the option of `nodeScript`.
 * `cmd.exe` reads a batch file in the OEM code page, so a path in the file itself with a character
 * outside it (`C:\Users\Jürgen\…`) would name another file; a variable keeps every character.
 */
export const LAUNCHER_VARIABLES = Object.freeze({
  node: 'INTEGRATION_HOLD_NODE',
  hold: 'INTEGRATION_HOLD_SCRIPT',
  dir: 'INTEGRATION_HOLD_DIR',
  binary: 'INTEGRATION_HOLD_BINARY',
});

/**
 * The file that starts `hold.mjs`: an sh script that `exec`s node (the process the extension
 * started stays the one that runs it), on Windows a `.cmd` (the extension runs it through
 * `cmd.exe`, and ends the tree below it). The `.cmd` is ASCII only, whatever the paths: it reads
 * them from the variables of `launcherEnv`, which the environment of VS Code must have.
 * @param {{ platform?: string, node: string, hold: string, dir: string, binary: string }} options
 *   node: the Node of this run; hold: hold.mjs; dir: the run directory; binary: the real OpenCode
 */
export function nodeScript({ platform = process.platform, node, hold, dir, binary }) {
  if (platform === 'win32') {
    launcherEnv({ platform, node, hold, dir, binary });
    const { node: n, hold: h, dir: d, binary: b } = LAUNCHER_VARIABLES;
    return ['@echo off', `"%${n}%" "%${h}%" "%${d}%" "%${b}%" %*`, 'exit /b %ERRORLEVEL%', ''].join(
      '\r\n',
    );
  }
  return `#!/bin/sh\nexec ${[node, hold, dir, binary].map(shQuote).join(' ')} "$@"\n`;
}

/**
 * The variables the launcher of `nodeScript` needs (#455): on Windows the paths, by
 * `LAUNCHER_VARIABLES`; elsewhere none, the script holds them. A path with a character that
 * cannot be quoted (`"`) or carried (a line break, NUL) is refused.
 * @param {{ platform?: string, node: string, hold: string, dir: string, binary: string }} options
 * @returns {Record<string, string>}
 */
export function launcherEnv({ platform = process.platform, ...paths }) {
  if (platform !== 'win32') return {};
  /** @type {Record<string, string>} */
  const env = {};
  for (const key of /** @type {const} */ (['node', 'hold', 'dir', 'binary'])) {
    const path = paths[key];
    if (/["\r\n\0]/.test(path)) throw new Error(`${path} has a character the .cmd cannot quote`);
    env[LAUNCHER_VARIABLES[key]] = path;
  }
  return env;
}

/**
 * The name of the launcher in the run directory: Windows runs only a `.cmd` (or `.exe`).
 * @param {string} [platform] `process.platform`
 */
export function launcherName(platform = process.platform) {
  return platform === 'win32' ? 'opencode-held.cmd' : 'opencode-held';
}
