// Downloads a desktop VS Code (the minimum in `engines.vscode`, the latest stable, or an exact
// version) and checks it against the SHA-256 of the update service. Linux (x64, arm64: a .tar.gz),
// Windows (x64, arm64: the .zip "archive" build) and macOS (arm64, x64: the .zip of the app).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const UPDATE_SERVICE = 'https://update.code.visualstudio.com';

/**
 * The exact version behind a caret range: `^1.95.0` is `1.95.0`.
 * @param {string} range `engines.vscode`
 */
export function minimumVersion(range) {
  const match = /^\^(\d+\.\d+\.\d+)$/.exec(range);
  if (!match?.[1]) throw new Error(`engines.vscode is ${JSON.stringify(range)}, expected ^X.Y.Z`);
  return match[1];
}

/** The platforms of the update service that have a download here, by `<process.platform>-<arch>`. */
const UPDATE_PLATFORMS = Object.freeze({
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64',
  // The zip build, not the installer (`win32-x64`, `win32-x64-user`).
  'win32-x64': 'win32-x64-archive',
  'win32-arm64': 'win32-arm64-archive',
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin',
});

/**
 * The name of this machine's platform at the update service.
 * @param {string} platform `process.platform`
 * @param {string} arch `process.arch`
 */
export function updatePlatform(platform, arch) {
  const name = /** @type {Record<string, string>} */ (UPDATE_PLATFORMS)[`${platform}-${arch}`];
  if (name === undefined) {
    throw new Error(
      `no VS Code download for ${platform}-${arch}, only for ${Object.keys(UPDATE_PLATFORMS).join(', ')}`,
    );
  }
  return name;
}

/**
 * The file name ending of the download: Linux ships a .tar.gz, Windows and macOS a .zip.
 * @param {string} platform `process.platform`
 */
export function archiveSuffix(platform) {
  return platform === 'linux' ? '.tar.gz' : '.zip';
}

/**
 * The command that unpacks the download `archive` into the empty directory `into`, so that VS Code
 * is in `into` itself on Linux and Windows and in `into/Visual Studio Code.app` on macOS. Windows:
 * the `tar.exe` of the system (bsdtar reads zip files; the `tar` of Git for Windows does not, and
 * does not know `C:\` paths). macOS: `ditto`, which keeps the symlinks and permissions of an app.
 * @param {string} platform `process.platform`
 * @param {string} archive
 * @param {string} into
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ command: string, args: string[] }}
 */
export function extractCommand(platform, archive, into, env = process.env) {
  if (platform === 'win32') {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
    return { command: join(root, 'System32', 'tar.exe'), args: ['-xf', archive, '-C', into] };
  }
  if (platform === 'darwin') return { command: 'ditto', args: ['-x', '-k', archive, into] };
  return { command: 'tar', args: ['-xzf', archive, '--strip-components=1', '-C', into] };
}

/**
 * The program of VS Code in its directory (what `ensureVscode` returns): `code` on Linux,
 * `Code.exe` on Windows, the app's `Contents/MacOS/Code` (`Electron` in older builds) on macOS.
 * @param {string} dir
 * @param {string} [platform] `process.platform`
 * @param {(file: string) => boolean} [exists]
 */
export function vscodeExecutable(dir, platform = process.platform, exists = existsSync) {
  if (platform === 'win32') return join(dir, 'Code.exe');
  if (platform === 'darwin') {
    const macos = join(dir, 'Visual Studio Code.app', 'Contents', 'MacOS');
    return [join(macos, 'Code'), join(macos, 'Electron')].find(exists) ?? join(macos, 'Code');
  }
  return join(dir, 'code');
}

/**
 * The command line interface of VS Code (a script that runs with `ELECTRON_RUN_AS_NODE=1`). The
 * Windows build of a recent VS Code keeps its files in a folder named after the commit
 * (`<dir>/<commit>/resources/app/out/cli.js`, next to `Code.exe`), the older ones in `<dir>`
 * itself: the first that has the script.
 * @param {string} dir
 * @param {string} [platform] `process.platform`
 * @param {(file: string) => boolean} [exists]
 * @param {(dir: string) => string[]} [list] the names in a directory
 */
