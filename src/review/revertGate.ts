// A send and a revert call of one session never overlap (SPEC-CHG-07, #354). OpenCode checks that
// a session works only when a stage starts, then restores the files with Git before it publishes
// the revert: a prompt it admits meanwhile starts a turn on the history before the revert, and the
// files change under that turn (probe P7 "while the stage request is still running"). So the gate
// works both ways, per session:
// - the planner marks each revert call (stage, clear, commit) from its request to its answer, and
//   a send waits for it, bounded, before it goes;
// - a send marks the session from the end of that wait until OpenCode has answered it and the
//   store shows the session working (the chat actions end the mark, `SEND_MARK_MS` at most), and
//   the planner refuses a revert call meanwhile;
// - a revert call whose outcome is not known (no answer within the request timeout, or the network
//   failed) holds the session until the store shows a change of its revert (a `session.revert.*`
//   event, or a resync that read it), at most `REVERT_HOLD_MS`: OpenCode may still be in the Git
//   work of that stage.
// One gate per extension host; the chat actions and the planner share it.
import { REQUEST_TIMEOUT_MS } from '../api/client';
import { OpenCodeError } from '../api/errors';

/**
 * How long a send waits for a revert call of its session: the request timeout of the call itself
 * (no retry) and a margin. A call that answers in time always ends the wait; a call that times out
 * leaves the session held (`REVERT_HOLD_MS`), so the wait then ends with the session still held and
 * the send is refused, unless OpenCode's event comes within the margin.
 */
export const REVERT_WAIT_MARGIN_MS = 5_000;
export const REVERT_WAIT_MS = REQUEST_TIMEOUT_MS + REVERT_WAIT_MARGIN_MS;

/**
 * How long a revert call whose outcome is not known holds its session at most, from its failure:
 * four times the request timeout. OpenCode's event of the revert, or a resync that shows its
 * revert changed, ends the hold earlier.
 */
export const REVERT_HOLD_MS = 4 * REQUEST_TIMEOUT_MS;

/**
 * How long a send keeps its mark at most after OpenCode has answered it, while the store does not
 * show the session working yet: OpenCode answers a prompt with the inbox item, and the stream tells
 * the turn after that. The chat actions end the mark earlier once the store shows the session
 * busy or a new idle time (the turn already ended).
 */
export const SEND_MARK_MS = 10_000;

/**
 * Whether a failed revert call may still have done its work in OpenCode: no answer within the
 * request timeout, or a network failure (status 0). A call the extension cancelled (`AbortError`:
 * the connection was closed) or one OpenCode answered with an error did not.
 */
export function outcomeUnknown(error: unknown): boolean {
  return (
    error instanceof OpenCodeError &&
    error.status === 0 &&
    (error.type === 'TimeoutError' || error.type === 'NetworkError')
  );
}

/** What the gate reads of the session store (`SessionStore` has it). */
export interface GateStore {
  session(id: string): { revert?: { messageID: string; snapshot?: string } } | undefined;
  onDidChange(
    listener: (change: {
      sessionIDs: ReadonlySet<string>;
      reset: boolean;
      committed: readonly { sessionID: string }[];
    }) => void,
  ): { dispose(): void };
}

/** A key of the session's revert as the store has it, to see that it changed. */
function revertKey(store: GateStore | undefined, sessionID: string): string | undefined {
  if (!store) return undefined;
  const session = store.session(sessionID);
  if (!session) return '\u0000gone';
  const { revert } = session;
  return revert === undefined ? '' : `${revert.messageID}\n${revert.snapshot ?? ''}`;
}

/** A session whose revert call failed without a known outcome. */
interface Held {
  /** The revert as the store had it when the call started. */
  baseline: string | undefined;
  timer: ReturnType<typeof setTimeout>;
}

export interface GateOptions {
  /** Ends the holds: a change of a held session's revert. Without it only the time ends them. */
  store?: GateStore;
  /** {@link REVERT_HOLD_MS}, shorter in the tests. */
  holdMs?: number;
  log?: { warn(message: string): void; debug?(message: string): void };
}

export class RevertGate {
  /** The revert calls on their way, per session (stage, clear and commit). */
  private readonly calls = new Map<string, number>();
  /** The sends on their way, per session (from the end of their wait to OpenCode's answer). */
  private readonly sends = new Map<string, number>();
  /** The sessions a revert call of unknown outcome holds. */
  private readonly holds = new Map<string, Held>();
  /** Woken on every change: the waits look again. */
  private readonly waiters = new Set<() => void>();
  private readonly subscription: { dispose(): void } | undefined;
  /** After `dispose`, a call that settles late starts no hold and a send no mark. */
  private disposed = false;

