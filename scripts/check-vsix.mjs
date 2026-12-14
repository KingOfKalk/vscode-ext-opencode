// Compares the file list of a .vsix against the exact expected contents, and its build commit.
// Usage: node scripts/check-vsix.mjs [--dev] [--commit <sha>] <file.vsix>
// With --commit the packaged package.json must name that commit in `build.commit` (a CI build,
// scripts/package.mjs); without, it must name none (a local or release build).
// Dev code (SPEC-DIST-06): a release .vsix, without --dev, fails on any `opencode.dev.` command, the
// dev display name or dev marker string in package.json, the l10n files or dist/ (the bundles and
// main.css); with --dev
// (the dev build, `npm run package:dev`) the dev commands must be in package.json, and the markers in
// the bundles of the host and the webview, so a dev .vsix that is no dev build fails too.
// Exits 1 on any missing or unexpected file, a wrong build commit, dev code where there must be
// none (or none where there must be some), or any failure to read the archive.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The dev commands and the marker strings of the dev build: src/dev/manifest.json. */
/**
 * @type {{
 *   commandPrefix: string,
 *   displayName: string,
 *   commands: { command: string }[],
 *   markers: { host: string[], webview: string[] },
 * }}
 */
const dev = JSON.parse(readFileSync(new URL('../src/dev/manifest.json', import.meta.url), 'utf8'));
export const DEV_COMMAND_PREFIX = dev.commandPrefix;
/** The display name of the dev build in package.json; a release never has it. */
export const DEV_DISPLAY_NAME = dev.displayName;
export const DEV_COMMANDS = dev.commands.map((item) => item.command);
export const DEV_MARKERS = { host: dev.markers.host, webview: dev.markers.webview };
const HOST_BUNDLE = 'extension/dist/extension.js';
const WEBVIEW_BUNDLE = 'extension/dist/webview/main.js';

/** The tab icons of the chat editor that esbuild.mjs writes: per icon a light and a dark one. */
const icons = JSON.parse(
  readFileSync(new URL('../src/chat/tab-icons.json', import.meta.url), 'utf8'),
);
export const TAB_ICONS = [...new Set([...Object.values(icons.statuses), icons.fallback])]
  .flatMap((name) => [
    `extension/dist/icons/${name}-light.svg`,
    `extension/dist/icons/${name}-dark.svg`,
  ])
  .sort();

/** Entries as vsce writes them into the archive. */
export const REQUIRED_FILES = [
  'extension/dist/webview/main.js',
  'extension/dist/webview/main.css',
  'extension/dist/webview/codicon.ttf',
  'extension/dist/THIRD-PARTY-NOTICES.txt',
  'extension/dist/instructions/default.md',
  ...TAB_ICONS,
  'extension/package.json',
  'extension/package.nls.json',
  'extension/package.nls.de.json',
  'extension/l10n/bundle.l10n.json',
  'extension/l10n/bundle.l10n.de.json',
  'extension/media/icon.png',
  'extension/media/opencode.woff',
  'extension/media/opencode.svg',
  'extension/docs/user-guide.md',
  'extension/dist/extension.js',
  'extension/readme.md',
  'extension/LICENSE.txt',
  'extension.vsixmanifest',
  '[Content_Types].xml',
];

/** Allowed: only there once release-please has written CHANGELOG.md. */
export const OPTIONAL_FILES = ['extension/changelog.md'];

/**
 * The chunks of the webview (SPEC-CHAT-10, -11, issue 390): Mermaid and its diagram types, loaded
 * with the first diagram. esbuild names them `chunks/<name>-<hash>.js` (scripts/build-options.mjs),
 * so they are matched by this pattern, not listed; no other file may be in chunks/.
 */
export const CHUNK = /^extension\/dist\/webview\/chunks\/[A-Za-z0-9_.-]+-[A-Z0-9]{8}\.js$/;

/**
 * The chunks of a listing, and what is wrong with them: none at all (a build without code
 * splitting, or without Mermaid), or a file in chunks/ that is not one.
 * @param {readonly string[]} listing
 * @returns {{ chunks: string[], rest: string[], problems: string[] }}
 */
