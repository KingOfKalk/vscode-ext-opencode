// The tool calls of pending shell requests whose session has no open chat editor (#145,
// SPEC-PERM-02): the store keeps messages of open sessions only (store.ts), so a subagent's shell
// request would show "Full command not available" on its card. While the request is pending,
// `GET /api/session/{sessionID}/message/{messageID}` has its message with the tool calls and their
// decoded input (2.4.1–2.4.3, `probes-permissions` "SPEC-PERM-02 (#145): …"); this loads it and
// hands the store the shell calls (`SessionStore.setLoadedCalls`).
//
// What loaded data can do is bounded the same way as an open chat's (`listingOf`, #135):
// - it is only ever read through `toolCallOf` (command.ts): the card (`viewPending`), the broker
//   and the grants see one call, with the checks of `shellInputOfCall`. A call of another tool, a
//   call ID the message does not have, a message of another ID, or an input that is no record or
//   no command keeps "Full command not available";
// - only calls that no longer stream are kept (their input is whole), and only shell calls;
// - a load that ends after its requests settled, or after the requests were withdrawn, changes
//   nothing (the store keeps calls only for a message with a pending request); it is aborted then;
// - the store drops a request's call when the request settles, and the message's calls once none
//   of its requests is pending.
// Cost: one load per message (`source.messageID`: a step's requests share it), at most
// `MAX_CALL_LOADS` at a time, the others queued in arrival order; each ends after
// `CALL_LOAD_TIMEOUT_MS`. A load that failed or timed out is not tried again while its requests
// are pending, but after a resync (the connection came back): the card keeps "Full command not
// available" meanwhile. Logs name session IDs and counts, never a command or any message content
// (SPEC-PLAT-04).
// No VS Code API here: the unit tests drive it with a real store and a fake client.
import type { ApiClient } from '../api/client';
import { OpenCodeError } from '../api/errors';
import { type Message, parseMessage, type PermissionRequest, type ToolPart } from '../store/model';
import type { StoreChange } from '../store/store';
import { isRecord } from '../api/json';
import { isShellTool, ownCallOf, SHELL_ACTION } from './command';

/** At most this many messages are loaded at a time; the others wait for their turn. */
export const MAX_CALL_LOADS = 4;
/** A load ends after this long; the card keeps "Full command not available". */
export const CALL_LOAD_TIMEOUT_MS = 10_000;

/** What the loader needs of the session store (`SessionStore` has all of it). */
export interface CallLoaderStore {
  permissions(): readonly PermissionRequest[];
  messages(sessionID: string): readonly Message[];
  /** Whether a chat editor has the session open: then the store has its messages. */
  isOpen(sessionID: string): boolean;
  loadedCall(request: PermissionRequest): ToolPart | undefined;
  setLoadedCalls(sessionID: string, messageID: string, calls: readonly ToolPart[]): boolean;
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

export interface CallLoaderDeps {
  store: CallLoaderStore;
  /** The client of the running instance, if it is connected. */
  client(): Pick<ApiClient, 'message'> | undefined;
  log: { debug(message: string): void };
  /** Default `MAX_CALL_LOADS`. */
  maxLoads?: number;
  /** Default `CALL_LOAD_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** A message to load: its session and ID. */
interface Wanted {
  sessionID: string;
  messageID: string;
}

const keyOf = (sessionID: string, messageID: string) => JSON.stringify([sessionID, messageID]);

export class CallLoader {
  /**
   * The messages loaded, being loaded or queued, while a request of them is pending: each is
   * loaded once. `failed` are those whose load failed: tried again after a resync.
   */
  private readonly loads = new Map<string, 'queued' | 'running' | 'done' | 'failed'>();
  private readonly queue: Wanted[] = [];
  private readonly running = new Map<string, AbortController>();
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: CallLoaderDeps) {
    this.subscription = deps.store.onDidChange((change) => {
      if (change.reset) {
        for (const [key, state] of this.loads) if (state === 'failed') this.loads.delete(key);
      }
      if (change.reset || change.kinds.has('permissions') || change.kinds.has('sessions')) {
        this.scan();
      }
    });
    this.scan();
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
    this.queue.length = 0;
    this.loads.clear();
  }

  /** How many loads run now (for the tests: never more than `maxLoads`). */
  get active(): number {
    return this.running.size;
  }