  constructor(private readonly options: GateOptions = {}) {
    const { store } = options;
    this.subscription = store?.onDidChange((change) => {
      for (const [sessionID, held] of [...this.holds]) {
        const named =
          change.reset ||
          change.sessionIDs.has(sessionID) ||
          change.committed.some((one) => one.sessionID === sessionID);
        if (named && revertKey(store, sessionID) !== held.baseline) {
          options.log?.debug?.(`The outcome of a revert of session ${sessionID} is known now`);
          this.unhold(sessionID);
        }
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.subscription?.dispose();
    for (const held of this.holds.values()) clearTimeout(held.timer);
    this.holds.clear();
    this.wake();
  }

  /** Whether a revert call of the session is on its way, or one's outcome is not known yet. */
  busy(sessionID: string): boolean {
    return this.calls.has(sessionID) || this.holds.has(sessionID);
  }

  /** Whether a revert call of the session is on its way. */
  calling(sessionID: string): boolean {
    return this.calls.has(sessionID);
  }

  /** Whether a revert call of the session failed without a known outcome and holds it. */
  held(sessionID: string): boolean {
    return this.holds.has(sessionID);
  }

  /** Whether a send to the session is on its way. */
  sending(sessionID: string): boolean {
    return this.sends.has(sessionID);
  }

  /**
   * Runs `call` and marks the session busy until it has settled (also when it fails or throws at
   * once). A call that fails without a known outcome (`outcomeUnknown`) holds the session on. The
   * caller checks `sending` and `busy` first, in the same synchronous step.
   */
  track<T>(sessionID: string, call: () => Promise<T>): Promise<T> {
    const baseline = revertKey(this.options.store, sessionID);
    this.calls.set(sessionID, (this.calls.get(sessionID) ?? 0) + 1);
    let work: Promise<T>;
    try {
      work = Promise.resolve(call());
    } catch (error) {
      work = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return work.then(
      (value) => {
        this.ended(sessionID);
        return value;
      },
      (error: unknown) => {
        // The hold first, in the same step: a waiting send never sees the session free between.
        if (outcomeUnknown(error)) this.hold(sessionID, baseline);
        this.ended(sessionID);
        throw error;
      },
    );
  }

  /**
   * Waits until no revert call of the session is on its way and none holds it, then marks a send
   * on its way, in the same synchronous step: from here on the planner refuses a revert call.
   * Resolves the function that ends the send (call it once OpenCode has answered; a second call
   * does nothing), or undefined when the session is still busy after `ms`.
   */
  async acquire(sessionID: string, ms: number = REVERT_WAIT_MS): Promise<(() => void) | undefined> {
    if (this.busy(sessionID)) {
      let expired = false;
      let wake: () => void = () => undefined;
      const timer = setTimeout(() => {
        expired = true;
        wake();
      }, ms);
      try {
        while (this.busy(sessionID) && !expired) {
          await new Promise<void>((resolve) => {
            wake = resolve;
            this.waiters.add(resolve);
          });
          this.waiters.delete(wake);
        }
      } finally {
        clearTimeout(timer);
        this.waiters.delete(wake);
      }
      if (this.busy(sessionID)) return undefined;
    }
    return this.mark(sessionID);
  }

  /**
   * Marks a send to the session on its way, without waiting: the planner refuses a revert call
   * until the returned function is called (a second call does nothing). After `dispose` it marks
   * nothing.
   */
  mark(sessionID: string): () => void {
    if (this.disposed) return () => undefined;
    this.sends.set(sessionID, (this.sends.get(sessionID) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.sends.get(sessionID) ?? 1) - 1;
      if (left > 0) this.sends.set(sessionID, left);
      else this.sends.delete(sessionID);
    };
  }

  // Internals

  private ended(sessionID: string): void {
    const left = (this.calls.get(sessionID) ?? 1) - 1;
    if (left > 0) this.calls.set(sessionID, left);
    else this.calls.delete(sessionID);
    this.wake();
  }

  private hold(sessionID: string, baseline: string | undefined): void {
    const { store, holdMs = REVERT_HOLD_MS, log } = this.options;
    if (this.disposed) return;
    // The revert changed while the call ran: OpenCode's event came already, nothing to wait for.
    if (store && revertKey(store, sessionID) !== baseline) return;
    const before = this.holds.get(sessionID);
    if (before) clearTimeout(before.timer);
    const timer = setTimeout(() => {
      log?.warn(`The outcome of a revert of session ${sessionID} is still not known: not waiting`);
      this.unhold(sessionID);
    }, holdMs);
    this.holds.set(sessionID, { baseline: before?.baseline ?? baseline, timer });
    log?.debug?.(`The outcome of a revert of session ${sessionID} is not known: holding it`);
  }

  private unhold(sessionID: string): void {
    const held = this.holds.get(sessionID);
    if (!held) return;
    clearTimeout(held.timer);
    this.holds.delete(sessionID);
    this.wake();
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }
}
