// What the Integration runner reads after each phase: the logs of that start of VS Code and the
// ports of its OpenCode instances. Pure where it can be, for the unit tests.
import { globSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXTENSION_LOG_ID } from '../smoke/results.mjs';

/**
 * The log directories of a profile, oldest first: VS Code starts one per start, named by its time.
 * @param {string} profile
 */
export function logDirs(profile) {
  try {
    return readdirSync(join(profile, 'logs')).sort();
  } catch {
    return [];
  }
}

/**
 * @param {string} cwd
 * @param {string} pattern
 * @param {(file: string) => boolean} [keep]
 */
function readAll(cwd, pattern, keep = () => true) {
  return globSync(pattern, { cwd })
    .filter(keep)
    .map((file) => readFileSync(join(cwd, file), 'utf8'))
    .join('');
}

/**
 * The log of the extension host of one start of VS Code, or '' if there is none.
 * @param {string} profile
 * @param {string} dir its log directory, from `logDirs`
 */
export function readHostLog(profile, dir) {
  return readAll(join(profile, 'logs', dir), 'window1/exthost/exthost.log');
}

/**
 * The "OpenCode" log channel of the extension of one start of VS Code, or '' if there is none.
 * @param {string} profile
 * @param {string} dir its log directory, from `logDirs`
 */
export function readOwnLog(profile, dir) {
  return readAll(join(profile, 'logs', dir), '**/OpenCode.log', (file) =>
    file.toLowerCase().split(/[\\/]/).includes(EXTENSION_LOG_ID),
  );
}

/**
 * The ports of the instances in an "OpenCode" log: the line "OpenCode X runs at <url> (pid N)" of
 * each start (SPEC-INST-03).
 * @param {string} log
 * @returns {number[]}
 */
export function instancePorts(log) {
  return [
    ...new Set(
      [...log.matchAll(/ runs at http:\/\/(?:127\.0\.0\.1|\[::1\]):(\d+) \(pid /g)].map((match) =>
        Number(match[1]),
      ),
    ),
  ];
}
