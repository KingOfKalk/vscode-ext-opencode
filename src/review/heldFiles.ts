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
//   - a move of `patch` (P1: one entry under the new path, its patch headed by the old path): the
//     old path is the file the patch applies to and Accept deletes, so it carries (a) to (c); the
//     new path must stay as it was first seen (no file, or the same text). Either changed: changed.
//   - unknown (it cannot be checked): no path to read (no session folder for a relative path), a
//     file outside every workspace folder or behind a link (`read`, files.ts), one that cannot be
//     read or is too large, a read that fails, and a file without a first read to compare with: all
//     files of a request that was not read from its ask. That is a request the store first learned
//     from a snapshot or a resync (after a reload or a reconnect), from an event that waited for
//     one or for a history load, or one this guard first saw before it was held (a pending edit
//     that a switch to "per change" held later, a child whose inherited mode came after its ask):
//     the user may have changed a file since the ask. Also those of a request checked before its
//     first read finished. A request read live and held from the start keeps its first text across
//     a reconnect, and across a moment in which it is not held; it is forgotten only when it leaves
//     the store. The files after the first `MAX_TRACKED_FILES` of a request are not read
//     (`untracked`).
//   - lossy: its text holds U+FFFD (a file that is not UTF-8, read as UTF-8): OpenCode writes the
//     whole file back as UTF-8, so bytes the card never showed are replaced. Sticky as changed.
//   Accept of a card with a changed, unknown or lossy file asks first, for exactly those files; the
//   broker reads them again right before the reply (`check`) and refuses `once` unless every one
//   was among those the user confirmed. A change in the moment between that read and OpenCode's
//   write is not caught (OpenCode cannot compare and swap).
// - Each request's files are read when it is first seen, then again on `refresh` (the host calls it
//   with the files a save, an edit or a file event touched), one refresh at a time,
//   `READS_AT_ONCE` files at a time. The first read of a request is one round of `READS_AT_ONCE`
//   files after another (a `patch` of 1,000 files: 125 rounds), so the window in which a change of
//   the user's could end up in a baseline lasts until its last round has finished, not one read.
//   The host tells the guard of every event at once (`notice`) and the guard follows the files of
//   a request whose first read runs: an event naming a file before its own first read has finished
//   (not started yet, or under way) makes it changed, whatever that read found; one after it is
//   read again once the whole first read is done and compared with the baseline, as any later
//   one. A request that is no longer pending is forgotten. Files are
//   matched by `heldKey` (normalised; on Windows and macOS without case), in the workspace's
//   spelling (`place`: a path under the real path of a linked workspace folder is named under the
//   folder).
// - Open diff serves the proposed side only for a file this guard vouches for on the text it is
//   built from (`vouch`).
// Logs name request IDs and counts, never a path. No VS Code API here (the host passes `read`).
import { createHash } from 'node:crypto';
import * as nodePath from 'node:path';
import type { PermissionRequest } from '../store/model';
import { isInside } from '../chat/files';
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
  /** Files whose text is not UTF-8 (U+FFFD): Accept replaces bytes the card cannot show. */
  lossy: readonly number[];
  /** Files after the first `MAX_TRACKED_FILES`: not read, so not checked either. */
  untracked: number;
}

/** What the fresh read before `once` found (`HeldFiles.check`). */
export interface GuardResult {
  /** The files that changed, cannot be checked or are lossy: each needs the user's confirmation. */
  risky: readonly number[];
  /** Of those, the files that changed. */
  changed: readonly number[];
  /** Of those, the files whose text is not UTF-8. */
  lossy: readonly number[];
  /** Files after the first `MAX_TRACKED_FILES`, not read. */
  untracked: number;
}

export interface HeldFilesDeps {
  store: {
    permissions(): readonly PermissionRequest[];
    session(id: string): { directory?: string } | undefined;
    /**
     * Whether the store learned the pending request from a live `permission.asked` as it happened
     * (not from a snapshot or resync, not from an event that waited for one). It says nothing of
     * when this guard first read the request: the guard takes a baseline only for a request that
     * is live and was held from the first time it saw it.
     */
    permissionLive(id: string): boolean;
    onDidChange(listener: () => void): { dispose(): void };
  };
  /** Whether a request is held for review (`PerChangeRules.held`). */
  held(request: PermissionRequest): boolean;
  /** A file by its absolute path, as the user sees it (an editor's unsaved text wins). */
  read(file: string): Promise<FileNow>;
  /** An absolute path in the workspace's spelling (a linked folder by its name); default: as is. */
  place?(file: string): string;
  /** The platform whose paths these are (tests); default `process.platform`. */
  platform?: NodeJS.Platform;
  log: { debug(message: string): void };
}

