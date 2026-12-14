// Downloads the released OpenCode binaries of opencode-versions.json from the npm registry for the
// contract tests (SPEC-DIST-04) and the lifecycle tests on Linux, macOS and Windows (SPEC-INST-05).
// Each tarball is checked against the `dist.integrity` pinned in
// opencode-versions.json before it is used; the binary is unpacked into a cache directory, with its
// SHA-256 recorded next to it (`opencode.sha256`). A reused binary is checked against that record
// first and unpacked again from the checked tarball if it differs (#404); the tarball stays in the
// cache for that.
// Usage: node scripts/opencode.mjs [<version>...]
// Without versions it fetches every tested version. The cache is $OPENCODE_CACHE_DIR, default
// `.opencode-test/` in the repository. Prints one line `<version> <binary>` per version.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { describeFailure, get } from './vscode.mjs';

const REGISTRY = 'https://registry.npmjs.org';
const ROOT = resolve(import.meta.dirname, '..');

/**
 * @typedef {{ version: string, integrity: Record<string, string> }} TestedVersion
 * @typedef {{ minimum: string, range: string, tested: TestedVersion[] }} Versions
 */

/**
 * Reads and checks opencode-versions.json.
 * @param {string} [file]
 * @returns {Versions}
 */
export function readVersions(file = join(ROOT, 'opencode-versions.json')) {
  return parseVersions(JSON.parse(readFileSync(file, 'utf8')));
}

const SEMVER = /^\d+\.\d+\.\d+$/;
const SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;

/**
 * The npm platforms every tested version pins: Linux for Contract and Integration, macOS (arm64)
 * and Windows (x64) for the lifecycle tests. The package is `@opencode/cli-<platform>`.
 */
export const PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-arm64', 'windows-x64'];

/**
 * @param {unknown} input the content of opencode-versions.json
 * @returns {Versions}
 */
export function parseVersions(input) {
  const { minimum, range, tested } = /** @type {Record<string, unknown>} */ (input ?? {});
  if (typeof minimum !== 'string' || !SEMVER.test(minimum)) {
    throw new Error(`opencode-versions.json: minimum ${JSON.stringify(minimum)} is no X.Y.Z`);
  }
  if (typeof range !== 'string' || range === '') {
    throw new Error('opencode-versions.json: range is missing');
  }
  if (!Array.isArray(tested) || tested.length === 0) {
    throw new Error('opencode-versions.json: tested lists no version');
  }
  for (const entry of tested) {
    const { version, integrity } = /** @type {Record<string, unknown>} */ (entry ?? {});
    if (typeof version !== 'string' || !SEMVER.test(version)) {
      throw new Error(
        `opencode-versions.json: tested version ${JSON.stringify(version)} is no X.Y.Z`,
      );
    }
    if (
      typeof integrity !== 'object' ||
      integrity === null ||
      Object.keys(integrity).length === 0
    ) {
      throw new Error(`opencode-versions.json: ${version} has no integrity`);
    }
    const missing = PLATFORMS.filter((platform) => !(platform in integrity));
    if (missing.length > 0) {
      throw new Error(
        `opencode-versions.json: ${version} has no integrity for ${missing.join(', ')}`,
      );
    }
    for (const [platform, value] of Object.entries(integrity)) {
      if (!PLATFORMS.includes(platform)) {
        throw new Error(`opencode-versions.json: ${version} ${platform} is no OpenCode platform`);
      }
      if (typeof value !== 'string' || !SRI.test(value)) {
        throw new Error(
          `opencode-versions.json: ${version} ${platform} integrity is no sha512 SRI`,
        );
      }
    }
  }
  return /** @type {Versions} */ (input);
}

/**
 * The npm platform of OpenCode for this machine, e.g. `linux-x64`; Windows is `windows-x64`.
 * @param {string} platform `process.platform`
 * @param {string} arch `process.arch`
 */
