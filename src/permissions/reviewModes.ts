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
  PER_CHANGE,
  type ReviewMode,
  shownReview,
  type StoredReviewMode,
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
  mode: StoredReviewMode;
  before: StoredReviewMode | undefined;
  /** The list it is in: that of the switch it follows back. */
  walk: Walk;
  /** The follower it follows back after (m2): it goes back only once that one did (#382, m4.1). */
  parent?: Follower;
  /**
   * The newer switches of the user that took the child over (#382, n7, M1-r): no give-back while
   * one holds it. Marked, not removed, so a give-back that walks the list meanwhile still sees the
   * followers added after it (m2). A switch that fails for its own session lets go again (n8).
   */
  claims: Set<number>;
  /** Its give-back has started: a child created under it from now on follows what it has. */
  done?: boolean;
  /** Set when its give-back starts: whether it landed, the child has what it had before (m4.1). */
  landed?: Promise<boolean>;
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

/** The children that followed one switch, and whether the write of its session failed. */
interface Walk {
  followers: Follower[];
  failed: boolean;
}

/**
 * What a switch in progress wants for a session. `giveBack`: the wish of a give-back (#379), with
 * its follower; `over`: a give-back this wish took over, written again if its switch fails for its
 * session (#382, m3, m10).
 */
interface Wish {
  mode: StoredReviewMode;
  switchNo: number;
  giveBack?: Follower;
  over?: Follower;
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
   * a PATCH went.
   */
  rules?: {
    enter(sessionID: string, only?: (metadata: unknown) => boolean): Promise<boolean>;
    leave(sessionID: string): Promise<void>;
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
  /** The children created while a switch's write of its session was on its way, by switch. */
  private readonly walks = new Map<number, Walk>();
  /**
   * The followers of the switches in progress, by session, with the switch whose list they are in
   * (m2): a child created under one while that switch lasts follows it back.
   */
  private readonly following = new Map<string, { root: number; follower: Follower }>();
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
   * The review mode that counts for a session now: what OpenCode has, else the default. "Per
   * change" shows as "per task" here until #360 offers it (`shownReview`).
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
    return wanted === undefined ? this.mode(sessionID) : shownReview(wanted);
  }

