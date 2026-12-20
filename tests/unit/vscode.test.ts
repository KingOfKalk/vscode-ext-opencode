import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  compareVersions,
  describeFailure,
  ensureVscode,
  minimumVersion,
  resolveCommonVersion,
  resolveVersion,
  parseUpdate,
  updatePlatform,
} from '../../scripts/vscode.mjs';
import { parseTarget } from '../../scripts/vscode-version.mjs';

const VERSION = '1.95.0';
const URL = 'https://example.com/code.tar.gz';
const PLATFORM = 'linux-x64';
// The platform is injected: the tests must run off Linux, too, and never wait for a real retry delay.
const TARGET = { platform: 'linux', arch: 'x64', retryDelayMs: 0 };

describe('minimumVersion', () => {
  it('takes the version of a caret range', () => {
    expect(minimumVersion('^1.95.0')).toBe('1.95.0');
  });

  it.each(['1.95.0', '>=1.95.0', '^1.95', '*', '^1.95.0-insider', '^1.95.0 || ^2.0.0'])(
    'refuses %s',
    (range) => {
      expect(() => minimumVersion(range)).toThrow('expected ^X.Y.Z');
    },
  );

  it('reads the version in package.json', () => {
    const manifest = JSON.parse(
      readFileSync(new globalThis.URL('../../package.json', import.meta.url), 'utf8'),
    ) as { engines: { vscode: string } };
    expect(minimumVersion(manifest.engines.vscode)).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('updatePlatform', () => {
  it.each([
    ['linux', 'x64', 'linux-x64'],
    ['linux', 'arm64', 'linux-arm64'],
    // The zip builds of Windows and macOS (SPEC-DIST-05), not the installers.
    ['win32', 'x64', 'win32-x64-archive'],
    ['win32', 'arm64', 'win32-arm64-archive'],
    ['darwin', 'arm64', 'darwin-arm64'],
    ['darwin', 'x64', 'darwin'],
  ])('knows %s-%s', (platform, arch, expected) => {
    expect(updatePlatform(platform, arch)).toBe(expected);
  });

  it.each([
    ['linux', 'arm'],
    ['freebsd', 'x64'],
    ['win32', 'ia32'],
  ])('refuses %s-%s', (platform, arch) => {
    expect(() => updatePlatform(platform, arch)).toThrow(`${platform}-${arch}`);
  });
});

describe('resolveVersion', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('takes the minimum from engines.vscode without the network', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await resolveVersion('min', '^1.95.0', TARGET)).toBe('1.95.0');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('takes an exact version as it is', async () => {
    expect(await resolveVersion('1.99.3', '^1.95.0', TARGET)).toBe('1.99.3');
  });

  it('asks the update service for the latest stable version', async () => {
    const fetch = vi.fn(() => Promise.resolve(Response.json({ productVersion: '1.148.0' })));
    vi.stubGlobal('fetch', fetch);
    expect(await resolveVersion('stable', '^1.95.0', TARGET)).toBe('1.148.0');
    expect(fetch).toHaveBeenCalledWith(
      `https://update.code.visualstudio.com/api/update/${PLATFORM}/stable/latest`,
      expect.anything(),
    );
  });

  it.each([{}, { productVersion: 1 }, { productVersion: '1.148' }, { productVersion: 'insider' }])(
    'refuses the answer %j',
    async (answer) => {
      vi.stubGlobal('fetch', () => Promise.resolve(Response.json(answer)));
      await expect(resolveVersion('stable', '^1.95.0', TARGET)).rejects.toThrow(
        'no latest stable version',
      );
    },
  );

  it('refuses an unknown selector', async () => {
    await expect(resolveVersion('latest', '^1.95.0', TARGET)).rejects.toThrow(
      'min, stable or X.Y.Z',
    );
  });
});

describe('parseUpdate', () => {
  const answer = { url: URL, sha256hash: 'a'.repeat(64), productVersion: VERSION };

  it('returns the download and its SHA-256', () => {
    expect(parseUpdate(answer, VERSION)).toEqual({ url: URL, sha256: 'a'.repeat(64) });
  });

  it.each([
    ['another version', { ...answer, productVersion: '1.147.0' }],
    ['a download without https', { ...answer, url: 'http://example.com/code.tar.gz' }],
    ['no download', { ...answer, url: undefined }],
    ['no SHA-256', { ...answer, sha256hash: undefined }],
    ['a short SHA-256', { ...answer, sha256hash: 'abc' }],
    ['nothing', null],
  ])('refuses %s', (_name, bad) => {
    expect(() => parseUpdate(bad, VERSION)).toThrow();
  });
});

describe('ensureVscode', () => {
  let dir: string;
  let cache: string;
  let archive: Buffer;
  let fetched: string[];
  const name = `vscode-${VERSION}-${PLATFORM}`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vscode-test-'));
    cache = join(dir, 'cache');
    mkdirSync(join(dir, 'VSCode-linux'));
    writeFileSync(join(dir, 'VSCode-linux', 'code'), 'binary');
    const tar = spawnSync('tar', ['-czf', join(dir, 'code.tar.gz'), '-C', dir, 'VSCode-linux']);
    expect(tar.status).toBe(0);
    archive = readFileSync(join(dir, 'code.tar.gz'));
    fetched = [];
    vi.spyOn(console, 'log').mockReturnValue(undefined);
    vi.spyOn(console, 'warn').mockReturnValue(undefined);
    serve(createHash('sha256').update(archive).digest('hex'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true });
  });

  function serve(sha256hash: string) {
    vi.stubGlobal('fetch', (url: string) => {
      fetched.push(url);
      return Promise.resolve(
        url === URL
          ? new Response(new Uint8Array(archive))
          : Response.json({ url: URL, sha256hash, productVersion: VERSION }),
      );
    });
  }

  it('downloads, checks and unpacks', async () => {
    expect(await ensureVscode(VERSION, cache, TARGET)).toBe(join(cache, name));
    expect(readFileSync(join(cache, name, 'code'), 'utf8')).toBe('binary');
    expect(readdirSync(cache).sort()).toEqual([name, `${name}.tar.gz`]);
    expect(fetched).toEqual([
      `https://update.code.visualstudio.com/api/versions/${VERSION}/${PLATFORM}/stable`,
      URL,
    ]);
  });

  it('uses the unpacked directory without the network', async () => {
    mkdirSync(join(cache, name), { recursive: true });
    expect(await ensureVscode(VERSION, cache, TARGET)).toBe(join(cache, name));
    expect(fetched).toEqual([]);
  });

  it('unpacks a cached archive with the right SHA-256 without a download', async () => {
    mkdirSync(cache);
    writeFileSync(join(cache, `${name}.tar.gz`), archive);
    await ensureVscode(VERSION, cache, TARGET);
    expect(fetched).not.toContain(URL);
    expect(readFileSync(join(cache, name, 'code'), 'utf8')).toBe('binary');
  });

  it('downloads again if the cached archive has another SHA-256', async () => {
    mkdirSync(cache);
    writeFileSync(join(cache, `${name}.tar.gz`), 'changed');
    await ensureVscode(VERSION, cache, TARGET);
    expect(fetched).toContain(URL);
    expect(readFileSync(join(cache, `${name}.tar.gz`))).toEqual(archive);
  });

  it('refuses a download with another SHA-256 and keeps nothing of it', async () => {
    serve('0'.repeat(64));
    await expect(ensureVscode(VERSION, cache, TARGET)).rejects.toThrow('SHA-256');
    expect(readdirSync(cache)).toEqual([]);
  });

  it('fails on an HTTP error', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('no', { status: 404 })));
    await expect(ensureVscode(VERSION, cache, TARGET)).rejects.toThrow('HTTP 404');
  });

  it('does not retry an HTTP error below 500', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response('no', { status: 404 })));
    vi.stubGlobal('fetch', fetch);
    await expect(ensureVscode(VERSION, cache, TARGET)).rejects.toThrow('HTTP 404');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses a platform without a download', async () => {
    await expect(
      ensureVscode(VERSION, cache, { platform: 'freebsd', arch: 'x64' }),
    ).rejects.toThrow('freebsd-x64');
    expect(fetched).toEqual([]);
  });

  describe('with a flaky network', () => {
    const refused = () =>
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
          code: 'ECONNREFUSED',
        }),
      });

    /** The first calls fail the way `failures` says, then the normal answers follow. */
    function flaky(failures: (() => Promise<Response>)[]) {
      const normal = globalThis.fetch;
      const fetch = vi.fn((url: string) => {
        const failure = failures.shift();
        return failure ? failure() : normal(url);
      });
      vi.stubGlobal('fetch', fetch);
      return fetch;
    }

    it('tries a network error again, twice at most', async () => {
      const fetch = flaky([() => Promise.reject(refused()), () => Promise.reject(refused())]);
      expect(await ensureVscode(VERSION, cache, TARGET)).toBe(join(cache, name));
      expect(fetch).toHaveBeenCalledTimes(4);
    });

    it('tries a 5xx answer again', async () => {
      const fetch = flaky([() => Promise.resolve(new Response('busy', { status: 503 }))]);
      await ensureVscode(VERSION, cache, TARGET);
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('gives up after the third failure and names the URL and the cause', async () => {
      const fetch = flaky([
        () => Promise.reject(refused()),
        () => Promise.reject(refused()),
        () => Promise.reject(refused()),
      ]);
      const error = await ensureVscode(VERSION, cache, TARGET).catch((caught: unknown) => caught);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(
        `GET https://update.code.visualstudio.com/api/versions/${VERSION}/${PLATFORM}/stable failed`,
      );
      expect(describeFailure(error)).toContain('ECONNREFUSED');
      expect(describeFailure(error)).toContain('connect ECONNREFUSED 127.0.0.1:443');
    });

    it('gives up after the third 5xx answer', async () => {
      const fetch = vi.fn(() => Promise.resolve(new Response('busy', { status: 502 })));
      vi.stubGlobal('fetch', fetch);
      await expect(ensureVscode(VERSION, cache, TARGET)).rejects.toThrow('HTTP 502');
      expect(fetch).toHaveBeenCalledTimes(3);
    });
  });
});

