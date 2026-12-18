// SPEC-INST-05 on Windows, issue #144, with a mocked `spawn` and `execFile`: the tree is ended
// with `taskkill /PID <pid> /T /F` only while the process has not exited. After the exit Node has
// closed its handle, Windows may have given the PID to another process, and taskkill would end
// that one and its tree. (`taskkill /T` itself leaves out a process created before the parent its
// parent PID names: settled in CI, SPEC-INST-05.)
import type { ChildProcess } from 'node:child_process';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnInstance, StartError, type StartFailure } from '../../src/instance/process';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: () => boolean;
  /** As Node does: the exit code is set and `exit` emitted in one go. */
  exit: (code: number) => void;
}

function fakeChild(pid: number): FakeChild {
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null as number | null,
    signalCode: null as string | null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
    exit: (code: number) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.emit('exit', code, null);
    },
  });
  return child;
}

/** The argument lists of every `taskkill` call. */
let taskkills: string[][];
/** The children by PID: a `taskkill` of a known PID ends it. */
let children: Map<number, FakeChild>;

beforeEach(() => {
  taskkills = [];
  children = new Map();
  vi.mocked(execFile).mockImplementation(((
    file: string,
    args: readonly string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    if (file === 'taskkill') {
      taskkills.push([...args]);
      const pid = Number(args[args.indexOf('/PID') + 1]);
      setImmediate(() => children.get(pid)?.exit(1));
    }
    callback(null, '', '');
    return new EventEmitter() as ChildProcess;
  }) as unknown as typeof execFile);
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({ version: '2.4.3' }))),
  );
});

afterEach(() => {
  vi.mocked(spawn).mockReset();
  vi.mocked(execFile).mockReset();
  vi.unstubAllGlobals();
});

/** `spawn` hands out `child`; `ready` writes the URL line once it is listened to. */
function spawning(child: FakeChild, firstLine?: string): void {
  children.set(child.pid, child);
  vi.mocked(spawn).mockImplementation(() => {
    if (firstLine !== undefined) setImmediate(() => child.stdout.write(`${firstLine}\n`));
    return child as unknown as ReturnType<typeof spawn>;
  });
}

const options = {
  binary: { path: 'C:\\opencode\\opencode.exe', shell: false },
  cwd: 'C:\\work',
  db: 'C:\\storage\\opencode\\opencode.db',
  env: {},
  logLevel: 'INFO',
  platform: 'win32',
  graceMs: 20,
} as const;

async function startFailure(): Promise<StartFailure> {
  try {
    await spawnInstance(options);
  } catch (error) {
    if (error instanceof StartError) return error.failure;
    throw error;
  }
  throw new Error('started');
}

const URL_LINE = JSON.stringify({ url: 'http://127.0.0.1:4096' });

describe('spawnInstance on Windows: taskkill only while the process runs (issue #144)', () => {
  it('runs no taskkill for an instance that exited during the start: its PID may be reused', async () => {
    const child = fakeChild(4100);
    spawning(child);
    setImmediate(() => child.exit(3));
    const failure = await startFailure();
    expect(failure).toMatchObject({ kind: 'exitedEarly', code: 3 });
    expect(taskkills).toEqual([]);
  });

  it('ends a running instance whose start failed with one taskkill of its tree', async () => {
    const child = fakeChild(4101);
    spawning(child, 'not the URL line');
    expect(await startFailure()).toMatchObject({ kind: 'badUrlLine' });
    expect(taskkills).toEqual([['/PID', '4101', '/T', '/F']]);
  });

  it('runs no taskkill when the instance ends on stdin EOF within the grace time', async () => {
    const child = fakeChild(4102);
    spawning(child, URL_LINE);
    const instance = await spawnInstance(options);
    child.stdin.on('finish', () => setImmediate(() => child.exit(0)));
    expect(await instance.stop()).toEqual({ code: 0, signal: null });
    await new Promise((resolve) => setTimeout(resolve, 3 * options.graceMs));
    expect(taskkills).toEqual([]);
  });

  it('runs one taskkill after the grace time and none after the exit', async () => {
    const child = fakeChild(4103);
    spawning(child, URL_LINE);
    const instance = await spawnInstance(options);
    expect(await instance.stop()).toEqual({ code: 1, signal: null });
    await new Promise((resolve) => setTimeout(resolve, 3 * options.graceMs));
    expect(taskkills).toEqual([['/PID', '4103', '/T', '/F']]);
    // A second stop after the exit kills nothing either.
    expect(await instance.stop()).toEqual({ code: 1, signal: null });
    expect(taskkills).toHaveLength(1);
  });
});

