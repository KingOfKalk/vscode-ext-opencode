// The permission broker (SPEC-PERM-02, -03, -08, SPEC-SUB-03): sends the user's answer to a
// permission request, and tells the requests this window answered from those answered elsewhere,
// so that the tool call that asked keeps a note in the history ("Answered in another client",
// "Withdrawn", "Allowed by your saved approval").
//
// The webview is untrusted (overview §3.4): a reply names a request ID only. The broker answers
// only a request the store has as pending in the session tree of the chat editor that asks, on the
// route of the session that asked (a subagent's own route, SPEC-SUB-03); `always` only where saving
// is offered; a deny of a step with several pending requests only with the number the user
// confirmed. Replies go per request, also "Allow all" of a card of several requests (#98): a list of
// `once` replies the broker checks one by one; of a shell card that lists fewer commands than it
// allows, only as the user confirmed it in the card (#135). Log lines name the decision and the
// request IDs, never a target or the feedback text (SPEC-PLAT-04).
//
// Unattended mode (#81, SPEC-PERM-04) replies `once` through `approveUnattended`, with the same
// checks and the same handling of a request answered elsewhere meanwhile (a 404 is no error); it
// never replies `always` and adds no rule. Its log line names the tool and the request ID only.
//
// "Allow for this session" (#86, SPEC-PERM-02) replies `once` to the requests of the card, as
// "Allow once" or "Allow all" does, and stores a session grant of the patterns the card showed
// (`allowForSession`, grants.ts). The requests a grant covers later are answered `once` through
// `approveByGrant`, as `approveUnattended` does, with the note "Allowed for this session"; its log
// line names the request ID only.
// No VS Code API here: the unit tests drive it with a real store and a fake client.
import type { ApiClient } from '../api/client';
import { OpenCodeError } from '../api/errors';
import { MAX_FEEDBACK_LENGTH, MAX_STEP, PENDING_LIST_LENGTH } from '../chat/protocol';
import type { Translate } from '../instance/messages';
import { plural } from '../plural';
import type {
  Message,
  PermissionNote,
  PermissionRequest,
  PermissionSettlement,
  SettledPermission,
  ToolPart,
} from '../store/model';
import type { StoreChange } from '../store/store';
import { canSaveCommand, SHELL_ACTION, type ShellInput, shellInputOf } from './command';
import { cardGrantPatterns, type SessionGrants } from './grants';
import { REJECTED_DEFAULT, reviewListingOf } from './held';
import type { GuardResult } from '../review/heldFiles';

/**
 * What the user can answer (SPEC-PERM-02). "Allow for this session" is `once` plus a grant
 * (`allowForSession`): OpenCode gets `once`, never `always`.
 */
export type Decision = 'once' | 'always' | 'reject';

/**
 * How many settled requests the broker remembers it answered or expected a cascade for. Those of a
 * reply on its way, of a cascade on its way and of an "Allow all" or Save that runs are kept
 * whatever their number (#98): an `always` of a card of `MAX_STEP` requests evicts none of them.
 */
export const REMEMBERED = 2 * MAX_STEP;

export type ReplyOutcome = { ok: true } | { ok: false; error: string };

/** A reply that OpenCode took (`sent`), or one that needed none or went nowhere. */
type Answered = { ok: true; sent?: true } | { ok: false; error: string };

/**
 * How an automatic approval went (SPEC-PERM-04): `approved` (OpenCode took the `once`), `settled`
 * (nothing to send: answered elsewhere meanwhile, withdrawn, or a reply of this window is on its
 * way), `offline` (no connection: nothing sent), `failed` (OpenCode refused it; the card stays).
 */
export type AutoOutcome = 'approved' | 'settled' | 'offline' | 'failed';

/**
 * Whether "Save for this project" (`always`) is offered: never for edit requests (a saved edit
 * approval would skip review "per change", owner decision 4), never when a saved pattern is `*`
 * (every read or edit of the project, decision 17), and not without patterns. Shell keeps it
 * (`npm test *`), but only for a command OpenCode asks about in full (`canSaveCommand`, #138).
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

/**
 * The key of the card a request is shown on (#98): the requests of one session, one step
 * (`source.messageID`) and one action share a card. Undefined for a request without a step: it is
 * a card of its own.
 */
export function groupKeyOf(request: PermissionRequest): string | undefined {
  const messageID = request.source?.messageID;
  if (messageID === undefined || messageID === '') return undefined;
  return JSON.stringify([request.sessionID, messageID, request.action]);
}

/** The shell input of a request (`shellInputOf`), as the caller looks it up. */
export type ShellInputOf = (request: PermissionRequest) => ShellInput | undefined;

