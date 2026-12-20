import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  lutimesSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  binaryName,
  cacheDir,
  createRunDir,
  ensureOpencode,
  opencodePlatform,
  parseVersions,
  PLATFORMS,
  readVersions,
  removeRunDir,
  sealRunDir,
  SRI_SHA512,
  tarArguments,
  tarballUrl,
  unpackMember,
} from '../../scripts/opencode.mjs';

/** Whether a file or folder has no write bit; Windows has no such bits for folders. */
const readOnly = (path: string) => (statSync(path).mode & 0o222) === 0;

const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'opencode.mjs');
const VERSION = '2.4.1';
const PLATFORM = 'linux-x64';
const URL = `https://registry.npmjs.org/@opencode/cli-${PLATFORM}/-/cli-${PLATFORM}-${VERSION}.tgz`;
// The platform is injected: the tests must run off Linux, too, and never wait for a real retry delay.
const TARGET = { platform: 'linux', arch: 'x64', retryDelayMs: 0 };
const SRI = `sha512-${'A'.repeat(86)}==`;

/** An integrity for every platform. */
const all = (): Record<string, string> =>
  Object.fromEntries(PLATFORMS.map((platform) => [platform, SRI]));

const valid = () => ({
  minimum: '2.4.1',
  range: '>=2.4.1 <2.5.0',
  tested: [{ version: '2.4.1', integrity: all() }],
});

const withIntegrity = (integrity: Record<string, string>) => ({
  ...valid(),
  tested: [{ version: '2.4.1', integrity }],
});

describe('parseVersions', () => {
  it('accepts a valid file', () => {
    expect(parseVersions(valid())).toEqual(valid());
  });

  it.each([
    ['a minimum that is no X.Y.Z', { ...valid(), minimum: '2.4' }, 'minimum'],
    ['no range', { ...valid(), range: '' }, 'range'],
    ['no tested version', { ...valid(), tested: [] }, 'tested'],
    [
      'a tested version that is no X.Y.Z',
      { ...valid(), tested: [{ version: 'latest', integrity: { x: SRI } }] },
      'latest',
    ],
    [
      'a version without integrity',
      { ...valid(), tested: [{ version: '2.4.1', integrity: {} }] },
      'no integrity',
    ],
    ['a sha1 integrity', withIntegrity({ ...all(), 'linux-x64': 'sha1-abc=' }), 'sha512'],
    [
      'a version without one platform',
      withIntegrity({ 'linux-x64': SRI, 'linux-arm64': SRI, 'darwin-arm64': SRI }),
      '2.4.1 has no integrity for windows-x64',
    ],
    [
      'a version with only one platform',
      withIntegrity({ 'linux-x64': SRI }),
      'no integrity for linux-arm64, darwin-arm64, windows-x64',
    ],
    [
      'an unknown platform',
      withIntegrity({ ...all(), 'win32-x64': SRI }),
      'win32-x64 is no OpenCode platform',
    ],
  ])('refuses %s', (_name, input, message) => {
    expect(() => parseVersions(input)).toThrow(message);
  });
});

describe('opencode-versions.json', () => {
  const versions = readVersions();

  it('pins every tested version for Linux (x64 for CI, arm64), macOS arm64 and Windows x64', () => {
    for (const { integrity } of versions.tested) {
      expect(Object.keys(integrity).sort()).toEqual([
        'darwin-arm64',
        'linux-arm64',
        'linux-x64',
        'windows-x64',
      ]);
    }
  });

  it('starts the tested versions at the minimum, in order and without duplicates (SPEC-DIST-04)', () => {
    const tested = versions.tested.map((entry) => entry.version);
    expect(tested[0]).toBe(versions.minimum);
    const sorted = [...tested].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    expect(tested).toEqual([...new Set(sorted)]);
  });

  it('keeps every tested version inside the range', () => {
    const match = /^>=(\d+\.\d+\.\d+) <(\d+)\.(\d+)\.0$/.exec(versions.range);
    expect(match).not.toBeNull();
    expect(match?.[1]).toBe(versions.minimum);
    for (const { version } of versions.tested) {
      const [major, minor] = version.split('.').map(Number);
      expect(major).toBe(Number(match?.[2]));
      expect(minor).toBeLessThan(Number(match?.[3]));
    }
  });
});

