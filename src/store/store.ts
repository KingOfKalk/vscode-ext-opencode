// The session store (SPEC-API-03, -05, -06, -07, -08, -09): one in-memory model of the sessions of
// the instance, built from REST snapshots plus live events, and the source for every view. Views
// read it and subscribe to `onDidChange`; only the connection (api/connection.ts) writes to it.
//
// For the sub-issues that build on it:
// - Sessions view (#24): `rootSessions()`, `childrenOf()`, `displayStatus()`, `onDidChange`.
// - Chat editor (#25 to #27): `registerOpenSessions()` makes a session part of every resync;
//   `messages()`, `inbox()`, `permissions()`, `forms()` read it; `setActiveSession()` and
//   `markSeen()` drive "done" (SPEC-API-06 AC-2).
// - Permission broker, review manager, instance manager: `setFlag()` for the client-only state.
// No VS Code API here: the unit tests drive it with plain objects.
import type { ApiEvent } from '../api/events';
import { isRecord, type Json, num, str } from '../api/json';
import {
  type CompactedContext,
  type FormRequest,
  type InboxItem,
  markOverflow,
  type Message,
  type ModelRef,
  modelKey,
  parseForm,
  parseInboxItem,
  parseMessage,
  parsePermission,
  parseRevert,
  type PermissionNote,
  type PermissionRequest,
  type RetryInfo,
  parseSession,
  type ServerStatus,
  type SessionRecord,
  type SubagentResult,
  type ToolPart,
} from './model';
import { coveredDeltas, type Overlap } from './overlap';
import { reduce } from './reduce';
import { isNewestCall, resultsOfCall } from './subagentResults';
import { type DisplayStatus, displayStatus, WAITING_STATUSES } from './status';
import {
  type Asker,
  callKey,
  type Flag,
  type IndexedTurn,
  isUnnamed,
  type MessageLog,
  noteKey,
  overlapKey,
  type RunningTurn,
  type SavedFiles,
  StoreState,
  type StoreChange,
  UNKNOWN_TURN,
  unionSaved,
} from './state';

export type { Asker, ChangeKind, FilesystemChange, Flag, IndexedTurn, StoreChange } from './state';
export { isUnnamed, UNKNOWN_TURN } from './state';
export type { RetryInfo } from './model';

/**
 * Durable messages as the API lists them, newest first, in the order they happened; steps that
 * failed with a context overflow are marked (OS-3).
 */
function durableOf(rawMessages: Json[]): Message[] {
  const messages = rawMessages
    .map(parseMessage)
    .filter((message): message is Message => message !== undefined)
    .reverse()
    .sort((a, b) => a.time.created - b.time.created);
  markOverflow(messages);
  return messages;
}

/** A session below another one, with how deep: 1 for a child. */
export interface Descendant {
  id: string;
  depth: number;
}

/** What the store needs of the logger. */
export interface StoreLog {
  debug(message: string): void;
  warn(message: string): void;
}

/** What the connection fetches on every (re)connect (SPEC-API-05 steps 2 and 3). */
export interface Snapshot {
  /** `GET /api/session`. */
  sessions: Json[];
  /** `GET /api/session/active`: `{<sessionID>: {type: "running"}}`. */
  active: Json;
  /** `GET /api/permission/request`. */
  permissions: Json[];
  /** `GET /api/form`. */
  forms: Json[];
  /** `GET /api/session/{sessionID}/message` of the sessions with an open chat editor, newest first. */
  messages: ReadonlyMap<string, Json[]>;
  /** `GET /api/session/{sessionID}/inbox` of the same sessions. */
  inbox: ReadonlyMap<string, Json[]>;
  /** The cursor of the next older page of each of these histories that has one (SPEC-API-10). */
  older?: ReadonlyMap<string, string>;
}

type Listener = (change: StoreChange) => void;

/** How many event IDs are remembered to drop an event that arrives twice. */
const SEEN_EVENTS = 2000;

export class SessionStore {
  private readonly state = new StoreState();
  private readonly listeners = new Set<Listener>();
  private readonly openProviders = new Set<() => Iterable<string>>();
  private readonly unknownTypes = new Set<string>();
  private readonly seen = new Set<string>();
  private batchDepth = 0;

  constructor(private readonly log: StoreLog) {
    this.state.isOpen = (sessionID) => this.isOpen(sessionID);
  }

  // Reading

  session(id: string): SessionRecord | undefined {
    return this.state.sessions.get(id);
  }

  /** Every session, root and child. */
  sessions(): SessionRecord[] {
    return [...this.state.sessions.values()];
  }

  rootSessions(): SessionRecord[] {
    return this.sessions().filter((session) => session.parentID === undefined);
  }

  childrenOf(id: string): SessionRecord[] {
    return this.sessions()
      .filter((session) => session.parentID === id)
      .sort((a, b) => a.time.created - b.time.created);
  }

  /** The status OpenCode reports; counts and cascades use this (SPEC-API-06). */
  serverStatus(id: string): ServerStatus {
    return this.state.status.get(id) ?? 'idle';
  }

