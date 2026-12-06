// SPEC-INST-01: a .cmd whose command line cannot be built never reaches `spawn`.
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock,
}));

import { CMD_LINE_LIMIT } from '../../src/instance/binary';
import { type SpawnOptions, spawnInstance, StartError } from '../../src/instance/process';

afterEach(() => {
  spawnMock.mockReset();
});

function options(path: string): SpawnOptions {
  return {
    binary: { path, shell: true },
    cwd: process.cwd(),
    db: 'opencode.db',
    env: {},
    logLevel: 'INFO',
  };
}

describe('spawnInstance with a .cmd', () => {
  it('fails with spawnFailed and never spawns when the command line is too long', async () => {
    const error = await spawnInstance(options(`C:\\${'d'.repeat(CMD_LINE_LIMIT)}\\x.cmd`)).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(StartError);
    expect((error as StartError).failure).toEqual({
      kind: 'spawnFailed',
      detail: expect.stringMatching(/longer than 8191/) as unknown,
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('fails with spawnFailed and never spawns for a path with % or "', async () => {
    const error = await spawnInstance(options('C:\\%PATH%\\x.cmd')).catch(
      (caught: unknown) => caught,
    );
    expect((error as StartError).failure.kind).toBe('spawnFailed');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('spawns cmd.exe from the SystemRoot of the child environment, with verbatim arguments', async () => {
    spawnMock.mockImplementation(() => {
      throw new Error('stop here');
    });
    const error = await spawnInstance({
      ...options('C:\\npm global\\opencode.cmd'),
      env: { SystemRoot: 'D:\\Win' },
    }).catch((caught: unknown) => caught);
    expect((error as StartError).failure.kind).toBe('spawnFailed');
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [file, args, spawnOptions] = spawnMock.mock.calls[0] as [
      string,
      string[],
      { windowsVerbatimArguments: boolean; shell?: unknown },
    ];
    expect(file).toBe('D:\\Win\\System32\\cmd.exe');
    expect(args).toEqual([
      '/d',
      '/s',
      '/v:off',
      '/c',
      '""C:\\npm global\\opencode.cmd" serve --stdio --port 0 --print-logs"',
    ]);
    expect(spawnOptions.windowsVerbatimArguments).toBe(true);
    expect(spawnOptions.shell).toBeUndefined();
  });
});
