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
// changes its own key and keeps every other one (`vscodeExt.grants`, other clients' keys), writes
// the whole object, and writes to one session one at a time.
//
//
// Which mode counts (`ApprovalModes.mode`):
// - Unattended counts only if the user chose it in this workspace (the local opt-in, owner
//   decision on #81): OpenCode's metadata says unattended AND the session is opted in AND this
//   window does not want it "as configured". Metadata that says unattended without the opt-in (a
//   second window, another client, an old record) counts as "as configured": nothing is approved
//   by itself, the cards show as usual, and the user is told once (`onDidWidenElsewhere`) until
//   the metadata says "as configured" again. A switch to unattended in this window opts in the
//   session and the children it goes to; a child created later inherits the opt-in of its parent.
//   A switch back removes it, and so does metadata that says "as configured" (switched back
//   elsewhere). The opt-ins are kept in the workspace state (`optIns`), so a reload keeps them.
// - Each switch first sets what this window wants for the session (`intent`), at once, for the
//   session and every child it goes to. Every write checks the intent when its turn comes and
//   writes nothing once a newer switch wants another mode: a switch back in the middle of a
//   widening stops the writes of the widening that have not started.
// - Going unattended takes effect once OpenCode has the mode (its `session.metadata.updated`, or
//   the snapshot of a resync): the extension never approves on a mode it only meant to write. A
//   widening whose write fails is forgotten, its opt-in too: what OpenCode says counts.
// - Going back to "as configured" takes effect at once, before the write: from the switch on no
//   request is approved automatically. The window keeps every session it wants "as configured" so
//   until OpenCode says so too and no write of a widening is still on its way, also when the write
//   fails (fail-safe). Such sessions are kept in the workspace state (`persist`), so a reload keeps
//   them "as configured", and the write is tried again after every resync.
// - Children (subagents, SPEC-CHG-11, FR-CHG-17.2): OpenCode copies the parent's metadata into a
//   child when it creates it (OS-1). On `session.created` a child whose mode differs from what is
//   wanted for its parent (a write to the parent on its way, a child of a session switched
//   meanwhile) gets that. A switch of a parent goes to its children: to unattended those that run
//   or wait, back to "as configured" every one that is or is about to be unattended, so a subagent
//   that resumes later never runs unattended against the parent's mode. Idle children keep their
//   own mode (owner decision: fail-safe).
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
 * `vscodeExt.modes` (the review mode of a later version).
 */