/** The path functions of a platform. */
const pathsOf = (platform: NodeJS.Platform) =>
  platform === 'win32' ? nodePath.win32 : nodePath.posix;

/**
 * How a tracked file is matched with a file event: normalised, on Windows and macOS (volumes
 * without case by default) without case; on a macOS volume with case it matches more files than
 * it should, which only reads one more file again.
 */
export function heldKey(file: string, platform: NodeJS.Platform = process.platform): string {
  const normal = pathsOf(platform).normalize(file);
  return platform === 'win32' || platform === 'darwin' ? normal.toLowerCase() : normal;
}

/** The absolute path of a held file's path (relative to the session's folder); undefined: none. */
export function heldPathOf(
  path: string,
  directory: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const paths = pathsOf(platform);
  if (path === '') return undefined;
  if (paths.isAbsolute(path)) return paths.normalize(path);
  return directory === undefined ? undefined : paths.resolve(directory, path);
}

/** A workspace folder: its path as opened, and its real path (they differ for a linked folder). */
export interface HeldFolder {
  named: string;
  real: string;
}

/**
 * A held file in the workspace's spelling (`HeldFilesDeps.place`): a file under a folder's real
 * path (not under its named path) is named under the folder; any other file stays as it is.
 */
export function placeHeld(
  folders: readonly HeldFolder[],
  file: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = pathsOf(platform);
  for (const { named, real } of folders) {
    if (paths.relative(named, file) === '' || isInside(paths, named, file)) return file;
    if (isInside(paths, real, file)) return paths.join(named, paths.relative(real, file));
  }
  return file;
}

/** One path of a tracked file. */
interface Side {
  /** Its absolute path; undefined: no path to read. */
  file: string | undefined;
  /** `heldKey` of the path. */
  key: string;
  /** The text's hash when the request was first seen; `missing`: no file; undefined: not known. */
  first: string | undefined;
  /** It had unsaved changes since the request was first seen. */
  everDirty: boolean;
}

/** One file of a tracked request. */
interface Tracked {
  /** The file the patch applies to: for a move, its old path (Accept deletes it). */
  source: Side;
  /** A move: the new path, which must stay as it was first seen. */
  target?: Side;
  /** The patch, parsed once; undefined: it does not parse (only the text is compared). */
  patch: FilePatch | undefined;
  unsaved: boolean;
  /** Sticky: once set, it stays. */
  changed: boolean;
  unknown: boolean;
  /** Sticky. */
  lossy: boolean;
  /** The first read of this file has finished (both paths of a move). */
  firstDone: boolean;
  /** An event named it before its first read finished: its baseline may hold the user's change. */
  disturbed: boolean;
  /** An event named it after its first read finished, while the request's first read went on. */
  touchedLate: boolean;
}

/** What one read of one path found. */
interface SideReading {
  dirty: boolean;
  changed: boolean;
  unknown: boolean;
  lossy: boolean;
  /** The hash of a first read without unsaved changes (the baseline). */
  first?: string;
}

/**
 * Which read of a request this is: `first` (a request read live: the text it takes is the
 * baseline), `late` (a request first listed by a snapshot or resync: no baseline, ever) or `later`
 * (compared with the baseline, if any).
 */
type ReadMode = 'first' | 'late' | 'later';

/** What one read of a file found: its source, then its target. */
type Reading = SideReading[];

const UNKNOWN: SideReading = { dirty: false, changed: false, unknown: true, lossy: false };

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');

/** The parsed patch of one file, if it parses as exactly one file. */
function parsedOf(patch: string): FilePatch | undefined {
  if (patch === '') return undefined;
  const parsed = parsePatch(patch);
  if (!parsed.ok || parsed.value.length !== 1) return undefined;
  return parsed.value[0];
}

const keyOf = (state: HeldFilesState | undefined) =>
  state === undefined
    ? ''
    : [state.unsaved, state.changed, state.unknown, state.lossy]
        .map((list) => list.join(','))
        .concat(String(state.untracked))
        .join(';');

const any = (reading: Reading, flag: 'dirty' | 'changed' | 'unknown' | 'lossy') =>
  reading.some((side) => side[flag]);

