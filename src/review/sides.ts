// The "before" and "after" sides of a changed file, rebuilt from OpenCode's whole-file patch
// (SPEC-CHG-01, -04, -07): the pre-checks of the revert (revert.ts) compare digests of them, the
// native diff editor (documents.ts) shows the "before" side. Nothing here reads a file: the text
// comes only from the patch OpenCode sent. No VS Code API.
import type { FileDiff } from '../store/model';
import {
  limitsForTextSize,
  MAX_MAX_TEXT_SIZE_KB,
  type PatchLimits,
  parsePatch,
  sides,
} from './patch';

/** One side of a file in a turn: its text, `null` for no file, or not known. */
export type Side = { known: true; text: string | null } | { known: false };

/** Both sides of a file in a turn. */
export interface TurnFile {
  before: Side;
  after: Side;
}

export const UNKNOWN: Side = { known: false };

/**
 * The bounds of a patch the native diff editor rebuilds (the refinement of #232): up to OpenCode's
 * 10 MB cap of one diff, whatever `opencode.diff.maxTextSizeKB` says; the setting limits only the
 * diff in the chat editor.
 */
export const OPEN_DIFF_LIMITS: Required<PatchLimits> = limitsForTextSize(MAX_MAX_TEXT_SIZE_KB);

/** Whether a patch has a hunk (`@@` at the start of a line). */
const hasHunk = (patch: string) => patch.startsWith('@@') || patch.includes('\n@@');

/** A side that holds U+FFFD: OpenCode's stand-in for bytes that are no UTF-8 (P2). */
const lossy = (text: string) => text.includes('\uFFFD');

/**
 * The sides of a file from a whole-file patch (SPEC-CHG-01): not known for a binary file (an empty
 * patch with 0/0 counts), one past OpenCode's 10 MB cap (no hunk, but counts), a patch that does
 * not parse to one whole file, a patch past `limits` (`limitsForTextSize` of
 * `opencode.diff.maxTextSizeKB`: it is not parsed), or a side that is not UTF-8.
 */
export function fileSides(diff: FileDiff, limits?: PatchLimits): TurnFile {
  const absent: Side = { known: true, text: null };
  if (diff.patch === '' && diff.additions === 0 && diff.deletions === 0) {
    return { before: UNKNOWN, after: UNKNOWN };
  }
  if (!hasHunk(diff.patch)) {
    // A header only: an empty file added or deleted, or a file past the 10 MB cap (counts).
    if (diff.additions + diff.deletions > 0) return { before: UNKNOWN, after: UNKNOWN };
    const empty: Side = { known: true, text: '' };
    if (diff.status === 'added') return { before: absent, after: empty };
    if (diff.status === 'deleted') return { before: empty, after: absent };
    return { before: UNKNOWN, after: UNKNOWN };
  }
  const parsed = parsePatch(diff.patch, limits ?? limitsForTextSize());
  const file = parsed.ok && parsed.value.length === 1 ? parsed.value[0] : undefined;
  const both = file ? sides(file, { fullContext: true }) : undefined;
  if (!both?.ok) return { before: UNKNOWN, after: UNKNOWN };
  const side = (text: string): Side => (lossy(text) ? UNKNOWN : { known: true, text });
  return {
    before: diff.status === 'added' ? absent : side(both.value.before),
    after: diff.status === 'deleted' ? absent : side(both.value.after),
  };
}

/**
 * Whether the "before" side of a whole-file patch can be rebuilt for the native diff editor
 * (`OPEN_DIFF_LIMITS`), without parsing it where that is clear: an added file always (its "before"
 * is no file, shown empty); a binary file, a header without a hunk but with counts (past the cap)
 * or a header of a modified file never; an empty deleted file always; a patch past the bounds
 * never. A patch that holds U+FFFD is parsed, as only the "before" side counts. Any other patch
 * counts as one that can: the content provider says so if it cannot.
 */
export function hasBefore(diff: FileDiff): boolean {
  if (diff.status === 'added') return true;
  if (diff.patch === '' && diff.additions === 0 && diff.deletions === 0) return false;
  if (!hasHunk(diff.patch))
    return diff.status === 'deleted' && diff.additions + diff.deletions === 0;
  if (diff.patch.length > OPEN_DIFF_LIMITS.maxLength) return false;
  if (!lossy(diff.patch)) return true;
  return fileSides(diff, OPEN_DIFF_LIMITS).before.known;
}
