// The approval mode of a session (SPEC-PERM-04, SPEC-CHG-11; FR-PERM-05, -07, FR-CHG-17): "as
// configured" (the default) or "unattended", in which the extension answers every permission
// request OpenCode asks about with `once` (unattended.ts).
//
// The mode lives in OpenCode, in `Session.metadata["vscodeExt.modes"].approval`, so it survives a
// reload (FR-CHG-17.3) and other windows see it. A new session has no metadata: "as configured".
// Only the exact value "unattended" makes a session unattended; anything else is "as configured".
//
// Writing (SPEC-CHG-11, probe of #77): a `PATCH` with `metadata` replaces the whole object, and of
// two writes at the same time one wins whole. So `MetadataWriter` reads the record from OpenCode,
// changes its own key and keeps every other one (`vscodeExt.grants`, other clients' keys), writes
// the whole object, and writes to one session one at a time.
//
// Which mode counts (`ApprovalModes.mode`):
// - Going unattended takes effect once OpenCode has the mode (its `session.metadata.updated`, or
//   the snapshot of a resync): the extension never approves on a mode it only meant to write.
// - Going back to "as configured" takes effect at once, before the write: from the switch on no
//   request is approved automatically. The window keeps the session "as configured" until
//   OpenCode says so too, also when the write fails (fail-safe: it then stays so in this window
//   until the user switches again or the window reloads).
// - Children (subagents, SPEC-CHG-11, FR-CHG-17.2): OpenCode copies the parent's metadata into a
//   child when it creates it (OS-1). On `session.created` a child whose mode differs from its
//   parent's (a write to the parent on its way, a child of a session switched meanwhile) gets its
//   parent's. A switch of a parent goes to its children: to unattended those that run or wait,
//   back to "as configured" every one that is unattended, so a subagent that resumes later never
//   runs unattended against the parent's mode.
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
}

/** How a switch went: the sessions it could not write, by the message of the first failure. */
export type SwitchOutcome = { ok: true } | { ok: false; error: string; failed: number };

