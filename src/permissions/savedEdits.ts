// The saved approvals that let edits past review mode "per change" (SPEC-PERM-06, SPEC-PERM-09;
// FR-PERM-09, FR-CHG-21; #360). OpenCode allows a request a saved approval covers without asking,
// past every session rule (P3 of #356: a saved approval lifts an `ask` to `allow`, never a
// `deny`), so an edit such an approval allows never reaches a review card. This module reads the
// saved approvals of the project of each session in "per change" and counts those that allow
// edits, for the warning in the header of its chat editor (view.ts, app.tsx);
// approvalsCommand.ts shows and removes them.
//
// - Which count: an entry whose action matches `edit` as OpenCode's wildcard does, under either
//   case reading, at any length (`edit`, `*`, `e*`, `edit *`: over-mark, never under), with a
//   plain ID, the project asked for and a resource (`parseSaved` with `edits`, as Show and Remove
//   count). Only the first `MAX_SAVED` entries are read; past them the warning says how many were
//   read (`first`).
// - When: a session's record gets the mode (entering "per change"), its chat editor becomes
//   visible, after an `always` reply (it saves approvals; once more `READ_INTERVAL_MS` later, as
//   the approval may be saved after the reply arrives), a resync, and a removal; at most once a
//   second per project, one read per project at a time and one more after it if asked for
//   meanwhile. A change another client makes shows at the next read. A read that fails, or a
//   session whose project is not known, gives `failed`: the edits such approvals allow are not
//   held, and the warning says so. Before the first read nothing shows. There is no pending
//   state (#387): a read starts at once and ends, at the latest, as `failed`: a request has a
//   30 s timeout and a `GET` one retry, so about 1 min, and a session located by its folder adds
//   the lookup, about 2 min in the worst case. A "checking" warning would show on every entry
//   into "per change" (most projects have no such approval), and the warning only informs: it
//   never holds or allows an edit.
// - The project is the one Show and Remove read: the `projectID` of the session's record in the
//   store (a plain ID only), else OpenCode's project of the session's folder, never one of the
//   webview. A record with neither (or an empty folder) has no project: `failed`, no guess from
//   the workspace folder.
// - A lookup of a folder belongs to the resync it started in (`generation`): one that ends after
//   a later resync is dropped. A lookup that throws is not remembered as "no project": it shows
//   as `failed` and is tried again when the session enters "per change", its chat editor becomes
//   visible, after an `always` reply and after a resync. An answer without a project is kept
//   until the next resync. A resync keeps the project a folder had until its new lookup answers
//   (`before`), so a showing warning does not vanish for the time of the lookup; that project
//   is never kept past the answer, and a throw or no project then shows `failed`.
// - Logs name project IDs and counts, never a pattern or a folder.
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

interface SessionOfStore {
  id: string;
  projectID?: string;
  /** `location.directory`. */
  directory?: string;
}

export interface SavedEditsDeps {
  store: {
    session(id: string): SessionOfStore | undefined;
    sessions(): readonly SessionOfStore[];
    onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
  };
  /** The client while connected. */
  client():
    | {
        savedApprovals(projectID: string): Promise<Record<string, unknown>[]>;
        /** OpenCode's project of a folder, if it knows one. */
        projectOf(directory: string): Promise<string | undefined>;
      }
    | undefined;
  /** Whether the session is in review mode "per change", as its picker shows (`ReviewModes.mode`). */
  perChange(sessionID: string): boolean;
  log: { debug(message: string): void; warn(message: string): void };
  /** The clock, ms; `Date.now` by default. */
  now?: () => number;
  /** The least time between two reads of a project; `READ_INTERVAL_MS` by default. */
  intervalMs?: number;
}

