// The state machine of the own instance (SPEC-INST-02, -06, -10; state model of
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

export interface ManagerDeps {
  isTrusted(): boolean;
  /** Resolves the binary and checks its version (SPEC-INST-01); `signal` aborts on dispose. */
  check(signal: AbortSignal): Promise<CheckOutcome>;
  /**
   * Spawns and waits until the instance runs (SPEC-INST-03); throws a StartError. `signal` aborts
   * on dispose: the process is ended before the promise settles.
   */
  spawn(binary: CheckedBinary, signal: AbortSignal): Promise<RunningInstance>;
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

  onDidChangeState(listener: Listener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * First use (SPEC-INST-02): starts the instance unless it runs or starts already. Undefined if
   * the workspace is not trusted (SPEC-INST-10), after a failure (until `retry`) or once disposed.
   */
  start(): Promise<RunningInstance | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    if (this.current === 'untrusted' || !this.deps.isTrusted()) {
      this.setState('untrusted');
      return Promise.resolve(undefined);
    }
    if (this.running) return Promise.resolve(this.running);
    if (this.pending) return this.pending;
    if (this.current === 'failed') return Promise.resolve(undefined);
    // Stopped goes straight to Starting with the binary checked before.
    const binary = this.current === 'stopped' ? this.binary : undefined;
    return this.track(binary ? this.launch(binary) : this.checkAndLaunch());
  }

  /** "Retry" and "Restart" after a failure: check again and start, with a new crash count. */
  retry(): Promise<RunningInstance | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    if (this.current !== 'failed') return this.start();
    if (!this.deps.isTrusted()) {
      this.setState('untrusted');
      return Promise.resolve(undefined);
    }
    this.crashes = [];
    this.streak = 0;
    this.lastFailure = undefined;
    // Failed goes to Checking (state model); the binary may have been fixed in the meantime.
    return this.track(this.checkAndLaunch());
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

  private track(work: Promise<RunningInstance | undefined>): Promise<RunningInstance | undefined> {
    const pending = work.finally(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    this.pending = pending;
    return pending;
  }

  private async checkAndLaunch(): Promise<RunningInstance | undefined> {
    this.setState('checking');
    const outcome = await this.deps.check(this.abort.signal);
    if (this.disposed) return undefined;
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
    return this.launch(binary);
  }

  private async launch(binary: CheckedBinary): Promise<RunningInstance | undefined> {
    this.setState('starting');
    let instance: RunningInstance;
    try {
      instance = await this.deps.spawn(binary, this.abort.signal);
    } catch (error) {
      if (this.disposed) return undefined;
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
    if (this.disposed) {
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
    void this.track(
      new Promise<boolean>((resolveWait) => {
        this.cancelRestart = () => {
          clearTimeout(this.restartTimer);
          resolveWait(false);
        };
        this.restartTimer = setTimeout(() => resolveWait(true), delay);
      }).then((go) => {
        this.cancelRestart = undefined;
        return go && binary && !this.disposed ? this.launch(binary) : undefined;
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
