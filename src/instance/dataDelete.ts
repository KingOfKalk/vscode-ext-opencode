// Deleting the extension's OpenCode data (#430, owner decision 5a on #20; SPEC-INST-14). No VS Code
// API: the storage folders come in as paths, and the file system as functions, so the unit tests
// run it on real folders and inject failures.
//
// What it deletes, and nothing else: the fixed folders `opencode` (the database, `OPENCODE_DB`) and
// `instructions` (the workspace level and the combined file) in the extension's workspace storage
// (`storageUri`), and on request the same two folders in its global storage (`globalStorageUri`),
// which hold only the files of windows without a folder. Never the storage folders themselves, never
// settings, never a file in a workspace folder (the project file `.opencode/vscode-instructions.md`
// is there).
//
// The guards, each tested in tests/unit/data-delete.test.ts:
// - a storage folder that is not an absolute path is refused; one that does not exist has no data;
// - the storage folder is resolved to its real path first, and every path below is built from it
//   and the names `readdir` gives, so no `..` can come in;
// - a target that is a symbolic link (or a junction) is refused, not followed: its data is not in
//   the storage folder, and the link may point anywhere; a target that is not a folder is refused;
// - a target that overlaps a protected folder (a workspace folder: inside it, or it inside the
//   target) is refused;
// - inside the target, links are removed as links and never followed; a folder is entered only if
//   its real path is the path the walk built (no link or mount in between), else it is left;
// - a failure is never reported as done: the outcome counts what was removed and names what is
//   left, and `deleted` only when the target is gone at the end.
import * as fs from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

/** The fixed folders of a storage folder: the database, and the client instruction files. */
export const DATA_FOLDERS = { database: 'opencode', instructions: 'instructions' } as const;

export type DataKind = keyof typeof DATA_FOLDERS;

/** `workspace`: `<storageUri>`; `noWorkspace`: `<globalStorageUri>`, the windows without a folder. */
export type DataScope = 'workspace' | 'noWorkspace';

export interface DataTarget {
  scope: DataScope;
  kind: DataKind;
  /** The storage folder VS Code gives the extension. */
  root: string;
}

/** Why a target was left alone. */
export type RefusedReason = 'notAbsolute' | 'link' | 'notFolder' | 'moved' | 'protected';

export type TargetOutcome =
  /** Gone, with `removed` files, links and folders (the target folder counted). */
  | { state: 'deleted'; removed: number }
  /** There was nothing: no storage folder, or no target folder in it. */
  | { state: 'missing' }
  | { state: 'refused'; reason: RefusedReason }
  /**
   * Not gone: `removed` entries were, `left` names the entries that could not be removed (paths
   * relative to the storage folder, the first `MAX_LEFT`), `leftCount` how many failed in all.
   */
  | { state: 'failed'; removed: number; left: string[]; leftCount: number; error: string };

export interface TargetResult {
  target: DataTarget;
  /** The target folder, as built from the storage folder's real path (or as given if refused). */
  path: string;
  outcome: TargetOutcome;
}

/** How many entries that could not be removed an outcome names; the rest is counted. */
export const MAX_LEFT = 20;

/** The file system functions the delete uses: real ones by default, failing ones in tests. */
export interface DeleteFs {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }>;
  readdir(path: string): Promise<string[]>;
  unlink(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
}

const NODE_FS: DeleteFs = {
  realpath: (path) => fs.realpath(path),
  lstat: (path) => fs.lstat(path),
  readdir: (path) => fs.readdir(path),
  unlink: (path) => fs.unlink(path),
  rmdir: (path) => fs.rmdir(path),
};

export interface DeleteOptions {
  /** Folders that must not be touched or overlap a target: the workspace folders. */
  protect?: readonly string[];
  fs?: DeleteFs;
  platform?: NodeJS.Platform;
  /** Waits between the tries of a removal Windows refuses for a moment (default 100 ms). */
  retryDelayMs?: number;
}

/**
 * The targets of a delete (#430): with a workspace, its database and instruction folders, and with
 * `alsoNoWorkspace` those of the windows without a folder; in a window without a folder (`storage`
 * undefined) those are this window's data.
 */
export function dataTargets(
  storage: string | undefined,
  globalStorage: string,
  alsoNoWorkspace: boolean,
): DataTarget[] {
  const of = (scope: DataScope, root: string): DataTarget[] => [
    { scope, kind: 'database', root },
    { scope, kind: 'instructions', root },
  ];
  if (storage === undefined) return of('noWorkspace', globalStorage);
  return [
    ...of('workspace', storage),
    ...(alsoNoWorkspace ? of('noWorkspace', globalStorage) : []),
  ];
}

/** Whether `inner` is `outer` or below it (both absolute, resolved). */
function within(outer: string, inner: string): boolean {
  const path = relative(outer, inner);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) return String(error.code);
  return error instanceof Error ? error.message : String(error);
}

const isMissing = (error: unknown) => codeOf(error) === 'ENOENT';