  displayStatus(id: string): DisplayStatus {
    const pending = this.permissions(id);
    const { held } = this;
    const heldEdits = held === undefined ? 0 : pending.filter((one) => held(one)).length;
    return displayStatus({
      server: this.serverStatus(id),
      outcome: this.state.sessions.get(id)?.outcome,
      pendingPermissions: pending.length - heldEdits,
      pendingForms: this.forms(id).length,
      heldEdits,
      flags: this.state.flags.get(id) ?? new Set(),
    });
  }

  /**
   * Whether a pending request is an edit held for review in "per change" (`PerChangeRules.held`,
   * #359): the session then waits for review, not for permission (SPEC-CHG-06, F10 of #18).
   */
  held: ((request: PermissionRequest) => boolean) | undefined;

  /** Sessions with server status `busy` or `retry` (FR-UI-08): the "working" count. */
  workingSessions(): string[] {
    return this.sessions()
      .filter((session) => this.serverStatus(session.id) !== 'idle')
      .map((session) => session.id);
  }

  /** Sessions in a waiting display status (permission, answer or review): the "waiting" count. */
  waitingSessions(): string[] {
    return this.sessions()
      .filter((session) => WAITING_STATUSES.includes(this.displayStatus(session.id)))
      .map((session) => session.id);
  }

  /** The messages of a session, oldest first. Live objects: read them, do not change them. */
  messages(sessionID: string): readonly Message[] {
    return this.state.messages.get(sessionID)?.list() ?? [];
  }

  /**
   * The version of a message, which changes with every change of it (0 for none): a view builds
   * and compares only the messages whose version it has not seen (SPEC-API-10).
   */
  messageVersion(sessionID: string, messageID: string): number {
    return this.state.messages.get(sessionID)?.version(messageID) ?? 0;
  }

  /** The cursor of the next older page of the history, if the session has older messages. */
  olderCursor(sessionID: string): string | undefined {
    return this.state.older.get(sessionID);
  }

  /** The queued messages of a session (`delivery` `queue`) and those not yet delivered. */
  inbox(sessionID: string): readonly InboxItem[] {
    return [...(this.state.inbox.get(sessionID)?.values() ?? [])];
  }

  /** Pending permission requests, of one session or of all. */
  permissions(sessionID?: string): readonly PermissionRequest[] {
    return [...this.state.permissions.values()].filter(
      (request) => sessionID === undefined || request.sessionID === sessionID,
    );
  }

  /** Pending forms and questions, of one session or of all. */
  forms(sessionID?: string): readonly FormRequest[] {
    return [...this.state.forms.values()].filter(
      (form) => sessionID === undefined || form.sessionID === sessionID,
    );
  }

  /** A pending permission request. */
  permission(id: string): PermissionRequest | undefined {
    return this.state.permissions.get(id);
  }

  /**
   * Whether a pending request was first learned from a live `permission.asked` event (it stays so
   * across a resync that lists it again), not from a snapshot or resync (#368).
   */
  permissionLive(id: string): boolean {
    return this.state.permissions.has(id) && this.state.liveRequests.has(id);
  }

  /**
   * The shell call loaded for a pending request whose session's messages the store does not keep
   * (#145, `setLoadedCalls`): the call of its message with its call ID, while it is pending.
   */
  loadedCall(request: PermissionRequest): ToolPart | undefined {
    const pending = this.state.permissions.get(request.id);
    const source = pending?.source;
    if (
      !pending ||
      !source ||
      pending.sessionID !== request.sessionID ||
      source.messageID !== request.source?.messageID ||
      source.toolID !== request.source.toolID
    ) {
      return undefined;
    }
    return this.state.calls.get(callKey(pending.sessionID, source.messageID))?.get(source.toolID);
  }

  /**
   * The shell calls of a message, loaded for its pending shell requests (#145,
   * permissions/calls.ts). Kept only if a request of that message is pending now (a load that ends
   * after they settled changes nothing). A call ID that `calls` has more than once is kept for
   * none of them. A reload of the message only adds: a call ID kept before stays as it is, never
   * replaced. They go when their requests settle. Returns how many calls were added.
   */
  setLoadedCalls(sessionID: string, messageID: string, calls: readonly ToolPart[]): number {
    const { state } = this;
    const named = [...state.permissions.values()].some(
      (request) => request.sessionID === sessionID && request.source?.messageID === messageID,
    );
    if (!named) return 0;
    const counts = new Map<string, number>();
    for (const call of calls) counts.set(call.id, (counts.get(call.id) ?? 0) + 1);
    const key = callKey(sessionID, messageID);
    const kept = state.calls.get(key) ?? new Map<string, ToolPart>();
    let added = 0;
    for (const call of calls) {
      if (call.id === '' || counts.get(call.id) !== 1 || kept.has(call.id)) continue;
      kept.set(call.id, call);
      added++;
    }
    if (added === 0) return 0;
    state.calls.set(key, kept);
    state.touch('permissions', sessionID);
    this.flush();
    return added;
  }

  /** A pending form. */
  form(id: string): FormRequest | undefined {
    return this.state.forms.get(id);
  }

