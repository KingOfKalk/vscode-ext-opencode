import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  binaryName,
  ensureOpencode,
  opencodePlatform,
  parseVersions,
  PLATFORMS,
  readVersions,
  recordOf,
  tarballUrl,
} from '../../scripts/opencode.mjs';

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

  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const sri = (data: Buffer) => `sha512-${createHash('sha512').update(data).digest('base64')}`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'opencode-test-'));
    cache = join(dir, 'cache');
    tarball = pack({ 'package/package.json': '{}', 'package/bin/opencode': 'binary' });
    integrity = { [PLATFORM]: sri(tarball) };
    fetched = [];
    vi.spyOn(console, 'log').mockReturnValue(undefined);
    vi.spyOn(console, 'warn').mockReturnValue(undefined);
    vi.stubGlobal('fetch', (url: string) => {
      fetched.push(url);
      return Promise.resolve(new Response(new Uint8Array(tarball)));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true });
  });

  it('downloads, checks and unpacks the binary and records its SHA-256', async () => {
    const binary = await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    expect(binary).toBe(join(cache, name, 'opencode'));
    expect(readFileSync(binary, 'utf8')).toBe('binary');
    expect(readdirSync(join(cache, name)).sort()).toEqual(['opencode', 'opencode.sha256']);
    expect(readFileSync(recordOf(binary), 'utf8')).toBe(`${sha256('binary')}\n`);
    expect(readdirSync(cache).sort()).toEqual([name, `${name}.tgz`]);
    expect(fetched).toEqual([URL]);
  });

  it('reuses a binary with its recorded SHA-256 without the tarball and the network', async () => {
    const binary = await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    rmSync(join(cache, `${name}.tgz`));
    expect(await ensureOpencode(VERSION, cache, { ...TARGET, integrity })).toBe(binary);
    expect(fetched).toEqual([URL]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('unpacks a binary changed by one byte again from the cached tarball, without a download', async () => {
    const binary = await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    writeFileSync(binary, 'binarz');
    expect(await ensureOpencode(VERSION, cache, { ...TARGET, integrity })).toBe(binary);
    expect(readFileSync(binary, 'utf8')).toBe('binary');
    expect(fetched).toEqual([URL]);
    expect(console.warn).toHaveBeenCalledWith(
      `${binary} has the SHA-256 ${sha256('binarz')}, recorded ${sha256('binary')}: unpacking it again from the checked tarball`,
    );
    expect(readdirSync(cache).sort()).toEqual([name, `${name}.tgz`]);
  });

  it('downloads the tarball again for a changed binary whose tarball is gone', async () => {
    const binary = await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    writeFileSync(binary, 'changed');
    rmSync(join(cache, `${name}.tgz`));
    await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    expect(fetched).toEqual([URL, URL]);
    expect(readFileSync(binary, 'utf8')).toBe('binary');
    expect(readFileSync(join(cache, `${name}.tgz`))).toEqual(tarball);
  });

  it('downloads the tarball again for a changed binary and a changed tarball', async () => {
    const binary = await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    writeFileSync(binary, 'changed');
    writeFileSync(join(cache, `${name}.tgz`), 'changed');
    await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    expect(fetched).toEqual([URL, URL]);
    expect(readFileSync(binary, 'utf8')).toBe('binary');
  });

  it('fails for a changed binary if the download has another integrity, and keeps nothing of it', async () => {
    const binary = await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    writeFileSync(binary, 'changed');
    rmSync(join(cache, `${name}.tgz`));
    tarball = pack({ 'package/package.json': '{}', 'package/bin/opencode': 'other' });
    await expect(ensureOpencode(VERSION, cache, { ...TARGET, integrity })).rejects.toThrow(
      `${URL}: integrity is ${sri(tarball)}, expected ${integrity[PLATFORM] ?? ''}`,
    );
    expect(readdirSync(cache)).toEqual([name]);
    // Still refused on the next call: the changed binary is never handed out.
    await expect(ensureOpencode(VERSION, cache, { ...TARGET, integrity })).rejects.toThrow(
      'integrity is',
    );
  });

  it.each([
    ['without a record (a cache of an older version of this script)', undefined],
    ['with a record that is no SHA-256', 'not a hash'],
    ['with an empty record', ''],
  ])('unpacks a binary %s again', async (_name, record) => {
    mkdirSync(join(cache, name), { recursive: true });
    writeFileSync(join(cache, `${name}.tgz`), tarball);
    const binary = join(cache, name, 'opencode');
    writeFileSync(binary, 'cached');
    if (record !== undefined) writeFileSync(recordOf(binary), record);
    expect(await ensureOpencode(VERSION, cache, { ...TARGET, integrity })).toBe(binary);
    expect(readFileSync(binary, 'utf8')).toBe('binary');
    expect(readFileSync(recordOf(binary), 'utf8')).toBe(`${sha256('binary')}\n`);
    expect(fetched).toEqual([]);
  });

  it('unpacks into an existing directory without the binary', async () => {
    mkdirSync(join(cache, name), { recursive: true });
    writeFileSync(join(cache, name, 'leftover'), '');
    const binary = await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    expect(readFileSync(binary, 'utf8')).toBe('binary');
    expect(readFileSync(recordOf(binary), 'utf8')).toBe(`${sha256('binary')}\n`);
  });

  it('checks each of three versions in one cache on its own', async () => {
    const versions = ['2.4.1', '2.4.2', '2.4.3'];
    const binaries: string[] = [];
    for (const version of versions) {
      binaries.push(await ensureOpencode(version, cache, { ...TARGET, integrity }));
    }
    expect(fetched).toEqual(versions.map((version) => tarballUrl(version, PLATFORM)));
    writeFileSync(binaries[1]!, 'changed');
    for (const version of versions) await ensureOpencode(version, cache, { ...TARGET, integrity });
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(binaries[1]!));
    for (const binary of binaries) expect(readFileSync(binary, 'utf8')).toBe('binary');
    expect(fetched).toHaveLength(3);
  });
  it.each([
    ['an empty cache', false],
    ['a changed binary', true],
  ])('leaves one complete binary when five parallel jobs share %s', async (_name, changed) => {
    const binary = join(cache, name, 'opencode');
    if (changed) {
      await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
      writeFileSync(binary, 'changed');
    }
    const results = await Promise.all(
      Array.from({ length: 5 }, () => ensureOpencode(VERSION, cache, { ...TARGET, integrity })),
    );
    expect(new Set(results)).toEqual(new Set([binary]));
    expect(readFileSync(binary, 'utf8')).toBe('binary');
    expect(readFileSync(recordOf(binary), 'utf8')).toBe(`${sha256('binary')}\n`);
    // No temporary directory or partial download is left.
    expect(readdirSync(cache).sort()).toEqual([name, `${name}.tgz`]);
    expect(readdirSync(join(cache, name)).sort()).toEqual(['opencode', 'opencode.sha256']);
  });

  it.each([
    ['an empty directory', false],
    ['a changed binary', true],
  ])(
    'leaves one complete binary when four processes unpack the cached tarball into %s at once',
    async (_name, changed) => {
      mkdirSync(join(cache, name), { recursive: true });
      writeFileSync(join(cache, `${name}.tgz`), tarball);
      const binary = join(cache, name, 'opencode');
      if (changed) writeFileSync(binary, 'changed');
      // Separate processes, as parallel CI jobs on one cache; without a network.
      const script = [
        "globalThis.fetch = () => { throw new Error('no network in this test'); };",
        `const { ensureOpencode } = await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});`,
        `const options = ${JSON.stringify({ ...TARGET, integrity })};`,
        `console.log(await ensureOpencode(${JSON.stringify(VERSION)}, ${JSON.stringify(cache)}, options));`,
      ].join('\n');
      const runs = await Promise.all(
        Array.from(
          { length: 4 },
          () =>
            new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
              const child = spawn(process.execPath, ['--input-type=module', '-e', script]);
              let out = '';
              child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
              let err = '';
              child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
              child.on('close', (code) => resolve({ code, out, err }));
            }),
        ),
      );
      for (const run of runs) {
        expect(run.code, run.out + run.err).toBe(0);
        expect(run.out.trim().split('\n').at(-1)).toBe(binary);
      }
      expect(readFileSync(binary, 'utf8')).toBe('binary');
      expect(readFileSync(recordOf(binary), 'utf8')).toBe(`${sha256('binary')}\n`);
      expect(readdirSync(cache).sort()).toEqual([name, `${name}.tgz`]);
      expect(readdirSync(join(cache, name)).sort()).toEqual(['opencode', 'opencode.sha256']);
    },
  );

  it('unpacks a cached tarball with the pinned integrity without a download', async () => {
    mkdirSync(cache);
    writeFileSync(join(cache, `${name}.tgz`), tarball);
    await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    expect(fetched).toEqual([]);
    expect(readFileSync(join(cache, name, 'opencode'), 'utf8')).toBe('binary');
  });

  it('downloads again if the cached tarball has another integrity', async () => {
    mkdirSync(cache);
    writeFileSync(join(cache, `${name}.tgz`), 'changed');
    await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    expect(fetched).toEqual([URL]);
    expect(readFileSync(join(cache, `${name}.tgz`))).toEqual(tarball);
  });

  it('refuses a download with another integrity and keeps nothing of it', async () => {
    await expect(
      ensureOpencode(VERSION, cache, { ...TARGET, integrity: { [PLATFORM]: SRI } }),
    ).rejects.toThrow(`${URL}: integrity is ${sri(tarball)}, expected ${SRI}`);
    expect(readdirSync(cache)).toEqual([]);
  });

  it('fails loudly if the package has no package/bin/opencode', async () => {
    tarball = pack({ 'package/package.json': '{}', 'package/bin/other': 'binary' });
    await expect(
      ensureOpencode(VERSION, cache, { ...TARGET, integrity: { [PLATFORM]: sri(tarball) } }),
    ).rejects.toThrow('expected the binary at package/bin/opencode');
    expect(existsSync(join(cache, name))).toBe(false);
    expect(readdirSync(cache)).toEqual([`${name}.tgz`]);
  });

  it('fails on an HTTP error without retrying below 500', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response('no', { status: 404 })));
    vi.stubGlobal('fetch', fetch);
    await expect(ensureOpencode(VERSION, cache, { ...TARGET, integrity })).rejects.toThrow(
      `GET ${URL}: HTTP 404`,
    );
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
    await ensureOpencode(VERSION, cache, { ...TARGET, integrity });
    expect(calls).toBe(2);
  });

  it('refuses a platform without a pinned integrity', async () => {
    await expect(
      ensureOpencode(VERSION, cache, { platform: 'linux', arch: 'arm64', integrity }),
    ).rejects.toThrow(`no integrity of OpenCode ${VERSION} for linux-arm64`);
    expect(fetched).toEqual([]);
  });

  it('refuses a version that is not in opencode-versions.json', async () => {
    await expect(ensureOpencode('9.9.9', cache, TARGET)).rejects.toThrow(
      'OpenCode 9.9.9 is not in opencode-versions.json',
    );
    expect(fetched).toEqual([]);
  });

  it('refuses a platform without a binary', async () => {
    await expect(
      ensureOpencode(VERSION, cache, { platform: 'darwin', arch: 'x64', integrity }),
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
    });
    expect(binary).toBe(join(cache, `opencode-${VERSION}-${windows}`, 'opencode.exe'));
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
      }),
    ).rejects.toThrow('expected the binary at package/bin/opencode.exe');
  });

  it('unpacks into a cache directory with spaces and non-ASCII characters', async () => {
    const odd = join(dir, 'Cache mit Ümläut 日本');
    const binary = await ensureOpencode(VERSION, odd, { ...TARGET, integrity });
    expect(readFileSync(binary, 'utf8')).toBe('binary');
  });

  it('takes the integrity of opencode-versions.json by default', async () => {
    // The fake tarball cannot have the real integrity: the default is checked, and refused.
    await expect(ensureOpencode(VERSION, cache, TARGET)).rejects.toThrow(
      readVersions().tested[0]?.integrity[PLATFORM] ?? 'missing',
    );
  });
});
