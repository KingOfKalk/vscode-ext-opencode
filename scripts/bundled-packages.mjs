// The npm packages in a bundle, from esbuild's metafile inputs, for the license notices
// (esbuild.mjs). A file of a nested package (`node_modules/a/node_modules/b/...`) belongs to the
// innermost one, `b`, in its own directory: a nested copy can have another version and license.

/**
 * The packages of the inputs: their directory (relative, as in the inputs) by name and directory,
 * sorted by name, then directory.
 * @param {Iterable<string>} inputs
 * @returns {{ name: string, dir: string }[]}
 */
export function bundledPackages(inputs) {
  const found = new Map();
  for (const input of inputs) {
    const matches = [...input.matchAll(/node_modules\/((?:@[^/]+\/)?[^/]+)\//g)];
    const last = matches.at(-1);
    if (!last || last.index === undefined) continue;
    const name = last[1];
    const dir = input.slice(0, last.index + last[0].length - 1);
    found.set(dir, { name, dir });
  }
  return [...found.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir),
  );
}