export function splitChunks(listing) {
  const files = listing.filter((name) => !name.endsWith('/'));
  const chunks = files.filter((name) => CHUNK.test(name));
  const problems = [
    ...(chunks.length === 0 ? ['missing: extension/dist/webview/chunks/*.js'] : []),
    ...files
      .filter((name) => name.startsWith('extension/dist/webview/chunks/') && !CHUNK.test(name))
      .map((name) => `unexpected: ${name}`),
  ];
  return {
    chunks,
    rest: listing.filter(
      (name) => !CHUNK.test(name) && !name.startsWith('extension/dist/webview/chunks/'),
    ),
    problems,
  };
}

/**
 * Compares an archive listing with the expected one.
 * Directory entries (trailing slash) are ignored; duplicates collapse.
 * @param {readonly string[]} actual
 * @param {readonly string[]} required
 * @param {readonly string[]} optional
 * @returns {{ missing: string[], unexpected: string[] }} both sorted
 */
export function compareListing(actual, required, optional) {
  const present = new Set(actual.filter((name) => !name.endsWith('/')));
  const allowed = new Set([...required, ...optional]);
  return {
    missing: required.filter((name) => !present.has(name)).sort(),
    unexpected: [...present].filter((name) => !allowed.has(name)).sort(),
  };
}

/**
 * What is wrong with the build commit of a packaged package.json; undefined if nothing is.
 * @param {unknown} manifest the parsed package.json
 * @param {string | undefined} expected the commit of `--commit`; undefined: there may be none
 * @returns {string | undefined}
 */
export function buildCommitProblem(manifest, expected) {
  const build =
    typeof manifest === 'object' && manifest !== null && 'build' in manifest
      ? manifest.build
      : undefined;
  if (expected === undefined) {
    return build === undefined ? undefined : `build: expected none, found ${JSON.stringify(build)}`;
  }
  const commit =
    typeof build === 'object' && build !== null && 'commit' in build ? build.commit : undefined;
  return commit === expected
    ? undefined
    : `build.commit: expected ${expected}, found ${JSON.stringify(commit) ?? 'none'}`;
}

/**
 * The arguments `[--dev] [--commit <sha>] <file.vsix>` (the two options in any order, each once);
 * undefined if they are not that.
 * @param {readonly string[]} args
 * @returns {{ vsixPath: string, commit: string | undefined, dev: boolean } | undefined}
 */
export function parseArgs(args) {
  let dev = false;
  /** @type {string | undefined} */
  let commit;
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--dev' && !dev) {
      dev = true;
    } else if (arg === '--commit' && commit === undefined) {
      const value = args[++index];
      if (value === undefined || !/^[0-9a-f]{40}$/.test(value)) return undefined;
      commit = value;
    } else {
      break;
    }
  }
  const vsixPath = args[index];
  if (args.length !== index + 1 || vsixPath === undefined || vsixPath.startsWith('-')) {
    return undefined;
  }
  return { vsixPath, commit, dev };
}

/**
 * Whether the text of an entry of the archive is where dev code would show: the manifest, the
 * l10n files and everything below dist/ but the font. The prose of the user guide, the readme and
 * the changelog may name a command.
 * @param {string} name
 * @returns {boolean}
 */
export function isScanned(name) {
  if (name.endsWith('/') || name.endsWith('.ttf')) return false;
  return (
    name.startsWith('extension/dist/') ||
    name.startsWith('extension/l10n/') ||
    /^extension\/package(\.nls(\.[a-z]+)?)?\.json$/.test(name)
  );
}

/**
 * What is wrong with dev code in a .vsix; empty if nothing is.
 * Release (`dev` false): not one dev command prefix or marker in any scanned entry. Dev: the
 * commands of package.json are exactly those of src/dev/manifest.json, and the markers of the host
 * are in its bundle, those of the webview in its bundle.
 * @param {ReadonlyMap<string, string>} entries the text of every scanned entry, by name
 * @param {boolean} dev
 * @returns {string[]}
 */
