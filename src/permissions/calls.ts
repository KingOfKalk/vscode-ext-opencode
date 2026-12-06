// The tool calls of pending shell requests whose session has no open chat editor (#145,
// SPEC-PERM-02): the store keeps messages of open sessions only (store.ts), so a subagent's shell
// request would show "Full command not available" on its card. While the request is pending,
// `GET /api/session/{sessionID}/message/{messageID}` has its message with the tool calls and their
// decoded input; each call is `called` before its permission is asked (2.4.1–2.4.3,
// `probes-permissions` "SPEC-PERM-02 (#145): …"). This loads it and hands the store the shell
// calls (`SessionStore.setLoadedCalls`).
//
// What loaded data can do is bounded the same way as an open chat's (`listingOf`, #135):
// - it is only ever read through `toolCallOf` (command.ts): the card (`viewPending`), the broker
//   and the grants see one call, with the checks of `shellInputOfCall`. A call of another tool, a
//   call ID the message does not have or has twice, a message of another ID, or an input that is
//   no record or no command keeps "Full command not available";
// - only shell calls that are `running` are kept (their input is whole), and of them only what the
//   card reads: no output, no metadata;
// - a load that ends after its requests settled or were withdrawn, or after a resync, changes
//   nothing (the store keeps calls only for a message with a pending request); it is aborted then;
// - the store drops a request's call when the request settles, and the message's calls once none
//   of its requests is pending; a reload only adds calls, never replaces one.
// Which sessions: those not open whose parent, or an ancestor further up, has an open chat editor
// (a subagent's requests show there), and those with a shell grant of this window (it answers
// their requests from the command). Other sessions of the instance (another client's) are never
// loaded.
// Cost: one load per message (`source.messageID`: a step's requests share it), at most
// `MAX_CALL_LOADS` at a time, the others queued in arrival order; each ends after
// `CALL_LOAD_TIMEOUT_MS`. A request whose call the load did not have and that came after the load
// was sent loads the message again: the requests that come during a load share one reload, at most
// `MAX_CALL_RELOADS` per message. A load that failed or timed out is not tried again while its
// requests are pending, but after a resync (the connection came back), which also ends the loads
// under way. Logs name session IDs and counts, never a command or any message content
// (SPEC-PLAT-04).
// No VS Code API here: the unit tests drive it with a real store and a fake client.
import type { ApiClient } from '../api/client';
import { OpenCodeError } from '../api/errors';
import { isRecord } from '../api/json';
import { type Message, parseMessage, type PermissionRequest, type ToolPart } from '../store/model';
import type { StoreChange } from '../store/store';
import { isShellTool, ownCallOf, SHELL_ACTION } from './command';

/** At most this many messages are loaded at a time; the others wait for their turn. */
export const MAX_CALL_LOADS = 4;
/** A load ends after this long; the card keeps "Full command not available". */
export const CALL_LOAD_TIMEOUT_MS = 10_000;
/** A message is loaded again at most this many times, for requests that came after its load. */
export const MAX_CALL_RELOADS = 3;

