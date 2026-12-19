// The review mode of a session (SPEC-CHG-11; FR-CHG-12, FR-CHG-17): "per change", "per task" or
// "none". It lives in OpenCode, in `Session.metadata["vscodeExt.modes"].review`,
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
//   A parent without a mode of its own passes on nothing: the child is on the default as well. If
//   the write of that parent then fails, the child gets back what it had: it must not keep a mode
//   its parent did not get. For "per change" it also stops trying to write its rules and has those
//   it got removed (R4). A child created while this window switches its parent away from "per
//   change" has the rules and marker it copied removed after its mode (R5); if that switch fails
//   for the parent, the child gets "per change" back with its rules, in one PATCH, never the mode
//   alone (#379).
// - One request per session, one after the other (OpenCode answers each in turn): a tree of 1,000
//   subagent sessions is some 2,000 requests (a read and a write each), so a switch over 100
//   sessions says so in the log.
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
  withoutReview,
} from './modes';
import { RETRY_MAX_MS, RulesError } from './perChange';

/** A switch over more subagent sessions than this is logged as a long one (one request each). */
export const LONG_SWITCH = 100;

/** The type of an error for a log line: never its message (it may name a path). */
function typeOf(error: unknown): string {
  if (error instanceof RulesError) return error.reason;
  if (error instanceof Error && 'type' in error && typeof error.type === 'string') {
    return error.type;
  }
  return error instanceof Error ? error.name : 'Error';
}

/** A child created while its parent's switch was on its way, and the mode it had before. */
interface Follower {
  childID: string;
  /** The number of the child's own write: a newer switch has another one. */
  switchNo: number;
  /**
   * The modes it may have from the switches it follows back: that of its list's switch, and for a
   * child of a follower also those its parent follower may have, with the mode the child got when
   * it was created (#385, m-D a). Its give-back writes only where the record names one of them.
   */
  modes: ReadonlySet<ReviewMode>;
  /** What the child had (one in its parent's list: what its parent follower had). */
  before: ReviewMode | undefined;
  /**
   * The mode its parent session named when the child was created (one in the list of its parent's
   * switch): if the parent names another one by the give-back (an older switch that went through
   * meanwhile, another window), the child goes back to that one (#385, m2-4).
   */
  parentAt: ReviewMode | undefined;
  /** What its give-back writes, once it started: a child that follows it goes back to the same. */
  resolved?: ReviewMode | undefined;
  /**
   * Its give-back found its parent wanted by a switch still on its way (an older one put back,
   * #385 m2-4): the child follows that switch instead, as if created under it now (`inherit`), and
   * so do the children that follow it.
   */
  rehomed?: boolean;
  /**
   * The list it is in: that of the switch it follows back. A child has one follower per list it
   * is in (#385, m-D a): one in the list of its parent's switch, one after each follower of its
   * parent.
   */
  walk: Walk;
  /** The follower it follows back after (m2): it goes back only once that one did (#382, m4.1). */
  parent?: Follower;
  /**
   * The newer switches of the user that took the child over (#382, n7, M1-r): no give-back while
   * one holds it. Marked, not removed, so a give-back that walks the list meanwhile still sees the
   * followers added after it (m2). A switch whose mode did not land on its own session lets go
   * again (n8, review m-B).
   */
  claims: Set<number>;
  /** Its give-back has started: a child created under it from now on follows what it has. */
  done?: boolean;
  /** Set when its give-back starts: whether it landed, the child has what it had before (m4.1). */
  landed?: Promise<boolean>;
  /**
   * Its give-back wrote nothing as a newer switch held it, or took its write over, or as its parent
   * follower's did so (#385, n2-3): written again once no switch holds it any more (#382, reviews
   * m-A, m-C); never where one that holds it went through.
   */
  lost?: boolean;
  /** Its give-back's write is on its way: its list stays (#385, m2-1). */
  writing?: boolean;
  /** What `landed` resolved to, once it did: a follower that did not land is redone after its parent. */
  ok?: boolean;
}

/**
 * Whether a newer switch holds the follower: one took it over, or the follower it follows back
 * (a switch takes over a whole tree, so also a child created in it later).
 */
function held(follower: Follower): boolean {
  for (let each: Follower | undefined = follower; each !== undefined; each = each.parent) {
    if (each.claims.size > 0) return true;
  }
  return false;
}

/**
 * The children that followed one switch, and whether its mode did not land on its session: its
 * write failed, or a newer switch took it over (#385, m2-3). A failed one stays after its switch
 * ended while any of its followers may still be given back (#385, m2-1).
 */
interface Walk {
  switchNo: number;
  followers: Follower[];
  failed: boolean;
}

/**
 * What a switch in progress wants for a session. `giveBack`: the wish of a give-back (#379), with
 * its follower; `over`: a give-back this wish took over, written again if its switch fails for its
 * session (#382, m3, m10); `prev`: the wish it replaced, of a switch still on its way, put back if
 * this switch's mode does not land on its session (#385, m2-4).
 */
interface Wish {
  mode: ReviewMode;
  switchNo: number;
  giveBack?: Follower;
  over?: Follower;
  prev?: Wish;
}

/** A write that went to a session (`ReviewModes.lastWrite`), with the one before it. */
interface Written {
  switchNo: number;
  mode: ReviewMode;
  last?: Written;
}

