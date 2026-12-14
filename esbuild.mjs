import { build } from 'esbuild';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { bundledPackages } from './scripts/bundled-packages.mjs';
import { hostOptions, webviewOptions } from './scripts/build-options.mjs';

const ROOT = import.meta.dirname;

// `--dev`: the dev build (SPEC-DIST-06), with the dev commands; npm run build:dev. Without it, the
// release build: no dev code, which scripts/check-vsix.mjs checks.
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--dev')) throw new Error('usage: node esbuild.mjs [--dev]');
const dev = args.includes('--dev');

// The extension host.
await build(hostOptions(dev));

// The chat editor webview (ADR-3).
rmSync(join(ROOT, 'dist/webview'), { recursive: true, force: true });
const webview = await build(webviewOptions(dev));

// The licenses of the packages in the webview bundle, from esbuild's list of its inputs; a nested
// package (`markdown-it/node_modules/entities`) is its own.
const notices = bundledPackages(Object.keys(webview.metafile.inputs))
  .map(({ name, dir: relativeDir }) => ({ name, dir: join(ROOT, relativeDir) }))
  .map(({ name, dir }) => {
    const { version, license } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    // The codicons have two: CC-BY-4.0 for the icons (the font) and MIT for the code (the CSS).
    const files = readdirSync(dir).filter((file) => /^LICENSE(-[A-Z]+)?(\.(txt|md))?$/.test(file));
    if (files.length === 0) throw new Error(`${name} has no LICENSE file`);
    const text = files.map((file) => readFileSync(join(dir, file), 'utf8').trim()).join('\n\n');
    return `${name} ${version} (${license})\n\n${text}\n`;
  });
writeFileSync(
  join(ROOT, 'dist/THIRD-PARTY-NOTICES.txt'),
  [
    'The chat editor of this extension bundles the packages below.',
    // CC-BY-4.0 asks to indicate changes.
    'The tab icons in dist/icons are icons of @vscode/codicons (src/icons), changed: recoloured',
    "for light and dark themes. The OpenCode tab icon is this extension's own (media/opencode.svg).",
    '',
    notices.join('\n---\n\n'),
  ].join('\n'),
);

// The tab icons of the chat editor (SPEC-CHAT-01): one per display status, from the codicons, and
// the OpenCode icon, each for light and dark themes. A tab shows an image, which cannot follow the
// theme's colours: the foreground is set per variant.
const icons = JSON.parse(readFileSync(join(ROOT, 'src/chat/tab-icons.json'), 'utf8'));
rmSync(join(ROOT, 'dist/icons'), { recursive: true, force: true });
mkdirSync(join(ROOT, 'dist/icons'), { recursive: true });
const sources = new Map(
  Object.values(icons.statuses).map((name) => [
    name,
    join(ROOT, 'node_modules/@vscode/codicons/src/icons', `${name}.svg`),
  ]),
);
sources.set(icons.fallback, join(ROOT, 'media/opencode.svg'));
for (const [name, file] of sources) {
  const svg = readFileSync(file, 'utf8');
  if (!svg.includes('currentColor')) throw new Error(`${relative(ROOT, file)} has no currentColor`);
  for (const [variant, color] of Object.entries(icons.colors)) {
    writeFileSync(
      join(ROOT, 'dist/icons', `${name}-${variant}.svg`),
      svg.replaceAll('currentColor', color),
    );
  }
}

// The shipped default of the client instructions (SPEC-CFG-05, FR-CFG-08): the extension host reads
// it from dist/instructions; an update of the extension replaces only this file.
rmSync(join(ROOT, 'dist/instructions'), { recursive: true, force: true });
mkdirSync(join(ROOT, 'dist/instructions'), { recursive: true });
writeFileSync(
  join(ROOT, 'dist/instructions/default.md'),
  readFileSync(join(ROOT, 'src/instructions/default.md')),
);
