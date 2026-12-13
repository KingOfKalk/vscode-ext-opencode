// The saved approvals that let edits past review mode "per change" (SPEC-PERM-06, SPEC-PERM-09;
// FR-PERM-09, FR-CHG-21; #360). OpenCode allows a request a saved approval covers without asking,
// past every session rule (P3 of #356: a saved approval lifts an `ask` to `allow`, never a
// `deny`), so an edit such an approval allows never reaches a review card. This module reads the
// saved approvals of the project of each session in "per change" and counts those that allow
// edits, for the warning in the header of its chat editor (view.ts, app.tsx);
// approvalsCommand.ts shows and removes them.
//
// - Which count: an entry whose action matches `edit` as OpenCode's wildcard does, under either
//   case reading (`edit`, `*`, `e*`: over-mark, never under), with a plain ID, the project asked
//   for and a resource (`parseSaved` with `edits`). Only the first `MAX_SAVED` entries are read;
//   past them the warning says how many were read (`first`).
// - When: a session's record gets the mode (entering "per change"), after an `always` reply (it
//   saves approvals), a resync, and a removal; at most once a second per project, one read per
//   project at a time and one more after it if asked for meanwhile. A read that fails, or a session
//   whose project is not known, gives `failed`: the edits such approvals allow are not held, and
//   the warning says so.
// - The project is the `projectID` of the session's record in the store (a plain ID only), never
//   one of the webview.
// - Logs name project IDs and counts, never a pattern.
//
// No VS Code API here: the unit tests drive it with fakes.
import type { ViewSavedEdits } from '../chat/protocol';
import type { StoreChange } from '../store/state';
import { errorTypeOf, MAX_SAVED, parseSaved, PLAIN_ID } from './approvals';

/** A project's saved approvals are read at most this often. */
export const READ_INTERVAL_MS = 1000;

/** What a read of a project found. */
export type SavedEditsState =
  /** `ids`: the saved approvals that allow edits; `first`: the project has more than were read. */
  { state: 'found'; ids: readonly string[]; first?: number } | { state: 'failed' };

export interface SavedEditsDeps {
  store: {
    session(id: string): { id: string; projectID?: string } | undefined;
    sessions(): readonly { id: string; projectID?: string }[];
    onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
  };
  /** The client while connected. */
  client(): { savedApprovals(projectID: string): Promise<Record<string, unknown>[]> } | undefined;
  /** Whether the session is in review mode "per change", as its picker shows (`ReviewModes.mode`). */
  perChange(sessionID: string): boolean;
  log: { debug(message: string): void; warn(message: string): void };
  /** The clock, ms; `Date.now` by default. */
  now?: () => number;
  /** The least time between two reads of a project; `READ_INTERVAL_MS` by default. */
  intervalMs?: number;
}

interface Project {
  state?: SavedEditsState;
  reading: boolean;
  /** Asked for again while a read ran. */
  again: boolean;
  /** When the last read started; -Infinity before the first. */
  last: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class SavedEdits {
  private readonly projects = new Map<string, Project>();
  /** The sessions in "per change" as last seen: a session not in it that has the mode entered it. */
  private readonly inPerChange = new Set<string>();
  private readonly listeners = new Set<(projectID: string) => void>();
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: SavedEditsDeps) {
    this.subscription = deps.store.onDidChange((change) => this.storeChanged(change));
    this.rescan(true);
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    for (const project of this.projects.values()) {
      if (project.timer !== undefined) clearTimeout(project.timer);
    }
    this.listeners.clear();
  }

