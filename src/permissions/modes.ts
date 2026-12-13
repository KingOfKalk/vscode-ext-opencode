// The approval mode of a session (SPEC-PERM-04, SPEC-CHG-11; FR-PERM-05, -07, FR-CHG-17): "as
// configured" (the default) or "unattended", in which the extension answers every permission
// request OpenCode asks about with `once` (unattended.ts).
//
// The mode lives in OpenCode, in `Session.metadata["vscodeExt.modes"].approval`, so it survives a
// reload (FR-CHG-17.3) and other windows see it (they honour it only with their own opt-in,
// below). A new session has no metadata: "as configured". Only the exact value "unattended" makes
// a session unattended; anything else is "as configured".
//
// Writing (SPEC-CHG-11, probe of #77): a `PATCH` with `metadata` replaces the whole object, and of
// two writes at the same time one wins whole. So `MetadataWriter` reads the record from OpenCode,
// changes its own key and keeps every other one (other clients' keys), writes
// the whole object, and writes to one session one at a time.
//
// Which mode counts (`ApprovalModes.mode`):
// - Unattended counts only if the user chose it in this workspace (the local opt-in, owner
//   decision on #81): OpenCode's metadata says unattended AND the session is opted in AND this
//   window does not want it "as configured". Metadata that says unattended without the opt-in (a
//   second window, another client, an old record) counts as "as configured": nothing is approved
//   by itself, the cards show as usual, and the user is told (`onDidWidenElsewhere`): once until
//   the metadata says "as configured" again, at most once a minute per session. A switch to
//   unattended in this window opts in the session and the children it goes to; a child created
//   later inherits the opt-in of its parent, also one that a resync brings (created after the
//   parent's opt-in, with the metadata OpenCode copied). A switch back removes it, and so does
//   metadata that says "as configured" (switched back elsewhere). The opt-ins, with the time they
//   were made, are kept in the workspace state (`optIns`), so a reload keeps them. Limit: an
//   outside change this window never saw (as configured, then unattended again, while it was
//   closed) leaves the opt-in in place.
// - Each switch first sets what this window wants for the session (`intent`, with a generation
//   per session), at once, for the session and every child it goes to. Every write checks the
//   intent when its turn comes and writes nothing once a newer switch wants another mode: a
//   switch back in the middle of a widening stops the writes of the widening that have not
//   started. The session is written first; if a widening fails there, its children are not
//   written.
// - Going unattended takes effect once OpenCode has the mode (its `session.metadata.updated`, or
//   the snapshot of a resync): the extension never approves on a mode it only meant to write. A
//   widening whose write fails is undone, unless a newer switch came meanwhile (the generation):
//   its opt-in goes, and every descendant it or its switch was making unattended is narrowed as
//   by a switch back. If OpenCode's metadata says unattended while the write is still on its way
//   (a `PATCH` whose answer is lost), the widening holds. Once the failure was reported (the user
//   was told the session stays as configured), metadata that says unattended later is not
//   honoured: it is told of as set elsewhere, "after the switch reported an error".
// - Going back to "as configured" takes effect at once, before the write: from the switch on no
//   request is approved automatically. The window keeps every session it wants "as configured" so
//   until OpenCode says so too and no write of a widening is still on its way, also when the write
//   fails (fail-safe). Such sessions are kept in the workspace state (`persist`, saved before the
//   switch reports back), so a reload keeps them "as configured", and the write is tried again
//   after every resync.
// - Children (subagents, SPEC-CHG-11, FR-CHG-17.2): OpenCode copies the parent's metadata into a
//   child when it creates it (OS-1). A child created while its parent's widening is on its way
//   waits for it: it gets unattended and the opt-in once the parent holds, nothing if the
//   parent's write fails or the user switches back. Otherwise a child whose mode differs from what
//   is wanted for its parent gets that. A switch of a parent goes to its children: to unattended
//   those that run or wait, back to "as configured" every one that is or is about to be
//   unattended, so a subagent that resumes later never runs unattended against the parent's
//   mode. Idle children keep their own mode (owner decision: fail-safe).
// - A fork (probe: OpenCode 2.4 copies the metadata into it, its event does not carry it) and any
//   other new session without a parent never starts unattended: its mode is written "as
//   configured" if OpenCode has it unattended.
//
// The store flag `unattended` mirrors `mode` (the Status Bar, the Sessions view and the
// notifications read it, SPEC-PERM-07). No VS Code API here: the unit tests drive it with a real
// store and a fake client.
import type { UpdateSessionBody } from '../api/client';
import { isRecord, type Json } from '../api/json';
import type { PermissionRequest, ServerStatus, SessionRecord } from '../store/model';
import type { Flag, StoreChange } from '../store/state';

export type ApprovalMode = 'asConfigured' | 'unattended';

