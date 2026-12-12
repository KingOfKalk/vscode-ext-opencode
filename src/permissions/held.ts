// What a review card shows of a held edit request (review mode "per change", SPEC-CHG-09,
// SPEC-PERM-06; #358), and the one place that decides it: `reviewListingOf`, for the card
// (`viewPending`) and the broker, which refuses `once` for a card that does not show everything
// unless the user confirmed that on the card (issue 135, as `listingOf` for permission cards).
//
// What a request carries (`probes-per-change` P1, 2.4.1–2.4.3):
// - `edit` and `write`: `metadata.files`, a list of FileDiffs `{file, patch, status, additions,
//   deletions}`, the path relative to the workspace;
// - `patch`: `metadata {filepath, diff, files}`, the FileDiffs with absolute paths; one request per
//   call, a move is one entry under the new name;
// - an `edit` whose `oldString` is missing or ambiguous asks without `metadata`: the card says
//   "This change cannot be shown" with the call's input, and Accept asks first.
// A card lists the first `REVIEW_LIST_LENGTH` files of its call, each with its diff up to
// `MAX_DIFF_LINES` lines and `MAX_DIFF_CHARS` characters (the diff box's cut); a file after them,
// a diff that is cut and a path longer than `REVIEW_PATH_LENGTH` are not shown in full.
// Pure: no VS Code API, no I/O. Untrusted input throughout: the request is OpenCode's.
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
  /** As OpenCode named it: relative to the workspace (`edit`, `write`) or absolute (`patch`). */
  path: string;
  kind: ViewChangeKind;
  added: number;
  removed: number;
  /** The jsdiff patch of the file (`Index:` header, `===`, `---`, `+++`, hunks). */
  patch: string;
}

const KINDS: ReadonlySet<string> = new Set<ViewChangeKind>(['added', 'deleted', 'modified']);

const count = (value: unknown): number => {
  const number = num(value);
  return number !== undefined && Number.isSafeInteger(number) && number >= 0 ? number : 0;
};

/**
 * The files of a held request, in OpenCode's order; undefined when the request has no
 * `metadata.files` at all (an `edit` that cannot apply: "This change cannot be shown"). An entry
 * without a path or a patch is kept with an empty patch: it is named, and its diff cannot be shown
 * (so the card does not show it in full).
 */
export function heldFilesOf(request: PermissionRequest): HeldFile[] | undefined {
  const metadata = isRecord(request.raw) ? request.raw.metadata : undefined;
  if (!isRecord(metadata) || !Array.isArray(metadata.files)) return undefined;
  const files: HeldFile[] = [];
  for (const entry of records(metadata.files)) {
    const path = str(entry.file) ?? '';
    const status = str(entry.status);
    files.push({
      path,
      kind: status !== undefined && KINDS.has(status) ? (status as ViewChangeKind) : 'modified',
      added: count(entry.additions),
      removed: count(entry.deletions),
      patch: str(entry.patch) ?? '',
    });
  }
  return files;
}

/**
 * The tool a held request is of: the call's name where the store has the call, else `patch` for a
 * request whose metadata has `diff` (only `patch` sends it), else `edit`.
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
  /** The listed files the card does not show in full: a cut diff, an empty patch, a cut path. */
  cut: ReadonlySet<number>;
  /**
   * How many files the card does not show in full (those after `listed`, and `cut`); with
   * `missing`, at least 1. Accept asks first when it is above 0.
   */
  unshown: number;
  /** The request carries no change (`files` undefined) or no file: "This change cannot be shown". */
  missing: boolean;
}

/**
 * What a review card shows of `request` (SPEC-CHG-09, #358): the one place that decides it, for
 * the card and the broker. Linear in the size of the request.
 */
export function reviewListingOf(request: PermissionRequest): ReviewListing {
  const files = heldFilesOf(request);
  if (files === undefined || files.length === 0) {
    return { files, listed: 0, cut: new Set(), unshown: 1, missing: true };
  }
  const listed = Math.min(files.length, REVIEW_LIST_LENGTH);
  const cut = new Set<number>();
  for (let index = 0; index < listed; index++) {
    const file = files[index];
    if (
      file === undefined ||
      file.patch === '' ||
      file.path === '' ||
      file.path.length > REVIEW_PATH_LENGTH ||
      !fitsDiffBox(file.patch)
    ) {
      cut.add(index);
    }
  }
  return { files, listed, cut, unshown: files.length - listed + cut.size, missing: false };
}