describe('spawnInstance on Windows: a failed taskkill is logged (#430)', () => {
  /** `taskkill` fails `times` times as execFile reports it (exit `code`, `stderr`), then works. */
  function failingTaskkill(times: number, code: number | string, stderr: string): void {
    let failures = 0;
    vi.mocked(execFile).mockImplementation(((
      file: string,
      args: readonly string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (file === 'taskkill') {
        taskkills.push([...args]);
        if (failures < times) {
          failures++;
          const command = `taskkill ${args.join(' ')}`;
          callback(
            Object.assign(new Error(`Command failed: ${command}\r\n${stderr}`), { code }),
            '',
            stderr,
          );
          return new EventEmitter() as ChildProcess;
        }
        const pid = Number(args[args.indexOf('/PID') + 1]);
        setImmediate(() => children.get(pid)?.exit(1));
      }
      callback(null, '', '');
      return new EventEmitter() as ChildProcess;
    }) as unknown as typeof execFile);
  }

  it('Stop: one taskkill on the tree; when it fails, the failure is logged with the PID and the next step tries again', async () => {
    failingTaskkill(1, 128, '\r\nERROR: The process "4104" not found.\r\n');
    const warn = vi.fn();
    const child = fakeChild(4104);
    spawning(child, URL_LINE);
    const instance = await spawnInstance({ ...options, log: { warn } });
    expect(await instance.stop()).toEqual({ code: 1, signal: null });
    expect(taskkills).toEqual([
      ['/PID', '4104', '/T', '/F'],
      ['/PID', '4104', '/T', '/F'],
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'taskkill /PID 4104 /T /F failed (exit code 128): ERROR: The process "4104" not found.',
    );
  });

  it('a taskkill that works logs nothing', async () => {
    const warn = vi.fn();
    const child = fakeChild(4105);
    spawning(child, URL_LINE);
    const instance = await spawnInstance({ ...options, log: { warn } });
    expect(await instance.stop()).toEqual({ code: 1, signal: null });
    expect(taskkills).toEqual([['/PID', '4105', '/T', '/F']]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('the failure of the taskkill after a failed start is logged too', async () => {
    failingTaskkill(1, 1, 'ERROR: Access is denied.\r\n');
    const warn = vi.fn();
    const child = fakeChild(4106);
    spawning(child, 'not the URL line');
    // The fake ends only on a working taskkill: end it as Windows would after the job closed.
    setTimeout(() => child.exit(1), 30);
    await expect(spawnInstance({ ...options, log: { warn } })).rejects.toBeInstanceOf(StartError);
    expect(taskkills).toEqual([['/PID', '4106', '/T', '/F']]);
    expect(warn).toHaveBeenCalledWith(
      'taskkill /PID 4106 /T /F failed (exit code 1): ERROR: Access is denied.',
    );
  });

  it('a taskkill that cannot be started (no stderr) logs the error code and its message', async () => {
    failingTaskkill(1, 'ENOENT', '');
    const warn = vi.fn();
    const child = fakeChild(4107);
    spawning(child, URL_LINE);
    const instance = await spawnInstance({ ...options, log: { warn } });
    expect(await instance.stop()).toEqual({ code: 1, signal: null });
    expect(warn).toHaveBeenCalledWith(
      'taskkill /PID 4107 /T /F failed (ENOENT): Command failed: taskkill /PID 4107 /T /F',
    );
  });
});