/** What a card shows of its requests (issue 135, `listingOf`). */
export interface CardListing {
  /**
   * Of each request the card lists, in order: `command` (a shell request with its input: its whole
   * command, #138), else how many of its resources it lists. A shell card lists its first
   * `PENDING_LIST_LENGTH` requests, another card all of them.
   */
  listed: (number | 'command')[];
  /** The requests it does not show in full. */
  unlisted: PermissionRequest[];
}

/**
 * What a card shows of its requests (issue 135): the one place that decides it, for `viewPending`,
 * which renders it, and the broker, which refuses to allow or save what the card did not show.
 * A shell card lists the first `PENDING_LIST_LENGTH` requests, each by its whole command where its
 * input is there (`shellInput`), else by its resources; another card lists resources. The
 * resources of a card share one budget of `PENDING_LIST_LENGTH`, then "and N more": a request
 * with a resource after it is not shown in full, so is every request after the first
 * `PENDING_LIST_LENGTH` of a shell card. A request without resources (and, on a shell card, without
 * its input) has nothing a card could show of it, wherever it is: the card's count and its tool
 * name it, as they name every request, so it counts as shown. Linear in the number of requests.
 */
export function listingOf(
  card: readonly PermissionRequest[],
  shellInput: ShellInputOf,
): CardListing {
  const shell = card[0]?.action === SHELL_ACTION;
  const listed: CardListing['listed'] = [];
  const unlisted: PermissionRequest[] = [];
  let left = PENDING_LIST_LENGTH;
  for (const [index, request] of card.entries()) {
    if (shell && index >= PENDING_LIST_LENGTH) {
      unlisted.push(request);
      continue;
    }
    if (shell && shellInput(request) !== undefined) {
      listed.push('command');
      continue;
    }
    const shown = Math.min(request.resources.length, left);
    left -= shown;
    listed.push(shown);
    if (shown < request.resources.length) unlisted.push(request);
  }
  return { listed, unlisted };
}

/**
 * The patterns of "Save for this project" that a card does not show (issue 135): it lists the first
 * `PENDING_LIST_LENGTH` of its requests' patterns, each once, then "and N more" (`viewPending`).
 */
export function listedPatterns(card: readonly PermissionRequest[]): {
  listed: Set<string>;
  more: number;
} {
  const listed = new Set<string>();
  let more = 0;
  for (const pattern of new Set(card.flatMap((request) => request.save))) {
    if (listed.size < PENDING_LIST_LENGTH) listed.add(pattern);
    else more++;
  }
  return { listed, more };
}

/**
 * The cards of `requests` in the order of their first requests (#98): the requests of one session,
 * step and action together, in arrival order, at most `MAX_STEP` on one card (the next ones start
 * another). A request without a step is a card of its own. Linear in the number of requests.
 */
export function groupsOf(requests: readonly PermissionRequest[]): PermissionRequest[][] {
  const groups: PermissionRequest[][] = [];
  const open = new Map<string, PermissionRequest[]>();
  for (const request of requests) {
    const key = groupKeyOf(request);
    if (key === undefined) {
      groups.push([request]);
      continue;
    }
    let group = open.get(key);
    if (group === undefined || group.length >= MAX_STEP) {
      group = [];
      open.set(key, group);
      groups.push(group);
    }
    group.push(request);
  }
  return groups;
}

/** Whether two requests belong on one card: the same session, step and action (#98). */
export function sameGroup(a: PermissionRequest, b: PermissionRequest): boolean {
  if (a.id === b.id) return true;
  const key = groupKeyOf(a);
  return key !== undefined && key === groupKeyOf(b);
}

/** What the broker needs of the session store (`SessionStore` has all of it). */
export interface BrokerStore {
  /** The messages of a session: the tool call of a shell request (`canSaveCommand`, #138). */
  messages(sessionID: string): readonly Message[];
  /** The tool call loaded for a pending shell request of a session not open here (#145). */
  loadedCall(request: PermissionRequest): ToolPart | undefined;
  permission(id: string): PermissionRequest | undefined;
  /** A session's record: its folder, for the paths of a review card (#358). */
  session?(id: string): { directory?: string } | undefined;
  permissions(): readonly PermissionRequest[];
  descendants(id: string): { id: string }[];
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
  permissionNote(messageID: string, toolID: string): PermissionNote | undefined;
  setPermissionNote(request: PermissionRequest, note: PermissionNote, feedback?: string): void;
  withdrawPermissions(candidates: readonly string[], rawListed: []): void;
}

