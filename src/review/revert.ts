// Revert to before a message, and undo the revert (SPEC-CHG-07, FR-CHG-04, -05, -19, -20): the
// targets, the pre-checks and OpenCode's calls. No VS Code API: the file system comes through
// `RevertFiles`, so the unit and contract tests drive it directly; revertCommands.ts shows the
// modals and messages.
//
// What OpenCode does (#225, `probes-review` P5 to P8): `revert/stage {messageID, files: true}`
// restores the files of the session's own steps from the message on, each to its state at that
// step's start, at once; `DELETE …/revert` puts each file of the revert back, over the user's edits
// since; staging again moves the boundary, earlier or later, from the same snapshot; the next
// prompt (or `revert/commit`) makes it final. All three are 409 while the session works.
//
// The pre-checks (FR-CHG-19) run before anything changes. Each file of the turns at stake is
// compared with what it should be now: the agent's last "after" (the newest turn that changed it),
// or, for a file a staged revert restored, its "before" in the earliest reverted turn that changed
// it. Both come from the whole-file patches of OpenCode's turn diffs (`sides` of patch.ts), kept
// as digests only. A file that differs, or has unsaved changes in an editor, is one the user (or
// another tool) changed; so is one whose "after" in a turn is not its "before" in the next turn
// that changed it: the revert restores the earliest "before", and a change in between is lost. A
// file that cannot be compared is named too: its sides cannot be rebuilt (binary, past OpenCode's
// 10 MB cap, not UTF-8), its turn's diff was not read, the steps changed it but the diff does not
// list it (changed and changed back), a staged revert restored it but no diff read lists it, or no
// Git root was found. A file the user saved in VS Code while a reverted turn ran is named as
// changed (`saves.ts`): a step's snapshot takes such a save in as the agent's. Line ends alone
// (CRLF against LF) are no change. Logs name session IDs and counts, never a path or a text.
import { createHash } from 'node:crypto';
import * as nodePath from 'node:path';
import type { DiffQuery } from '../api/client';
import { OpenCodeError } from '../api/errors';
import { isRecord, type Json, records, str } from '../api/json';
import { patchFiles, toolFile } from '../chat/tools';
import {
  type FileDiff,
  MAX_REVERT_FILES,
  type Message,
  parseFileDiff,
  type SessionRecord,
  subagentChild,
  turnsOf,
} from '../store/model';
import { isUnnamed } from '../store/state';
import type { FileNow, RevertFiles } from './files';
import { limitsForTextSize } from './patch';
import { outcomeUnknown, type RevertGate } from './revertGate';
import { fileSides, type Side, type TurnFile } from './sides';

// Moved to sides.ts and files.ts (#232); kept here for the callers of the revert.
export { fileSides } from './sides';
export type { FileNow, RevertFiles } from './files';

/** A modal names at most this many files per list, then "and N more" (SPEC-CHG-07). */
export const MAX_LISTED_FILES = 20;

/** At most this many turn diffs are read at once for a pre-check. */
export const DIFF_READS = 4;

/** At most this many files are read at once for a pre-check. */
export const FILE_READS = 8;

/** At most this many subagent sessions of the reverted turns are looked at (P8). */
export const MAX_CHILDREN = 50;

