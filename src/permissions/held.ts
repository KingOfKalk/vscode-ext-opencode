// What a review card shows of a held edit request (review mode "per change", SPEC-CHG-09,
// SPEC-PERM-06; #358), and the one place that decides it: `reviewListingOf`, for the card
// (`viewPending`) and the broker, which refuses `once` for a card that does not show everything
// unless the user confirmed that on the card (issue 135, as `listingOf` for permission cards).
//
// What a request carries (`probes-per-change` P1, 2.4.1–2.4.3):
// - `edit` and `write`: `metadata.files`, a list of FileDiffs `{file, patch, status, additions,
//   deletions}`, the path relative to the workspace;
// - `patch`: `metadata {filepath, diff, files}`, the FileDiffs with the same paths, their patch
//   headers with absolute paths; one request per call; a move is one entry under the new name,
//   headed by the old path, and `resources` names both;
// - an `edit` whose `oldString` is missing or ambiguous asks without `metadata`: the card says
//   "This change cannot be shown" with the call's input, and Accept asks first.
// A card lists the first `REVIEW_LIST_LENGTH` files of its call, each with its diff up to
// `MAX_DIFF_LINES` lines and `MAX_DIFF_CHARS` characters (the diff box's cut); a file after them,
// a diff that is cut, a path longer than `REVIEW_PATH_LENGTH`, a file that is not UTF-8, a path
// of `resources` no file names, and an entry that is not a file are not shown in full.
// Pure: no VS Code API, no I/O. Untrusted input throughout: the request is OpenCode's.
import * as nodePath from 'node:path';
import { isRecord, num, records, str } from '../api/json';
import { MAX_DIFF_CHARS, MAX_DIFF_LINES, type ViewChangeKind } from '../chat/protocol';
import type { PermissionRequest, ToolPart } from '../store/model';

/** A review card lists at most this many files of its call, then "and N more". */
export const REVIEW_LIST_LENGTH = 50;

/** A path on a card is cut after this many characters (then it is not shown in full). */
export const REVIEW_PATH_LENGTH = 4096;

/**
 * The reject message when the feedback is empty (F2 of #18): a reject without a message ends the
 * turn (`interrupted`), one with it reaches the model and the agent goes on (`probes-per-change`
 * P2). The model reads it, so it is English, as OpenCode's own messages.
 */
export const REJECTED_DEFAULT = 'The user rejected this change.';

/** The edit tools whose requests can be held (`write` and `patch` ask as `edit`, P3). */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(['edit', 'write', 'patch']);

/** One file of a held request, as its `metadata.files` entry has it. */
export interface HeldFile {
  /**
   * As OpenCode named it: relative to the session's folder (also for a session in a subfolder of a
   * Git repository: `../x` for a file above it in the repository), or absolute outside the
   * repository (`probes-per-change` P1, #367).
   */
  path: string;
  /**
   * A move (`patch`, P1): the path its patch header names when that is another file than `path`.
   * Accept deletes it, so the card names it ("moved from …").
   */
  from?: string;
  kind: ViewChangeKind;
  added: number;
  removed: number;
  /** The jsdiff patch of the file (`Index:` header, `===`, `---`, `+++`, hunks). */
  patch: string;
  /**
   * Its removed lines hold U+FFFD: the file is not UTF-8 (`write` over latin1, P1), and Accept
   * replaces bytes the card cannot show.
   */
  lossy: boolean;
}

const KINDS: ReadonlySet<string> = new Set<ViewChangeKind>(['added', 'deleted', 'modified']);

const count = (value: unknown): number => {
  const number = num(value);
  return number !== undefined && Number.isSafeInteger(number) && number >= 0 ? number : 0;
};

/** The path a patch header names (`--- <path>`, a tab and a date after it dropped); none: `/dev/null`. */
function headerPath(patch: string): string | undefined {
  for (const line of patch.split('\n', 8)) {
    if (line.startsWith('@@')) return undefined;
    if (line.startsWith('--- ')) {
      const path = line.slice(4).split('\t')[0]?.trim() ?? '';
      return path === '' || path === '/dev/null' ? undefined : path;
    }
  }
  return undefined;
}

