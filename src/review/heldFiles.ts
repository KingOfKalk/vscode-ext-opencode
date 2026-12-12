// The files of held edits (review mode "per change", SPEC-CHG-08, SPEC-CHG-09; #358): the hold note
// and the data-loss guard of the review cards.
//
// - The hold note (FR-CHG-07): a held file with unsaved changes in an editor: "This file has unsaved
//   changes in the editor." on its row of the card.
// - The data-loss guard (`probes-per-change` P2): `once` writes the content OpenCode computed when the
//   call asked, over any change the user made while the request was held, whether or not the edit's
//   `oldString` is still there. So a file counts as changed since the agent proposed the edit when
//   (a) its text differs from the text it had when this window first saw the request, (b) the
//   request's patch no longer applies to it (also a change made before this window saw it), or
//   (c) it had unsaved changes since then, saved or not (over-warn, never under-warn). Accept of a
//   card with a changed file asks first, and the broker refuses `once` without that confirmation;
//   the check runs again, fresh, right before the reply (`check`).
// - Only files in a workspace folder by real path are read (`read`, files.ts): one outside, or
//   behind a link out of one, cannot be watched and counts as neither.
// - Each request's files are read when it is first seen, then again on `refresh` (the host calls it
//   on a save, an unsaved state that changes, a file watcher event), at most `MAX_TRACKED_FILES` per
//   request and `READS_AT_ONCE` at a time. A request that is no longer pending is forgotten.
// Logs name request IDs and counts, never a path. No VS Code API here (the host passes `read`).
import { createHash } from 'node:crypto';
import * as nodePath from 'node:path';
import type { PermissionRequest } from '../store/model';
import type { FileNow } from './files';
import { forwardApply, parsePatch, type FilePatch } from './patch';
import { heldFilesOf } from '../permissions/held';

/** The files of one request that are read and watched; a `patch` of more is checked up to here. */
export const MAX_TRACKED_FILES = 1000;
/** Files read at once. */
export const READS_AT_ONCE = 8;

/** What the card says of a held request's files: their indexes in the request's `metadata.files`. */
export interface HeldFilesState {
  /** Files an editor has unsaved changes to now. */
  unsaved: readonly number[];
  /** Files that changed since the agent proposed the edit (the data-loss guard). */
  changed: readonly number[];
}

export interface HeldFilesDeps {
  store: {
    permissions(): readonly PermissionRequest[];
    session(id: string): { directory?: string } | undefined;
    onDidChange(listener: () => void): { dispose(): void };
  };
  /** Whether a request is held for review (`PerChangeRules.held`). */
  held(request: PermissionRequest): boolean;
  /** A file by its absolute path, as the user sees it (an editor's unsaved text wins). */
  read(file: string): Promise<FileNow>;
  log: { debug(message: string): void };
}

/** One file of a tracked request. */
interface Tracked {
  /** Its absolute path; undefined: no path to read. */
  file: string | undefined;
  /** The patch, parsed once; undefined: it does not parse (only the text is compared). */
  patch: FilePatch | undefined;
  /** The text's hash when the request was first seen; `missing`: no file; undefined: not known. */
  first: string | undefined;
  /** It had unsaved changes since the request was first seen. */
  everDirty: boolean;
  unsaved: boolean;
  changed: boolean;
}

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');

/** The parsed patch of one file, if it parses as exactly one file with hunks. */
function parsedOf(patch: string): FilePatch | undefined {
  if (patch === '') return undefined;
  const parsed = parsePatch(patch);
  if (!parsed.ok || parsed.value.length !== 1) return undefined;
  return parsed.value[0];
}