/** What the loader needs of the session store (`SessionStore` has all of it). */
export interface CallLoaderStore {
  permissions(): readonly PermissionRequest[];
  messages(sessionID: string): readonly Message[];
  /** Whether a chat editor has the session open: then the store has its messages. */
  isOpen(sessionID: string): boolean;
  /** The sessions from `sessionID` up to its root, `sessionID` first. */
  ancestry(sessionID: string): string[];
  loadedCall(request: PermissionRequest): ToolPart | undefined;
  setLoadedCalls(sessionID: string, messageID: string, calls: readonly ToolPart[]): number;
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

export interface CallLoaderDeps {
  store: CallLoaderStore;
  /** The client of the running instance, if it is connected. */
  client(): Pick<ApiClient, 'message'> | undefined;
  log: { debug(message: string): void };
  /** The session grants of this window: a session with a shell grant is loaded too. */
  grants?: { hasGrant(sessionID: string, action: string): boolean };
  /** Default `MAX_CALL_LOADS`. */
  maxLoads?: number;
  /** Default `CALL_LOAD_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** The loads of one message while a request of it is pending. */
interface MessageLoads {
  sessionID: string;
  messageID: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  /** The pending requests of the message when its last load was sent. */
  sent: Set<string>;
  /** How many loads after the first were queued. */
  reloads: number;
}

const keyOf = (sessionID: string, messageID: string) => JSON.stringify([sessionID, messageID]);

export class CallLoader {
  /** By message (`keyOf`), while a pending shell request of a loaded session names it. */
  private readonly loads = new Map<string, MessageLoads>();
  /** Keys of the messages to load, in arrival order; a key that is no longer queued is skipped. */
  private readonly queue: string[] = [];
  /** The loads under way: the controller of the current load of each message. */
  private readonly running = new Map<string, AbortController>();
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: CallLoaderDeps) {
    this.subscription = deps.store.onDidChange((change) => {
      if (change.reset) this.restart();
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
   * A resync: the loads under way end (one that hung before the reconnect would leave its card
   * without the command), and those that failed, are queued or ran are forgotten, so `scan` loads
   * their messages again. Messages loaded before keep their calls in the store.
   */
  private restart(): void {
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
    for (const [key, loads] of this.loads) if (loads.state !== 'done') this.loads.delete(key);
  }

  /**
   * Queues the message of each pending shell request of a session it loads (`loadsSession`) whose
   * call the store has neither in its messages nor loaded: once, and again (`MAX_CALL_RELOADS`) for
   * a request that came after the last load was sent. Forgets, and aborts the load of, the
   * messages no such request names any more. Call it when the open chat editors or the grants
   * change. Linear in the pending requests.
   */
  scan(): void {
    if (this.disposed) return;
    const { store } = this.deps;
    const connected = this.deps.client() !== undefined;
    const named = new Set<string>();
    const sessions = new Map<string, boolean>();
    for (const request of store.permissions()) {
      const source = request.source;
      if (request.action !== SHELL_ACTION || !source) continue;
      if (source.messageID === '' || source.toolID === '') continue;
      let wanted = sessions.get(request.sessionID);
      if (wanted === undefined) {
        wanted = this.loadsSession(request.sessionID);
        sessions.set(request.sessionID, wanted);
      }
      if (!wanted) continue;
      const key = keyOf(request.sessionID, source.messageID);
      named.add(key);
      if (ownCallOf(store, request) !== undefined || store.loadedCall(request) !== undefined) {
        continue;
      }
      // Offline: nothing to load from; the resync after the reconnect scans again.
      if (!connected) continue;
      const loads = this.loads.get(key);
      if (loads === undefined) {
        this.loads.set(key, {
          sessionID: request.sessionID,
          messageID: source.messageID,
          state: 'queued',
          sent: new Set(),
          reloads: 0,
        });
        this.queue.push(key);
      } else if (
        loads.state === 'done' &&
        !loads.sent.has(request.id) &&
        loads.reloads < MAX_CALL_RELOADS
      ) {
        // Came after the last load was sent: one reload for all that came meanwhile.
        loads.state = 'queued';
        loads.reloads++;
        this.queue.push(key);
      }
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

  /**
   * Whether the requests of a session are loaded: not open (its events bring its calls), and a
   * subagent of an open chat editor's session, or a session with a shell grant of this window.
   */
  private loadsSession(sessionID: string): boolean {
    const { store, grants } = this.deps;
    if (store.isOpen(sessionID)) return false;
    if (grants?.hasGrant(sessionID, SHELL_ACTION) === true) return true;
    return store
      .ancestry(sessionID)
      .slice(1)
      .some((id) => store.isOpen(id));
  }

  /** Starts queued loads while fewer than `maxLoads` run. */
  private pump(): void {
    const max = this.deps.maxLoads ?? MAX_CALL_LOADS;
    while (this.running.size < max) {
      const key = this.queue.shift();
      if (key === undefined) return;
      const loads = this.loads.get(key);
      // Its requests settled while it waited, or it runs already.
      if (loads?.state !== 'queued') continue;
      void this.load(key, loads);
    }
  }

  private async load(key: string, loads: MessageLoads): Promise<void> {
    const { log, store } = this.deps;
    const client = this.deps.client();
    if (client === undefined) {
      // Disconnected meanwhile: loaded after the resync.
      this.loads.delete(key);
      return;
    }
    const { sessionID, messageID } = loads;
    const controller = new AbortController();
    loads.state = 'running';
    loads.sent = new Set(
      store
        .permissions()
        .filter(
          (request) => request.sessionID === sessionID && request.source?.messageID === messageID,
        )
        .map((request) => request.id),
    );
    this.running.set(key, controller);
    const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs ?? CALL_LOAD_TIMEOUT_MS);
    let calls: ToolPart[] | undefined;
    let failure: string | undefined;
    try {
      calls = shellCallsOf(
        await client.message(sessionID, messageID, controller.signal),
        messageID,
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
    // load of the message since), a resync ended it, or the loader was disposed: nothing changes.
    const current =
      !this.disposed && this.running.get(key) === controller && this.loads.get(key) === loads;
    if (current) this.running.delete(key);
    if (!current) {
      this.pump();
      return;
    }
    if (failure !== undefined) {
      loads.state = 'failed';
      log.debug(
        `Loading the tool calls of a permission request of session ${sessionID} failed: ${failure}`,
      );
      this.pump();
      return;
    }
    loads.state = 'done';
    const added = calls === undefined ? 0 : store.setLoadedCalls(sessionID, messageID, calls);
    log.debug(
      `Loaded ${String(added)} shell calls for permission requests of session ${sessionID}`,
    );
    // A request that came during the load and whose call it did not have: one reload.
    this.scan();
  }
}

/**
 * The shell calls of a loaded message that are `running` (their input is whole and decoded), with
 * only what the card reads: undefined unless it is the assistant message `messageID`. A call ID
 * the message has more than once is kept for none of them.
 */
export function shellCallsOf(raw: unknown, messageID: string): ToolPart[] | undefined {
  if (!isRecord(raw)) return undefined;
  const message = parseMessage(raw);
  if (message?.kind !== 'assistant' || message.id !== messageID) return undefined;
  const counts = new Map<string, number>();
  for (const part of message.parts) {
    if (part.kind === 'tool') counts.set(part.id, (counts.get(part.id) ?? 0) + 1);
  }
  const calls: ToolPart[] = [];
  for (const part of message.parts) {
    if (part.kind !== 'tool' || counts.get(part.id) !== 1) continue;
    if (!isShellTool(part.name) || part.status !== 'running' || !isRecord(part.input)) continue;
    calls.push({
      kind: 'tool',
      id: part.id,
      name: part.name,
      status: part.status,
      state: part.state,
      input: part.input,
      time: { ...part.time },
    });
  }
  return calls;
}
