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

describe('Stop and Restart on request (SPEC-INST-08)', () => {
  /** A manager whose `beforeStop` ends only when `release` is called, as recovery's 3 s wait. */
  function withBeforeStop(): {
    manager: InstanceManager;
    calls: RunningInstance[];
    release: () => void;
  } {
    const calls: RunningInstance[] = [];
    let release: () => void = () => undefined;
    const manager = new InstanceManager({
      ...fakes.deps(),
      beforeStop: (instance) => {
        calls.push(instance);
        return new Promise<void>((resolve) => (release = resolve));
      },
    });
    manager.onDidChangeState(({ state }) => fakes.states.push(state));
    return { manager, calls, release: () => release() };
  }

  it('Stop runs beforeStop, then ends the process; Stopped, no crash, no restart; the next use starts again', async () => {
    const { manager, calls, release } = withBeforeStop();
    const first = await manager.start();
    const stopping = manager.stop();
    await settle();
    expect(calls).toEqual([first]);
    expect(manager.isStopping).toBe(true);
    // The process lives until beforeStop is over.
    expect(fakes.last.stopped).toBe(false);
    release();
    await stopping;
    expect(fakes.last.stopped).toBe(true);
    expect(manager.state).toBe('stopped');
    expect(manager.instance).toBeUndefined();
    expect(manager.isStopping).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fakes.instances).toHaveLength(1);
    expect(fakes.log.error).not.toHaveBeenCalled();
    // Stopped starts without a new check.
    const second = await manager.start();
    expect(second).toBe(fakes.last);
    expect(fakes.instances).toHaveLength(2);
    expect(fakes.checks).toBe(1);
  });

  it('the 3 s time box of beforeStop is its own: the manager waits for it, however long', async () => {
    let started = 0;
    const manager = new InstanceManager({
      ...fakes.deps(),
      beforeStop: () => {
        started = Date.now();
        return new Promise<void>((resolve) => setTimeout(resolve, 3_000));
      },
    });
    await manager.start();
    const stopping = manager.stop();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fakes.last.stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(Date.now() - started).toBe(3_000);
    expect(fakes.last.stopped).toBe(true);
  });

  it('a crash during the stop ends the wait for beforeStop; the stop goes on, nothing restarts', async () => {
    const { manager } = withBeforeStop();
    await manager.start();
    const stopping = manager.stop();
    await settle();
    fakes.last.crash({ code: null, signal: 'SIGKILL' });
    await stopping;
    expect(manager.state).toBe('stopped');
    expect(fakes.log.warn).toHaveBeenCalledWith('OpenCode exited during the stop (SIGKILL)');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fakes.instances).toHaveLength(1);
    expect(fakes.states).not.toContain('restarting');
    expect(fakes.states).not.toContain('failed');
  });

  it('a failing beforeStop is logged, and the process still ends', async () => {
    const manager = new InstanceManager({
      ...fakes.deps(),
      beforeStop: () => Promise.reject(new Error('no connection')),
    });
    await manager.start();
    await manager.stop();
    expect(fakes.last.stopped).toBe(true);
    expect(manager.state).toBe('stopped');
    expect(fakes.log.error).toHaveBeenCalledWith('Preparing the stop failed', expect.any(Error));
  });

  it('Stop pressed twice: one stop, both wait for it', async () => {
    const { manager, calls, release } = withBeforeStop();
    await manager.start();
    const one = manager.stop();
    const two = manager.stop();
    await settle();
    expect(calls).toHaveLength(1);
    release();
    await Promise.all([one, two]);
    expect(manager.state).toBe('stopped');
    // A third Stop with nothing running does nothing.
    const states = fakes.states.length;
    await manager.stop();
    expect(fakes.states).toHaveLength(states);
    expect(calls).toHaveLength(1);
  });

  it('Stop with nothing to stop (Idle, Failed, Untrusted) changes no state', async () => {
    const manager = fakes.manager();
    await manager.stop();
    expect(manager.state).toBe('idle');
    fakes.outcome = { ok: false, failure: { kind: 'notFound', configured: '' } };
    await manager.start();
    expect(manager.state).toBe('failed');
    await manager.stop();
    expect(manager.state).toBe('failed');
    fakes.trusted = false;
    const untrusted = fakes.manager();
    await untrusted.stop();
    expect(untrusted.state).toBe('untrusted');
  });

  it('Stop while checking or starting aborts the launch: Stopped, no failure, no process left', async () => {
    let abortedCheck = false;
    const checking = new InstanceManager({
      ...fakes.deps(),
      check: (signal) =>
        new Promise((resolve) =>
          signal.addEventListener('abort', () => {
            abortedCheck = true;
            resolve({ ok: false, failure: { kind: 'versionTimeout', path: '/bin/opencode' } });
          }),
        ),
    });
    const first = checking.start();
    await settle();
    await checking.stop();
    expect(abortedCheck).toBe(true);
    expect(await first).toBeUndefined();
    expect(checking.state).toBe('stopped');
    expect(checking.failure).toBeUndefined();

    let abortedSpawn = false;
    const starting = new InstanceManager({
      ...fakes.deps(),
      spawn: (_binary, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => {
            abortedSpawn = true;
            reject(new StartError({ kind: 'startTimeout', stderrTail: [] }));
          }),
        ),
    });
    const second = starting.start();
    await settle();
    expect(starting.state).toBe('starting');
    await starting.stop();
    expect(abortedSpawn).toBe(true);
    expect(await second).toBeUndefined();
    expect(starting.state).toBe('stopped');
    expect(starting.failure).toBeUndefined();
  });

  it('Stop during the back-off of a crash restart: the restart does not happen', async () => {
    const manager = fakes.manager();
    await manager.start();
    fakes.last.crash();
    await settle();
    expect(manager.state).toBe('restarting');
    await manager.stop();
    expect(manager.state).toBe('stopped');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fakes.instances).toHaveLength(1);
  });

  it('a use during a Stop waits for it, then starts', async () => {
    const { manager, release } = withBeforeStop();
    await manager.start();
    const stopping = manager.stop();
    const use = manager.start();
    await settle();
    expect(fakes.instances).toHaveLength(1);
    release();
    await stopping;
    expect(await use).toBe(fakes.last);
    expect(fakes.instances).toHaveLength(2);
    expect(manager.state).toBe('running');
  });

  it('Restart: stops with beforeStop, starts a new instance, with a new crash count', async () => {
    const { manager, calls, release } = withBeforeStop();
    const first = await manager.start();
    // Two crashes: one more would be Failed.
    for (let index = 0; index < 2; index++) {
      fakes.last.crash();
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(fakes.instances).toHaveLength(3);
    const restarting = manager.restart();
    await settle();
    expect(calls).toHaveLength(1);
    release();
    const next = await restarting;
    expect(next).toBe(fakes.last);
    expect(next).not.toBe(first);
    expect(fakes.instances).toHaveLength(4);
    expect(fakes.instances[2]?.stopped).toBe(true);
    expect(manager.state).toBe('running');
    // The crash count started again: a crash now restarts after 1 s.
    fakes.last.crash();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.state).toBe('running');
    expect(fakes.instances).toHaveLength(5);
  });

  it('Stop during a Restart wins: nothing starts', async () => {
    const { manager, release } = withBeforeStop();
    await manager.start();
    const restarting = manager.restart();
    await settle();
    const stopping = manager.stop();
    release();
    await stopping;
    expect(await restarting).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fakes.instances).toHaveLength(1);
    expect(manager.state).toBe('stopped');
  });

  it('Restart pressed twice: one stop, one new instance', async () => {
    const { manager, calls, release } = withBeforeStop();
    await manager.start();
    const one = manager.restart();
    const two = manager.restart();
    await settle();
    release();
    const [a, b] = await Promise.all([one, two]);
    expect(calls).toHaveLength(1);
    expect(a).toBeUndefined();
    expect(b).toBe(fakes.last);
    expect(fakes.instances).toHaveLength(2);
  });

  it('Restart while starting aborts the start and starts again', async () => {
    let spawns = 0;
    const manager = new InstanceManager({
      ...fakes.deps(),
      spawn: (binary, signal) => {
        spawns++;
        if (spawns > 1) return fakes.deps().spawn(binary, signal);
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () =>
            reject(new StartError({ kind: 'startTimeout', stderrTail: [] })),
          ),
        );
      },
    });
    const first = manager.start();
    await settle();
    expect(manager.state).toBe('starting');
    const next = await manager.restart();
    expect(await first).toBeUndefined();
    expect(next).toBe(fakes.last);
    expect(spawns).toBe(2);
    expect(manager.state).toBe('running');
    expect(manager.failure).toBeUndefined();
  });

  it('Restart from Failed checks the binary again, as Retry', async () => {
    fakes.outcome = { ok: false, failure: { kind: 'notFound', configured: '' } };
    const manager = fakes.manager();
    await manager.start();
    expect(manager.state).toBe('failed');
    fakes.outcome = { ok: true, ...BINARY };
    expect(await manager.restart()).toBe(fakes.last);
    expect(fakes.checks).toBe(2);
    expect(manager.state).toBe('running');
  });

  it('Restart from Idle and Stopped just starts', async () => {
    const manager = fakes.manager();
    expect(await manager.restart()).toBe(fakes.last);
    await manager.stop();
    expect(await manager.restart()).toBe(fakes.last);
    expect(fakes.instances).toHaveLength(2);
  });

  it('Restart while untrusted starts nothing', async () => {
    fakes.trusted = false;
    const manager = fakes.manager();
    expect(await manager.restart()).toBeUndefined();
    expect(fakes.checks).toBe(0);
    expect(manager.state).toBe('untrusted');
  });

  it('dispose during a Stop ends the process and starts nothing', async () => {
    const { manager } = withBeforeStop();
    await manager.start();
    const restarting = manager.restart();
    await settle();
    await manager.dispose();
    expect(fakes.last.stopped).toBe(true);
    expect(await restarting).toBeUndefined();
    expect(fakes.instances).toHaveLength(1);
    expect(manager.state).toBe('stopped');
  });
});

