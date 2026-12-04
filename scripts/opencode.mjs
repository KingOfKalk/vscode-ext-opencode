// Downloads the released OpenCode binaries of opencode-versions.json from the npm registry for the
// contract tests (SPEC-DIST-04) and the lifecycle tests on Linux, macOS and Windows (SPEC-INST-05).
// Each tarball is checked against the `dist.integrity` pinned in
// opencode-versions.json before it is used; the binary is unpacked into a cache directory.
// Usage: node scripts/opencode.mjs [<version>...]
// Without versions it fetches every tested version. The cache is $OPENCODE_CACHE_DIR, default
// `.opencode-test/` in the repository. Prints one line `<version> <binary>` per version.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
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
 * Returns the path of the OpenCode binary of a version; downloads and unpacks it if it is not
 * there yet. A tarball in the cache is used only if it has the pinned integrity.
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
  if (existsSync(binary)) return binary;

  await mkdir(cacheDir, { recursive: true });
  const tarball = `${dir}.tgz`;
  if (!existsSync(tarball) || (await integrityOf(tarball)) !== expected) {
    const url = tarballUrl(version, platform);
    console.log(`Downloading ${url}`);
    const { body } = await get(url, retryDelayMs);
    const part = `${tarball}.part`;
    await pipeline(Readable.fromWeb(/** @type {any} */ (body)), createWriteStream(part));
    const actual = await integrityOf(part);
    if (actual !== expected) {
      await rm(part);
      throw new Error(`${url}: integrity is ${actual}, expected ${expected}`);
    }
    await rename(part, tarball);
  }
  console.log(`${basename(tarball)} has the pinned integrity`);

  // The package has no `bin` field: the binary is `package/bin/opencode`, `opencode.exe` on Windows.
  // Renamed at the end, so a directory of this name always holds a complete binary. tar gets paths
  // relative to the cache: GNU tar (Git Bash on Windows) would take the `C:` of a path for a host.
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
    const info = await stat(join(temporary, name));
    // Windows has no execute bit; there the `.exe` makes the file a program.
    if (!info.isFile() || (!name.endsWith('.exe') && (info.mode & 0o111) === 0)) {
      throw new Error(`package/bin/${name} in ${basename(tarball)} is no executable file`);
    }
    await rename(temporary, dir);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
  return binary;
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
