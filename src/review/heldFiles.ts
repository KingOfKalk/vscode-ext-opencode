// The files of held edits (review mode "per change", SPEC-CHG-08, SPEC-CHG-09; #358): the hold note
// and the data-loss guard of the review cards.
//
// - The hold note (FR-CHG-07): a held file with unsaved changes in an editor: "This file has unsaved
//   changes in the editor." on its row of the card.
// - The data-loss guard (`probes-per-change` P2): `once` writes the content OpenCode computed when the
//   call asked, over any change the user made while the request was held, whether or not the edit's
//   `oldString` is still there. Over-warn, never under-warn:
//   - changed: (a) its text differs from the text it had when this window first saw the request,
//     (b) the request's patch no longer applies to it, or (c) it had unsaved changes since then,
//     saved or not. Once changed, it stays changed while the request is pending.
//   - unknown (it cannot be checked): no path to read (no session folder for a relative path), a
//     file outside every workspace folder or behind a link (`read`, files.ts), one that cannot be
//     read or is too large, a read that fails, and a file without a first read to compare with (a
//     request first seen after a reload, or checked before its first read finished). The files
//     after the first `MAX_TRACKED_FILES` of a request are not read (`untracked`).
//   Accept of a card with a changed or unknown file asks first, for exactly those files; the broker
//   reads them again right before the reply (`check`) and refuses `once` unless every changed or
//   unknown file was among those the user confirmed. A change in the moment between that read and
//   OpenCode's write is not caught (OpenCode cannot compare and swap).
// - Each request's files are read when it is first seen, then again on `refresh` (the host calls it
//   with the files a save, an edit or a file event touched), one refresh at a time,
//   `READS_AT_ONCE` files at a time. A request that is no longer pending is forgotten.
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
  /** Files the guard cannot check (not changed as far as it knows). */
  unknown: readonly number[];
  /** Files after the first `MAX_TRACKED_FILES`: not read, so not checked either. */
  untracked: number;
}

/** What the fresh read before `once` found (`HeldFiles.check`). */
export interface GuardResult {
  /** The files that changed or cannot be checked: Accept needs the user's confirmation of each. */
  risky: readonly number[];
  /** Files after the first `MAX_TRACKED_FILES`, not read. */
  untracked: number;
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
  /** Sticky: once set, it stays. */
  changed: boolean;
  unknown: boolean;
}

/** What one read of a file found. */
interface Reading {
  unsaved: boolean;
  changed: boolean;
  unknown: boolean;
  /** The hash of a first read without unsaved changes (the baseline). */
  first?: string;
}

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');

/** The parsed patch of one file, if it parses as exactly one file with hunks. */
function parsedOf(patch: string): FilePatch | undefined {
  if (patch === '') return undefined;
  const parsed = parsePatch(patch);
  if (!parsed.ok || parsed.value.length !== 1) return undefined;
  return parsed.value[0];
}

const keyOf = (state: HeldFilesState | undefined) =>
  state === undefined
    ? ''
    : [state.unsaved, state.changed, state.unknown]
        .map((list) => list.join(','))
        .concat(String(state.untracked))
        .join(';');

export class HeldFiles {
  private readonly tracked = new Map<string, Tracked[]>();
  /** Files past `MAX_TRACKED_FILES`, per tracked request. */
  private readonly untracked = new Map<string, number>();
  /** Requests whose first read is on its way. */
  private readonly reading = new Set<string>();
  private readonly listeners = new Set<(requestIDs: readonly string[]) => void>();
  private readonly subscription: { dispose(): void };
  private disposed = false;
  /** The refresh under way; one at a time. */
  private refreshing: Promise<void> | undefined;
  /** Files to read again once the refresh under way is done; `all`: every tracked file. */
  private again: Set<string> | 'all' | undefined;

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

  /** The absolute paths of the tracked files (the host maps file events to them). */
  watches(file: string): boolean {
    for (const files of this.tracked.values()) {
      if (files.some((one) => one.file === file)) return true;
    }
    return false;
  }

  /** What the card says of the request's files; undefined until they were read once. */
  state(requestID: string): HeldFilesState | undefined {
    const files = this.tracked.get(requestID);
    if (!files) return undefined;
    const unsaved: number[] = [];
    const changed: number[] = [];
    const unknown: number[] = [];
    files.forEach((file, index) => {
      if (file.unsaved) unsaved.push(index);
      if (file.changed) changed.push(index);
      else if (file.unknown) unknown.push(index);
    });
    return { unsaved, changed, unknown, untracked: this.untracked.get(requestID) ?? 0 };
  }

  /**
   * Reads every file of a held request again, now, and says which changed since the agent proposed
   * the edit or cannot be checked (the data-loss guard before `once`). The answer comes from this
   * read and what was found changed before, never from a read under way elsewhere. A request this
   * window has not read yet has nothing to compare with: its files cannot be checked.
   */
  async check(request: PermissionRequest): Promise<GuardResult> {
    let files = this.tracked.get(request.id);
    if (!files) {
      files = this.filesOf(request);
      this.tracked.set(request.id, files);
    }
    const before = keyOf(this.state(request.id));
    const readings = await this.readAll(files, false);
    const risky: number[] = [];
    files.forEach((file, index) => {
      const reading = readings[index];
      if (reading !== undefined) this.merge(file, reading);
      if (file.changed || reading?.changed === true || reading?.unknown !== false) {
        risky.push(index);
      }
    });
    if (keyOf(this.state(request.id)) !== before) this.fire([request.id]);
    return { risky, untracked: this.untracked.get(request.id) ?? 0 };
  }