export interface ReviewModesDeps {
  store: Pick<ModesStore, 'session' | 'sessions' | 'descendants' | 'onDidChange'>;
  writer: Pick<MetadataWriter, 'update'>;
  log: { debug(message: string): void; info(message: string): void; warn(message: string): void };
  /** The default of `opencode.reviewMode.default`, read each time (the setting can change). */
  defaultMode: () => ReviewMode;
  /**
   * The session rules of "per change" (perChange.ts, SPEC-PERM-06): a switch to it writes the rules
   * of a session with its mode in one PATCH (`enter`, #375; a failure leaves the mode as it was); a
   * switch away writes the mode first, then restores the rules (so edits ask until then). `only`:
   * nothing is written where it refuses the metadata as read (a give-back, #379). Resolves whether
   * a PATCH went. Required: "per change" never goes without its rules (review 1 of issue 360).
   */
  rules: {
    enter(
      sessionID: string,
      only?: (metadata: unknown) => boolean,
      fresh?: boolean,
    ): Promise<boolean>;
    leave(sessionID: string): Promise<void>;
    /**
     * Checks the rules of a session in "per change" once a wish for it went
     * (`PerChangeRules.check`, #385): a wish for another mode kept them from being synced.
     */
    check?(sessionID: string): void;
  };
  /**
   * The first delay before a new child's rules are tried again (default 1 s, doubled up to 60 s):
   * its mode follows only once they are there, and it is held meanwhile (N5).
   */
  retryMs?: number;
}

export class ReviewModes {
  /** What a switch in progress wants per session, with its number: a newer switch takes over. */
  private readonly wanted = new Map<string, Wish>();
  private switches = 0;
  /**
   * The children created while a switch's write of its session was on its way, by switch: of the
   * switches in progress, and of those that failed while a follower may still be given back
   * (#385, m2-1).
   */
  private readonly walks = new Map<number, Walk>();
  /**
   * The switches in progress (`set`), each with a promise that settles once its wishes are final:
   * put back where its mode did not land on its session, or gone at its end (#385, m2-4).
   */
  private readonly running = new Map<number, Promise<void>>();
  /**
   * The writes whose wish a failing newer switch puts back (#385, m2-4): a switch until its mode
   * did not land on its session, or until its end; a child's own write until its end.
   */
  private readonly live = new Set<number>();
  /**
   * Per session, the newest switch (or child's own write) whose mode was written or found there,
   * while switches are on their way (#385): an older one's write of another mode that comes later
   * in the writer's queue (a switch to "per change" waits for the agent list first) is refused, so
   * it does not undo a newer one that went through.
   */
  private readonly lastWrite = new Map<string, Written>();
  /**
   * The children whose give-back of the metadata alone is on its way, with how many: a newer switch
   * targets them, so its write follows the give-back's (#382, review m-C).
   */
  private readonly givingBack = new Map<string, number>();
  /**
   * The followers in the lists of `walks`, by session (m2): a child created under one whose
   * give-back has not started follows it back, in each of its lists (#385, m-D).
   */
  private readonly following = new Map<string, Follower[]>();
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

  /**
   * The review mode that counts for a session now: what OpenCode has, else the default ("per
   * change" as a default counts as "per task": `reviewOf`).
   */
  mode(sessionID: string): ReviewMode {
    return reviewOf(this.deps.store.session(sessionID)?.metadata, this.deps.defaultMode());
  }

  /**
   * The mode this window wants for a session: that of a switch in progress, else the one that
   * counts. A switch to it changes nothing.
   */
  intent(sessionID: string): ReviewMode {
    const wanted = this.wanted.get(sessionID)?.mode;
    return wanted ?? this.mode(sessionID);
  }

  /**
   * Whether the session's edits are held for review (SPEC-PERM-06): OpenCode has
   * "per change" for it, or a switch of this window to it is on its way. A switch away holds them
   * until OpenCode has the other mode: over-hold, never under.
   */
  perChange(sessionID: string): boolean {
    return (
      this.wanted.get(sessionID)?.mode === 'perChange' ||
      explicitReview(this.deps.store.session(sessionID)?.metadata) === 'perChange'
    );
  }

  /**
   * The mode a switch of this window in progress wants for the session, if one does (also a
   * child's inherited mode on its way): the rules of "per change" follow it, not the record, while
   * it lasts (perChange.ts, M2).
   */
  wantedMode(sessionID: string): ReviewMode | undefined {
    return this.wanted.get(sessionID)?.mode;
  }

  /**
   * Whether a switch of the session to `mode` writes anything: the session does not have it of its
   * own yet (one that follows the default has none, and choosing the default pins it: a later change
   * of the setting must not move it), or a subagent session does not have it, or a give-back of a
   * failed switch may still reach the session or a descendant (#382, M1-r): the switch takes them
   * over, so they keep the mode chosen.
   */
  needsWrite(sessionID: string, mode: ReviewMode): boolean {
    return (
      this.named(sessionID, this.deps.store.session(sessionID)?.metadata) !== mode ||
      this.targets(sessionID, mode).length > 1 ||
      this.waiting(sessionID)
    );
  }

  /** The session and its descendants: what a switch of it takes over (#382, n7, M1-r). */
  private tree(sessionID: string): Set<string> {
    return new Set([sessionID, ...this.deps.store.descendants(sessionID).map(({ id }) => id)]);
  }

  /**
   * Whether the session or a descendant follows a switch that may still give it back: also one a
   * newer switch in progress holds (it may let go again), and one whose give-back wrote nothing
   * while held (`lost`, written again later) (#385, m2-2); not one a switch that went through holds.
   */
  private waiting(sessionID: string): boolean {
    const tree = this.tree(sessionID);
    for (const { followers } of this.walks.values()) {
      for (const follower of followers) {
        if (tree.has(follower.childID) && this.givable(follower)) return true;
      }
    }
    return false;
  }

  /**
   * Whether a switch that went through holds the follower (or the follower it follows back after):
   * its claim stays, so the follower is never given back. A switch whose mode did not land lets go
   * before it ends (`letGo`), so a claim of a switch no longer in progress is one that went through.
   */
  private kept(follower: Follower): boolean {
    for (let each: Follower | undefined = follower; each !== undefined; each = each.parent) {
      for (const switchNo of each.claims) if (!this.running.has(switchNo)) return true;
    }
    return false;
  }