export function vscodeCli(
  dir,
  platform = process.platform,
  exists = existsSync,
  list = (folder) => readdirSync(folder),
) {
  if (platform === 'darwin') {
    return join(dir, 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'out', 'cli.js');
  }
  const own = join(dir, 'resources', 'app', 'out', 'cli.js');
  if (platform !== 'win32' || exists(own)) return own;
  let names = /** @type {string[]} */ ([]);
  try {
    names = list(dir);
  } catch {
    // No directory: the error that follows names `own`.
  }
  const found = names
    .map((name) => join(dir, name, 'resources', 'app', 'out', 'cli.js'))
    .find(exists);
  return found ?? own;
}

/**
 * Reads the answer of the update service.
 * @param {unknown} answer
 * @param {string} version the version that was asked for
 * @returns {{ url: string, sha256: string }}
 */
export function parseUpdate(answer, version) {
  const { url, sha256hash, productVersion } = /** @type {Record<string, unknown>} */ (answer ?? {});
  if (productVersion !== version) {
    throw new Error(
      `asked for VS Code ${version}, the update service has ${String(productVersion)}`,
    );
  }
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    throw new Error(`the update service has no https download: ${String(url)}`);
  }
  if (typeof sha256hash !== 'string' || !/^[0-9a-f]{64}$/.test(sha256hash)) {
    throw new Error(`the update service has no SHA-256 for ${url}`);
  }
  return { url, sha256: sha256hash };
}

/**
 * The message of an error and of its causes, one per line. `fetch` hides the reason (ECONNREFUSED,
 * a certificate, a timeout) in `cause`; its own message is only "fetch failed".
 * @param {unknown} error
 */
export function describeFailure(error) {
  const lines = [];
  /** @type {unknown} */
  let current = error;
  for (let depth = 0; depth < 5 && current !== undefined; depth++) {
    if (!(current instanceof Error)) {
      lines.push(depth === 0 ? String(current) : `caused by: ${String(current)}`);
      break;
    }
    if (depth === 0) {
      lines.push(current.message);
    } else {
      const code = /** @type {{ code?: unknown }} */ (current).code;
      const detail = [typeof code === 'string' ? code : '', current.message]
        .filter((part) => part !== '')
        .join(': ');
      lines.push(`caused by: ${detail}`);
    }
    current = current.cause;
  }
  return lines.join('\n');
}

const RETRIES = 2;

/**
 * GET. A network error or a 5xx answer is tried again twice, after a pause that doubles; any other
 * answer is final. The error names the URL and keeps the network error as its `cause`.
 * @param {string} url
 * @param {number} retryDelayMs the pause before the first retry
 */
