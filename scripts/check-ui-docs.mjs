// Checks the labelled UI screenshots of docs/ui/ (issue #110).
// Usage: node scripts/check-ui-docs.mjs [--fresh <dir>]
// Without --fresh: the committed docs/ui/ against docs/ui-elements.md (no browser needed).
// With --fresh (the E2E job): `<dir>` holds what `npm run docs:ui` made now (UI_DOCS_OUT=<dir>); its
// manifest must equal the committed one. Pixels are never compared: fonts differ between machines,
// the IDs each image shows and the state it was taken in do not.
// Checks, each naming what is wrong:
// - the manifest of the images made now is the committed one (else: run `npm run docs:ui`)
// - every image of the manifest is committed, no other image is, and none is above 150 KB
// - every webview ID of docs/ui-elements.md (but `chat.code-token`) is in at least one image
// - every ID of an image is in the catalog
// - docs/ui-elements.md shows every image, and only images of the manifest
// Exits 1 on any problem.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BYTES = 150 * 1024;
/** An element per word of code: no box, no label, in no image. */
export const NOT_SHOWN = ['chat.code-token'];

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REGENERATE = 'run `npm run docs:ui` in the Playwright container and commit docs/ui/';

/** The webview IDs of the catalog: the rows of docs/ui-elements.md whose ID starts with `chat.`. */
export function catalogIds(markdown) {
  return [...markdown.matchAll(/^\| `(chat\.[a-z][\w-]*)` \|/gm)].map((match) => match[1]);
}

/** The images docs/ui-elements.md shows, by file name: `![...](ui/name.png)`. */
export function shownImages(markdown) {
  return [...markdown.matchAll(/!\[[^\]]*\]\(ui\/([^)\s]+\.png)\)/g)].map((match) => match[1]);
}

/**
 * @typedef {{ theme?: string, images: Record<string, { state: string, ids: string[] }> }} Manifest
 */

/**
 * The problems of the manifests against each other and the catalog.
 * `committed` and `fresh` are parsed manifest.json files (`fresh` may be undefined),
 * `sizes` maps a committed image name to its size in bytes and `freshSizes` a fresh one.
 * @param {{ committed: Manifest, fresh?: Manifest, catalog: string[], sizes: Record<string, number>,
 *   freshSizes?: Record<string, number>, shown: string[] }} input
 * @returns {string[]}
 */
export function problems({ committed, fresh, catalog, sizes, freshSizes, shown }) {
  const found = [];
  const images = committed?.images ?? {};
  if (fresh !== undefined) {
    const mine = JSON.stringify(sortedManifest(committed));
    if (mine !== JSON.stringify(sortedManifest(fresh))) {
      found.push(...manifestDifference(committed, fresh));
      found.push(`docs/ui/manifest.json is out of date: ${REGENERATE}`);
    }
  }
  for (const name of Object.keys(images)) {
    if (!(name in sizes)) found.push(`docs/ui/${name} is in the manifest but not committed`);
  }
  for (const name of Object.keys(sizes)) {
    if (!(name in images)) found.push(`docs/ui/${name} is committed but not in the manifest`);
  }
  for (const [where, list] of [
    ['docs/ui/', sizes],
    ['the new ', freshSizes ?? {}],
  ]) {
    for (const [name, size] of Object.entries(list)) {
      if (size > MAX_BYTES) {
        found.push(
          `${where}${name} is ${Math.round(size / 1024)} KB, above ${MAX_BYTES / 1024} KB: crop or split it`,
        );
      }
    }
  }
  const inImages = new Set(Object.values(fresh?.images ?? images).flatMap((image) => image.ids));
  const known = new Set(catalog);
  for (const id of catalog) {
    if (!NOT_SHOWN.includes(id) && !inImages.has(id)) {
      found.push(`${id} is in docs/ui-elements.md but in no image: add a state that shows it`);
    }
  }
  for (const id of inImages) {
    if (!known.has(id)) found.push(`${id} is in an image but not in docs/ui-elements.md`);
  }
  const used = new Set(shown);
  for (const name of Object.keys(images)) {
    if (!used.has(name)) found.push(`docs/ui-elements.md does not show ui/${name}`);
  }
  for (const name of used) {
    if (!(name in images)) found.push(`docs/ui-elements.md shows ui/${name}, not in the manifest`);
  }
  return found;
}

/** The manifest with its images and their IDs in a fixed order, for comparing. */
function sortedManifest(manifest) {
  const images = Object.entries(manifest?.images ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return {
    theme: manifest?.theme,
    images: images.map(([name, image]) => [name, image.state, [...image.ids].sort()]),
  };
}

/** What changed between two manifests, one line each. */
export function manifestDifference(committed, fresh) {
  const before = committed?.images ?? {};
  const after = fresh?.images ?? {};
  const lines = [];
  if (committed?.theme !== fresh?.theme) {
    lines.push(`theme: ${committed?.theme} is now ${fresh?.theme}`);
  }
  for (const name of Object.keys(after).sort()) {
    const old = before[name];
    if (!old) {
      lines.push(`${name} is new`);
      continue;
    }
    if (old.state !== after[name].state) lines.push(`${name}: the state changed`);
    const added = after[name].ids.filter((id) => !old.ids.includes(id));
    const removed = old.ids.filter((id) => !after[name].ids.includes(id));
    if (added.length > 0) lines.push(`${name}: now shows ${added.join(', ')}`);
    if (removed.length > 0) lines.push(`${name}: no longer shows ${removed.join(', ')}`);
  }
  for (const name of Object.keys(before).sort()) {
    if (!(name in after)) lines.push(`${name} is gone`);
  }
  return lines;
}

/** `{ name: size }` of the images in a directory. */
function imageSizes(directory) {
  if (!existsSync(directory)) return {};
  return Object.fromEntries(
    readdirSync(directory)
      .filter((name) => name.endsWith('.png'))
      .sort()
      .map((name) => [name, statSync(join(directory, name)).size]),
  );
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** The directory of `--fresh <dir>`, or undefined; throws on any other argument. */
export function parseArgs(args) {
  if (args.length === 0) return { fresh: undefined };
  if (args.length === 2 && args[0] === '--fresh' && args[1]) return { fresh: args[1] };
  throw new Error('usage: node scripts/check-ui-docs.mjs [--fresh <dir>]');
}

function main() {
  const { fresh } = parseArgs(process.argv.slice(2));
  const docs = join(ROOT, 'docs');
  const markdown = readFileSync(join(docs, 'ui-elements.md'), 'utf8');
  const manifestFile = join(docs, 'ui', 'manifest.json');
  if (!existsSync(manifestFile)) {
    console.error(`docs/ui/manifest.json is missing: ${REGENERATE}`);
    return 1;
  }
  const freshManifest = fresh === undefined ? undefined : join(fresh, 'manifest.json');
  if (freshManifest !== undefined && !existsSync(freshManifest)) {
    console.error(`${freshManifest} is missing: \`npm run docs:ui\` did not run`);
    return 1;
  }
  const found = problems({
    committed: readJson(manifestFile),
    fresh: freshManifest === undefined ? undefined : readJson(freshManifest),
    catalog: catalogIds(markdown),
    sizes: imageSizes(join(docs, 'ui')),
    freshSizes: fresh === undefined ? undefined : imageSizes(fresh),
    shown: shownImages(markdown),
  });
  for (const line of found) console.error(line);
  if (found.length > 0) {
    console.error(`${found.length} problem${found.length === 1 ? '' : 's'} in docs/ui/`);
    return 1;
  }
  console.log('docs/ui/: manifest, images and catalog agree');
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
