// The permission broker (SPEC-PERM-02, -03, -08, SPEC-SUB-03): sends the user's answer to a
// permission request, and tells the requests this window answered from those answered elsewhere,
// so that the tool call that asked keeps a note in the history ("Answered in another client",
// "Withdrawn", "Allowed by your saved approval").
//
// The webview is untrusted (overview §3.4): a reply names a request ID only. The broker answers
// only a request the store has as pending in the session tree of the chat editor that asks, on the
// route of the session that asked (a subagent's own route, SPEC-SUB-03); `always` only where saving
// is offered; a deny of a step with several pending requests only with the number the user
// confirmed. Replies go per request. Log lines name the decision and the request ID, never a
// target or the feedback text (SPEC-PLAT-04).
//
// Hooks for later sub-issues: "Allow for this session" (#86) replies `once` through `reply` and
// stores a grant; unattended mode (#81) replies `once` through it too.
// No VS Code API here: the unit tests drive it with a real store and a fake client.
import type { ApiClient } from '../api/client';
import { OpenCodeError } from '../api/errors';
import { MAX_FEEDBACK_LENGTH } from '../chat/protocol';
import type { Translate } from '../instance/messages';
import type {
  PermissionNote,
  PermissionRequest,
  PermissionSettlement,
  SettledPermission,
} from '../store/model';
import type { StoreChange } from '../store/store';

/** What the user can answer (SPEC-PERM-02); "Allow for this session" comes with #86. */
export type Decision = 'once' | 'always' | 'reject';

/** How many requests the broker remembers it answered or expects a cascade for. */
const REMEMBERED = 1000;

export type ReplyOutcome = { ok: true } | { ok: false; error: string };

/**
 * Whether "Save for this project" (`always`) is offered: never for edit requests (a saved edit
 * approval would skip review "per change", owner decision 4), never when a saved pattern is `*`
 * (every read or edit of the project, decision 17), and not without patterns. Shell keeps it
 * (`npm test *`).
 */
export function canSave(request: PermissionRequest): boolean {
  return (
    request.action !== 'edit' &&
    request.save.length > 0 &&
    !request.save.some((pattern) => ONLY_WILDCARDS.test(pattern))
  );
}

/** A pattern of wildcards and blanks only (`*`, `* *`, `?*`): it allows everything of the action. */
const ONLY_WILDCARDS = /^[\s*?]*$/;

/**
 * The pending requests of the step `request` belongs to, itself included, in arrival order: those
 * of its session with the same assistant message (`source.messageID`). One `reject` settles them
 * all (SPEC-PERM-08, 2.4.1–2.4.3).
 */
export function stepOf(
  requests: readonly PermissionRequest[],
  request: PermissionRequest,
): PermissionRequest[] {
  const messageID = request.source?.messageID;
  if (messageID === undefined || messageID === '') return [request];
  return requests.filter(
    (other) =>
      other.id === request.id ||
      (other.sessionID === request.sessionID && other.source?.messageID === messageID),
  );
}

/** What the broker needs of the session store (`SessionStore` has all of it). */
export interface BrokerStore {
  permission(id: string): PermissionRequest | undefined;
  permissions(): readonly PermissionRequest[];
  descendants(id: string): { id: string }[];
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
  permissionNote(messageID: string, toolID: string): PermissionNote | undefined;
  setPermissionNote(request: PermissionRequest, note: PermissionNote): void;
  withdrawPermissions(candidates: readonly string[], rawListed: []): void;
}

export interface BrokerDeps {
  store: BrokerStore;
  /** The client of the running instance, if it is connected. */
  client(): Pick<ApiClient, 'replyPermission'> | undefined;
  log: { debug(message: string): void; warn(message: string): void };
  t: Translate;
}

export interface ReplyOptions {
  /** Feedback for the agent, with `reject` only: the agent gets it and goes on (decision 18). */
  message?: string;
  /**
   * With `reject`: the IDs of the requests of the step the user confirmed to deny, the answered one
   * included (SPEC-PERM-08). Needed when the step has more than one pending request.
   */
  step?: readonly string[];
}