/** The metadata key of the extension's modes (SPEC-CHG-11): `{review?, approval?}`. */
export const MODES_KEY = 'vscodeExt.modes';

/** The approval mode the metadata names: "unattended" only for exactly that value. */
export function approvalOf(metadata: unknown): ApprovalMode {
  const modes = isRecord(metadata) ? metadata[MODES_KEY] : undefined;
  return isRecord(modes) && modes.approval === 'unattended' ? 'unattended' : 'asConfigured';
}

/**
 * The metadata with the approval mode set: every other key kept, also the other keys of
 * `vscodeExt.modes` (the review mode, `withReview`).
 */
export function withApproval(metadata: unknown, mode: ApprovalMode): Json {
  const base = isRecord(metadata) ? metadata : {};
  const modes = isRecord(base[MODES_KEY]) ? base[MODES_KEY] : {};
  return { ...base, [MODES_KEY]: { ...modes, approval: mode } };
}

/**
 * The review mode of a session (SPEC-CHG-11; FR-CHG-12) as the picker, the Quick Pick, the setting
 * and the task results know it: "per task" (the changes of a task are reviewed after it) or
 * "none". "Per change" (`StoredReviewMode`) is built behind the gate `PER_CHANGE` (v0.7.0, #357):
 * until #360 offers it, a stored "perChange" is an unknown value with the gate off, and shows as
 * "per task" (the strictest mode these places know) with the gate on.
 */
export type ReviewMode = 'perTask' | 'none';

/** A review mode the metadata can hold: one of `ReviewMode`, or "per change" (behind `PER_CHANGE`). */
export type StoredReviewMode = ReviewMode | 'perChange';

/**
 * The gate of review mode "per change" (F13 of the v0.7.0 plan, #357): off in a release, so a
 * stored "perChange" stays an unknown value (another client, a later version) and nothing holds
 * edits or writes session rules. The unit and contract tests switch it on; #360 removes it.
 */
export const PER_CHANGE: { enabled: boolean } = { enabled: false };

/** The review modes in the order the picker lists them. */
export const REVIEW_MODES: readonly ReviewMode[] = ['perTask', 'none'];

/** The review mode a new session starts with when the setting names none (FR-CHG-17.1). */
export const DEFAULT_REVIEW_MODE: ReviewMode = 'perTask';

function isReviewMode(value: unknown): value is ReviewMode {
  return value === 'perTask' || value === 'none';
}

/** A mode the metadata may name: "per change" only with the gate on. */
function isStoredReviewMode(value: unknown): value is StoredReviewMode {
  return isReviewMode(value) || (value === 'perChange' && PER_CHANGE.enabled);
}

/**
 * The value of `opencode.reviewMode.default`: "perTask" or "none"; anything else (a value typed
 * into settings.json, a later version's value) is "perTask".
 */
export function reviewDefault(setting: unknown): ReviewMode {
  return isReviewMode(setting) ? setting : DEFAULT_REVIEW_MODE;
}

/**
 * The review mode the metadata names, or undefined for none or an unknown value ("perChange" with
 * the gate off).
 */
export function explicitReview(metadata: unknown): StoredReviewMode | undefined {
  const modes = isRecord(metadata) ? metadata[MODES_KEY] : undefined;
  return isRecord(modes) && isStoredReviewMode(modes.review) ? modes.review : undefined;
}

/** How a stored mode shows where only `ReviewMode` is known: "per change" as "per task". */
export function shownReview(mode: StoredReviewMode): ReviewMode {
  return mode === 'perChange' ? 'perTask' : mode;
}

/**
 * The review mode that counts, as the picker and the task results know it: the one the metadata
 * names ("per change" shows as "per task"), else the default (`fallback`).
 */
export function reviewOf(metadata: unknown, fallback: ReviewMode): ReviewMode {
  const named = explicitReview(metadata);
  return named === undefined ? fallback : shownReview(named);
}

/** Whether the metadata puts the session in review mode "per change" (only with the gate on). */
export function isPerChange(metadata: unknown): boolean {
  return explicitReview(metadata) === 'perChange';
}

/**
 * Whether the metadata names "per change", whatever the gate: a window with the gate on (or a
 * later version) holds the session's edits, so a window with it off must not answer them by itself
 * either (over-hold, never under; SPEC-PERM-06).
 */
export function namesPerChange(metadata: unknown): boolean {
  const modes = isRecord(metadata) ? metadata[MODES_KEY] : undefined;
  return isRecord(modes) && modes.review === 'perChange';
}

/**
 * The metadata with the review mode set, written whole (SPEC-CHG-11): every other key kept, also
 * the other keys of `vscodeExt.modes` (the approval mode, `withApproval`).
 */
export function withReview(metadata: unknown, mode: StoredReviewMode): Json {
  const base = isRecord(metadata) ? metadata : {};
  const modes = isRecord(base[MODES_KEY]) ? base[MODES_KEY] : {};
  return { ...base, [MODES_KEY]: { ...modes, review: mode } };
}