export function opencodePlatform(platform, arch) {
  const name = `${platform === 'win32' ? 'windows' : platform}-${arch}`;
  if (!PLATFORMS.includes(name)) {
    throw new Error(
      `no OpenCode test binary for ${platform}-${arch}, only for ${PLATFORMS.join(', ')}`,
    );
  }
  return name;
}

/**
 * The file name of the binary, in the package (`package/bin/<name>`) and in the cache.
 * @param {string} platform an npm platform of OpenCode, e.g. `windows-x64`
 */
export function binaryName(platform) {
  return platform.startsWith('windows-') ? 'opencode.exe' : 'opencode';
}

/**
 * The URL of the tarball of `@opencode/cli-<platform>@<version>` in the npm registry.
 * @param {string} version
 * @param {string} platform e.g. `linux-x64`
 */
export function tarballUrl(version, platform) {
  return `${REGISTRY}/@opencode/cli-${platform}/-/cli-${platform}-${version}.tgz`;
}

/**
 * The SRI string (`sha512-<base64>`) of a file.
 * @param {string} file
 */
export async function integrityOf(file) {
  const hash = createHash('sha512');
  await pipeline(createReadStream(file), hash);
  return `sha512-${hash.digest('base64')}`;
}

/**
 * The SHA-256 of a file, as 64 lowercase hex digits.
 * @param {string} file
 */