  /** Whether a pending form was asked by this tool call (a `question` call, SPEC-PERM-05). */
  formPending(messageID: string, toolID: string): boolean {
    for (const form of this.state.forms.values()) {
      if (form.source?.messageID === messageID && form.source.toolID === toolID) return true;
    }
    return false;
  }

  /**
   * The note of a tool call whose permission request or form went without an answer from this
   * window (SPEC-PERM-08), if it has one.
   */
  permissionNote(messageID: string, toolID: string): PermissionNote | undefined {
    return this.state.notes.get(noteKey(messageID, toolID));
  }

  /** The feedback of a held edit the user rejected with it (#358): the call's row shows it. */
  permissionFeedback(messageID: string, toolID: string): string | undefined {
    return this.state.noteFeedback.get(noteKey(messageID, toolID));
  }

  /** Whether a pending permission request was asked by this tool call (#94). */
  permissionPending(messageID: string, toolID: string): boolean {
    for (const request of this.state.permissions.values()) {
      if (request.source?.messageID === messageID && request.source.toolID === toolID) return true;
    }
    return false;
  }

  /** The latest permission note of a child session, for its parent's `subagent` row (SPEC-SUB-03). */
  subagentNote(childID: string): PermissionNote | undefined {
    return this.state.childNotes.get(childID);
  }

  /**
   * The results of the `subagent` call `partID` of message `messageID` that started `childID`, and
   * the session whose message it is (SPEC-SUB-02, issue 300): the session that holds the message in its
   * log, found by the message's ID. `current` says whether the call is the newest of its child, the
   * one that owns its live run and its newest results. Undefined while no open session has the message. The log of a
   * session is kept only while it has an open chat editor.
   */
  subagentResults(
    messageID: string,
    partID: string,
    childID: string,
  ): { parentID: string; results: SubagentResult[]; current: boolean } | undefined {
    for (const [sessionID, log] of this.state.messages) {
      if (!log.get(messageID)) continue;
      const messages = log.list();
      return {
        parentID: sessionID,
        results: resultsOfCall(messages, messageID, partID, childID),
        current: isNewestCall(messages, messageID, partID, childID),
      };
    }
    return undefined;
  }

  hasFlag(sessionID: string, flag: Flag): boolean {
    return this.state.flags.get(sessionID)?.has(flag) ?? false;
  }

  /** The scheduled retry of a session in server status `retry`, as the event reported it. */
  retryOf(sessionID: string): RetryInfo | undefined {
    return this.serverStatus(sessionID) === 'retry' ? this.state.retries.get(sessionID) : undefined;
  }

  /**
   * How the compactions of the session's running or last execution went: `failed` if one failed,
   * `ended` if they ended, undefined if there was none.
   */
  compactionOf(sessionID: string): 'ended' | 'failed' | undefined {
    return this.state.compactions.get(sessionID);
  }

  /**
   * What the latest compaction that ended well left of the session's context (#192), seen live in
   * this window; the history has its own record (`compactedOf`). Undefined if none.
   */
  compactedContext(sessionID: string): CompactedContext | undefined {
    return this.state.compacted.get(sessionID);
  }

  /**
   * The context window of a model in tokens (`limit.context` of `GET /api/model`), for the context
   * fill of the usage indicator (SPEC-CHAT-14); undefined if the catalog has not listed the model.
   */
  modelLimit(model: ModelRef): number | undefined {
    return this.state.limits.get(modelKey(model));
  }

  /**
   * Replaces the context limits of the models (the provider check reads the catalog, SPEC-CFG-09);
   * a change is reported as `models`, so the chat editors show the fill of their sessions anew.
   * An empty catalog (not loaded yet) keeps the limits the store has.
   */
  setModelLimits(limits: ReadonlyMap<string, number>): void {
    const { state } = this;
    if (limits.size === 0) return;
    const same =
      limits.size === state.limits.size &&
      [...limits].every(([key, limit]) => state.limits.get(key) === limit);
    if (same) return;
    state.limits = new Map(limits);
    state.touch('models');
    this.flush();
  }

  /** Whether a compaction of the session runs now: the chat editor says "Compacting..." (SPEC-SES-02). */
  compacting(sessionID: string): boolean {
    return this.state.compacting.has(sessionID);
  }

  /**
   * The turns of a session in the review index (F5, SPEC-CHG-01), oldest first: those the events
   * since the extension connected named, with the paths their steps changed. Live objects: read
   * them, do not change them.
   */
  reviewTurns(sessionID: string): readonly IndexedTurn[] {
    return [...(this.state.review.get(sessionID)?.turns.values() ?? [])];
  }

  /** A turn of the review index, by the ID of the user message that started it. */
  reviewTurn(sessionID: string, turnID: string): IndexedTurn | undefined {
    return this.state.review.get(sessionID)?.turns.get(turnID);
  }

  /**
   * The turns that run now, with their sessions, and the sessions that work with no turn open
   * (SPEC-CHG-07: the user's saves meanwhile).
   */
  runningTurns(): RunningTurn[] {
    return this.state.runningTurns();
  }