  /** Called when what a project's warning shows changed. */
  onDidChange(listener: (projectID: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * What the header of the session's chat editor shows: nothing unless the session is in "per
   * change" and its project has saved approvals that allow edits (or more than were read), or the
   * read failed; nothing before the first read ended.
   */
  view(sessionID: string): ViewSavedEdits | undefined {
    if (!this.deps.perChange(sessionID)) return undefined;
    const projectID = this.projectOf(sessionID);
    if (projectID === undefined) return { state: 'failed' };
    const state = this.projects.get(projectID)?.state;
    if (state === undefined) return undefined;
    if (state.state === 'failed') return { state: 'failed' };
    if (state.ids.length === 0 && state.first === undefined) return undefined;
    return {
      state: 'found',
      count: state.ids.length,
      ...(state.first === undefined ? {} : { first: state.first }),
    };
  }

  /** The project of a session as the store has it, if it is a plain ID. */
  projectOf(sessionID: string): string | undefined {
    const projectID = this.deps.store.session(sessionID)?.projectID;
    return projectID !== undefined && PLAIN_ID.test(projectID) ? projectID : undefined;
  }

  /** Read the project's saved approvals again (after a removal), if a session in "per change" has it. */
  reload(projectID: string): void {
    if (this.wanted().has(projectID)) this.request(projectID);
  }

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    // A resync, or an `always` reply that saved approvals somewhere: every project again.
    if (change.reset || change.settled.some((settled) => settled.how === 'always')) {
      this.rescan(true);
      return;
    }
    for (const sessionID of change.sessionIDs) {
      const now = this.deps.perChange(sessionID);
      const was = this.inPerChange.has(sessionID);
      if (now === was) continue;
      if (now) {
        this.inPerChange.add(sessionID);
        // Entering "per change": its project is read (again).
        const projectID = this.projectOf(sessionID);
        if (projectID !== undefined) this.request(projectID);
      } else this.inPerChange.delete(sessionID);
    }
  }

  /** Notes the sessions in "per change"; `readAll`: reads the projects of all of them. */
  private rescan(readAll: boolean): void {
    this.inPerChange.clear();
    for (const session of this.deps.store.sessions()) {
      if (this.deps.perChange(session.id)) this.inPerChange.add(session.id);
    }
    if (!readAll) return;
    for (const projectID of this.wanted()) this.request(projectID);
  }

  /** The projects of the sessions in "per change". */
  private wanted(): Set<string> {
    const projects = new Set<string>();
    for (const sessionID of this.inPerChange) {
      const projectID = this.projectOf(sessionID);
      if (projectID !== undefined) projects.add(projectID);
    }
    return projects;
  }

  private project(projectID: string): Project {
    let project = this.projects.get(projectID);
    if (project === undefined) {
      project = { reading: false, again: false, last: -Infinity };
      this.projects.set(projectID, project);
    }
    return project;
  }

  /** A read of the project, at most one at a time and once per interval. */
  private request(projectID: string): void {
    const project = this.project(projectID);
    if (project.reading) {
      project.again = true;
      return;
    }
    if (project.timer !== undefined) return;
    const now = this.deps.now?.() ?? Date.now();
    const wait = Math.max(0, project.last + (this.deps.intervalMs ?? READ_INTERVAL_MS) - now);
    project.timer = setTimeout(() => {
      project.timer = undefined;
      void this.read(projectID, project);
    }, wait);
  }

  private async read(projectID: string, project: Project): Promise<void> {
    if (this.disposed) return;
    project.reading = true;
    project.last = this.deps.now?.() ?? Date.now();
    const { log } = this.deps;
    let state: SavedEditsState;
    try {
      const client = this.deps.client();
      if (!client) throw new Error('OpenCode is not connected.');
      const raw = await client.savedApprovals(projectID);
      const { approvals, unread } = parseSaved(raw, projectID, { edits: true });
      state = {
        state: 'found',
        ids: approvals.map((approval) => approval.id),
        ...(unread > 0 ? { first: MAX_SAVED } : {}),
      };
      log.debug(
        `Project ${projectID} has ${String(approvals.length)} saved approvals that allow edits${unread > 0 ? ` in the first ${String(MAX_SAVED)} (${String(unread)} not read)` : ''}`,
      );
    } catch (error) {
      log.warn(`Could not read the saved approvals of project ${projectID}: ${errorTypeOf(error)}`);
      state = { state: 'failed' };
    }
    project.reading = false;
    if (this.disposed) return;
    project.state = state;
    for (const listener of [...this.listeners]) listener(projectID);
    if (project.again) {
      project.again = false;
      this.request(projectID);
    }
  }
}
