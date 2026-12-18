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
// - a target that is or holds a kept folder (the home folder, OpenCode's config folder) is refused;
// - a target on another device than its storage folder (a mount) is refused, and the walk does not
//   cross into another device (a bind mount keeps its real path, so `realpath` alone cannot see it);
// - inside the target, links are removed as links and never followed; a folder is entered only
//   while its real path is the path the walk built, inside the storage folder: checked before and
//   after its listing, before each removal of an entry in it and before its own removal. Where that
//   no longer holds, its subtree is left and the target fails. A process that swaps folders for
//   links while the delete runs could still win the moment between a check and the call (the calls
//   take paths, not handles); it already has the user's rights, so that is out of scope, and the
//   walk stops where it notices;
// - a failure is never reported as done: the outcome counts what was removed and names what is
//   left, and `deleted` only when the target is gone at the end.
import * as fs from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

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
export type RefusedReason =
  'notAbsolute' | 'link' | 'notFolder' | 'moved' | 'mount' | 'protected' | 'kept';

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

/** What the delete reads of an entry; `dev` is its device (its volume on Windows). */
export interface Stats {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  dev: number;
}

/** The file system functions the delete uses: real ones by default, failing ones in tests. */
export interface DeleteFs {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<Stats>;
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
  /** Folders a target must not be or hold: the home folder, OpenCode's config folder. */
  keep?: readonly string[];
  fs?: DeleteFs;
  platform?: NodeJS.Platform;
  /** Waits between the tries of a removal Windows refuses for a moment (default 100 ms). */
  retryDelayMs?: number;
  /** How long those waits may take in all, across the targets (default 5 s); then no more tries. */
  retryBudgetMs?: number;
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
/** The waits of all retries of one delete together: a folder full of locked files fails in time. */
const RETRY_BUDGET_MS = 5000;

/** Deletes the targets one after the other; never throws. */
export async function deleteData(
  targets: readonly DataTarget[],
  options: DeleteOptions = {},
): Promise<TargetResult[]> {
  const results: TargetResult[] = [];
  const retries = { left: options.retryBudgetMs ?? RETRY_BUDGET_MS };
  for (const target of targets) results.push(await deleteTarget(target, options, retries));
  return results;
}

async function deleteTarget(
  target: DataTarget,
  options: DeleteOptions,
  retries: { left: number },
): Promise<TargetResult> {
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
  let stats: Stats;
  try {
    stats = await fsx.lstat(path);
  } catch (error) {
    if (isMissing(error)) return { target, path, outcome: { state: 'missing' } };
    return failed(target, path, 0, [], 1, codeOf(error));
  }
  if (stats.isSymbolicLink()) return refuse('link', path);
  if (!stats.isDirectory()) return refuse('notFolder', path);
  // A folder whose real path is elsewhere (a link that lstat did not show, or a swap since). A
  // Linux bind mount keeps its real path: its device tells it.
  try {
    if (relative(await fsx.realpath(path), path) !== '') return refuse('moved', path);
    if (stats.dev !== (await fsx.lstat(root)).dev) return refuse('mount', path);
  } catch (error) {
    return failed(target, path, 0, [], 1, codeOf(error));
  }
  for (const each of options.keep ?? []) {
    let kept = each;
    try {
      kept = await fsx.realpath(each);
    } catch {
      // A kept folder that does not resolve is compared as given.
    }
    if (within(path, kept)) return refuse('kept', path);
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
  const walk = new Walk(fsx, root, stats.dev, options, retries);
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
    private readonly dev: number,
    private readonly options: DeleteOptions,
    private readonly retries: { left: number },
  ) {}

  /**
   * Whether `dir` is still a folder of the walk: at its own real path, inside the storage folder.
   * If not, `dir` is left (with `moved`, or the error of the check) and false returned.
   */
  private async still(dir: string): Promise<boolean> {
    try {
      const real = await this.fs.realpath(dir);
      if (relative(real, dir) === '' && within(this.root, real)) return true;
      this.leave(dir, 'moved');
    } catch (error) {
      this.leave(dir, codeOf(error));
    }
    return false;
  }

  /** Removes the folder `dir` (checked as a folder by the caller) and what is in it. */
  async remove(dir: string): Promise<void> {
    // Listed only at its own real path, checked before and after: a listing taken through a link
    // swapped in meanwhile is not used.
    if (!(await this.still(dir))) return;
    let names: string[];
    try {
      names = await this.fs.readdir(dir);
    } catch (error) {
      this.leave(dir, codeOf(error));
      return;
    }
    if (!(await this.still(dir))) return;
    for (const name of names) {
      const child = join(dir, name);
      let stats: Stats;
      try {
        stats = await this.fs.lstat(child);
      } catch (error) {
        if (!isMissing(error)) this.leave(child, codeOf(error));
        continue;
      }
      if (stats.isDirectory() && !stats.isSymbolicLink()) {
        // Another device below the target (a mount): not entered, so the target is not deleted.
        if (stats.dev !== this.dev) this.leave(child, 'mount');
        else await this.remove(child);
        continue;
      }
      // A file, a link (to a file or a folder, inside or outside), a FIFO, a socket: the entry
      // itself goes, never what a link points to; and only while `dir` is still the walk's.
      if (!(await this.still(dir))) return;
      await this.try(child, () => this.fs.unlink(child));
    }
    if (!(await this.still(dirname(dir)))) return;
    await this.try(dir, () => this.fs.rmdir(dir));
  }

  private async try(path: string, removal: () => Promise<void>): Promise<void> {
    const windows = (this.options.platform ?? process.platform) === 'win32';
    const delay = this.options.retryDelayMs ?? 100;
    for (let attempt = 1; ; attempt++) {
      try {
        await removal();
        this.removed++;
        return;
      } catch (error) {
        const code = codeOf(error);
        if (isMissing(error)) return;
        if (
          !windows ||
          !TRANSIENT_WIN32.has(code) ||
          attempt >= TRIES ||
          this.retries.left < delay
        ) {
          this.leave(path, code);
          return;
        }
        this.retries.left -= delay;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  private leave(path: string, code: string): void {
    this.leftCount++;
    this.firstError ??= code;
    if (this.left.length < MAX_LEFT) this.left.push(relative(this.root, path));
  }
}