/**
 * The metadata without a review mode of its own (the undo of `withReview`): every other key kept,
 * also those of `vscodeExt.modes`; the object itself goes when nothing else is in it.
 */
export function withoutReview(metadata: unknown): Json {
  const base = isRecord(metadata) ? metadata : {};
  if (!isRecord(base[MODES_KEY])) return { ...base };
  const rest = Object.fromEntries(
    Object.entries(base[MODES_KEY]).filter(([key]) => key !== 'review'),
  );
  const others = Object.fromEntries(Object.entries(base).filter(([key]) => key !== MODES_KEY));
  return Object.keys(rest).length === 0 ? others : { ...others, [MODES_KEY]: rest };
}

/** What the writer needs of the client of the running instance (`ApiClient` has both). */
export interface MetadataClient {
  session(sessionID: string): Promise<Json | undefined>;
  updateSession(sessionID: string, body: UpdateSessionBody): Promise<void>;
}

/** No client: the instance is not connected. */
export class NotConnectedError extends Error {
  constructor() {
    super('Not connected to OpenCode');
  }
}

/**
 * Writes `Session.metadata` read-modify-write, one write per session at a time (SPEC-CHG-11): the
 * record is read from OpenCode right before the write, so the write keeps what other writers put
 * there meanwhile, and the writes of this window never overtake each other. The session rules of
 * review mode "per change" (`write`, perChange.ts) go through the same queue, with their marker in
 * the metadata, so a rule write and a metadata write of this window never cross.
 */
export class MetadataWriter {
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly client: () => MetadataClient | undefined) {}

  /**
   * Changes the metadata of a session: `change` gets the current object (`{}` without one) and
   * returns the whole new one, or undefined to leave it as it is (no write).
   */
  update(sessionID: string, change: (metadata: Json) => Json | undefined): Promise<void> {
    return this.write(sessionID, (record) => {
      const changed = change(isRecord(record.metadata) ? record.metadata : {});
      // The generated type of `Session.Metadata` has no fields; any JSON object is one.
      return changed === undefined
        ? undefined
        : { metadata: changed as NonNullable<UpdateSessionBody['metadata']> };
    });
  }

  /**
   * Changes a session in one `PATCH`: `change` gets the record as OpenCode has it right now (`{}`
   * if it has none) and returns the body, or undefined to leave it as it is (no write). A body
   * with `metadata` replaces the whole object, one with `permissions` the whole rule list.
   */
  write(sessionID: string, change: (record: Json) => UpdateSessionBody | undefined): Promise<void> {
    const previous = this.queues.get(sessionID) ?? Promise.resolve();
    const next = previous.then(async () => {
      const client = this.client();
      if (!client) throw new NotConnectedError();
      const record = (await client.session(sessionID)) ?? {};
      const body = change(record);
      if (body === undefined) return;
      await client.updateSession(sessionID, body);
    });
    // The next write waits for this one, whether it worked or not.
    const queued = next.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(sessionID, queued);
    void queued.then(() => {
      if (this.queues.get(sessionID) === queued) this.queues.delete(sessionID);
    });
    return next;
  }
}

