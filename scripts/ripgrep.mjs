// ripgrep for the OpenCode of the contract tests (#404). OpenCode's file search, `glob` and `grep`
// run `rg`; without one on PATH, OpenCode downloads it from GitHub, which the backstop of the
// contract harness blocks. So the harness puts this pinned ripgrep first on OpenCode's PATH. The
// release asset is checked against its pinned SHA-256 every time it is used (again in the read that
// unpacks it), kept in the cache of scripts/opencode.mjs and unpacked read-only into the run
// directory of each test run. Linux x64 and arm64 only: the contract tests run there alone. The
// static musl builds need no system library.
// Pinned by hand: Dependabot does not see it. A new version: the release notes, then the SHA-256 of
// both assets, checked against the `.sha256` files of the release.
// Usage: node scripts/ripgrep.mjs
// Downloads and checks the asset of this machine into the cache of scripts/opencode.mjs
// ($OPENCODE_CACHE_DIR) only, for the CI cache; prints `<version> <tarball>`.
import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cacheDir, downloadChecked, SHA256, unpackMember } from './opencode.mjs';
import { describeFailure } from './vscode.mjs';

export const RIPGREP = Object.freeze({
  version: '16.0.0',
  /** The release asset (`ripgrep-<version>-<target>.tar.gz`) per platform, with its SHA-256. */
  assets: Object.freeze({
    'linux-x64': {
      target: 'x86_64-unknown-linux-musl',
      sha256: '54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0',
    },
    'linux-arm64': {
      target: 'aarch64-unknown-linux-musl',
      sha256: '374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110',
    },
  }),
});

/**
 * @typedef {{ version: string, assets: Record<string, { target: string, sha256: string }> }} Pins
 */

/**
 * The URL of a release asset of ripgrep.
 * @param {string} version
 * @param {string} target e.g. `x86_64-unknown-linux-musl`
 */
export function ripgrepUrl(version, target) {
  return `https://github.com/BurntSushi/ripgrep/releases/download/${version}/ripgrep-${version}-${target}.tar.gz`;
}

/**
 * @typedef {{ platform?: string, arch?: string, retryDelayMs?: number, pins?: Pins }} RipgrepOptions
 *   the platform defaults to this machine, the pause before the first retry to 1 s, the pins to
 *   `RIPGREP`; the tests inject their own.
 */

/**
 * The release asset of the pinned ripgrep in `cacheDir`, checked against its pinned SHA-256
 * (downloaded if it is missing or differs), with what `unpackMember` needs to check it again.
 * @param {string} cacheDir
 * @param {RipgrepOptions} [options]
 */
async function checkedAsset(cacheDir, options = {}) {
  const {
    platform = process.platform,
    arch = process.arch,
    retryDelayMs = 1000,
    pins = RIPGREP,
  } = options;
  const asset = pins.assets[`${platform}-${arch}`];
  if (!asset) {
    throw new Error(
      `no pinned ripgrep for ${platform}-${arch}, only for ${Object.keys(pins.assets).join(', ')}`,
    );
  }
  const { version } = pins;
  await mkdir(cacheDir, { recursive: true });
  // `.tgz`: the CI cache of the contract jobs keeps the tarballs of the cache (`*.tgz`).
  const tarball = join(cacheDir, `ripgrep-${version}-${asset.target}.tgz`);
  await downloadChecked(
    ripgrepUrl(version, asset.target),
    tarball,
    SHA256,
    asset.sha256,
    retryDelayMs,
  );
  return { tarball, sha256: asset.sha256, member: `ripgrep-${version}-${asset.target}/rg` };
}

/**
 * The release asset of the pinned ripgrep in `cacheDir`, checked against its pinned SHA-256 and
 * downloaded if it is missing or differs; unpacks nothing. For the download step of CI, so the
 * asset is in the cache it saves.
 * @param {string} cacheDir
 * @param {RipgrepOptions} [options]
 */
export async function ensureRipgrepTarball(cacheDir, options = {}) {
  return (await checkedAsset(cacheDir, options)).tarball;
}

/**
 * The directory with `rg`, unpacked into `runDir` from the release asset in `cacheDir`, which is
 * checked against its pinned SHA-256 first (and downloaded if it is missing or differs).
 * @param {string} cacheDir
 * @param {string} runDir from `createRunDir` of scripts/opencode.mjs, below `cacheDir`
 * @param {RipgrepOptions} [options]
 */
export async function ensureRipgrep(cacheDir, runDir, options = {}) {
  const { tarball, sha256, member } = await checkedAsset(cacheDir, options);
  // Checked again in the read that unpacks it.
  const rg = await unpackMember({
    tarball,
    digest: SHA256,
    expected: sha256,
    member,
    runDir,
    folder: 'ripgrep',
  });
  return dirname(rg);
}

// The command downloads and checks the asset only; each contract run unpacks its own `rg`.
const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    console.log(`${RIPGREP.version} ${await ensureRipgrepTarball(cacheDir())}`);
  } catch (error) {
    console.error(describeFailure(error));
    process.exitCode = 1;
  }
}
