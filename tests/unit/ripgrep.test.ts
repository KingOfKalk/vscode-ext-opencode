import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunDir, removeRunDir } from '../../scripts/opencode.mjs';
import {
  ensureRipgrep,
  ensureRipgrepTarball,
  RIPGREP,
  ripgrepUrl,
} from '../../scripts/ripgrep.mjs';

const TARGET = 'x86_64-unknown-linux-musl';
const URL = `https://github.com/BurntSushi/ripgrep/releases/download/9.9.9/ripgrep-9.9.9-${TARGET}.tar.gz`;

describe('RIPGREP', () => {
  it('pins one version and a SHA-256 for Linux x64 and arm64 only, the static musl builds', () => {
    expect(RIPGREP.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Object.keys(RIPGREP.assets).sort()).toEqual(['linux-arm64', 'linux-x64']);
    for (const { target, sha256 } of Object.values(RIPGREP.assets)) {
      expect(target).toMatch(/-unknown-linux-musl$/);
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('points at the release asset on GitHub', () => {
    expect(ripgrepUrl('9.9.9', TARGET)).toBe(URL);
  });
});

describe('ensureRipgrep', () => {
  let dir: string;
  let cache: string;
  let run: string;
  let tarball: Buffer;
  let fetched: string[];

  /** A tarball like the release asset: the folder `ripgrep-<version>-<target>/` with `rg`. */
  function pack(files: Record<string, string>): Buffer {
    const source = join(dir, 'source');
    rmSync(source, { recursive: true, force: true });
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(source, path, '..'), { recursive: true });
      writeFileSync(join(source, path), content);
      chmodSync(join(source, path), 0o755);
    }
    const tar = spawnSync('tar', [
      '-czf',
      join(dir, 'rg.tgz'),
      '-C',
      source,
      ...readdirSync(source),
    ]);
    expect(tar.status).toBe(0);
    return readFileSync(join(dir, 'rg.tgz'));
  }

  const folder = `ripgrep-9.9.9-${TARGET}`;
  const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const pins = () => ({
    version: '9.9.9',
    assets: { 'linux-x64': { target: TARGET, sha256: sha256(tarball) } },
  });
  const options = () => ({ platform: 'linux', arch: 'x64', retryDelayMs: 0, pins: pins() });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ripgrep-test-'));
    cache = join(dir, 'cache');
    run = await createRunDir(cache);
    tarball = pack({ [`${folder}/rg`]: 'rg', [`${folder}/README.md`]: 'readme' });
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

  it('downloads and checks the asset into the cache (as .tgz) and unpacks only rg into the run directory', async () => {
    const found = await ensureRipgrep(cache, run, options());
    expect(found).toBe(join(run, 'ripgrep'));
    expect(readdirSync(found)).toEqual(['rg']);
    expect(readFileSync(join(found, 'rg'), 'utf8')).toBe('rg');
    expect(readdirSync(cache).sort()).toEqual([`${folder}.tgz`, 'runs']);
    expect(fetched).toEqual([URL]);
    // Read-only for the run (#404).
    expect(statSync(join(found, 'rg')).mode & 0o222).toBe(0);
    expect(statSync(found).mode & 0o222).toBe(0);
  });

  it('ensureRipgrepTarball (the download step of CI) downloads and checks the asset into a new cache and unpacks nothing', async () => {
    const fresh = join(dir, 'fresh');
    expect(await ensureRipgrepTarball(fresh, options())).toBe(join(fresh, `${folder}.tgz`));
    expect(readdirSync(fresh)).toEqual([`${folder}.tgz`]);
    expect(readFileSync(join(fresh, `${folder}.tgz`))).toEqual(tarball);
    // Checked again, not downloaded again.
    await ensureRipgrepTarball(fresh, options());
    expect(fetched).toEqual([URL]);
  });

  it('checks the cached asset in the next run and unpacks it again without a download', async () => {
    const first = await ensureRipgrep(cache, run, options());
    // Read-only does not stop its owner, who can write to the cache.
    chmodSync(join(first, 'rg'), 0o755);
    writeFileSync(join(first, 'rg'), 'changed');
    run = await createRunDir(cache);
    const second = await ensureRipgrep(cache, run, options());
    expect(readFileSync(join(second, 'rg'), 'utf8')).toBe('rg');
    expect(fetched).toEqual([URL]);
  });

  it('downloads a cached asset with another SHA-256 again', async () => {
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, `${folder}.tgz`), 'changed');
    await ensureRipgrep(cache, run, options());
    expect(fetched).toEqual([URL]);
    expect(readFileSync(join(cache, `${folder}.tgz`))).toEqual(tarball);
  });

  it('refuses a download with another SHA-256 and keeps nothing of it', async () => {
    const expected = 'a'.repeat(64);
    await expect(
      ensureRipgrep(cache, run, {
        ...options(),
        pins: { version: '9.9.9', assets: { 'linux-x64': { target: TARGET, sha256: expected } } },
      }),
    ).rejects.toThrow(`${URL}: digest is ${sha256(tarball)}, expected ${expected}`);
    expect(readdirSync(cache)).toEqual(['runs']);
    expect(readdirSync(run)).toEqual([]);
  });

  it('fails loudly if the asset has no rg', async () => {
    tarball = pack({ [`${folder}/README.md`]: 'readme' });
    await expect(ensureRipgrep(cache, run, options())).rejects.toThrow(`expected ${folder}/rg`);
    expect(readdirSync(run)).toEqual([]);
  });

  it.each([
    ['darwin', 'arm64'],
    ['win32', 'x64'],
    ['linux', 'arm'],
  ])('refuses %s-%s, which has no pinned ripgrep, before any download', async (platform, arch) => {
    await expect(ensureRipgrep(cache, run, { platform, arch, retryDelayMs: 0 })).rejects.toThrow(
      `no pinned ripgrep for ${platform}-${arch}, only for linux-x64, linux-arm64`,
    );
    expect(fetched).toEqual([]);
  });

  it('takes the pins of RIPGREP by default', async () => {
    // The fake asset cannot have the real SHA-256: the default is checked, and refused.
    await expect(
      ensureRipgrep(cache, run, { platform: 'linux', arch: 'x64', retryDelayMs: 0 }),
    ).rejects.toThrow(RIPGREP.assets['linux-x64'].sha256);
  });
});
