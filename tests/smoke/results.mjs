// What the smoke suite (in the extension host) and the runner (outside) share.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, sep } from 'node:path';

/**
 * @typedef {{ name: string, status: 'pending' | 'running' | 'passed' | 'failed', error?: string }} CheckResult
 */

/** The ID of the extension as VS Code writes it into its logs: in lower case. */
export const EXTENSION_LOG_ID = 'kingofkalk.vscode-ext-opencode';

/** Below `logs/` of the profile; VS Code starts a new directory per run. */
export const LOGS = {
  host: '*/window1/exthost/exthost.log',
  renderer: '*/window1/renderer.log',
};

/**
 * The files below `cwd` that match a pattern, as paths with `/` (also on Windows), sorted. A
 * small glob, the same on every system (`fs.globSync` is not): `/` separates segments, `*` is
 * any run of characters within one, `**` as a whole segment any number of segments; the rest is
 * literal. No directory, or none readable, is no file; an entry that cannot be read is skipped.
 * @param {string} cwd
 * @param {string} pattern
 * @returns {string[]}
 */
export function findFiles(cwd, pattern) {
  const literal = (/** @type {string} */ text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const source = pattern
    .split('/')
    .map((segment) =>
      segment === '**' ? '(?:[^/]+/)*' : `${segment.split('*').map(literal).join('[^/]*')}/`,
    )
    .join('')
    .replace(/\/$/, '');
  const matcher = new RegExp(`^${source}$`);
  /** @type {string[]} */
  let entries;
  try {
    entries = readdirSync(cwd, { recursive: true, encoding: 'utf8' });
  } catch {
    return [];
  }
  // An entry that cannot be read (gone since the walk, a dangling link) is no file; the others stay.
  const isFile = (/** @type {string} */ file) => {
    try {
      return statSync(join(cwd, file)).isFile();
    } catch {
      return false;
    }
  };
  return entries
    .map((file) => file.split(sep).join('/'))
    .filter((file) => matcher.test(file) && isFile(file))
    .sort();
}

/**
 * The text of a log, or '' if it does not exist (yet).
 * @param {string} profile
 * @param {string} pattern one of `LOGS`
 */
export function readLog(profile, pattern) {
  const cwd = join(profile, 'logs');
  return findFiles(cwd, pattern)
    .map((file) => readFileSync(join(cwd, file), 'utf8'))
    .join('');
}

/**
 * The text of a log output channel of the extension (`<name>.log` in a directory named after the
 * extension, below `logs/`), or '' if there is none.
 * @param {string} profile
 * @param {string} name the channel name, e.g. `OpenCode`
 */
export function readChannelLog(profile, name) {
  const cwd = join(profile, 'logs');
  return findFiles(cwd, `**/${name}.log`)
    .filter((file) => file.toLowerCase().split(/[\\/]/).includes(EXTENSION_LOG_ID))
    .map((file) => readFileSync(join(cwd, file), 'utf8'))
    .join('');
}

/**
 * The errors and warnings in a log, each with the lines that belong to it.
 * @param {string} text
 */
export function problems(text) {
  return text
    .split(/\n(?=\d{4}-\d\d-\d\d \S+ \[)/)
    .map((entry) => entry.trimEnd())
    .filter((entry) => /^\S+ \S+ \[(error|warning)\] /.test(entry));
}

/** The check of suite.ts that opens the view container; run.mjs reads its result. */
export const VIEW_CHECK =
  'opening the view container starts the instance without OpenCode installed (SPEC-INST-02 AC-2)';

/**
 * The errors of the "OpenCode" log that the smoke tests cause on purpose: the setting
 * `opencode.binaryPath` points at a file that does not exist, and opening the view container
 * (SPEC-INST-02 AC-2) makes the binary check fail and the extension log why (SPEC-INST-01 AC-1).
 * They are allowed only if that check passed, and each only once: an error that comes twice, or
 * without the check, is a problem. Every other problem stays one.
 * @param {readonly string[]} entries from `problems`
 * @param {{ viewChecked: boolean }} options `viewChecked`: the view check passed
 */
export function withoutExpectedProblems(entries, { viewChecked }) {
  if (!viewChecked) return [...entries];
  const expected = [
    /^\S+ \S+ \[error\] OpenCode failed: notFound$/,
    /^\S+ \S+ \[error\] OpenCode was not found at .+\. Install it or correct its path\.$/,
  ];
  const seen = new Set();
  return entries.filter((entry) => {
    const index = expected.findIndex((pattern) => pattern.test(entry));
    if (index < 0 || seen.has(index)) return true;
    seen.add(index);
    return false;
  });
}

/**
 * The problems of the extension in the log of the extension host: errors and warnings that name
 * it, and errors that name no extension (for example a rejected call into VS Code). What built-in
 * extensions log is not ours, and VS Code names all extensions in a warning about the suite. While
 * it ends, VS Code logs errors of its own.
 * @param {string} text
 */
export function hostProblems(text) {
  const end = text.search(/^.*Extension host terminating/m);
  const [running, ending] = end < 0 ? [text, ''] : [text.slice(0, end), text.slice(end)];
  const ours = (/** @type {string} */ entry) => entry.includes(EXTENSION_LOG_ID);
  const suite = (/** @type {string} */ entry) =>
    /Could not identify extension for 'vscode' require call from \S+[\\/]suite\.js\./.test(entry);
  return [
    ...problems(running).filter(
      (entry) =>
        (ours(entry) && !suite(entry)) ||
        (/^\S+ \S+ \[error\] /.test(entry) &&
          !/\[vscode\.|[\\/]resources[\\/]app[\\/]extensions[\\/]/i.test(entry)),
    ),
    ...problems(ending).filter(ours),
  ];
}

/**
 * @typedef {{ file: string, results: readonly CheckResult[], message: string }} Stage
 *   message: what went wrong outside the checks, or ''
 */

/**
 * The results in the shape of the Vitest JSON report, for scripts/ci-summary.mjs: one file per
 * stage of the smoke tests.
 * @param {readonly Stage[]} stages
 * @param {number} startTime
 * @param {number} endTime
 */
export function toReport(stages, startTime, endTime) {
  const all = stages.flatMap(({ results }) => results);
  const count = (
    /** @type {readonly CheckResult[]} */ results,
    /** @type {CheckResult['status'][]} */ ...statuses
  ) => results.filter(({ status }) => statuses.includes(status)).length;
  return {
    numTotalTests: all.length,
    numPassedTests: count(all, 'passed'),
    numFailedTests: count(all, 'failed', 'running'),
    numPendingTests: count(all, 'pending'),
    numTodoTests: 0,
    startTime,
    testResults: stages.map(({ file, results, message }) => ({
      name: file,
      status: count(results, 'failed', 'running') > 0 || message !== '' ? 'failed' : 'passed',
      startTime,
      endTime,
      message,
      assertionResults: results.map(({ name, status, error }) => ({
        fullName: name,
        status: status === 'running' ? 'failed' : status,
        failureMessages: status === 'running' ? ['did not finish'] : error ? [error] : [],
      })),
    })),
  };
}

/**
 * The modules of the chat editor's bundle (SPEC-CHAT-11, issue 390): from `main.js` in `root`
 * (dist/webview), every file it imports, statically or with `import()`, and every file those
 * import, as paths relative to `root`. `missing`: an import that is no file there (or leaves the
 * folder); `unused`: a file of `chunks/` nothing imports.
 * @param {string} root
 * @returns {{ modules: string[], missing: string[], unused: string[] }}
 */
export function webviewModules(root) {
  /** @type {Set<string>} */
  const modules = new Set();
  /** @type {Set<string>} */
  const missing = new Set();
  const queue = ['main.js'];
  while (queue.length > 0) {
    const file = /** @type {string} */ (queue.shift());
    if (modules.has(file) || missing.has(file)) continue;
    /** @type {string} */
    let text;
    try {
      if (file.startsWith('../') || file.startsWith('/')) throw new Error('outside');
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      missing.add(file);
      continue;
    }
    modules.add(file);
    for (const match of text.matchAll(
      /(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+\.js)["']/g,
    )) {
      queue.push(posix.normalize(posix.join(posix.dirname(file), match[1] ?? '')));
    }
  }
  // `readdirSync`, not `globSync`: the suite runs in the extension host of VS Code 1.95.0 (Node 20).
  /** @type {string[]} */
  let names = [];
  try {
    names = readdirSync(join(root, 'chunks'));
  } catch {
    // No chunks folder: every chunk an import names is missing.
  }
  const chunks = names.filter((name) => name.endsWith('.js')).map((name) => `chunks/${name}`);
  return {
    modules: [...modules].sort(),
    missing: [...missing].sort(),
    unused: chunks.filter((file) => !modules.has(file)).sort(),
  };
}
