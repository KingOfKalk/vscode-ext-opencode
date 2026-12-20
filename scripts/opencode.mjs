// Downloads the released OpenCode binaries of opencode-versions.json from the npm registry for the
// contract tests (SPEC-DIST-04) and the lifecycle tests on Linux, macOS and Windows (SPEC-INST-05).
// The tarballs stay in a cache; each is checked against the `dist.integrity` pinned in
// opencode-versions.json every time it is used. Each test run unpacks its binaries from them into a
// run directory of its own and never uses the binary of another run (#404): anything that can
// write to the cache could have changed it. The unpack reads the tarball once, for the check and
// for tar, so it cannot be swapped between the two; the binaries are read-only for the run.
// Usage: node scripts/opencode.mjs [<version>...]
// Downloads and checks the tarballs only; without versions those of every tested version. The cache
// is $OPENCODE_CACHE_DIR, default `.opencode-test/` in the repository. Prints one line
// `<version> <tarball>` per version.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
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
 * A digest of the cache: the hash algorithm and how its result is written.
 * @typedef {{ algorithm: string, encode: (hash: import('node:crypto').Hash) => string }} Digest
 */

/** @type {Digest} The SRI string (`sha512-<base64>`) of npm's `dist.integrity`. */
export const SRI_SHA512 = Object.freeze({
  algorithm: 'sha512',
  encode: (hash) => `sha512-${hash.digest('base64')}`,
});

/** @type {Digest} The SHA-256 as 64 lowercase hex digits. */
export const SHA256 = Object.freeze({
  algorithm: 'sha256',
  encode: (hash) => hash.digest('hex'),
});

/**
 * The digest of a file.
 * @param {string} file
 * @param {Digest} digest
 */
export async function digestOf(file, digest) {
  const hash = createHash(digest.algorithm);
  await pipeline(createReadStream(file), hash);
  return digest.encode(hash);
}

/**
 * Makes sure `file` holds the download of `url` with the digest `expected`: a file that is there
 * with it is used as it is, anything else is downloaded again. A download is kept only if it has
 * the digest. Parallel jobs on one cache each write a file of their own and rename it into place.
 * @param {string} url
 * @param {string} file
 * @param {Digest} digest
 * @param {string} expected
 * @param {number} retryDelayMs
 */