  /**
   * Reads the tracked files again (a save, an unsaved state, a watcher event): `files`, their
   * absolute paths, or all of them. One refresh at a time: a call meanwhile is done right after.
   */
  refresh(files?: Iterable<string>): Promise<void> {
    const wanted: Set<string> | 'all' = files === undefined ? 'all' : new Set(files);
    if (this.refreshing) {
      if (wanted === 'all' || this.again === 'all') this.again = 'all';
      else this.again = new Set([...(this.again ?? []), ...wanted]);
      return this.refreshing;
    }
    const run = async (only: Set<string> | 'all'): Promise<void> => {
      let next: Set<string> | 'all' | undefined = only;
      while (next !== undefined && !this.disposed) {
        this.again = undefined;
        await this.readTracked(next);
        next = this.again;
      }
    };
    this.refreshing = run(wanted).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async readTracked(only: Set<string> | 'all'): Promise<void> {
    const changed: string[] = [];
    for (const [id, files] of [...this.tracked]) {
      const some = only === 'all' ? files : files.filter((file) => only.has(file.file ?? ''));
      if (some.length === 0) continue;
      const before = keyOf(this.state(id));
      const readings = await this.readAll(some, false);
      some.forEach((file, index) => {
        const reading = readings[index];
        if (reading !== undefined) this.merge(file, reading);
      });
      if (keyOf(this.state(id)) !== before) changed.push(id);
    }
    if (changed.length > 0) this.fire(changed);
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
      void this.readAll(files, true).then((readings) => {
        this.reading.delete(request.id);
        if (this.disposed || !this.deps.store.permissions().some((one) => one.id === request.id)) {
          return;
        }
        files.forEach((file, index) => {
          const reading = readings[index];
          if (reading !== undefined) this.merge(file, reading);
        });
        // A `check` meanwhile found what it found: kept (changed stays changed).
        const checked = this.tracked.get(request.id);
        checked?.forEach((file, index) => {
          const own = files[index];
          if (own && file.changed) own.changed = true;
        });
        this.tracked.set(request.id, files);
        this.deps.log.debug(
          `Watching ${String(files.length)} files of held edit request ${request.id}`,
        );
        this.fire([request.id]);
      });
    }
    for (const id of [...this.tracked.keys()]) {
      if (!pending.has(id)) {
        this.tracked.delete(id);
        this.untracked.delete(id);
      }
    }
  }

  private filesOf(request: PermissionRequest): Tracked[] {
    const directory = this.deps.store.session(request.sessionID)?.directory;
    const all = heldFilesOf(request, directory) ?? [];
    this.untracked.set(request.id, Math.max(0, all.length - MAX_TRACKED_FILES));
    return all.slice(0, MAX_TRACKED_FILES).map((file) => ({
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
      unknown: false,
    }));
  }

  /** Reads `files`, `READS_AT_ONCE` at a time; `first`: the first read of the request. */
  private async readAll(files: readonly Tracked[], first: boolean): Promise<Reading[]> {
    const readings: Reading[] = [];
    for (let at = 0; at < files.length; at += READS_AT_ONCE) {
      const some = await Promise.all(
        files.slice(at, at + READS_AT_ONCE).map((file) => this.read(file, first)),
      );
      readings.push(...some);
    }
    return readings;
  }

  /** One read of a file, compared with what was known of it; changes nothing. */
  private async read(tracked: Tracked, first: boolean): Promise<Reading> {
    const unknown: Reading = { unsaved: false, changed: false, unknown: true };
    if (tracked.file === undefined) return unknown;
    let now: FileNow;
    try {
      now = await this.deps.read(tracked.file);
    } catch {
      return unknown;
    }
    // Outside the workspace folders, behind a link, too large, not readable.
    if (now.state === 'unreadable' || now.state === 'link') return unknown;
    const text = now.state === 'missing' ? undefined : now.text;
    const dirty = now.state === 'text' && now.dirty;
    const hash = text === undefined ? 'missing' : hashOf(text);
    // Unsaved changes when first seen: what is on disk is not known, so it counts as changed.
    const baseline = first ? (dirty ? undefined : hash) : tracked.first;
    const applies =
      tracked.patch === undefined
        ? true
        : forwardApply(text ?? '', tracked.patch).status === 'applied';
    const reading: Reading = {
      unsaved: dirty,
      changed:
        dirty || tracked.everDirty || !applies || (baseline !== undefined && baseline !== hash),
      unknown: baseline === undefined,
    };
    if (first && !dirty) reading.first = hash;
    return reading;
  }

  /** What a read found, into what is known: a change stays, unsaved changes are remembered. */
  private merge(tracked: Tracked, reading: Reading): void {
    if (reading.first !== undefined && tracked.first === undefined) tracked.first = reading.first;
    if (reading.unsaved) tracked.everDirty = true;
    tracked.unsaved = reading.unsaved;
    if (reading.changed) tracked.changed = true;
    tracked.unknown = reading.unknown;
  }

  private fire(requestIDs: readonly string[]): void {
    for (const listener of [...this.listeners]) listener(requestIDs);
  }
}
