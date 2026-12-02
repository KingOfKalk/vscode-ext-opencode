// Compares the file list of a .vsix against the exact expected contents.
// Usage: node scripts/check-vsix.mjs <file.vsix>
// Exits 1 on any missing or unexpected file, or on any failure to read the archive.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
  ...TAB_ICONS,
  'extension/package.json',
  'extension/package.nls.json',
  'extension/package.nls.de.json',
  'extension/l10n/bundle.l10n.json',
  'extension/l10n/bundle.l10n.de.json',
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
 * @param {string} vsixPath
 * @returns {string[]}
 */
function listArchive(vsixPath) {
  const result = spawnSync('unzip', ['-Z1', vsixPath], { encoding: 'utf8' });
  if (result.error) {
    throw new Error(`cannot run unzip: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`unzip failed (exit ${String(result.status)}): ${result.stderr.trim()}`);
  }
  return result.stdout.split('\n').filter((line) => line !== '');
}

function main() {
  const vsixPath = process.argv[2];
  if (!vsixPath) {
    console.error('usage: node scripts/check-vsix.mjs <file.vsix>');
    return 1;
  }
  const { missing, unexpected } = compareListing(
    listArchive(vsixPath),
    REQUIRED_FILES,
    OPTIONAL_FILES,
  );
  for (const name of missing) console.error(`missing: ${name}`);
  for (const name of unexpected) console.error(`unexpected: ${name}`);
  if (missing.length > 0 || unexpected.length > 0) {
    console.error(`${vsixPath}: contents differ from the expected list`);
    return 1;
  }
  console.log(`${vsixPath}: contents match the expected list`);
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