export async function downloadChecked(url, file, digest, expected, retryDelayMs) {
  if (existsSync(file) && (await digestOf(file, digest)) === expected) return;
  console.log(`Downloading ${url}`);
  const { body } = await get(url, retryDelayMs);
  const part = `${file}.${randomBytes(6).toString('hex')}.part`;
  try {
    await pipeline(Readable.fromWeb(/** @type {any} */ (body)), createWriteStream(part));
    const actual = await digestOf(part, digest);
    if (actual !== expected) throw new Error(`${url}: digest is ${actual}, expected ${expected}`);
    await rename(part, file);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

/**
 * The arguments of tar that unpack `member` of the tarball on stdin, its last path part only, into
 * the folder tar runs in. They hold no path of this machine: GNU tar of Git Bash on Windows takes
 * the `C:` of a path for a host and does not find a folder given with backslashes
 * (`runs\run-…\opencode-…: Cannot open`), so tar gets the archive as `-` (stdin) and the target
 * folder as its working directory.
 * @param {string} member the path in the tarball, with forward slashes
 */
export function tarArguments(member) {
  return ['-xzf', '-', `--strip-components=${String(member.split('/').length - 1)}`, member];
}

/**
 * Reads `tarball` once, into the hash of `digest` and into tar on stdin, which unpacks `member`
 * into `into`. So the bytes tar unpacks are the bytes that were hashed (#404).
 * @param {string} tarball
 * @param {Digest} digest
 * @param {string} member
 * @param {string} into
 * @returns {Promise<{ actual: string, status: number | null, error?: Error }>}
 */
async function hashAndUntar(tarball, digest, member, into) {
  const hash = createHash(digest.algorithm);
  // A pipe of bytes: Node writes the Buffers as they are, on Windows too.
  const tar = spawn('tar', tarArguments(member), {
    cwd: into,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  /** @type {Promise<{ status: number | null, error?: Error }>} */
  const ended = new Promise((resolve) => {
    tar.once('error', (error) => resolve({ status: null, error }));
    tar.once('close', (status) => resolve({ status }));
  });
  // A tar that ends early (it failed, or it does not read to the end) closes its input: the hash
  // still reads the whole tarball.
  let open = true;
  tar.stdin.on('error', () => (open = false));
  tar.stdin.on('close', () => (open = false));
  try {
    for await (const chunk of createReadStream(tarball)) {
      hash.update(/** @type {Buffer} */ (chunk));
      if (open && !tar.stdin.write(chunk)) {
        await new Promise((resolve) => {
          const go = () => {
            tar.stdin.off('drain', go);
            tar.stdin.off('close', go);
            resolve(undefined);
          };
          tar.stdin.on('drain', go);
          tar.stdin.on('close', go);
        });
      }
    }
  } catch (error) {
    tar.kill();
    await ended;
    throw error;
  }
  tar.stdin.end();
  return { ...(await ended), actual: digest.encode(hash) };
}

/**
 * Unpacks the one executable `member` of `tarball` as `<runDir>/<folder>/<name>`, `name` being
 * the last part of `member`, and returns that path. The tarball is read once, for its digest and
 * for tar: the member counts only if that digest is `expected`; otherwise the tarball changed after
 * its check, and the whole run directory is removed (#404). Unpacked into a directory of its own
 * and renamed at the end, so the folder never holds half a file; a folder that is there already is
 * kept. The file and its folder are read-only.
 * @param {{ tarball: string, digest: Digest, expected: string, member: string, runDir: string, folder: string }} options
 * @returns {Promise<string>}
 */
export async function unpackMember({ tarball, digest, expected, member, runDir, folder }) {
  const name = member.split('/').at(-1) ?? member;
  const dir = join(runDir, folder);
  const temporary = await mkdtemp(`${dir}-`);
  try {
    const { actual, status, error } = await hashAndUntar(tarball, digest, member, temporary);
    if (actual !== expected) {
      removeRunDir(runDir);
      throw new Error(
        `${basename(tarball)} changed after its check: digest is ${actual}, expected ${expected}; ` +
          'removed the run directory (#404)',
      );
    }
    if (error || status !== 0) {
      throw new Error(
        `tar failed on ${basename(tarball)} (${error?.message ?? `exit ${String(status)}`}); ` +
          `expected ${member}`,
      );
    }
    // lstat: a symbolic link is no executable file, wherever it points.
    const info = await lstat(join(temporary, name));
    // Windows has no execute bit; there the `.exe` makes the file a program.
    if (!info.isFile() || (!name.endsWith('.exe') && (info.mode & 0o111) === 0)) {
      throw new Error(`${member} in ${basename(tarball)} is no executable file`);
    }
    await chmod(join(temporary, name), 0o555);
    try {
      await rename(temporary, dir);
    } catch (error) {
      if (!existsSync(join(dir, name))) throw error;
    }
    await chmod(dir, 0o555);
  } finally {
    // Gone after the rename; what is left after a failure.
    removeRunDir(temporary);
  }
  return join(dir, name);
}

/** Run directories older than this are left over from a run that did not end; the next run removes them. */
const STALE_RUN_MS = 24 * 60 * 60 * 1000;

/**
 * A new run directory below `<cacheDir>/runs/`: the binaries of one test run are unpacked there from
 * the checked tarballs, never reused by another run (#404). Removes run directories older than a
 * day first (a run that was killed); those of runs in parallel stay. Refuses a `runs` that is no
 * real directory: through a symbolic link, the removal would reach anything.
 * @param {string} cacheDir
 * @param {number} [now]
 */
export async function createRunDir(cacheDir, now = Date.now()) {
  const runs = join(cacheDir, 'runs');
  await mkdir(cacheDir, { recursive: true });
  try {
    await mkdir(runs);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
  }
  const info = await lstat(runs);
  if (!info.isDirectory()) {
    throw new Error(
      `${runs} is ${info.isSymbolicLink() ? 'a symbolic link' : 'no directory'}: refusing to use it; remove it (#404)`,
    );
  }
  for (const entry of await readdir(runs)) {
    if (!entry.startsWith('run-')) continue;
    const path = join(runs, entry);
    try {
      const found = await lstat(path);
      if (found.isDirectory() && now - found.mtimeMs > STALE_RUN_MS) removeRunDir(path);
    } catch {
      // Removed by another run meanwhile.
    }
  }
  return mkdtemp(join(runs, 'run-'));
}

/**
 * Makes a run directory read-only once its binaries are unpacked (#404): nothing in the run adds
 * or swaps one by accident. `removeRunDir` undoes it.
 * @param {string} runDir
 */
export function sealRunDir(runDir) {
  chmodSync(runDir, 0o555);
}

/**
 * Removes a run directory, or a part of one, with its read-only folders and files. Follows no
 * symbolic link.
 * @param {string} path
 */
export function removeRunDir(path) {
  writable(path);
  rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/** @param {string} path */
function writable(path) {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) return;
  chmodSync(path, (info.mode & 0o777) | 0o700);
  if (info.isDirectory()) for (const entry of readdirSync(path)) writable(join(path, entry));
}

/** @type {Map<string, Promise<string>>} */
const processRuns = new Map();

/**
 * The run directory of this process for a cache: created on first use, removed when the process
 * exits. For callers that start no test run of their own (the API types, the integration tests).
 * @param {string} cacheDir
 */
function processRunDir(cacheDir) {
  let run = processRuns.get(cacheDir);
  if (!run) {
    run = createRunDir(cacheDir).then((dir) => {
      process.once('exit', () => removeRunDir(dir));
      return dir;
    });
    processRuns.set(cacheDir, run);
  }
  return run;
}

/**
 * @typedef {{ integrity?: Record<string, string>, platform?: string, arch?: string, retryDelayMs?: number }} TarballOptions
 *   `integrity` defaults to the entry of `version` in opencode-versions.json; the platform to this
 *   machine; the pause before the first retry to 1 s. The tests inject their own.
 */

/**
 * The tarball of OpenCode `version` in the cache and its pinned integrity, checked on every call;
 * downloaded if it is missing or differs. It stays in the cache.
 * @param {string} version
 * @param {string} cacheDir
 * @param {TarballOptions} options
 */
async function checkedTarball(version, cacheDir, options) {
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
  await mkdir(cacheDir, { recursive: true });
  const tarball = join(cacheDir, `opencode-${version}-${platform}.tgz`);
  await downloadChecked(tarballUrl(version, platform), tarball, SRI_SHA512, expected, retryDelayMs);
  console.log(`${basename(tarball)} has the pinned integrity`);
  return { tarball, expected };
}

/**
 * The tarball of OpenCode `version` in the cache, checked against the pinned integrity on every
 * call; downloaded if it is missing or differs. It stays in the cache.
 * @param {string} version
 * @param {string} cacheDir
 * @param {TarballOptions} [options]
 */
export async function ensureTarball(version, cacheDir, options = {}) {
  return (await checkedTarball(version, cacheDir, options)).tarball;
}

/**
 * Returns the path of the OpenCode binary of a version, unpacked in this run from the tarball,
 * which is checked against the pinned integrity first (and downloaded if it is missing or
 * differs), and checked again in the read that unpacks it. The binary of an earlier run is never
 * used: anything that can write to the cache could have changed it (#404).
 * @param {string} version
 * @param {string} cacheDir
 * @param {TarballOptions & { runDir?: string }} [options] `runDir` from `createRunDir`; without
 *   one, a run directory of this process, removed when it exits.
 */
export async function ensureOpencode(version, cacheDir, options = {}) {
  const { platform: os = process.platform, arch = process.arch } = options;
  const platform = opencodePlatform(os, arch);
  const runDir = options.runDir ?? (await processRunDir(cacheDir));
  const folder = `opencode-${version}-${platform}`;
  const name = binaryName(platform);
  // Unpacked from the checked tarball by an earlier call of this run.
  if (existsSync(join(runDir, folder, name))) return join(runDir, folder, name);
  const { tarball, expected } = await checkedTarball(version, cacheDir, options);
  // The package has no `bin` field: the binary is `package/bin/opencode`, `opencode.exe` on Windows.
  return unpackMember({
    tarball,
    digest: SRI_SHA512,
    expected,
    member: `package/bin/${name}`,
    runDir,
    folder,
  });
}

/**
 * The cache directory: $OPENCODE_CACHE_DIR, else `.opencode-test/` in the repository. Absolute
 * (a relative $OPENCODE_CACHE_DIR from the working directory): the Windows sweep of the
 * integration tests names the folder of the binary by its path (#466).
 */
export function cacheDir() {
  return resolve(process.env.OPENCODE_CACHE_DIR || join(ROOT, '.opencode-test'));
}

// The command downloads and checks the tarballs only; each test run unpacks its own binaries.
const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const wanted = process.argv.slice(2);
    const versions = wanted.length ? wanted : readVersions().tested.map((tested) => tested.version);
    for (const version of versions) {
      console.log(`${version} ${await ensureTarball(version, cacheDir())}`);
    }
  } catch (error) {
    console.error(describeFailure(error));
    process.exitCode = 1;
  }
}