/** What the planner needs of the session store (`SessionStore` has all of it). */
export interface RevertStore {
  session(id: string): SessionRecord | undefined;
  messages(sessionID: string): readonly Message[];
  treeBusy(id: string): boolean;
  snapshots(sessionID: string): boolean | undefined;
  /**
   * The turns the events since the connection named (the review index): where each starts, and
   * the files the user saved in VS Code while it ran (`saves.ts`), at most `MAX_SAVED_PATHS`.
   */
  reviewTurns(
    sessionID: string,
  ): readonly { id: string; saved?: ReadonlySet<string>; savedMore?: number }[];
  /**
   * The files the user saved whose turn is not known that a revert to before `target` may lose
   * (`saves.ts`): before a resync (W7 of verify 3 of #247, #266), while the session's events were
   * held (#266), in a turn that left the index. Paths relative to the Git root, or absolute.
   */
  looseSaves(
    sessionID: string,
    target: string,
  ): readonly { saved?: ReadonlySet<string>; savedMore?: number }[];
  /**
   * The answer of `revert/stage` (the `Session.Revert`): the revert at once, so a second `/undo`
   * right after sees the new boundary before `session.revert.staged` arrives.
   */
  applyStagedRevert?(sessionID: string, staged: Json | undefined): void;
  /**
   * The `204` of `DELETE …/revert`: no revert at once, so a send right after Undo revert does not
   * make a revert final that is gone already (`session.revert.cleared` sets the same).
   */
  applyClearedRevert?(sessionID: string): void;
}

/** What the planner needs of the client of the running instance (`ApiClient` has it). */
export interface RevertClient {
  sessionDiff(sessionID: string, query: DiffQuery, signal?: AbortSignal): Promise<Json[]>;
  revertStage(sessionID: string, messageID: string, files?: boolean): Promise<Json | undefined>;
  revertClear(sessionID: string): Promise<void>;
  revertCommit(sessionID: string): Promise<void>;
}

export interface RevertDeps {
  store: RevertStore;
  client: () => RevertClient | undefined;
  files: RevertFiles;
  log: { debug(message: string): void; warn(message: string): void };
  /**
   * `opencode.diff.maxTextSizeKB`, read on every pre-check: a turn diff's patch past its bounds
   * (`limitsForTextSize`) is not parsed, and its file is named as one that could not be compared.
   * Unset: the default of the setting.
   */
  maxTextSizeKB?: () => number | undefined;
  /**
   * Marks each call to OpenCode (stage, clear, commit) while it runs, so that a send waits for it,
   * and refuses a call while a send is on its way (SPEC-CHG-07, #354). The chat actions get the
   * same gate.
   */
  gate?: RevertGate;
}

/** A user message a revert can go to (the Quick Pick, `/undo`). */
export interface RevertTarget {
  id: string;
  text: string;
  at: number;
  /** A staged revert dims it already: it is at or after the boundary. */
  reverted: boolean;
}

/** What a pre-check found (FR-CHG-19); each list in path order. */
export interface PreCheck {
  /** Files that differ from what the agent left, or that have unsaved changes in an editor. */
  changed: string[];
  /** Files whose content could not be compared (binary, cut by OpenCode, a diff not read). */
  unchecked: string[];
  /** Files the reverted turns changed that OpenCode does not restore (P5, P8). */
  notRestored: string[];
  /** OpenCode keeps no snapshots here (no Git, `snapshots: false`): no file is restored (P5). */
  snapshotsOff: boolean;
}

/** Whether a pre-check found nothing to ask about: the revert goes on without a modal. */
export const isClean = (check: PreCheck): boolean =>
  check.changed.length === 0 &&
  check.unchecked.length === 0 &&
  check.notRestored.length === 0 &&
  !check.snapshotsOff;

/** How a call to OpenCode ended. */
export type RevertOutcome =
  | { ok: true }
  /** `busy`: the session or a subagent works, or OpenCode said 409 (FR-CHG-20). */
  | { ok: false; reason: 'busy' }
  | { ok: false; reason: 'disconnected' }
  /** `sending`: a message to the session is on its way (#354); OpenCode was not called. */
  | { ok: false; reason: 'sending' }
  /** `pending`: another revert call of the session is on its way (#354); not called either. */
  | { ok: false; reason: 'pending' }
  /** `held`: an earlier revert call's outcome is not known yet (#354); not called either. */
  | { ok: false; reason: 'held' }
  /**
   * `unknown`: OpenCode did not answer this call in time, or the network failed (#354): it may
   * still finish, and the gate holds the session until that is clear.
   */
  | { ok: false; reason: 'unknown' }
  /** OpenCode refused it; its message (FR-CHG-19: "Revert not possible: <reason>"). */
  | { ok: false; reason: 'rejected'; message: string };