/** What the modes need of the session store (`SessionStore` has all of it). */
export interface ModesStore {
  session(id: string): SessionRecord | undefined;
  sessions(): SessionRecord[];
  descendants(id: string): { id: string; depth: number }[];
  ancestry(id: string): string[];
  serverStatus(id: string): ServerStatus;
  permissions(sessionID?: string): readonly PermissionRequest[];
  hasFlag(id: string, flag: Flag): boolean;
  setFlag(id: string, flag: Flag, on: boolean): void;
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

export interface ModesDeps {
  store: ModesStore;
  writer: Pick<MetadataWriter, 'update'>;
  log: { debug(message: string): void; info(message: string): void; warn(message: string): void };
  /**
   * Runs the flag updates after the store change that caused them (default `queueMicrotask`): a
   * flag set inside a store listener would report a change to the other listeners before they saw
   * the one they are in.
   */
  defer?: (run: () => void) => void;
  /** The time in ms (default `Date.now`): of an opt-in, of a warning, of a failed widening. */
  now?: () => number;
  /**
   * Keeps the sessions this window holds "as configured" while OpenCode does not have it yet (a
   * switch back that could not be written) across a reload: the workspace state in the extension.
   * A switch back waits for the save.
   */
  persist?: { load(): readonly string[]; save(ids: readonly string[]): void | PromiseLike<void> };
  /**
   * Keeps the opt-ins of this workspace across a reload: the sessions the user made unattended
   * here, with the time of the opt-in (the workspace state in the extension).
   */
  optIns?: {
    load(): Readonly<Record<string, number>>;
    save(optIns: Readonly<Record<string, number>>): void;
  };
  /**
   * An edit request held for review in "per change" (perChange.ts, F16): unattended mode never
   * answers it, so the confirmation of a switch to unattended does not count it (SPEC-PERM-04 AC-3).
   */
  held?(request: PermissionRequest): boolean;
}

/** How a switch went: the sessions it could not write, by the message of the first failure. */
export type SwitchOutcome = { ok: true } | { ok: false; error: string; failed: number };

/** At most one warning of a change elsewhere per session in this time (ms). */
export const TELL_INTERVAL_MS = 60_000;

export class ApprovalModes {
  /**
   * What this window wants for a session, set at once by a switch or an inheritance: kept while a
   * write is on its way or OpenCode has another mode. "As configured" holds in this window whatever
   * the metadata says (the narrowing); "unattended" only says what the session is about to get.
   */
  private readonly wanted = new Map<string, ApprovalMode>();
  /** Counts the changes of `wanted` per session: a write's rollback is for its own switch only. */
  private readonly generations = new Map<string, number>();
  /** The sessions the user made unattended in this workspace (the local opt-in), and since when. */
  private readonly optedIn = new Map<string, number>();
  /** The writes of this window per session that are queued or on their way. */
  private readonly writes = new Map<string, number>();
  /** Children created while their parent's widening is on its way, by child: the parent. */
  private readonly awaiting = new Map<string, string>();
  /**
   * Widenings whose write failed and was reported: if OpenCode has them after all (a `PATCH` that
   * went through), that is not honoured either, but the warning says where it probably came from.
   */
  private readonly failedWidenings = new Map<string, { generation: number; at: number }>();
  /** The sessions the modes have seen: a session that is not one of them is new. */
  private known = new Set<string>();
  /** The sets as last saved, to save only a change. */
  private savedNarrowed = '';
  private savedOptIns = '';
  /** Sessions told of as widened elsewhere, until their metadata says "as configured" again. */
  private readonly told = new Set<string>();
  /** When each session was last told of (the rate limit), and the timers of a later look. */
  private readonly lastTold = new Map<string, number>();
  private readonly tellTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly widenedListeners = new Set<(sessionIDs: readonly string[]) => void>();
  private readonly flagsDue = new Set<string>();
  private flagsScheduled = false;
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: ModesDeps) {
    // Narrowings of the last window whose write had not reached OpenCode (SPEC-PERM-04).
    for (const id of deps.persist?.load() ?? []) this.wanted.set(id, 'asConfigured');
    for (const [id, since] of Object.entries(deps.optIns?.load() ?? {})) {
      if (typeof since === 'number' && Number.isFinite(since)) this.optedIn.set(id, since);
    }
    this.savedNarrowed = this.narrowedIDs().join('\n');
    this.savedOptIns = this.optInsKey();
    for (const session of deps.store.sessions()) this.known.add(session.id);
    this.subscription = deps.store.onDidChange((change) => this.storeChanged(change));
    this.syncFlags(deps.store.sessions().map((session) => session.id));
    this.retryNarrowing();
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.widenedListeners.clear();
    for (const timer of this.tellTimers.values()) clearTimeout(timer);
    this.tellTimers.clear();
  }

  /** The approval mode that counts for a session now (see the top of this file). */
  mode(sessionID: string): ApprovalMode {
    if (this.wanted.get(sessionID) === 'asConfigured') return 'asConfigured';
    return this.optedIn.has(sessionID) && this.says(sessionID) === 'unattended'
      ? 'unattended'
      : 'asConfigured';
  }

  isUnattended(sessionID: string): boolean {
    return this.mode(sessionID) === 'unattended';
  }

  /**
   * The mode this window wants for a session: that of the last switch while its writes are on
   * their way, otherwise the one that counts. A switch to it changes nothing (except "as
   * configured" for a session made unattended elsewhere: that writes it).
   */
  intent(sessionID: string): ApprovalMode {
    return this.wanted.get(sessionID) ?? this.mode(sessionID);
  }

  /**
   * OpenCode has the session unattended, but not by a choice of this workspace (no opt-in, no
   * switch of this window, no parent's widening it waits for): not honoured.
   */
  setElsewhere(sessionID: string): boolean {
    return (
      this.says(sessionID) === 'unattended' &&
      !this.optedIn.has(sessionID) &&
      !this.wanted.has(sessionID) &&
      !this.awaiting.has(sessionID)
    );
  }

  /**
   * Called with the sessions whose metadata turned unattended without the opt-in of this
   * workspace (another window or client): the topmost of each tree, once until their metadata says
   * "as configured" again, at most once a minute each. Their requests are not approved by
   * themselves.
   */
  onDidWidenElsewhere(listener: (sessionIDs: readonly string[]) => void): { dispose(): void } {
    this.widenedListeners.add(listener);
    return { dispose: () => this.widenedListeners.delete(listener) };
  }

