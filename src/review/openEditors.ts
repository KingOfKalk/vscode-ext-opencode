// Files the agent changes while they are open in an editor (SPEC-CHG-08; FR-CHG-06, FR-CHG-07).
//
// - No unsaved changes: VS Code reloads the document from disk by itself (FR-CHG-06, AC-1). Nothing
//   here touches such a document.
// - Unsaved changes: VS Code keeps the buffer and says nothing until the next save. The guard warns
//   (FR-CHG-07, AC-2): "OpenCode changed <name>, which has unsaved changes." with Compare, Keep my
//   version and Use agent's version; more than `MAX_SINGLE_NOTIFICATIONS` files at once are one
//   notification, whose Compare opens a Quick Pick. Neither version is discarded without the user's
//   choice: Keep my version does nothing (VS Code's save conflict handling applies on save; the
//   agent's next write warns again), and Use agent's version reverts only a document that has had
//   unsaved changes without a break since the notification came (one saved, reverted or closed in
//   between is left alone), asks again if it was edited since, and stops a group at the first
//   document it could not revert safely (review 1 of #246).
// - "The file changed on disk": a VS Code `FileSystemWatcher` over the workspace, and OpenCode's
//   `filesystem.changed` for the files it watches (`POST /api/experimental/fs/watch`; 2.4.1–2.4.3,
//   `probes-review` P10). The events come in no order and may repeat: each says only "this file
//   changed", and none is counted. An event up to `SAVE_QUIET_MS` after the user saved the
//   document is the user's own save.
// - "The agent changed it": a step of a session named the file in `step.ended.files` (relative to
//   the Git root of the session's folder). A step ends after its writes and the watchers report in
//   their own time, so an event waits up to `CANDIDATE_TTL_MS` for a step that names its file, and
//   a step counts for events up to `AGENT_GRACE_MS` after it. One step's mention gives at most one
//   notification per document, however many events its write caused (a step that ended and then
//   failed is one step).
// - Only documents of files inside a workspace folder by their real path: a file outside, or a
//   symbolic link out of the folders, is ignored. A file open by two paths (a link) warns for each.
// - One notification in charge per document: events of the same write while one is pending add none;
//   a newer write (a later step) shows another, and the older one, still on screen, is superseded. Events of one
//   burst (debounced by `BURST_MS`, at most `BURST_MAX_MS`) are notified together.
// - The watch set of OpenCode: the open documents whose files a session's steps changed, at most
//   `MAX_WATCHED` (those with unsaved changes first). A file leaves it when its document closes or
//   the last session that changed it goes away; all leave it on dispose. A file no step named yet
//   is seen by the `FileSystemWatcher` only.
// - It starts with the first change of the store: activation does no I/O (SPEC-INST-02).
// Logs name counts, never a path. No VS Code API here (openEditorsHost.ts is the VS Code side):
// the unit tests drive it with a fake host, a real store and a fake client.
import { basename, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { plural } from '../plural';
import type { StoreChange, SteppedFiles } from '../store/state';

/** An event counts as the agent's if a step named its file at most this long before it. */
export const AGENT_GRACE_MS = 30_000;
/** An event waits this long for a step that names its file; the step ends after its writes. */
export const CANDIDATE_TTL_MS = 10 * 60_000;
/** Files that change within this long of each other are notified together. */
export const BURST_MS = 300;
/** A burst is notified at the latest this long after its first file. */
export const BURST_MAX_MS = 2_000;
/** Up to this many files at once get a notification each; more get one together. */
export const MAX_SINGLE_NOTIFICATIONS = 3;
/** OpenCode watches at most this many files for the guard (`fs/watch`). */
export const MAX_WATCHED = 100;
/** The files the guard remembers as the agent's (steps' mentions), the oldest go first. */
export const MAX_AGENT_FILES = 5_000;
/** Changes of the watch set are sent to OpenCode at most this often. */
export const WATCH_SYNC_MS = 500;
/** An event this soon after the user saved the document is the save's (review 1, minor 4). */
export const SAVE_QUIET_MS = 2_000;
/** A folder without a Git root is looked at again after this long (review 1, minor 9). */
export const ROOT_RETRY_MS = 60_000;
/** A warning names at most this many other documents that lost their unsaved changes. */
export const MAX_NAMED = 10;

export interface Disposable {
  dispose(): void;
}

export interface Timers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** A text document of a file (`file` scheme), by its path as VS Code has it (`uri.fsPath`). */
export interface OpenDocument {
  path: string;
  dirty: boolean;
}

/** A document opened, closed, saved, or its unsaved state changed. */
export interface DocumentChange extends OpenDocument {
  open: boolean;
  /** The user saved it. */
  saved?: boolean;
}

/**
 * What a revert did. `reverted`: the document has its file's text; `notActive`: it could not be
 * made the active editor and tab, so the command did not run; `changed`: its version is not the
 * one given, so nothing ran; `failed`: it is not open; `stillDirty`: the command ran and it still
 * has unsaved changes (the renderer reverted something else, or nothing; #250, N3). `others`: the
 * documents (paths) that lost their unsaved changes while the command ran (not those the user
 * saved meanwhile, #250, N1).
 */
export interface RevertResult {
  outcome: 'reverted' | 'notActive' | 'changed' | 'failed' | 'stillDirty';
  others: readonly string[];
}

/** An entry of the Quick Pick of Compare. */
export interface PickItem {
  label: string;
  description: string;
  path: string;
}

/** The VS Code side (openEditorsHost.ts); the unit tests give a fake. */
export interface OpenEditorsHost {
  /** The open text documents of files. */
  documents(): readonly OpenDocument[];
  /** The paths of the workspace folders on disk. */
  workspaceFolders(): readonly string[];
  /** The real path, symbolic links resolved; undefined if the file is not there. */
  realpath(path: string): Promise<string | undefined>;
  /** The real path of the Git root of a folder (the nearest folder with `.git`); undefined for none. */
  gitRoot(directory: string): Promise<string | undefined>;
  /** The path of a file the `FileSystemWatcher` saw change or appear. */
  onDidChangeFile(listener: (path: string) => void): Disposable;
  onDidChangeDocument(listener: (change: DocumentChange) => void): Disposable;
  onDidChangeWorkspaceFolders(listener: () => void): Disposable;
  /** A warning notification; resolves to the button chosen, undefined when it was closed. */
  warn(message: string, ...actions: string[]): PromiseLike<string | undefined>;
  /** A modal warning with one action besides Cancel; resolves whether the action was chosen. */
  confirm(message: string, action: string): PromiseLike<boolean>;
  pick(items: readonly PickItem[], placeHolder: string): PromiseLike<string | undefined>;
  info(message: string): void;
  /** Opens the comparison of the document with its file on disk. */
  compare(path: string): PromiseLike<void>;
  /** The version of an open document (each edit adds one); undefined if it is not open. */
  version(path: string): number | undefined;
  /**
   * Loads the file from disk into its document, dropping the unsaved changes, if the document
   * still has `version` (any if undefined). Never another document: see `RevertResult`.
   */
  revert(path: string, version?: number): PromiseLike<RevertResult>;
  /** The path as the workspace shows it (relative to its folder). */
  relativePath(path: string): string;
}

/** What the guard needs of the API client (`ApiClient`). */
export interface WatchClient {
  watchFile(directory: string, path: string): Promise<void>;
  unwatchFile(directory: string, path: string): Promise<void>;
}

export interface OpenEditorsDeps {
  store: {
    onDidChange(listener: (change: StoreChange) => void): Disposable;
    session(id: string): { directory?: string } | undefined;
  };
  /** The client while connected. */
  client(): WatchClient | undefined;
  /** The session root folder (SPEC-INST-12): the location of the watches and sessions without a folder. */
  rootFolder(): string;
  host: OpenEditorsHost;
  log: { info(message: string): void; debug(message: string): void };
  t: (message: string, ...args: (string | number)[]) => string;
  /** The display language (`env.language`), for the plural forms; English if not given. */
  language?: string;
  now?: () => number;
  timers?: Timers;
  /** Paths compare without case on Windows. */
  platform?: NodeJS.Platform;
  /** The bounds (the tests make them small). */
  limits?: { watched?: number; agentFiles?: number };
}

interface Doc {
  path: string;
  /** `path` as a key (`keyOf`). */
  key: string;
  dirty: boolean;
  /** The real path, once resolved; undefined if the file is not there. */
  real?: string;
  realKey?: string;
  /** Inside a workspace folder by its real path; undefined while it resolves. */
  inside?: boolean;
  /** The latest resolution; an older one that ends later changes nothing. */
  resolving?: object;
  /** When the user last saved it. */
  savedAt?: number;
}

/** A file event on a document with unsaved changes, waiting for a step that names the file. */
interface Candidate {
  doc: Doc;
  first: number;
  last: number;
}

/**
 * A step's mention of a file: when, a sequence number, so that one mention notifies once, and the
 * step (session and assistant message), so that a step that ended and then failed is one mention.
 */
interface Stamp {
  at: number;
  seq: number;
  step: string;
}

/** A notification shown for a document, until it is answered or closed. */
interface Pending {
  key: string;
  path: string;
  name: string;
  /** The document left its unsaved state since (saved, reverted or closed). */
  stale: boolean;
  /** The document's version when the notification came. */
  version: number | undefined;
  /** A newer notification for the document came; this one is on screen, but no longer in charge. */
  superseded?: boolean;
}

/** A folder's Git root, and whether there was none, to look again after `ROOT_RETRY_MS`. */
interface Root {
  root: Promise<string | undefined>;
  at: number;
  none: boolean;
}

/** A file a session's step changed, for the watch set. */
interface AgentFile {
  real: string;
  sessions: Set<string>;
}

export class OpenEditorGuard {
  private readonly docs = new Map<string, Doc>();
  /** The documents of each real path: a file may be open by its path and through a link. */
  private readonly byReal = new Map<string, Set<Doc>>();
  private readonly candidates = new Map<string, Candidate>();
  private readonly ready = new Map<string, Doc>();
  private readonly pending = new Map<string, Pending>();
  /** By real path (`keyOf`). */
  private readonly stamps = new Map<string, Stamp>();
  /**
   * The sequence number of the last mention that notified, by document: Keep my version answers
   * that mention, and a later step's mention notifies again (review 1, major 2).
   */
  private readonly consumed = new Map<string, number>();
  private readonly agentFiles = new Map<string, AgentFile>();
  /** The files OpenCode watches for the guard: by real path, with the location and relative path. */
  private readonly watched = new Map<string, { directory: string; path: string }>();
  private readonly roots = new Map<string, Root>();
  private folders: Promise<string[]>;
  private readonly subscriptions: Disposable[];
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly maxWatched: number;
  private readonly maxAgentFiles: number;
  private readonly work = new Set<Promise<unknown>>();
  private seq = 0;
  private burst?: { timer: unknown; first: number };
  private watchTimer?: unknown;
  private syncing = false;
  /** Another sync is due after the running one; `force` re-watches every file of the set. */
  private syncAgain?: { force: boolean };
  private disposed = false;
  private started = false;
  /** The reverts so far: one runs at a time. */
  private reverting: Promise<void> = Promise.resolve();

  constructor(private readonly deps: OpenEditorsDeps) {
    this.timers = deps.timers ?? {
      set: (run, ms) => setTimeout(run, ms),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.now = deps.now ?? Date.now;
    this.maxWatched = deps.limits?.watched ?? MAX_WATCHED;
    this.maxAgentFiles = deps.limits?.agentFiles ?? MAX_AGENT_FILES;
    this.folders = Promise.resolve([]);
    this.subscriptions = [deps.store.onDidChange((change) => this.storeChanged(change))];
  }

  /**
   * Starts with the first change of the store: activation does no I/O (SPEC-INST-02), and before
   * OpenCode runs no agent changes a file.
   */
  private start(): void {
    if (this.started) return;
    this.started = true;
    const { host } = this.deps;
    this.folders = this.readFolders();
    for (const document of host.documents()) this.upsert(document);
    this.subscriptions.push(
      host.onDidChangeFile((path) => this.fileChanged(path, false)),
      host.onDidChangeDocument((change) => this.documentChanged(change)),
      host.onDidChangeWorkspaceFolders(() => this.foldersChanged()),
    );
  }

  /** Resolves once the work started so far ended (the tests wait for it). */
  async settled(): Promise<void> {
    while (this.work.size > 0) await Promise.allSettled([...this.work]);
  }

  /** The files OpenCode watches for the guard, by real path (the tests read it). */
  get watchedFiles(): string[] {
    return [...this.watched.values()].map(({ path }) => path);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const subscription of this.subscriptions) subscription.dispose();
    if (this.burst) this.timers.clear(this.burst.timer);
    if (this.watchTimer !== undefined) this.timers.clear(this.watchTimer);
    this.burst = undefined;
    this.watchTimer = undefined;
    // The watches end with the guard; a client that is gone has none left to end.
    const client = this.deps.client();
    for (const { directory, path } of this.watched.values()) {
      void client?.unwatchFile(directory, path).catch(() => undefined);
    }
    this.watched.clear();
    this.candidates.clear();
    this.ready.clear();
    this.stamps.clear();
    this.agentFiles.clear();
  }

  // Documents

  /** Paths compare without case where the file system usually ignores it (Windows, macOS). */
  private keyOf(path: string): string {
    const platform = this.deps.platform ?? process.platform;
    return platform === 'win32' || platform === 'darwin' ? path.toLowerCase() : path;
  }

  private addReal(doc: Doc): void {
    if (doc.realKey === undefined) return;
    let docs = this.byReal.get(doc.realKey);
    if (!docs) {
      docs = new Set();
      this.byReal.set(doc.realKey, docs);
    }
    docs.add(doc);
  }

  private removeReal(doc: Doc): void {
    if (doc.realKey === undefined) return;
    const docs = this.byReal.get(doc.realKey);
    docs?.delete(doc);
    if (docs?.size === 0) this.byReal.delete(doc.realKey);
  }

  private readFolders(): Promise<string[]> {
    const folders = this.deps.host.workspaceFolders();
    return this.track(
      Promise.all(folders.map((folder) => this.deps.host.realpath(folder))).then((reals) =>
        reals.filter((real): real is string => real !== undefined),
      ),
    );
  }

  private foldersChanged(): void {
    this.folders = this.readFolders();
    this.roots.clear();
    for (const doc of this.docs.values()) this.resolve(doc, true);
    this.scheduleWatchSync();
  }

  private upsert(document: OpenDocument): Doc {
    const key = this.keyOf(document.path);
    let doc = this.docs.get(key);
    if (!doc) {
      doc = { path: document.path, key, dirty: document.dirty };
      this.docs.set(key, doc);
      this.resolve(doc);
      this.scheduleWatchSync();
    } else if (doc.dirty !== document.dirty) {
      doc.dirty = document.dirty;
      this.scheduleWatchSync();
    }
    return doc;
  }

  /** Finds the real path of a document and whether it is inside a workspace folder. */
  private resolve(doc: Doc, again = false): void {
    if (doc.resolving && !again) return;
    const resolving = {};
    doc.resolving = resolving;
    void this.track(
      (async () => {
        const [real, folders] = await Promise.all([
          this.deps.host.realpath(doc.path),
          this.folders,
        ]);
        if (doc.resolving !== resolving) return;
        this.removeReal(doc);
        doc.real = real;
        doc.realKey = real === undefined ? undefined : this.keyOf(real);
        doc.inside = real !== undefined && folders.some((folder) => this.within(folder, real));
        if (this.docs.get(doc.key) === doc) this.addReal(doc);
        this.evaluate(doc.key);
        this.scheduleWatchSync();
      })(),
    );
  }

  private within(folder: string, path: string): boolean {
    const rel = relative(this.keyOf(folder), this.keyOf(path));
    return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
  }

  private documentChanged(change: DocumentChange): void {
    if (this.disposed) return;
    const key = this.keyOf(change.path);
    if (!change.open) {
      const doc = this.docs.get(key);
      if (!doc) return;
      this.leaveDirty(key);
      this.docs.delete(key);
      this.consumed.delete(key);
      this.removeReal(doc);
      this.scheduleWatchSync();
      return;
    }
    const doc = this.upsert(change);
    if (change.saved === true) doc.savedAt = this.now();
    if (!change.dirty) this.leaveDirty(key);
  }

  /**
   * The document has no unsaved changes any more (saved, reverted, undone, closed): its waiting
   * events and its pending notification end. A notification still on screen then changes nothing
   * when clicked, also if the document has new unsaved changes by then.
   */
  private leaveDirty(key: string): void {
    this.candidates.delete(key);
    this.ready.delete(key);
    const pending = this.pending.get(key);
    if (pending) pending.stale = true;
  }

  // Events

  private storeChanged(change: StoreChange): void {
    if (this.disposed) return;
    this.start();
    for (const { file, event } of change.filesystem) {
      if (event !== 'unlink') this.fileChanged(file, true);
    }
    if (change.stepped.length > 0) this.stepped(change.stepped);
    if (change.reset || change.kinds.has('sessions')) this.releaseSessions(change.reset);
  }

  /**
   * A file changed on disk. A document with unsaved changes of that file becomes a candidate; the
   * `FileSystemWatcher` names the path as VS Code has it, OpenCode the absolute path it watches,
   * which may be another way to the same file (a symbolic link).
   */
  private fileChanged(path: string, fromOpenCode: boolean): void {
    if (this.disposed) return;
    const at = this.now();
    const key = this.keyOf(path);
    // Every document of the file: by this path, by the same real path, or this path as a real one.
    const found = new Set<Doc>();
    const direct = this.docs.get(key);
    if (direct) {
      found.add(direct);
      if (direct.realKey !== undefined) {
        for (const doc of this.byReal.get(direct.realKey) ?? []) found.add(doc);
      }
    }
    for (const doc of this.byReal.get(key) ?? []) found.add(doc);
    if (found.size > 0) {
      for (const doc of found) this.candidate(doc, at);
      return;
    }
    // The watcher sees every file of the workspace: only a document's path is looked up.
    if (!fromOpenCode) return;
    void this.track(
      this.deps.host.realpath(path).then((real) => {
        if (real === undefined) return;
        for (const doc of this.byReal.get(this.keyOf(real)) ?? []) this.candidate(doc, at);
      }),
    );
  }

  private candidate(doc: Doc, at: number): void {
    if (this.disposed || !doc.dirty || this.docs.get(doc.key) !== doc) return;
    // A notification still pending does not stop this: a newer write (a later step) warns again,
    // the same write does not (`consumed`, #250 N2).
    // The user's own save, reported after the user typed on.
    if (doc.savedAt !== undefined && at - doc.savedAt < SAVE_QUIET_MS) return;
    // A document whose file was not there when it opened: the file may be there now.
    if (doc.real === undefined && doc.inside === false) {
      doc.inside = undefined;
      this.resolve(doc, true);
    }
    const known = this.candidates.get(doc.key);
    if (known) known.last = Math.max(known.last, at);
    else this.candidates.set(doc.key, { doc, first: at, last: at });
    this.evaluate(doc.key);
  }

  /** Steps named changed files: each is the agent's now, for events around this time. */
  private stepped(entries: readonly SteppedFiles[]): void {
    const at = this.now();
    for (const { sessionID, stepID, files } of entries) {
      const step = `${sessionID} ${stepID}`;
      void this.track(
        this.rootOf(sessionID).then((root) => {
          if (root === undefined || this.disposed) return;
          for (const file of files) {
            const real = inside(root, file);
            if (real === undefined) continue;
            const key = this.keyOf(real);
            // The same step again (ended, then failed on Stop): the same write, so the same
            // sequence number; its time is refreshed, as events of the write may come late.
            const previous = this.stamps.get(key);
            const seq = previous?.step === step ? previous.seq : ++this.seq;
            this.stamps.delete(key);
            this.stamps.set(key, { at, seq, step });
            const known = this.agentFiles.get(key);
            this.agentFiles.delete(key);
            this.agentFiles.set(key, {
              real,
              sessions: new Set([...(known?.sessions ?? []), sessionID]),
            });
          }
          this.trim();
          this.evaluate();
          this.scheduleWatchSync();
        }),
      );
    }
  }

  /** The real Git root of a session's folder (the paths of its steps are relative to it). */
  private rootOf(sessionID: string): Promise<string | undefined> {
    const directory = this.deps.store.session(sessionID)?.directory ?? this.deps.rootFolder();
    const now = this.now();
    const known = this.roots.get(directory);
    // None found: it may be a repository by now (git init).
    if (known && !(known.none && now - known.at >= ROOT_RETRY_MS)) return known.root;
    const entry: Root = { root: Promise.resolve(undefined), at: now, none: false };
    entry.root = this.deps.host
      .gitRoot(directory)
      .catch(() => undefined)
      .then((root) => {
        entry.none = root === undefined;
        return root;
      });
    this.roots.set(directory, entry);
    return entry.root;
  }

  /** Drops the oldest mentions past the bound, and those too old to match any event. */
  private trim(): void {
    const oldest = this.now() - AGENT_GRACE_MS - CANDIDATE_TTL_MS;
    for (const [key, stamp] of this.stamps) {
      if (stamp.at >= oldest && this.stamps.size <= this.maxAgentFiles) break;
      this.stamps.delete(key);
    }
    for (const key of this.agentFiles.keys()) {
      if (this.agentFiles.size <= this.maxAgentFiles) break;
      this.agentFiles.delete(key);
    }
  }

  /** Sessions gone (deleted, or not there after a resync): their files leave the watch set. */
  private releaseSessions(reset: boolean): void {
    let changed = false;
    for (const [key, file] of this.agentFiles) {
      for (const sessionID of file.sessions) {
        if (this.deps.store.session(sessionID)) continue;
        file.sessions.delete(sessionID);
        changed = true;
      }
      if (file.sessions.size === 0) this.agentFiles.delete(key);
    }
    // A resync may follow a new instance, whose watches are gone: all are sent again. A folder
    // may have become a Git repository meanwhile.
    if (reset) {
      this.roots.clear();
      this.scheduleWatchSync(true);
    } else if (changed) this.scheduleWatchSync();
  }

  /**
   * Candidates whose file a step named around their time are ready to notify: all of them, or
   * only the one of `key` (a new event: the others had no new step since).
   */
  private evaluate(key?: string): void {
    if (this.disposed) return;
    const now = this.now();
    let added = false;
    const candidates =
      key === undefined
        ? [...this.candidates]
        : [[key, this.candidates.get(key)] as const].filter(
            (entry): entry is readonly [string, Candidate] => entry[1] !== undefined,
          );
    for (const [docKey, candidate] of candidates) {
      const { doc } = candidate;
      if (!doc.dirty || this.docs.get(docKey) !== doc || now - candidate.last > CANDIDATE_TTL_MS) {
        this.candidates.delete(docKey);
        continue;
      }
      // Still resolving: evaluated again when it is done.
      if (doc.inside === undefined) continue;
      if (!doc.inside || doc.realKey === undefined) {
        this.candidates.delete(docKey);
        continue;
      }
      const stamp = this.stamps.get(doc.realKey);
      if (!stamp || stamp.at < candidate.first - AGENT_GRACE_MS) continue;
      if (stamp.seq <= (this.consumed.get(docKey) ?? 0)) continue;
      this.consumed.set(docKey, stamp.seq);
      this.candidates.delete(docKey);
      this.ready.set(docKey, doc);
      added = true;
    }
    if (!added) return;
    // Debounced, but a burst waits at most BURST_MAX_MS.
    const first = this.burst?.first ?? now;
    if (this.burst) this.timers.clear(this.burst.timer);
    const wait = Math.max(0, Math.min(BURST_MS, first + BURST_MAX_MS - now));
    this.burst = { first, timer: this.timers.set(() => this.flush(), wait) };
  }

  // Notifications

  private flush(): void {
    this.burst = undefined;
    if (this.disposed) return;
    const docs = [...this.ready.values()].filter(
      (doc) => doc.dirty && this.docs.get(doc.key) === doc,
    );
    this.ready.clear();
    if (docs.length === 0) return;
    const entries = docs.map((doc): Pending => {
      const entry: Pending = {
        key: doc.key,
        path: doc.path,
        name: basename(doc.path),
        stale: false,
        version: this.deps.host.version(doc.path),
      };
      // An older notification of the document stays on screen (VS Code cannot close it), but the
      // new one is in charge: the older one's Compare no longer brings it back (#250, N2).
      const older = this.pending.get(doc.key);
      if (older) older.superseded = true;
      this.pending.set(doc.key, entry);
      return entry;
    });
    this.deps.log.info(
      `OpenCode changed ${String(entries.length)} files that have unsaved changes; notified`,
    );
    if (entries.length <= MAX_SINGLE_NOTIFICATIONS) {
      for (const entry of entries) this.shown(this.notifyOne(entry));
    } else {
      this.shown(this.notifyMany(entries));
    }
  }

  /** Whether a notification's document still has the unsaved changes it was about. */
  private live(entry: Pending): boolean {
    return !entry.stale && entry.superseded !== true && this.docs.get(entry.key)?.dirty === true;
  }

  private release(entry: Pending): void {
    if (this.pending.get(entry.key) === entry) this.pending.delete(entry.key);
  }

  private async notifyOne(entry: Pending): Promise<void> {
    const { t } = this.deps;
    const compare = t('Compare');
    const keep = t('Keep my version');
    const use = t('Use agent’s version');
    try {
      // Compare is no answer: the notification comes back until the user decides or closes it.
      for (;;) {
        const answer = await this.deps.host.warn(
          t('OpenCode changed {0}, which has unsaved changes.', entry.name),
          compare,
          keep,
          use,
        );
        if (this.disposed) return;
        if (answer === compare) {
          await this.deps.host.compare(entry.path);
          if (!this.live(entry)) return;
          continue;
        }
        if (answer === keep) this.keep([entry]);
        else if (answer === use) await this.useAgentVersion([entry], false);
        return;
      }
    } finally {
      this.release(entry);
    }
  }

  private async notifyMany(entries: Pending[]): Promise<void> {
    const { t } = this.deps;
    const compare = t('Compare');
    const keep = t('Keep my versions');
    const use = t('Use agent’s versions');
    let left = entries;
    const handedOver = new Set<Pending>();
    try {
      for (;;) {
        left = left.filter((entry) => this.live(entry));
        if (left.length === 0) return;
        if (left.length === 1 && left[0]) {
          handedOver.add(left[0]);
          await this.notifyOne(left[0]);
          return;
        }
        const answer = await this.deps.host.warn(
          t('OpenCode changed {0} files with unsaved changes.', left.length),
          compare,
          keep,
          use,
        );
        if (this.disposed) return;
        if (answer === compare) {
          const path = await this.deps.host.pick(
            left.map((entry) => ({
              label: entry.name,
              description: this.deps.host.relativePath(entry.path),
              path: entry.path,
            })),
            t('Select a file to compare with its version on disk'),
          );
          const chosen = left.find((entry) => entry.path === path);
          if (chosen) {
            // The file chosen gets its own notification after the comparison; the rest stay here.
            await this.deps.host.compare(chosen.path);
            left = left.filter((entry) => entry !== chosen);
            handedOver.add(chosen);
            if (this.live(chosen)) this.shown(this.notifyOne(chosen));
            else this.release(chosen);
          }
          continue;
        }
        if (answer === keep) {
          this.keep(left);
        } else if (answer === use) {
          const confirmed = await this.deps.host.confirm(
            t(
              'Use OpenCode’s version of {0} files? Your unsaved changes to them will be discarded.',
              left.length,
            ),
            use,
          );
          if (this.disposed) return;
          if (!confirmed) continue;
          await this.useAgentVersion(left, true);
        }
        return;
      }
    } finally {
      for (const entry of entries) if (!handedOver.has(entry)) this.release(entry);
    }
  }

  private keep(entries: readonly Pending[]): void {
    // Nothing to do: the mention is answered (`consumed`); the agent's next write warns again.
    const kept = entries.filter((entry) => this.live(entry)).length;
    this.deps.log.info(`Kept the user's version of ${String(kept)} files`);
  }

  /**
   * Loads the files from disk into their documents, one after the other (also across
   * notifications: each revert makes its document the active editor). Only documents that still
   * have the unsaved changes of the notification: one saved or closed since is left alone, one
   * with new unsaved changes after a save keeps them, one edited since is asked about once more
   * (review 1, major 3). A group stops at the first document that could not be reverted safely
   * (review 1, blocker 1).
   */
  private useAgentVersion(entries: readonly Pending[], group: boolean): Promise<void> {
    const run = this.reverting.then(() => this.revertAll(entries, group));
    this.reverting = run.catch(() => undefined);
    return run;
  }

  private async revertAll(entries: readonly Pending[], group: boolean): Promise<void> {
    const { t, host } = this.deps;
    let kept = 0;
    const todo: { entry: Pending; version: number | undefined }[] = [];
    for (const entry of entries) {
      const doc = this.docs.get(entry.key);
      // Closed, or saved or reverted since: nothing to load (minor 7).
      if (!doc?.dirty) continue;
      if (entry.stale) {
        kept++;
        host.info(
          t('{0} changed in the editor since; your unsaved changes were kept.', entry.name),
        );
        continue;
      }
      todo.push({ entry, version: host.version(entry.path) });
    }
    // Edited since the notification: those edits were not part of the choice.
    const edited = todo.filter(({ entry, version }) => version !== entry.version);
    if (edited.length > 0) {
      const confirmed = await host.confirm(
        group
          ? t(
              '{0} of these files changed in the editor since the warning. Discard all their unsaved changes too?',
              edited.length,
            )
          : t(
              '{0} changed in the editor since the warning. Discard all its unsaved changes?',
              edited[0]?.entry.name ?? '',
            ),
        group ? t('Use agent’s versions') : t('Use agent’s version'),
      );
      if (this.disposed) return;
      if (!confirmed) {
        kept += edited.length;
        if (group) {
          host.info(
            plural(
              edited.length,
              {
                one: t(
                  '{0} file changed in the editor since the warning; your unsaved changes to it were kept.',
                  edited.length,
                ),
                other: t(
                  '{0} files changed in the editor since the warning; your unsaved changes to them were kept.',
                  edited.length,
                ),
              },
              this.deps.language ?? 'en',
            ),
          );
        }
        const skip = new Set(edited);
        todo.splice(0, todo.length, ...todo.filter((item) => !skip.has(item)));
      }
    }
    let loaded = 0;
    let failed = 0;
    let lost = 0;
    for (const [index, { entry, version }] of todo.entries()) {
      if (this.disposed) return;
      if (!this.docs.get(entry.key)?.dirty) continue;
      let result: RevertResult;
      try {
        result = await host.revert(entry.path, version);
      } catch {
        result = { outcome: 'failed', others: [] };
      }
      if (this.disposed) return;
      const rest = todo.length - index - 1;
      let stop = false;
      if (result.others.length > 0) {
        lost += result.others.length;
        this.lost(result.others);
      }
      if (result.outcome === 'reverted') {
        loaded++;
      } else if (result.outcome === 'changed') {
        kept++;
        host.info(
          t('{0} changed in the editor since; your unsaved changes were kept.', entry.name),
        );
      } else if (result.outcome === 'notActive') {
        failed++;
        stop = true;
        host.info(
          rest > 0
            ? plural(
                rest,
                {
                  one: t(
                    'Could not show {0} as the active editor, so OpenCode’s version was not loaded; the other {1} file keeps your unsaved changes too.',
                    entry.name,
                    rest,
                  ),
                  other: t(
                    'Could not show {0} as the active editor, so OpenCode’s version was not loaded; the other {1} files keep your unsaved changes too.',
                    entry.name,
                    rest,
                  ),
                },
                this.deps.language ?? 'en',
              )
            : t(
                'Could not show {0} as the active editor, so OpenCode’s version was not loaded; your unsaved changes were kept.',
                entry.name,
              ),
        );
      } else {
        failed++;
        // The command ran and the document still has its changes: the next ones may hit the same
        // wrong target, so the group stops (#250, N3). When other documents lost theirs, the
        // message below names that. `failed` is "not open": the next documents are unaffected.
        const ranStillDirty = result.outcome === 'stillDirty';
        if (ranStillDirty && rest > 0 && result.others.length === 0) {
          stop = true;
          host.info(
            plural(
              rest,
              {
                one: t(
                  'Could not load OpenCode’s version of {0}; the other {1} file keeps your unsaved changes too.',
                  entry.name,
                  rest,
                ),
                other: t(
                  'Could not load OpenCode’s version of {0}; the other {1} files keep your unsaved changes too.',
                  entry.name,
                  rest,
                ),
              },
              this.deps.language ?? 'en',
            ),
          );
        } else {
          host.info(
            t(
              'Could not load OpenCode’s version of {0}; your unsaved changes were kept.',
              entry.name,
            ),
          );
        }
      }
      if (!stop && result.others.length > 0 && rest > 0) {
        stop = true;
        host.info(
          plural(
            rest,
            {
              one: t(
                'Stopped after {0}: other files lost their unsaved changes as well. The other {1} file keeps your unsaved changes.',
                entry.name,
                rest,
              ),
              other: t(
                'Stopped after {0}: other files lost their unsaved changes as well. The other {1} files keep your unsaved changes.',
                entry.name,
                rest,
              ),
            },
            this.deps.language ?? 'en',
          ),
        );
      }
      if (stop) {
        kept += rest;
        break;
      }
    }
    this.deps.log.info(
      `Loaded OpenCode's version of ${String(loaded)} files (${String(kept)} kept, ${String(failed)} failed, ${String(lost)} other files lost their unsaved changes)`,
    );
  }

  /** Other documents lost their unsaved changes with a revert: named, with the way back. */
  private lost(paths: readonly string[]): void {
    const { t, host } = this.deps;
    const names = paths.map((path) => basename(path));
    const message =
      names.length === 1
        ? t(
            '{0} lost its unsaved changes too; Undo in its editor brings them back.',
            names[0] ?? '',
          )
        : t(
            '{0} other files lost their unsaved changes too ({1}); Undo in their editors brings them back.',
            names.length,
            [...names.slice(0, MAX_NAMED), ...(names.length > MAX_NAMED ? ['…'] : [])].join(', '),
          );
    this.shown(Promise.resolve(host.warn(message)).then(() => undefined));
  }

  // The watch set of OpenCode

  private scheduleWatchSync(force = false): void {
    if (this.disposed) return;
    if (force) this.syncAgain = { force: true };
    if (this.watchTimer !== undefined) return;
    this.watchTimer = this.timers.set(() => {
      this.watchTimer = undefined;
      void this.track(this.syncWatches());
    }, WATCH_SYNC_MS);
  }

  /** The open documents whose files a session changed, inside a workspace folder, at most `maxWatched`. */
  private desiredWatches(): Doc[] {
    const docs = [...this.docs.values()].filter(
      (doc) => doc.inside === true && doc.realKey !== undefined && this.agentFiles.has(doc.realKey),
    );
    docs.sort((a, b) =>
      a.dirty !== b.dirty
        ? a.dirty
          ? -1
          : 1
        : (a.realKey ?? '') < (b.realKey ?? '')
          ? -1
          : (a.realKey ?? '') > (b.realKey ?? '')
            ? 1
            : 0,
    );
    return docs.slice(0, this.maxWatched);
  }

  private async syncWatches(): Promise<void> {
    if (this.syncing) {
      this.syncAgain ??= { force: false };
      return;
    }
    const force = this.syncAgain?.force ?? false;
    this.syncAgain = undefined;
    const client = this.deps.client();
    // Not connected: the next change tries again.
    if (!client || this.disposed) {
      if (force) this.syncAgain = { force: true };
      return;
    }
    this.syncing = true;
    let failed = 0;
    try {
      const directory = this.deps.rootFolder();
      const root = await this.deps.host.realpath(directory);
      const desired = new Map<string, { directory: string; path: string }>();
      if (root !== undefined) {
        for (const doc of this.desiredWatches()) {
          if (doc.real === undefined || doc.realKey === undefined) continue;
          // `path` is relative to the location; a file outside it is left to the FileSystemWatcher.
          const path = relative(root, doc.real);
          if (path === '' || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
            continue;
          }
          desired.set(doc.realKey, { directory, path: path.split(sep).join('/') });
        }
      }
      for (const [key, watch] of [...this.watched]) {
        const want = desired.get(key);
        if (want && want.directory === watch.directory && want.path === watch.path) continue;
        this.watched.delete(key);
        await client.unwatchFile(watch.directory, watch.path).catch(() => {
          failed++;
        });
        if (this.disposed) return;
      }
      for (const [key, watch] of desired) {
        if (this.watched.has(key) && !force) continue;
        try {
          await client.watchFile(watch.directory, watch.path);
          // Gone meanwhile: the watch would stay for 24 hours (review 1, minor 6).
          if (this.disposed) {
            void client.unwatchFile(watch.directory, watch.path).catch(() => undefined);
            return;
          }
          this.watched.set(key, watch);
        } catch {
          failed++;
        }
      }
      this.deps.log.debug(
        `Files OpenCode watches for open editors: ${String(this.watched.size)}${failed > 0 ? ` (${String(failed)} calls failed)` : ''}`,
      );
    } finally {
      this.syncing = false;
      // Set by changes while this one ran.
      const again = this.syncAgain as { force: boolean } | undefined;
      if (again && !this.disposed) {
        this.syncAgain = undefined;
        this.scheduleWatchSync(again.force);
      }
    }
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.work.add(promise);
    const done = () => this.work.delete(promise);
    promise.then(done, (error: unknown) => {
      done();
      this.deps.log.debug(
        `The guard of open editors failed: ${error instanceof Error ? error.name : 'error'}`,
      );
    });
    return promise;
  }

  /** A notification runs until the user answers or closes it: not part of `settled`. */
  private shown(notification: Promise<void>): void {
    notification.catch((error: unknown) => {
      this.deps.log.debug(
        `A notification of open editors failed: ${error instanceof Error ? error.name : 'error'}`,
      );
    });
  }
}

/**
 * The real path of `file` (relative to the Git root `root`, as OpenCode names it), if it stays
 * inside the root; undefined for an absolute path or one that leaves it.
 */
export function inside(root: string, file: string): string | undefined {
  if (file === '' || isAbsolute(file)) return undefined;
  const path = normalize(join(root, file));
  const rel = relative(root, path);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return path;
}

/**
 * The nearest folder from `directory` up that has a `.git` entry (a folder, or a file in a
 * worktree or submodule); undefined if none has.
 */
export async function findGitRoot(
  directory: string,
  exists: (path: string) => Promise<boolean>,
  dirname: (path: string) => string,
): Promise<string | undefined> {
  for (let current = directory; ;) {
    if (await exists(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}
