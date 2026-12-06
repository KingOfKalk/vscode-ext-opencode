// SPEC-INST-15: on Windows a working directory past MAX_PATH makes the spawn fail with `ENOENT`
// (issue #124). The platform and `spawn` are mocked; the lifecycle test runs the real case on
// Windows. Lengths: 0 (no workspace path, not applicable), 1, 258 (the longest that starts), 259
// (the first that does not), 260 (MAX_PATH), 261, 400 (the lifecycle case) and 5000 (very large).
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { failureMessage } from '../../src/instance/messages';
import {
  cwdTooLongForWindows,
  spawnInstance,
  StartError,
  type StartFailure,
  WINDOWS_MAX_CWD,
  WINDOWS_MAX_PATH,
} from '../../src/instance/process';
import { format } from './l10n-format';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

/** A child process whose spawn failed with `code`, as Node reports it. */
function failedChild(code: string, message: string): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
  });
  setImmediate(() => {
    child.emit('error', Object.assign(new Error(message), { code }));
    child.stdout.destroy(new Error('read ENOTCONN'));
    child.stderr.destroy(new Error('read ENOTCONN'));
  });
  return child as unknown as ChildProcess;
}

/** A Windows-looking path of exactly `length` characters. */
function windowsPath(length: number): string {
  const head = 'C:\\';
  if (length <= head.length) return 'C'.repeat(length);
  return head + 'a'.repeat(length - head.length);
}

async function start(
  cwd: string,
  platform: NodeJS.Platform,
  error = { code: 'ENOENT', message: 'spawn C:\\opencode\\opencode.exe ENOENT' },
): Promise<StartFailure> {
  vi.mocked(spawn).mockImplementation(() => failedChild(error.code, error.message));
  try {
    await spawnInstance({
      binary: { path: 'C:\\opencode\\opencode.exe', shell: false },
      cwd,
      db: 'C:\\storage\\opencode\\opencode.db',
      env: {},
      logLevel: 'INFO',
      platform,
    });
  } catch (thrown) {
    if (thrown instanceof StartError) return thrown.failure;
    throw thrown;
  }
  throw new Error('started');
}

afterEach(() => {
  vi.mocked(spawn).mockReset();
});

describe('cwdTooLongForWindows', () => {
  it('names the limit: MAX_PATH is 260; the backslash and the null leave 258 characters', () => {
    expect(WINDOWS_MAX_PATH).toBe(260);
    expect(WINDOWS_MAX_CWD).toBe(258);
  });

  it.each([
    [0, false],
    [1, false],
    [257, false],
    [258, false],
    [259, true],
    [260, true],
    [261, true],
    [400, true],
    [5000, true],
  ])('a path of %i characters on Windows: %s', (length, tooLong) => {
    expect(cwdTooLongForWindows(windowsPath(length), 'win32')).toBe(tooLong);
  });

  it.each(['linux', 'darwin'] as const)('is never too long on %s', (platform) => {
    expect(cwdTooLongForWindows(windowsPath(400), platform)).toBe(false);
    expect(cwdTooLongForWindows(windowsPath(5000), platform)).toBe(false);
  });

  it('counts UTF-16 code units, as Windows does: 130 emoji are 260', () => {
    const emoji = '😀'.repeat(130);
    expect([...emoji]).toHaveLength(130);
    expect(cwdTooLongForWindows(emoji, 'win32')).toBe(true);
    expect(cwdTooLongForWindows('😀'.repeat(129), 'win32')).toBe(false);
  });
});

describe('spawnInstance: a working directory past MAX_PATH (Windows, SPEC-INST-15)', () => {
  it.each([260, 261, 400, 5000])(
    'a path of %i characters with ENOENT fails as pathTooLong with its length and the limit',
    async (length) => {
      expect(await start(windowsPath(length), 'win32')).toEqual({
        kind: 'pathTooLong',
        length,
        limit: 258,
      });
    },
  );

  it.each([1, 20, 258])(
    'a path of %i characters with ENOENT stays spawnFailed with the text of Node',
    async (length) => {
      expect(await start(windowsPath(length), 'win32')).toEqual({
        kind: 'spawnFailed',
        detail: 'spawn C:\\opencode\\opencode.exe ENOENT',
      });
    },
  );

  it('a long path with another error (EACCES) stays spawnFailed', async () => {
    expect(
      await start(windowsPath(400), 'win32', {
        code: 'EACCES',
        message: 'spawn C:\\opencode\\opencode.exe EACCES',
      }),
    ).toEqual({ kind: 'spawnFailed', detail: 'spawn C:\\opencode\\opencode.exe EACCES' });
  });

  it.each(['linux', 'darwin'] as const)(
    'a path of 400 characters with ENOENT stays spawnFailed on %s',
    async (platform) => {
      expect(await start(windowsPath(400), platform)).toMatchObject({ kind: 'spawnFailed' });
    },
  );

  it('a spawn that throws ENOENT at once is classified the same way', async () => {
    vi.mocked(spawn).mockImplementation(() => {
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    });
    const error = await spawnInstance({
      binary: { path: 'C:\\opencode\\opencode.exe', shell: false },
      cwd: windowsPath(400),
      db: 'C:\\storage\\opencode.db',
      env: {},
      logLevel: 'INFO',
      platform: 'win32',
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(StartError);
    expect((error as StartError).failure).toEqual({ kind: 'pathTooLong', length: 400, limit: 258 });
  });
});

describe('failureMessage: pathTooLong', () => {
  it.each([260, 400, 5000])('names the length %i and the limit', (length) => {
    expect(failureMessage({ kind: 'pathTooLong', length, limit: 258 }, format)).toBe(
      `The workspace path is ${String(length)} characters long, but Windows starts OpenCode in a folder of at most 258 characters (MAX_PATH). Move the workspace to a shorter path.`,
    );
  });
});