export class HeldFiles {
  private readonly tracked = new Map<string, Tracked[]>();
  /** Files past `MAX_TRACKED_FILES`, per tracked request. */
  private readonly untracked = new Map<string, number>();
  /** Requests whose first read is on its way, with the files it reads. */
  private readonly reading = new Map<string, Tracked[]>();
  /**
   * Every pending request of the store this guard has seen, held or not, until it leaves the store:
   * the first read of a request is a baseline only if it is also the first time it was seen.
   */
  private readonly seen = new Set<string>();
  private readonly listeners = new Set<(requestIDs: readonly string[]) => void>();
  private readonly subscription: { dispose(): void };
  private readonly platform: NodeJS.Platform;
  private disposed = false;
  /** The refresh under way; one at a time. */
  private refreshing: Promise<void> | undefined;
  /** Files (`heldKey`) to read again once the refresh under way is done; `all`: every one. */
  private again: Set<string> | 'all' | undefined;

  constructor(private readonly deps: HeldFilesDeps) {
    this.platform = deps.platform ?? process.platform;
    // Requests already pending were not seen from their ask: they are read without a baseline.
    for (const request of deps.store.permissions()) this.seen.add(request.id);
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

  /** `heldKey` of a file in the workspace's spelling. */
  private keyOf(file: string): string {
    return heldKey(this.deps.place?.(file) ?? file, this.platform);
  }

  /**
   * Whether a file (an absolute path, as an event names it) is one of the tracked files, or one of
   * the files of a request whose first read is still running.
   */
  watches(file: string): boolean {
    const key = this.keyOf(file);
    for (const files of [...this.tracked.values(), ...this.reading.values()]) {
      if (files.some((one) => one.source.key === key || one.target?.key === key)) return true;
    }
    return false;
  }

  /**
   * An event (a save, an editor change, a file-system change) names `file`, now. The host calls it
   * at the moment of the event, not after the delay it gathers events for before `refresh`: what
   * counts is whether the event came before the file's own first read finished. Such a file of a
   * request whose first read runs is changed (its baseline may hold the change); one whose own
   * first read has finished is read again once the request's first read is done.
   */
  notice(file: string): void {
    if (this.reading.size === 0) return;
    const key = this.keyOf(file);
    for (const files of this.reading.values()) {
      for (const one of files) {
        if (one.source.key !== key && one.target?.key !== key) continue;
        if (one.firstDone) one.touchedLate = true;
        else one.disturbed = true;
      }
    }
  }

  /** What the card says of the request's files; undefined until they were read once. */
  state(requestID: string): HeldFilesState | undefined {
    const files = this.tracked.get(requestID);
    if (!files) return undefined;
    const unsaved: number[] = [];
    const changed: number[] = [];
    const unknown: number[] = [];
    const lossy: number[] = [];
    files.forEach((file, index) => {
      if (file.unsaved) unsaved.push(index);
      if (file.changed) changed.push(index);
      else if (file.unknown) unknown.push(index);
      if (file.lossy) lossy.push(index);
    });
    return { unsaved, changed, unknown, lossy, untracked: this.untracked.get(requestID) ?? 0 };
  }

  /**
   * Reads every file of a held request again, now, and says which changed since the agent proposed
   * the edit, cannot be checked or are lossy (the data-loss guard before `once`). The answer comes
   * from this read and what was found before, never from a read under way elsewhere. A request
   * this window has not read yet has nothing to compare with: its files cannot be checked.
   */
  async check(request: PermissionRequest): Promise<GuardResult> {
    let files = this.tracked.get(request.id);
    if (!files) {
      files = this.filesOf(request);
      this.tracked.set(request.id, files);
    }
    const before = keyOf(this.state(request.id));
    const readings = await this.readAll(files, 'later');
    const risky: number[] = [];
    const changed: number[] = [];
    const lossy: number[] = [];
    files.forEach((file, index) => {
      const reading = readings[index];
      if (reading !== undefined) this.merge(file, reading);
      const found = reading ?? [UNKNOWN];
      const isChanged = file.changed || any(found, 'changed');
      const isLossy = file.lossy || any(found, 'lossy');
      if (isChanged) changed.push(index);
      if (isLossy) lossy.push(index);
      if (isChanged || isLossy || any(found, 'unknown')) risky.push(index);
    });
    if (keyOf(this.state(request.id)) !== before) this.fire([request.id]);
    return { risky, changed, lossy, untracked: this.untracked.get(request.id) ?? 0 };
  }

  /**
   * Whether the proposed side of file `index` built from `now` (its patch's file as just read) is
   * what Accept writes: the file is tracked, not changed, unknown or lossy, `now` is the text first
   * seen, without unsaved changes, and a move's new path is still as it was (read again here).
   */
  async vouch(requestID: string, index: number, now: FileNow): Promise<boolean> {
    const tracked = this.tracked.get(requestID)?.[index];
    if (!tracked || tracked.changed || tracked.unknown || tracked.lossy || tracked.unsaved) {
      return false;
    }
    const source = this.judge(tracked.source, now, 'later', tracked.patch);
    if (source.dirty || source.changed || source.unknown || source.lossy) return false;
    if (tracked.target) {
      const target = this.judge(tracked.target, await this.load(tracked.target.file), 'later');
      if (target.dirty || target.changed || target.unknown) return false;
    }
    return true;
  }

  /**
   * Reads the tracked files again (a save, an unsaved state, a watcher event): `files`, their
   * absolute paths, or all of them. One refresh at a time: a call meanwhile is done right after.
   */
  refresh(files?: Iterable<string>): Promise<void> {
    const wanted: Set<string> | 'all' =
      files === undefined ? 'all' : new Set([...files].map((file) => this.keyOf(file)));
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
      const some =
        only === 'all'
          ? files
          : files.filter(
              (file) =>
                only.has(file.source.key) ||
                (file.target !== undefined && only.has(file.target.key)),
            );
      if (some.length === 0) continue;
      const before = keyOf(this.state(id));
      const readings = await this.readAll(some, 'later');
      some.forEach((file, index) => {
        const reading = readings[index];
        if (reading !== undefined) this.merge(file, reading);
      });
      if (keyOf(this.state(id)) !== before) changed.push(id);
    }
    if (changed.length > 0) this.fire(changed);
  }