/** The first `max` names and how many more there are (a modal's list). */
export function listed(
  names: readonly string[],
  max = MAX_LISTED_FILES,
): { shown: string[]; more: number } {
  return { shown: names.slice(0, max), more: Math.max(0, names.length - max) };
}

/**
 * One side of a file as a pre-check keeps it: a digest of its text, `null` for no file, or not
 * known. 100 turns with patches of up to 10 MB each would not fit in memory as texts.
 */
type Digest =
  /** `lf`: the digest with CRLF turned into LF, for a text that has CR (C2). */
  { known: true; hash: string | null; lf?: string } | { known: false };

const UNKNOWN_DIGEST: Digest = { known: false };

const hashOf = (text: string) => createHash('sha256').update(text, 'utf8').digest('base64');

/** The text with every CRLF turned into LF. */
const toLf = (text: string) => text.replace(/\r\n/g, '\n');

function digestOf(side: Side): Digest {
  if (!side.known) return UNKNOWN_DIGEST;
  if (side.text === null) return { known: true, hash: null };
  const hash = hashOf(side.text);
  return side.text.includes('\r')
    ? { known: true, hash, lf: hashOf(toLf(side.text)) }
    : { known: true, hash };
}

const digestsOf = (file: TurnFile) => ({
  before: digestOf(file.before),
  after: digestOf(file.after),
});

/** Whether two sides are the same; undefined if either is not known. */
function sameDigest(a: Digest, b: Digest): boolean | undefined {
  if (!a.known || !b.known) return undefined;
  return a.hash === b.hash;
}

/** Whether a file is now as it should be; undefined if that cannot be said. */
function same(now: FileNow, expected: Digest): boolean | undefined {
  if (now.state === 'unreadable' || !expected.known) return undefined;
  // Unsaved changes in an editor are the user's, whatever they are (FR-CHG-19).
  if (now.state === 'text' && now.dirty) return false;
  if (expected.hash === null) return now.state === 'missing';
  if (now.state === 'missing') return false;
  if (now.state === 'link') return hashOf(now.target) === expected.hash;
  if (hashOf(now.text) === expected.hash) return true;
  // Line ends only (C2): with `.gitattributes` `text`, `text=auto` or `eol`, OpenCode's snapshot
  // keeps LF while the disk has CRLF (or the other way); a change of line ends alone is no change.
  const lf = expected.lf ?? expected.hash;
  return (now.text.includes('\r') || expected.lf !== undefined) && hashOf(toLf(now.text)) === lf;
}

/** A turn of the history: its ID (the user message that started it), messages and step files. */
interface HistoryTurn {
  id: string;
  messages: string[];
  files: string[];
  synthetic?: true;
}

/** Runs `work` over `items`, at most `limit` at a time, in order of the results. */
async function pooled<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** OpenCode's message of an error, for the user. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The outcome of a failed call: 409 is busy, whatever its type (FR-CHG-20). */
function failed(error: unknown): RevertOutcome {
  if (error instanceof OpenCodeError && error.status === 409) return { ok: false, reason: 'busy' };
  return { ok: false, reason: 'rejected', message: messageOf(error) };
}

/**
 * The targets, the pre-checks and the calls of a revert (SPEC-CHG-07). The host trusts no message
 * ID the webview sends: only user messages the store lists are targets.
 */
export class RevertPlanner {
  constructor(private readonly deps: RevertDeps) {}

  /** While the session or any subagent of it works or retries, nothing reverts (FR-CHG-20). */
  blocked(sessionID: string): boolean {
    return this.deps.store.treeBusy(sessionID);
  }