  /**
   * Whether the session's edits are held for review (SPEC-PERM-06, gate `PER_CHANGE`): OpenCode has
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
  wantedMode(sessionID: string): StoredReviewMode | undefined {
    return this.wanted.get(sessionID)?.mode;
  }

  /**
   * Whether a switch of the session to `mode` writes anything: the session does not have it of its
   * own yet (one that follows the default has none, and choosing the default pins it: a later change
   * of the setting must not move it), or a subagent session does not have it, or a give-back of a
   * failed switch may still reach the session or a descendant (#382, M1-r): the switch takes them
   * over, so they keep the mode chosen.
   */
  needsWrite(sessionID: string, mode: StoredReviewMode): boolean {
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
   * Whether the session or a descendant follows a switch that may still give it back: one no newer
   * switch took over and whose give-back has not started.
   */
  private waiting(sessionID: string): boolean {
    const tree = this.tree(sessionID);
    for (const { followers } of this.walks.values()) {
      for (const follower of followers) {
        if (tree.has(follower.childID) && !held(follower) && !follower.done) return true;
      }
    }
    return false;
  }

  /**
   * The mode a session has for a switch: that of a switch in progress, which the switch takes over,
   * else the one its metadata names. A session whose give-back is on its way has no mode here at
   * all (#379, reviews m1, M1): every newer switch targets and claims it, whatever its mode. A
   * switch to "per change" writes it itself after the give-back (which may fail or be refused, and
   * is not tried again); a switch to another mode takes the wish over, so the give-back writes
   * nothing, or its write is followed by the newer one's. A newer switch that fails for its own
   * session writes the give-back again (#382, m3, m10).
   */
  private named(sessionID: string, metadata: unknown): StoredReviewMode | undefined {
    const wanted = this.wanted.get(sessionID);
    if (wanted?.giveBack) return undefined;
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
   * The sessions a switch of `sessionID` to `mode` writes, the session first: of its descendants
   * those that do not have the mode named (by their metadata, or by a switch in progress that
   * this one takes over), parents before their children.
   */
  targets(sessionID: string, mode: StoredReviewMode): string[] {
    const { store } = this.deps;
    const below = store
      .descendants(sessionID)
      .filter((descendant) => {
        const record = store.session(descendant.id);
        return record !== undefined && this.named(descendant.id, record.metadata) !== mode;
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
  async set(sessionID: string, mode: StoredReviewMode): Promise<SwitchOutcome> {
    const targets = this.targets(sessionID, mode);
    const switchNo = ++this.switches;
    // At once, before any write: a child created meanwhile sees what this switch is about to do. A
    // give-back on its way that this switch takes over is kept with the wish (m3, m10).
    for (const id of targets) {
      const old = this.wanted.get(id);
      const over = old?.giveBack ?? old?.over;
      this.wanted.set(id, over === undefined ? { mode, switchNo } : { mode, switchNo, over });
    }
    // The session and every descendant are the user's now, not only those this switch writes: no
    // give-back of an older switch's failure, also for a child that has the mode already, through
    // its record or its own write on its way (#382, n7, M1-r).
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
    let sessionFailed = false;
    const walk: Walk = { followers: [], failed: false };
    this.walks.set(switchNo, walk);
    try {
      const { rules } = this.deps;
      // "Per change": each target's rules and its mode in one PATCH, parents before their children
      // (F5, M1, #375), so a child created meanwhile copies its parent's rules, never a mode without
      // them, and no record carries the rules' marker without the mode however long the switch
      // takes (another window would take it for a leftover, R2). A target whose rules failed gets
      // no mode.
      const withRules = mode === 'perChange' && rules !== undefined;
      const moded = new Set<string>();
      if (withRules) {
        for (const [index, id] of targets.entries()) {
          // A newer switch wants another mode for it: its own writes do it.
          if (this.wanted.get(id)?.switchNo !== switchNo) continue;
          try {
            await rules.enter(id);
          } catch (error) {
            failed++;
            first ??= error instanceof Error ? error.message : String(error);
            // IDs and the error type only; with the gate off it always fails, as before, unsaid.
            if (PER_CHANGE.enabled) {
              this.deps.log.warn(
                `Writing the review rules and mode of session ${id} failed: ${typeOf(error)}`,
              );
            }
            // The session did not get the rules: neither it nor its children get the mode.
            if (index === 0) {
              sessionFailed = true;
              break;
            }
          }
        }
      }
      for (const [index, id] of targets.entries()) {
        if (sessionFailed || withRules) break;
        if (this.wanted.get(id)?.switchNo !== switchNo) continue;
        try {
          await this.write(id, mode);
          moded.add(id);
        } catch (error) {
          failed++;
          first ??= error instanceof Error ? error.message : String(error);
          // The session did not get the mode: its children do not either.
          if (index === 0) {
            sessionFailed = true;
            break;
          }
        }
      }
      // Away from it: the modes first, then the rules go (over-hold, never under). A removal that
      // fails is reported and tried again by the rules themselves (perChange.ts).
      if (mode !== 'perChange' && rules && !sessionFailed) {
        for (const id of targets) {
          if (this.wanted.get(id)?.switchNo !== switchNo || !moded.has(id)) continue;
          await rules.leave(id).catch(() => undefined);
        }
      }
      // Children created meanwhile took the mode of the switch: give back what they had. No target
      // got the mode, so its wish goes first: a child created during the give-back follows what
      // its parent has, not the failed switch (m2).
      if (sessionFailed) {
        walk.failed = true;
        const again: Follower[] = [];
        for (const id of targets) {
          const wish = this.wanted.get(id);
          if (wish?.switchNo !== switchNo) continue;
          this.wanted.delete(id);
          if (wish.over !== undefined) again.push(wish.over);
        }
        // The give-backs this switch took over: it did not happen, so they did not get their write
        // (or it was followed by none). They go again, parents first (#382, m3, m10).
        for (const follower of again) {
          const before = follower.landed;
          follower.landed = this.giveBackRules(follower).then(
            async (landed) => landed || (before !== undefined && (await before)),
          );
        }
        for (const follower of again) await follower.landed;
        // The children of older switches it took over are not the user's after all: those of a
        // switch that failed for its session are given back, also where its walk has passed them,
        // with the children created under them since (#382, n8). Another newer switch that holds
        // one keeps it; one given back already is not given back again.
        const lists = new Set<Walk>();
        for (const follower of taken) {
          follower.claims.delete(switchNo);
          if (follower.walk.failed) lists.add(follower.walk);
        }
        for (const list of lists) await this.giveBack(list.followers);
        // Its own list as it is walked (live: followers added meanwhile go back too, m2).
        await this.giveBack(walk.followers);
      }
    } finally {
      for (const { childID } of walk.followers) {
        if (this.following.get(childID)?.root === switchNo) this.following.delete(childID);
      }
      this.walks.delete(switchNo);
      for (const id of targets) {
        if (this.wanted.get(id)?.switchNo === switchNo) this.wanted.delete(id);
      }
    }
    return first === undefined ? { ok: true } : { ok: false, error: first, failed };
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
      let settle: (landed: boolean) => void = () => undefined;
      follower.landed = new Promise((resolve) => {
        settle = resolve;
      });
      let landed = false;
      try {
        landed = await this.giveBackOne(follower);
      } finally {
        settle(landed);
      }
    }
  }

  /** Gives one follower back (`giveBack`); resolves whether it has what it had before. */
  private async giveBackOne(follower: Follower): Promise<boolean> {
    const { childID, switchNo, mode, before, parent } = follower;
    // Its parent kept the failed mode (its give-back failed, was refused, or a newer switch or
    // another window has it): so does the child, which no child of the parent must lose (#382,
    // m4.1). Its own write of that mode, if on its way, goes on.
    if (parent !== undefined && !(await parent.landed)) {
      this.deps.log.debug(
        `The review mode of session ${childID} stays: session ${parent.childID} was not given back`,
      );
      return false;
    }
    // Its wish goes: `inherit` writes no mode and tries no rules any more (`current()`).
    if (this.wanted.get(childID)?.switchNo === switchNo) this.wanted.delete(childID);
    // Only with the gate on: with it off no metadata names "per change" here (`explicitReview`).
    if (before === 'perChange') return this.giveBackRules(follower);
    let landed = false;
    try {
      await this.deps.writer.update(childID, (metadata) => {
        landed = false;
        const wanted = this.wanted.get(childID);
        if (wanted !== undefined && wanted.switchNo !== switchNo) return undefined;
        const now = explicitReview(metadata);
        if (now !== mode) {
          landed = now === before;
          return undefined;
        }
        landed = true;
        return before === undefined ? withoutReview(metadata) : withReview(metadata, before);
      });
      this.deps.log.debug(`Gave back the review mode of session ${childID}`);
    } catch {
      landed = false;
      this.deps.log.warn(`Giving back the review mode of session ${childID} failed`);
    }
    // The rules it got go after its mode; `leave` keeps them while "per change" is wanted (a newer
    // switch, its record) and reports a failure itself.
    if (mode === 'perChange') await this.deps.rules?.leave(childID).catch(() => undefined);
    return landed;
  }

  /**
   * Gives a child "per change" back with its rules, marker and mode in one PATCH (`enter`, #379),
   * as a switch to it writes them (#375). The failed switch away wrote the child's new mode and may
   * have removed its rules already: the mode alone would leave it in "per change" without our
   * `edit * ask` until a sync wrote them, and an edit in that gap would run without a request.
   * Nothing is written where a newer switch wants a mode for it (its own writes do it), or where its
   * record names neither the failed switch's mode nor "per change" (another window's choice). It is
   * held while the write is on its way (the wish, over-hold). The wish is marked as a give-back's:
   * a newer switch to "per change" does not count it as the mode (`named`, m1), so it writes the
   * child itself, after this write; a newer switch that fails for its own session runs this again
   * (m3, m10). A write that fails leaves the child as the failed switch left it, not in "per
   * change", and is logged; never the mode alone, also without `rules`. Resolves whether the child
   * has "per change" by it: written, or there already.
   */
  private async giveBackRules(follower: Follower): Promise<boolean> {
    const { childID, mode } = follower;
    const { rules } = this.deps;
    if (rules === undefined || this.wanted.has(childID)) return false;
    const switchNo = ++this.switches;
    this.wanted.set(childID, { mode: 'perChange', switchNo, giveBack: follower });
    let found: StoredReviewMode | undefined;
    try {
      const wrote = await rules.enter(childID, (metadata) => {
        const now = explicitReview(metadata);
        const accepted = now === mode || now === 'perChange';
        found = accepted ? now : undefined;
        return accepted;
      });
      if (wrote) {
        this.deps.log.debug(`Gave back the review mode of session ${childID} with its rules`);
      }
      return wrote || found === 'perChange';
    } catch (error) {
      this.deps.log.warn(
        `Giving back the review mode of session ${childID} failed: ${typeOf(error)}`,
      );
      return false;
    } finally {
      if (this.wanted.get(childID)?.switchNo === switchNo) this.wanted.delete(childID);
    }
  }

  /** Writes the mode of one session, unless a newer switch wants another one by now. */
  private async write(sessionID: string, mode: StoredReviewMode): Promise<void> {
    try {
      await this.deps.writer.update(sessionID, (metadata) => {
        const wanted = this.wanted.get(sessionID);
        if (wanted !== undefined && wanted.mode !== mode) return undefined;
        return explicitReview(metadata) === mode ? undefined : withReview(metadata, mode);
      });
      this.deps.log.debug(`Wrote the review mode ${mode} of session ${sessionID}`);
    } catch (error) {
      this.deps.log.warn(
        `Writing the review mode of session ${sessionID} failed: ${typeOf(error)}`,
      );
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
    // A give-back of the parent on its way is no wish for its children: they follow its record as
    // it is now (#379, review m4.2), as they would if the give-back had not started.
    const parentWish = this.wanted.get(parentID);
    const wish = parentWish?.giveBack ? undefined : parentWish;
    const parent = wish?.mode ?? explicitReview(store.session(parentID)?.metadata);
    if (parent === undefined) return;
    // A switch of this window away from "per change" on its way: the child may have copied the
    // parent's rules and marker (before their removal), which the switch does not visit (R5). Gate
    // on only: with it off nothing changes here.
    const away = PER_CHANGE.enabled && wish !== undefined && parent !== 'perChange';
    // The parent's switch in progress: if it fails for the parent, the child gives the mode back. A
    // child of a follower whose give-back has not started, and that no switch of its own writes
    // (a target of a newer switch follows that one), joins the list of the switch its parent
    // follows, after its parent, and gets back what its parent had (m2). Where a newer switch
    // holds the parent, it holds the child too (`held`, #382).
    const parentSwitch = wish?.switchNo;
    const ownWalk = parentSwitch === undefined ? undefined : this.walks.get(parentSwitch);
    const followed = this.following.get(parentID);
    const via =
      ownWalk === undefined && followed !== undefined && !followed.follower.done
        ? followed
        : undefined;
    const root = via?.root ?? parentSwitch;
    const walk = root === undefined ? undefined : this.walks.get(root);
    const copied = explicitReview(store.session(childID)?.metadata);
    const follow = (no: number) => {
      if (walk === undefined || root === undefined) return;
      const follower: Follower = {
        childID,
        switchNo: no,
        mode: via?.follower.mode ?? parent,
        before: via === undefined ? copied : via.follower.before,
        walk,
        claims: new Set(),
        ...(via === undefined ? {} : { parent: via.follower }),
      };
      walk.followers.push(follower);
      this.following.set(childID, { root, follower });
    };
    if (copied === parent) {
      // A child of a follower that copied the mode from it still follows it back.
      if (via !== undefined) follow(++this.switches);
      if (away) void this.deps.rules?.leave(childID).catch(() => undefined);
      return;
    }
    const switchNo = ++this.switches;
    follow(switchNo);
    this.wanted.set(childID, { mode: parent, switchNo });
    this.deps.log.debug(`Subagent session ${childID} gets the review mode ${parent}`);
    const { rules } = this.deps;
    // "Per change": the child's rules (its own agent's) with its mode in one PATCH (M1, #375), never
    // the mode without them (N5). Until they are there the switch's wish holds its requests
    // (over-hold), and they are tried again with a growing delay for as long as it is this switch's
    // and the child is.
    const withRules = parent === 'perChange' && rules !== undefined;
    const current = () =>
      !this.disposed &&
      this.wanted.get(childID)?.switchNo === switchNo &&
      store.session(childID) !== undefined;
    const enterRules = async (): Promise<boolean> => {
      if (!withRules) return true;
      for (let attempt = 0; current(); attempt++) {
        try {
          await rules.enter(childID);
          return true;
        } catch (error) {
          // Said once at warning level (R5): no sync of the child warns for it. Gate on only (with
          // it off the write always fails, as before).
          if (attempt === 0 && PER_CHANGE.enabled) {
            this.deps.log.warn(
              `Writing the review rules of subagent session ${childID} failed: ${typeOf(error)}; tried again`,
            );
          } else this.deps.log.debug(`The review rules of subagent session ${childID} wait`);
          const delay = Math.min((this.deps.retryMs ?? 1000) * 2 ** attempt, RETRY_MAX_MS);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
      return false;
    };
    enterRules()
      .then(async (entered) => {
        // "Per change": the mode came with the rules.
        if (!entered || !current() || withRules) return;
        await this.write(childID, parent);
        // Away from "per change": the copied rules go after the mode, as for the switch's targets.
        if (away) await this.deps.rules?.leave(childID);
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.wanted.get(childID)?.switchNo === switchNo) this.wanted.delete(childID);
      });
  }
}