  /**
   * Queues the message of each pending shell request whose call the store has neither in its
   * messages nor loaded, once; forgets, and aborts the load of, the messages no pending shell
   * request names any more. Linear in the pending requests.
   */
  scan(): void {
    if (this.disposed) return;
    const { store } = this.deps;
    const named = new Set<string>();
    for (const request of store.permissions()) {
      const source = request.source;
      if (request.action !== SHELL_ACTION || !source) continue;
      if (source.messageID === '' || source.toolID === '') continue;
      const key = keyOf(request.sessionID, source.messageID);
      named.add(key);
      if (this.loads.has(key)) continue;
      // An open session's events bring its calls; a call there or loaded needs no load.
      if (store.isOpen(request.sessionID)) continue;
      if (ownCallOf(store, request) !== undefined || store.loadedCall(request) !== undefined) {
        continue;
      }
      // Offline: nothing to load from; the resync after the reconnect scans again.
      if (this.deps.client() === undefined) continue;
      this.loads.set(key, 'queued');
      this.queue.push({ sessionID: request.sessionID, messageID: source.messageID });
    }
    for (const key of [...this.loads.keys()]) {
      if (named.has(key)) continue;
      this.loads.delete(key);
      // Aborted, and no longer the message's load: a new request of it loads it anew.
      const controller = this.running.get(key);
      if (controller === undefined) continue;
      this.running.delete(key);
      controller.abort();
    }
    this.pump();
  }

  /** Starts queued loads while fewer than `maxLoads` run. */
  private pump(): void {
    const max = this.deps.maxLoads ?? MAX_CALL_LOADS;
    while (this.running.size < max) {
      const next = this.queue.shift();
      if (next === undefined) return;
      const key = keyOf(next.sessionID, next.messageID);
      // Its requests settled while it waited.
      if (this.loads.get(key) !== 'queued') continue;
      void this.load(key, next);
    }
  }

  private async load(key: string, wanted: Wanted): Promise<void> {
    const { log, store } = this.deps;
    const client = this.deps.client();
    if (client === undefined) {
      // Disconnected meanwhile: loaded after the resync.
      this.loads.delete(key);
      return;
    }
    const controller = new AbortController();
    this.loads.set(key, 'running');
    this.running.set(key, controller);
    const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs ?? CALL_LOAD_TIMEOUT_MS);
    let calls: ToolPart[] | undefined;
    let failure: string | undefined;
    try {
      calls = shellCallsOf(
        await client.message(wanted.sessionID, wanted.messageID, controller.signal),
        wanted.messageID,
      );
    } catch (error) {
      failure = controller.signal.aborted
        ? 'timeout'
        : error instanceof OpenCodeError
          ? error.type
          : 'Error';
    } finally {
      clearTimeout(timer);
    }
    // Its requests settled meanwhile (`scan` aborted and forgot it, and may have started another
    // load of the message since), or the loader was disposed: nothing changes.
    const current = !this.disposed && this.running.get(key) === controller;
    if (current) this.running.delete(key);
    if (!current) {
      this.pump();
      return;
    }
    if (failure !== undefined) {
      this.loads.set(key, 'failed');
      log.debug(
        `Loading the tool calls of a permission request of session ${wanted.sessionID} failed: ${failure}`,
      );
    } else {
      this.loads.set(key, 'done');
      const kept =
        calls !== undefined && store.setLoadedCalls(wanted.sessionID, wanted.messageID, calls);
      log.debug(
        `Loaded ${String(kept ? (calls?.length ?? 0) : 0)} shell calls for permission requests of session ${wanted.sessionID}`,
      );
    }
    this.pump();
  }
}

/**
 * The shell calls of a loaded message that no longer stream (their input is whole and decoded):
 * undefined unless it is the assistant message `messageID`.
 */
export function shellCallsOf(raw: unknown, messageID: string): ToolPart[] | undefined {
  if (!isRecord(raw)) return undefined;
  const message = parseMessage(raw);
  if (message?.kind !== 'assistant' || message.id !== messageID) return undefined;
  return message.parts.filter(
    (part): part is ToolPart =>
      part.kind === 'tool' &&
      isShellTool(part.name) &&
      part.status !== 'streaming' &&
      isRecord(part.input),
  );
}
