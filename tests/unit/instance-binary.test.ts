// SPEC-INST-01: finding the binary and checking its version, against a fake `opencode`.
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkBinary, resolveBinary } from '../../src/instance/binary';
import { failureMessage } from '../../src/instance/messages';
import { format } from './l10n-format';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-opencode.mjs');
const dir = mkdtempSync(join(tmpdir(), 'opencode-binary-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A directory with an executable `opencode` (the fake), for PATH. */
function binDir(name: string): string {
  const bin = join(dir, name);
  mkdirSync(bin);
  copyFileSync(FAKE, join(bin, 'opencode'));
  chmodSync(join(bin, 'opencode'), 0o755);
  return bin;
}

const check = (env: Record<string, string>, configured = FAKE, timeoutMs?: number) =>
  checkBinary({
    configured,
    envPath: process.env.PATH,
    env: { ...process.env, ...env },
    timeoutMs,
    minimum: '2.4.1',
    tested: '>=2.4.1 <2.5.0',
  });

describe('resolveBinary', () => {
  it('takes `opencode` from PATH, in PATH order', () => {
    const first = binDir('first');
    const second = binDir('second');
    expect(resolveBinary({ configured: '', envPath: `${first}:${second}` })).toEqual({
      path: join(first, 'opencode'),
      shell: false,
    });
  });

  it('skips files that are not executable and relative PATH entries', () => {
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    writeFileSync(join(plain, 'opencode'), '');
    const bin = binDir('after-plain');
    expect(resolveBinary({ configured: '', envPath: `.:${plain}:${bin}` })?.path).toBe(
      join(bin, 'opencode'),
    );
  });

  it('uses a configured path as is and does not search PATH for it', () => {
    const bin = binDir('configured');
    expect(resolveBinary({ configured: join(bin, 'opencode'), envPath: '' })?.path).toBe(
      join(bin, 'opencode'),
    );
    expect(resolveBinary({ configured: join(bin, 'missing'), envPath: bin })).toBeUndefined();
  });

  it('searches PATH for a configured bare name', () => {
    const bin = binDir('named');
    expect(resolveBinary({ configured: 'opencode', envPath: bin })?.path).toBe(
      join(bin, 'opencode'),
    );
  });

  it('is undefined without opencode on PATH and without a setting', () => {
    expect(resolveBinary({ configured: '', envPath: dir })).toBeUndefined();
    expect(resolveBinary({ configured: '', envPath: undefined })).toBeUndefined();
  });
});

describe('checkBinary', () => {
  it('reports the version of a supported binary', async () => {
    expect(await check({ FAKE_VERSION: '2.4.3' })).toEqual({
      ok: true,
      path: FAKE,
      shell: false,
      version: '2.4.3',
      verdict: 'supported',
    });
  });

  it('SPEC-INST-01 AC-2: 2.3.2 fails, naming 2.3.2 and the minimum 2.4.1', async () => {
    const outcome = await check({ FAKE_VERSION: '2.3.2' });
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: 'tooOld', path: FAKE, version: '2.3.2', minimum: '2.4.1' },
    });
    if (outcome.ok) return;
    expect(failureMessage(outcome.failure, format)).toBe(
      'OpenCode 2.3.2 is older than the supported minimum 2.4.1.',
    );
  });

  it('SPEC-INST-01 AC-3: 2.5.0 passes as newer than the tested range', async () => {
    expect(await check({ FAKE_VERSION: '2.5.0' })).toMatchObject({
      ok: true,
      version: '2.5.0',
      verdict: 'newer',
    });
  });

  it('fails when the binary is missing', async () => {
    expect(await check({}, join(dir, 'nowhere', 'opencode'))).toEqual({
      ok: false,
      failure: { kind: 'notFound', configured: join(dir, 'nowhere', 'opencode') },
    });
  });

  it('gives --version 10 s by default and kills it after the timeout', async () => {
    const started = Date.now();
    expect(await check({ FAKE_VERSION_MODE: 'hang' }, FAKE, 300)).toEqual({
      ok: false,
      failure: { kind: 'versionTimeout', path: FAKE },
    });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('rejects a Windows .cmd path with % or " that the shell would interpret', async () => {
    const odd = join(dir, 'odd%dir');
    mkdirSync(odd);
    writeFileSync(join(odd, 'opencode.cmd'), '');
    expect(await checkBinary({ configured: '', envPath: odd, env: {}, platform: 'win32' })).toEqual(
      { ok: false, failure: { kind: 'unsafePath', path: join(odd, 'opencode.cmd') } },
    );
  });

  it('fails on output without a version and on a failing --version', async () => {
    expect(await check({ FAKE_VERSION_MODE: 'garbage' })).toEqual({
      ok: false,
      failure: { kind: 'versionUnreadable', path: FAKE, output: 'opencode development build' },
    });
    expect(await check({ FAKE_VERSION_MODE: 'fail' })).toEqual({
      ok: false,
      failure: { kind: 'versionFailed', path: FAKE, detail: 'cannot run here' },
    });
  });
});
