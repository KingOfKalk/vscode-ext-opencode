// What the Integration runner reads after each phase: the logs of that start of VS Code and the
// ports of its OpenCode instances. Pure where it can be, for the unit tests.
import { existsSync, globSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXTENSION_LOG_ID } from '../smoke/results.mjs';

/**
 * The log directories of a profile that hold the logs of a window, oldest first: VS Code starts
 * one per start, named by its time in seconds. The command line that installs the .vsix makes one
 * without a window, and a VS Code started in the same second writes into that one.
 * @param {string} profile
 */
export function logDirs(profile) {
  try {
    return readdirSync(join(profile, 'logs'))
      .filter((name) => existsSync(join(profile, 'logs', name, 'window1')))
      .sort();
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

/**
 * The pids of the instances in an "OpenCode" log, from the same lines as `instancePorts`. The
 * extension starts OpenCode in its own process group, so ending VS Code does not end it.
 * @param {string} log
 * @returns {number[]}
 */
export function instancePids(log) {
  return [
    ...new Set([...log.matchAll(/ runs at \S+ \(pid (\d+)\)/g)].map((match) => Number(match[1]))),
  ];
}

/**
 * The time of the first line of a log that contains `text`, in milliseconds since the epoch; VS
 * Code writes local times ("2026-12-03 18:31:36.530 [info] …"). Undefined if no line has it.
 * @param {string} log
 * @param {string} text
 */
export function firstLogTime(log, text) {
  for (const line of log.split('\n')) {
    if (!line.includes(text)) continue;
    const match = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{3}) /.exec(line);
    if (match) return new Date(`${match[1]}T${match[2]}`).getTime();
  }
  return undefined;
}

/**
 * Variables that would give OpenCode another config or a real provider: OpenCode's own, and API
 * keys, tokens and cloud credentials. The runner sets what OpenCode needs after dropping these.
 */
const CREDENTIALS =
  /^OPENCODE_|_API_KEY$|_TOKEN$|_SECRET|_ACCESS_KEY|_CREDENTIALS$|^(AWS|AZURE|GOOGLE|VERTEX|ANTHROPIC|OPENAI)_/;

/**
 * An environment without the variables of `CREDENTIALS`.
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
export function withoutCredentials(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !CREDENTIALS.test(name)));
}