  /**
   * The requests of the store now: held ones not read yet are read, those that left the store are
   * forgotten. A request held for one sync only (or not at all) stays known: it is forgotten only
   * when it leaves the store, so it never gets a new baseline.
   */
  private sync(): void {
    if (this.disposed) return;
    const present = new Set<string>();
    for (const request of this.deps.store.permissions()) {
      present.add(request.id);
      const firstSight = !this.seen.has(request.id);
      this.seen.add(request.id);
      if (!this.deps.held(request)) continue;
      if (this.tracked.has(request.id) || this.reading.has(request.id)) continue;
      const files = this.filesOf(request);
      this.reading.set(request.id, files);
      // The first read is the state at ask time only for a request the store heard of from its
      // live event and that was held from the first sync that saw it. A request listed by a
      // snapshot or resync, or one that was not held at first (a pending edit that a switch to "per
      // change" held later, a child whose inherited mode came after its ask), may have been
      // changed by the user since: no baseline, its files cannot be checked.
      const mode: ReadMode =
        firstSight && this.deps.store.permissionLive(request.id) ? 'first' : 'late';
      // A first read that fails leaves its files without a first text: they cannot be checked.
      const first = this.readAll(files, mode).catch((): Reading[] => files.map(() => [UNKNOWN]));
      void first.then((readings) => {
        this.reading.delete(request.id);
        if (this.disposed || !this.deps.store.permissions().some((one) => one.id === request.id)) {
          return;
        }
        files.forEach((file, index) => {
          const reading = readings[index];
          if (reading !== undefined) this.merge(file, reading);
          // Named by an event before its own first read finished: over-warn, never under-warn.
          if (file.disturbed) file.changed = true;
        });
        // A `check` meanwhile found what it found: kept (changed and lossy stay).
        const checked = this.tracked.get(request.id);
        checked?.forEach((file, index) => {
          const own = files[index];
          if (!own) return;
          if (file.changed) own.changed = true;
          if (file.lossy) own.lossy = true;
        });
        this.tracked.set(request.id, files);
        this.deps.log.debug(
          `Watching ${String(files.length)} files of held edit request ${request.id}` +
            (mode === 'late' ? ' (no baseline: first seen late)' : ''),
        );
        this.fire([request.id]);
        // Named after its own first read, while the request's went on: compared with the baseline.
        const late = files
          .filter((file) => file.touchedLate)
          .flatMap((file) => [file.source.file, file.target?.file])
          .filter((file): file is string => file !== undefined);
        if (late.length > 0) void this.refresh(late);
      });
    }
    for (const id of [...this.seen]) if (!present.has(id)) this.seen.delete(id);
    for (const id of [...this.tracked.keys()]) {
      if (!present.has(id)) {
        this.tracked.delete(id);
        this.untracked.delete(id);
      }
    }
  }