describe('whileStopped: work while no instance runs (#430, the delete of the data)', () => {
  /** Work that records what it saw and ends when `finish` is called. */
  function heldWork(fakesNow: Fakes) {
    const seen: { stopped: boolean | undefined; instances: number }[] = [];
    let finish: (value: string) => void = () => undefined;
    const work = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          seen.push({
            stopped: fakesNow.instances.at(-1)?.stopped,
            instances: fakesNow.instances.length,
          });
          finish = resolve;
        }),
    );
    return { work, seen, finish: (value: string) => finish(value) };
  }

  it('stops a running instance first: the work runs after its exit; a use meanwhile waits, then starts a new one', async () => {
    const manager = fakes.manager();
    await manager.start();
    const { work, seen, finish } = heldWork(fakes);
    const result = manager.whileStopped(work, 15_000);
    await settle();
    expect(seen).toEqual([{ stopped: true, instances: 1 }]);
    expect(manager.state).toBe('stopped');
    const use = manager.start();
    const retry = manager.retry();
    const restart = manager.restart();
    await vi.advanceTimersByTimeAsync(60_000);
    // Nothing starts while the work runs.
    expect(fakes.instances).toHaveLength(1);
    finish('done');
    expect(await result).toEqual({ ran: true, value: 'done' });
    const [a, b, c] = await Promise.all([use, retry, restart]);
    expect(a).toBe(fakes.last);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(fakes.instances).toHaveLength(2);
    expect(manager.state).toBe('running');
  });

  it('a Restart asked for before the work starts nothing of its own', async () => {
    const { manager, release } = (() => {
      let releaseStop: () => void = () => undefined;
      const built = new InstanceManager({
        ...fakes.deps(),
        beforeStop: () => new Promise<void>((resolve) => (releaseStop = resolve)),
      });
      return { manager: built, release: () => releaseStop() };
    })();
    await manager.start();
    const restarting = manager.restart();
    await settle();
    const { work, finish } = heldWork(fakes);
    const result = manager.whileStopped(work, 15_000);
    release();
    await settle();
    expect(work).toHaveBeenCalledTimes(1);
    finish('done');
    expect(await result).toEqual({ ran: true, value: 'done' });
    expect(await restarting).toBeUndefined();
    expect(fakes.instances).toHaveLength(1);
    expect(manager.state).toBe('stopped');
  });

  it.each(['idle', 'failed', 'untrusted'] as const)(
    'with no instance (%s): the work runs at once and nothing starts',
    async (state) => {
      if (state === 'failed')
        fakes.outcome = { ok: false, failure: { kind: 'notFound', configured: '' } };
      if (state === 'untrusted') fakes.trusted = false;
      const manager = fakes.manager();
      if (state === 'failed') await manager.start();
      expect(manager.state).toBe(state);
      const work = vi.fn(() => Promise.resolve(3));
      expect(await manager.whileStopped(work, 15_000)).toEqual({ ran: true, value: 3 });
      expect(work).toHaveBeenCalledTimes(1);
      expect(fakes.instances).toEqual([]);
      expect(manager.state).toBe(state);
    },
  );

  it('a stop that does not end in time: the work does not run, and a use still waits for the stop', async () => {
    const manager = fakes.manager();
    await manager.start();
    let exit: () => void = () => undefined;
    const stuck = fakes.last;
    stuck.stop = () =>
      new Promise<ExitInfo>((resolve) => {
        exit = () => resolve({ code: 0, signal: null });
      });
    const work = vi.fn(() => Promise.resolve('never'));
    const result = manager.whileStopped(work, 15_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toEqual({ ran: false, reason: 'stopTimeout' });
    expect(work).not.toHaveBeenCalled();
    const use = manager.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fakes.instances).toHaveLength(1);
    exit();
    expect(await use).toBe(fakes.last);
    expect(fakes.instances).toHaveLength(2);
  });

  it('disposed: the work does not run', async () => {
    const manager = fakes.manager();
    await manager.start();
    await manager.dispose();
    const work = vi.fn(() => Promise.resolve(1));
    expect(await manager.whileStopped(work, 15_000)).toEqual({ ran: false, reason: 'disposed' });
    expect(work).not.toHaveBeenCalled();
  });

  it('two calls run one after the other', async () => {
    const manager = fakes.manager();
    await manager.start();
    const first = heldWork(fakes);
    const second = heldWork(fakes);
    const one = manager.whileStopped(first.work, 15_000);
    const two = manager.whileStopped(second.work, 15_000);
    await settle();
    expect(first.work).toHaveBeenCalledTimes(1);
    expect(second.work).not.toHaveBeenCalled();
    first.finish('one');
    await settle();
    expect(second.work).toHaveBeenCalledTimes(1);
    second.finish('two');
    expect(await one).toEqual({ ran: true, value: 'one' });
    expect(await two).toEqual({ ran: true, value: 'two' });
    expect(fakes.instances).toHaveLength(1);
  });

  it('work that throws: the error comes back and starts are possible again', async () => {
    const manager = fakes.manager();
    await manager.start();
    await expect(
      manager.whileStopped(() => Promise.reject(new Error('EBUSY')), 15_000),
    ).rejects.toThrow('EBUSY');
    expect(await manager.start()).toBe(fakes.last);
    expect(fakes.instances).toHaveLength(2);
  });
});
