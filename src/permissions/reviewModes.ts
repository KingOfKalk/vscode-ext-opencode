// The review mode of a session (SPEC-CHG-11; FR-CHG-12, FR-CHG-17): "per task" or "none" (per
// change joins in v0.7.0). It lives in OpenCode, in `Session.metadata["vscodeExt.modes"].review`,
// beside the approval mode (modes.ts), so it survives a reload (FR-CHG-17.3) and other windows see
// it. A missing or unknown value is the default, `opencode.reviewMode.default` (FR-CHG-17.1): a
// value another client wrote, or one a later version knows, never breaks a session.
//
// Unlike the approval mode, the review mode widens nothing: it needs no opt-in, and what the
// session shows is what OpenCode has (`mode`), not what this window meant to write. The writes are
// those of the approval mode: the whole metadata object, read from OpenCode right before it, every
// other key kept, one write per session at a time (`MetadataWriter`).
//
// - A session this extension creates gets its mode with `POST /api/session` (`withReview`), so it
//   needs no write at all.
// - A switch writes the session first, then every descendant (any depth, parents before their
//   children) that does not have the mode: OpenCode copies the parent's metadata into a child once,
//   at creation, and never updates it (OS-1), so a child that already exists would keep the old
//   mode. If the write of the session fails, its children are not written.
// - A child created while a switch is on its way (or later) gets what is wanted for its parent
//   (FR-CHG-17.2): the mode of the switch in progress, else the one the parent's metadata names.
//   A parent without a mode of its own passes on nothing: the child is on the default as well.
//
// No VS Code API here: the unit tests drive it with a real store and a fake client.
import type { StoreChange } from '../store/state';
import {
  explicitReview,
  type MetadataWriter,
  type ModesStore,
  type ReviewMode,
  reviewOf,
  type SwitchOutcome,
  withReview,
} from './modes';

export interface ReviewModesDeps {
  store: Pick<ModesStore, 'session' | 'sessions' | 'descendants' | 'onDidChange'>;
  writer: Pick<MetadataWriter, 'update'>;
  log: { debug(message: string): void; info(message: string): void; warn(message: string): void };
  /** The default of `opencode.reviewMode.default`, read each time (the setting can change). */
  defaultMode: () => ReviewMode;
}