  /**
   * The sessions a switch of `sessionID` to `mode` writes, the session first: of its descendants
   * (any depth, parents before their children) to unattended those that run or wait for a
   * permission and are not about to be unattended (FR-CHG-17.2, "running children"); back to "as
   * configured" every one that OpenCode has unattended, that a write is about to make so, or that
   * waits for a widening.
   */
  targets(sessionID: string, mode: ApprovalMode): string[] {
    const below = this.deps.store
      .descendants(sessionID)
      .filter((descendant) =>
        mode === 'asConfigured'
          ? this.wanted.get(descendant.id) === 'unattended' ||
            this.awaiting.has(descendant.id) ||
            this.says(descendant.id) === 'unattended'
          : this.intent(descendant.id) !== 'unattended' && this.runs(descendant.id),
      )
      .sort((a, b) => a.depth - b.depth)
      .map((descendant) => descendant.id);
    return [sessionID, ...below];
  }

  /**
   * The pending permission requests a switch of `sessionID` to unattended approves: those of the
   * session and of its descendants that are or become unattended ("Approve 2 pending requests
   * now?", SPEC-PERM-04). Edit requests held for review in "per change" are not counted: they
   * wait for the user whatever the approval mode (F16, SPEC-PERM-04 AC-3).
   */
  pendingAt(sessionID: string): number {
    const affected = new Set(this.targets(sessionID, 'unattended'));
    for (const descendant of this.deps.store.descendants(sessionID)) {
      if (this.isUnattended(descendant.id)) affected.add(descendant.id);
    }
    return this.deps.store
      .permissions()
      .filter((request) => affected.has(request.sessionID) && this.deps.held?.(request) !== true)
      .length;
  }

  /**
   * Switches the session and its children (`targets`) to `mode`: the user's choice in this
   * workspace, which opts them in (unattended) or out. Back to "as configured" holds at once;
   * unattended holds once OpenCode has it. The session is written first, then the children one
   * after the other; a widening that fails for the session writes no child (they are narrowed
   * again), one that fails for a child does not stop the others; those a newer switch took over
   * are left out. A switch back reports once its narrowing is saved (`persist`).
   */
  async set(sessionID: string, mode: ApprovalMode): Promise<SwitchOutcome> {
    const targets = this.targets(sessionID, mode);
    const now = this.now();
    // At once, before any write: a newer switch sees what this one is about to do.
    for (const id of targets) {
      this.want(id, mode);
      this.awaiting.delete(id);
      this.failedWidenings.delete(id);
      if (mode === 'unattended') this.optedIn.set(id, now);
      else this.optedIn.delete(id);
    }
    this.syncFlags(targets);
    const saved = this.save();
    this.deps.log.info(
      `Approval mode of session ${sessionID} set to ${mode}` +
        (targets.length > 1 ? ` with ${String(targets.length - 1)} subagent sessions` : ''),
    );
    let first: string | undefined;
    let failed = 0;
    for (const [index, id] of targets.entries()) {
      // A newer switch wants another mode for it: its own writes do it.
      if (this.intent(id) !== mode) continue;
      try {
        await this.write(id, mode);
      } catch (error) {
        // The answer failed, but OpenCode has the mode (a PATCH that timed out): it holds.
        if (mode === 'unattended' && this.isUnattended(id)) continue;
        failed++;
        first ??= error instanceof Error ? error.message : String(error);
        // The session did not go unattended: its children do not either (`widenFailed`).
        if (index === 0 && mode === 'unattended') break;
      }
    }
    await saved;
    return first === undefined ? { ok: true } : { ok: false, error: first, failed };
  }