const isAbsolutePath = (path: string) => path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);

/** A path with `/` as separator, `.`, `..` and `//` resolved, a drive letter in lower case. */
function normalPath(path: string): string {
  const slashed = path
    .replace(/\\/g, '/')
    .replace(/^([A-Za-z]):\//, (_, drive: string) => `${drive.toLowerCase()}:/`);
  return slashed === '' ? '' : nodePath.posix.normalize(slashed);
}

/**
 * A path as the card compares it: `normalPath`, no leading `./`, relative to `directory` when it
 * lies inside it. A relative path that leaves the folder (`../x`: OpenCode names a file above the
 * session's folder, inside its Git repository, that way, `probes-per-change` P1) is made absolute
 * against it, as the absolute path its patch header carries (#367).
 */
export function comparablePath(path: string, directory: string | undefined): string {
  let shown = normalPath(path);
  while (shown.startsWith('./')) shown = shown.slice(2);
  if (directory !== undefined && directory !== '') {
    const base = normalPath(directory).replace(/\/+$/, '');
    if (isAbsolutePath(base) && (shown === '..' || shown.startsWith('../'))) {
      shown = nodePath.posix.normalize(`${base}/${shown}`);
    }
    if (shown.startsWith(`${base}/`)) shown = shown.slice(base.length + 1);
  }
  return shown;
}

/**
 * Whether `a` and `b` name the same file. With the session's folder, exactly; without it, an
 * absolute path also matches a relative one it ends in (the folder is not known).
 */
export function samePath(a: string, b: string, directory: string | undefined): boolean {
  const [x, y] = [comparablePath(a, directory), comparablePath(b, directory)];
  if (x === y) return true;
  if (directory !== undefined) return false;
  if (isAbsolutePath(x) && !isAbsolutePath(y)) return x.endsWith(`/${y}`);
  if (isAbsolutePath(y) && !isAbsolutePath(x)) return y.endsWith(`/${x}`);
  return false;
}

/** Whether the removed lines of `patch` hold U+FFFD (a file that is not UTF-8). */
function lossyPatch(patch: string): boolean {
  if (!patch.includes('\uFFFD')) return false;
  let inHunks = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) inHunks = true;
    else if (inHunks && line.startsWith('-') && line.includes('\uFFFD')) return true;
  }
  return false;
}

/**
 * The files of a held request, in OpenCode's order; undefined when the request has no
 * `metadata.files` at all (an `edit` that cannot apply: "This change cannot be shown"). An entry
 * without a path or a patch is kept with an empty patch: it is named, and its diff cannot be shown
 * (so the card does not show it in full). `directory`: the session's folder, to tell a move.
 */
export function heldFilesOf(
  request: PermissionRequest,
  directory?: string,
): HeldFile[] | undefined {
  const metadata = isRecord(request.raw) ? request.raw.metadata : undefined;
  if (!isRecord(metadata) || !Array.isArray(metadata.files)) return undefined;
  const files: HeldFile[] = [];
  for (const entry of records(metadata.files)) {
    const path = str(entry.file) ?? '';
    const status = str(entry.status);
    const patch = str(entry.patch) ?? '';
    const header = headerPath(patch);
    const file: HeldFile = {
      path,
      kind: status !== undefined && KINDS.has(status) ? (status as ViewChangeKind) : 'modified',
      added: count(entry.additions),
      removed: count(entry.deletions),
      patch,
      lossy: lossyPatch(patch),
    };
    if (header !== undefined && path !== '' && !samePath(header, path, directory)) {
      file.from = header;
    }
    files.push(file);
  }
  return files;
}

/** How many entries of `metadata.files` are not files (`records` drops them). */
function droppedOf(request: PermissionRequest): number {
  const metadata = isRecord(request.raw) ? request.raw.metadata : undefined;
  if (!isRecord(metadata) || !Array.isArray(metadata.files)) return 0;
  return metadata.files.length - records(metadata.files).length;
}

/**
 * The tool a held request is of: the call's name where the store has the call, else `patch` for a
 * request whose metadata has `diff` (only `patch` sends it), else `edit` (`write` asks as `edit`
 * too: without its call, the card says `edit`).
 */