export class ApprovalModes {
  /**
   * Sessions this window keeps "as configured" although their metadata says "unattended": a switch
   * back is on its way, or its write failed. Deleted once the metadata says "as configured" too, or
   * when the user switches to unattended again.
   */
  private readonly narrowed = new Set<string>();
  /** The mode a write of this window is about to give a session: what its new children get. */
  private readonly writing = new Map<string, { mode: ApprovalMode; count: number }>();
  /** The sessions the modes have seen: a session that is not one of them is new. */
  private readonly known = new Set<string>();
  private readonly flagsDue = new Set<string>();
  private flagsScheduled = false;
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: ModesDeps) {
    for (const session of deps.store.sessions()) this.known.add(session.id);
    this.subscription = deps.store.onDidChange((change) => this.storeChanged(change));
    this.syncFlags(deps.store.sessions().map((session) => session.id));
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
  }

  /** The approval mode that counts for a session now (see the top of this file). */
  mode(sessionID: string): ApprovalMode {
    if (this.narrowed.has(sessionID)) return 'asConfigured';
    return approvalOf(this.deps.store.session(sessionID)?.metadata);
  }

  isUnattended(sessionID: string): boolean {
    return this.mode(sessionID) === 'unattended';
  }

  /**
   * The sessions a switch of `sessionID` to `mode` writes, the session first: of its descendants
   * (any depth, parents before their children) those not in `mode`; to unattended only those that
   * run or wait for a permission (FR-CHG-17.2, "running children").
   */
  targets(sessionID: string, mode: ApprovalMode): string[] {
    const below = this.deps.store
      .descendants(sessionID)
      .filter(
        (descendant) =>
          this.mode(descendant.id) !== mode &&
          (mode === 'asConfigured' || this.runs(descendant.id)),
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
   * Switches the session and its children (`targets`) to `mode`. Back to "as configured" holds at
   * once; unattended holds once OpenCode has it. The writes go one after the other; one that fails
   * does not stop the others.
   */
  async set(sessionID: string, mode: ApprovalMode): Promise<SwitchOutcome> {
    const targets = this.targets(sessionID, mode);
    for (const id of targets) {
      if (mode === 'asConfigured') this.narrow(id);
      // The user wants it unattended again: what OpenCode says counts.
      else if (this.narrowed.delete(id)) this.syncFlags([id]);
    }
    this.deps.log.info(
      `Approval mode of session ${sessionID} set to ${mode}` +
        (targets.length > 1 ? ` with ${String(targets.length - 1)} subagent sessions` : ''),
    );
    let first: string | undefined;
    let failed = 0;
    for (const id of targets) {
      try {
        await this.write(id, mode);
      } catch (error) {
        failed++;
        first ??= error instanceof Error ? error.message : String(error);
      }
    }
    return first === undefined ? { ok: true } : { ok: false, error: first, failed };
  }

  /** The session runs or waits for a permission: a "running child" gets a new mode. */
  private runs(sessionID: string): boolean {
    return (
      this.deps.store.serverStatus(sessionID) !== 'idle' ||
      this.deps.store.permissions(sessionID).length > 0
    );
  }

  /** Keeps the session "as configured" in this window from now on, while it says "unattended". */
  private narrow(sessionID: string): void {
    if (approvalOf(this.deps.store.session(sessionID)?.metadata) !== 'unattended') return;
    if (this.narrowed.has(sessionID)) return;
    this.narrowed.add(sessionID);
    this.syncFlags([sessionID]);
  }

  /** Writes the mode of one session; logs a failure, with the session ID only. */
  private async write(sessionID: string, mode: ApprovalMode): Promise<void> {
    const writing = this.writing.get(sessionID);
    if (writing && writing.mode === mode) writing.count++;
    else this.writing.set(sessionID, { mode, count: 1 });
    try {
      await this.deps.writer.update(sessionID, (metadata) =>
        approvalOf(metadata) === mode ? undefined : withApproval(metadata, mode),
      );
      this.deps.log.debug(`Wrote the approval mode ${mode} of session ${sessionID}`);
    } catch (error) {
      const type =
        error instanceof Error && 'type' in error && typeof error.type === 'string'
          ? error.type
          : error instanceof Error
            ? error.name
            : 'Error';
      this.deps.log.warn(`Writing the approval mode of session ${sessionID} failed: ${type}`);
      throw error;
    } finally {
      const now = this.writing.get(sessionID);
      if (now && now.mode === mode && --now.count <= 0) this.writing.delete(sessionID);
    }
  }

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    const { store } = this.deps;
    if (change.reset) {
      // A snapshot: what is there is not new; a narrowed session that OpenCode has as configured
      // now, or that is gone, is no longer narrowed.
      const ids = store.sessions().map((session) => session.id);
      for (const id of ids) this.known.add(id);
      this.settleNarrowed(this.narrowed);
      this.syncFlags(ids);
      return;
    }
    if (!change.kinds.has('sessions')) return;
    const created: SessionRecord[] = [];
    for (const id of change.sessionIDs) {
      const record = store.session(id);
      if (!record) {
        this.known.delete(id);
        this.narrowed.delete(id);
        continue;
      }
      if (!this.known.has(id)) {
        this.known.add(id);
        created.push(record);
      }
    }
    this.settleNarrowed([...change.sessionIDs].filter((id) => this.narrowed.has(id)));
    this.syncFlags(change.sessionIDs);
    for (const child of created) this.inherit(child);
  }

  /** Narrowed sessions whose metadata says "as configured" now, or that are gone, are not. */
  private settleNarrowed(ids: Iterable<string>): void {
    for (const id of [...ids]) {
      const record = this.deps.store.session(id);
      if (!record || approvalOf(record.metadata) !== 'unattended') this.narrowed.delete(id);
    }
  }

  /** A new child gets the mode of its parent, if it has another (FR-CHG-17.2). */
  private inherit(child: SessionRecord): void {
    const { parentID } = child;
    if (parentID === undefined) return;
    const parent = this.writing.get(parentID)?.mode ?? this.mode(parentID);
    if (this.mode(child.id) === parent) return;
    if (parent === 'asConfigured') this.narrow(child.id);
    this.deps.log.debug(`Subagent session ${child.id} gets the approval mode ${parent}`);
    this.write(child.id, parent).catch(() => undefined);
  }

  /** Sets the store flag `unattended` of these sessions to their mode, after the current change. */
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
    });
  }
}