  /** The mode OpenCode's metadata names for the session, as the store has it. */
  private says(sessionID: string): ApprovalMode {
    return approvalOf(this.deps.store.session(sessionID)?.metadata);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Sets what is wanted for a session; a new generation, so an older write's rollback is void. */
  private want(sessionID: string, mode: ApprovalMode): void {
    this.wanted.set(sessionID, mode);
    this.generations.set(sessionID, (this.generations.get(sessionID) ?? 0) + 1);
  }

  /** The session runs or waits for a permission: a "running child" gets a new mode. */
  private runs(sessionID: string): boolean {
    return (
      this.deps.store.serverStatus(sessionID) !== 'idle' ||
      this.deps.store.permissions(sessionID).length > 0
    );
  }

  /**
   * Writes the mode of one session, unless a newer switch wants another one when its turn comes
   * (or, without an intent, OpenCode has it already); logs a failure, with the session ID only. A
   * widening that fails is undone if no newer switch came since (`widenFailed`).
   */
  private async write(sessionID: string, mode: ApprovalMode): Promise<void> {
    const generation = this.generations.get(sessionID) ?? 0;
    this.writes.set(sessionID, (this.writes.get(sessionID) ?? 0) + 1);
    try {
      await this.deps.writer.update(sessionID, (metadata) => {
        const wanted = this.wanted.get(sessionID);
        if (wanted !== undefined && wanted !== mode) return undefined;
        return approvalOf(metadata) === mode ? undefined : withApproval(metadata, mode);
      });
      this.deps.log.debug(`Wrote the approval mode ${mode} of session ${sessionID}`);
    } catch (error) {
      const type =
        error instanceof Error && 'type' in error && typeof error.type === 'string'
          ? error.type
          : error instanceof Error
            ? error.name
            : 'Error';
      this.deps.log.warn(`Writing the approval mode of session ${sessionID} failed: ${type}`);
      // A widening of the current switch that failed is undone, unless OpenCode's metadata came
      // while it was on its way (a PATCH whose answer failed but that went through): it was ours.
      if (
        mode === 'unattended' &&
        this.wanted.get(sessionID) === 'unattended' &&
        (this.generations.get(sessionID) ?? 0) === generation &&
        this.says(sessionID) !== 'unattended'
      ) {
        this.widenFailed(sessionID, generation);
      }
      throw error;
    } finally {
      const left = (this.writes.get(sessionID) ?? 1) - 1;
      if (left > 0) this.writes.set(sessionID, left);
      else this.writes.delete(sessionID);
      this.settle([sessionID]);
    }
  }

  /**
   * A widening that did not happen: what OpenCode says counts for the session, without the
   * opt-in; every descendant this or the switch was making unattended (an intent, an opt-in, a
   * child waiting for it) is narrowed as by a switch back. A narrowing stays (fail-safe).
   */
  private widenFailed(sessionID: string, generation: number): void {
    this.wanted.delete(sessionID);
    this.optedIn.delete(sessionID);
    this.failedWidenings.set(sessionID, { generation, at: this.now() });
    const narrowed: string[] = [sessionID];
    for (const { id } of this.deps.store.descendants(sessionID)) {
      const waited = this.awaiting.delete(id);
      if (!waited && this.wanted.get(id) !== 'unattended' && !this.optedIn.has(id)) continue;
      this.narrowNow(id);
      narrowed.push(id);
    }
    this.syncFlags(narrowed);
    void this.save();
  }

  /** Narrows one session as a switch back does: at once, and written if OpenCode needs it. */
  private narrowNow(sessionID: string): void {
    this.want(sessionID, 'asConfigured');
    this.optedIn.delete(sessionID);
    this.failedWidenings.delete(sessionID);
    if (this.says(sessionID) === 'unattended' || (this.writes.get(sessionID) ?? 0) > 0) {
      this.write(sessionID, 'asConfigured').catch(() => undefined);
    } else {
      this.settle([sessionID]);
    }
  }

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    const { store } = this.deps;
    if (change.reset) {
      // A snapshot: what is there is not new; what is kept for a session that is gone is over.
      const sessions = store.sessions();
      const ids = sessions.map((session) => session.id);
      const before = this.known;
      this.known = new Set(ids);
      for (const id of [...this.wanted.keys()]) if (!store.session(id)) this.wanted.delete(id);
      for (const id of [...this.optedIn.keys()]) if (!store.session(id)) this.optedIn.delete(id);
      for (const id of [...this.awaiting.keys()]) if (!store.session(id)) this.awaiting.delete(id);
      for (const id of [...this.told]) if (!store.session(id)) this.told.delete(id);
      for (const id of [...this.failedWidenings.keys()]) {
        if (!store.session(id)) this.failedWidenings.delete(id);
      }
      this.settle([...this.wanted.keys()]);
      this.dropOptIns(ids);
      // Children created while this window was away (a reload, a disconnect), parents first.
      const arrived = sessions
        .filter((session) => !before.has(session.id) && session.parentID !== undefined)
        .sort((a, b) => store.ancestry(a.id).length - store.ancestry(b.id).length);
      for (const child of arrived) this.adoptArrived(child);
      this.syncFlags(ids);
      this.retryNarrowing();
      return;
    }
    if (!change.kinds.has('sessions')) return;
    const created: SessionRecord[] = [];
    for (const id of change.sessionIDs) {
      const record = store.session(id);
      if (!record) {
        this.known.delete(id);
        this.wanted.delete(id);
        this.optedIn.delete(id);
        this.awaiting.delete(id);
        this.told.delete(id);
        this.failedWidenings.delete(id);
        continue;
      }
      if (!this.known.has(id)) {
        this.known.add(id);
        created.push(record);
      }
    }
    this.settle([...change.sessionIDs].filter((id) => this.wanted.has(id)));
    this.dropOptIns(change.sessionIDs);
    this.syncFlags(change.sessionIDs);
    for (const session of created) {
      if (session.parentID === undefined) this.startAsConfigured(session.id);
      else this.inherit(session);
    }
  }