export class ReviewModes {
  /** What a switch in progress wants per session, with its number: a newer switch takes over. */
  private readonly wanted = new Map<string, { mode: ReviewMode; switchNo: number }>();
  private switches = 0;
  /** The sessions seen: a session that is not one of them is new. */
  private known = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: ReviewModesDeps) {
    for (const session of deps.store.sessions()) this.known.add(session.id);
    this.subscription = deps.store.onDidChange((change) => this.storeChanged(change));
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.listeners.clear();
  }

  /** The review mode that counts for a session now: what OpenCode has, else the default. */
  mode(sessionID: string): ReviewMode {
    return reviewOf(this.deps.store.session(sessionID)?.metadata, this.deps.defaultMode());
  }

  /**
   * The mode this window wants for a session: that of a switch in progress, else the one that
   * counts. A switch to it changes nothing.
   */
  intent(sessionID: string): ReviewMode {
    return this.wanted.get(sessionID)?.mode ?? this.mode(sessionID);
  }

  /** Call after `opencode.reviewMode.default` changed: sessions without a mode of their own follow it. */
  defaultChanged(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** Called when the shown mode of sessions without a mode of their own changed (the default). */
  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * The sessions a switch of `sessionID` to `mode` writes, the session first: of its descendants
   * those that do not have the mode named (by their metadata, or by a switch in progress that
   * this one takes over), parents before their children.
   */
  targets(sessionID: string, mode: ReviewMode): string[] {
    const { store } = this.deps;
    const below = store
      .descendants(sessionID)
      .filter((descendant) => {
        const record = store.session(descendant.id);
        if (record === undefined) return false;
        const wanted = this.wanted.get(descendant.id);
        return (wanted === undefined ? explicitReview(record.metadata) : wanted.mode) !== mode;
      })
      .sort((a, b) => a.depth - b.depth)
      .map((descendant) => descendant.id);
    return [sessionID, ...below];
  }

  /**
   * Switches the session and its descendants to `mode`: the user's choice, which holds once
   * OpenCode has it. The session is written first, then its descendants one after the other; a
   * failure for the session writes no child, one for a child does not stop the others, and those a
   * newer switch took over are left out.
   */
  async set(sessionID: string, mode: ReviewMode): Promise<SwitchOutcome> {
    const targets = this.targets(sessionID, mode);
    const switchNo = ++this.switches;
    // At once, before any write: a child created meanwhile sees what this switch is about to do.
    for (const id of targets) this.wanted.set(id, { mode, switchNo });
    this.deps.log.info(
      `Review mode of session ${sessionID} set to ${mode}` +
        (targets.length > 1 ? ` with ${String(targets.length - 1)} subagent sessions` : ''),
    );
    let first: string | undefined;
    let failed = 0;
    try {
      for (const [index, id] of targets.entries()) {
        // A newer switch wants another mode for it: its own writes do it.
        if (this.wanted.get(id)?.switchNo !== switchNo) continue;
        try {
          await this.write(id, mode);
        } catch (error) {
          failed++;
          first ??= error instanceof Error ? error.message : String(error);
          // The session did not get the mode: its children do not either.
          if (index === 0) break;
        }
      }
    } finally {
      for (const id of targets) {
        if (this.wanted.get(id)?.switchNo === switchNo) this.wanted.delete(id);
      }
    }
    return first === undefined ? { ok: true } : { ok: false, error: first, failed };
  }

  /** Writes the mode of one session, unless a newer switch wants another one by now. */
  private async write(sessionID: string, mode: ReviewMode): Promise<void> {
    try {
      await this.deps.writer.update(sessionID, (metadata) => {
        const wanted = this.wanted.get(sessionID);
        if (wanted !== undefined && wanted.mode !== mode) return undefined;
        return explicitReview(metadata) === mode ? undefined : withReview(metadata, mode);
      });
      this.deps.log.debug(`Wrote the review mode ${mode} of session ${sessionID}`);
    } catch (error) {
      const type =
        error instanceof Error && 'type' in error && typeof error.type === 'string'
          ? error.type
          : error instanceof Error
            ? error.name
            : 'Error';
      this.deps.log.warn(`Writing the review mode of session ${sessionID} failed: ${type}`);
      throw error;
    }
  }

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    const { store } = this.deps;
    if (change.reset) {
      // A snapshot: what is there is not new.
      this.known = new Set(store.sessions().map((session) => session.id));
      for (const id of [...this.wanted.keys()]) if (!store.session(id)) this.wanted.delete(id);
      return;
    }
    if (!change.kinds.has('sessions')) return;
    for (const id of change.sessionIDs) {
      const record = store.session(id);
      if (!record) {
        this.known.delete(id);
        this.wanted.delete(id);
        continue;
      }
      if (this.known.has(id)) continue;
      this.known.add(id);
      if (record.parentID !== undefined) this.inherit(id, record.parentID);
    }
  }

  /**
   * A new child (FR-CHG-17.2) gets what is wanted for its parent, if that is a mode of its own and
   * the child's metadata does not name it already (the usual case: OpenCode copied it).
   */
  private inherit(childID: string, parentID: string): void {
    const { store } = this.deps;
    const parent =
      this.wanted.get(parentID)?.mode ?? explicitReview(store.session(parentID)?.metadata);
    if (parent === undefined) return;
    if (explicitReview(store.session(childID)?.metadata) === parent) return;
    const switchNo = ++this.switches;
    this.wanted.set(childID, { mode: parent, switchNo });
    this.deps.log.debug(`Subagent session ${childID} gets the review mode ${parent}`);
    this.write(childID, parent)
      .catch(() => undefined)
      .finally(() => {
        if (this.wanted.get(childID)?.switchNo === switchNo) this.wanted.delete(childID);
      });
  }
}