describe('opencodePlatform', () => {
  it.each([
    ['linux', 'x64', 'linux-x64'],
    ['linux', 'arm64', 'linux-arm64'],
    ['darwin', 'arm64', 'darwin-arm64'],
    ['win32', 'x64', 'windows-x64'],
  ])('knows %s-%s', (platform, arch, expected) => {
    expect(opencodePlatform(platform, arch)).toBe(expected);
  });

  it.each([
    ['linux', 'arm'],
    ['darwin', 'x64'],
    ['win32', 'arm64'],
    ['freebsd', 'x64'],
  ])('refuses %s-%s', (platform, arch) => {
    expect(() => opencodePlatform(platform, arch)).toThrow(`${platform}-${arch}`);
  });
});

describe('binaryName', () => {
  it.each([
    ['linux-x64', 'opencode'],
    ['darwin-arm64', 'opencode'],
    ['windows-x64', 'opencode.exe'],
  ])('%s: %s', (platform, expected) => {
    expect(binaryName(platform)).toBe(expected);
  });
});

describe('tarballUrl', () => {
  it('points at the scoped package in the npm registry', () => {
    expect(tarballUrl(VERSION, PLATFORM)).toBe(URL);
  });
});

describe('ensureOpencode', () => {
  const name = `opencode-${VERSION}-${PLATFORM}`;
  let dir: string;
  let cache: string;
  let run: string;
  let tarball: Buffer;
  let integrity: Record<string, string>;
  let fetched: string[];

  /** A tarball like the npm package: package.json and the binary in package/bin/. */
  function pack(files: Record<string, string>, mode = 0o755): Buffer {
    const source = join(dir, 'source');
    rmSync(source, { recursive: true, force: true });
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(source, path, '..'), { recursive: true });
      writeFileSync(join(source, path), content);
      chmodSync(join(source, path), mode);
    }
    const tar = spawnSync('tar', ['-czf', join(dir, 'cli.tgz'), '-C', source, 'package']);
    expect(tar.status).toBe(0);
    return readFileSync(join(dir, 'cli.tgz'));
  }

  const sri = (data: Buffer) => `sha512-${createHash('sha512').update(data).digest('base64')}`;
  const options = () => ({ ...TARGET, integrity, runDir: run });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'opencode-test-'));
    cache = join(dir, 'cache');
    run = await createRunDir(cache);
    tarball = pack({ 'package/package.json': '{}', 'package/bin/opencode': 'binary' });
    integrity = { [PLATFORM]: sri(tarball) };
    fetched = [];
    vi.spyOn(console, 'log').mockReturnValue(undefined);
    vi.stubGlobal('fetch', (url: string) => {
      fetched.push(url);
      return Promise.resolve(new Response(new Uint8Array(tarball)));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    removeRunDir(dir);
  });

  it('downloads and checks the tarball into the cache and unpacks the binary into the run directory', async () => {
    const binary = await ensureOpencode(VERSION, cache, options());
    expect(binary).toBe(join(run, name, 'opencode'));
    expect(readFileSync(binary, 'utf8')).toBe('binary');
    expect(readdirSync(join(run, name))).toEqual(['opencode']);
    // The cache keeps the tarball and the run directories, never a binary.
    expect(readdirSync(cache).sort()).toEqual([`${name}.tgz`, 'runs']);
    expect(fetched).toEqual([URL]);
  });

  it.skipIf(process.platform === 'win32')(
    'unpacks the binary and its folder read-only',
    async () => {
      const binary = await ensureOpencode(VERSION, cache, options());
      expect(readOnly(binary)).toBe(true);
      expect(readOnly(join(run, name))).toBe(true);
      expect(statSync(binary).mode & 0o111).toBe(0o111);
    },
  );

  it('unpacks again in every run from the cached tarball, without a download: a binary changed in an earlier run is never used', async () => {
    const first = await ensureOpencode(VERSION, cache, options());
    // Read-only does not stop its owner, who can write to the cache.
    chmodSync(first, 0o755);
    writeFileSync(first, 'binarz');
    run = await createRunDir(cache);
    const second = await ensureOpencode(VERSION, cache, options());
    expect(second).not.toBe(first);
    expect(readFileSync(second, 'utf8')).toBe('binary');
    expect(fetched).toEqual([URL]);
  });

  it('checks the cached tarball in every run: one changed by one byte is downloaded again', async () => {
    await ensureOpencode(VERSION, cache, options());
    const cached = readFileSync(join(cache, `${name}.tgz`));
    cached[cached.length - 1] = (cached.at(-1) ?? 0) ^ 1;
    writeFileSync(join(cache, `${name}.tgz`), cached);
    run = await createRunDir(cache);
    const binary = await ensureOpencode(VERSION, cache, options());
    expect(fetched).toEqual([URL, URL]);
    expect(readFileSync(binary, 'utf8')).toBe('binary');
    expect(readFileSync(join(cache, `${name}.tgz`))).toEqual(tarball);
  });

  it('downloads a tarball that is gone again', async () => {
    await ensureOpencode(VERSION, cache, options());
    rmSync(join(cache, `${name}.tgz`));
    run = await createRunDir(cache);
    await ensureOpencode(VERSION, cache, options());
    expect(fetched).toEqual([URL, URL]);
  });

  it('uses the binary of the same run again without a second check or unpack', async () => {
    const first = await ensureOpencode(VERSION, cache, options());
    rmSync(join(cache, `${name}.tgz`));
    expect(await ensureOpencode(VERSION, cache, options())).toBe(first);
    expect(fetched).toEqual([URL]);
  });

  it('unpacks each of three versions into the run directory', async () => {
    const versions = ['2.4.1', '2.4.2', '2.4.3'];
    for (const version of versions) await ensureOpencode(version, cache, options());
    expect(fetched).toEqual(versions.map((version) => tarballUrl(version, PLATFORM)));
    expect(readdirSync(run).sort()).toEqual(
      versions.map((version) => `opencode-${version}-${PLATFORM}`),
    );
  });

  it('unpacks into a run directory of this process without one, removed when the process exits', async () => {
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, `${name}.tgz`), tarball);
    const out = await node(
      `console.log(await ensureOpencode(${JSON.stringify(VERSION)}, ${JSON.stringify(cache)}, ${JSON.stringify({ ...TARGET, integrity })}));`,
    );
    expect(out.code, out.err).toBe(0);
    const binary = out.out.trim().split('\n').at(-1) ?? '';
    expect(binary.startsWith(join(cache, 'runs', 'run-'))).toBe(true);
    expect(existsSync(binary)).toBe(false);
  });

  it.each([1, 5])(
    'gives each of %i parallel runs on an empty cache its own complete binary',
    async (count) => {
      const runs = await Promise.all(Array.from({ length: count }, () => createRunDir(cache)));
      const binaries = await Promise.all(
        runs.map((runDir) => ensureOpencode(VERSION, cache, { ...TARGET, integrity, runDir })),
      );
      expect(new Set(binaries).size).toBe(count);
      for (const binary of binaries) expect(readFileSync(binary, 'utf8')).toBe('binary');
      // One tarball, no partial download left.
      expect(readdirSync(cache).sort()).toEqual([`${name}.tgz`, 'runs']);
      expect(readFileSync(join(cache, `${name}.tgz`))).toEqual(tarball);
    },
  );

  it('gives each of four processes at once its own complete binary from the cached tarball', async () => {
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, `${name}.tgz`), tarball);
    const script = [
      `const runDir = await createRunDir(${JSON.stringify(cache)});`,
      `console.log(await ensureOpencode(${JSON.stringify(VERSION)}, ${JSON.stringify(cache)}, { ...${JSON.stringify({ ...TARGET, integrity })}, runDir }));`,
    ].join('\n');
    const results = await Promise.all(Array.from({ length: 4 }, () => node(script)));
    const binaries = results.map((result) => {
      expect(result.code, result.err).toBe(0);
      return result.out.trim().split('\n').at(-1) ?? '';
    });
    expect(new Set(binaries).size).toBe(4);
    for (const binary of binaries) expect(readFileSync(binary, 'utf8')).toBe('binary');
    expect(readdirSync(cache).sort()).toEqual([`${name}.tgz`, 'runs']);
  });

  it('downloads again if the cached tarball has another integrity', async () => {
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, `${name}.tgz`), 'changed');
    await ensureOpencode(VERSION, cache, options());
    expect(fetched).toEqual([URL]);
    expect(readFileSync(join(cache, `${name}.tgz`))).toEqual(tarball);
  });

  it('refuses a download with another integrity and keeps nothing of it', async () => {
    await expect(
      ensureOpencode(VERSION, cache, { ...options(), integrity: { [PLATFORM]: SRI } }),
    ).rejects.toThrow(`${URL}: digest is ${sri(tarball)}, expected ${SRI}`);
    expect(readdirSync(cache)).toEqual(['runs']);
    expect(readdirSync(run)).toEqual([]);
  });

  it('fails loudly if the package has no package/bin/opencode', async () => {
    tarball = pack({ 'package/package.json': '{}', 'package/bin/other': 'binary' });
    await expect(
      ensureOpencode(VERSION, cache, { ...options(), integrity: { [PLATFORM]: sri(tarball) } }),
    ).rejects.toThrow('expected package/bin/opencode');
    expect(readdirSync(run)).toEqual([]);
    expect(readdirSync(cache).sort()).toEqual([`${name}.tgz`, 'runs']);
  });

  it('refuses a package whose binary is a symbolic link, wherever it points', async () => {
    const source = join(dir, 'linked');
    mkdirSync(join(source, 'package', 'bin'), { recursive: true });
    writeFileSync(join(source, 'package', 'package.json'), '{}');
    symlinkSync(process.execPath, join(source, 'package', 'bin', 'opencode'));
    expect(
      spawnSync('tar', ['-czf', join(dir, 'linked.tgz'), '-C', source, 'package']).status,
    ).toBe(0);
    tarball = readFileSync(join(dir, 'linked.tgz'));
    await expect(
      ensureOpencode(VERSION, cache, { ...options(), integrity: { [PLATFORM]: sri(tarball) } }),
    ).rejects.toThrow(`package/bin/opencode in ${name}.tgz is no executable file`);
    expect(readdirSync(run)).toEqual([]);
  });

  it('checks the digest in the read that unpacks: a tarball that differs from it removes the run directory and unpacks nothing', async () => {
    await ensureOpencode(VERSION, cache, options());
    const other = await createRunDir(cache);
    // The cached tarball as it is read for the unpack, against another digest: a tarball swapped
    // after its check.
    await expect(
      unpackMember({
        tarball: join(cache, `${name}.tgz`),
        digest: SRI_SHA512,
        expected: SRI,
        member: 'package/bin/opencode',
        runDir: other,
        folder: name,
      }),
    ).rejects.toThrow(
      `${name}.tgz changed after its check: digest is ${sri(tarball)}, expected ${SRI}; removed the run directory (#404)`,
    );
    expect(existsSync(other)).toBe(false);
    // The run directory of another run stays.
    expect(readFileSync(join(run, name, 'opencode'), 'utf8')).toBe('binary');
  });

  it('fails on an HTTP error without retrying below 500', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response('no', { status: 404 })));
    vi.stubGlobal('fetch', fetch);
    await expect(ensureOpencode(VERSION, cache, options())).rejects.toThrow(`GET ${URL}: HTTP 404`);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('tries a 5xx answer again', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', () => {
      calls++;
      return Promise.resolve(
        calls === 1 ? new Response('busy', { status: 503 }) : new Response(new Uint8Array(tarball)),
      );
    });
    await ensureOpencode(VERSION, cache, options());
    expect(calls).toBe(2);
  });

  it('refuses a platform without a pinned integrity', async () => {
    await expect(
      ensureOpencode(VERSION, cache, { platform: 'linux', arch: 'arm64', integrity, runDir: run }),
    ).rejects.toThrow(`no integrity of OpenCode ${VERSION} for linux-arm64`);
    expect(fetched).toEqual([]);
  });

  it('refuses a version that is not in opencode-versions.json', async () => {
    await expect(ensureOpencode('9.9.9', cache, { ...TARGET, runDir: run })).rejects.toThrow(
      'OpenCode 9.9.9 is not in opencode-versions.json',
    );
    expect(fetched).toEqual([]);
  });

  it('refuses a platform without a binary', async () => {
    await expect(
      ensureOpencode(VERSION, cache, { platform: 'darwin', arch: 'x64', integrity, runDir: run }),
    ).rejects.toThrow('darwin-x64');
    expect(fetched).toEqual([]);
  });

  it('unpacks opencode.exe on Windows, which needs no execute bit', async () => {
    const windows = 'windows-x64';
    tarball = pack({ 'package/package.json': '{}', 'package/bin/opencode.exe': 'exe' }, 0o644);
    const binary = await ensureOpencode(VERSION, cache, {
      platform: 'win32',
      arch: 'x64',
      retryDelayMs: 0,
      integrity: { [windows]: sri(tarball) },
      runDir: run,
    });
    expect(binary).toBe(join(run, `opencode-${VERSION}-${windows}`, 'opencode.exe'));
    expect(readFileSync(binary, 'utf8')).toBe('exe');
    expect(fetched).toEqual([tarballUrl(VERSION, windows)]);
  });

  it('fails loudly if the Windows package has no package/bin/opencode.exe', async () => {
    tarball = pack({ 'package/package.json': '{}', 'package/bin/opencode': 'binary' });
    await expect(
      ensureOpencode(VERSION, cache, {
        platform: 'win32',
        arch: 'x64',
        retryDelayMs: 0,
        integrity: { 'windows-x64': sri(tarball) },
        runDir: run,
      }),
    ).rejects.toThrow('expected package/bin/opencode.exe');
  });

  it('unpacks into a cache directory with spaces and non-ASCII characters', async () => {
    const odd = join(dir, 'Cache mit Ümläut 日本');
    const binary = await ensureOpencode(VERSION, odd, {
      ...TARGET,
      integrity,
      runDir: await createRunDir(odd),
    });
    expect(readFileSync(binary, 'utf8')).toBe('binary');
  });

  it('takes the integrity of opencode-versions.json by default', async () => {
    // The fake tarball cannot have the real integrity: the default is checked, and refused.
    await expect(ensureOpencode(VERSION, cache, { ...TARGET, runDir: run })).rejects.toThrow(
      readVersions().tested[0]?.integrity[PLATFORM] ?? 'missing',
    );
  });
});

