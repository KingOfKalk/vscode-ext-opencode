// Downloads the released OpenCode binaries of opencode-versions.json from the npm registry for the
// contract tests (SPEC-DIST-04) and the lifecycle tests on Linux, macOS and Windows (SPEC-INST-05).
// The tarballs stay in a cache; each is checked against the `dist.integrity` pinned in
// opencode-versions.json every time it is used. Each test run unpacks its binaries from them into a
// run directory of its own and never uses the binary of another run (#404): anything that can
// write to the cache could have changed it.
// Usage: node scripts/opencode.mjs [<version>...]
// Downloads and checks the tarballs only; without versions those of every tested version. The cache
// is $OPENCODE_CACHE_DIR, default `.opencode-test/` in the repository. Prints one line
// `<version> <tarball>` per version.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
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
 * Makes sure `file` holds the download of `url` with the digest `expected`: a file that is there
 * with it is used as it is, anything else is downloaded again. A download is kept only if it has
 * the digest. Parallel jobs on one cache each write a file of their own and rename it into place.
 * @param {string} url
 * @param {string} file
 * @param {(file: string) => Promise<string>} digestOf
 * @param {string} expected
 * @param {number} retryDelayMs
 */
export async function downloadChecked(url, file, digestOf, expected, retryDelayMs) {
  if (existsSync(file) && (await digestOf(file)) === expected) return;
  console.log(`Downloading ${url}`);
  const { body } = await get(url, retryDelayMs);
  const part = `${file}.${randomBytes(6).toString('hex')}.part`;
  try {
    await pipeline(Readable.fromWeb(/** @type {any} */ (body)), createWriteStream(part));
    const actual = await digestOf(part);
    if (actual !== expected) throw new Error(`${url}: digest is ${actual}, expected ${expected}`);
    await rename(part, file);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

/**
 * Unpacks the one executable `member` of `tarball` (a file in `cacheDir`) as `dir/<name>`, where
 * `dir` is below `cacheDir` too. Unpacked into a directory of its own and renamed at the end, so
 * `dir` never holds half a file; if `dir` is there already, it is kept. tar gets paths relative to
 * the cache: GNU tar (Git Bash on Windows) would take the `C:` of a path for a host.
 * @param {string} cacheDir
 * @param {string} tarball
 * @param {string} member the path in the tarball
 * @param {string} dir
 * @param {string} name the last part of `member`
 * @returns {Promise<string>} the unpacked file
 */
export async function unpackMember(cacheDir, tarball, member, dir, name) {
  const temporary = await mkdtemp(`${dir}-`);
  try {
    const tar = spawnSync(
      'tar',
      [
        '-xzf',
        relative(cacheDir, tarball),
        '-C',
        relative(cacheDir, temporary),
        `--strip-components=${String(member.split('/').length - 1)}`,
        member,
      ],
      { cwd: cacheDir, stdio: ['ignore', 'inherit', 'inherit'] },
    );
    if (tar.error || tar.status !== 0) {
      throw new Error(
        `tar failed on ${basename(tarball)} (${tar.error?.message ?? `exit ${String(tar.status)}`}); ` +
          `expected ${member}`,
      );
    }
    const info = await stat(join(temporary, name));
    // Windows has no execute bit; there the `.exe` makes the file a program.
    if (!info.isFile() || (!name.endsWith('.exe') && (info.mode & 0o111) === 0)) {
      throw new Error(`${member} in ${basename(tarball)} is no executable file`);
    }
    try {
      await rename(temporary, dir);
    } catch (error) {
      if (!existsSync(join(dir, name))) throw error;
    }
  } finally {
    // Gone after the rename; what is left after a failure.
    await rm(temporary, { recursive: true, force: true });
  }
  return join(dir, name);
}

/** Run directories older than this are left over from a run that did not end; the next run removes them. */
const STALE_RUN_MS = 24 * 60 * 60 * 1000;

/**
 * A new run directory below `<cacheDir>/runs/`: the binaries of one test run are unpacked there from
 * the checked tarballs, never reused by another run (#404). Removes run directories older than a
 * day first (a run that was killed); those of runs in parallel stay.
 * @param {string} cacheDir
 * @param {number} [now]
 */
export async function createRunDir(cacheDir, now = Date.now()) {
  const runs = join(cacheDir, 'runs');
  await mkdir(runs, { recursive: true });
  for (const entry of await readdir(runs)) {
    const path = join(runs, entry);
    try {
      if (now - (await stat(path)).mtimeMs > STALE_RUN_MS) {
        await rm(path, { recursive: true, force: true });
      }
    } catch {
      // Removed by another run meanwhile.
    }
  }
  return mkdtemp(join(runs, 'run-'));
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
      process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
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
 * The tarball of OpenCode `version` in the cache, checked against the pinned integrity on every
 * call; downloaded if it is missing or differs. It stays in the cache.
 * @param {string} version
 * @param {string} cacheDir
 * @param {TarballOptions} [options]
 */
export async function ensureTarball(version, cacheDir, options = {}) {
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
  await downloadChecked(
    tarballUrl(version, platform),
    tarball,
    integrityOf,
    expected,
    retryDelayMs,
  );
  console.log(`${basename(tarball)} has the pinned integrity`);
  return tarball;
}

/**
 * Returns the path of the OpenCode binary of a version, unpacked in this run from the tarball,
 * which is checked against the pinned integrity first (and downloaded if it is missing or
 * differs). The binary of an earlier run is never used: anything that can write to the cache could
 * have changed it (#404).
 * @param {string} version
 * @param {string} cacheDir
 * @param {TarballOptions & { runDir?: string }} [options] `runDir` from `createRunDir`; without
 *   one, a run directory of this process, removed when it exits.
 */
export async function ensureOpencode(version, cacheDir, options = {}) {
  const { platform: os = process.platform, arch = process.arch } = options;
  const platform = opencodePlatform(os, arch);
  const runDir = options.runDir ?? (await processRunDir(cacheDir));
  const dir = join(runDir, `opencode-${version}-${platform}`);
  const name = binaryName(platform);
  // Unpacked from the checked tarball by an earlier call of this run.
  if (existsSync(join(dir, name))) return join(dir, name);
  const tarball = await ensureTarball(version, cacheDir, options);
  // The package has no `bin` field: the binary is `package/bin/opencode`, `opencode.exe` on Windows.
  return unpackMember(cacheDir, tarball, `package/bin/${name}`, dir, name);
}

/** The cache directory: $OPENCODE_CACHE_DIR, else `.opencode-test/` in the repository. */
export function cacheDir() {
  return process.env.OPENCODE_CACHE_DIR || join(ROOT, '.opencode-test');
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