  /**
   * Whether the follower may still be given back: its give-back has not started, or wrote nothing
   * while held (`lost`), and no switch that went through holds it (#385, m2-1, m2-2).
   */
  private givable(follower: Follower): boolean {
    return (follower.done !== true || follower.lost === true) && !this.kept(follower);
  }

  /**
   * Whether a write of `mode` for `switchNo` may go to the session (`lastWrite`): not where a newer
   * one of another mode went there already. Called in the writer's callback; marks it as the newest.
   */
  private mayWrite(sessionID: string, switchNo: number, mode: ReviewMode): boolean {
    const last = this.lastWrite.get(sessionID);
    if (last !== undefined && last.switchNo > switchNo && last.mode !== mode) return false;
    if (last === undefined || last.switchNo <= switchNo) {
      this.lastWrite.set(sessionID, { switchNo, mode, ...(last === undefined ? {} : { last }) });
    }
    return true;
  }

  /** A write marked by `mayWrite` that failed: the one before it is the newest one there again. */
  private wroteNot(sessionID: string, switchNo: number): void {
    const mine = this.lastWrite.get(sessionID);
    if (mine?.switchNo !== switchNo) return;
    if (mine.last === undefined) this.lastWrite.delete(sessionID);
    else this.lastWrite.set(sessionID, mine.last);
  }

  /** Adds a follower to its list and to `following`. */
  private addFollower(follower: Follower): void {
    follower.walk.followers.push(follower);
    const list = this.following.get(follower.childID);
    if (list === undefined) this.following.set(follower.childID, [follower]);
    else list.push(follower);
  }

  /** Nothing on its way any more: no older write can come (`lastWrite`). */
  private forget(): void {
    if (this.running.size === 0 && this.live.size === 0) this.lastWrite.clear();
  }

  /**
   * Drops the lists of switches that ended where none of their followers may still be given back
   * (#385, m2-1): those of switches that went through at once, those of failed ones once each
   * follower is given back, or held by a switch that went through.
   */
  private prune(): void {
    this.forget();
    for (const walk of [...this.walks.values()]) {
      if (this.running.has(walk.switchNo)) continue;
      if (
        walk.failed &&
        walk.followers.some((follower) => follower.writing === true || this.givable(follower))
      ) {
        continue;
      }
      this.walks.delete(walk.switchNo);
      for (const follower of walk.followers) {
        const rest = this.following.get(follower.childID)?.filter((each) => each !== follower);
        if (rest === undefined || rest.length === 0) this.following.delete(follower.childID);
        else this.following.set(follower.childID, rest);
      }
    }
  }

  /**
   * The newest of a chain of replaced wishes whose write is still live, for a failing switch to put
   * back (#385, m2-4). A give-back's wish is not put back: the switch writes it again (`over`). Nor
   * is one older than the newest write that went to the session (`lastWrite`): that one replaced it.
   */
  private livePrev(wish: Wish | undefined, sessionID: string): Wish | undefined {
    const floor = this.lastWrite.get(sessionID)?.switchNo ?? 0;
    for (let each = wish; each !== undefined && each.switchNo >= floor; each = each.prev) {
      if (each.giveBack === undefined && this.live.has(each.switchNo)) return each;
    }
    return undefined;
  }

  /**
   * Runs a write of a switch (or a child's own write) to one session while its wish is there
   * (#385, m2-4): where a newer switch took the session over, once that switch's wishes are final,
   * and only if it put this wish back (its mode did not land on its own session); again where the
   * wish changed during the write. Resolves whether the write ran with the wish in place and was
   * applied (`write` and `enter` refuse an older write after a newer one, `mayWrite`).
   */
  private async whileWanted(
    sessionID: string,
    switchNo: number,
    write: () => Promise<boolean>,
  ): Promise<boolean> {
    for (;;) {
      if (this.disposed) return false;
      const mine = this.wanted.get(sessionID);
      if (mine?.switchNo !== switchNo) {
        const newer = mine === undefined ? undefined : this.running.get(mine.switchNo);
        if (newer === undefined) return false;
        await newer;
        if (this.wanted.get(sessionID) === mine) return false;
        continue;
      }
      const applied = await write();
      if (this.wanted.get(sessionID) === mine) return applied;
    }
  }