  /**
   * What the gate refuses now (SPEC-CHG-07, #354): a message to the session on its way
   * (`sending`: OpenCode may not have taken it yet, and its busy check would let a stage through),
   * a revert call still on its way (`pending`), or one of unknown outcome (`held`). Undefined
   * without a gate.
   */
  gated(sessionID: string): 'sending' | 'pending' | 'held' | undefined {
    const { gate } = this.deps;
    if (gate?.sending(sessionID)) return 'sending';
    if (gate?.calling(sessionID)) return 'pending';
    if (gate?.held(sessionID)) return 'held';
    return undefined;
  }

  /** Whether the instance is connected: without it nothing is checked or reverted. */
  connected(): boolean {
    return this.deps.client() !== undefined;
  }

  /** The staged revert's boundary, if any. */
  boundary(sessionID: string): string | undefined {
    return this.deps.store.session(sessionID)?.revert?.messageID;
  }

  /** The user messages a revert can go to, newest first (the Quick Pick of the command). */
  targets(sessionID: string): RevertTarget[] {
    const boundary = this.boundary(sessionID);
    const targets: RevertTarget[] = [];
    for (const message of this.deps.store.messages(sessionID)) {
      if (message.kind !== 'user') continue;
      targets.push({
        id: message.id,
        text: message.text,
        at: message.time.created,
        reverted: boundary !== undefined && !isBefore(message.id, boundary),
      });
    }
    return targets.reverse();
  }

  /** Whether `messageID` is a user message of the session the store lists. */
  isTarget(sessionID: string, messageID: string): boolean {
    return this.deps.store
      .messages(sessionID)
      .some((message) => message.kind === 'user' && message.id === messageID);
  }

  /**
   * `/undo` (decision 3 of #16): one more message back each time, as OpenCode's TUI does. Without a
   * staged revert the last user message; with one, the last user message before its boundary;
   * undefined when there is none.
   */
  undoTarget(sessionID: string): string | undefined {
    const boundary = this.boundary(sessionID);
    return this.targets(sessionID).find(
      (target) => boundary === undefined || isBefore(target.id, boundary),
    )?.id;
  }

  /**
   * `/redo` (decision 3 of #16): one message forward: the first user message after the boundary,
   * or, past the last one, the whole revert undone (`clear`). Undefined without a staged revert.
   */
  redoTarget(sessionID: string): { kind: 'stage'; id: string } | { kind: 'clear' } | undefined {
    const boundary = this.boundary(sessionID);
    if (boundary === undefined) return undefined;
    const next = this.targets(sessionID)
      .reverse()
      .find((target) => isBefore(boundary, target.id));
    return next ? { kind: 'stage', id: next.id } : { kind: 'clear' };
  }

  /** The pre-check of a revert to before `messageID`, also one that moves a staged boundary. */
  checkRevert(sessionID: string, messageID: string, signal?: AbortSignal): Promise<PreCheck> {
    return this.check(sessionID, messageID, signal);
  }

  /**
   * The pre-check of "Undo revert" (decision 11 of #16): `DELETE …/revert` puts each reverted file
   * back over the user's edits since the revert (P7), so the files restored are compared with what
   * the revert left.
   */
  checkUndo(sessionID: string, signal?: AbortSignal): Promise<PreCheck> {
    return this.check(sessionID, undefined, signal);
  }

  /**
   * `revert/stage {messageID, files: true}`. Its answer (the `Session.Revert`) goes to the store at
   * once: a second `/undo` right after starts from the new boundary.
   */
  async stage(sessionID: string, messageID: string): Promise<RevertOutcome> {
    return this.call(sessionID, 'stage', async (client) => {
      const staged = await client.revertStage(sessionID, messageID, true);
      this.deps.store.applyStagedRevert?.(sessionID, staged);
    });
  }