/** Where a session's project stands: known, being looked up from its folder, or not known. */
type Located = { projectID: string } | 'pending' | 'failed';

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
  /** The project of each folder looked up (`null`: not known); cleared by a resync. */
  private readonly folders = new Map<string, string | null>();
  /** The folders being looked up. */
  private readonly looking = new Set<string>();
  /** The folders whose lookup threw: `failed` until tried again, never kept as "no project". */
  private readonly errored = new Set<string>();
  /** Bumped by a resync: a lookup that started before it is stale. */
  private generation = 0;
  /** The project each folder had before the last resync, until its new lookup answers. */
  private readonly before = new Map<string, string>();
  /** The sessions in "per change" as last seen: a session not in it that has the mode entered it. */
  private readonly inPerChange = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly subscription: { dispose(): void };
  /** The second read after an `always` reply. */
  private followUp?: ReturnType<typeof setTimeout>;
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
    if (this.followUp !== undefined) clearTimeout(this.followUp);
    this.listeners.clear();
  }

  /** Called when what a warning shows may have changed. */
  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * What the header of the session's chat editor shows: nothing unless the session is in "per
   * change" and its project has saved approvals that allow edits (or more than were read), or the
   * read failed or its project is not known; nothing before the first read ended.
   */
  view(sessionID: string): ViewSavedEdits | undefined {
    if (!this.deps.perChange(sessionID)) return undefined;
    const located = this.locate(sessionID);
    if (located === 'pending') return undefined;
    if (located === 'failed') return { state: 'failed' };
    const state = this.projects.get(located.projectID)?.state;
    if (state === undefined) return undefined;
    if (state.state === 'failed') return { state: 'failed' };
    if (state.ids.length === 0 && state.first === undefined) return undefined;
    return {
      state: 'found',
      count: state.ids.length,
      ...(state.first === undefined ? {} : { first: state.first }),
    };
  }

  /** The session's chat editor became visible: its project is read again, within the limits. */
  shown(sessionID: string): void {
    if (this.disposed || !this.deps.perChange(sessionID)) return;
    this.retry(sessionID);
    const located = this.locate(sessionID);
    if (typeof located === 'object') this.request(located.projectID);
  }

  /** Read the project's saved approvals again (after a removal), if a session in "per change" has it. */
  reload(projectID: string): void {
    if (this.wanted().has(projectID)) this.request(projectID);
  }

  /**
   * The session's project as Show and Remove find it: the store's `projectID` (a plain ID only),
   * else the project of its folder, looked up once (`pending` meanwhile; a lookup that ends reads
   * the project of the sessions in "per change" that wait for it).
   */
  private locate(sessionID: string): Located {
    const session = this.deps.store.session(sessionID);
    if (session === undefined) return 'failed';
    if (session.projectID !== undefined) {
      return PLAIN_ID.test(session.projectID) ? { projectID: session.projectID } : 'failed';
    }
    // Neither a project nor a folder (an empty one is none): no project to name, no guess from
    // the workspace folder.
    const folder = session.directory;
    if (!folder) return 'failed';
    const known = this.folders.get(folder);
    if (known === null || this.errored.has(folder)) return 'failed';
    if (known !== undefined) return { projectID: known };
    this.lookUp(folder);
    // A resync is looking the folder up again: the project of before stands in until it answers.
    const before = this.before.get(folder);
    return before === undefined ? 'pending' : { projectID: before };
  }

  /** The session's folder is looked up again if its last lookup threw. */
  private retry(sessionID: string): void {
    const folder = this.deps.store.session(sessionID)?.directory;
    if (folder) this.errored.delete(folder);
  }

  private lookUp(folder: string): void {
    if (this.looking.has(folder) || this.disposed) return;
    this.looking.add(folder);
    const generation = this.generation;
    void (async () => {
      let projectID: string | null = null;
      let threw = false;
      try {
        const client = this.deps.client();
        if (!client) throw new Error('OpenCode is not connected.');
        const found = await client.projectOf(folder);
        if (found !== undefined && PLAIN_ID.test(found)) projectID = found;
      } catch (error) {
        threw = true;
        this.deps.log.warn(`Could not find the project of a session: ${errorTypeOf(error)}`);
      }
      // A resync meanwhile: its own lookups own `looking` and `folders` now; this answer is stale.
      if (generation !== this.generation || this.disposed) return;
      this.looking.delete(folder);
      this.before.delete(folder);
      if (threw) this.errored.add(folder);
      else {
        this.folders.set(folder, projectID);
        // One warning per cause: a throw was logged above.
        if (projectID === null) {
          this.deps.log.warn('The project of a session in review mode "per change" is not known');
        }
      }
      if (projectID !== null && this.wanted().has(projectID)) this.request(projectID);
      this.fire();
    })();
  }

  private fire(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    if (change.reset) {
      // A resync: every folder is looked up and every project read again.
      this.generation++;
      // The projects found so far stay in use until the folder's new lookup answers, so a
      // warning that shows does not vanish with every resync; the answer, or a throw, replaces it.
      for (const [folder, projectID] of this.folders) {
        if (projectID !== null) this.before.set(folder, projectID);
      }
      this.folders.clear();
      this.looking.clear();
      this.rescan(true);
      return;
    }
    if (change.settled.some((settled) => settled.how === 'always')) {
      // An `always` reply saved approvals somewhere: every project now and once more a little
      // later, in case OpenCode saves it after the reply arrived.
      this.rescan(true);
      if (this.followUp !== undefined) clearTimeout(this.followUp);
      this.followUp = setTimeout(() => {
        this.followUp = undefined;
        if (!this.disposed) this.rescan(true);
      }, this.deps.intervalMs ?? READ_INTERVAL_MS);
      return;
    }
    for (const sessionID of change.sessionIDs) {
      const now = this.deps.perChange(sessionID);
      const was = this.inPerChange.has(sessionID);
      if (now === was) continue;
      if (now) {
        this.inPerChange.add(sessionID);
        // Entering "per change": its project is read (again).
        this.retry(sessionID);
        const located = this.locate(sessionID);
        if (typeof located === 'object') this.request(located.projectID);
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
    // A lookup that threw is tried again.
    this.errored.clear();
    for (const projectID of this.wanted()) this.request(projectID);
  }

  /** The known projects of the sessions in "per change" (a folder not looked up yet is). */
  private wanted(): Set<string> {
    const projects = new Set<string>();
    for (const sessionID of this.inPerChange) {
      const located = this.locate(sessionID);
      if (typeof located === 'object') projects.add(located.projectID);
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
    this.fire();
    if (project.again) {
      project.again = false;
      this.request(projectID);
    }
  }
}