  /**
   * Whether a session set unattended elsewhere probably got it from a switch of this window whose
   * write failed and was reported (no switch since): the warning says so. Not honoured either: the
   * user was told the session stays as configured.
   */
  widenedAfterError(sessionID: string): boolean {
    const failed = this.failedWidenings.get(sessionID);
    return failed !== undefined && (this.generations.get(sessionID) ?? 0) === failed.generation;
  }

  /**
   * A child that a resync brought (created while this window was away) gets the opt-in of its
   * parent if the parent is unattended by this workspace's choice, the child was created after
   * that choice and OpenCode copied the parent's unattended into it. A child set otherwise
   * (switched back, or created before the choice and widened later elsewhere) keeps its mode.
   */
  private adoptArrived(child: SessionRecord): void {
    const parentID = child.parentID;
    if (parentID === undefined || !this.isUnattended(parentID)) return;
    const since = this.optedIn.get(parentID);
    if (since === undefined || child.time.created < since) return;
    if (this.optedIn.has(child.id) || this.wanted.has(child.id)) return;
    if (this.says(child.id) !== 'unattended') return;
    this.optedIn.set(child.id, this.now());
    this.deps.log.debug(`Subagent session ${child.id} gets the approval mode unattended`);
    void this.save();
  }

  /**
   * An opted-in session whose metadata says "as configured" (switched back elsewhere) is no longer
   * opted in, unless this window's own switch to unattended is on its way: a later unattended from
   * elsewhere is not honoured on an old choice.
   */
  private dropOptIns(ids: Iterable<string>): void {
    let changed = false;
    for (const id of ids) {
      if (!this.optedIn.has(id) || this.wanted.get(id) === 'unattended') continue;
      if (!this.deps.store.session(id) || this.says(id) === 'unattended') continue;
      this.optedIn.delete(id);
      changed = true;
    }
    if (changed) void this.save();
  }

  /**
   * What is wanted for a session is reached: OpenCode has that mode and no write of this window is
   * on its way (a widening that lands later would undo a narrowing settled before it). A widening
   * that holds lets the children waiting for it have it.
   */
  private settle(ids: Iterable<string>): void {
    const held: string[] = [];
    for (const id of [...ids]) {
      const wanted = this.wanted.get(id);
      if (wanted === undefined || (this.writes.get(id) ?? 0) > 0) continue;
      if (this.says(id) !== wanted) continue;
      this.wanted.delete(id);
      this.syncFlags([id]);
      if (wanted === 'unattended') held.push(id);
    }
    void this.save();
    for (const id of held) this.adoptAwaiting(id);
  }

  /** The children waiting for the widening of `parentID`, which holds now, get it. */
  private adoptAwaiting(parentID: string): void {
    for (const [child, parent] of [...this.awaiting]) {
      if (parent !== parentID) continue;
      this.awaiting.delete(child);
      if (this.deps.store.session(child)) this.inheritMode(child, 'unattended');
    }
  }

  /**
   * Writes "as configured" again for every narrowed session OpenCode still has unattended (a write
   * that failed, or one of the last window): after a resync, and when the modes start.
   */
  private retryNarrowing(): void {
    for (const [id, wanted] of this.wanted) {
      if (wanted !== 'asConfigured' || (this.writes.get(id) ?? 0) > 0) continue;
      if (this.says(id) !== 'unattended') continue;
      this.write(id, 'asConfigured').catch(() => undefined);
    }
  }

  /**
   * A new session without a parent (a fork, which OpenCode gives the metadata of the session it
   * forks, or one another client made) never starts unattended (SPEC-PERM-04): the writer reads
   * what OpenCode has and writes "as configured" only if it says unattended. If that fails, the
   * window keeps the session narrowed and tries again after the next resync.
   */
  private startAsConfigured(sessionID: string): void {
    if (this.says(sessionID) === 'unattended') {
      this.want(sessionID, 'asConfigured');
      this.syncFlags([sessionID]);
      void this.save();
    }
    this.write(sessionID, 'asConfigured').catch(() => {
      if (this.disposed || this.wanted.has(sessionID) || !this.deps.store.session(sessionID)) {
        return;
      }
      this.want(sessionID, 'asConfigured');
      this.syncFlags([sessionID]);
      void this.save();
    });
  }

  /**
   * A new child (FR-CHG-17.2): of a parent whose widening is on its way, it waits for it (nothing
   * if the widening fails); otherwise it gets what is wanted for its parent and, for unattended,
   * the parent's opt-in. A parent made unattended elsewhere passes on nothing.
   */
  private inherit(child: SessionRecord): void {
    const { parentID } = child;
    if (parentID === undefined || this.setElsewhere(parentID)) return;
    if (
      this.awaiting.has(parentID) ||
      (this.wanted.get(parentID) === 'unattended' && !this.isUnattended(parentID))
    ) {
      this.awaiting.set(child.id, parentID);
      this.syncFlags([child.id]);
      return;
    }
    this.inheritMode(child.id, this.intent(parentID));
  }