describe('tarArguments', () => {
  it('reads the tarball from stdin and unpacks only the member, its last path part, into the folder tar runs in', () => {
    expect(tarArguments('package/bin/opencode.exe')).toEqual([
      '-xzf',
      '-',
      '--strip-components=2',
      'package/bin/opencode.exe',
    ]);
    expect(tarArguments('ripgrep-16.0.0-x86_64-unknown-linux-musl/rg')).toEqual([
      '-xzf',
      '-',
      '--strip-components=1',
      'ripgrep-16.0.0-x86_64-unknown-linux-musl/rg',
    ]);
  });

  it('holds no path of the machine, which GNU tar of Git Bash on Windows would misread (a drive, backslashes)', () => {
    for (const member of ['package/bin/opencode', 'package/bin/opencode.exe']) {
      const args = tarArguments(member);
      expect(args).not.toContain('-C');
      expect(args.join(' ')).not.toMatch(/[\\:]/);
    }
  });
});

describe('createRunDir', () => {
  let cache: string;

  beforeEach(() => {
    cache = join(mkdtempSync(join(tmpdir(), 'opencode-runs-')), 'cache');
  });

  afterEach(() => {
    removeRunDir(join(cache, '..'));
  });

  it('creates a new directory below runs/ each time', async () => {
    const first = await createRunDir(cache);
    const second = await createRunDir(cache);
    expect(first).not.toBe(second);
    expect(readdirSync(join(cache, 'runs')).sort()).toEqual(
      [first, second].map((path) => basename(path)).sort(),
    );
  });

  it('removes run directories older than a day (a run that was killed) and keeps newer ones', async () => {
    const stale = await createRunDir(cache);
    writeFileSync(join(stale, 'opencode'), 'old');
    const day = 24 * 60 * 60 * 1000;
    const old = new Date(Date.now() - day - 60_000);
    utimesSync(stale, old, old);
    const parallel = await createRunDir(cache);
    const fresh = await createRunDir(cache);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(parallel)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
  });

  it('keeps 30 runs that are less than a day old', async () => {
    const runs = await Promise.all(Array.from({ length: 30 }, () => createRunDir(cache)));
    await createRunDir(cache);
    for (const path of runs) expect(existsSync(path)).toBe(true);
    expect(readdirSync(join(cache, 'runs'))).toHaveLength(31);
  });

  const day = 24 * 60 * 60 * 1000;
  const old = () => new Date(Date.now() - day - 60_000);

  it('removes a stale run that is read-only, as a run leaves it', async () => {
    const stale = await createRunDir(cache);
    mkdirSync(join(stale, 'opencode-x'));
    writeFileSync(join(stale, 'opencode-x', 'opencode'), 'old');
    chmodSync(join(stale, 'opencode-x', 'opencode'), 0o555);
    chmodSync(join(stale, 'opencode-x'), 0o555);
    sealRunDir(stale);
    utimesSync(stale, old(), old());
    await createRunDir(cache);
    expect(existsSync(stale)).toBe(false);
  });

  // Symbolic links need extra rights on Windows; the unit tests run on Linux.
  describe.skipIf(process.platform === 'win32')('symbolic links (#404)', () => {
    let elsewhere: string;

    beforeEach(() => {
      elsewhere = join(cache, '..', 'elsewhere');
      mkdirSync(join(elsewhere, 'run-old'), { recursive: true });
      writeFileSync(join(elsewhere, 'run-old', 'keep'), 'keep');
      utimesSync(join(elsewhere, 'run-old'), old(), old());
      utimesSync(elsewhere, old(), old());
    });

    it('refuses a runs/ that is a symbolic link and removes nothing through it', async () => {
      mkdirSync(cache, { recursive: true });
      symlinkSync(elsewhere, join(cache, 'runs'));
      await expect(createRunDir(cache)).rejects.toThrow(
        `${join(cache, 'runs')} is a symbolic link: refusing to use it; remove it (#404)`,
      );
      expect(readFileSync(join(elsewhere, 'run-old', 'keep'), 'utf8')).toBe('keep');
      expect(readdirSync(elsewhere)).toEqual(['run-old']);
    });

    it('refuses a runs/ that is a file', async () => {
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, 'runs'), '');
      await expect(createRunDir(cache)).rejects.toThrow(
        `${join(cache, 'runs')} is no directory: refusing to use it; remove it (#404)`,
      );
    });

    it('never follows a stale entry of runs/ that is a symbolic link', async () => {
      await createRunDir(cache);
      symlinkSync(elsewhere, join(cache, 'runs', 'run-link'));
      // The link itself is old, too: still never followed.
      lutimesSync(join(cache, 'runs', 'run-link'), old(), old());
      await createRunDir(cache);
      expect(readFileSync(join(elsewhere, 'run-old', 'keep'), 'utf8')).toBe('keep');
      expect(existsSync(join(cache, 'runs', 'run-link'))).toBe(true);
    });

    it('removeRunDir removes the read-only parts of a run and nothing a symbolic link in it points at', async () => {
      const run = await createRunDir(cache);
      chmodSync(join(elsewhere, 'run-old', 'keep'), 0o444);
      symlinkSync(elsewhere, join(run, 'link'));
      mkdirSync(join(run, 'opencode-x'));
      writeFileSync(join(run, 'opencode-x', 'opencode'), 'binary');
      chmodSync(join(run, 'opencode-x', 'opencode'), 0o555);
      chmodSync(join(run, 'opencode-x'), 0o555);
      sealRunDir(run);
      expect(readOnly(run)).toBe(true);
      removeRunDir(run);
      expect(existsSync(run)).toBe(false);
      expect(readFileSync(join(elsewhere, 'run-old', 'keep'), 'utf8')).toBe('keep');
      expect(statSync(join(elsewhere, 'run-old', 'keep')).mode & 0o777).toBe(0o444);
    });
  });
});