export function heldToolOf(request: PermissionRequest, call: ToolPart | undefined): string {
  if (call !== undefined && EDIT_TOOLS.has(call.name)) return call.name;
  const metadata = isRecord(request.raw) ? request.raw.metadata : undefined;
  return isRecord(metadata) && typeof metadata.diff === 'string' ? 'patch' : request.action;
}

/** Whether the diff box shows `patch` whole: at most `MAX_DIFF_LINES` lines and `MAX_DIFF_CHARS`. */
export function fitsDiffBox(patch: string): boolean {
  if (patch.length > MAX_DIFF_CHARS) return false;
  let lines = 0;
  let at = -1;
  while ((at = patch.indexOf('\n', at + 1)) !== -1) {
    lines++;
    if (lines > MAX_DIFF_LINES) return false;
  }
  // A last line without a newline is a line too.
  if (patch.length > 0 && !patch.endsWith('\n')) lines++;
  return lines <= MAX_DIFF_LINES;
}

/** What a review card shows of its request (`reviewListingOf`). */
export interface ReviewListing {
  /** The files of the request; undefined: it carries no change to show (no `metadata.files`). */
  files: HeldFile[] | undefined;
  /** How many files the card lists: the first `REVIEW_LIST_LENGTH`. */
  listed: number;
  /**
   * The listed files the card does not show in full: a cut diff, an empty patch, a cut path (also
   * the path it moves from).
   */
  cut: ReadonlySet<number>;
  /** The listed files that are not UTF-8 (`HeldFile.lossy`): not shown in full either. */
  lossy: ReadonlySet<number>;
  /**
   * The paths of `request.resources` no file of the request names (as its path or the path it
   * moves from), and the entries of `metadata.files` that are not files: OpenCode changes them, the
   * card cannot show them.
   */
  uncovered: number;
  /**
   * How many files the card does not show in full (those after `listed`, `cut`, `lossy` and
   * `uncovered`); with `missing`, at least 1. Accept asks first when it is above 0.
   */
  unshown: number;
  /** The request carries no change (`files` undefined) or no file: "This change cannot be shown". */
  missing: boolean;
}

/**
 * What a review card shows of `request` (SPEC-CHG-09, #358): the one place that decides it, for
 * the card and the broker, both with the session's folder (`directory`). Every path Accept changes
 * is on the card or counts as not shown: each file with the path it moves from, and each path of
 * `request.resources`. Linear in the size of the request, but for the paths of `resources`.
 */
export function reviewListingOf(request: PermissionRequest, directory?: string): ReviewListing {
  const files = heldFilesOf(request, directory);
  if (files === undefined || files.length === 0) {
    return {
      files,
      listed: 0,
      cut: new Set(),
      lossy: new Set(),
      uncovered: 0,
      unshown: 1,
      missing: true,
    };
  }
  const listed = Math.min(files.length, REVIEW_LIST_LENGTH);
  const cut = new Set<number>();
  const lossy = new Set<number>();
  for (let index = 0; index < listed; index++) {
    const file = files[index];
    if (
      file === undefined ||
      file.patch === '' ||
      file.path === '' ||
      file.path.length > REVIEW_PATH_LENGTH ||
      (file.from?.length ?? 0) > REVIEW_PATH_LENGTH ||
      !fitsDiffBox(file.patch)
    ) {
      cut.add(index);
    } else if (file.lossy) {
      lossy.add(index);
    }
  }
  const named = new Set<string>();
  for (const file of files) {
    if (file.path !== '') named.add(comparablePath(file.path, directory));
    if (file.from !== undefined) named.add(comparablePath(file.from, directory));
  }
  let uncovered = droppedOf(request);
  for (const resource of request.resources) {
    if (named.has(comparablePath(resource, directory))) continue;
    // Without the folder, an absolute path also matches a relative one it ends in (`samePath`).
    if (directory === undefined && files.some((file) => samePath(resource, file.path, undefined))) {
      continue;
    }
    uncovered++;
  }
  return {
    files,
    listed,
    cut,
    lossy,
    uncovered,
    unshown: files.length - listed + cut.size + lossy.size + uncovered,
    missing: false,
  };
}