  /**
   * The user saved a file (its path relative to the Git root) while `at` ran (SPEC-CHG-07; `at`
   * from `runningTurns` when the save was made): a revert's pre-check names it. Nothing the views
   * show changes.
   */
  recordSave(at: RunningTurn, path: string): void {
    this.state.recordSave(at, path);
  }

  /**
   * The files of the session the user saved whose turn is not known: before a resync while the
   * session worked (W7 of verify 3 of #247), while its events were held (#266), and in a turn that
   * left the index (`ReviewIndex.orphanSaves`). Relative to the Git root. Read it, do not change it.
   */
  resyncSaves(sessionID: string): SavedFiles | undefined {
    const index = this.state.review.get(sessionID);
    return unionSaved(index?.orphanSaves, index?.resyncSaves);
  }

  /**
   * The user saved a file in VS Code (`path` absolute, in a workspace folder; SPEC-CHG-07, #266):
   * the pre-checks of every session count it (`looseSaves`) until data of the stream shows that no
   * turn the store did not see took it; a resync keeps it for them. Nothing the views show changes.
   */
  noteSave(path: string): void {
    this.state.noteSave(path);
  }

  /**
   * The saves a revert to before `target` may lose whose turn is not known (SPEC-CHG-07, #266):
   * relative to the Git root, or absolute (`fromRoot` converts them). Live objects: read them, do
   * not change them.
   */
  looseSaves(sessionID: string, target: string): readonly SavedFiles[] {
    return this.state.looseSaves(sessionID, target);
  }

  /**
   * Data of the event stream of run `stream` (the connection's count) was applied with no resync
   * running: an event, or bytes such as a heartbeat (#266).
   */
  streamData(stream: number): void {
    this.state.streamData(stream);
  }

  /** A chat editor loads the session's history: the connection holds its events (#266). */
  holdEvents(sessionID: string): void {
    this.state.holdEvents(sessionID);
  }

  /** The session's held events were applied, or dropped for a resync (#266). */
  releaseEvents(sessionID: string): void {
    this.state.releaseEvents(sessionID);
  }

  /**
   * A resync of stream run `stream` ended: its snapshot and the events that waited for it are
   * applied (SPEC-API-05, #266).
   */
  endResync(stream: number): void {
    this.state.endResync(stream);
  }

  /** The turn of the session that runs now, if any (SPEC-CHG-01). */
  runningTurn(sessionID: string): IndexedTurn | undefined {
    return this.state.review.get(sessionID)?.current;
  }