export function withApproval(metadata: unknown, mode: ApprovalMode): Json {
  const base = isRecord(metadata) ? metadata : {};
  const modes = isRecord(base[MODES_KEY]) ? base[MODES_KEY] : {};
  return { ...base, [MODES_KEY]: { ...modes, approval: mode } };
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
 * there meanwhile, and the writes of this window never overtake each other.
 */
export class MetadataWriter {
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly client: () => MetadataClient | undefined) {}

  /**
   * Changes the metadata of a session: `change` gets the current object (`{}` without one) and
   * returns the whole new one, or undefined to leave it as it is (no write).
   */
  update(sessionID: string, change: (metadata: Json) => Json | undefined): Promise<void> {
    const previous = this.queues.get(sessionID) ?? Promise.resolve();
    const next = previous.then(async () => {
      const client = this.client();
      if (!client) throw new NotConnectedError();
      const record = await client.session(sessionID);
      const current = isRecord(record?.metadata) ? record.metadata : {};
      const changed = change(current);
      if (changed === undefined) return;
      // The generated type of `Session.Metadata` has no fields; any JSON object is one.
      await client.updateSession(sessionID, {
        metadata: changed as NonNullable<UpdateSessionBody['metadata']>,
      });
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
  /**
   * Keeps the sessions this window holds "as configured" while OpenCode does not have it yet (a
   * switch back that could not be written) across a reload: the workspace state in the extension.
   */
  persist?: { load(): readonly string[]; save(ids: readonly string[]): void };
  /**
   * Keeps the opt-ins of this workspace across a reload: the sessions the user made unattended
   * here (the workspace state in the extension).
   */
  optIns?: { load(): readonly string[]; save(ids: readonly string[]): void };
}

/** How a switch went: the sessions it could not write, by the message of the first failure. */
export type SwitchOutcome = { ok: true } | { ok: false; error: string; failed: number };

export class ApprovalModes {
  /**
   * What this window wants for a session, set at once by a switch or an inheritance: kept while a
   * write is on its way or OpenCode has another mode. "As configured" holds in this window whatever
   * the metadata says (the narrowing); "unattended" only says what the session is about to get.
   */
  private readonly wanted = new Map<string, ApprovalMode>();
  /** The sessions the user made unattended in this workspace (the local opt-in). */
  private readonly optedIn = new Set<string>();
  /** The writes of this window per session that are queued or on their way. */
  private readonly writes = new Map<string, number>();
  /** The sessions the modes have seen: a session that is not one of them is new. */
  private readonly known = new Set<string>();
  /** The sets as last saved, to save only a change. */
  private savedNarrowed = '';
  private savedOptIns = '';
  /** Sessions told of as widened elsewhere, until their metadata says "as configured" again. */
  private readonly told = new Set<string>();
  private readonly widenedListeners = new Set<(sessionIDs: readonly string[]) => void>();
  private readonly flagsDue = new Set<string>();
  private flagsScheduled = false;
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: ModesDeps) {
    // Narrowings of the last window whose write had not reached OpenCode (SPEC-PERM-04).
    for (const id of deps.persist?.load() ?? []) this.wanted.set(id, 'asConfigured');
    for (const id of deps.optIns?.load() ?? []) this.optedIn.add(id);
    this.savedNarrowed = this.narrowedIDs().join('\n');
    this.savedOptIns = [...this.optedIn].sort().join('\n');
    for (const session of deps.store.sessions()) this.known.add(session.id);
    this.subscription = deps.store.onDidChange((change) => this.storeChanged(change));
    this.syncFlags(deps.store.sessions().map((session) => session.id));
    this.retryNarrowing();
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.widenedListeners.clear();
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
   * their way, otherwise the one that counts. A switch to it changes nothing.
   */
  intent(sessionID: string): ApprovalMode {
    return this.wanted.get(sessionID) ?? this.mode(sessionID);
  }

  /**
   * Called with the sessions whose metadata turned unattended without the opt-in of this
   * workspace (another window or client): the topmost of each tree, once until their metadata says
   * "as configured" again. Their requests are not approved by themselves.
   */
  onDidWidenElsewhere(listener: (sessionIDs: readonly string[]) => void): { dispose(): void } {
    this.widenedListeners.add(listener);
    return { dispose: () => this.widenedListeners.delete(listener) };
  }

  /**
   * The sessions a switch of `sessionID` to `mode` writes, the session first: of its descendants
   * (any depth, parents before their children) to unattended those that run or wait for a
   * permission and are not about to be unattended (FR-CHG-17.2, "running children"); back to "as
   * configured" every one that OpenCode has unattended or that a write is about to make so.
   */
  targets(sessionID: string, mode: ApprovalMode): string[] {
    const below = this.deps.store
      .descendants(sessionID)
      .filter((descendant) =>
        mode === 'asConfigured'
          ? this.wanted.get(descendant.id) === 'unattended' ||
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
   * now?", SPEC-PERM-04).
   */
  pendingAt(sessionID: string): number {
    const affected = new Set(this.targets(sessionID, 'unattended'));
    for (const descendant of this.deps.store.descendants(sessionID)) {
      if (this.isUnattended(descendant.id)) affected.add(descendant.id);
    }
    return this.deps.store.permissions().filter((request) => affected.has(request.sessionID))
      .length;
  }

  /**
   * Switches the session and its children (`targets`) to `mode`: the user's choice in this
   * workspace, which opts them in (unattended) or out. Back to "as configured" holds at once;
   * unattended holds once OpenCode has it. The writes go one after the other; one that fails does
   * not stop the others; those a newer switch took over are left out.
   */
  async set(sessionID: string, mode: ApprovalMode): Promise<SwitchOutcome> {
    const targets = this.targets(sessionID, mode);
    // At once, before any write: a newer switch sees what this one is about to do.
    for (const id of targets) {
      this.wanted.set(id, mode);
      if (mode === 'unattended') this.optedIn.add(id);
      else this.optedIn.delete(id);
    }
    this.syncFlags(targets);
    this.save();
    this.deps.log.info(
      `Approval mode of session ${sessionID} set to ${mode}` +
        (targets.length > 1 ? ` with ${String(targets.length - 1)} subagent sessions` : ''),
    );
    let first: string | undefined;
    let failed = 0;
    for (const id of targets) {
      // A newer switch wants another mode for it: its own writes do it.
      if (this.intent(id) !== mode) continue;
      try {
        await this.write(id, mode);
      } catch (error) {
        failed++;
        first ??= error instanceof Error ? error.message : String(error);
      }
    }
    return first === undefined ? { ok: true } : { ok: false, error: first, failed };
  }

  /** The mode OpenCode's metadata names for the session, as the store has it. */
  private says(sessionID: string): ApprovalMode {
    return approvalOf(this.deps.store.session(sessionID)?.metadata);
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
   * (or, without an intent, OpenCode has it already); logs a failure, with the session ID only.
   */
  private async write(sessionID: string, mode: ApprovalMode): Promise<void> {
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
      // A widening that did not happen: what OpenCode says counts, without the opt-in. A
      // narrowing stays (fail-safe).
      if (mode === 'unattended' && this.wanted.get(sessionID) === 'unattended') {
        this.wanted.delete(sessionID);
        this.optedIn.delete(sessionID);
        this.syncFlags([sessionID]);
        this.save();
      }
      throw error;
    } finally {
      const left = (this.writes.get(sessionID) ?? 1) - 1;
      if (left > 0) this.writes.set(sessionID, left);
      else this.writes.delete(sessionID);
      this.settle([sessionID]);
    }
  }

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    const { store } = this.deps;
    if (change.reset) {
      // A snapshot: what is there is not new; what is kept for a session that is gone is over.
      const ids = store.sessions().map((session) => session.id);
      for (const id of ids) this.known.add(id);
      for (const id of [...this.wanted.keys()]) if (!store.session(id)) this.wanted.delete(id);
      for (const id of [...this.optedIn]) if (!store.session(id)) this.optedIn.delete(id);
      for (const id of [...this.told]) if (!store.session(id)) this.told.delete(id);
      this.settle([...this.wanted.keys()]);
      this.dropOptIns(ids);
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
        this.told.delete(id);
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
    if (changed) this.save();
  }

  /**
   * What is wanted for a session is reached: OpenCode has that mode and no write of this window is
   * on its way (a widening that lands later would undo a narrowing settled before it).
   */
  private settle(ids: Iterable<string>): void {
    for (const id of [...ids]) {
      const wanted = this.wanted.get(id);
      if (wanted === undefined || (this.writes.get(id) ?? 0) > 0) continue;
      if (this.says(id) !== wanted) continue;
      this.wanted.delete(id);
      this.syncFlags([id]);
    }
    this.save();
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
      this.wanted.set(sessionID, 'asConfigured');
      this.syncFlags([sessionID]);
      this.save();
    }
    this.write(sessionID, 'asConfigured').catch(() => {
      if (this.disposed || this.wanted.has(sessionID) || !this.deps.store.session(sessionID)) {
        return;
      }
      this.wanted.set(sessionID, 'asConfigured');
      this.syncFlags([sessionID]);
      this.save();
    });
  }

  /**
   * A new child gets what is wanted for its parent, if it has another mode, and the parent's
   * opt-in (FR-CHG-17.2): the child of a session the user made unattended here runs unattended.
   */
  private inherit(child: SessionRecord): void {
    // The parent was made unattended elsewhere: not honoured here, for its children neither.
    if (child.parentID !== undefined && this.widenedElsewhere(child.parentID)) return;
    const parent = this.intent(child.parentID ?? child.id);
    if (parent === 'unattended') this.optedIn.add(child.id);
    else this.optedIn.delete(child.id);
    if (this.says(child.id) === parent && !this.wanted.has(child.id)) {
      this.syncFlags([child.id]);
      this.save();
      return;
    }
    this.wanted.set(child.id, parent);
    this.syncFlags([child.id]);
    this.save();
    this.deps.log.debug(`Subagent session ${child.id} gets the approval mode ${parent}`);
    this.write(child.id, parent).catch(() => undefined);
  }

  /** Unattended in OpenCode, without the opt-in of this workspace or a switch of this window. */
  private widenedElsewhere(sessionID: string): boolean {
    return (
      this.says(sessionID) === 'unattended' &&
      !this.optedIn.has(sessionID) &&
      !this.wanted.has(sessionID)
    );
  }

  /**
   * Tells of the sessions among `ids` widened elsewhere that were not told of yet: the topmost of
   * each tree (a parent widened elsewhere covers its children). A session that says "as
   * configured" again is told of again the next time.
   */
  private tellWidened(ids: readonly string[]): void {
    const { store } = this.deps;
    const news: string[] = [];
    for (const id of ids) {
      if (!store.session(id)) continue;
      if (!this.widenedElsewhere(id)) {
        if (this.says(id) !== 'unattended') this.told.delete(id);
        continue;
      }
      if (this.told.has(id)) continue;
      this.told.add(id);
      const above = store.ancestry(id).slice(1);
      if (above.some((ancestor) => this.widenedElsewhere(ancestor))) continue;
      news.push(id);
    }
    if (news.length === 0) return;
    this.deps.log.info(
      `Approval mode unattended set outside this window for ${String(news.length)} session(s), not honoured: ${news.join(', ')}`,
    );
    for (const listener of [...this.widenedListeners]) listener(news);
  }

  /** The sessions this window keeps "as configured" whatever their metadata says. */
  private narrowedIDs(): string[] {
    return [...this.wanted]
      .filter(([, mode]) => mode === 'asConfigured')
      .map(([id]) => id)
      .sort();
  }

  /** Saves the narrowed sessions (`persist`) and the opt-ins (`optIns`) if they changed. */
  private save(): void {
    const narrowed = this.narrowedIDs();
    const narrowedKey = narrowed.join('\n');
    if (this.deps.persist && narrowedKey !== this.savedNarrowed) {
      this.savedNarrowed = narrowedKey;
      this.deps.persist.save(narrowed);
    }
    const optIns = [...this.optedIn].sort();
    const optInsKey = optIns.join('\n');
    if (this.deps.optIns && optInsKey !== this.savedOptIns) {
      this.savedOptIns = optInsKey;
      this.deps.optIns.save(optIns);
    }
  }

  /**
   * Sets the store flag `unattended` of these sessions to their mode, and tells of those widened
   * elsewhere, after the current change.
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
