import { build } from 'esbuild';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = import.meta.dirname;

// The extension host.
await build({
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  // VS Code 1.95.0, the minimum in `engines.vscode`, runs extensions on Node 20.
  target: 'node20',
  external: ['vscode'],
  // Not packaged: .vscodeignore lets only the files of scripts/check-vsix.mjs into the .vsix.
  sourcemap: false,
  minify: false,
  logLevel: 'info',
});

// The chat editor webview (ADR-3): an ES module for the browser, its style sheet and the codicon
// font, all in dist/webview, the only local resource root of a chat editor (SPEC-CHAT-11).
rmSync(join(ROOT, 'dist/webview'), { recursive: true, force: true });
const webview = await build({
  entryPoints: ['src/webview/main.tsx'],
  outdir: 'dist/webview',
  bundle: true,
  platform: 'browser',
  format: 'esm',
  // Webviews run in VS Code's Electron, or in the browser of VS Code for the Web and Codespaces.
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  loader: { '.ttf': 'file' },
  // Fixed names: scripts/check-vsix.mjs lists them.
  assetNames: '[name]',
  // The licenses go to THIRD-PARTY-NOTICES.txt, below.
  legalComments: 'none',
  metafile: true,
  sourcemap: false,
  minify: true,
  logLevel: 'info',
});

// The licenses of the packages in the webview bundle, from esbuild's list of its inputs.
const packages = new Map();
for (const input of Object.keys(webview.metafile.inputs)) {
  const match = /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (match) packages.set(match[1], join(ROOT, 'node_modules', match[1]));
}
const notices = [...packages]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([name, dir]) => {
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