  /**
   * `DELETE …/revert`: Undo revert. Its `204` clears the store's revert at once, as the answer of
   * a stage sets it: a send that waited for it then has no revert to make final.
   */
  async clear(sessionID: string): Promise<RevertOutcome> {
    return this.call(sessionID, 'clear', async (client) => {
      await client.revertClear(sessionID);
      this.deps.store.applyClearedRevert?.(sessionID);
    });
  }

  /** `revert/commit`: the revert becomes final. */
  async commit(sessionID: string): Promise<RevertOutcome> {
    return this.call(sessionID, 'commit', (client) => client.revertCommit(sessionID));
  }

  // Internals

  /**
   * A call to OpenCode. The checks and the gate's mark happen in one synchronous step, so a send
   * that starts meanwhile either waits for this call or has refused it (#354). The store gets the
   * answer inside the marked call: a send that waited for it sees it.
   */
  private async call(
    sessionID: string,
    what: string,
    run: (client: RevertClient) => Promise<void>,
  ): Promise<RevertOutcome> {
    if (this.blocked(sessionID)) return { ok: false, reason: 'busy' };
    const gated = this.gated(sessionID);
    if (gated) {
      this.deps.log.debug(`Revert ${what} of session ${sessionID} refused: ${gated}`);
      return { ok: false, reason: gated };
    }
    const client = this.deps.client();
    if (!client) return { ok: false, reason: 'disconnected' };
    try {
      const { gate } = this.deps;
      await (gate ? gate.track(sessionID, () => run(client)) : run(client));
      this.deps.log.debug(`Revert ${what} of session ${sessionID}`);
      return { ok: true };
    } catch (error) {
      const type = error instanceof OpenCodeError ? error.type : 'Error';
      this.deps.log.warn(`Revert ${what} of session ${sessionID} failed: ${type}`);
      // No answer in time, or the network failed: it may still finish, and the gate holds the
      // session (#354); "not possible" would be wrong.
      if (this.deps.gate && outcomeUnknown(error)) return { ok: false, reason: 'unknown' };
      return failed(error);
    }
  }

  /** The turns of the history, the extension's own type (synthetic ones marked). */
  private history(sessionID: string): HistoryTurn[] {
    const { store } = this.deps;
    // The messages reduced from events have no `idle` record: the index says where turns start.
    const starts = new Set(store.reviewTurns(sessionID).map((turn) => turn.id));
    return turnsOf(store.messages(sessionID), starts).map((turn) => {
      const one: HistoryTurn = { id: turn.id, messages: turn.messages, files: turn.files };
      if (turn.synthetic) one.synthetic = true;
      return one;
    });
  }

  /**
   * The files the user saved in VS Code while one of `turns` ran (the review index, `saves.ts`),
   * and whether a turn had more than it kept. A turn the extension saw only in the middle and has
   * not named yet counts too: it is a recent one. So do the saves whose turn is not known that a
   * revert to before `target` may lose (`looseSaves`: W7, #266). An absolute path (a save no
   * session was known for, #266) is made relative to the Git root `root` (`fromRoot`); one outside
   * it, or any without a root, names no file of a diff.
   */
  private saves(
    sessionID: string,
    turns: readonly HistoryTurn[],
    target: string,
    root: string | undefined,
    directory: string | undefined,
  ): { paths: Set<string>; more: boolean } {
    const { store } = this.deps;
    const ids = new Set(turns.map((turn) => turn.id));
    const paths = new Set<string>();
    let more = false;
    const add = (saves: { saved?: ReadonlySet<string>; savedMore?: number }) => {
      for (const path of saves.saved ?? []) {
        if (!nodePath.isAbsolute(path)) paths.add(path);
        else if (root !== undefined) paths.add(fromRoot(root, directory ?? root, path));
      }
      if ((saves.savedMore ?? 0) > 0) more = true;
    };
    for (const indexed of store.reviewTurns(sessionID)) {
      if (ids.has(indexed.id) || isUnnamed(indexed.id)) add(indexed);
    }
    for (const loose of store.looseSaves(sessionID, target)) add(loose);
    return { paths, more };
  }

