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

/**
 * Whether a file of a package is its license text: `LICENSE`, `LICENCE`, `COPYING`, in any case,
 * with a suffix (`LICENSE-MIT`) or an extension (`.txt`, `.md`, `.BSD`); not `NOTICE`, no code.
 * @param {string} file
 * @returns {boolean}
 */
export function isLicenseFile(file) {
  return /^(licen[cs]e|copying)(-[a-z0-9]+)?(\.(txt|md|markdown|bsd|mit|apache|libcxx))?$/i.test(
    file,
  );
}

/**
 * Whether a file of a package is a notice that goes with its license: `NOTICE` (Apache-2.0) or
 * `THIRD_PARTY_NOTICES` (code of others in the package, as mermaid's), in any case, with `-`, `_`
 * or nothing between the words and an optional `.txt` or `.md`.
 * @param {string} file
 * @returns {boolean}
 */
export function isNoticeFile(file) {
  return /^(notice|third[-_]?party[-_]?notices?)(\.(txt|md|markdown))?$/i.test(file);
}

/**
 * The license texts of packages that ship no license file, by name. Empty: every package bundled
 * today has one (esbuild.mjs fails on one that has neither).
 * @type {Record<string, string>}
 */
export const LICENSE_TEXTS = {};

/**
 * The licenses of packages whose package.json declares none, by name: what their license file
 * says (khroma 2.1.0: the MIT license).
 * @type {Record<string, string>}
 */
export const DECLARED_LICENSES = { khroma: 'MIT' };

/**
 * The license of a package: its package.json's `license` (or the old `licenses` list), else the
 * one of `DECLARED_LICENSES`; throws for a package with neither.
 * @param {string} name
 * @param {{ license?: unknown, licenses?: unknown }} manifest
 * @returns {string}
 */
export function licenseOf(name, manifest) {
  if (typeof manifest.license === 'string' && manifest.license !== '') return manifest.license;
  if (Array.isArray(manifest.licenses)) {
    const types = manifest.licenses
      .map((/** @type {unknown} */ item) =>
        typeof item === 'object' && item !== null && 'type' in item ? String(item.type) : '',
      )
      .filter((type) => type !== '');
    if (types.length > 0) return types.join(' OR ');
  }
  const declared = DECLARED_LICENSES[name];
  if (declared === undefined) throw new Error(`${name} declares no license`);
  return declared;
}

/**
 * Where the source of a package is: its `repository` as a web URL (`git+https://…/x.git` →
 * `https://…/x`, `github:owner/name` and `owner/name` → GitHub); undefined without one.
 * @param {{ repository?: unknown }} manifest
 * @returns {string | undefined}
 */
export function sourceOf(manifest) {
  const repository = manifest.repository;
  const raw =
    typeof repository === 'string'
      ? repository
      : typeof repository === 'object' && repository !== null && 'url' in repository
        ? String(repository.url)
        : undefined;
  if (raw === undefined || raw === '') return undefined;
  const shorthand = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(raw);
  if (shorthand) return `https://github.com/${shorthand[1]}`;
  return raw
    .replace(/^git\+/, '')
    .replace(/^git:\/\//, 'https://')
    .replace(/^ssh:\/\/git@/, 'https://')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/\.git$/, '');
}
