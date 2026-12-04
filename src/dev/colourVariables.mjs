// The colour variables of style sheets, for the loud palette (src/dev/palette.ts). Plain
// JavaScript so that esbuild.mjs (scripts/build-options.mjs) can read them at build time without a
// compiler step, and the tests and the dev bundle import the very same function.

/**
 * The colour variables of style sheets, sorted: every `--vscode-*` variable they mention but the
 * fonts, which are no colours.
 * @param {readonly string[]} css the text of the style sheets
 * @returns {string[]}
 */
export function colourVariablesIn(css) {
  const names = new Set();
  for (const text of css) {
    for (const match of text.matchAll(/--vscode-[A-Za-z0-9-]+/g)) names.add(match[0]);
  }
  return [...names].filter((name) => !/^--vscode-(editor-)?font-/.test(name)).sort();
}