  /**
   * A pre-check. `target`: a revert to before it (or a move of the boundary to it); undefined:
   * Undo revert. The turns at stake are those from the earlier of the target and the staged
   * boundary on: a stage that moves the boundary starts from the snapshot before the first stage,
   * so every file restored so far is at stake too. Undo revert puts back only the files of the
   * revert (`revert.files`, P7): only those are compared. An aborted `signal` throws.
   */
  private async check(
    sessionID: string,
    target: string | undefined,
    signal?: AbortSignal,
  ): Promise<PreCheck> {
    const { store, files, log } = this.deps;
    const result: PreCheck = { changed: [], unchecked: [], notRestored: [], snapshotsOff: false };
    const record = store.session(sessionID);
    if (!record) return result;
    const revert = record.revert;
    const staged = revert?.messageID;
    const start =
      target === undefined
        ? staged
        : staged !== undefined && isBefore(staged, target)
          ? staged
          : target;
    if (start === undefined) return result;
    // No file is restored only where OpenCode says so: steps without snapshots, or a staged
    // revert without its snapshot (P5). A folder without a Git root found here says nothing.
    if (
      target !== undefined &&
      (store.snapshots(sessionID) === false || (revert !== undefined && !revert.snapshot))
    ) {
      result.snapshotsOff = true;
    }
    // Undo revert touches the files of the revert only (a revert of messages only touches none);
    // a list cut at MAX_REVERT_FILES may name too few, so then every file is at stake.
    const scope =
      target === undefined && revert && revert.files.length < MAX_REVERT_FILES
        ? new Set(revert.files.map((file) => file.file))
        : undefined;
    const inScope = (path: string) => scope === undefined || scope.has(path);
    if (scope?.size === 0) return result;
    const turns = this.history(sessionID).filter((turn) => reaches(turn, start));
    const directory = record.directory;
    let root: string | undefined;
    try {
      root = directory === undefined ? undefined : await files.root(directory);
    } catch {
      root = undefined;
    }
    // The digests of both sides of every file of every turn at stake, oldest turn first; a patch
    // past the bounds of `opencode.diff.maxTextSizeKB` is not parsed (its sides are not known).
    const limits = limitsForTextSize(this.deps.maxTextSizeKB?.());
    const read = await pooled(turns, DIFF_READS, async (turn) => {
      if (turn.synthetic || signal?.aborted) return undefined;
      const client = this.deps.client();
      if (!client) return undefined;
      try {
        const raw = await client.sessionDiff(sessionID, { from: turn.id }, signal);
        return raw
          .map(parseFileDiff)
          .filter((diff): diff is FileDiff => diff !== undefined)
          .map((diff) => ({ path: diff.file, sides: digestsOf(fileSides(diff, limits)) }));
      } catch (error) {
        log.debug(
          `A turn diff of session ${sessionID} could not be read for a pre-check: ${
            error instanceof OpenCodeError ? error.type : 'Error'
          }`,
        );
        return undefined;
      }
    });
    signal?.throwIfAborted();
    /** What each file should be now: the restored "before", else the agent's last "after". */
    const expected = new Map<string, Digest>();
    const restored = new Set<string>();
    const tracked = new Set<string>();
    const unchecked = new Set<string>();
    /** Changed between two turns: one's "after" is not the next one's "before" (FR-CHG-19). */
    const between = new Set<string>();
    /** The "after" of the last turn reverted to `target` that changed each file. */
    const lastAfter = new Map<string, Digest>();
    turns.forEach((turn, index) => {
      const list = read[index];
      for (const path of turn.files) tracked.add(path);
      // A turn whose diff is not known (a subagent's result starts one, a failed read): the files
      // its steps named cannot be compared.
      if (!list) {
        for (const path of turn.files) {
          if (inScope(path)) unchecked.add(path);
          lastAfter.delete(path);
        }
        return;
      }
      // A file its steps changed that its diff does not list (changed and changed back): the
      // revert restores it all the same (P6), but there is nothing to compare it with.
      const listedPaths = new Set(list.map((entry) => entry.path));
      for (const path of turn.files) {
        if (!listedPaths.has(path) && inScope(path)) unchecked.add(path);
      }
      const reverted = staged !== undefined && reaches(turn, staged);
      const toTarget = target !== undefined && reaches(turn, target);
      for (const { path, sides: both } of list) {
        tracked.add(path);
        if (!inScope(path)) continue;
        if (reverted) {
          if (!restored.has(path)) {
            restored.add(path);
            expected.set(path, both.before);
          }
        } else if (!restored.has(path)) {
          expected.set(path, both.after);
        }
        // The revert restores the "before" of the earliest turn: a change between two of its
        // turns (the user's, another tool's) is lost too.
        if (toTarget) {
          const previous = lastAfter.get(path);
          if (previous !== undefined) {
            const equal = sameDigest(previous, both.before);
            if (equal === false) between.add(path);
            else if (equal === undefined) unchecked.add(path);
          }
          lastAfter.set(path, both.after);
        }
      }
    });
    // A staged revert restored these: a file no diff read here lists (its turn on a page of the
    // history not loaded, a diff not read) cannot be compared.
    for (const file of revert?.files ?? []) {
      if (!expected.has(file.file) && inScope(file.file)) unchecked.add(file.file);
    }
    const paths = [...expected.keys()];
    const changed = new Set(between);
    // Files the user saved in VS Code while a reverted turn ran (`saves.ts`, C1b): a step's
    // snapshot took such a save in as the agent's, so the disk matches the turn diff, and the
    // revert would restore the file's old text. Each one the revert restores is named as changed;
    // past the cap of a turn, every other file at stake cannot be compared. Undo revert puts back
    // the turns' "after", which has the saves: they do not count for it.
    if (target !== undefined) {
      const atStake = new Set([...tracked, ...(revert?.files ?? []).map((file) => file.file)]);
      const saves = this.saves(
        sessionID,
        turns.filter((turn) => reaches(turn, target)),
        target,
        root,
        directory,
      );
      for (const path of saves.paths) if (atStake.has(path)) changed.add(path);
      if (saves.more) {
        for (const path of atStake) if (!changed.has(path)) unchecked.add(path);
      }
    }
    if (root === undefined) {
      // No Git root found for the session's folder: nothing can be read where OpenCode's paths
      // start, so every file at stake is named as one that could not be compared, and the files
      // OpenCode does not restore are not looked for (their paths start there too).
      log.debug(
        `No Git root for the pre-check of session ${sessionID}: no file is compared, and files OpenCode does not restore are not looked for`,
      );
      for (const path of paths) unchecked.add(path);
    } else {
      const base = root;
      const now = await pooled(paths, FILE_READS, (path) =>
        signal?.aborted
          ? Promise.resolve<FileNow>({ state: 'unreadable' })
          : files.read(base, path),
      );
      signal?.throwIfAborted();
      paths.forEach((path, index) => {
        const verdict = same(
          now[index] ?? { state: 'unreadable' },
          expected.get(path) ?? UNKNOWN_DIGEST,
        );
        if (verdict === false) changed.add(path);
        else if (verdict === undefined) unchecked.add(path);
      });
    }
    result.changed = [...changed];
    result.unchecked = [...unchecked].filter((path) => !changed.has(path));
    if (target !== undefined && !result.snapshotsOff && root !== undefined) {
      result.notRestored = await this.notRestored(
        sessionID,
        turns.filter((turn) => reaches(turn, target)),
        tracked,
        root,
        directory ?? root,
        signal,
      );
      signal?.throwIfAborted();
    }
    result.changed.sort(byPath);
    result.unchecked.sort(byPath);
    result.notRestored.sort(byPath);
    log.debug(
      `Pre-check of session ${sessionID}: ${String(turns.length)} turns, ${String(paths.length)} files, ${String(result.changed.length)} changed, ${String(result.unchecked.length)} not compared, ${String(result.notRestored.length)} not restored`,
    );
    return result;
  }