/** Windows refuses a removal for a moment while another process (an indexer, a virus scanner) has the file open. */
const TRANSIENT_WIN32 = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const TRIES = 5;

/** Deletes the targets one after the other; never throws. */
export async function deleteData(
  targets: readonly DataTarget[],
  options: DeleteOptions = {},
): Promise<TargetResult[]> {
  const results: TargetResult[] = [];
  for (const target of targets) results.push(await deleteTarget(target, options));
  return results;
}

async function deleteTarget(target: DataTarget, options: DeleteOptions): Promise<TargetResult> {
  const fsx = options.fs ?? NODE_FS;
  const name = DATA_FOLDERS[target.kind];
  const given = join(target.root, name);
  const refuse = (reason: RefusedReason, path = given): TargetResult => ({
    target,
    path,
    outcome: { state: 'refused', reason },
  });
  if (!isAbsolute(target.root)) return refuse('notAbsolute');
  let root: string;
  try {
    root = await fsx.realpath(target.root);
  } catch (error) {
    if (isMissing(error)) return { target, path: given, outcome: { state: 'missing' } };
    return failed(target, given, 0, [], 1, codeOf(error));
  }
  const path = join(root, name);
  let stats: { isDirectory(): boolean; isSymbolicLink(): boolean };
  try {
    stats = await fsx.lstat(path);
  } catch (error) {
    if (isMissing(error)) return { target, path, outcome: { state: 'missing' } };
    return failed(target, path, 0, [], 1, codeOf(error));
  }
  if (stats.isSymbolicLink()) return refuse('link', path);
  if (!stats.isDirectory()) return refuse('notFolder', path);
  // A folder whose real path is elsewhere (a mount or a link that lstat did not show).
  try {
    if (relative(await fsx.realpath(path), path) !== '') return refuse('moved', path);
  } catch (error) {
    return failed(target, path, 0, [], 1, codeOf(error));
  }
  for (const each of options.protect ?? []) {
    let guarded = each;
    try {
      guarded = await fsx.realpath(each);
    } catch {
      // A protected folder that does not resolve is compared as given.
    }
    if (within(guarded, path) || within(path, guarded)) return refuse('protected', path);
  }
  const walk = new Walk(fsx, root, options);
  await walk.remove(path);
  try {
    await fsx.lstat(path);
  } catch (error) {
    if (isMissing(error))
      return { target, path, outcome: { state: 'deleted', removed: walk.removed } };
  }
  return failed(
    target,
    path,
    walk.removed,
    walk.left,
    Math.max(walk.leftCount, 1),
    walk.firstError ?? 'not removed',
  );
}

function failed(
  target: DataTarget,
  path: string,
  removed: number,
  left: string[],
  leftCount: number,
  error: string,
): TargetResult {
  return { target, path, outcome: { state: 'failed', removed, left, leftCount, error } };
}

/** The removal of one target folder, depth first, links not followed. */
class Walk {
  removed = 0;
  left: string[] = [];
  leftCount = 0;
  firstError: string | undefined;

  constructor(
    private readonly fs: DeleteFs,
    private readonly root: string,
    private readonly options: DeleteOptions,
  ) {}

  /** Removes the folder `dir` (checked as a folder by the caller) and what is in it. */
  async remove(dir: string): Promise<void> {
    let names: string[];
    try {
      // Entered only at its own real path: a folder swapped for a link meanwhile is not followed.
      if (relative(await this.fs.realpath(dir), dir) !== '') {
        this.leave(dir, 'moved');
        return;
      }
      names = await this.fs.readdir(dir);
    } catch (error) {
      this.leave(dir, codeOf(error));
      return;
    }
    for (const name of names) {
      const child = join(dir, name);
      let stats: { isDirectory(): boolean; isSymbolicLink(): boolean };
      try {
        stats = await this.fs.lstat(child);
      } catch (error) {
        if (!isMissing(error)) this.leave(child, codeOf(error));
        continue;
      }
      if (stats.isDirectory() && !stats.isSymbolicLink()) await this.remove(child);
      // A file, a link (to a file or a folder, inside or outside), a FIFO, a socket: the entry
      // itself goes, never what a link points to.
      else await this.try(child, () => this.fs.unlink(child));
    }
    await this.try(dir, () => this.fs.rmdir(dir));
  }

  private async try(path: string, removal: () => Promise<void>): Promise<void> {
    const windows = (this.options.platform ?? process.platform) === 'win32';
    for (let attempt = 1; ; attempt++) {
      try {
        await removal();
        this.removed++;
        return;
      } catch (error) {
        const code = codeOf(error);
        if (isMissing(error)) return;
        if (!windows || !TRANSIENT_WIN32.has(code) || attempt >= TRIES) {
          this.leave(path, code);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, this.options.retryDelayMs ?? 100));
      }
    }
  }

  private leave(path: string, code: string): void {
    this.leftCount++;
    this.firstError ??= code;
    if (this.left.length < MAX_LEFT) this.left.push(relative(this.root, path));
  }
}
