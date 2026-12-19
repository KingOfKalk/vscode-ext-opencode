// The files the user saves in VS Code while a turn runs (SPEC-CHG-07, FR-CHG-19). A step's
// snapshot takes in every file that changed while the step ran, whoever changed it (#225,
// `probes-review` P1, P3): a save made while a tool call runs (tests, a build) is in the turn diff
// as the agent's "after", so the disk matches it and the pre-check alone sees nothing; the revert
// then restores the file's old text without a word (C1b of the verification of #247). So the host
// keeps, per session and turn, the files saved while the turn runs (from its message's delivery
// until the session is idle; while the session works with no turn open, after a resync or an
// activation in the middle of a turn, the next turn that opens takes them). A resync moves the
// saves of the turn it closes to the session (W7 of verify 3 of #247: while the stream was down,
// that turn may have ended and a later one taken the save into its snapshot), and the pre-checks
// name those; so do an unnamed turn the next one replaces and a save whose turn left the index
// before its Git root was found. A session the store has idle may run a turn the store does not
// see (the stream died, a resync runs, an activation before the first snapshot): every save is
// also kept, as an absolute path, until data of the stream shows the store knew every turn then,
// and a resync hands what is left to the pre-checks of every session; a save made while a chat
// editor holds a session's events goes to that session as a resync's would (#266). The record
// lives in memory: a reload loses it. Only saves in VS Code are seen; a file outside the workspace
// folders or the session's Git root is not kept. No VS Code API here: the host passes the saved
// file's path. Logs name counts only.
import * as nodePath from 'node:path';
import type { SessionRecord } from '../store/model';
import type { RunningTurn } from '../store/state';
import { fromRoot, type RevertFiles } from './revert';

/** What the recorder needs of the session store (`SessionStore` has all of it). */
export interface SaveStore {
  /**
   * Running turns, working sessions with no turn open (no `turn`, their pending saves), and
   * sessions whose events are held (`held`).
   */
  runningTurns(): readonly RunningTurn[];
  session(id: string): SessionRecord | undefined;
  recordSave(at: RunningTurn, path: string): void;
  /** Keeps an absolute path until data of the stream shows no unseen turn took it (#266). */
  noteSave(path: string): void;
}

export interface SaveDeps {
  store: SaveStore;
  /** The Git root above a folder (`RevertFiles.root`): the paths of OpenCode's diffs start there. */
  root: RevertFiles['root'];
  /** Whether a file is in a workspace folder: the save of any other file is not kept. */
  inWorkspace(path: string): boolean;
  log: { debug(message: string): void };
}

export class SaveRecorder {
  constructor(private readonly deps: SaveDeps) {}

  /**
   * The user saved the file at `path` (absolute): every session whose turn runs now keeps it with
   * that turn, as a path relative to the session's Git root. The turns are taken at once, before
   * the root is looked up: a turn that ends meanwhile still keeps it. A session that works with
   * no turn open keeps it for the next turn that opens, also one that opens meanwhile (W6); a
   * resync meanwhile hands it to the session (W7), and so does a session whose events are held
   * then. The store keeps the absolute path too, at once, for a turn it does not see (#266).
   */
  async saved(path: string): Promise<void> {
    const { store, log } = this.deps;
    // The workspace check first: `runningTurns` sets up the pending saves of a session that works
    // with no turn open, which a save kept nowhere does not need.
    if (!this.deps.inWorkspace(path)) return;
    store.noteSave(path);
    const running = store.runningTurns();
    if (running.length === 0) return;
    let kept = 0;
    for (const at of running) {
      const directory = store.session(at.sessionID)?.directory;
      if (directory === undefined) continue;
      let root: string | undefined;
      try {
        root = await this.deps.root(directory);
      } catch {
        root = undefined;
      }
      if (root === undefined) continue;
      const relative = fromRoot(root, directory, path);
      // Outside the Git root: no diff of the session names it.
      if (nodePath.isAbsolute(relative)) continue;
      store.recordSave(at, relative);
      kept++;
    }
    if (kept > 0) log.debug(`A save while a turn runs, kept for ${String(kept)} sessions`);
  }
}