  /**
   * Files the reverted turns changed that OpenCode does not restore (P5, P8): files the agent's
   * `write`, `edit` and `patch` calls named that no step and no diff of the session tracked
   * (outside the session's folder or the repository, ignored, untracked over 2 MiB), and the
   * files of its subagents that no step of the session tracked.
   */
  private async notRestored(
    sessionID: string,
    turns: readonly HistoryTurn[],
    tracked: ReadonlySet<string>,
    root: string,
    directory: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const ids = new Set(turns.flatMap((turn) => turn.messages));
    const found = new Set<string>();
    const children: string[] = [];
    for (const message of this.deps.store.messages(sessionID)) {
      if (message.kind !== 'assistant' || !ids.has(message.id)) continue;
      for (const part of message.parts) {
        if (part.kind !== 'tool' || part.status !== 'completed') continue;
        const child = subagentChild(part);
        if (child !== undefined) {
          if (children.length < MAX_CHILDREN && !children.includes(child)) children.push(child);
          continue;
        }
        for (const path of toolPaths(part.name, part.input, part.metadata)) {
          const relative = fromRoot(root, directory, path);
          if (!tracked.has(relative)) found.add(relative);
        }
      }
    }
    const client = this.deps.client();
    if (client) {
      const lists = await pooled(children, DIFF_READS, async (child) => {
        try {
          return (await client.sessionDiff(child, {}, signal))
            .map(parseFileDiff)
            .filter((diff): diff is FileDiff => diff !== undefined)
            .map((diff) => diff.file);
        } catch {
          return [];
        }
      });
      for (const path of lists.flat()) if (!tracked.has(path)) found.add(path);
    }
    return [...found];
  }
}

