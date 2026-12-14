// Decides whether a pull request changes only files on the docs-only allow-list
// (.github/ci-docs-only.txt), so that CI skips its heavy jobs and runs only `Lint` and the gate
// `CI` (issue #397). The `changes` job of ci.yml runs it.
//
// It fails closed: anything else than a pull request into `main` whose every changed file matches
// the list is a full run (`docs_only=false`): a push, a pull request into another branch (a green
// `CI` of a docs-only run against another base would count for `main` after a retarget, which
// starts no new run), a missing base or head commit, a failed `git`, no changed file, a missing or
// empty list, a pattern it does not understand, any error.
//
// The list is read from the base commit, not from the pull request, so a change to the list takes
// effect only after its merge, and the pull request that makes it is a full run. Changes to
// `.github/` and `scripts/` are never docs-only, whatever the list says. This guards against
// mistakes, not against a pull request that edits CI itself: that one runs its own workflow and
// script, and review of `.github/` and `scripts/` stays the boundary.
//
// Patterns: one per line, `#` starts a comment line, blank lines are ignored. `**` as a whole path
// segment matches any number of segments (`docs/specs/**`, `**/x.md`, `a/**/b`), `*` any part of
// one segment (no `/`), everything else is literal. Anything else that looks like a glob (`?`,
// `[`, `]`, `{`, `}`, `!`, `\`), a leading or trailing `/`, an empty segment, `.` or `..` is an
// error, so the run is a full one.
//
// Usage:
//   node scripts/ci-docs-only.mjs --event <name> [--base-ref <branch>] [--base <sha>] [--head <sha>]
// Writes `docs_only=true|false` and `reason=<text>` to $GITHUB_OUTPUT (to stdout without it) and a
// Markdown summary to $GITHUB_STEP_SUMMARY (if set). The reason is fixed text and counts, never a
// file name, so a file name cannot reach the step output. Exit 1 only if the result cannot be
// written.
import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { escapeCell, fence } from './ci-summary.mjs';

export const LIST_PATH = '.github/ci-docs-only.txt';
export const BASE_BRANCH = 'main';
const MAX_LISTED_FILES = 20;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const UNSUPPORTED = /[?[\]{}!\\]/;

/**
 * @typedef {{ docsOnly: boolean, reason: string, files: string[], outside: string[] }} Decision
 * @typedef {(args: string[]) => string} Git
 */

/**
 * The patterns of the list text: one per line, without comment and blank lines.
 * @param {string} text
 * @returns {string[]}
 */
export function parseList(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/**
 * The anchored regular expression of one pattern. Throws on what the subset does not support.
 * @param {string} pattern
 */
export function patternToRegExp(pattern) {
  if (UNSUPPORTED.test(pattern)) {
    throw new Error(`unsupported character in the pattern ${JSON.stringify(pattern)}`);
  }
  const segments = pattern.split('/');
  let source = '';
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`empty, "." or ".." segment in the pattern ${JSON.stringify(pattern)}`);
    }
    if (segment === '**') {
      // Last: one or more segments (a file below); otherwise zero or more segments.
      source += last ? '.+' : '(?:.+/)?';
      return;
    }
    if (segment.includes('**')) {
      throw new Error(`"**" must be a whole segment in the pattern ${JSON.stringify(pattern)}`);
    }
    source += segment
      .split('*')
      .map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
      .join('[^/]*');
    if (!last) source += '/';
  });
  // `s`: a file name may hold a line break.
  return new RegExp(`^${source}$`, 's');
}

/**
 * The regular expressions of all patterns; throws if any is not supported.
 * @param {readonly string[]} patterns
 */
export function compileList(patterns) {
  return patterns.map(patternToRegExp);
}

/**
 * Whether a changed path may skip the heavy jobs: it matches the list and is not one of the files
 * that steer CI itself.
 * @param {string} path
 * @param {readonly RegExp[]} regexps
 */
export function isDocsOnlyPath(path, regexps) {
  if (path.startsWith('.github/') || path.startsWith('scripts/')) return false;
  return regexps.some((regexp) => regexp.test(path));
}

/**
 * The paths of NUL-separated `git` output (`-z`).
 * @param {string} output
 */
export function splitNul(output) {
  return output.split('\0').filter((path) => path !== '');
}

/**
 * The decision for a changed file list and a list text. Throws on a bad pattern.
 * @param {readonly string[]} files
 * @param {string} listText
 * @returns {Decision}
 */