/** A map that forgets its oldest entries. */
class Recent<V> extends Map<string, V> {
  override set(key: string, value: V): this {
    this.delete(key);
    super.set(key, value);
    if (this.size > REMEMBERED) {
      const oldest = this.keys().next().value;
      if (oldest !== undefined) this.delete(oldest);
    }
    return this;
  }
}

export class PermissionBroker {
  /** Replies on their way, by request. */
  private readonly inFlight = new Map<string, Decision>();
  /**
   * How a request is expected to settle because of this window: its own replies (from the 200
   * until the event), and a reject's cascade to the other requests of the step (from the send). A
   * settlement that matches gets no note, nor does a withdrawal (a resync after a dropped stream,
   * a Stop): this window answered it.
   */
  private readonly expected = new Recent<PermissionSettlement>();
  /**
   * Requests this window waits to see settled: replied (200) or in the cascade of a deny on its
   * way. Their cards wait ("Sending..."), and a second answer sends nothing.
   */
  private readonly waiting = new Set<string>();
  /** Settlements that came while the reply to the request was on its way: judged when it ends. */
  private readonly early = new Map<string, SettledPermission>();
  private readonly listeners = new Set<(requestID: string) => void>();
  private readonly subscription: { dispose(): void };

  constructor(private readonly deps: BrokerDeps) {
    this.subscription = deps.store.onDidChange((change) => {
      for (const settled of change.settled) this.settled(settled);
    });
  }

  dispose(): void {
    this.subscription.dispose();
    this.listeners.clear();
  }

  /**
   * The pending request `requestID` if it belongs to the session tree of `rootID` (the session of
   * a chat editor and its subagents, SPEC-SUB-03); undefined for any other ID.
   */
  pendingIn(rootID: string, requestID: string): PermissionRequest | undefined {
    const request = this.deps.store.permission(requestID);
    if (!request) return undefined;
    if (request.sessionID === rootID) return request;
    return this.deps.store.descendants(rootID).some((d) => d.id === request.sessionID)
      ? request
      : undefined;
  }

  /**
   * A reply to the request is on its way, or answered it and its event has not come yet, or a deny
   * of another request of its step is on its way: its card waits.
   */
  replying(requestID: string): boolean {
    return this.inFlight.has(requestID) || this.waiting.has(requestID);
  }