/**
 * Runs `body` as an ES module in a new Node process, with the functions of opencode.mjs; killed
 * after 30 s, so a hung child does not outlive the test.
 */
function node(body: string): Promise<{ code: number | null; out: string; err: string }> {
  const script = [
    "globalThis.fetch = () => { throw new Error('no network in this test'); };",
    `const { createRunDir, ensureOpencode } = await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});`,
    body,
  ].join('\n');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      timeout: 30_000,
      killSignal: 'SIGKILL',
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

// The Windows sweep of the integration tests names the folder of the binary by its absolute path
// (#466): a relative OPENCODE_CACHE_DIR must not reach it as it is.
describe('cacheDir', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is absolute: a relative OPENCODE_CACHE_DIR from the working directory', () => {
    vi.stubEnv('OPENCODE_CACHE_DIR', join('cache', 'opencode'));
    expect(cacheDir()).toBe(resolve('cache', 'opencode'));
    expect(isAbsolute(cacheDir())).toBe(true);
  });

  it('keeps an absolute OPENCODE_CACHE_DIR, and is .opencode-test/ in the repository without one', () => {
    const absolute = join(tmpdir(), 'opencode-cache');
    vi.stubEnv('OPENCODE_CACHE_DIR', absolute);
    expect(cacheDir()).toBe(resolve(absolute));
    vi.stubEnv('OPENCODE_CACHE_DIR', '');
    expect(cacheDir()).toBe(resolve(import.meta.dirname, '..', '..', '.opencode-test'));
  });
});