export interface BrokerDeps {
  store: BrokerStore;
  /** The client of the running instance, if it is connected. */
  client(): Pick<ApiClient, 'replyPermission'> | undefined;
  log: { debug(message: string): void; info(message: string): void; warn(message: string): void };
  t: Translate;
  /** The display language (`env.language`), for the plural forms; English if not given. */
  language?: string;
  /** The session grants ("Allow for this session", #86); without them it is never offered. */
  grants?: Pick<SessionGrants, 'offers' | 'fits' | 'grant'>;
  /**
   * An edit request held for review in "per change" (perChange.ts, SPEC-PERM-06): never answered
   * automatically (unattended, a grant), never saved (`always`); only the user's own `once` or
   * `reject` answers it.
   */
  held?(request: PermissionRequest): boolean;
  /**
   * The data-loss guard of a held edit (`HeldFiles.check`, SPEC-CHG-09, #358): which of its files
   * changed since the agent proposed it or cannot be checked, read fresh. Without it, none.
   */
  guard?(request: PermissionRequest): Promise<GuardResult>;
  /**
   * Whether a request may be allowed (`once`, `always`): false for a held edit whose check against
   * its agent's rules has not passed yet (`PerChangeRules.allowable`, M3). A reject always goes.
   */
  allowable?(request: PermissionRequest): boolean;
  /**
   * Whether that check keeps failing or cannot pass as things are (`PerChangeRules.checkFailing`,
   * N8): the refusal then says only Reject goes, not "in a moment".
   */
  checkFailing?(request: PermissionRequest): boolean;
  /**
   * The record of held edits accepted on their cards in this window (`PerChangeReview`, #359): told
   * right before Accept sends `once` (so a reload in between keeps it), and taken back when the
   * reply did not go. Only these calls can count as reviewed in the task result (decision 1).
   */
  acceptedEdits?: {
    accepted(request: PermissionRequest): void;
    forget(request: PermissionRequest): void;
  };
}

/** What the user confirmed on a review card before Accept (#358); only the webview passes it. */
export interface AcceptOptions {
  /** The card does not show the change in full, and the user accepted anyway (`reviewListingOf`). */
  unlisted?: true;
  /**
   * The files the card showed as changed since the agent proposed the edit or not to be checked
   * (their indexes), which the user accepted overwriting.
   */
  overwrite?: readonly number[];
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

export interface ReplyAllOptions {
  /**
   * The user confirmed in the card that it does not show every request it allows, or every pattern
   * it saves (issue 135, `listingOf`, `listedPatterns`). Without it such an "Allow all" or Save is
   * refused, from the webview, the Command Palette or any caller of the command alike; only the
   * webview's confirmation passes it (editors.ts).
   */
  unlisted?: true;
}

/** A map that forgets its oldest entries, except those `keep` names (#98). */
class Recent<V> extends Map<string, V> {
  constructor(private readonly keep: (key: string) => boolean) {
    super();
  }

