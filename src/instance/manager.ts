// The state machine of the own instance (SPEC-INST-02, -06, -08, -10; state model of
// instance-lifecycle.md). No VS Code API here: the binary check, the spawn and the trust state
// come in as functions, so the unit tests drive it with fakes and fake timers.
import type { CheckedBinary, CheckFailure, CheckOutcome } from './binary';
import { type ExitInfo, type RunningInstance, StartError, type StartFailure } from './process';

export type InstanceState =
  'idle' | 'untrusted' | 'checking' | 'starting' | 'running' | 'restarting' | 'stopped' | 'failed';

export type CrashFailure = { kind: 'crashed'; exit: ExitInfo; stderrTail: string[] };
export type InstanceFailure = CheckFailure | StartFailure | CrashFailure;

/** Waits before automatic restarts 1, 2 and 3 and later (SPEC-INST-06). */
export const RESTART_DELAYS_MS = [1_000, 5_000, 15_000] as const;
/** This many crashes within the window end the automatic restarts (SPEC-INST-06). */
export const MAX_CRASHES = 3;
export const CRASH_WINDOW_MS = 120_000;

/** The states in which there is a process, or one is on its way: a Stop has something to end. */
const ACTIVE: ReadonlySet<InstanceState> = new Set([
  'checking',
  'starting',
  'running',
  'restarting',
]);

export interface ManagerDeps {
  isTrusted(): boolean;
  /** Resolves the binary and checks its version (SPEC-INST-01); `signal` aborts on dispose. */
  check(signal: AbortSignal): Promise<CheckOutcome>;
  /**
   * Spawns and waits until the instance runs (SPEC-INST-03); throws a StartError. `signal` aborts
   * on dispose or a Stop: the process is ended before the promise settles.
   */
  spawn(binary: CheckedBinary, signal: AbortSignal): Promise<RunningInstance>;
  /**
   * SPEC-INST-08: runs before a requested stop ends the running process (cancel the working
   * sessions, children first, at most 3 s, then clear the running set). It must end by itself; a
   * crash of the process meanwhile ends the wait for it.
   */
  beforeStop?(instance: RunningInstance): Promise<void>;
  log: {
    info(message: string): void;
    warn(message: string): void;
    error(message: string, error?: unknown): void;
  };
}

export interface StateChange {
  state: InstanceState;
  /** Set in state `failed`. */
  failure?: InstanceFailure;
}

type Listener = (change: StateChange) => void;

export class InstanceManager {
  private current: InstanceState;
  private lastFailure: InstanceFailure | undefined;
  private running: RunningInstance | undefined;
  private binary: CheckedBinary | undefined;
  private pending: Promise<RunningInstance | undefined> | undefined;
  /** Aborts the check, start or restart wait that `pending` runs (a Stop). */
  private launchAbort: AbortController | undefined;
  /** The Stop under way (SPEC-INST-08): a second Stop, and a Restart, join it. */
  private stopping: Promise<void> | undefined;
  /** `whileStopped` runs (#430): no instance starts until it settles. */
  private held: Promise<void> | undefined;
  /** Counts Stop and Restart requests: a Restart starts only if no request came after it. */
  private requests = 0;
  private readonly listeners = new Set<Listener>();
  private crashes: number[] = [];
  private streak = 0;
  private runningSince = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private cancelRestart: (() => void) | undefined;
  private disposed = false;
  private readonly abort = new AbortController();

  constructor(private readonly deps: ManagerDeps) {
    // No I/O at activation (SPEC-INST-02): only the trust state is read.
    this.current = deps.isTrusted() ? 'idle' : 'untrusted';
  }

  get state(): InstanceState {
    return this.current;
  }

  get failure(): InstanceFailure | undefined {
    return this.lastFailure;
  }

  /** The running instance, if any. */
  get instance(): RunningInstance | undefined {
    return this.running;
  }

  /** The checked binary of the last check, if it passed. */
  get checkedBinary(): CheckedBinary | undefined {
    return this.binary;
  }

  /** A Stop or the stop of a Restart is under way (SPEC-INST-08). */
  get isStopping(): boolean {
    return this.stopping !== undefined;
  }

  onDidChangeState(listener: Listener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * First use (SPEC-INST-02): starts the instance unless it runs or starts already. Undefined if
   * the workspace is not trusted (SPEC-INST-10), after a failure (until `retry`) or once disposed.
   * While a Stop is under way, it starts once the Stop is over.
   */
  start(): Promise<RunningInstance | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    if (this.current === 'untrusted' || !this.deps.isTrusted()) {
      this.setState('untrusted');
      return Promise.resolve(undefined);
    }
    if (this.held) return this.held.then(() => this.start());
    if (this.stopping) return this.stopping.then(() => this.start());
    if (this.running) return Promise.resolve(this.running);
    if (this.pending) return this.pending;
    if (this.current === 'failed') return Promise.resolve(undefined);
    // Stopped goes straight to Starting with the binary checked before.
    const binary = this.current === 'stopped' ? this.binary : undefined;
    return this.track((signal) =>
      binary ? this.launch(binary, signal) : this.checkAndLaunch(signal),
    );
  }