  /** Gives a child a mode (and the opt-in for unattended), written if OpenCode has another. */
  private inheritMode(childID: string, mode: ApprovalMode): void {
    if (mode === 'unattended') this.optedIn.set(childID, this.now());
    else this.optedIn.delete(childID);
    if (this.says(childID) === mode && !this.wanted.has(childID)) {
      this.syncFlags([childID]);
      void this.save();
      if (mode === 'unattended') this.adoptAwaiting(childID);
      return;
    }
    this.want(childID, mode);
    this.syncFlags([childID]);
    void this.save();
    this.deps.log.debug(`Subagent session ${childID} gets the approval mode ${mode}`);
    this.write(childID, mode).catch(() => undefined);
  }

  /**
   * Tells of the sessions among `ids` made unattended elsewhere that were not told of yet: the
   * topmost of each tree (a parent made so covers its children), at most once a minute each (a
   * later look is scheduled). A session that says "as configured" again is told of again the
   * next time.
   */
  private tellWidened(ids: readonly string[]): void {
    const { store } = this.deps;
    const news: string[] = [];
    const now = this.now();
    for (const id of ids) {
      if (!store.session(id)) continue;
      if (!this.setElsewhere(id)) {
        if (this.says(id) !== 'unattended') this.told.delete(id);
        continue;
      }
      if (this.told.has(id)) continue;
      const above = store.ancestry(id).slice(1);
      if (above.some((ancestor) => this.setElsewhere(ancestor))) {
        this.told.add(id);
        continue;
      }
      const last = this.lastTold.get(id);
      if (last !== undefined && now - last < TELL_INTERVAL_MS) {
        this.lookLater(id, TELL_INTERVAL_MS - (now - last));
        continue;
      }
      this.told.add(id);
      this.lastTold.set(id, now);
      news.push(id);
    }
    if (news.length === 0) return;
    this.deps.log.info(
      `Approval mode unattended set outside this window for ${String(news.length)} session(s), not honoured: ${news.join(', ')}`,
    );
    for (const listener of [...this.widenedListeners]) listener(news);
    for (const id of news) this.failedWidenings.delete(id);
  }

  /** Looks at a session again after the rate limit of its warnings. */
  private lookLater(sessionID: string, ms: number): void {
    if (this.tellTimers.has(sessionID)) return;
    const timer = setTimeout(() => {
      this.tellTimers.delete(sessionID);
      if (!this.disposed) this.syncFlags([sessionID]);
    }, ms);
    this.tellTimers.set(sessionID, timer);
  }

  /** The sessions this window keeps "as configured" whatever their metadata says. */
  private narrowedIDs(): string[] {
    return [...this.wanted]
      .filter(([, mode]) => mode === 'asConfigured')
      .map(([id]) => id)
      .sort();
  }

  private optInsKey(): string {
    return [...this.optedIn]
      .map(([id, since]) => `${id}@${String(since)}`)
      .sort()
      .join('\n');
  }

  /**
   * Saves the narrowed sessions (`persist`) and the opt-ins (`optIns`) if they changed; the
   * promise ends once the narrowed sessions are saved.
   */
  private save(): Promise<void> {
    let saved: Promise<void> = Promise.resolve();
    const narrowed = this.narrowedIDs();
    const narrowedKey = narrowed.join('\n');
    if (this.deps.persist && narrowedKey !== this.savedNarrowed) {
      this.savedNarrowed = narrowedKey;
      saved = Promise.resolve(this.deps.persist.save(narrowed)).then(
        () => undefined,
        () => this.deps.log.warn('Saving the sessions kept as configured failed'),
      );
    }
    const optInsKey = this.optInsKey();
    if (this.deps.optIns && optInsKey !== this.savedOptIns) {
      this.savedOptIns = optInsKey;
      this.deps.optIns.save(Object.fromEntries(this.optedIn));
    }
    return saved;
  }

  /**
   * Sets the store flag `unattended` of these sessions to their mode, and tells of those made
   * unattended elsewhere, after the current change.
   */
  private syncFlags(ids: Iterable<string>): void {
    for (const id of ids) this.flagsDue.add(id);
    if (this.flagsScheduled || this.flagsDue.size === 0) return;
    this.flagsScheduled = true;
    (this.deps.defer ?? queueMicrotask)(() => {
      this.flagsScheduled = false;
      const due = [...this.flagsDue];
      this.flagsDue.clear();
      if (this.disposed) return;
      for (const id of due) {
        // A session that went meanwhile gets no flag: the store would keep it for good.
        if (!this.deps.store.session(id)) continue;
        const on = this.isUnattended(id);
        if (this.deps.store.hasFlag(id, 'unattended') !== on) {
          this.deps.store.setFlag(id, 'unattended', on);
        }
      }
      this.tellWidened(due);
    });
  }
}