  override set(key: string, value: V): this {
    this.delete(key);
    super.set(key, value);
    if (this.size > REMEMBERED) {
      for (const oldest of this.keys()) {
        if (this.keep(oldest)) continue;
        this.delete(oldest);
        break;
      }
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
  private readonly expected = new Recent<PermissionSettlement>((id) => this.replying(id));
  /**
   * Requests this window waits to see settled: replied (200) or in the cascade of a deny on its
   * way. Their cards wait ("Sending..."), and a second answer sends nothing.
   */
  private readonly waiting = new Set<string>();
  /**
   * The requests of an "Allow all" (or a card's Save) that wait for their turn (#98): their card
   * waits too, and a second answer sends nothing.
   */
  private readonly queued = new Set<string>();
  /** Settlements that came while the reply to the request was on its way: judged when it ends. */
  private readonly early = new Map<string, SettledPermission>();
  private readonly listeners = new Set<(requestID: string) => void>();
  private readonly subscription: { dispose(): void };
  /** The held requests whose call says "Waiting for your review" (#358). */
  private readonly markedHeld = new Set<string>();
  /** Accepts whose data-loss guard reads the files: a second Accept meanwhile sends nothing. */
  private readonly checking = new Set<string>();

  constructor(private readonly deps: BrokerDeps) {
    this.subscription = deps.store.onDidChange((change) => {
      for (const settled of change.settled) this.settled(settled);
      this.markHeld();
    });
    // Held requests pending before this broker existed (a reload).
    this.markHeld();
  }

  /**
   * The held edits (#358): the call that asked says "Waiting for your review" while its request is
   * held, and so does its parent's subagent row (the latest note). Once per request.
   */
  private markHeld(): void {
    if (!this.deps.held) return;
    const pending = new Set<string>();
    for (const request of this.deps.store.permissions()) {
      if (!this.deps.held(request)) continue;
      pending.add(request.id);
      // Answered from here and not settled yet: its own note (accepted, rejected) stays.
      if (this.markedHeld.has(request.id) || this.replying(request.id)) continue;
      this.markedHeld.add(request.id);
      this.note(request, 'review-waiting');
    }
    for (const id of [...this.markedHeld]) if (!pending.has(id)) this.markedHeld.delete(id);
  }

  /** Whether `request` is held for review (#358): only Accept and Reject of its card answer it. */
  private isHeld(request: PermissionRequest): boolean {
    return this.deps.held?.(request) === true;
  }

  /**
   * Accept of a review card (SPEC-CHG-09, #358): replies `once` to a held edit request pending in
   * the chat editor of `rootID`, on the route of the session that asked. Refused for a request that
   * is not held (a permission card answers it), for a card that does not show the change in full
   * unless the user confirmed that on it (`unlisted`, `reviewListingOf`), and for a file that changed
   * since the agent proposed the edit unless the user confirmed overwriting it (`overwrite`; the
   * guard reads the files again first). Both confirmations come from the webview only. The log line
   * names the request ID only.
   */
  async accept(
    rootID: string,
    requestID: string,
    options: AcceptOptions = {},
  ): Promise<ReplyOutcome> {
    const { t, log } = this.deps;
    const request = this.pendingIn(rootID, requestID);
    if (!request) {
      log.debug('Ignored an Accept of a request that is not pending in this chat editor');
      return { ok: true };
    }
    if (this.replying(request.id)) return { ok: true };
    if (!this.isHeld(request)) {
      return { ok: false, error: t('This request is not held for review. Answer it on its card.') };
    }
    // Its check against its agent's rules has not passed (#357, M3): the card shows it as waiting,
    // or as failing (only Reject goes).
    const unchecked = this.unchecked([request]);
    if (unchecked !== undefined) {
      log.debug(`Accept of held edit request ${request.id} waits for its rule check`);
      return { ok: false, error: unchecked };
    }
    const directory = this.deps.store.session?.(request.sessionID)?.directory;
    if (reviewListingOf(request, directory).unshown > 0 && options.unlisted !== true) {
      return {
        ok: false,
        error: t(
          'This card does not show all of this change. Accept on the card and confirm there.',
        ),
      };
    }
    if (!this.deps.client()) {
      return {
        ok: false,
        error: t('Not connected to OpenCode. Answer again once it is connected.'),
      };
    }
    // The files that changed or cannot be checked must all be among those the user confirmed
    // overwriting on the card (not only as many): a file that changed since is refused, and the
    // card shows it.
    // The refusal says why: a file changed, one is not UTF-8, one cannot be checked (or is past the
    // first files the guard reads), or the guard itself failed.
    let refused: string | undefined;
    if (this.deps.guard) {
      this.checking.add(request.id);
      this.changed(request.id);
      try {
        const found = await this.deps.guard(request);
        const confirmed = new Set(options.overwrite ?? []);
        const missing = found.risky.filter((index) => !confirmed.has(index));
        if (missing.some((index) => found.changed.includes(index))) {
          refused = t(
            'A file of this change changed since the agent proposed it. Accept on the card and confirm there.',
          );
        } else if (
          missing.length > 0 &&
          missing.every((index) => found.lossy.includes(index)) &&
          (found.untracked === 0 || options.unlisted === true)
        ) {
          refused = t(
            'A file of this change is not UTF-8: accepting replaces bytes the card cannot show. Accept on the card and confirm there.',
          );
        } else if (missing.length > 0 || (found.untracked > 0 && options.unlisted !== true)) {
          refused = t(
            'A file of this change cannot be checked for changes of yours. Accept on the card and confirm there.',
          );
        }
      } catch {
        // Not known: over-warn, never under-warn.
        refused = t('The files of this change could not be checked. Accept it again.');
      } finally {
        this.checking.delete(request.id);
        this.changed(request.id);
      }
    }
    if (refused !== undefined) return { ok: false, error: refused };
    // #359: recorded before the reply goes, taken back if it did not.
    this.deps.acceptedEdits?.accepted(request);
    const outcome = await this.answer(rootID, request.id, 'once', {}, false, true);
    if (!outcome.ok || outcome.sent !== true) this.deps.acceptedEdits?.forget(request);
    if (!outcome.ok) return outcome;
    if (outcome.sent === true) {
      log.info(`Accepted held edit request ${request.id}`);
      this.note(request, 'accepted');
    }
    return { ok: true };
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
   * of another request of its step is on its way, or it waits for its turn in an "Allow all": its
   * card waits.
   */
  replying(requestID: string): boolean {
    return (
      this.inFlight.has(requestID) ||
      this.waiting.has(requestID) ||
      this.queued.has(requestID) ||
      this.checking.has(requestID)
    );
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
    const outcome = await this.answer(rootID, requestID, decision, options, true);
    return outcome.ok ? { ok: true } : outcome;
  }

  /**
   * Unattended mode (SPEC-PERM-04): replies `once` to a pending request, on the route of the
   * session that asked, as {@link reply} does: a request answered meanwhile (another client, the
   * TUI, a card of this window) gets no second reply, and a 404 counts as answered elsewhere, not
   * as an error. Never `always`, never a rule. Whether the session runs unattended is the
   * caller's check (unattended.ts). A request it approved keeps the note "Approved automatically
   * (unattended)"; the log line names the tool and the request ID, never the target.
   */
  async approveUnattended(requestID: string): Promise<AutoOutcome> {
    return this.approveAutomatically(requestID, 'unattended');
  }

  /**
   * A session grant covers the request (SPEC-PERM-03 rule 1, #86): replies `once` as
   * {@link approveUnattended} does, never `always`. Whether a grant covers it is the caller's check
   * (unattended.ts, grants.ts). A request it approved keeps the note "Allowed for this session";
   * the log line names the request ID only, never the target or the grant.
   */
  async approveByGrant(requestID: string): Promise<AutoOutcome> {
    return this.approveAutomatically(requestID, 'session-grant');
  }

  /**
   * Why these requests cannot be allowed yet, if one of them is a held edit whose check against its
   * agent's rules has not passed (M3); undefined if they can. Only a reject goes meanwhile.
   */
  private unchecked(requests: readonly PermissionRequest[]): string | undefined {
    const { deps } = this;
    const blocked = requests.filter((request) => deps.allowable?.(request) === false);
    if (blocked.length === 0) return undefined;
    if (blocked.some((request) => deps.checkFailing?.(request) === true)) {
      return deps.t(
        'This edit could not be checked against the agent’s rules: only Reject is possible.',
      );
    }
    return deps.t(
      'This edit is still being checked against the agent’s rules. Answer again in a moment.',
    );
  }

  /**
   * Review mode "per change" (SPEC-PERM-06, F5): rejects a held edit request that its agent's rules
   * deny, with `message` for the agent (perChange.ts). The other pending requests of its step go
   * with it, as with any reject (SPEC-PERM-08). The call of the held edit the rules denied notes
   * "Rejected by the agent's rules" (not the user's "Rejected"), written once; the held edits that
   * went down with its step note "Rejected". The log line names the request ID only.
   */
  async rejectByRule(requestID: string, message: string): Promise<AutoOutcome> {
    const { store } = this.deps;
    const request = store.permission(requestID);
    if (!request || this.replying(requestID)) return 'settled';
    if (!this.deps.client()) return 'offline';
    const stepped = stepOf(store.permissions(), request);
    const step = stepped.map((other) => other.id);
    const outcome = await this.answer(
      request.sessionID,
      request.id,
      'reject',
      { message, step },
      false,
      false,
      'rejected-by-rules',
    );
    if (!outcome.ok) return 'failed';
    if (outcome.sent !== true) return 'settled';
    this.deps.log.info(`Rejected permission request ${request.id}: denied by the agent's rules`);
    return 'approved';
  }

  private async approveAutomatically(
    requestID: string,
    why: 'unattended' | 'session-grant',
  ): Promise<AutoOutcome> {
    const request = this.deps.store.permission(requestID);
    if (!request || this.replying(requestID)) return 'settled';
    // A held edit waits for the user's review, whatever asked to approve it (F16).
    if (this.deps.held?.(request) === true) return 'settled';
    if (!this.deps.client()) return 'offline';
    const outcome = await this.answer(request.sessionID, request.id, 'once', {}, false);
    if (!outcome.ok) return 'failed';
    if (outcome.sent !== true) return 'settled';
    this.deps.log.info(
      why === 'unattended'
        ? `Approved permission request ${request.id} automatically (unattended): ${request.action}`
        : `Approved permission request ${request.id} automatically (session grant)`,
    );
    // A note set meanwhile (a settlement of another client that came first) is kept.
    const { source } = request;
    if (!source || this.deps.store.permissionNote(source.messageID, source.toolID) === undefined) {
      this.note(request, why);
    }
    return 'approved';
  }

  /**
   * "Allow for this session" of a card (SPEC-PERM-02, #86): replies `once` to each request of
   * `requestIDs` still pending in the chat editor of `rootID`, as "Allow once" ("Allow all") does,
   * and grants their patterns (`save`, else `resources`) to their session's requests of their
   * action. The pending ones must be one card (the same session, step and action), and every
   * pending request of that card must offer it, as the card shows it (`viewPending`); the grant
   * holds the patterns of the requests named that are still pending, never more than the card
   * listed. Refused when the grant would go over a cap: then nothing is sent. The replies go first,
   * so the grant does not answer the card's own requests by itself.
   */
  async allowForSession(rootID: string, requestIDs: readonly string[]): Promise<ReplyOutcome> {
    const { t, store, log, grants } = this.deps;
    const notOffered = t('Allow for this session is not offered for this request.');
    if (!grants) return { ok: false, error: notOffered };
    const ids = [...new Set(requestIDs)];
    if (ids.length > MAX_STEP) {
      return { ok: false, error: t('At most {0} requests can be answered at once.', MAX_STEP) };
    }
    const pending = ids
      .map((id) => this.pendingIn(rootID, id))
      .filter((request): request is PermissionRequest => request !== undefined)
      .filter((request) => !this.replying(request.id));
    const [first] = pending;
    if (first === undefined) {
      log.debug('Ignored a session grant of requests that are not pending in this chat editor');
      return { ok: true };
    }
    if (!pending.every((request) => sameGroup(first, request))) {
      return {
        ok: false,
        error: t('The requests of this card changed. Check them and answer again.'),
      };
    }
    // Every pending request of the card offers it, as the card shows it: a subset is no way round.
    const card = store.permissions().filter((other) => sameGroup(first, other));
    if (!card.every((request) => grants.offers(request) !== undefined)) {
      return { ok: false, error: notOffered };
    }
    // Nor where the card does not show every request it would answer (`listingOf`, issue 135): the
    // grant would allow what the user was not shown.
    if (this.listing(this.cardOf(first)).unlisted.length > 0) {
      return { ok: false, error: notOffered };
    }
    const patterns = cardGrantPatterns(pending);
    if (patterns === undefined) return { ok: false, error: notOffered };
    if (!grants.fits(first.sessionID, first.action, patterns)) {
      return {
        ok: false,
        error: t('This session has too many session grants for another one. Use Allow once.'),
      };
    }
    if (!this.deps.client()) {
      return {
        ok: false,
        error: t('Not connected to OpenCode. Answer again once it is connected.'),
      };
    }
    // The replies take the card's requests at once (on their way or queued), then the grant holds.
    // `replyAll` checks before its first reply, as for "Allow all": a refused reply makes no grant
    // (nothing of the card is queued then).
    const replied = this.replyAll(
      rootID,
      pending.map((request) => request.id),
      'once',
    );
    if (!pending.some((request) => this.replying(request.id))) return replied;
    const grant = grants.grant(first.sessionID, first.action, patterns);
    const outcome = await replied;
    log.info(
      `Allowed ${String(pending.length)} permission requests for session ${first.sessionID}: a session grant of ${String(patterns.length)} patterns`,
    );
    if (!grant.ok) {
      const kept = t(
        'Allowed once only: this session has too many session grants for another one.',
      );
      return outcome.ok
        ? { ok: false, error: kept }
        : { ok: false, error: `${outcome.error} ${kept}` };
    }
    return outcome;
  }

  /**
   * {@link reply}; `wholeCard`: `always` is refused unless every pending request of the card of
   * `requestID` offers Save (#98). `replyAll` checks that once for the card, before its replies.
   */
  private async answer(
    rootID: string,
    requestID: string,
    decision: Decision,
    options: ReplyOptions,
    wholeCard: boolean,
    accepted = false,
    /** The note of a held request it rejects (default: the user's "Rejected"). */
    rejectedNote: PermissionNote = 'rejected',
  ): Promise<Answered> {
    const { t, store, log } = this.deps;
    const request = this.pendingIn(rootID, requestID);
    if (!request) {
      log.debug('Ignored a reply to a permission request that is not pending in this chat editor');
      return { ok: true };
    }
    // A second click while the first is on its way, or before its event came.
    if (this.replying(request.id)) return { ok: true };
    // A held edit whose check against its agent's rules has not passed: only a reject (M3).
    if (decision !== 'reject') {
      const unchecked = this.unchecked([request]);
      if (unchecked !== undefined) return { ok: false, error: unchecked };
    }
    // A held edit (#358): only Accept of its review card allows it (`accept`), with what the card
    // showed; Allow once, Allow all, Save or a grant of any caller never does.
    const held = this.isHeld(request);
    if (held && decision !== 'reject' && !accepted) {
      return {
        ok: false,
        error: t('This change waits for your review. Accept or reject it on its card.'),
      };
    }
    if (decision === 'always' && !(wholeCard ? this.cardCanSave(request) : this.canSave(request))) {
      return { ok: false, error: t('This request cannot be saved for the project.') };
    }
    // A request its card does not show, or Save of patterns it does not show (issue 135): only as
    // its card's confirmation (`replyAll`). Not for a reply of the broker's own (unattended, a grant).
    const unlisted =
      wholeCard && decision !== 'reject' ? this.unlisted(request, [request], decision) : undefined;
    if (unlisted !== undefined) return { ok: false, error: unlisted };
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
    // A held edit's reject never ends the turn (F2 of #18): without feedback it sends the default,
    // so the agent goes on; Stop ends it.
    const sent =
      held && decision === 'reject' && (message === undefined || message === '')
        ? REJECTED_DEFAULT
        : message;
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
        sent === undefined || sent === '' ? { decision } : { decision, message: sent },
      );
      log.debug(`Replied ${decision} to permission request ${request.id}`);
      if (decision === 'reject') {
        // The calls of the held edits it rejected say so (#358); the user's own feedback, if any,
        // only on the one answered, in the webview only.
        if (held) this.note(request, rejectedNote, wholeCard ? message : undefined);
        for (const other of cascade) if (this.isHeld(other)) this.note(other, 'rejected');
      }
      this.expected.set(request.id, decision);
      this.inFlight.delete(request.id);
      // The card waits for the event (or the settlement that came meanwhile).
      if (store.permission(request.id)) this.waiting.add(request.id);
      this.judgeEarly(request.id);
      return { ok: true, sent: true };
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

  /**
   * "Allow all" of a card of several requests, and its "Save for this project" (#98): replies
   * `decision` to each request of `requestIDs` that is still pending in the chat editor of
   * `rootID`, one after the other, each checked as {@link reply} checks it. Never `reject`: a deny
   * goes through {@link reply} with the confirmed step. Requests settled meanwhile (another client,
   * withdrawn, the cascade of an `always`), and IDs not pending in the tree, are skipped without an
   * error. The pending ones must be one card (the same session, step and action), at most
   * `MAX_STEP`; `always` only if every one of them offers it; `once` of a request the shell card
   * does not list (after its first `PENDING_LIST_LENGTH`) only with `unlisted`, the confirmation
   * in the card (#135). The first failure other than a 404 stops it: the outcome names how many of
   * the requests were not answered.
   */
  async replyAll(
    rootID: string,
    requestIDs: readonly string[],
    decision: Exclude<Decision, 'reject'>,
    options: ReplyAllOptions = {},
  ): Promise<ReplyOutcome> {
    const { t, store, log } = this.deps;
    const ids = [...new Set(requestIDs)];
    if (ids.length > MAX_STEP) {
      return { ok: false, error: t('At most {0} requests can be answered at once.', MAX_STEP) };
    }
    // A request whose reply is on its way or queued is being answered: skipped, as a second click.
    const pending = ids
      .map((id) => this.pendingIn(rootID, id))
      .filter((request): request is PermissionRequest => request !== undefined)
      .filter((request) => !this.replying(request.id));
    const [first] = pending;
    if (first === undefined) {
      log.debug(
        'Ignored an answer to permission requests that are not pending in this chat editor',
      );
      return { ok: true };
    }
    if (!pending.every((request) => sameGroup(first, request))) {
      return {
        ok: false,
        error: t('The requests of this card changed. Check them and answer again.'),
      };
    }
    // The card offers Save only if every request of it does: a subset of a card is no way round.
    if (decision === 'always' && !this.cardCanSave(first)) {
      return { ok: false, error: t('This request cannot be saved for the project.') };
    }
    // A held edit whose check against its agent's rules has not passed: only a reject (M3).
    const unchecked = this.unchecked(pending);
    if (unchecked !== undefined) return { ok: false, error: unchecked };
    // All on one card, as the user saw them: a card of more than `MAX_STEP` splits anew as its first
    // requests settle, and then the card the answer names changed (issue 135).
    const card = this.cardOf(first);
    const onCard = new Set(card.map((request) => request.id));
    if (!pending.every((request) => onCard.has(request.id))) {
      return {
        ok: false,
        error: t('The requests of this card changed. Check them and answer again.'),
      };
    }
    // What the card does not show: only as the user confirmed it in the card (issue 135).
    const unlisted =
      options.unlisted === true ? undefined : this.unlisted(first, pending, decision);
    if (unlisted !== undefined) return { ok: false, error: unlisted };
    if (!this.deps.client()) {
      return {
        ok: false,
        error: t('Not connected to OpenCode. Answer again once it is connected.'),
      };
    }
    const queued = pending.map((request) => request.id);
    for (const id of queued) {
      this.queued.add(id);
      // The patterns an `always` saves may settle the later requests of the card (SPEC-PERM-08):
      // that is this window's answer, so they get no note.
      if (decision === 'always') this.expected.set(id, 'always');
    }
    this.changed(...queued);
    // Each reply logs its request ID (`reply`).
    log.debug(`Replying ${decision} to ${String(queued.length)} permission requests of a card`);
    let error: string | undefined;
    // The requests still pending at their turn: answered, failed, or left after a failure.
    let attempted = 0;
    let unanswered = 0;
    try {
      for (const request of pending) {
        this.queued.delete(request.id);
        // Settled meanwhile (another client, withdrawn, a deny of the step from here): skipped.
        if (!store.permission(request.id) || this.replying(request.id)) continue;
        attempted++;
        if (error !== undefined) {
          unanswered++;
          continue;
        }
        const outcome = await this.answer(rootID, request.id, decision, {}, false);
        if (!outcome.ok) {
          error = outcome.error;
          unanswered++;
        }
      }
    } finally {
      for (const id of queued) {
        this.queued.delete(id);
        // Not answered from here after all: its settlement is no longer this window's.
        if (decision === 'always' && store.permission(id) && !this.replying(id)) {
          this.expected.delete(id);
        }
      }
      this.changed(...queued);
    }
    if (error === undefined) return { ok: true };
    return {
      ok: false,
      error: plural(
        attempted,
        {
          one: t('{0} of {1} request was not answered. {2}', unanswered, attempted, error),
          other: t('{0} of {1} requests were not answered. {2}', unanswered, attempted, error),
        },
        this.deps.language ?? 'en',
      ),
    };
  }

  /**
   * Whether "Save for this project" may answer the card of `request` (#98): every pending request
   * of its session, step and action offers it, as the card shows it (`viewPending`).
   */
  private cardCanSave(request: PermissionRequest): boolean {
    if (!this.canSave(request)) return false;
    if (groupKeyOf(request) === undefined) return true;
    return this.deps.store
      .permissions()
      .every((other) => !sameGroup(request, other) || this.canSave(other));
  }

  /**
   * Why an answer of `pending` (requests of the card of `first`) needs the card's confirmation, or
   * undefined (issue 135): one of them the card does not show (`listingOf`), or, for Save, one of
   * their patterns (`listedPatterns`).
   */
  private unlisted(
    first: PermissionRequest,
    pending: readonly PermissionRequest[],
    decision: Exclude<Decision, 'reject'>,
  ): string | undefined {
    const { t } = this.deps;
    const card = this.cardOf(first);
    const hidden = new Set(this.listing(card).unlisted.map((request) => request.id));
    const shown = !pending.some((request) => hidden.has(request.id));
    if (decision === 'always') {
      const { listed, more } = listedPatterns(card);
      const saved = more === 0 || pending.every((one) => one.save.every((p) => listed.has(p)));
      return shown && saved
        ? undefined
        : t('This card does not show all it would save. Save on the card and confirm there.');
    }
    if (shown) return undefined;
    return first.action === SHELL_ACTION
      ? t('This card does not show all of its commands. Allow all on the card and confirm there.')
      : t('This card does not show all of its requests. Allow all on the card and confirm there.');
  }

  /** What `card` shows of its requests, as `viewPending` renders it (`listingOf`). */
  private listing(card: readonly PermissionRequest[]): CardListing {
    return listingOf(card, (request) => shellInputOf(this.deps.store, request));
  }

  /**
   * The pending requests of the card of `request`, as `viewPending` cuts the group (`groupsOf`):
   * held edits are on review cards of their own, never on a permission card (#358).
   */
  private cardOf(request: PermissionRequest): PermissionRequest[] {
    return (
      groupsOf(this.deps.store.permissions().filter((other) => !this.isHeld(other))).find((group) =>
        group.some((other) => other.id === request.id),
      ) ?? [request]
    );
  }

  /**
   * Whether "Save for this project" may answer `request` alone: `canSave`, and of a shell request
   * only if OpenCode asks about all of its command (`canSaveCommand`, #138), as the card shows it.
   */
  private canSave(request: PermissionRequest): boolean {
    return (
      canSave(request) &&
      canSaveCommand(this.deps.store, request) &&
      this.deps.held?.(request) !== true
    );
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
      (this.deps.store.permissionNote(source.messageID, source.toolID) ?? 'review-waiting') !==
        'review-waiting'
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

  private note(request: PermissionRequest, note: PermissionNote, feedback?: string): void {
    if (feedback !== undefined && feedback !== '') {
      this.deps.store.setPermissionNote(request, note, feedback);
    } else this.deps.store.setPermissionNote(request, note);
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