  /** Called when {@link replying} of a request changed. */
  onDidChangeReplying(listener: (requestID: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * Answers a pending request of the chat editor of `rootID`. A request that is not pending there
   * is ignored (it went meanwhile, or the ID is not one of the tree). A request that OpenCode no
   * longer has (404) counts as answered in another client, not as an error (SPEC-PERM-08).
   */
  async reply(
    rootID: string,
    requestID: string,
    decision: Decision,
    options: ReplyOptions = {},
  ): Promise<ReplyOutcome> {
    const { t, store, log } = this.deps;
    const request = this.pendingIn(rootID, requestID);
    if (!request) {
      log.debug('Ignored a reply to a permission request that is not pending in this chat editor');
      return { ok: true };
    }
    // A second click while the first is on its way, or before its event came.
    if (this.replying(request.id)) return { ok: true };
    if (decision === 'always' && !canSave(request)) {
      return { ok: false, error: t('This request cannot be saved for the project.') };
    }
    const step = stepOf(store.permissions(), request);
    if (decision === 'reject' && step.length > 1 && !sameIDs(step, options.step)) {
      return {
        ok: false,
        error: t('The requests of this step changed. Check them and deny again.'),
      };
    }
    const message = decision === 'reject' ? options.message?.trim() : undefined;
    if (message !== undefined && message.length > MAX_FEEDBACK_LENGTH) {
      return {
        ok: false,
        error: t('The feedback is too long: {0} characters at most.', MAX_FEEDBACK_LENGTH),
      };
    }
    const client = this.deps.client();
    if (!client) {
      return {
        ok: false,
        error: t('Not connected to OpenCode. Answer again once it is connected.'),
      };
    }
    const cascade = decision === 'reject' ? step.filter((other) => other.id !== request.id) : [];
    this.inFlight.set(request.id, decision);
    for (const other of cascade) {
      this.expected.set(other.id, 'reject');
      this.waiting.add(other.id);
    }
    this.changed(request.id, ...cascade.map((other) => other.id));
    try {
      await client.replyPermission(
        request.sessionID,
        request.id,
        message === undefined || message === '' ? { decision } : { decision, message },
      );
      log.debug(`Replied ${decision} to permission request ${request.id}`);
      this.expected.set(request.id, decision);
      this.inFlight.delete(request.id);
      // The card waits for the event (or the settlement that came meanwhile).
      if (store.permission(request.id)) this.waiting.add(request.id);
      this.judgeEarly(request.id);
      return { ok: true };
    } catch (error) {
      this.inFlight.delete(request.id);
      if (
        error instanceof OpenCodeError &&
        error.status === 404 &&
        error.type === 'PermissionNotFoundError'
      ) {
        log.debug(`Permission request ${request.id} was answered elsewhere`);
        // A settlement that came meanwhile says how; the other requests of the step were not
        // denied from here, so they are no longer expected.
        const early = this.early.get(request.id);
        this.early.delete(request.id);
        if (early) this.settled(early);
        else if (store.permission(request.id)) {
          // Its `permission.replied` may never come (it was missed): the card goes now, noted as
          // answered elsewhere, unless this window had already answered it (a cascade of its own).
          if (!this.expected.has(request.id)) this.note(request, 'answered-elsewhere');
          store.withdrawPermissions([request.id], []);
        }
        this.release(cascade);
        return { ok: true };
      }
      this.release(cascade);
      this.judgeEarly(request.id);
      const type = error instanceof OpenCodeError ? error.type : 'Error';
      log.warn(`Replying to a permission request failed: ${type}`);
      const reported = error instanceof Error ? error.message : String(error);
      return { ok: false, error: t('The answer was not sent. OpenCode reported: {0}', reported) };
    } finally {
      this.changed(request.id, ...cascade.map((other) => other.id));
    }
  }

  /** A deny that did not go: the other requests of its step are no longer expected to settle. */
  private release(cascade: readonly PermissionRequest[]): void {
    for (const other of cascade) {
      if (!this.waiting.delete(other.id)) continue;
      this.expected.delete(other.id);
    }
  }

  private changed(...requestIDs: string[]): void {
    for (const id of requestIDs) for (const listener of [...this.listeners]) listener(id);
  }

  /** A request stopped being pending: a note unless this window answered it. */
  private settled(settled: SettledPermission): void {
    const { id } = settled.request;
    if (this.inFlight.has(id)) {
      this.early.set(id, settled);
      return;
    }
    const expected = this.expected.get(id);
    this.expected.delete(id);
    if (this.waiting.delete(id)) this.changed(id);
    // This window answered it: as expected, or withdrawn before its event came.
    if (expected !== undefined && (expected === settled.how || settled.how === 'withdrawn')) {
      return;
    }
    // A note this window already set (a 404) wins over the withdrawal that follows it.
    const { source } = settled.request;
    if (
      settled.how === 'withdrawn' &&
      source &&
      this.deps.store.permissionNote(source.messageID, source.toolID) !== undefined
    ) {
      return;
    }
    this.note(settled.request, noteOf(settled.how));
  }

  /** The reply ended: a settlement that came meanwhile is judged now. */
  private judgeEarly(requestID: string): void {
    const early = this.early.get(requestID);
    if (!early) return;
    this.early.delete(requestID);
    this.settled(early);
  }

  private note(request: PermissionRequest, note: PermissionNote): void {
    this.deps.store.setPermissionNote(request, note);
  }
}

/** Whether `confirmed` names exactly the requests of the step. */
function sameIDs(step: readonly PermissionRequest[], confirmed?: readonly string[]): boolean {
  if (confirmed?.length !== step.length) return false;
  const ids = new Set(confirmed);
  return ids.size === step.length && step.every((request) => ids.has(request.id));
}

/** The note of a request that settled without this window's answer. */
function noteOf(how: PermissionSettlement): PermissionNote {
  switch (how) {
    case 'withdrawn':
      return 'withdrawn';
    // The cascade of an `always`: the event does not tell it from another client's `always`.
    case 'always':
      return 'saved-approval';
    default:
      return 'answered-elsewhere';
  }
}