/** OpenCode's IDs ascend (checked by the contract tests; `isBefore` of the store). */
const isBefore = (a: string, b: string) => a < b;

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Whether a turn is at or after `id`: it starts there or later, or `id` was steered into it. */
function reaches(turn: HistoryTurn, id: string): boolean {
  return !isBefore(turn.id, id) || turn.messages.includes(id);
}

/** The paths a completed `write`, `edit` or `patch` call names (its input, its metadata, P11). */
function toolPaths(name: string, input: unknown, metadata: Json | undefined): string[] {
  if (name !== 'write' && name !== 'edit' && name !== 'patch') return [];
  const paths: string[] = [];
  const named =
    name === 'patch' ? patchFiles(isRecord(input) ? input : {}) : [toolFile(name, input)];
  for (const file of named) if (file !== undefined && file !== '') paths.push(file);
  if (isRecord(metadata)) {
    for (const entry of records(metadata.files)) {
      const path = str(entry.file);
      if (path !== undefined && path !== '' && !paths.includes(path)) paths.push(path);
    }
  }
  return paths;
}

/**
 * A tool's path relative to the Git root, `/` between segments (as OpenCode's diffs name it); a
 * relative one is relative to the session's folder. A path outside the root stays absolute.
 */
export function fromRoot(
  root: string,
  directory: string,
  path: string,
  api: Pick<typeof nodePath, 'isAbsolute' | 'relative' | 'resolve' | 'sep'> = nodePath,
): string {
  const absolute = api.isAbsolute(path) ? api.resolve(path) : api.resolve(directory, path);
  const relative = api.relative(root, absolute);
  if (relative === '' || relative === '..' || relative.startsWith(`..${api.sep}`)) return absolute;
  if (api.isAbsolute(relative)) return absolute;
  return relative.split(api.sep).join('/');
}