export async function sha256Of(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * The file next to the binary that records its SHA-256 (`opencode.sha256`).
 * @param {string} binary
 */
export const recordOf = (binary) => `${binary}.sha256`;

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * The SHA-256 recorded for `binary`, or undefined if there is no record or no valid one.
 * @param {string} binary
 */
async function recorded(binary) {
  try {
    const value = (await readFile(recordOf(binary), 'utf8')).trim();
    return SHA256.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why the binary in the cache must not be used, or undefined if it has its recorded SHA-256.
 * @param {string} binary
 */
async function binaryProblem(binary) {
  const expected = await recorded(binary);
  if (expected === undefined) return 'has no recorded SHA-256';
  const actual = await sha256Of(binary);
  return actual === expected ? undefined : `has the SHA-256 ${actual}, recorded ${expected}`;
}

/**
 * Returns the path of the OpenCode binary of a version; downloads and unpacks it if it is not
 * there yet. A tarball in the cache is used only if it has the pinned integrity. A binary in the
 * cache is used only if it has the SHA-256 recorded when it was unpacked; otherwise it is unpacked
 * again from the tarball, which is checked again and downloaded again if it is missing or differs.
 * @param {string} version
 * @param {string} cacheDir
 * @param {{ integrity?: Record<string, string>, platform?: string, arch?: string, retryDelayMs?: number }} [options]
 *   `integrity` defaults to the entry of `version` in opencode-versions.json; the platform to this
 *   machine; the pause before the first retry to 1 s. The tests inject their own.
 */
export async function ensureOpencode(version, cacheDir, options = {}) {
  const { platform: os = process.platform, arch = process.arch, retryDelayMs = 1000 } = options;
  const platform = opencodePlatform(os, arch);
  const integrity =
    options.integrity ??
    readVersions().tested.find((entry) => entry.version === version)?.integrity;
  if (!integrity) throw new Error(`OpenCode ${version} is not in opencode-versions.json`);
  const expected = integrity[platform];
  if (!expected) {
    throw new Error(
      `opencode-versions.json has no integrity of OpenCode ${version} for ${platform}`,
    );
  }

  const dir = join(cacheDir, `opencode-${version}-${platform}`);
  const name = binaryName(platform);
  const binary = join(dir, name);
  if (existsSync(binary)) {
    const problem = await binaryProblem(binary);
    if (problem === undefined) return binary;
    console.warn(`${binary} ${problem}: unpacking it again from the checked tarball`);
  }

  await mkdir(cacheDir, { recursive: true });
  const tarball = `${dir}.tgz`;
  if (!existsSync(tarball) || (await integrityOf(tarball)) !== expected) {
    const url = tarballUrl(version, platform);
    console.log(`Downloading ${url}`);
    const { body } = await get(url, retryDelayMs);
    // A name of its own: parallel jobs on one cache must not write into the same file.
    const part = `${tarball}.${randomBytes(6).toString('hex')}.part`;
    try {
      await pipeline(Readable.fromWeb(/** @type {any} */ (body)), createWriteStream(part));
      const actual = await integrityOf(part);
      if (actual !== expected) {
        throw new Error(`${url}: integrity is ${actual}, expected ${expected}`);
      }
      await rename(part, tarball);
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
  }
  console.log(`${basename(tarball)} has the pinned integrity`);

  // The package has no `bin` field: the binary is `package/bin/opencode`, `opencode.exe` on Windows.
  // Unpacked with the record of its SHA-256 into a directory of its own and moved into place at the
  // end (`install`), so the cache never shows a half binary. tar gets paths relative to the cache:
  // GNU tar (Git Bash on Windows) would take the `C:` of a path for a host.
  const temporary = await mkdtemp(`${dir}-`);
  try {
    const tar = spawnSync(
      'tar',
      [
        '-xzf',
        basename(tarball),
        '-C',
        relative(cacheDir, temporary),
        '--strip-components=2',
        `package/bin/${name}`,
      ],
      { cwd: cacheDir, stdio: ['ignore', 'inherit', 'inherit'] },
    );
    if (tar.error || tar.status !== 0) {
      throw new Error(
        `tar failed on ${basename(tarball)} (${tar.error?.message ?? `exit ${String(tar.status)}`}); ` +
          `expected the binary at package/bin/${name}`,
      );
    }
    const unpacked = join(temporary, name);
    const info = await stat(unpacked);
    // Windows has no execute bit; there the `.exe` makes the file a program.
    if (!info.isFile() || (!name.endsWith('.exe') && (info.mode & 0o111) === 0)) {
      throw new Error(`package/bin/${name} in ${basename(tarball)} is no executable file`);
    }
    const sha256 = await sha256Of(unpacked);
    await writeFile(recordOf(unpacked), `${sha256}\n`);
    await install(temporary, dir, name, sha256);
  } finally {
    // Gone after the rename of the directory; removes what is left after a failure or a replacement.
    await rm(temporary, { recursive: true, force: true });
  }
  return binary;
}

/**
 * Moves the unpacked binary and its record from `temporary` to `dir`. A new directory is one
 * rename. Into an existing one (a changed binary, or another job that unpacked the same version a
 * moment earlier) each file is renamed over the old one, the binary first: a rename over a file is
 * atomic, and a process that runs the old binary keeps it. A job that checks the directory between
 * the two renames sees a binary that does not match its record and unpacks it once more.
 * @param {string} temporary
 * @param {string} dir
 * @param {string} name
 * @param {string} sha256 of the unpacked binary
 */
async function install(temporary, dir, name, sha256) {
  try {
    await rename(temporary, dir);
    return;
  } catch (error) {
    // ENOTEMPTY or EEXIST on Linux and macOS, EPERM on Windows: the directory is there.
    if (!existsSync(dir)) throw error;
  }
  const binary = join(dir, name);
  // Another job was faster with the same binary: keep it (Windows cannot replace a running one).
  if (
    (await recorded(binary)) === sha256 &&
    existsSync(binary) &&
    (await sha256Of(binary)) === sha256
  ) {
    return;
  }
  await rename(join(temporary, name), binary);
  await rename(recordOf(join(temporary, name)), recordOf(binary));
}

/** The cache directory: $OPENCODE_CACHE_DIR, else `.opencode-test/` in the repository. */
export function cacheDir() {
  return process.env.OPENCODE_CACHE_DIR || join(ROOT, '.opencode-test');
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const wanted = process.argv.slice(2);
    const versions = wanted.length ? wanted : readVersions().tested.map((tested) => tested.version);
    for (const version of versions) {
      console.log(`${version} ${await ensureOpencode(version, cacheDir())}`);
    }
  } catch (error) {
    console.error(describeFailure(error));
    process.exitCode = 1;
  }
}