  /**
   * The mode a session has for a switch: that of a switch in progress, which the switch takes over,
   * else the one its metadata names. A session whose give-back is on its way has no mode here at
   * all (#379, reviews m1, M1): every newer switch targets and claims it, whatever its mode. A
   * switch to "per change" writes it itself after the give-back (which may fail or be refused, and
   * is not tried again); a switch to another mode takes the wish over, so the give-back writes
   * nothing, or its write is followed by the newer one's. A newer switch that fails for its own
   * session writes the give-back again (#382, m3, m10), once no other switch holds the session
   * (m-A). So it is with a give-back of the metadata alone on its way (#382, m-C).
   */
  private named(sessionID: string, metadata: unknown): ReviewMode | undefined {
    const wanted = this.wanted.get(sessionID);
    if (wanted?.giveBack || this.givingBack.has(sessionID)) return undefined;
    return wanted === undefined ? explicitReview(metadata) : wanted.mode;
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
   * Drops the wish of a session. Where the record names "per change", its rules are checked now:
   * a wish for another mode (this one or one it replaced) kept them from being synced, and its
   * switch may end without a write, so a child created before or during it would keep the copy of
   * its parent's rules (#385). A check writes nothing where they are right.
   */
  private unwish(sessionID: string): void {
    const wish = this.wanted.get(sessionID);
    this.wanted.delete(sessionID);
    if (wish === undefined) return;
    if (explicitReview(this.deps.store.session(sessionID)?.metadata) !== 'perChange') return;
    this.deps.rules.check?.(sessionID);
  }

  /**
   * The sessions a switch of `sessionID` to `mode` writes, the session first: of its descendants
   * those whose metadata does not name the mode, or for which a switch in progress (which this one
   * takes over) wants a mode, parents before their children.
   */
  targets(sessionID: string, mode: ReviewMode): string[] {
    const { store } = this.deps;
    const below = store
      .descendants(sessionID)
      .filter((descendant) => {
        const record = store.session(descendant.id);
        if (record === undefined) return false;
        // A child a switch on its way (or its own write) wants a mode for is taken over, whatever
        // that mode and its record: that switch may fail for its own session and write no child,
        // or a failing newer one may put back an older wish for another mode (#385).
        return (
          this.wanted.has(descendant.id) ||
          this.givingBack.has(descendant.id) ||
          explicitReview(record.metadata) !== mode
        );
      })
      .sort((a, b) => a.depth - b.depth)
      .map((descendant) => descendant.id);
    return [sessionID, ...below];
  }

  /**
   * Switches the session and its descendants to `mode`: the user's choice, which holds once
   * OpenCode has it. The session is written first, then its descendants one after the other; a
   * failure for the session writes no child, one for a child does not stop the others, and those a
   * newer switch took over are left out, unless that switch's mode does not land on its own
   * session: then this switch writes them after all (#385, m2-4).
   */
  async set(sessionID: string, mode: ReviewMode): Promise<SwitchOutcome> {
    const targets = this.targets(sessionID, mode);
    const switchNo = ++this.switches;
    // At once, before any write: a child created meanwhile sees what this switch is about to do. A
    // give-back on its way that this switch takes over is kept with the wish (m3, m10), and so is
    // the wish of a switch still on its way that it replaces (#385, m2-4).
    for (const id of targets) {
      const old = this.wanted.get(id);
      const over = old?.giveBack ?? old?.over;
      const prev = this.livePrev(old, id);
      this.wanted.set(id, {
        mode,
        switchNo,
        ...(over === undefined ? {} : { over }),
        ...(prev === undefined ? {} : { prev }),
      });
    }
    // The session and every descendant are the user's now, not only those this switch writes: no
    // give-back of an older switch's failure, also for a child that has the mode already, through
    // its record or its own write on its way (#382, n7, M1-r); also of a switch that ended, whose
    // followers may still be given back (#385, m2-1).
    const tree = this.tree(sessionID);
    const taken: Follower[] = [];
    for (const { followers } of this.walks.values()) {
      for (const follower of followers) {
        if (!tree.has(follower.childID)) continue;
        follower.claims.add(switchNo);
        taken.push(follower);
      }
    }
    this.deps.log.info(
      `Review mode of session ${sessionID} set to ${mode}` +
        (targets.length > 1 ? ` with ${String(targets.length - 1)} subagent sessions` : ''),
    );
    // One request each, one after the other: say so for a long tree (session IDs and counts only).
    if (targets.length - 1 > LONG_SWITCH) {
      this.deps.log.info(
        `Review mode switch of session ${sessionID} writes ${String(targets.length)} sessions, one after the other`,
      );
    }
    let first: string | undefined;
    let failed = 0;
    const fail = (error: unknown) => {
      failed++;
      first ??= error instanceof Error ? error.message : String(error);
    };
    const walk: Walk = { switchNo, followers: [], failed: false };
    this.walks.set(switchNo, walk);
    let settle: () => void = () => undefined;
    this.running.set(
      switchNo,
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    this.live.add(switchNo);
    try {
      const { rules } = this.deps;
      // "Per change": each target's rules and its mode in one PATCH, parents before their children
      // (F5, M1, #375), so a child created meanwhile copies its parent's rules, never a mode without
      // them, and no record carries the rules' marker without the mode however long the switch
      // takes (another window would take it for a leftover, R2). A target whose rules failed gets
      // no mode.
      const withRules = mode === 'perChange';
      const moded = new Set<string>();
      // A newer switch took the write of the session over (its wish was there when the read came
      // back): this switch's mode did not land on the session, so it writes none of the children
      // and holds none of them (#382, review m-B). The session is the first target, and its wish is
      // this switch's until the first write: nothing to check before (#385, n2-2).
      let superseded = false;
      let sessionFailed = false;
      try {
        if (withRules) {
          const wrote = await this.enter(sessionID, switchNo);
          // A missing wish (another failing switch removed it) is not a newer one (#385, n2-1).
          const now = this.wanted.get(sessionID);
          if (
            wrote === 'refused' ||
            (wrote === 'not' && now !== undefined && now.switchNo !== switchNo && now.mode !== mode)
          ) {
            superseded = true;
          }
        } else {
          if (!(await this.write(sessionID, mode, switchNo))) superseded = true;
          moded.add(sessionID);
        }
      } catch (error) {
        fail(error);
        // IDs and the error type only.
        if (withRules) {
          this.deps.log.warn(
            `Writing the review rules and mode of session ${sessionID} failed: ${typeOf(error)}`,
          );
        }
        // The session did not get the mode (or the rules): its children do not either.
        sessionFailed = true;
      }
      if (!sessionFailed && !superseded) {
        // Its mode landed on the session: the older switches it replaced are done with, and a newer
        // one that fails puts none of their wishes back (#385, m2-4).
        for (const id of targets) {
          const wish = this.wanted.get(id);
          if (wish?.switchNo === switchNo) wish.prev = undefined;
        }
        // Give-backs this switch took over and could not write for a child (#385, open point 3).
        const rewrite: Follower[] = [];
        for (const id of targets.slice(1)) {
          try {
            const wrote = await this.whileWanted(id, switchNo, () =>
              withRules ? this.entered(id, switchNo) : this.write(id, mode, switchNo),
            );
            if (wrote) moded.add(id);
          } catch (error) {
            fail(error);
            if (withRules) {
              this.deps.log.warn(
                `Writing the review rules and mode of session ${id} failed: ${typeOf(error)}`,
              );
              const now = this.wanted.get(id);
              if (now?.switchNo === switchNo && now.over !== undefined) rewrite.push(now.over);
            }
          }
        }
        // Away from it: the modes first, then the rules go (over-hold, never under). A removal that
        // fails is reported and tried again by the rules themselves (perChange.ts).
        if (!withRules) {
          for (const id of targets) {
            if (this.wanted.get(id)?.switchNo !== switchNo || !moded.has(id)) continue;
            await rules.leave(id).catch(() => undefined);
          }
        }
        // "Per change" went through for the session but not for a child whose give-back to "per
        // change" this switch took over: that give-back is written again, the switch's own mode
        // (#385, open point 3); not where a newer switch wants a mode for the child.
        for (const follower of rewrite) {
          if (this.wanted.get(follower.childID)?.switchNo === switchNo) {
            this.unwish(follower.childID);
          }
          await this.giveBackRules(follower);
        }
      } else {
        // Children created meanwhile took the mode of the switch: give back what they had. No
        // target got the mode, so its wish goes first (or the one it replaced comes back, #385,
        // m2-4): a child created during the give-back follows what its parent has, not this switch
        // (m2). Its own followers go back first, then those of older switches it lets go of: a
        // child in both lists ends with what the older one gives back (#385, m-D a).
        this.live.delete(switchNo);
        walk.failed = true;
        const again: Follower[] = [];
        for (const id of targets) {
          const wish = this.wanted.get(id);
          if (wish?.switchNo !== switchNo) continue;
          const back = this.livePrev(wish.prev, id);
          if (back === undefined) this.unwish(id);
          else this.wanted.set(id, { ...back });
          if (wish.over !== undefined) again.push(wish.over);
        }
        settle();
        // Its own list as it is walked (live: followers added meanwhile go back too, m2).
        await this.giveBack(walk.followers);
        await this.letGo(switchNo, taken, again);
      }
    } finally {
      this.live.delete(switchNo);
      for (const id of targets) {
        if (this.wanted.get(id)?.switchNo === switchNo) this.unwish(id);
      }
      settle();
      this.running.delete(switchNo);
      this.prune();
    }
    return first === undefined ? { ok: true } : { ok: false, error: first, failed };
  }

  /**
   * A switch whose mode did not land on its session (its write failed, or a newer switch took it
   * over) lets go of the followers of older switches it took over (#382, n8, reviews m-A, m-B).
   * The give-backs it took over on their way (`again`), and those that wrote nothing while it held
   * them (`lost`, m-C), are written again where no other switch holds the child any more; where one
   * still does, the one that lets go last writes them, and none if it went through. A follower of
   * another one goes back only after it, with its result (m4.1, #385 n2-3). Then the followers of
   * switches that failed are given back, also where their walk has passed them, with the children
   * created under them since, the newest switch's first (#385, m-D a). One given back already is
   * not given back again.
   */
  private async letGo(switchNo: number, taken: Follower[], again: Follower[]): Promise<void> {
    for (const follower of taken) follower.claims.delete(switchNo);
    for (const follower of again) follower.lost = true;
    const redo = new Set<Follower>();
    for (const follower of [...again, ...taken]) {
      if (follower.done === true && follower.lost === true && !held(follower)) redo.add(follower);
    }
    // All new results first, then the writes: a child waiting for its parent's result reads the
    // new one (#385, n2-3).
    const runs: Promise<void>[] = [];
    const settles = new Map<Follower, (landed: boolean) => void>();
    for (const follower of redo) {
      follower.lost = false;
      follower.writing = true;
      const before = follower.landed;
      follower.landed = new Promise((resolve) => {
        settles.set(follower, resolve);
      });
      runs.push(
        (async () => {
          let landed = false;
          try {
            landed = (await this.parentLanded(follower)) && (await this.giveBackTo(follower));
            landed ||= before !== undefined && (await before);
          } finally {
            follower.writing = false;
            follower.ok = landed;
            settles.get(follower)?.(landed);
          }
        })(),
      );
    }
    await Promise.all(runs);
    // The children that follow a follower written again back, created under it since its first
    // give-back or held back by its result (#385, review M1, M2 of #450): written again after it.
    await this.giveBack(this.dependents(redo));
    const lists = [
      ...new Set(taken.filter((follower) => follower.walk.failed).map(({ walk }) => walk)),
    ].sort((a, b) => b.switchNo - a.switchNo);
    for (const list of lists) await this.giveBack(list.followers);
  }

  /**
   * The followers that follow one of `redone` back (at any depth) and are to be given back again:
   * not given back yet, or given back without landing (their parent's give-back wrote nothing then);
   * not those a switch holds or one that went through keeps, nor one whose give-back is on its way
   * (it waits for the newest result, `parentLanded`). Parents first, for `giveBack`.
   */
  private dependents(redone: ReadonlySet<Follower>): Follower[] {
    if (redone.size === 0) return [];
    const depth = (follower: Follower) => {
      let n = 0;
      for (let each = follower.parent; each !== undefined; each = each.parent) n++;
      return n;
    };
    const found: Follower[] = [];
    for (const { followers } of this.walks.values()) {
      for (const follower of followers) {
        if (redone.has(follower) || held(follower) || this.kept(follower)) continue;
        let below = false;
        for (let each = follower.parent; each !== undefined && !below; each = each.parent) {
          below = redone.has(each);
        }
        if (!below || follower.writing === true) continue;
        if (follower.done === true && follower.ok !== false) continue;
        follower.done = false;
        follower.lost = false;
        found.push(follower);
      }
    }
    return found.sort((a, b) => depth(a) - depth(b));
  }

  /**
   * Gives the children that took the mode of a failed switch what they had before, unless they
   * have another mode by now (a newer switch, or a choice of another window): the switch did not
   * happen for their parent, so it must not for them. A child still waiting for its "per change"
   * rules stops (its wish goes) and has those it got removed, after its mode (R4). A child that had
   * "per change" gets it back with its rules (`giveBackRules`, #379). A child of a follower follows
   * it back (m2): it joins the list after its parent, and goes back only once its parent did
   * (#382, m4.1). The list is the live one: followers added while it is walked are given back too.
   * Followers a newer switch holds are left out, and so are those given back already (two walks
   * may meet one, n8). Best effort: a failure is logged only.
   */
  private async giveBack(followers: readonly Follower[]): Promise<void> {
    for (const follower of followers) {
      if (held(follower) || follower.done) continue;
      // Its parent's give-back has not started (a newer switch holds it): this one waits for it,
      // in the walk that reaches the parent (parents come first in every list).
      if (follower.parent !== undefined && follower.parent.done !== true) continue;
      follower.done = true;
      follower.writing = true;
      let settle: (landed: boolean) => void = () => undefined;
      follower.landed = new Promise((resolve) => {
        settle = resolve;
      });
      let landed = false;
      try {
        landed = await this.giveBackOne(follower);
      } finally {
        follower.writing = false;
        follower.ok = landed;
        settle(landed);
      }
    }
  }

  /** Gives one follower back (`giveBack`); resolves whether it has what it had before. */
  private async giveBackOne(follower: Follower): Promise<boolean> {
    const { childID, switchNo, parent } = follower;
    // Its parent kept the failed mode (its give-back failed, was refused, or a newer switch or
    // another window has it): so does the child, which no child of the parent must lose (#382,
    // m4.1). Its own write of that mode, if on its way, goes on.
    if (parent !== undefined && !(await this.parentLanded(follower))) {
      this.deps.log.debug(
        `The review mode of session ${childID} stays: session ${parent.childID} was not given back`,
      );
      return false;
    }
    // Its wish goes: `inherit` writes no mode and tries no rules any more (`whileWanted`).
    if (this.wanted.get(childID)?.switchNo === switchNo) this.unwish(childID);
    return this.giveBackTo(follower);
  }

  /**
   * Gives a follower back to what its parent has now (#385, m2-4), not merely to what the child
   * had: a child goes where its parent goes (FR-CHG-17.2).
   * - One that follows another follower back: to what that one went back to.
   * - One whose parent a switch still on its way wants a mode for (an older switch whose wish a
   *   failing newer one put back): it follows that switch instead, as if it were created under it
   *   now (`inherit`), with what it had before; so do the children that follow it.
   * - One whose parent names another mode than when the child was created (an older switch went
   *   through meanwhile, or another window): to that mode.
   * - Else to what it had.
   * Resolves whether the child has it.
   */
  private async giveBackTo(follower: Follower): Promise<boolean> {
    const { childID, parent } = follower;
    const parentID = this.deps.store.session(childID)?.parentID;
    let target = follower.before;
    if (parent !== undefined) {
      if (parent.rehomed === true) {
        if (parentID !== undefined) return this.rehome(follower, parentID);
      } else target = parent.resolved;
    } else if (parentID !== undefined) {
      const wish = this.wanted.get(parentID);
      if (
        wish !== undefined &&
        wish.giveBack === undefined &&
        wish.switchNo !== follower.walk.switchNo &&
        this.live.has(wish.switchNo)
      ) {
        return this.rehome(follower, parentID);
      }
      const now = explicitReview(this.deps.store.session(parentID)?.metadata);
      if (now !== follower.parentAt) target = now;
    }
    follower.resolved = target;
    return target === 'perChange'
      ? this.giveBackRules(follower)
      : this.giveBackMode(follower, target);
  }

  /**
   * A follower whose parent a switch on its way wants a mode for follows that switch (#385,
   * m2-4): `inherit` again, with what the child had before (`giveBackTo`).
   */
  private rehome(follower: Follower, parentID: string): boolean {
    follower.rehomed = true;
    if (this.wanted.get(follower.childID)?.switchNo === follower.switchNo) {
      this.unwish(follower.childID);
    }
    this.deps.log.debug(
      `Subagent session ${follower.childID} follows the switch of session ${parentID} on its way`,
    );
    this.inherit(follower.childID, parentID, { before: follower.before, modes: follower.modes });
    return true;
  }

  /**
   * Whether the follower it follows back after has what it had: the result of that one's newest
   * give-back, also one a switch that let go of it wrote again while this one waited (#385, n2-3,
   * review n-3 of #384). Where that one wrote nothing while a newer switch held it (`lost`), so
   * does this one: both are written again once no switch holds them.
   */
  private async parentLanded(follower: Follower): Promise<boolean> {
    const { parent } = follower;
    if (parent === undefined) return true;
    for (;;) {
      const seen = parent.landed;
      if (seen === undefined) return false;
      if (await seen) return true;
      if (parent.landed !== seen) continue;
      if (parent.lost === true) follower.lost = true;
      return false;
    }
  }

  /**
   * Gives a child back the mode it should have (`giveBackTo`; none for no mode), the metadata alone,
   * where its record still names a mode of the failed switches it follows back, or still what it
   * had where its parent moved on meanwhile (#385). While the write is
   * on its way a newer switch targets the child (`named`), so its write follows this one in the
   * writer's queue; one that holds the child when the record is read leaves it nothing to write,
   * and it is written again once no switch holds it (#382, review m-C). Resolves whether the child
   * has that mode: written, or there already.
   */
  private async giveBackMode(follower: Follower, target: ReviewMode | undefined): Promise<boolean> {
    const { childID, switchNo, modes } = follower;
    let landed = false;
    this.givingBack.set(childID, (this.givingBack.get(childID) ?? 0) + 1);
    try {
      await this.deps.writer.update(childID, (metadata) => {
        landed = false;
        if (held(follower)) {
          follower.lost = true;
          return undefined;
        }
        const wanted = this.wanted.get(childID);
        if (wanted !== undefined && wanted.switchNo !== switchNo) return undefined;
        const now = explicitReview(metadata);
        if (now === target) {
          landed = true;
          return undefined;
        }
        // A mode of the failed switches, or still what it had where its parent moved on (#385).
        if (now !== follower.before && (now === undefined || !modes.has(now))) return undefined;
        landed = true;
        return target === undefined ? withoutReview(metadata) : withReview(metadata, target);
      });
      this.deps.log.debug(`Gave back the review mode of session ${childID}`);
    } catch {
      landed = false;
      this.deps.log.warn(`Giving back the review mode of session ${childID} failed`);
    } finally {
      const count = (this.givingBack.get(childID) ?? 1) - 1;
      if (count > 0) this.givingBack.set(childID, count);
      else this.givingBack.delete(childID);
    }
    // The rules it got go after its mode; `leave` keeps them while "per change" is wanted (a newer
    // switch, its record) and reports a failure itself.
    if (modes.has('perChange')) await this.deps.rules.leave(childID).catch(() => undefined);
    return landed;
  }

  /**
   * Gives a child "per change" back with its rules, marker and mode in one PATCH (`enter`, #379),
   * as a switch to it writes them (#375). The failed switch away wrote the child's new mode and may
   * have removed its rules already: the mode alone would leave it in "per change" without our
   * `edit * ask` until a sync wrote them, and an edit in that gap would run without a request.
   * Nothing is written where a newer switch wants a mode for it (its own writes do it), or where its
   * record names neither a mode of the failed switches, nor what it had, nor "per change" (another
   * window's choice).
   * It is held while the write is on its way (the wish, over-hold). The wish is marked as a
   * give-back's: a newer switch to "per change" does not count it as the mode (`named`, m1), so it
   * writes the child itself, after this write; a newer switch that fails for its own session runs
   * this again (m3, m10). A write that fails leaves the child as the failed switch left it, not in
   * "per change", and is logged; never the mode alone. Resolves whether the child has "per change"
   * by it: written, or there already.
   */
  private async giveBackRules(follower: Follower): Promise<boolean> {
    const { childID, modes } = follower;
    const { rules } = this.deps;
    // A newer switch that holds the child stops the write, as in `giveBackMode`: written again once
    // no switch holds it (`lost`), and so are the children that follow it back (#385, review M1).
    if (this.wanted.has(childID)) {
      if (held(follower)) follower.lost = true;
      return false;
    }
    const switchNo = ++this.switches;
    this.wanted.set(childID, { mode: 'perChange', switchNo, giveBack: follower });
    let found: ReviewMode | undefined;
    try {
      const wrote = await rules.enter(childID, (metadata) => {
        const now = explicitReview(metadata);
        const accepted =
          now === 'perChange' || now === follower.before || (now !== undefined && modes.has(now));
        found = accepted ? now : undefined;
        return accepted;
      });
      if (wrote) {
        this.deps.log.debug(`Gave back the review mode of session ${childID} with its rules`);
      } else if (found !== 'perChange' && held(follower)) follower.lost = true;
      return wrote || found === 'perChange';
    } catch (error) {
      this.deps.log.warn(
        `Giving back the review mode of session ${childID} failed: ${typeOf(error)}`,
      );
      return false;
    } finally {
      if (this.wanted.get(childID)?.switchNo === switchNo) this.unwish(childID);
    }
  }

  /**
   * Writes the mode of one session for a switch (or a child's own write), unless another one wants
   * another mode for it by now, or none (#385). Resolves whether this switch's mode holds: written,
   * or there already; not where a newer switch's wish took the write over (#382, review m-B).
   */
  private async write(sessionID: string, mode: ReviewMode, switchNo: number): Promise<boolean> {
    let applied = true;
    let changed = false;
    try {
      await this.deps.writer.update(sessionID, (metadata) => {
        const wanted = this.wanted.get(sessionID);
        applied =
          wanted !== undefined &&
          (wanted.switchNo === switchNo || wanted.mode === mode) &&
          this.mayWrite(sessionID, switchNo, mode);
        changed = applied && explicitReview(metadata) !== mode;
        return changed ? withReview(metadata, mode) : undefined;
      });
      if (changed) this.deps.log.debug(`Wrote the review mode ${mode} of session ${sessionID}`);
      return applied;
    } catch (error) {
      this.wroteNot(sessionID, switchNo);
      this.deps.log.warn(
        `Writing the review mode of session ${sessionID} failed: ${typeOf(error)}`,
      );
      throw error;
    }
  }

  /** `enter` for `whileWanted`: whether it was applied (written, or nothing to write). */
  private async entered(sessionID: string, switchNo: number): Promise<boolean> {
    return (await this.enter(sessionID, switchNo)) !== 'refused';
  }

  /**
   * "Per change" for a switch (or a child's own write): rules, marker and mode in one PATCH
   * (`PerChangeRules.enter`), unless a newer switch of another mode went to the session already
   * (`mayWrite`, #385): then `refused`. `not`: nothing written (the rules and the mode were there,
   * or "per change" is no longer wanted).
   */
  private async enter(sessionID: string, switchNo: number): Promise<'wrote' | 'not' | 'refused'> {
    let refused = false;
    try {
      const wrote = await this.deps.rules.enter(
        sessionID,
        () => {
          refused = !this.mayWrite(sessionID, switchNo, 'perChange');
          return !refused;
        },
        true,
      );
      return wrote ? 'wrote' : refused ? 'refused' : 'not';
    } catch (error) {
      this.wroteNot(sessionID, switchNo);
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
   * the child's metadata does not name it already (the usual case: OpenCode copied it). `again`: a
   * follower whose parent a switch on its way wants a mode for follows that switch (`rehome`, #385
   * m2-4): it joins that switch's list with what it had before, also where it has the mode already
   * (it got it from the failed switch, not from its parent), and a give-back of it accepts the mode
   * it has now.
   */
  private inherit(
    childID: string,
    parentID: string,
    again?: { before: ReviewMode | undefined; modes: ReadonlySet<ReviewMode> },
  ): void {
    const { store } = this.deps;
    // A give-back of the parent on its way is no wish for its children: they follow its record as
    // it is now (#379, review m4.2), as they would if the give-back had not started.
    const parentWish = this.wanted.get(parentID);
    const wish = parentWish?.giveBack ? undefined : parentWish;
    const named = explicitReview(store.session(parentID)?.metadata);
    const parent = wish?.mode ?? named;
    if (parent === undefined) return;
    // A switch of this window away from "per change" on its way: the child may have copied the
    // parent's rules and marker (before their removal), which the switch does not visit (R5).
    const away = wish !== undefined && parent !== 'perChange';
    // The parent's switch in progress: if its mode does not land on the parent, the child gives
    // the mode back. Where a newer switch holds the parent, it holds the child too (`held`, #382).
    const ownWalk =
      wish !== undefined && this.running.has(wish.switchNo)
        ? this.walks.get(wish.switchNo)
        : undefined;
    // The parent follows switches back and its give-back has not ended: the child joins each of
    // their lists after it, and goes where the parent goes (m2), also where a switch of the
    // parent's own is on its way (#385, m-D a), where the failed switch has ended but the parent
    // may still be given back (#385, m-D b), or where the parent's give-back is on its way (the
    // child copied the record that give-back is about to change; #385, review m4.2 of #382), or
    // where it wrote nothing and is to be written again (`lost`, #385 review M2 of #450).
    const chains = (this.following.get(parentID) ?? []).filter(
      (each) => each.done !== true || each.writing === true || each.lost === true,
    );
    const copied = explicitReview(store.session(childID)?.metadata);
    // Where it follows a switch again, it may still get the modes it followed back (a write of
    // theirs on its way), and it has the one it has now.
    const has =
      again === undefined ? [] : [...again.modes, ...(copied === undefined ? [] : [copied])];
    const follow = (no: number, own: boolean) => {
      if (own && ownWalk !== undefined) {
        this.addFollower({
          childID,
          switchNo: no,
          modes: new Set([parent, ...has]),
          before: again === undefined ? copied : again.before,
          parentAt: named,
          walk: ownWalk,
          claims: new Set(),
        });
      }
      for (const each of chains) {
        const follower: Follower = {
          childID,
          switchNo: no,
          modes: new Set([...each.modes, parent, ...has]),
          before: each.before,
          parentAt: named,
          walk: each.walk,
          parent: each,
          claims: new Set(),
        };
        this.addFollower(follower);
        // The parent's give-back is on its way, and no walk may come by again: the child follows
        // it at once, after its result (`giveBack` gives back no follower twice).
        if (each.done === true && each.writing === true) {
          void this.giveBack([follower])
            .catch(() => undefined)
            .finally(() => this.prune());
        }
      }
    };
    // Where it follows a switch again, the failed switch's write of the child may still be on its
    // way with the failed mode: the record read now is stale, so the child is written anyway, after
    // it (`write` writes nothing where the record names the mode already).
    if (copied === parent && again === undefined) {
      // A child of a follower that copied the mode from it still follows it back; so does one whose
      // parent has the mode from a switch on its way: if that switch fails, the child goes where
      // its parent goes (`giveBackTo`, #385), else it keeps the mode it copied.
      if (chains.length > 0 || ownWalk !== undefined) follow(++this.switches, true);
      if (away) void this.deps.rules.leave(childID).catch(() => undefined);
      return;
    }
    const switchNo = ++this.switches;
    follow(switchNo, true);
    this.wanted.set(childID, { mode: parent, switchNo });
    this.live.add(switchNo);
    this.deps.log.debug(`Subagent session ${childID} gets the review mode ${parent}`);
    const { rules } = this.deps;
    // "Per change": the child's rules (its own agent's) with its mode in one PATCH (M1, #375), never
    // the mode without them (N5). Until they are there the switch's wish holds its requests
    // (over-hold), and they are tried again with a growing delay for as long as it is this write's
    // and the child is. A newer switch that takes the child over and whose mode does not land on
    // its session puts the wish back: the write goes on then (#385, m2-4).
    const withRules = parent === 'perChange';
    const run = async (): Promise<boolean> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.whileWanted(childID, switchNo, () =>
            withRules ? this.entered(childID, switchNo) : this.write(childID, parent, switchNo),
          );
        } catch (error) {
          // The mode alone: `write` said so in the log.
          if (!withRules) throw error;
          // Said once at warning level (R5): no sync of the child warns for it.
          if (attempt === 0) {
            this.deps.log.warn(
              `Writing the review rules of subagent session ${childID} failed: ${typeOf(error)}; tried again`,
            );
          } else this.deps.log.debug(`The review rules of subagent session ${childID} wait`);
          const delay = Math.min((this.deps.retryMs ?? 1000) * 2 ** attempt, RETRY_MAX_MS);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    };
    run()
      .then(async (wrote) => {
        // Away from "per change": the copied rules go after the mode, as for the switch's targets.
        if (wrote && away) await rules.leave(childID);
      })
      .catch(() => undefined)
      .finally(() => {
        this.live.delete(switchNo);
        if (this.wanted.get(childID)?.switchNo === switchNo) this.unwish(childID);
        this.forget();
      });
  }
}