  private filesOf(request: PermissionRequest): Tracked[] {
    const directory = this.deps.store.session(request.sessionID)?.directory;
    const all = heldFilesOf(request, directory) ?? [];
    this.untracked.set(request.id, Math.max(0, all.length - MAX_TRACKED_FILES));
    const side = (path: string): Side => {
      const absolute = heldPathOf(path, directory, this.platform);
      const file = absolute === undefined ? undefined : (this.deps.place?.(absolute) ?? absolute);
      return {
        file,
        key: file === undefined ? '' : heldKey(file, this.platform),
        first: undefined,
        everDirty: false,
      };
    };
    return all.slice(0, MAX_TRACKED_FILES).map((file) => ({
      source: side(file.from ?? file.path),
      ...(file.from !== undefined ? { target: side(file.path) } : {}),
      patch: parsedOf(file.patch),
      unsaved: false,
      changed: false,
      unknown: false,
      lossy: false,
      firstDone: false,
      disturbed: false,
      touchedLate: false,
    }));
  }

  /** Reads `files`, `READS_AT_ONCE` at a time; `mode`: which read of the request this is. */
  private async readAll(files: readonly Tracked[], mode: ReadMode): Promise<Reading[]> {
    const readings: Reading[] = [];
    for (let at = 0; at < files.length; at += READS_AT_ONCE) {
      const some = await Promise.all(
        files.slice(at, at + READS_AT_ONCE).map((file) => this.read(file, mode)),
      );
      readings.push(...some);
    }
    return readings;
  }

  /** A file as it is now; undefined: no path, or the read failed. */
  private async load(file: string | undefined): Promise<FileNow | undefined> {
    if (file === undefined) return undefined;
    try {
      return await this.deps.read(file);
    } catch {
      return undefined;
    }
  }

  /** One read of a file (both paths of a move), compared with what was known; changes nothing. */
  private async read(tracked: Tracked, mode: ReadMode): Promise<Reading> {
    const [source, target] = await Promise.all([
      this.load(tracked.source.file),
      tracked.target ? this.load(tracked.target.file) : Promise.resolve(undefined),
    ]);
    // From here the baseline of this file holds what was read: a later event is compared with it.
    if (mode !== 'later') tracked.firstDone = true;
    const reading: Reading = [this.judge(tracked.source, source, mode, tracked.patch)];
    if (tracked.target) reading.push(this.judge(tracked.target, target, mode));
    return reading;
  }

  /** One path as read (`now`; undefined: not read), compared with its first read and the patch. */
  private judge(
    side: Side,
    now: FileNow | undefined,
    mode: ReadMode,
    patch?: FilePatch,
  ): SideReading {
    // No path, a failed read, outside the workspace folders, behind a link, too large, not readable.
    if (now === undefined || now.state === 'unreadable' || now.state === 'link') return UNKNOWN;
    const text = now.state === 'missing' ? undefined : now.text;
    const dirty = now.state === 'text' && now.dirty;
    const hash = text === undefined ? 'missing' : hashOf(text);
    // Unsaved changes when first seen: what is on disk is not known, so it counts as changed.
    // A late request (first listed by a resync) has no baseline at all, now or later.
    const baseline =
      mode === 'first' ? (dirty ? undefined : hash) : mode === 'late' ? undefined : side.first;
    const applies =
      patch === undefined ? true : forwardApply(text ?? '', patch).status === 'applied';
    const reading: SideReading = {
      dirty,
      changed: dirty || side.everDirty || !applies || (baseline !== undefined && baseline !== hash),
      unknown: baseline === undefined,
      lossy: text?.includes('\uFFFD') === true,
    };
    if (mode === 'first' && !dirty) reading.first = hash;
    return reading;
  }

  /** What a read found, into what is known: a change stays, unsaved changes are remembered. */
  private merge(tracked: Tracked, reading: Reading): void {
    const sides = tracked.target ? [tracked.source, tracked.target] : [tracked.source];
    sides.forEach((side, index) => {
      const found = reading[index];
      if (!found) return;
      if (found.first !== undefined && side.first === undefined) side.first = found.first;
      if (found.dirty) side.everDirty = true;
    });
    tracked.unsaved = any(reading, 'dirty');
    if (any(reading, 'changed')) tracked.changed = true;
    if (any(reading, 'lossy')) tracked.lossy = true;
    tracked.unknown = any(reading, 'unknown');
  }

  private fire(requestIDs: readonly string[]): void {
    for (const listener of [...this.listeners]) listener(requestIDs);
  }
}