  /**
   * Whether the session's steps have snapshots (F4, `probes-review` P5): the last step that ended
   * says so, else the last ended step of its history; undefined if none is known. Without them no
   * diff and no revert work (`snapshotsOff`).
   */
  snapshots(sessionID: string): boolean | undefined {
    const live = this.state.review.get(sessionID)?.snapshots;
    if (live !== undefined) return live;
    const steps = this.messages(sessionID);
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i];
      if (step?.kind === 'assistant' && step.snapshot !== undefined) return step.snapshot;
    }
    return undefined;
  }

  /**
   * The turns of a session that have no name yet (`UNKNOWN_TURN` and the turns set apart, X3 of
   * #228), oldest first.
   */
  unnamedTurns(sessionID: string): readonly IndexedTurn[] {
    return this.reviewTurns(sessionID).filter((turn) => isUnnamed(turn.id));
  }

  /**
   * The review manager read the user message of a turn the extension saw only in the middle
   * (`unnamed`: `UNKNOWN_TURN` or a turn set apart): the turn gets its ID.
   */
  nameTurn(sessionID: string, turnID: string, unnamed = UNKNOWN_TURN): void {
    this.state.nameTurn(sessionID, turnID, unnamed);
    this.flush();
  }

  /** Every session below `id`, at any depth, deepest first (SPEC-SUB-05). */
  descendants(id: string): Descendant[] {
    const found: Descendant[] = [];
    const seen = new Set([id]);
    const walk = (parent: string, depth: number): void => {
      for (const child of this.childrenOf(parent)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        found.push({ id: child.id, depth });
        walk(child.id, depth + 1);
      }
    };
    walk(id, 1);
    return found.sort((a, b) => b.depth - a.depth);
  }

  /** Whether the session or one of its descendants is `busy` or `retry`. */
  treeBusy(id: string): boolean {
    return [id, ...this.descendants(id).map((d) => d.id)].some(
      (sessionID) => this.serverStatus(sessionID) !== 'idle',
    );
  }

  /** The sessions from `id` up to its root, `id` first. */
  ancestry(id: string): string[] {
    const chain: string[] = [];
    let current: string | undefined = id;
    while (current !== undefined && !chain.includes(current)) {
      chain.push(current);
      current = this.state.sessions.get(current)?.parentID;
    }
    return chain;
  }

  // Subscribing

  /**
   * Calls `listener` after every change, once per event, snapshot or batch. A listener that
   * throws is logged and does not stop the others.
   */
  onDidChange(listener: Listener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * The hook of SPEC-API-05 step 3: a chat editor registers the sessions it shows, and every
   * resync fetches their messages and inbox. Dispose it when the editor closes.
   */
  registerOpenSessions(provider: () => Iterable<string>): { dispose(): void } {
    this.openProviders.add(provider);
    return { dispose: () => this.openProviders.delete(provider) };
  }

  /** Whether a chat editor has the session open: the store keeps messages of these only. */
  isOpen(sessionID: string): boolean {
    for (const provider of this.openProviders) {
      for (const id of provider()) if (id === sessionID) return true;
    }
    return false;
  }

  /** The sessions with an open chat editor, once each. */
  openSessions(): string[] {
    return [...new Set([...this.openProviders].flatMap((provider) => [...provider()]))];
  }

  /** Sessions whose history may lack a message: the connection fetches it again. */
  takeStaleSessions(): string[] {
    const stale = [...this.state.stale];
    this.state.stale.clear();
    return stale;
  }

  // Client-only state (kept by a resync)

  setFlag(sessionID: string, flag: Flag, on: boolean): void {
    const flags = this.state.flags.get(sessionID) ?? new Set<Flag>();
    if (flags.has(flag) === on) return;
    if (on) flags.add(flag);
    else flags.delete(flag);
    this.state.flags.set(sessionID, flags);
    this.state.touch('flags', sessionID);
    this.flush();
  }

  /** A new message: the session and its subagents are no longer interrupted (SPEC-INST-07). */
  clearInterrupted(sessionID: string): void {
    this.state.clearInterrupted(sessionID);
    this.flush();
  }

  /**
   * The permission and form brokers note how a request or form went that this window did not
   * answer (SPEC-PERM-08): the tool call that asked shows it in the history. Kept by a resync.
   */
  setPermissionNote(request: Asker, note: PermissionNote, feedback?: string): void {
    this.state.setNote(request, note, feedback);
    this.flush();
  }

  /**
   * A form OpenCode no longer has (a late answer: 409 or 404, SPEC-PERM-08) goes now, as its
   * `form.replied` or `form.cancelled` may never come (it was missed). Reported as withdrawn.
   */
  withdrawForms(ids: readonly string[]): void {
    this.batch(() => {
      const { state } = this;
      const gone = ids.filter((id) => state.forms.has(id));
      if (gone.length === 0) return;
      const sessionIDs = gone.map((id) => state.forms.get(id)?.sessionID);
      state.withdraw([], gone);
      for (const id of gone) state.forms.delete(id);
      state.touch('forms');
      for (const id of sessionIDs) if (id !== undefined) state.touch('forms', id);
    });
  }

  /**
   * SPEC-INST-07, after an instance end: marks `candidates` interrupted, those the store knows that
   * do not run now. Their pending permission requests and forms are withdrawn (after a restart
   * OpenCode has none; a resync may still list some): nobody answers them, unattended mode
   * included. Returns the IDs it marked, each once.
   */
  markInterrupted(candidates: Iterable<string>): string[] {
    const marked: string[] = [];
    this.batch(() => {
      const { state } = this;
      for (const id of new Set(candidates)) {
        if (!state.sessions.has(id) || this.serverStatus(id) !== 'idle') continue;
        state.flags.set(id, (state.flags.get(id) ?? new Set<Flag>()).add('interrupted'));
        state.touch('flags', id);
        marked.push(id);
      }
      const sessions = new Set(marked);
      const permissions = [...state.permissions.values()].filter((request) =>
        sessions.has(request.sessionID),
      );
      const forms = [...state.forms.values()].filter((form) => sessions.has(form.sessionID));
      if (permissions.length === 0 && forms.length === 0) return;
      // Before they are deleted: their records go with the change (`settled`).
      state.withdraw(
        permissions.map((request) => request.id),
        forms.map((form) => form.id),
      );
      for (const request of permissions) {
        state.permissions.delete(request.id);
        state.touch('permissions', request.sessionID);
      }
      for (const form of forms) {
        state.forms.delete(form.id);
        state.touch('forms', form.sessionID);
      }
    });
    return marked;
  }

  /**
   * The answer of `revert/stage` (the `Session.Revert`, SPEC-CHG-07): the revert at once, so a
   * second `/undo` right after starts from the new boundary before `session.revert.staged`
   * arrives (the event sets the same). An answer without a `messageID` changes nothing.
   */
  applyStagedRevert(sessionID: string, staged: Json | undefined): void {
    const session = this.state.sessions.get(sessionID);
    const revert = parseRevert(staged);
    if (!session || !revert) return;
    session.revert = revert;
    this.state.touch('sessions', sessionID);
    this.flush();
  }

  /**
   * The `204` of `DELETE …/revert` (SPEC-CHG-07, #354): no revert at once, so a send right after
   * Undo revert makes nothing final (`session.revert.cleared` does the same when it arrives).
   */
  applyClearedRevert(sessionID: string): void {
    const session = this.state.sessions.get(sessionID);
    if (!session?.revert) return;
    delete session.revert;
    this.state.touch('sessions', sessionID);
    this.flush();
  }

  /** The chat editor of the session is the active editor: its finished turns are not "done". */
  setActiveSession(sessionID: string | undefined): void {
    this.state.activeSession = sessionID;
    if (sessionID !== undefined) this.setFlag(sessionID, 'unseen', false);
  }

  /** The user has seen the result: "done" becomes "idle" (SPEC-API-06 AC-2). */
  markSeen(sessionID: string): void {
    this.setFlag(sessionID, 'unseen', false);
  }

  // Writing: the connection only

  /** Runs `change` and reports its changes once, at the end. */
  batch(change: () => void): void {
    this.batchDepth++;
    try {
      change();
    } finally {
      this.batchDepth--;
      this.flush();
    }
  }

  /**
   * Reduces one event. Unknown types are logged once at debug, a bad event once per call as a
   * warning. `replayed`: the event waited (in the buffer of a resync, or during a history load) and
   * comes late: a request it asks is not counted as live (#368).
   */
  applyEvent(event: ApiEvent, options: { replayed?: boolean } = {}): void {
    if (event.id !== undefined && !this.remember(event.id)) return;
    this.state.replaying = options.replayed === true;
    let outcome: ReturnType<typeof reduce>;
    try {
      outcome = reduce(this.state, event, Date.now(), (reason) => {
        this.log.warn(`Dropped an event (${reason})`);
      });
    } finally {
      this.state.replaying = false;
    }
    if (outcome === 'unknown' && !this.unknownTypes.has(event.type)) {
      this.unknownTypes.add(event.type);
      this.log.debug(`Ignored events of the unknown type ${event.type}`);
    }
    this.flush();
  }

  /** Notes an event ID as seen, the oldest going past `SEEN_EVENTS`; false if it was seen. */
  private remember(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    if (this.seen.size > SEEN_EVENTS) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }

  /**
   * Reduces the events that waited while a history or snapshot was read (the events of a history
   * load, a resync's buffer), in order, right after it: each as `applyEvent` with `replayed`. From
   * OpenCode 2.4.5 on the read holds the text a part streamed so far, so the deltas of that text
   * that waited too are skipped and no text shows twice (#444, SPEC-API-09).
   */
  replay(events: readonly ApiEvent[]): void {
    this.batch(() => {
      try {
        const skipped = this.heldDeltas(events);
        for (const event of events) {
          const held = skipped.get(event);
          if (!held) {
            this.applyEvent(event, { replayed: true });
            continue;
          }
          // Not shown again, but streamed: the count of the part goes on (`StoreState.streamed`).
          if (event.id !== undefined) this.remember(event.id);
          this.state.countStreamed(held.sessionID, held.key, 'delta', held.length);
        }
      } finally {
        this.state.overlaps.clear();
      }
    });
  }

  /**
   * The replayed deltas whose text the read holds already (`coveredDeltas`), with their part. The
   * replay begins after what the stream brought of the part before the read (`Overlap.from`), or
   * at its start if its `.started` is replayed too. A part where that cannot be told loses its text
   * and is marked `gap`, and its deltas all apply.
   */
  private heldDeltas(
    events: readonly ApiEvent[],
  ): Map<ApiEvent, { sessionID: string; key: string; length: number }> {
    const skipped = new Map<ApiEvent, { sessionID: string; key: string; length: number }>();
    const { overlaps } = this.state;
    if (overlaps.size === 0) return skipped;
    interface Run {
      sessionID: string;
      messageID: string;
      kind: 'text' | 'reasoning';
      ordinal: number;
      key: string;
      overlap: Overlap;
      events: ApiEvent[];
      deltas: string[];
    }
    const runs = new Map<string, Run>();
    const ids = new Set<string>();
    for (const event of events) {
      const [, kind, stage] = /^session\.(text|reasoning)\.(started|delta)$/.exec(event.type) ?? [];
      if ((kind !== 'text' && kind !== 'reasoning') || stage === undefined) continue;
      // `applyEvent` ignores an event seen before, also a second copy in the list.
      if (event.id !== undefined) {
        if (this.seen.has(event.id) || ids.has(event.id)) continue;
        ids.add(event.id);
      }
      const sessionID = str(event.data.sessionID);
      const messageID = str(event.data.assistantMessageID);
      const ordinal = num(event.data.ordinal);
      const delta = stage === 'delta' ? str(event.data.delta) : '';
      if (sessionID === undefined || messageID === undefined) continue;
      if (ordinal === undefined || delta === undefined) continue;
      const key = overlapKey(messageID, kind, ordinal);
      const overlap = overlaps.get(sessionID)?.get(key);
      if (!overlap) continue;
      const id = `${sessionID}/${key}`;
      let run = runs.get(id);
      if (stage === 'started') {
        // The part started while the history was read: the replay brings it from its start.
        if (!run) {
          const from = { text: overlap.text, from: 0 };
          runs.set(id, {
            sessionID,
            messageID,
            kind,
            ordinal,
            key,
            overlap: from,
            events: [],
            deltas: [],
          });
        }
        continue;
      }
      if (!run) {
        run = { sessionID, messageID, kind, ordinal, key, overlap, events: [], deltas: [] };
        runs.set(id, run);
      }
      run.events.push(event);
      run.deltas.push(delta);
    }
    for (const run of runs.values()) {
      const covered = coveredDeltas(run.overlap, run.deltas);
      if (covered === undefined) {
        this.log.debug(
          `Which replayed ${run.kind} deltas the history holds cannot be told: shown with a gap (${String(run.deltas.length)} deltas)`,
        );
        this.state.dropHeldText(run.sessionID, run.messageID, run.kind, run.ordinal);
        continue;
      }
      run.events.slice(0, covered).forEach((event, index) => {
        skipped.set(event, {
          sessionID: run.sessionID,
          key: run.key,
          length: run.deltas[index]?.length ?? 0,
        });
      });
    }
    return skipped;
  }

  /**
   * Replaces the server-derived state with a snapshot (SPEC-API-05 step 4). Client-only state
   * stays, and so does streamed text the snapshot does not have yet (SPEC-API-09). Permission
   * requests and forms that are gone are reported as withdrawn (step 6).
   */
  applySnapshot(snapshot: Snapshot): void {
    this.batch(() => {
      const { state } = this;
      const sessions = new Map<string, SessionRecord>();
      for (const raw of snapshot.sessions) {
        const session = parseSession(raw);
        if (session) sessions.set(session.id, session);
      }
      const earlier = new Map(state.status);
      state.sessions.clear();
      state.status.clear();
      for (const [id, session] of sessions) {
        state.sessions.set(id, session);
        const running = isRecord(snapshot.active[id]);
        state.status.set(id, running ? (earlier.get(id) === 'retry' ? 'retry' : 'busy') : 'idle');
      }
      for (const id of [...state.retries.keys()]) {
        if (state.status.get(id) !== 'retry') state.retries.delete(id);
      }
      for (const id of [...state.compactionFailed]) {
        if (state.status.get(id) !== 'busy') state.compactionFailed.delete(id);
      }
      for (const id of [...state.flags.keys()]) if (!sessions.has(id)) state.flags.delete(id);
      // The review index stays (it comes from the events, SPEC-CHG-01), but a session that is gone
      // takes its own along, and a turn whose execution ended while the stream was down ends. A
      // session that works may have begun another turn meanwhile: its next step names it again.
      // The files the user saved while the stream was down may be a later turn's than the one
      // they were kept with: they go to the session's `resyncSaves` (W7 of verify 3 of #247). The
      // saves no data showed outside every turn go to the pre-checks of every session (#266).
      state.beginResync();
      for (const id of [...state.review.keys()]) {
        if (!sessions.has(id)) state.review.delete(id);
        else state.resyncSession(id, state.status.get(id) !== 'idle');
      }
      // A turn that ended while we were away still ends as "done" (SPEC-API-06 AC-2).
      for (const [id, session] of sessions) {
        if (
          earlier.get(id) !== undefined &&
          earlier.get(id) !== 'idle' &&
          state.status.get(id) === 'idle' &&
          session.outcome === 'succeeded' &&
          state.activeSession !== id
        ) {
          state.flags.set(id, (state.flags.get(id) ?? new Set()).add('unseen'));
        }
      }

      const permissions = new Map<string, PermissionRequest>();
      for (const raw of snapshot.permissions) {
        const request = parsePermission(raw);
        if (request) permissions.set(request.id, request);
      }
      const forms = new Map<string, FormRequest>();
      for (const raw of snapshot.forms) {
        const form = parseForm(raw);
        if (form) forms.set(form.id, form);
      }
      state.withdraw(
        [...state.permissions.keys()].filter((id) => !permissions.has(id)),
        [...state.forms.keys()].filter((id) => !forms.has(id)),
      );
      state.permissions.clear();
      state.forms.clear();
      // A request the store read live and the snapshot lists again stays live (its baseline is
      // kept across the reconnect); one first listed here is not (#368).
      for (const id of [...state.liveRequests])
        if (!permissions.has(id)) state.liveRequests.delete(id);
      for (const [id, request] of permissions) state.permissions.set(id, request);
      for (const [id, form] of forms) state.forms.set(id, form);

      // Nothing is cached across a resync (SPEC-API-07): sessions without a fetched history lose theirs.
      // Deltas were missed: no part's count holds (#444).
      state.streamed.clear();
      const previous = new Map(state.messages);
      state.messages.clear();
      state.inbox.clear();
      for (const [sessionID, rawMessages] of snapshot.messages) {
        if (!sessions.has(sessionID)) continue;
        this.replaceHistory(
          sessionID,
          rawMessages,
          snapshot.inbox.get(sessionID) ?? [],
          isRecord(snapshot.active[sessionID]),
          true,
          previous.get(sessionID),
          snapshot.older?.get(sessionID),
        );
      }
      for (const id of [...state.older.keys()]) if (!state.messages.has(id)) state.older.delete(id);
      state.stale.clear();
      state.markReset();
      for (const kind of [
        'sessions',
        'status',
        'permissions',
        'forms',
        'messages',
        'inbox',
      ] as const) {
        state.touch(kind);
      }
    });
  }

  /**
   * After a cancel (SPEC-CHAT-07, SPEC-SUB-05): of the requests in `candidates` (those of the
   * cancelled tree known before `GET /api/permission/request` was sent), those the list no longer
   * has are withdrawn, because an interrupt emits no `permission.replied`. Nothing is added and no
   * other request is touched: the list may be older than the events that came meanwhile.
   */
  withdrawPermissions(candidates: readonly string[], rawListed: Json[]): void {
    this.batch(() => {
      const { state } = this;
      const listed = new Set(
        rawListed.flatMap((raw) => (isRecord(raw) && typeof raw.id === 'string' ? [raw.id] : [])),
      );
      const gone = candidates.filter((id) => state.permissions.has(id) && !listed.has(id));
      if (gone.length === 0) return;
      const sessionIDs = gone.map((id) => state.permissions.get(id)?.sessionID);
      state.withdraw(gone, []);
      for (const id of gone) state.permissions.delete(id);
      state.touch('permissions');
      for (const id of sessionIDs) if (id !== undefined) state.touch('permissions', id);
    });
  }

  /**
   * After an Edit whose event never came (SPEC-CHAT-05): of the inbox items in `candidates`, those
   * `GET .../inbox` (`rawListed`) no longer lists go now, so the queue's row disappears. Nothing is
   * added and no other item is touched: the list may be older than the events that came meanwhile.
   */
  withdrawInbox(sessionID: string, candidates: readonly string[], rawListed: Json[]): void {
    this.batch(() => {
      const { state } = this;
      const items = state.inbox.get(sessionID);
      if (!items) return;
      const listed = new Set(
        rawListed.flatMap((raw) => (isRecord(raw) && typeof raw.id === 'string' ? [raw.id] : [])),
      );
      const gone = candidates.filter((id) => items.has(id) && !listed.has(id));
      if (gone.length === 0) return;
      for (const id of gone) items.delete(id);
      state.touch('inbox', sessionID);
    });
  }

  /**
   * The history of one session, fetched when its chat editor opens or after a missed message.
   * No event was missed: the caller replays the session's events from the time of the request.
   */
  applyHistory(sessionID: string, rawMessages: Json[], rawInbox: Json[], older?: string): void {
    this.batch(() => {
      this.replaceHistory(
        sessionID,
        rawMessages,
        rawInbox,
        this.serverStatus(sessionID) !== 'idle',
        false,
        this.state.messages.get(sessionID),
        older,
      );
    });
  }

  /**
   * An older page of the history (SPEC-API-10), newest first as the API lists it, goes before the
   * messages the session has; `older` is the cursor of the page after it, if there is one.
   */
  prependHistory(sessionID: string, rawMessages: Json[], older: string | undefined): void {
    if (!this.state.messages.has(sessionID)) return;
    this.batch(() => {
      this.state.prependMessages(sessionID, durableOf(rawMessages));
      if (older === undefined) this.state.older.delete(sessionID);
      else this.state.older.set(sessionID, older);
    });
  }

  /** The instance ended (SPEC-API-09): streamed text stays, marked incomplete; nothing runs. */
  /** How many text parts in flight have their streamed length counted (#444): for the tests. */
  countedParts(): number {
    let count = 0;
    for (const parts of this.state.streamed.values()) count += parts.size;
    return count;
  }

  instanceEnded(): void {
    this.batch(() => this.state.endInstance());
  }

  private replaceHistory(
    sessionID: string,
    rawMessages: Json[],
    rawInbox: Json[],
    running: boolean,
    lost: boolean,
    earlier: MessageLog | undefined,
    older: string | undefined,
  ): void {
    const { state } = this;
    const durable = durableOf(rawMessages);
    // Older pages loaded before stay in front of the latest page, with the cursor after them, but
    // only when the page reaches them (a message in common): after more than a page of new
    // messages (a long disconnect) they would leave a hole, so they go and the paging starts over.
    // A page that is not full is the whole history: nothing older to keep either.
    const first = durable[0]?.time.created;
    const ids = new Set(durable.map((message) => message.id));
    const overlaps = (earlier?.list() ?? []).some((message) => ids.has(message.id));
    const kept =
      first === undefined || !overlaps || older === undefined
        ? []
        : (earlier?.list() ?? []).filter(
            (message) =>
              !ids.has(message.id) &&
              message.time.created < first &&
              (message.kind !== 'assistant' || message.complete),
          );
    const cursor = kept.length > 0 ? state.older.get(sessionID) : older;
    state.replaceMessages(sessionID, [...kept, ...durable], running, lost, earlier);
    if (cursor === undefined) state.older.delete(sessionID);
    else state.older.set(sessionID, cursor);
    const items = new Map<string, InboxItem>();
    for (const raw of rawInbox) {
      const id = str(raw.id);
      if (id !== undefined) items.set(id, parseInboxItem(sessionID, id, raw));
    }
    state.inbox.set(sessionID, items);
    state.touch('inbox', sessionID);
  }

  private flush(): void {
    if (this.batchDepth > 0) return;
    const change = this.state.takeChange();
    if (!change) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch (error) {
        this.log.warn(
          `A store listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
