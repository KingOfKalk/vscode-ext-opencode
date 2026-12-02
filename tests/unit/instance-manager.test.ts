// The state machine (SPEC-INST-02, -06, -10) with a fake check and spawn, and fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckedBinary, CheckOutcome } from '../../src/instance/binary';
import {
  CRASH_WINDOW_MS,
  InstanceManager,
  type InstanceState,
  type ManagerDeps,
} from '../../src/instance/manager';
import { type ExitInfo, type RunningInstance, StartError } from '../../src/instance/process';

const BINARY: CheckedBinary = {
  path: '/bin/opencode',
  shell: false,
  version: '2.4.2',
  verdict: 'supported',
};

interface FakeInstance extends RunningInstance {
  crash(exit?: ExitInfo): void;
  stopped: boolean;
}

function fakeInstance(index: number): FakeInstance {
  let exit: (info: ExitInfo) => void = () => undefined;
  const exited = new Promise<ExitInfo>((resolve) => (exit = resolve));
  const instance: FakeInstance = {
    url: `http://127.0.0.1:${String(4000 + index)}`,
    password: `password-${String(index)}`,
    authorization: 'Basic x',
    pid: 1000 + index,
    version: '2.4.2',
    exited,
    stopped: false,
    stderrTail: () => [`line of ${String(index)}`],
    stop: () => {
      instance.stopped = true;
      exit({ code: 0, signal: null });
      return exited;
    },
    crash: (info = { code: 1, signal: null }) => exit(info),
  };
  return instance;
}

class Fakes {
  trusted = true;
  outcome: CheckOutcome = { ok: true, ...BINARY };
  spawnError: Error | undefined;
  checks = 0;
  instances: FakeInstance[] = [];
  states: InstanceState[] = [];
  readonly log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  deps(): ManagerDeps {
    return {
      isTrusted: () => this.trusted,
      check: () => {
        this.checks++;
        return Promise.resolve(this.outcome);
      },
      spawn: () => {
        if (this.spawnError) return Promise.reject(this.spawnError);
        const instance = fakeInstance(this.instances.length);
        this.instances.push(instance);
        return Promise.resolve(instance);
      },
      log: this.log,
    };
  }

  manager(): InstanceManager {
    const manager = new InstanceManager(this.deps());
    manager.onDidChangeState(({ state }) => this.states.push(state));
    return manager;
  }

  get last(): FakeInstance {
    const last = this.instances.at(-1);
    if (!last) throw new Error('no instance');
    return last;
  }
}