describe('describeFailure', () => {
  it('gives the message of a plain error', () => {
    expect(describeFailure(new Error('broken'))).toBe('broken');
  });

  it('follows the causes and shows their codes', () => {
    const inner = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    const outer = new Error('GET https://x.example: fetch failed', { cause: inner });
    expect(describeFailure(outer)).toBe(
      'GET https://x.example: fetch failed\ncaused by: ECONNREFUSED: refused',
    );
  });

  it('copes with a cause without message and with values that are no errors', () => {
    const aggregate = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' });
    expect(describeFailure(new Error('a', { cause: aggregate }))).toBe(
      'a\ncaused by: ECONNREFUSED',
    );
    expect(describeFailure('text')).toBe('text');
    expect(describeFailure(new Error('a', { cause: 'why' }))).toBe('a\ncaused by: why');
  });
});

// One VS Code version for all systems of a CI run (#455).
describe('compareVersions', () => {
  it('orders by the numbers, not the text', () => {
    expect(['1.100.0', '1.99.3', '1.99.10', '2.0.0', '1.99.3'].sort(compareVersions)).toEqual([
      '1.99.3',
      '1.99.3',
      '1.99.10',
      '1.100.0',
      '2.0.0',
    ]);
  });
});

describe('resolveCommonVersion', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** The update service, with the latest stable release per platform of the URL. */
  function service(latest: Record<string, string>) {
    const fetch = vi.fn((url: string) => {
      const platform = /\/api\/update\/([^/]+)\/stable\/latest$/.exec(url)?.[1] ?? '';
      return Promise.resolve(Response.json({ productVersion: latest[platform] }));
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }
  const ALL = [
    { platform: 'linux', arch: 'x64' },
    { platform: 'win32', arch: 'x64' },
    { platform: 'darwin', arch: 'arm64' },
  ];

  it('one platform: its latest stable release', async () => {
    service({ 'linux-x64': '1.148.0' });
    expect(await resolveCommonVersion('stable', '^1.95.0', ALL.slice(0, 1), 0)).toEqual({
      version: '1.148.0',
      latest: { 'linux-x64': '1.148.0' },
    });
  });

  it('several platforms with the same release: that one, asked once per platform', async () => {
    const fetch = service({
      'linux-x64': '1.148.0',
      'win32-x64-archive': '1.148.0',
      'darwin-arm64': '1.148.0',
    });
    expect((await resolveCommonVersion('stable', '^1.95.0', ALL, 0)).version).toBe('1.148.0');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('during a rollout: the lowest of the latest releases, which every platform has', async () => {
    service({ 'linux-x64': '1.149.0', 'win32-x64-archive': '1.148.2', 'darwin-arm64': '1.150.0' });
    expect(await resolveCommonVersion('stable', '^1.95.0', ALL, 0)).toEqual({
      version: '1.148.2',
      latest: { 'linux-x64': '1.149.0', 'win32-x64': '1.148.2', 'darwin-arm64': '1.150.0' },
    });
  });

  it('min and X.Y.Z are the same everywhere and need no network', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await resolveCommonVersion('min', '^1.95.0', ALL, 0)).toEqual({
      version: '1.95.0',
      latest: {},
    });
    expect((await resolveCommonVersion('1.99.3', '^1.95.0', ALL, 0)).version).toBe('1.99.3');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses no platform, an unknown one and a bad answer', async () => {
    await expect(resolveCommonVersion('stable', '^1.95.0', [], 0)).rejects.toThrow('no platform');
    await expect(
      resolveCommonVersion('min', '^1.95.0', [{ platform: 'freebsd', arch: 'x64' }], 0),
    ).rejects.toThrow('freebsd-x64');
    service({ 'linux-x64': '1.148.0', 'win32-x64-archive': 'insider', 'darwin-arm64': '1.148.0' });
    await expect(resolveCommonVersion('stable', '^1.95.0', ALL, 0)).rejects.toThrow(
      'no latest stable version',
    );
  });

  // Fail closed (#466): without the answer of every platform there is no common version.
  it('fails on a network failure, after its retries', async () => {
    const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
    const fetch = vi.fn(() => Promise.reject(new TypeError('fetch failed')));
    vi.stubGlobal('fetch', fetch);
    await expect(resolveCommonVersion('stable', '^1.95.0', ALL, 0)).rejects.toThrow(
      /^GET https:\/\/\S+\/api\/update\/linux-x64\/stable\/latest failed$/,
    );
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('fails on a 404 for one platform, without a retry', async () => {
    const fetch = vi.fn((url: string) =>
      Promise.resolve(
        url.includes('/darwin-arm64/')
          ? new Response('not found', { status: 404 })
          : Response.json({ productVersion: '1.148.0' }),
      ),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(resolveCommonVersion('stable', '^1.95.0', ALL, 0)).rejects.toThrow(
      /\/api\/update\/darwin-arm64\/stable\/latest: HTTP 404$/,
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('parseTarget', () => {
  it('reads <platform>-<arch>', () => {
    expect(parseTarget('win32-x64')).toEqual({ platform: 'win32', arch: 'x64' });
    expect(parseTarget('darwin-arm64')).toEqual({ platform: 'darwin', arch: 'arm64' });
  });

  it.each(['', 'linux', 'linux-x64-extra', 'Linux-X64', ' linux-x64'])('refuses %j', (text) => {
    expect(() => parseTarget(text)).toThrow('<platform>-<arch>');
  });
});