  /** "Retry" and "Restart" after a failure: check again and start, with a new crash count. */
  retry(): Promise<RunningInstance | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    if (this.held) return this.held.then(() => this.retry());
    if (this.current !== 'failed') return this.start();
    if (!this.deps.isTrusted()) {
      this.setState('untrusted');
      return Promise.resolve(undefined);
    }
    this.crashes = [];
    this.streak = 0;
    this.lastFailure = undefined;
    // Failed goes to Checking (state model); the binary may have been fixed in the meantime.
    return this.track((signal) => this.checkAndLaunch(signal));
  }

  /**
   * "Stop Server" (SPEC-INST-08): ends the instance on request. A check or start under way is
   * aborted, a restart waiting for its back-off does not happen; a running instance first gets
   * `beforeStop`, then ends as in SPEC-INST-05. The state becomes `stopped`, from which any use
   * starts again. A second Stop joins the first; without an instance it does nothing.
   */
  stop(): Promise<void> {
    this.requests++;
    return this.endInstance();
  }

  /**
   * "Restart Server" (SPEC-INST-08): stop, then start, with a new crash count. A Stop that comes
   * while it runs wins: nothing starts. After a failure it checks the binary again, as Retry does.
   */
  async restart(): Promise<RunningInstance | undefined> {
    if (this.disposed) return undefined;
    const request = ++this.requests;
    await this.endInstance();
    if (this.disposed || request !== this.requests) return undefined;
    this.crashes = [];
    this.streak = 0;
    return this.current === 'failed' ? this.retry() : this.start();
  }

  /**
   * Stops the instance as "Stop Server" does and runs `work` once its process has exited, with no
   * instance in between (#430: the delete of the workspace's data, whose database must not be in
   * use). A start, a Restart or a Retry meanwhile waits until `work` has settled, then starts as
   * after a Stop; a Restart asked for before it starts nothing. `work` does not run when the stop
   * has not ended within `timeoutMs` (`stopTimeout`; the stop goes on, and a later start still
   * waits for it) or the manager is disposed (`disposed`). Two calls run one after the other.
   */
  async whileStopped<T>(
    work: () => Promise<T>,
    timeoutMs: number,
  ): Promise<{ ran: true; value: T } | { ran: false; reason: 'stopTimeout' | 'disposed' }> {
    while (this.held) await this.held;
    if (this.disposed) return { ran: false, reason: 'disposed' };
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.held = held;
    try {
      this.requests++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopped = await Promise.race([
        this.endInstance().then(() => true),
        new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs))),
      ]).finally(() => clearTimeout(timer));
      if (this.disposed) return { ran: false, reason: 'disposed' };
      // `endInstance` ends only once the process has exited; nothing started since (`held`).
      if (!stopped || this.running || this.pending) return { ran: false, reason: 'stopTimeout' };
      return { ran: true, value: await work() };
    } finally {
      if (this.held === held) this.held = undefined;
      release();
    }
  }

  /**
   * The API answered 401 to the password of the running instance (SPEC-API-01): it is not the
   * instance we started. It is ended, and its exit counts as a crash (SPEC-INST-06): a restart
   * with back-off, and Failed after 3 within 2 minutes, so a 401 never loops for ever.
   */
  credentialsRejected(): void {
    const running = this.running;
    if (!running || this.disposed) return;
    this.deps.log.warn('OpenCode rejected the credentials of the running instance; ending it');
    void running.stop();
  }

  /** `workspace.onDidGrantWorkspaceTrust`: back to Idle; the next use starts (SPEC-INST-10). */
  trustGranted(): void {
    if (this.current === 'untrusted' && this.deps.isTrusted()) this.setState('idle');
  }

  /**
   * `deactivate()`: ends the instance as in SPEC-INST-05 and stops all restarts. A check or start
   * in progress is aborted, and dispose resolves only once its process has ended too.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelRestart?.();
    this.abort.abort();
    await this.pending?.catch(() => undefined);
    const running = this.running;
    this.running = undefined;
    if (running) {
      this.deps.log.info('Stopping OpenCode');
      await running.stop();
    }
    this.setState('stopped');
    this.listeners.clear();
  }

  private endInstance(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.stopping) return this.stopping;
    const stopping = this.runStop().finally(() => {
      if (this.stopping === stopping) this.stopping = undefined;
    });
    this.stopping = stopping;
    return stopping;
  }

  private async runStop(): Promise<void> {
    const active = ACTIVE.has(this.current);
    // A restart waiting for its back-off, a check or a start: none of them goes on. Their process,
    // if one was spawned, ends before `pending` settles.
    this.cancelRestart?.();
    this.launchAbort?.abort();
    await this.pending?.catch(() => undefined);
    if (this.disposed) return;
    const running = this.running;
    if (running) {
      this.deps.log.info('Stopping OpenCode on request');
      if (this.deps.beforeStop) {
        // A crash meanwhile ends the wait: there is nothing left to cancel.
        await Promise.race([
          this.deps.beforeStop(running).catch((error: unknown) => {
            this.deps.log.error('Preparing the stop failed', error);
          }),
          running.exited,
        ]);
      }
      if (this.disposed) return;
      this.running = undefined;
      await running.stop();
      if (this.disposed) return;
      this.deps.log.info('OpenCode stopped');
    }
    if (running || active) this.setState('stopped');
  }

  private track(
    work: (signal: AbortSignal) => Promise<RunningInstance | undefined>,
  ): Promise<RunningInstance | undefined> {
    const launch = new AbortController();
    this.launchAbort = launch;
    const pending = work(AbortSignal.any([this.abort.signal, launch.signal])).finally(() => {
      if (this.pending === pending) this.pending = undefined;
      if (this.launchAbort === launch) this.launchAbort = undefined;
    });
    this.pending = pending;
    return pending;
  }

  private async checkAndLaunch(signal: AbortSignal): Promise<RunningInstance | undefined> {
    this.setState('checking');
    const outcome = await this.deps.check(signal);
    // Disposed, or a Stop came: no failure, nothing starts.
    if (this.disposed || signal.aborted) return undefined;
    if (!outcome.ok) {
      this.fail(outcome.failure);
      return undefined;
    }
    const binary: CheckedBinary = {
      path: outcome.path,
      shell: outcome.shell,
      version: outcome.version,
      verdict: outcome.verdict,
    };
    this.binary = binary;
    return this.launch(binary, signal);
  }

  private async launch(
    binary: CheckedBinary,
    signal: AbortSignal,
  ): Promise<RunningInstance | undefined> {
    this.setState('starting');
    let instance: RunningInstance;
    try {
      instance = await this.deps.spawn(binary, signal);
    } catch (error) {
      if (this.disposed || signal.aborted) return undefined;
      if (error instanceof StartError) {
        this.fail(error.failure);
      } else {
        this.deps.log.error('OpenCode did not start', error);
        this.fail({
          kind: 'spawnFailed',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      return undefined;
    }
    if (this.disposed || signal.aborted) {
      await instance.stop();
      return undefined;
    }
    this.running = instance;
    this.runningSince = Date.now();
    if (instance.version !== undefined && instance.version !== binary.version) {
      this.deps.log.warn(
        `OpenCode reports version ${instance.version} in /api/info, but ${binary.version} in --version`,
      );
    }
    this.deps.log.info(
      `OpenCode ${binary.version} runs at ${instance.url} (pid ${String(instance.pid)})`,
    );
    this.setState('running');
    void instance.exited.then((exit) => this.exited(instance, exit));
    return instance;
  }

  /** An exit the extension did not ask for is a crash (SPEC-INST-06). */
  private exited(instance: RunningInstance, exit: ExitInfo): void {
    if (this.disposed || this.running !== instance) return;
    this.running = undefined;
    if (this.stopping) {
      // It ended by itself while a Stop prepared its end: the Stop goes on, nothing restarts.
      this.deps.log.warn(
        `OpenCode exited during the stop (${exit.signal ?? `exit code ${String(exit.code)}`})`,
      );
      return;
    }
    const tail = instance.stderrTail();
    // The server output itself stays in "OpenCode Server" (SPEC-PLAT-04, SPEC-INST-13).
    this.deps.log.error(
      `OpenCode exited unexpectedly (${exit.signal ?? `exit code ${String(exit.code)}`}); ` +
        'its last lines are in the "OpenCode Server" log',
    );
    const now = Date.now();
    if (now - this.runningSince >= CRASH_WINDOW_MS) this.streak = 0;
    this.streak++;
    this.crashes = [...this.crashes.filter((time) => now - time < CRASH_WINDOW_MS), now];
    if (this.crashes.length >= MAX_CRASHES) {
      this.fail({ kind: 'crashed', exit, stderrTail: tail });
      return;
    }
    const delay =
      RESTART_DELAYS_MS[Math.min(this.streak, RESTART_DELAYS_MS.length) - 1] ??
      RESTART_DELAYS_MS[0];
    this.deps.log.info(`Restarting OpenCode in ${String(delay / 1000)} s`);
    this.setState('restarting');
    const binary = this.binary;
    void this.track((signal) =>
      new Promise<boolean>((resolveWait) => {
        this.cancelRestart = () => {
          clearTimeout(this.restartTimer);
          resolveWait(false);
        };
        this.restartTimer = setTimeout(() => resolveWait(true), delay);
      }).then((go) => {
        this.cancelRestart = undefined;
        return go && binary && !this.disposed && !signal.aborted
          ? this.launch(binary, signal)
          : undefined;
      }),
    );
  }

  private fail(failure: InstanceFailure): void {
    this.lastFailure = failure;
    this.deps.log.error(`OpenCode failed: ${failure.kind}`);
    this.setState('failed', failure);
  }

  private setState(state: InstanceState, failure?: InstanceFailure): void {
    if (state === this.current && failure === undefined) return;
    this.current = state;
    const change: StateChange = failure ? { state, failure } : { state };
    for (const listener of [...this.listeners]) listener(change);
  }
}
