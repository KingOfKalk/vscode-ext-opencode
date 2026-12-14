// The esbuild options of the extension host and the chat editor webview, for esbuild.mjs and the
// tests of the build (tests/unit/dev-build.test.ts). `dev` is the dev build (SPEC-DIST-06): esbuild's
// `define` sets `__DEV__`, and code behind `if (__DEV__)` is removed from every other build by
// dead-code elimination.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { colourVariablesIn } from '../src/dev/colourVariables.mjs';

const ROOT = join(import.meta.dirname, '..');

/**
 * The colour variables of the style sheets of the chat editor (the loud palette of the dev build is
 * made of them).
 * @returns {string[]}
 */
export function styleVariables() {
  const styles = join(ROOT, 'src/webview/styles');
  return colourVariablesIn(
    readdirSync(styles)
      .filter((name) => name.endsWith('.css'))
      .map((name) => readFileSync(join(styles, name), 'utf8')),
  );
}

/**
 * @param {boolean} dev
 * @returns {Record<string, string>}
 */
export function defines(dev) {
  return {
    __DEV__: String(dev),
    // Outside the dev build nothing reads it; empty, so no data of it is carried along.
    __COLOUR_VARIABLES__: JSON.stringify(dev ? styleVariables() : []),
  };
}

/**
 * The extension host.
 * @param {boolean} dev
 * @returns {import('esbuild').BuildOptions}
 */
export function hostOptions(dev) {
  return {
    entryPoints: [join(ROOT, 'src/extension.ts')],
    outfile: join(ROOT, 'dist/extension.js'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    // VS Code 1.95.0, the minimum in `engines.vscode`, runs extensions on Node 20.
    target: 'node20',
    external: ['vscode'],
    define: defines(dev),
    // Not packaged: .vscodeignore lets only the files of scripts/check-vsix.mjs into the .vsix.
    sourcemap: false,
    // Not minified, but the syntax is: that is what removes the code behind `if (__DEV__)`, which
    // esbuild otherwise leaves in the file as dead code (without the strings it only names).
    minify: false,
    minifySyntax: true,
    logLevel: 'info',
  };
}

/**
 * The chat editor webview (ADR-3): an ES module for the browser, its style sheet and the codicon
 * font, all in dist/webview, the only local resource root of a chat editor (SPEC-CHAT-11). Code
 * splitting (SPEC-CHAT-10, issue 390): what the page imports with `import()` (Mermaid, and each of
 * its diagram types) goes into chunks in dist/webview/chunks, loaded when a diagram first needs
 * them; until then the page loads `main.js` alone.
 * @param {boolean} dev
 * @returns {import('esbuild').BuildOptions}
 */
export function webviewOptions(dev) {
  return {
    entryPoints: [join(ROOT, 'src/webview/main.tsx')],
    outdir: join(ROOT, 'dist/webview'),
    bundle: true,
    splitting: true,
    entryNames: '[name]',
    // scripts/check-vsix.mjs takes the files of this pattern, and no other file in chunks/.
    chunkNames: 'chunks/[name]-[hash]',
    platform: 'browser',
    format: 'esm',
    // Webviews run in VS Code's Electron, or in the browser of VS Code for the Web and Codespaces.
    // ES2024 and Chromium 128, of VS Code 1.95.0, the minimum: esbuild writes no syntax either lacks
    // (Mermaid 12 is built for ES2024). The APIs the bundle calls are checked against Chromium 128
    // by hand (issue 390); esbuild does not add what a browser lacks.
    target: ['es2024', 'chrome128'],
    jsx: 'automatic',
    jsxImportSource: 'preact',
    loader: { '.ttf': 'file' },
    // Fixed names: scripts/check-vsix.mjs lists them.
    assetNames: '[name]',
    // The licenses go to THIRD-PARTY-NOTICES.txt, below.
    legalComments: 'none',
    define: defines(dev),
    metafile: true,
    sourcemap: false,
    minify: true,
    logLevel: 'info',
  };
}