export async function get(url, retryDelayMs) {
  for (let attempt = 0; ; attempt++) {
    /** @type {Error} */
    let failure;
    let retry;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
      if (response.ok && response.body) return response;
      await response.body?.cancel();
      failure = new Error(`GET ${url}: HTTP ${String(response.status)}`);
      retry = response.status >= 500;
    } catch (error) {
      failure = new Error(`GET ${url} failed`, {
        cause: error,
      });
      retry = true;
    }
    if (!retry || attempt >= RETRIES) throw failure;
    const pause = retryDelayMs * 2 ** attempt;
    console.warn(
      `${describeFailure(failure).replaceAll('\n', '; ')}; trying again in ${String(pause)} ms`,
    );
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

/**
 * The exact version behind a selector: `min` is the minimum in `engines.vscode`, `stable` the
 * latest stable release of the update service, and an exact X.Y.Z stands for itself.
 * @param {string} selector
 * @param {string} range `engines.vscode`
 * @param {{ platform?: string, arch?: string, retryDelayMs?: number }} [target] see `ensureVscode`
 */
export async function resolveVersion(selector, range, target = {}) {
  if (selector === 'min') return minimumVersion(range);
  if (/^\d+\.\d+\.\d+$/.test(selector)) return selector;
  if (selector !== 'stable') {
    throw new Error(
      `unknown VS Code version ${JSON.stringify(selector)}, expected min, stable or X.Y.Z`,
    );
  }
  const { platform: os = process.platform, arch = process.arch, retryDelayMs = 1000 } = target;
  const platform = updatePlatform(os, arch);
  const response = await get(
    `${UPDATE_SERVICE}/api/update/${platform}/stable/latest`,
    retryDelayMs,
  );
  const { productVersion } = /** @type {Record<string, unknown>} */ (await response.json());
  if (typeof productVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(productVersion)) {
    throw new Error(`the update service has no latest stable version: ${String(productVersion)}`);
  }
  return productVersion;
}

/**
 * Orders two X.Y.Z versions by their numbers, for `sort`.
 * @param {string} a
 * @param {string} b
 */
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((version) => version.split('.').map(Number));
  for (let i = 0; i < 3; i++) {
    const delta = (x?.[i] ?? 0) - (y?.[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/**
 * The version behind a selector for several platforms at once (#455), so that the jobs of one CI
 * run on Linux, Windows and macOS test the same VS Code. `stable` is the lowest of the latest
 * stable releases of the platforms: during a rollout the update service can name a newer release
 * for one platform first, and every release stays downloadable for every platform. `min` and
 * X.Y.Z are the same everywhere.
 * @param {string} selector
 * @param {string} range `engines.vscode`
 * @param {readonly { platform: string, arch: string }[]} targets at least one
 * @param {number} [retryDelayMs]
 * @returns {Promise<{ version: string, latest: Record<string, string> }>} latest: the latest stable
 *   release per `<platform>-<arch>` (`stable` only)
 */
export async function resolveCommonVersion(selector, range, targets, retryDelayMs = 1000) {
  if (targets.length === 0) throw new Error('no platform to resolve the VS Code version for');
  for (const { platform, arch } of targets) updatePlatform(platform, arch);
  if (selector !== 'stable') return { version: await resolveVersion(selector, range), latest: {} };
  /** @type {Record<string, string>} */
  const latest = {};
  for (const target of targets) {
    latest[`${target.platform}-${target.arch}`] = await resolveVersion(selector, range, {
      ...target,
      retryDelayMs,
    });
  }
  const version = Object.values(latest).sort(compareVersions)[0] ?? '';
  return { version, latest };
}

/** @param {string} file */
async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * Returns the directory of VS Code; downloads and unpacks it if it is not there yet. An archive in
 * the cache is used only if it has the right SHA-256.
 * @param {string} version
 * @param {string} cacheDir
 * @param {{ platform?: string, arch?: string, retryDelayMs?: number }} [target] defaults: this
 *   machine, a pause of 1 s before the first retry; the tests inject their own
 */
export async function ensureVscode(version, cacheDir, target = {}) {
  const { platform: os = process.platform, arch = process.arch, retryDelayMs = 1000 } = target;
  const platform = updatePlatform(os, arch);
  const dir = join(cacheDir, `vscode-${version}-${platform}`);
  if (existsSync(dir)) return dir;

  await mkdir(cacheDir, { recursive: true });
  const archive = `${dir}${archiveSuffix(os)}`;
  const answer = await get(
    `${UPDATE_SERVICE}/api/versions/${version}/${platform}/stable`,
    retryDelayMs,
  );
  const update = parseUpdate(await answer.json(), version);
  if (!existsSync(archive) || (await sha256(archive)) !== update.sha256) {
    console.log(`Downloading ${update.url}`);
    const { body } = await get(update.url, retryDelayMs);
    const part = `${archive}.part`;
    await pipeline(Readable.fromWeb(/** @type {any} */ (body)), createWriteStream(part));
    const actual = await sha256(part);
    if (actual !== update.sha256) {
      await rm(part);
      throw new Error(`${update.url}: SHA-256 is ${actual}, expected ${update.sha256}`);
    }
    await rename(part, archive);
  }
  console.log(`${basename(archive)} has the SHA-256 of the update service`);

  // Renamed at the end, so a directory of this name is always complete.
  const temporary = await mkdtemp(`${dir}-`);
  const { command, args } = extractCommand(os, archive, temporary);
  const unpack = spawnSync(command, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  if (unpack.error || unpack.status !== 0) {
    await rm(temporary, { recursive: true });
    throw new Error(
      `${basename(command)} failed (${unpack.error?.message ?? `exit ${String(unpack.status)}`})`,
    );
  }
  try {
    await renameDirectory(temporary, dir);
  } catch (error) {
    // No half of an extract is left behind, whatever the reason.
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    throw error;
  }
  return dir;
}

/**
 * Renames a directory. On Windows a virus scanner may hold a file of a freshly unpacked directory
 * for a moment (EPERM, EBUSY, EACCES): it is tried again a few times.
 * @param {string} from
 * @param {string} to
 */
async function renameDirectory(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const { code } = /** @type {NodeJS.ErrnoException} */ (error);
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(String(code))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}