export function decideFiles(files, listText) {
  const patterns = parseList(listText);
  if (patterns.length === 0) {
    return { docsOnly: false, reason: 'the allow-list is empty', files: [...files], outside: [] };
  }
  const regexps = compileList(patterns);
  if (files.length === 0) {
    return { docsOnly: false, reason: 'no changed files', files: [], outside: [] };
  }
  const outside = files.filter((path) => !isDocsOnlyPath(path, regexps));
  const count = `${String(files.length)} changed ${files.length === 1 ? 'file' : 'files'}`;
  if (outside.length === 0) {
    const all = files.length === 1 ? 'on the allow-list' : 'all on the allow-list';
    return { docsOnly: true, reason: `${count}, ${all}`, files: [...files], outside };
  }
  const verb = outside.length === 1 ? 'is' : 'are';
  return {
    docsOnly: false,
    reason: `${String(outside.length)} of ${count} ${verb} not on the allow-list`,
    files: [...files],
    outside,
  };
}

/**
 * The whole decision, with `git` passed in. Never throws: an error is a full run.
 * @param {{ event: string, baseRef?: string, base?: string, head?: string, git: Git }} options
 * @returns {Decision}
 */
export function decide({ event, baseRef = '', base = '', head = '', git }) {
  /** @param {string} reason */
  const full = (reason) => ({ docsOnly: false, reason, files: [], outside: [] });
  if (event !== 'pull_request') {
    const name = /^[a-z_]{1,40}$/.test(event) ? event : 'unknown';
    return full(`not a pull request (event ${name})`);
  }
  if (baseRef === '') return full('no base branch');
  if (baseRef !== BASE_BRANCH) return full(`the base branch is not ${BASE_BRANCH}`);
  if (!SHA.test(base) || !SHA.test(head)) return full('no base or head commit');
  let listText;
  try {
    listText = git(['show', `${base}:${LIST_PATH}`]);
  } catch {
    return full('no allow-list on the base commit');
  }
  let files;
  try {
    // --no-renames: a rename is the old and the new path, so a file moved out of a listed folder
    // counts as a change outside it. -z: paths as they are, also with spaces or line breaks.
    files = splitNul(git(['diff', '--name-only', '--no-renames', '-z', `${base}...${head}`, '--']));
  } catch {
    return full('git diff failed');
  }
  try {
    return decideFiles(files, listText);
  } catch {
    return full('the allow-list of the base commit has an unsupported pattern');
  }
}

/**
 * One line of fixed text for the step output: no line breaks or other control characters.
 * @param {string} text
 */
export function outputLine(text) {
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200);
}

/**
 * A path for a code block: control characters shown as `?`.
 * @param {string} path
 */
function printable(path) {
  // eslint-disable-next-line no-control-regex -- replacing control characters is the point
  return path.replace(/[\u0000-\u001f\u007f]/g, '?');
}

/**
 * @param {string} heading
 * @param {readonly string[]} paths
 */
function pathBlock(heading, paths) {
  const shown = paths.slice(0, MAX_LISTED_FILES).map(printable);
  const more = paths.length > shown.length ? ` (the first ${String(shown.length)})` : '';
  return `\n${heading}${more}:\n\n${fence(shown.join('\n'))}\n`;
}

/**
 * Markdown for the job summary.
 * @param {Decision} decision
 */
export function renderSummary(decision) {
  const kind = decision.docsOnly ? 'Docs-only run' : 'Full run';
  let out = `## Changes\n\n**${kind}**: ${escapeCell(decision.reason)}\n`;
  if (decision.outside.length > 0) {
    out += pathBlock('Not on the allow-list', decision.outside);
  } else if (decision.docsOnly) {
    out += pathBlock('Changed files', decision.files);
  }
  out += `\nThe allow-list is \`${LIST_PATH}\` of the base commit.\n`;
  return out;
}

/** @type {Git} */
function runGit(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * @param {readonly string[]} argv
 * @returns {Map<string, string>}
 */
export function parseArgs(argv) {
  const options = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i] ?? '';
    const value = argv[i + 1];
    if (!['--event', '--base-ref', '--base', '--head'].includes(name) || value === undefined) {
      throw new Error(
        'usage: ci-docs-only.mjs --event <name> [--base-ref <branch>] [--base <sha>] [--head <sha>]',
      );
    }
    options.set(name.slice(2), value);
  }
  return options;
}

/**
 * @param {readonly string[]} argv
 * @param {{ git?: Git, env?: NodeJS.ProcessEnv }} [deps]
 */
export function main(argv, { git = runGit, env = process.env } = {}) {
  /** @type {Decision} */
  let decision;
  try {
    const options = parseArgs(argv);
    decision = decide({
      event: options.get('event') ?? '',
      baseRef: options.get('base-ref') ?? '',
      base: options.get('base') ?? '',
      head: options.get('head') ?? '',
      git,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    decision = { docsOnly: false, reason: 'bad usage', files: [], outside: [] };
  }
  const output = `docs_only=${String(decision.docsOnly)}\nreason=${outputLine(decision.reason)}\n`;
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, output);
  else process.stdout.write(output);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, renderSummary(decision));
  console.error(`${decision.docsOnly ? 'docs-only' : 'full'} run: ${decision.reason}`);
  return decision;
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
