// A send waits for a revert call that is still running (SPEC-CHG-07, #354). OpenCode checks that
// a session works only when a stage starts, then restores the files with Git before it publishes
// the revert: a prompt it admits meanwhile starts a turn on the history before the revert, and the
// files change under that turn (probe P7 "while the stage request is still running"). The planner
// marks each revert call here; the chat actions wait for it before they send, command, retry,
// continue, steer held messages or compact. One gate per extension host, a call per session.
import { REQUEST_TIMEOUT_MS } from '../api/client';

/**
 * How long a send waits for a revert call of its session: the request timeout of the call itself
 * and a margin, so the wait ends after the call did. The calls are never retried.
 */
export const REVERT_WAIT_MS = REQUEST_TIMEOUT_MS + 5_000;

export class RevertGate {
  /** The revert calls on their way, per session (stage, clear and commit). */
  private readonly running = new Map<string, Set<Promise<unknown>>>();

  /** Whether a revert call of the session is on its way. */
  busy(sessionID: string): boolean {
    return this.running.has(sessionID);
  }

  /** Runs `call` and marks the session busy until it has settled (also when it fails). */
  track<T>(sessionID: string, call: () => Promise<T>): Promise<T> {
    const calls = this.running.get(sessionID) ?? new Set<Promise<unknown>>();
    this.running.set(sessionID, calls);
    const work: Promise<T> = call().finally(() => {
      calls.delete(work);
      if (calls.size === 0 && this.running.get(sessionID) === calls) this.running.delete(sessionID);
    });
    calls.add(work);
    return work;
  }

  /**
   * Resolves true when no revert call of the session is on its way (at once if none is), false
   * when one still is after `ms`. A call that fails counts as ended.
   */
  async idle(sessionID: string, ms: number = REVERT_WAIT_MS): Promise<boolean> {
    if (!this.busy(sessionID)) return true;
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve();
      }, ms);
    });
    try {
      while (!expired && this.busy(sessionID)) {
        await Promise.race([Promise.allSettled([...(this.running.get(sessionID) ?? [])]), timeout]);
      }
    } finally {
      clearTimeout(timer);
    }
    return !this.busy(sessionID);
  }
}