export function devProblems(entries, dev) {
  /** @type {string[]} */
  const problems = [];
  if (!dev) {
    const needles = [
      ...new Set([
        DEV_COMMAND_PREFIX,
        DEV_DISPLAY_NAME,
        ...DEV_MARKERS.host,
        ...DEV_MARKERS.webview,
      ]),
    ];
    for (const [name, text] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
      for (const needle of needles) {
        if (text.includes(needle)) problems.push(`${name}: dev code in a release: ${needle}`);
      }
    }
    return problems;
  }
  const manifestText = entries.get('extension/package.json');
  /** @type {string[]} */
  let commands = [];
  try {
    const parsed = JSON.parse(manifestText ?? '');
    commands = (parsed?.contributes?.commands ?? [])
      .map((/** @type {{ command?: unknown }} */ item) => item.command)
      .filter(
        (/** @type {unknown} */ id) => typeof id === 'string' && id.startsWith(DEV_COMMAND_PREFIX),
      );
  } catch {
    problems.push('extension/package.json: not JSON');
  }
  try {
    if (JSON.parse(manifestText ?? '').displayName !== DEV_DISPLAY_NAME) {
      problems.push(`extension/package.json: displayName is not ${DEV_DISPLAY_NAME}`);
    }
  } catch {
    // Reported above.
  }
  for (const id of DEV_COMMANDS) {
    if (!commands.includes(id)) problems.push(`extension/package.json: dev command missing: ${id}`);
  }
  for (const id of commands) {
    if (!DEV_COMMANDS.includes(id))
      problems.push(`extension/package.json: unknown dev command: ${id}`);
  }
  for (const [bundle, markers] of [
    [HOST_BUNDLE, DEV_MARKERS.host],
    [WEBVIEW_BUNDLE, DEV_MARKERS.webview],
  ]) {
    const text = entries.get(String(bundle));
    for (const marker of markers) {
      if (!text?.includes(marker))
        problems.push(`${String(bundle)}: dev marker missing: ${marker}`);
    }
  }
  return problems;
}

/**
 * @param {string[]} args
 * @returns {string} the standard output
 */
function unzip(args) {
  // The bundles are some MB: more than the default 1 MiB of output.
  const result = spawnSync('unzip', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) {
    throw new Error(`cannot run unzip: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`unzip failed (exit ${String(result.status)}): ${result.stderr.trim()}`);
  }
  return result.stdout;
}

/**
 * @param {string} vsixPath
 * @returns {string[]}
 */
function listArchive(vsixPath) {
  return unzip(['-Z1', vsixPath])
    .split('\n')
    .filter((line) => line !== '');
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(
      'usage: node scripts/check-vsix.mjs [--dev] [--commit <40-character commit SHA>] <file.vsix>',
    );
    return 1;
  }
  const { vsixPath, commit, dev } = parsed;
  const listing = listArchive(vsixPath);
  const { chunks, rest, problems: chunkProblems } = splitChunks(listing);
  const { missing, unexpected } = compareListing(rest, REQUIRED_FILES, OPTIONAL_FILES);
  for (const name of missing) console.error(`missing: ${name}`);
  for (const name of unexpected) console.error(`unexpected: ${name}`);
  for (const problem of chunkProblems) console.error(problem);
  if (missing.length > 0 || unexpected.length > 0 || chunkProblems.length > 0) {
    console.error(`${vsixPath}: contents differ from the expected list`);
    return 1;
  }
  console.log(
    `${vsixPath}: contents match the expected list, with ${String(chunks.length)} webview chunks`,
  );
  const problem = buildCommitProblem(
    JSON.parse(unzip(['-p', vsixPath, 'extension/package.json'])),
    commit,
  );
  if (problem) {
    console.error(`${vsixPath}: ${problem}`);
    return 1;
  }
  console.log(
    `${vsixPath}: ${commit === undefined ? 'no build commit' : `build commit ${commit}`}`,
  );
  const entries = new Map(
    listing.filter(isScanned).map((name) => [name, unzip(['-p', vsixPath, name])]),
  );
  const found = devProblems(entries, dev);
  for (const problem of found) console.error(`${vsixPath}: ${problem}`);
  if (found.length > 0) return 1;
  console.log(
    `${vsixPath}: ${dev ? 'a dev build: dev commands and markers present' : 'no dev code'}`,
  );
  return 0;
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