export class HeldFiles {
  private readonly tracked = new Map<string, Tracked[]>();
  /** Requests whose first read is on its way. */
  private readonly reading = new Set<string>();
  private readonly listeners = new Set<(requestIDs: readonly string[]) => void>();
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: HeldFilesDeps) {
    this.subscription = deps.store.onDidChange(() => this.sync());
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.listeners.clear();
    this.tracked.clear();
  }

  /** Called with the requests whose state changed. */
  onDidChange(listener: (requestIDs: readonly string[]) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** What the card says of the request's files; undefined until they were read once. */
  state(requestID: string): HeldFilesState | undefined {
    const files = this.tracked.get(requestID);
    if (!files) return undefined;
    const unsaved: number[] = [];
    const changed: number[] = [];
    files.forEach((file, index) => {
      if (file.unsaved) unsaved.push(index);
      if (file.changed) changed.push(index);
    });
    return { unsaved, changed };
  }

  /**
   * Reads every file of a held request again, now, and says how many changed since the agent
   * proposed the edit or have unsaved changes (the data-loss guard before `once`). A request this
   * window has not seen yet is read for the first time: only its patch can tell then.
   */
  async check(request: PermissionRequest): Promise<number> {
    let files = this.tracked.get(request.id);
    if (!files) {
      files = this.filesOf(request);
      this.tracked.set(request.id, files);
    }
    await this.readAll(files);
    this.fire([request.id]);
    return files.filter((file) => file.changed || file.unsaved).length;
  }

  /** Reads the files of every tracked request again (a save, an unsaved state, a watcher event). */
  async refresh(): Promise<void> {
    const ids = [...this.tracked.keys()];
    for (const id of ids) {
      const files = this.tracked.get(id);
      if (files) await this.readAll(files);
    }
    if (ids.length > 0) this.fire(ids);
  }

  /** The held requests now: new ones are read, those no longer pending are forgotten. */
  private sync(): void {
    if (this.disposed) return;
    const pending = new Set<string>();
    for (const request of this.deps.store.permissions()) {
      if (!this.deps.held(request)) continue;
      pending.add(request.id);
      if (this.tracked.has(request.id) || this.reading.has(request.id)) continue;
      this.reading.add(request.id);
      const files = this.filesOf(request);
      void this.readAll(files, true).then(() => {
        this.reading.delete(request.id);
        if (this.disposed || !this.deps.store.permissions().some((one) => one.id === request.id)) {
          return;
        }
        this.tracked.set(request.id, files);
        this.deps.log.debug(
          `Watching ${String(files.length)} files of held edit request ${request.id}`,
        );
        this.fire([request.id]);
      });
    }
    for (const id of [...this.tracked.keys()]) if (!pending.has(id)) this.tracked.delete(id);
  }

  private filesOf(request: PermissionRequest): Tracked[] {
    const directory = this.deps.store.session(request.sessionID)?.directory;
    return (heldFilesOf(request) ?? []).slice(0, MAX_TRACKED_FILES).map((file) => ({
      file:
        file.path === ''
          ? undefined
          : nodePath.isAbsolute(file.path)
            ? file.path
            : directory === undefined
              ? undefined
              : nodePath.resolve(directory, file.path),
      patch: parsedOf(file.patch),
      first: undefined,
      everDirty: false,
      unsaved: false,
      changed: false,
    }));
  }

  /** Reads `files`, `READS_AT_ONCE` at a time; `first`: the first read of the request. */
  private async readAll(files: Tracked[], first = false): Promise<void> {
    for (let at = 0; at < files.length; at += READS_AT_ONCE) {
      await Promise.all(files.slice(at, at + READS_AT_ONCE).map((file) => this.read(file, first)));
    }
  }

  private async read(tracked: Tracked, first: boolean): Promise<void> {
    if (tracked.file === undefined) return;
    let now: FileNow;
    try {
      now = await this.deps.read(tracked.file);
    } catch {
      now = { state: 'unreadable' };
    }
    if (now.state === 'unreadable' || now.state === 'link') {
      // Not watched: a file outside the workspace folders, behind a link, too large.
      tracked.unsaved = false;
      tracked.changed = false;
      return;
    }
    const text = now.state === 'missing' ? undefined : now.text;
    const dirty = now.state === 'text' && now.dirty;
    const hash = text === undefined ? 'missing' : hashOf(text);
    if (first) {
      // Unsaved changes when first seen: what is on disk is not known, so a later clean state counts.
      if (dirty) tracked.everDirty = true;
      else tracked.first = hash;
    }
    if (dirty) tracked.everDirty = true;
    tracked.unsaved = dirty;
    const applies =
      tracked.patch === undefined
        ? true
        : forwardApply(text ?? '', tracked.patch).status === 'applied';
    tracked.changed =
      dirty ||
      tracked.everDirty ||
      !applies ||
      (tracked.first !== undefined && tracked.first !== hash);
  }

  private fire(requestIDs: readonly string[]): void {
    for (const listener of [...this.listeners]) listener(requestIDs);
  }
}