let fakes: Fakes;
beforeEach(() => {
  vi.useFakeTimers();
  fakes = new Fakes();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Lets the promise callbacks run. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('lazy start (SPEC-INST-02)', () => {
  it('AC-1: does nothing until first use', async () => {
    const manager = fakes.manager();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(manager.state).toBe('idle');
    expect(fakes.checks).toBe(0);
    expect(fakes.instances).toEqual([]);
  });

  it('checks, starts and runs on first use; later uses share the instance', async () => {
    const manager = fakes.manager();
    const [a, b] = await Promise.all([manager.start(), manager.start()]);
    expect(a).toBe(fakes.last);
    expect(b).toBe(a);
    expect(await manager.start()).toBe(a);
    expect(fakes.checks).toBe(1);
    expect(fakes.instances).toHaveLength(1);
    expect(fakes.states).toEqual(['checking', 'starting', 'running']);
    expect(manager.checkedBinary).toEqual(BINARY);
  });

  it('logs a version mismatch between --version and /api/info as a warning', async () => {
    fakes.outcome = { ok: true, ...BINARY, version: '2.4.1' };
    await fakes.manager().start();
    expect(fakes.log.warn).toHaveBeenCalledWith(
      'OpenCode reports version 2.4.2 in /api/info, but 2.4.1 in --version',
    );
  });
});

describe('failures', () => {
  it('SPEC-INST-01 AC-2: a failed check starts no process', async () => {
    fakes.outcome = {
      ok: false,
      failure: { kind: 'tooOld', path: '/bin/opencode', version: '2.3.2', minimum: '2.4.1' },
    };
    const manager = fakes.manager();
    const changes: unknown[] = [];
    manager.onDidChangeState((change) => changes.push(change));
    expect(await manager.start()).toBeUndefined();
    expect(fakes.instances).toEqual([]);
    expect(manager.state).toBe('failed');
    expect(manager.failure).toEqual(fakes.outcome.failure);
    expect(changes.at(-1)).toEqual({ state: 'failed', failure: fakes.outcome.failure });
    // Failed stays failed until "Retry".
    expect(await manager.start()).toBeUndefined();
    expect(fakes.checks).toBe(1);
    fakes.outcome = { ok: true, ...BINARY };
    expect(await manager.retry()).toBe(fakes.last);
    expect(manager.state).toBe('running');
    expect(fakes.checks).toBe(2);
  });

  it('a start failure ends in Failed with its reason', async () => {
    fakes.spawnError = new StartError({ kind: 'startTimeout', stderrTail: ['a'] });
    const manager = fakes.manager();
    expect(await manager.start()).toBeUndefined();
    expect(manager.state).toBe('failed');
    expect(manager.failure).toEqual({ kind: 'startTimeout', stderrTail: ['a'] });
  });

  it('an unexpected spawn error ends in Failed as spawnFailed', async () => {
    fakes.spawnError = new Error('EACCES');
    const manager = fakes.manager();
    await manager.start();
    expect(manager.failure).toEqual({ kind: 'spawnFailed', detail: 'EACCES' });
  });
});

describe('rejected credentials (SPEC-API-01, SPEC-INST-06)', () => {
  it('ends the instance, restarts it like after a crash, and gives up after 3 within 2 minutes', async () => {
    const manager = fakes.manager();
    await manager.start();
    const first = fakes.last;
    manager.credentialsRejected();
    await settle();
    expect(first.stopped).toBe(true);
    expect(manager.state).toBe('restarting');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.state).toBe('running');
    expect(fakes.last).not.toBe(first);
    manager.credentialsRejected();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(manager.state).toBe('running');
    manager.credentialsRejected();
    await settle();
    expect(manager.state).toBe('failed');
    expect(manager.failure).toMatchObject({ kind: 'crashed' });
  });

  it('does nothing without a running instance', async () => {
    const manager = fakes.manager();
    manager.credentialsRejected();
    await settle();
    expect(manager.state).toBe('idle');
  });
});

describe('crashes and automatic restart (SPEC-INST-06)', () => {
  it('restarts after 1 s, 5 s and 15 s while the instance keeps crashing', async () => {
    const manager = fakes.manager();
    await manager.start();
    // Each run lasts 70 s: shorter than 2 minutes, but three crashes never fall within 2 minutes.
    const delays: number[] = [];
    for (let crash = 0; crash < 4; crash++) {
      await vi.advanceTimersByTimeAsync(70_000);
      const before = fakes.instances.length;
      fakes.last.crash();
      await settle();
      expect(manager.state).toBe('restarting');
      let waited = 0;
      while (fakes.instances.length === before) {
        await vi.advanceTimersByTimeAsync(500);
        waited += 500;
      }
      delays.push(waited);
      expect(manager.state).toBe('running');
    }
    expect(delays).toEqual([1000, 5000, 15_000, 15_000]);
    expect(fakes.log.error).toHaveBeenCalledWith(
      'OpenCode exited unexpectedly (exit code 1); its last lines are in the "OpenCode Server" log',
    );
    // The server output stays out of the extension log (SPEC-PLAT-04).
    expect(JSON.stringify(fakes.log.error.mock.calls)).not.toContain('line of');
  });

  it('starts the delays again after a run of 2 minutes', async () => {
    const manager = fakes.manager();
    await manager.start();
    fakes.last.crash();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(CRASH_WINDOW_MS);
    fakes.last.crash();
    await vi.advanceTimersByTimeAsync(999);
    expect(fakes.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fakes.instances).toHaveLength(3);
    expect(manager.state).toBe('running');
  });

  it('AC-2: after 3 crashes within 2 minutes there is no fourth restart; Failed offers Restart', async () => {
    const manager = fakes.manager();
    await manager.start();
    fakes.last.crash();
    await vi.advanceTimersByTimeAsync(1000);
    fakes.last.crash({ code: null, signal: 'SIGKILL' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(fakes.instances).toHaveLength(3);
    fakes.last.crash({ code: null, signal: 'SIGKILL' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fakes.instances).toHaveLength(3);
    expect(manager.state).toBe('failed');
    expect(manager.failure).toEqual({
      kind: 'crashed',
      exit: { code: null, signal: 'SIGKILL' },
      stderrTail: ['line of 2'],
    });
    // "Restart" (opencode.instance.retry) starts again with a fresh count.
    expect(await manager.retry()).toBe(fakes.last);
    expect(fakes.instances).toHaveLength(4);
    fakes.last.crash();
    await vi.advanceTimersByTimeAsync(1000);
    expect(manager.state).toBe('running');
  });

  it('a use during the back-off waits for the restarted instance', async () => {
    const manager = fakes.manager();
    await manager.start();
    fakes.last.crash();
    await settle();
    const waiting = manager.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await waiting).toBe(fakes.instances[1]);
  });
});

describe('Workspace Trust (SPEC-INST-10)', () => {
  it('neither checks nor spawns while untrusted, and returns to Idle on trust', async () => {
    fakes.trusted = false;
    const manager = fakes.manager();
    expect(manager.state).toBe('untrusted');
    expect(await manager.start()).toBeUndefined();
    expect(await manager.retry()).toBeUndefined();
    expect(fakes.checks).toBe(0);
    expect(fakes.instances).toEqual([]);
    manager.trustGranted();
    expect(manager.state).toBe('untrusted');
    fakes.trusted = true;
    manager.trustGranted();
    expect(manager.state).toBe('idle');
    // AC-2: the next use starts without a reload.
    expect(await manager.start()).toBe(fakes.last);
    expect(fakes.states).toEqual(['idle', 'checking', 'starting', 'running']);
  });
});

describe('retry and Workspace Trust (SPEC-INST-10)', () => {
  it('does not check or spawn from Failed while the workspace is not trusted', async () => {
    fakes.outcome = { ok: false, failure: { kind: 'notFound', configured: '' } };
    const manager = fakes.manager();
    await manager.start();
    expect(manager.state).toBe('failed');
    fakes.trusted = false;
    fakes.outcome = { ok: true, ...BINARY };
    expect(await manager.retry()).toBeUndefined();
    expect(manager.state).toBe('untrusted');
    expect(fakes.checks).toBe(1);
    expect(fakes.instances).toEqual([]);
  });
});

describe('dispose (SPEC-INST-05)', () => {
  it('stops the instance, is not a crash, and starts nothing afterwards', async () => {
    const manager = fakes.manager();
    const instance = await manager.start();
    await manager.dispose();
    expect(fakes.last.stopped).toBe(true);
    expect(instance).toBe(fakes.last);
    expect(manager.state).toBe('stopped');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fakes.instances).toHaveLength(1);
    expect(await manager.start()).toBeUndefined();
  });

  it('cancels a pending restart', async () => {
    const manager = fakes.manager();
    await manager.start();
    fakes.last.crash();
    await settle();
    await manager.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fakes.instances).toHaveLength(1);
  });

  it('stops an instance that finishes starting after dispose', async () => {
    let finish: (instance: RunningInstance) => void = () => undefined;
    const instance = fakeInstance(0);
    const manager = new InstanceManager({
      ...fakes.deps(),
      spawn: () => new Promise((resolve) => (finish = resolve)),
    });
    const starting = manager.start();
    await settle();
    let done = false;
    const disposed = manager.dispose().then(() => (done = true));
    await settle();
    // deactivate() waits for the start in progress.
    expect(done).toBe(false);
    finish(instance);
    expect(await starting).toBeUndefined();
    await disposed;
    expect(instance.stopped).toBe(true);
    expect(manager.state).toBe('stopped');
  });

  it('aborts a start in progress and waits until it has ended (Starting)', async () => {
    let aborted = false;
    const manager = new InstanceManager({
      ...fakes.deps(),
      spawn: (_binary, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            // The real spawn ends the process before it rejects.
            setTimeout(() => {
              aborted = true;
              reject(new StartError({ kind: 'aborted' }));
            }, 500);
          });
        }),
    });
    const changes: unknown[] = [];
    manager.onDidChangeState((change) => changes.push(change));
    const starting = manager.start();
    await settle();
    expect(manager.state).toBe('starting');
    let done = false;
    const disposed = manager.dispose().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(499);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await disposed;
    expect(aborted).toBe(true);
    expect(await starting).toBeUndefined();
    // An abort on dispose is no failure: no Notification.
    expect(changes.some((change) => (change as { state: string }).state === 'failed')).toBe(false);
  });

  it('aborts a check in progress and starts nothing (Checking)', async () => {
    let spawned = false;
    const manager = new InstanceManager({
      ...fakes.deps(),
      check: (signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () =>
            resolve({ ok: false, failure: { kind: 'versionTimeout', path: '/bin/opencode' } }),
          );
        }),
      spawn: () => {
        spawned = true;
        return Promise.reject(new Error('no spawn expected'));
      },
    });
    const starting = manager.start();
    await settle();
    expect(manager.state).toBe('checking');
    await manager.dispose();
    expect(await starting).toBeUndefined();
    expect(spawned).toBe(false);
    expect(manager.state).toBe('stopped');
  });
});
