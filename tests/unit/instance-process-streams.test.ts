// A spawn that fails on Windows also fails the reads of stdout and stderr (`read ENOTCONN`, issue
// #85). With a mocked `spawn`: no uncaught exception, the start ends as spawnFailed, and the first
// stream error reaches the server log once.
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnInstance, StartError, type StartFailure } from '../../src/instance/process';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

/** A child process whose spawn failed: `error` on the child, then on stdout and stderr. */
function failedChild(): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
  });
  setImmediate(() => {
    child.emit('error', new Error('spawn opencode.exe ENOENT'));
    child.stdout.destroy(new Error('read ENOTCONN'));
    child.stderr.destroy(new Error('read ENOTCONN'));
  });
  return child as unknown as ChildProcess;
}

const uncaught: unknown[] = [];
const onUncaught = (error: unknown) => uncaught.push(error);

afterEach(() => {
  process.off('uncaughtException', onUncaught);
  uncaught.length = 0;
  vi.mocked(spawn).mockReset();
});

describe('spawnInstance: stream errors of a failed spawn (Windows, issue #85)', () => {
  it('ends as spawnFailed, throws nothing uncaught and logs the first stream error once', async () => {
    process.on('uncaughtException', onUncaught);
    vi.mocked(spawn).mockImplementation(failedChild);
    const lines: [string, string][] = [];
    let failure: StartFailure | undefined;
    try {
      await spawnInstance({
        binary: { path: 'C:\\opencode\\opencode.exe', shell: false },
        cwd: 'C:\\work',
        db: 'C:\\storage\\opencode\\opencode.db',
        env: {},
        logLevel: 'INFO',
        platform: 'win32',
        onLine: (line, stream) => lines.push([line, stream]),
      });
    } catch (error) {
      if (!(error instanceof StartError)) throw error;
      failure = error.failure;
    }
    // Let the stream errors and their readline interfaces settle.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(failure).toEqual({ kind: 'spawnFailed', detail: 'spawn opencode.exe ENOENT' });
    expect(lines).toEqual([['OpenCode stdout stream error: read ENOTCONN', 'stderr']]);
    expect(uncaught).toEqual([]);
  });
});
