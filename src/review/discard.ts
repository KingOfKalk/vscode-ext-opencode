// Accept and Discard per file (SPEC-CHG-05; FR-CHG-03, FR-CHG-15.2; decisions 7 and 10 of #16):
// what they decide and in which order; the file system and the dialogs come through `DiscardFiles`
// and `DiscardUi` (discardHost.ts is the VS Code side), so the unit tests drive it directly.
//
// - Accept sets the state `accepted` (states.ts); no file changes. Only once the turn has ended,
//   and never for a discarded change.
// - Discard works only on a change the review manager lists (`patches`, never a path of the
//   webview), only while the session and its subagents are idle ("Stop the agent first to
//   discard."). Its file is the change's `file` from the Git root of the session's folder: a
//   confined path (`isConfinedPath`), in a workspace folder by real path, not through a link out of
//   one (files.ts); it is looked up and read again right before the write, and the write goes only
//   if the file is still what was read.
// - What it writes comes only from OpenCode's whole-file patch, parsed and applied within the
//   bounds of OpenCode's 10 MB cap (`OPEN_DIFF_LIMITS`, as Open diff; the refinement of #233):
//   - modified: the reverse of the patch (cut to 3 lines of context, patch.ts) applied to the file
//     now; one edit over the lines that differ, then saved (undoable with Ctrl+Z in its editor);
//   - added: the file is deleted only if the change is `added`, the patch `isNew` and the reverse
//     apply leaves the empty text (the file holds just the agent's lines; review of #256); a file
//     the user changed since is left alone (no modal: when in doubt, nothing is written);
//   - deleted: the file is created again from the "before" side, never over a file that exists,
//     with git's permission bits (e.g. 0o755);
//   - a conflict (the lines are not there, twice, the work limit; a modified file that is gone; a
//     deleted file that exists again) asks first: "Restore the content before this change
//     (overwrites later changes)" writes the whole "before" side; a file that already holds it
//     needs no question and no write.
// - Refused with "Use Revert to before this message" (decision 10): a binary, truncated or non-UTF-8
//   change (`noBefore`), a symbolic link (git's mode 120000 in the patch, or a link on disk: a write
//   would follow it), a file that is no UTF-8 text now, mixed line ends or a BOM gained or lost
//   (VS Code's editor would not keep them), a mode-only change (nothing to restore), a rename and a
//   patch of another path or that does not parse. An editor with unsaved changes to the file
//   blocks it: "Save or revert your unsaved changes to <name> first."
// - A burst takes each change once, the changes of one file newest turn first. Then one note to
//   the agent, `synthetic {text, resume: false}`, naming the files it wrote (quoted as JSON
//   strings, at most `MAX_NOTE_PATHS`, then "and N more"; files that saving changed again are
//   named as such), the state `discarded` in one metadata write per turn, and one warning that
//   names every problem. A note that fails keeps the state and warns "The agent was not told.".
//   A change that fails on its way does not keep the ones before it from being recorded.
// - One file goes without a modal (decision 7); a message says how to undo it and has "Undo", which
//   puts back each file as it was right before the discard (the agent's version, and nothing of the
//   user's is lost), in the reverse order, with the guards of Discard: idle and connected, the
//   session neither worked nor was reverted since, the change still listed, the file looked up to
//   the same place and still what the discard left. Then the states as they were and one note.
//   Folders that a create made stay when Undo deletes the file: an empty folder does no harm, and
//   one the user put files in since must not go.
// Logs name session IDs and counts, never a path or a text.
import { isBinary, isConfinedPath, parsePatch, reverseApply, sides } from './patch';
import type { ApplyOptions, FilePatch } from './patch';
import { plural } from '../plural';
import { exact } from '../webview/format';
import type { WorkspaceFile } from './files';
import { isBefore } from '../store/state';
import { splitRange } from '../chat/protocol';
import type { ChangePatches } from './manager';
import { OPEN_DIFF_LIMITS } from './sides';
import type { ReviewState } from './states';

/** A note names at most this many paths, then "and N more". */
export const MAX_NOTE_PATHS = 50;

/** The bounds of a patch Discard parses and applies: OpenCode's 10 MB cap, as Open diff's. */
export const DISCARD_LIMITS = OPEN_DIFF_LIMITS;

/** A file of a change, as Discard finds it now. */
export type DiskFile =
  | { state: 'missing' }
  /**
   * Its text (a BOM stays, as U+FEFF; bytes that are no UTF-8 read as U+FFFD); `dirty`: an editor
   * has unsaved changes to it.
   */
  | { state: 'text'; text: string; dirty: boolean }
  | { state: 'link' }
  /** A folder, too large, not readable. */
  | { state: 'unreadable' };

/**
 * How a write ended: done; `altered`: written and saved, but the file on disk is not what was
 * planned (a save participant such as format on save changed it); `modeLost`: written, but its
 * permission bits could not be set; refused because the file is no longer what was read
 * (`changed`) or its line ends are not the editor's (`lineEnds`); `unsaved`: the editor's text
 * changed while the edit went in, so the edit stays there unsaved; failed.
 */
export type WriteOutcome =
  'done' | 'altered' | 'modeLost' | 'changed' | 'lineEnds' | 'unsaved' | 'failed';

/** One write of a discard (or of its undo). */
export type Step =
  /**
   * Replace the text `expected` (the file now) with `text`: one edit, then save. `mode`: git's
   * permission bits to set after it (a change of the file's mode taken out too); `undoMode`: those
   * its Undo sets again.
   */
  | { kind: 'edit'; expected: string; text: string; mode?: number; undoMode?: number }
  /**
   * Create the file with `text`; never over a file that exists. `mode`: git's permission bits of
   * the file (e.g. 0o755) where they are not 0o644, set after the write (POSIX only).
   */
  | { kind: 'create'; text: string; mode?: number }
  /** Delete the file, if it still holds `expected`; `mode` is kept for its Undo (`create`). */
  | { kind: 'delete'; expected: string; mode?: number };

/** Why a change cannot be discarded. */
export type Refusal =
  /** Binary, truncated, not UTF-8, a link, mixed line ends, mode only: Revert does it. */
  | 'useRevert'
  /** An editor has unsaved changes to the file. */
  | 'unsaved'
  /** An added file the user changed since: it is not deleted. */
  | 'changedSince';

/** What a discard of one change would do. */
export type Plan =
  | { kind: 'refused'; reason: Refusal }
  /** The change comes out cleanly; `step` undefined: nothing to write (an added file already gone). */
  | { kind: 'clean'; step?: Step }
  /** The change does not come out on its own: `step` restores the whole "before" side, if asked. */
  | { kind: 'conflict'; step: Step };

/** The file system as Discard needs it (discardHost.ts; files.ts for the lookups). */
export interface DiscardFiles {
  /** The Git root above a folder (where OpenCode's paths start). */
  root(directory: string): Promise<string | undefined>;
  /** The lookup of files.ts: a file of a change in a workspace folder, by real path. */
  resolver(root: string): Promise<(path: string) => Promise<WorkspaceFile | undefined>>;
  /** What is at `file` now; an editor's unsaved text wins (`dirty`). */
  read(file: string): Promise<DiskFile>;
  /** Carries out a step on `file`: `changed` if the file is no longer what the step expects. */
  write(file: string, step: Step): Promise<WriteOutcome>;
}

/** The dialogs and messages (discardHost.ts). */
export interface DiscardUi {
  /** A modal with one action besides Cancel; true if the action was chosen. */
  confirm(message: string, detail: string, action: string): Promise<boolean>;
  /** A message with buttons; resolves to the button chosen, undefined if it was closed. */
  info(message: string, ...actions: string[]): PromiseLike<string | undefined>;
  warn(message: string): void;
}

/** What Discard needs of the review manager (`ReviewManager` has all of it). */
export interface DiscardSource {
  patches(sessionID: string, turn: string, path: string): Promise<ChangePatches | undefined>;
  /**
   * `restore`: the Undo of a discard writes every state as it was; an `accepted` of Accept and
   * Accept all leaves a `discarded` of a task's turns alone (#293).
   */
  setStates(
    sessionID: string,
    turn: string,
    files: ReadonlyMap<string, ReviewState>,
    options?: { restore?: true },
  ): Promise<void>;
  stateOf(sessionID: string, turn: string, path: string): ReviewState;
  /**
   * The states a Discard of the change overwrites (a task's key: its own and those of its turns),
   * put back as they were by Undo (#293). Without it Undo sets the one state read before.
   */
  statesBefore?(
    sessionID: string,
    turn: string,
    path: string,
  ): { turn: string; state: ReviewState }[];
  /** Writes those states as they are (Undo); without it, `setStates` with `restore`. */
  restoreStates?(
    sessionID: string,
    entries: readonly { turn: string; path: string; state: ReviewState }[],
  ): Promise<void>;
  /** Whether the turn still runs: no Accept or Discard before it ended. */
  running(sessionID: string, turn: string): boolean;
  /**
   * The turns after `turn` whose changes include `path`: a restore of the whole "before" side
   * takes their changes out too, so they are discarded with it (review 2 of #279).
   */
  laterTurns(sessionID: string, turn: string, path: string): readonly string[];
}

export interface ReviewActionsDeps {
  source: DiscardSource;
  store: {
    session(id: string): { directory?: string; revert?: { messageID: string } } | undefined;
    /** The session's messages: Undo goes only while they are as after the discard. */
    messages(id: string): readonly { id: string }[];
    /** The session or a subagent of it works. */
    treeBusy(id: string): boolean;
    /** The sessions from `id` up to its root, `id` first (#303: the tree a discard checks). */
    ancestry?(id: string): readonly string[];
  };
  /** The client while connected: the note goes through it. */
  client():
    | { synthetic(sessionID: string, body: { text: string; resume: boolean }): Promise<unknown> }
    | undefined;
  files: DiscardFiles;
  ui: DiscardUi;
  log: { info(message: string): void; debug(message: string): void; warn(message: string): void };
  t: (message: string, ...args: (string | number)[]) => string;
  /** The display language (`env.language`), for the plural forms; English if not given. */
  language?: string;
}

/**
 * A change by its turn and path; `session`: the session whose turn it is, when it is not the one a
 * burst runs for (a subagent's change of a task row, #303).
 */
export interface ChangeRef {
  turn: string;
  path: string;
  session?: string;
  /**
   * A change of a row of a task a revert took back (#322, review 1 B1): a conflict leaves it as it
   * is, no restore is offered.
   */
  reverted?: true;
  /**
   * A subagent with no change of its own here (deleted since, or one of "N more") changed the path
   * too (#333): nothing takes its change out, so the message says that it is not known and that
   * the file stays to review until it is accepted.
   */
  subagentToo?: true;
}

/**
 * A file's name for a message: the last segment of OpenCode's path, its control and bidi
 * characters (which could reorder or hide the text of a message) shown as U+FFFD.
 */
const nameOf = (path: string) =>
  path
    .slice(path.lastIndexOf('/') + 1)
    // eslint-disable-next-line no-control-regex -- the control characters are what it removes
    .replace(/[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '\uFFFD');

const BOM = '\uFEFF';
export const withoutBom = (text: string) => (text.startsWith(BOM) ? text.slice(1) : text);

/** The kinds of line ends in a text: LF, CRLF and a lone CR. */
export function lineEnds(text: string): { lf: number; crlf: number; cr: number } {
  const ends = { lf: 0, crlf: 0, cr: 0 };
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === 10) ends.lf++;
    else if (code === 13) {
      if (text.charCodeAt(at + 1) === 10) {
        ends.crlf++;
        at++;
      } else ends.cr++;
    }
  }
  return ends;
}

/**
 * Whether a text has line ends VS Code's editor would change: LF and CRLF mixed, or a lone CR
 * (the editor keeps one kind per document).
 */
export function mixedLineEnds(text: string): boolean {
  const { lf, crlf, cr } = lineEnds(text);
  return cr > 0 || (lf > 0 && crlf > 0);
}

/** The one kind of line end of a text, if it has any. */
export function lineEndOf(text: string): '\n' | '\r\n' | undefined {
  const { lf, crlf } = lineEnds(text);
  return crlf > 0 ? '\r\n' : lf > 0 ? '\n' : undefined;
}

/**
 * The one edit that turns `from` into `to`, over whole lines: the lines both start with and end
 * with stay; `start` and `end` are offsets in `from` (at line starts, or its end), `insert` the
 * text that replaces them. Undefined if the texts are equal.
 */
export function lineEdit(
  from: string,
  to: string,
): { start: number; end: number; insert: string } | undefined {
  if (from === to) return undefined;
  const shortest = Math.min(from.length, to.length);
  let prefix = 0;
  while (prefix < shortest && from.charCodeAt(prefix) === to.charCodeAt(prefix)) prefix++;
  // Back to the start of the line the texts first differ in.
  const start = prefix === 0 ? 0 : from.lastIndexOf('\n', prefix - 1) + 1;
  let suffix = 0;
  const room = shortest - start;
  while (
    suffix < room &&
    from.charCodeAt(from.length - 1 - suffix) === to.charCodeAt(to.length - 1 - suffix)
  ) {
    suffix++;
  }
  // On to the start of a line: the kept end begins right after a line break (or is empty).
  let end = from.length - suffix;
  while (end < from.length && end > start && from.charCodeAt(end - 1) !== 10) end++;
  const kept = from.length - end;
  return { start, end, insert: to.slice(start, to.length - kept) };
}

/** git's mode of a symbolic link in a patch's header (before its first hunk). */
function isLinkPatch(patch: string): boolean {
  const hunk = patch.search(/^@@/m);
  const header = hunk < 0 ? patch : patch.slice(0, hunk);
  // A new, deleted or mode-changed link has a mode line; a link whose target changed has only
  // git's `index <old>..<new> 120000` (review 1 of #279).
  return (
    /^(?:new file |deleted file |old |new )?mode 120000\s*$/m.test(header) ||
    /^index [0-9a-f]+\.\.[0-9a-f]+ 120000\s*$/m.test(header)
  );
}

/** git's permission bits (`100644`: 0o644) in a header line that `line` finds; undefined: none. */
function modeIn(header: string, line: RegExp): number | undefined {
  const found = line.exec(header);
  return found?.[1] === undefined ? undefined : Number.parseInt(found[1], 8);
}

/**
 * git's permission bits of the file in a patch's header (before its first hunk): of a new and a
 * deleted file, and of a modified one before and after it (`old mode`, `new mode`; without a mode
 * change the `index a..b 100755` line's).
 */
function headerModes(patch: string): {
  newFile?: number;
  deletedFile?: number;
  before?: number;
  after?: number;
} {
  const hunk = patch.search(/^@@/m);
  const header = hunk < 0 ? patch : patch.slice(0, hunk);
  const index = modeIn(header, /^index [0-9a-f]+\.\.[0-9a-f]+ 100([0-7]{3})\s*$/m);
  const modes: { newFile?: number; deletedFile?: number; before?: number; after?: number } = {};
  const set = (key: keyof typeof modes, mode: number | undefined) => {
    if (mode !== undefined) modes[key] = mode;
  };
  set('newFile', modeIn(header, /^new file mode 100([0-7]{3})\s*$/m));
  set('deletedFile', modeIn(header, /^deleted file mode 100([0-7]{3})\s*$/m));
  set('before', modeIn(header, /^old mode 100([0-7]{3})\s*$/m) ?? index);
  set('after', modeIn(header, /^new mode 100([0-7]{3})\s*$/m) ?? index);
  return modes;
}

/** A mode worth setting on a file created again: not the usual 0o644 (which the umask gives). */
const unusual = (mode: number | undefined) => (mode === 0o644 ? undefined : mode);

/** A text that is no UTF-8 text now: a NUL near its start, or U+FFFD for bytes that are no UTF-8. */
const notText = (text: string) => isBinary(text) || text.includes('\uFFFD');

/**
 * What a discard of a change would do with its file as it is now (SPEC-CHG-05): pure, from
 * OpenCode's whole-file patch and the file. A step's texts keep a BOM as the patch and the file
 * have it; the host keeps the file's own BOM.
 */
export function planDiscard(patches: ChangePatches, now: DiskFile): Plan {
  const refused = (reason: Refusal): Plan => ({ kind: 'refused', reason });
  const { change, whole } = patches;
  if (change.binary || change.truncated || change.noBefore === true || !whole) {
    return refused('useRevert');
  }
  if (isLinkPatch(whole.patch)) return refused('useRevert');
  const parsed = parsePatch(whole.patch, DISCARD_LIMITS);
  const file: FilePatch | undefined =
    parsed.ok && parsed.value.length === 1 ? parsed.value[0] : undefined;
  if (!file || file.binary) return refused('useRevert');
  // The patch must be the change's own file: no rename, no path that is not confined, no header
  // path other than the change's (review 1 of #279).
  if (file.unsafePath === true || file.renameFrom !== undefined || file.renameTo !== undefined) {
    return refused('useRevert');
  }
  for (const named of [file.oldPath, file.newPath]) {
    if (named !== undefined && named !== change.path) return refused('useRevert');
  }
  // The patch must say what the change says (git's headers: OpenCode's patches have them, P1).
  if (change.kind === 'added' ? !file.isNew : file.isNew) return refused('useRevert');
  if (change.kind === 'deleted' ? !file.isDeleted : file.isDeleted) return refused('useRevert');
  // A mode-only change: nothing to restore.
  if (change.kind === 'modified' && file.hunks.length === 0) return refused('useRevert');
  if (now.state === 'link' || now.state === 'unreadable') return refused('useRevert');
  if (now.state === 'text') {
    if (now.dirty) return refused('unsaved');
    if (notText(now.text) || mixedLineEnds(now.text)) return refused('useRevert');
  }
  const current = now.state === 'text' ? now.text : '';
  const applied = reverseApply(current, file, DISCARD_LIMITS);
  if (applied.status === 'error') return refused('useRevert');
  const modes = headerModes(whole.patch);
  // A missing file created again gets its permission bits from before the change (review 2).
  const mode = unusual(change.kind === 'deleted' ? modes.deletedFile : modes.before);
  /** An edit that takes out a mode change too: the old bits, and the new ones for its Undo. */
  const modeChange =
    modes.before !== undefined && modes.after !== undefined && modes.before !== modes.after
      ? { mode: modes.before, undoMode: modes.after }
      : {};
  /**
   * The modal's restore: the whole "before" side over the file, or as a new file if it is gone.
   * A file that already holds it needs no write and no question.
   */
  const restore = (): Plan => {
    const text = beforeSide(file);
    if (text === undefined) return refused('useRevert');
    if (now.state === 'missing') {
      return { kind: 'conflict', step: { kind: 'create', text, ...(mode ? { mode } : {}) } };
    }
    if (text === current) return { kind: 'clean' };
    return checked({
      kind: 'conflict',
      step: { kind: 'edit', expected: current, text, ...modeChange },
    });
  };
  switch (change.kind) {
    case 'added': {
      if (now.state === 'missing') return { kind: 'clean' };
      // Deleted only as a whole: the file holds just the agent's lines (review of #256).
      if (applied.status === 'applied' && applied.text === '' && file.isNew) {
        const was = unusual(modes.newFile);
        return {
          kind: 'clean',
          step: { kind: 'delete', expected: current, ...(was ? { mode: was } : {}) },
        };
      }
      return refused('changedSince');
    }
    case 'deleted':
      if (now.state === 'missing' && applied.status === 'applied') {
        return {
          kind: 'clean',
          step: { kind: 'create', text: applied.text, ...(mode ? { mode } : {}) },
        };
      }
      return restore();
    case 'modified':
      if (now.state === 'missing') return restore();
      if (applied.status === 'applied') {
        return checked({
          kind: 'clean',
          step: { kind: 'edit', expected: current, text: applied.text, ...modeChange },
        });
      }
      return restore();
  }
}

/**
 * An edit whose new text VS Code's editor would change goes to Revert: mixed line ends, and a BOM
 * the text gains or loses (the document keeps the file's BOM; review 1 of #279).
 */
function checked(plan: Plan): Plan {
  if (plan.kind === 'refused' || plan.step?.kind !== 'edit') return plan;
  const { expected, text } = plan.step;
  if (
    notText(text) ||
    mixedLineEnds(text) ||
    mixedLineEnds(expected + text) ||
    expected.startsWith(BOM) !== text.startsWith(BOM)
  ) {
    return { kind: 'refused', reason: 'useRevert' };
  }
  return plan;
}

/**
 * The paths a note names: each as a JSON string (a quote or a line break in a path stays inside
 * it), at most `MAX_NOTE_PATHS`, then "and N more".
 */
function pathList(paths: readonly string[]): string {
  const shown = paths.slice(0, MAX_NOTE_PATHS).map((path) => JSON.stringify(path));
  const more = paths.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${String(more)} more` : shown.join(', ');
}

/**
 * The note to the agent (SPEC-CHG-05): the discarded paths (`pathList`). `altered`: files that
 * saving changed again (a save participant such as format on save): the note says so rather than
 * "back to before". `later`: files whose restore also took out the changes of later messages
 * (review 2 of #279). English: it is for the model. Undefined for no path.
 */
export function discardNote(
  paths: readonly string[],
  altered: readonly string[] = [],
  later: readonly string[] = [],
): string | undefined {
  if (paths.length === 0) return undefined;
  const list = pathList(paths);
  const note =
    paths.length === 1
      ? `The user discarded your changes to ${list}; the file is back to its content before your change.`
      : `The user discarded your changes to ${String(paths.length)} files: ${list}; the files are back to their content before your changes.`;
  const also =
    later.length === 0
      ? ''
      : ` This also took out your changes to ${pathList(later)} from later messages.`;
  if (altered.length === 0) return `${note}${also}`;
  return `${note}${also} Saving changed ${pathList(altered)} again (a formatter, for example), so ${altered.length === 1 ? 'it is' : 'they are'} not exactly as before.`;
}

/**
 * The note after Undo of a discard (review 1 of #279: the agent was told of the discard, so it is
 * told its changes are back; one place to drop it if the owner decides otherwise).
 */
export function undoNote(paths: readonly string[]): string | undefined {
  if (paths.length === 0) return undefined;
  const list = pathList(paths);
  return paths.length === 1
    ? `The user undid the discard of your changes to ${list}; the file has your change again.`
    : `The user undid the discard of your changes to ${String(paths.length)} files: ${list}; the files have your changes again.`;
}

/** At most this many problems are named in one warning; the rest are counted. */
const MAX_PROBLEMS = 10;

/** Discard all (#235) names at most this many of the files it left; the rest are counted. */
export const MAX_BATCH_NAMED = 3;

/** A change one discard took out, and what puts it back. */
interface Discarded {
  /** The session of its turn (#303), if not the burst's. */
  session?: string;
  turn: string;
  path: string;
  file: string;
  /** The state before the discard, set again by Undo. */
  state: ReviewState;
  /** The states of the turns and the task it overwrites, put back as they were (#293). */
  before?: readonly { turn: string; state: ReviewState }[];
  /** What the discard wrote; none: the file already was as before the change. */
  step?: Step;
  /** Saving changed the file again (`altered`). */
  altered?: true;
  /**
   * A later turn's change to the file that the restore of an earlier turn's "before" side took
   * out too (review 2 of #279): discarded with it, nothing of its own written or put back.
   */
  also?: true;
  /**
   * A change of a path more than one session changed (#303): taken out by the one write of the
   * entry named here, and put back only with it.
   */
  with?: Discarded;
  /** The step that puts the file back as it was before the discard; none: nothing to put back. */
  undo?: Step;
}

/**
 * A change's "before" file from its whole-file patch (review 2 of #303): missing for an added
 * file; undefined if it is not known.
 */
function beforeFile(patches: ChangePatches): DiskFile | undefined {
  const { whole } = patches;
  if (!whole) return undefined;
  const parsed = parsePatch(whole.patch, DISCARD_LIMITS);
  const file = parsed.ok && parsed.value.length === 1 ? parsed.value[0] : undefined;
  if (!file || file.binary) return undefined;
  if (file.isNew) return { state: 'missing' };
  const text = beforeSide(file);
  return text === undefined ? undefined : { state: 'text', text, dirty: false };
}

/** The same file: both missing, or both the same text. */
function sameFile(a: DiskFile, b: DiskFile): boolean {
  if (a.state === 'missing' || b.state === 'missing') return a.state === b.state;
  return a.state === 'text' && b.state === 'text' && a.text === b.text;
}

/** A change's whole-file patch, parsed: one text file; undefined otherwise (#332). */
function wholeFile(patches: ChangePatches): FilePatch | undefined {
  const { change, whole } = patches;
  if (change.binary || change.truncated || !whole) return undefined;
  const parsed = parsePatch(whole.patch, DISCARD_LIMITS);
  const file = parsed.ok && parsed.value.length === 1 ? parsed.value[0] : undefined;
  return file && !file.binary ? file : undefined;
}

/**
 * Whether a subagent's change of a file is no longer in it (#332, M6 of review 1 of #322): from
 * the file now, the subagent's whole-file patch (`source`) and the main session's change of the
 * same file in the task (`root`), which the main session's revert restored. Only where it is
 * clear:
 * - the file is exactly the subagent's "before" side (no file for an added one); or
 * - the file is exactly the main session's "before" side (the file before the task: the revert
 *   restored it to the start of the main session's step, which a subagent's write during or after
 *   that step came after, P8) and the subagent's change does not reverse-apply to it (its "after"
 *   lines are not found: `noMatch`; they would be, had the subagent written before that step).
 * Anything else is still in the file (over-mark, never under-mark): unsaved changes in an editor, a
 * file that is not read or no text, a link, a binary or truncated change, a patch that does not
 * parse or apply, and a search that found the lines twice (`ambiguous`) or ran out of its budget
 * (`searchLimit`, review 1 of #338, N1). `limits` is for tests (default `DISCARD_LIMITS`).
 */
export function outOfFile(
  source: ChangePatches,
  root: ChangePatches | undefined,
  now: DiskFile,
  limits: ApplyOptions = DISCARD_LIMITS,
): boolean {
  if (now.state !== 'missing' && now.state !== 'text') return false;
  if (now.state === 'text' && now.dirty) return false;
  const own = wholeFile(source);
  if (!own) return false;
  const before = beforeFile(source);
  if (before !== undefined && sameFile(now, before)) return true;
  if (!root || root.change.path !== source.change.path || !wholeFile(root)) return false;
  const start = beforeFile(root);
  if (start === undefined || !sameFile(now, start)) return false;
  if (now.state === 'missing') return true;
  const applied = reverseApply(now.text, own, limits);
  return applied.status === 'conflict' && applied.reason === 'noMatch';
}

/** The file a clean step leaves (#303: the next change of a shared path is planned on it). */
function afterStep(step: Step): DiskFile {
  return step.kind === 'delete'
    ? { state: 'missing' }
    : { state: 'text', text: step.text, dirty: false };
}

/**
 * One step from `now` to `end` for the clean steps of a shared path (#303), in their order; no
 * step: nothing to write. Permission bits: those the last step sets, and those the first one's Undo
 * sets again.
 */
function joinSteps(now: DiskFile, end: DiskFile, steps: readonly Step[]): Plan {
  const [first] = steps;
  if (!first) return { kind: 'clean' };
  if (steps.length === 1) return { kind: 'clean', step: first };
  const mode = steps.findLast((step) => step.mode !== undefined)?.mode;
  const modeOf = mode === undefined ? {} : { mode };
  if (now.state === 'text' && end.state === 'text') {
    if (now.text === end.text) return { kind: 'clean' };
    const undoMode = first.kind === 'edit' ? first.undoMode : undefined;
    return checked({
      kind: 'clean',
      step: {
        kind: 'edit',
        expected: now.text,
        text: end.text,
        ...modeOf,
        ...(undoMode === undefined ? {} : { undoMode }),
      },
    });
  }
  if (now.state === 'missing' && end.state === 'text') {
    return { kind: 'clean', step: { kind: 'create', text: end.text, ...modeOf } };
  }
  if (now.state === 'text' && end.state === 'missing') {
    const was = steps.find((step) => step.kind === 'delete')?.mode;
    return {
      kind: 'clean',
      step: { kind: 'delete', expected: now.text, ...(was === undefined ? {} : { mode: was }) },
    };
  }
  if (now.state === 'missing' && end.state === 'missing') return { kind: 'clean' };
  return { kind: 'refused', reason: 'useRevert' };
}

/** The step that undoes `step`, from what the file was before it. */
function undoOf(step: Step, was: DiskFile): Step | undefined {
  switch (step.kind) {
    case 'edit':
      return {
        kind: 'edit',
        expected: step.text,
        text: step.expected,
        ...(step.undoMode === undefined ? {} : { mode: step.undoMode }),
        ...(step.mode === undefined ? {} : { undoMode: step.mode }),
      };
    case 'create':
      // The file the discard created (a deleted one) goes again, if it is still as created.
      return { kind: 'delete', expected: step.text, ...(step.mode ? { mode: step.mode } : {}) };
    case 'delete':
      return was.state === 'text'
        ? { kind: 'create', text: was.text, ...(step.mode ? { mode: step.mode } : {}) }
        : undefined;
  }
}

/**
 * The order of a burst (review 1 of #279): each change once; the changes of one file newest turn
 * first (OpenCode's message IDs ascend with time), so each reverse apply meets the text it made.
 * A task's key counts by its last user turn, so the sets of a task's sources (#303: the root's and
 * its subagents', each in its own session) go newest first too.
 */
function burstOrder(changes: readonly ChangeRef[]): ChangeRef[] {
  const byPath = new Map<string, Map<string, ChangeRef>>();
  for (const change of changes) {
    let refs = byPath.get(change.path);
    if (!refs) {
      refs = new Map();
      byPath.set(change.path, refs);
    }
    const id = JSON.stringify([change.session ?? '', change.turn]);
    if (!refs.has(id)) refs.set(id, change);
  }
  const last = (turn: string) => {
    const range = splitRange(turn);
    return range.to ?? range.turn;
  };
  return [...byPath.values()].flatMap((refs) =>
    [...refs.values()].sort((a, b) => {
      const [x, y] = [last(a.turn), last(b.turn)];
      return isBefore(y, x) ? -1 : isBefore(x, y) ? 1 : 0;
    }),
  );
}

/** The session a change of a burst for `sessionID` belongs to (#303). */
const ownerOf = (sessionID: string, change: { session?: string }) => change.session ?? sessionID;

/** The lookup of a session's files; undefined: none. */
type Lookup = ((path: string) => Promise<WorkspaceFile | undefined>) | undefined;

/** A review state to write: of a turn of the burst's session or, with `session`, of another. */
interface StateEntry {
  session?: string;
  turn: string;
  path: string;
  state: ReviewState;
}

/** The entries by the session they belong to, the burst's own first. */
function bySession<T extends { session?: string }>(
  sessionID: string,
  entries: readonly T[],
): Map<string, T[]> {
  const groups = new Map<string, T[]>([[sessionID, []]]);
  for (const entry of entries) {
    const owner = ownerOf(sessionID, entry);
    let list = groups.get(owner);
    if (!list) {
      list = [];
      groups.set(owner, list);
    }
    list.push(entry);
  }
  for (const [owner, list] of groups) if (list.length === 0) groups.delete(owner);
  return groups;
}

/** Accept and Discard (SPEC-CHG-05): what the chat editors and the commands run. */
export class ReviewActions {
  /** One discard (or undo) at a time per session. */
  private readonly running = new Set<string>();

  constructor(private readonly deps: ReviewActionsDeps) {}

  /**
   * Accept (FR-CHG-03): the state `accepted` for the changes of an ended turn that are not
   * discarded, in one metadata write per burst. A failed write warns.
   */
  async accept(sessionID: string, changes: readonly ChangeRef[]): Promise<void> {
    const { source, log, ui } = this.deps;
    const t = this.deps.t;
    // By session and turn (#303: a task row's subagents' changes go to their own sessions).
    const byTurn = new Map<
      string,
      { session: string; turn: string; files: Map<string, ReviewState> }
    >();
    for (const change of changes) {
      const { turn, path } = change;
      const owner = ownerOf(sessionID, change);
      if (source.running(owner, turn)) continue;
      if (source.stateOf(owner, turn, path) !== 'unreviewed') continue;
      const id = JSON.stringify([owner, turn]);
      let one = byTurn.get(id);
      if (!one) {
        one = { session: owner, turn, files: new Map() };
        byTurn.set(id, one);
      }
      one.files.set(path, 'accepted');
    }
    if (byTurn.size === 0) return;
    try {
      await Promise.all(
        [...byTurn.values()].map((one) => source.setStates(one.session, one.turn, one.files)),
      );
    } catch (error) {
      log.warn(
        `Could not accept changes of session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`,
      );
      ui.warn(t('The review state could not be saved.'));
    }
  }

  /**
   * Whether each subagent's change of a task row (each naming its session) is no longer in its file
   * (#332): `outOfFile` with the file as it is now, found from the Git root of the main session's
   * folder, and the main session's change of the same path in the task `rootTurn`. False for one
   * whose file or patches cannot be read; nothing is written.
   */
  async outOfFile(
    rootID: string,
    rootTurn: string,
    changes: readonly ChangeRef[],
  ): Promise<boolean[]> {
    const { source, files } = this.deps;
    const resolve = await this.lookup(rootID);
    const found: boolean[] = [];
    for (const change of changes) {
      try {
        const file = resolve ? await resolve(change.path) : undefined;
        const own = file
          ? await source.patches(ownerOf(rootID, change), change.turn, change.path)
          : undefined;
        if (!file || !own) {
          found.push(false);
          continue;
        }
        const root = await source.patches(rootID, rootTurn, change.path);
        found.push(outOfFile(own, root, await files.read(file.file)));
      } catch {
        found.push(false);
      }
    }
    return found;
  }

  /**
   * Discard (SPEC-CHG-05) of 1..n changes of a session, one after the other (`burstOrder`): each
   * refused, asked or written as `planDiscard` says, checked again right before its write; then
   * one note and one metadata write for those it took out, one warning that names every problem,
   * and a message with Undo. A change that fails on its way does not stop the ones before it from
   * being recorded.
   *
   * `batch` (Discard all of a task result, #235): a change that conflicts is skipped, not asked
   * about, and so is every change that cannot be discarded (unsaved changes, Revert must restore
   * it); `skipped` names the files the caller left out for that reason. The message then says "N
   * discarded, M not discarded" and names up to `MAX_BATCH_NAMED` of them; only what stops the
   * burst (busy, not connected) and what happened to a discarded file (format on save) warn.
   */
  async discard(
    sessionID: string,
    changes: readonly ChangeRef[],
    options: { batch?: { skipped: readonly string[] } } = {},
  ): Promise<void> {
    const { ui } = this.deps;
    const t = this.deps.t;
    const { batch } = options;
    if (changes.length === 0 && !batch) return;
    if (this.running.has(sessionID)) {
      ui.warn(t('A discard in this session is already on its way.'));
      return;
    }
    this.running.add(sessionID);
    const done: Discarded[] = [];
    const problems: string[] = [];
    const left: string[] = [...(batch?.skipped ?? [])];
    // #333: paths a subagent with no change of its own here (deleted since, or one of "N more")
    // changed too; the message names what stays of them.
    const kept = new Set(changes.filter((one) => one.subagentToo === true).map((one) => one.path));
    try {
      await this.discardAll(
        sessionID,
        burstOrder(changes),
        done,
        problems,
        batch ? left : undefined,
      );
    } finally {
      try {
        if (batch) await this.finishBatch(sessionID, done, left, kept);
        else if (done.length > 0) await this.finish(sessionID, done, undefined, kept);
        else if (problems.length === 0) this.discardedAlready(sessionID, changes);
      } finally {
        this.warnAll(problems);
        this.running.delete(sessionID);
      }
    }
  }

  /**
   * A row Discard that took nothing out, of a file whose main session's change is discarded already
   * while a subagent's part of it under the main session is open (#333, review 1 of #335, M2): says
   * so, instead of doing nothing without a word. Only Accept resolves that part.
   */
  private discardedAlready(sessionID: string, changes: readonly ChangeRef[]): void {
    const { source, ui, t } = this.deps;
    const found = changes.find(
      (one) =>
        one.subagentToo === true &&
        source.stateOf(ownerOf(sessionID, one), one.turn, one.path) === 'discarded',
    );
    if (!found) return;
    void ui.info(
      t(
        'The main session’s change to {0} is discarded already, but a subagent’s change to it is still to review: accept it.',
        nameOf(found.path),
      ),
    );
  }

  /** The root of the session's tree (#303): a subagent's discard is one state with its root's. */
  private rootOf(sessionID: string): string {
    return this.deps.store.ancestry?.(sessionID).at(-1) ?? sessionID;
  }

  /** Busy (any session of the root's tree, #303) or not connected: nothing is read or written. */
  private refusal(sessionID: string, undo = false): string | undefined {
    const t = this.deps.t;
    const root = this.rootOf(sessionID);
    // A subagent's chat whose own sessions are idle: its Stop does not stop the main session, so
    // the message names it (review 2 of #303, N3).
    if (
      root !== sessionID &&
      !this.deps.store.treeBusy(sessionID) &&
      this.deps.store.treeBusy(root)
    ) {
      return undo
        ? t('Stop the main session first to undo the discard.')
        : t('Stop the main session first to discard.');
    }
    if (this.deps.store.treeBusy(root)) {
      return undo
        ? t('Stop the agent first to undo the discard.')
        : t('Stop the agent first to discard.');
    }
    if (!this.deps.client()) return t('Not connected to OpenCode.');
    return undefined;
  }

  /**
   * What tells that the session worked or was reverted since a discard: its messages (count and
   * last) and a staged revert. Undo goes only while it is the same.
   */
  private signature(sessionID: string): string {
    const { store } = this.deps;
    const messages = store.messages(sessionID);
    const revert = store.session(sessionID)?.revert?.messageID ?? '';
    return JSON.stringify([messages.length, messages.at(-1)?.id ?? '', revert]);
  }

  /** One warning for all problems of a burst: each sentence, at most `MAX_PROBLEMS`. */
  private warnAll(problems: readonly string[]): void {
    if (problems.length === 0) return;
    const t = this.deps.t;
    const shown = problems.slice(0, MAX_PROBLEMS);
    const more = problems.length - shown.length;
    this.deps.ui.warn(
      more > 0 ? `${shown.join(' ')} ${t('And {0} more.', more)}` : shown.join(' '),
    );
  }

  /** The lookup of the session's files, from the Git root of its folder; undefined: none. */
  private async lookup(
    sessionID: string,
  ): Promise<((path: string) => Promise<WorkspaceFile | undefined>) | undefined> {
    const { files, store } = this.deps;
    const directory = store.session(sessionID)?.directory;
    if (directory === undefined) return undefined;
    try {
      const root = await files.root(directory);
      if (root === undefined) return undefined;
      const resolve = await files.resolver(root);
      return async (path) => {
        // The write target is the change's own path, and only a confined one (#256).
        if (!isConfinedPath(path)) return undefined;
        try {
          return await resolve(path);
        } catch {
          return undefined;
        }
      };
    } catch {
      return undefined;
    }
  }

  private async discardAll(
    sessionID: string,
    changes: readonly ChangeRef[],
    done: Discarded[],
    problems: string[],
    /** Batch (#235): the paths not discarded go here, their problems are not warned of. */
    left?: string[],
  ): Promise<void> {
    const { log } = this.deps;
    const t = this.deps.t;
    const refused = this.refusal(sessionID);
    if (refused !== undefined) {
      problems.push(refused);
      return;
    }
    // The lookup of each session's files (#303: a subagent's session has its own folder).
    const lookups = new Map<
      string,
      Promise<((path: string) => Promise<WorkspaceFile | undefined>) | undefined>
    >();
    const lookupOf = (owner: string) => {
      let found = lookups.get(owner);
      if (!found) {
        found = this.lookup(owner);
        lookups.set(owner, found);
      }
      return found;
    };
    // A path changed by more than one session (#303: a task row's main session and subagents) goes
    // as one unit, all or nothing (review 1 of #303, B1 and M1); every other change on its own.
    const owners = new Map<string, Set<string>>();
    for (const change of changes) {
      const set = owners.get(change.path) ?? new Set<string>();
      set.add(ownerOf(sessionID, change));
      owners.set(change.path, set);
    }
    const units: { path: string; refs: ChangeRef[]; shared: boolean }[] = [];
    for (const change of changes) {
      const shared = (owners.get(change.path)?.size ?? 0) > 1;
      const last = units.at(-1);
      if (shared && last?.shared && last.path === change.path) last.refs.push(change);
      else units.push({ path: change.path, refs: [change], shared });
    }
    for (const [index, unit] of units.entries()) {
      const stop = this.refusal(sessionID);
      if (stop !== undefined) {
        problems.push(stop);
        left?.push(...units.slice(index).map((each) => each.path));
        break;
      }
      const before = { done: done.length, problems: problems.length };
      try {
        const [change] = unit.refs;
        if (unit.shared) await this.discardShared(sessionID, unit.refs, lookupOf, done, problems);
        else if (change) {
          const resolve = await lookupOf(ownerOf(sessionID, change));
          await this.discardOne(sessionID, change, resolve, done, problems, left !== undefined);
        }
      } catch (error) {
        log.warn(
          `Discard in session ${sessionID} failed: ${error instanceof Error ? error.name : 'error'}`,
        );
        problems.push(t('Could not write {0}.', nameOf(unit.path)));
      }
      const taken = done
        .slice(before.done)
        .some((each) => each.also !== true && each.path === unit.path);
      if (left && !taken) {
        // Not discarded: named in the batch's message, not warned of one by one.
        problems.splice(before.problems);
        left.push(unit.path);
      }
    }
    log.debug(
      `Discard in session ${sessionID}: ${String(done.length)} of ${String(changes.length)} files`,
    );
  }

  /**
   * A path that more than one session changed (#303: the main session's and its subagents' changes
   * of a task row, whose patches may overlap, P8): planned in memory, each change's reverse apply
   * on the text the one before left (burst order), and written in one step only if every one comes
   * out cleanly. One that conflicts or is refused leaves the file and every state as they are: no
   * restore is offered, and the problem names the file (review 1 of #303, B1 and M1).
   */
  private async discardShared(
    sessionID: string,
    refs: readonly ChangeRef[],
    lookupOf: (owner: string) => Promise<Lookup>,
    done: Discarded[],
    problems: string[],
  ): Promise<void> {
    const { source, files } = this.deps;
    const t = this.deps.t;
    const path = refs[0]?.path ?? '';
    const name = nameOf(path);
    const planned: {
      change: ChangeRef;
      owner: string;
      state: ReviewState;
      patches: ChangePatches;
      resolve: Lookup;
    }[] = [];
    let file: string | undefined;
    for (const change of refs) {
      const owner = ownerOf(sessionID, change);
      if (source.running(owner, change.turn)) continue;
      const state = source.stateOf(owner, change.turn, path);
      if (state === 'discarded') continue;
      const patches = await source.patches(owner, change.turn, path);
      if (!patches) {
        problems.push(t('{0}: this change is no longer available.', name));
        return;
      }
      const resolve = await lookupOf(owner);
      const found = resolve ? await resolve(path) : undefined;
      if (!found || (file !== undefined && found.file !== file)) {
        problems.push(t('{0} is not in a workspace folder, so it is not discarded.', name));
        return;
      }
      file = found.file;
      planned.push({ change, owner, state, patches, resolve });
    }
    if (file === undefined) return;
    const target = file;
    // The main session's change of a task row: its "before" side is the file before the task, which
    // holds no change of any of the row's sources (review 2 of #303, M1: P8).
    const main =
      this.rootOf(sessionID) === sessionID
        ? planned.find((each) => each.owner === sessionID)
        : undefined;
    const start = main ? beforeFile(main.patches) : undefined;
    const plan = (now: DiskFile): Plan | 'overlap' => {
      const steps: Step[] = [];
      let text = now;
      for (const each of [...planned, undefined]) {
        // P8: once the main session's reverse gives exactly the file before the task, every
        // source's change is out; "applies cleanly" alone is not enough (hunks apply with offsets).
        if (main && start) {
          const whole = planDiscard(main.patches, text);
          if (whole.kind === 'clean') {
            const end = whole.step ? afterStep(whole.step) : text;
            if (sameFile(end, start)) {
              if (whole.step) steps.push(whole.step);
              return joinSteps(now, end, steps);
            }
          }
        }
        if (!each) break;
        const one = planDiscard(each.patches, text);
        if (one.kind === 'refused') return one;
        if (one.kind === 'conflict') return 'overlap';
        if (one.step) {
          steps.push(one.step);
          text = afterStep(one.step);
        }
      }
      return joinSteps(now, text, steps);
    };
    const was = await files.read(target);
    const first = plan(was);
    if (first === 'overlap') {
      problems.push(
        t('{0} is not discarded: the changes of the sessions of this task to it overlap.', name),
      );
      return;
    }
    if (first.kind !== 'clean') {
      if (first.kind === 'refused') problems.push(this.refusalText(first.reason, name));
      return;
    }
    // Checked again right before the write: still idle, the same file, still what was read.
    const again = this.refusal(sessionID);
    if (again !== undefined) {
      problems.push(again);
      return;
    }
    for (const each of planned) {
      const recheck = each.resolve ? await each.resolve(path) : undefined;
      if (recheck?.file !== target) {
        problems.push(t('{0} is not in a workspace folder, so it is not discarded.', name));
        return;
      }
    }
    const now = await files.read(target);
    const second = plan(now);
    if (second === 'overlap' || !sameStep(first, second)) {
      problems.push(t('{0} changed while it was discarded. Nothing was written.', name));
      return;
    }
    const entries: Discarded[] = planned.map(({ change, owner, state }) => {
      const entry: Discarded = { turn: change.turn, path, file: target, state };
      if (owner !== sessionID) entry.session = owner;
      const before = source.statesBefore?.(owner, change.turn, path);
      if (before) entry.before = before;
      return entry;
    });
    // The entry that holds the write goes last: Undo, newest first, writes it before the others.
    const holder = entries.at(-1);
    const { step } = first;
    if (step && holder) {
      const outcome = await this.write(target, step);
      if (outcome !== 'done' && outcome !== 'altered' && outcome !== 'modeLost') {
        problems.push(this.writeText(outcome, name));
        return;
      }
      let undo = undoOf(step, now);
      if (outcome === 'modeLost') {
        problems.push(t('{0} was written, but its permission bits could not be set.', name));
      }
      if (outcome === 'altered') {
        problems.push(
          t(
            '{0} was saved, but saving changed it again (format on save, for example). Check the file.',
            name,
          ),
        );
        if (step.kind === 'edit') {
          const later = await files.read(target);
          undo =
            later.state === 'text' && !later.dirty && undo?.kind === 'edit'
              ? { ...undo, expected: later.text }
              : undefined;
        }
      }
      for (const entry of entries) {
        entry.step = step;
        if (outcome === 'altered') entry.altered = true;
        if (entry !== holder) entry.with = holder;
      }
      if (undo) holder.undo = undo;
    }
    done.push(...entries);
  }

  /** One change of a burst: refused, asked, checked again, written; recorded in `done`. */
  private async discardOne(
    sessionID: string,
    change: ChangeRef,
    resolve: ((path: string) => Promise<WorkspaceFile | undefined>) | undefined,
    done: Discarded[],
    problems: string[],
    /** Discard all (#235): a conflict is skipped, not asked about. */
    batch = false,
  ): Promise<void> {
    const { source, files, ui } = this.deps;
    const t = this.deps.t;
    const { turn, path } = change;
    // The session of the change (#303: a subagent's change of a task row): its turns, its states.
    const owner = ownerOf(sessionID, change);
    const name = nameOf(path);
    if (source.running(owner, turn)) return;
    const state = source.stateOf(owner, turn, path);
    if (state === 'discarded') return;
    const patches = await source.patches(owner, turn, path);
    if (!patches) {
      problems.push(t('{0}: this change is no longer available.', name));
      return;
    }
    const found = resolve ? await resolve(path) : undefined;
    if (!found) {
      problems.push(t('{0} is not in a workspace folder, so it is not discarded.', name));
      return;
    }
    const plan = planDiscard(patches, await files.read(found.file));
    if (plan.kind === 'refused') {
      problems.push(this.refusalText(plan.reason, name));
      return;
    }
    if (plan.kind === 'conflict' && batch) return;
    // A reverted task's row (#322, review 1 B1): its revert may have taken the change out already,
    // and a restore would write the main session's reverted change back. Not discarded.
    if (plan.kind === 'conflict' && change.reverted === true) {
      problems.push(
        t(
          '{0} is not discarded: it changed since, and the revert may have taken this change out already.',
          name,
        ),
      );
      return;
    }
    // A restore of the whole "before" side also takes out the changes of later turns to the file:
    // they are discarded with it, and the modal says so (review 2 of #279).
    const later =
      plan.kind === 'conflict'
        ? source
            .laterTurns(owner, turn, path)
            .filter(
              (each) =>
                !source.running(owner, each) &&
                source.stateOf(owner, each, path) !== 'discarded' &&
                !done.some(
                  (entry) =>
                    ownerOf(sessionID, entry) === owner &&
                    entry.turn === each &&
                    entry.path === path,
                ),
            )
        : [];
    if (plan.kind === 'conflict') {
      const go = t('Restore the content before this change (overwrites later changes)');
      const asked = await ui.confirm(
        t('The change to {0} cannot be taken out on its own: the file changed since.', name),
        later.length === 0
          ? t('Restoring writes the whole file as it was before this change.')
          : plural(
              later.length,
              {
                one: t(
                  'Restoring writes the whole file as it was before this change. That also discards the changes to it from {0} later message.',
                  later.length,
                ),
                other: t(
                  'Restoring writes the whole file as it was before this change. That also discards the changes to it from {0} later messages.',
                  later.length,
                ),
              },
              this.deps.language ?? 'en',
            ),
        go,
      );
      if (!asked) return;
    }
    // Checked again right before the write: still idle, the same file, still what was read.
    const again = this.refusal(sessionID);
    if (again !== undefined) {
      problems.push(again);
      return;
    }
    const recheck = resolve ? await resolve(path) : undefined;
    if (recheck?.file !== found.file) {
      problems.push(t('{0} is not in a workspace folder, so it is not discarded.', name));
      return;
    }
    const was = await files.read(found.file);
    // The write goes only as planned (and, for a conflict, as the user agreed to).
    if (!sameStep(plan, planDiscard(patches, was))) {
      problems.push(t('{0} changed while it was discarded. Nothing was written.', name));
      return;
    }
    const discarded: Discarded = { turn, path, file: found.file, state };
    if (owner !== sessionID) discarded.session = owner;
    const before = source.statesBefore?.(owner, turn, path);
    if (before) discarded.before = before;
    const { step } = plan;
    if (step) {
      const outcome = await this.write(found.file, step);
      if (outcome !== 'done' && outcome !== 'altered' && outcome !== 'modeLost') {
        problems.push(this.writeText(outcome, name));
        return;
      }
      discarded.step = step;
      let undo = undoOf(step, was);
      if (outcome === 'modeLost') {
        problems.push(t('{0} was written, but its permission bits could not be set.', name));
      }
      if (outcome === 'altered') {
        discarded.altered = true;
        problems.push(
          t(
            '{0} was saved, but saving changed it again (format on save, for example). Check the file.',
            name,
          ),
        );
        if (step.kind === 'edit') {
          // Undo puts the agent's version back over what saving made of it.
          const after = await files.read(found.file);
          undo =
            after.state === 'text' && !after.dirty && undo?.kind === 'edit'
              ? { ...undo, expected: after.text }
              : undefined;
        }
      }
      if (undo) discarded.undo = undo;
    }
    done.push(discarded);
    if (step) {
      for (const each of later) {
        done.push({
          ...(owner === sessionID ? {} : { session: owner }),
          turn: each,
          path,
          file: found.file,
          state: source.stateOf(owner, each, path),
          also: true,
        });
      }
    }
  }

  private async write(file: string, step: Step): Promise<WriteOutcome> {
    try {
      return await this.deps.files.write(file, step);
    } catch {
      return 'failed';
    }
  }

  /** Undo: the states as they were, written over whatever is there now (#293); per session. */
  private async restoreStates(sessionID: string, entries: readonly StateEntry[]): Promise<boolean> {
    const { source } = this.deps;
    if (!source.restoreStates) return this.setStates(sessionID, entries, true);
    const restore = source.restoreStates.bind(source);
    try {
      await Promise.all(
        [...bySession(sessionID, entries)].map(([owner, list]) =>
          restore(
            owner,
            list.map(({ turn, path, state }) => ({ turn, path, state })),
          ),
        ),
      );
      return true;
    } catch {
      return false;
    }
  }

  /** States back to before, by session and turn, in one metadata write per turn. */
  private async setStates(
    sessionID: string,
    entries: readonly StateEntry[],
    restore = false,
  ): Promise<boolean> {
    const byTurn = new Map<
      string,
      { session: string; turn: string; files: Map<string, ReviewState> }
    >();
    for (const entry of entries) {
      const owner = ownerOf(sessionID, entry);
      const id = JSON.stringify([owner, entry.turn]);
      let one = byTurn.get(id);
      if (!one) {
        one = { session: owner, turn: entry.turn, files: new Map() };
        byTurn.set(id, one);
      }
      one.files.set(entry.path, entry.state);
    }
    try {
      await Promise.all(
        [...byTurn.values()].map(({ session, turn, files }) =>
          restore
            ? this.deps.source.setStates(session, turn, files, { restore: true })
            : this.deps.source.setStates(session, turn, files),
        ),
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The notes of a burst (#303): the burst's session hears of every file written; each subagent
   * whose changes went, of its own files. `noteOf` gets the written paths, those saving changed
   * again and those of later turns taken out too. False if one could not be sent.
   */
  private async tellAll(
    sessionID: string,
    done: readonly Discarded[],
    noteOf: (
      paths: readonly string[],
      altered: readonly string[],
      later: readonly string[],
    ) => string | undefined,
  ): Promise<boolean> {
    const noteFor = (entries: readonly Discarded[]) => {
      // The files the discard wrote; one that already was as before needs none.
      const written = entries.filter((each) => each.step !== undefined);
      const unique = (list: readonly Discarded[]) => [...new Set(list.map((each) => each.path))];
      return noteOf(
        unique(written),
        unique(written.filter((each) => each.altered)),
        unique(entries.filter((each) => each.also)),
      );
    };
    const notes: [string, string | undefined][] = [[sessionID, noteFor(done)]];
    for (const [owner, entries] of bySession(sessionID, done)) {
      if (owner !== sessionID) notes.push([owner, noteFor(entries)]);
    }
    // A burst of a subagent's own chat: its root hears of it too (#303, review 1 M7).
    const root = this.rootOf(sessionID);
    if (!notes.some(([owner]) => owner === root)) notes.push([root, noteFor(done)]);
    const told = await Promise.all(notes.map(([owner, note]) => this.tell(owner, note)));
    return told.every(Boolean);
  }

  /** The signature of the burst's session, its root's and each subagent's whose changes it took out. */
  private signatureOf(sessionID: string, done: readonly { session?: string }[]): string {
    return JSON.stringify(
      [...bySession(sessionID, done).keys(), sessionID, this.rootOf(sessionID)]
        .filter((owner, index, all) => all.indexOf(owner) === index)
        .map((owner) => [owner, this.signature(owner)]),
    );
  }

  /** Sends a note; false if it could not. */
  private async tell(sessionID: string, note: string | undefined): Promise<boolean> {
    if (note === undefined) return true;
    try {
      const api = this.deps.client();
      if (!api) return false;
      await api.synthetic(sessionID, { text: note, resume: false });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The end of Discard all (#235): as `finish`, with the message "N discarded, M not discarded"
   * naming up to `MAX_BATCH_NAMED` of those left; nothing discarded, only that message.
   */
  private async finishBatch(
    sessionID: string,
    done: readonly Discarded[],
    left: readonly string[],
    kept: ReadonlySet<string>,
  ): Promise<void> {
    // Each path once (#303: a task row has a change per source); one not taken by every source
    // stays "not discarded".
    const unique = [...new Set(left)];
    if (done.length > 0) {
      await this.finish(sessionID, done, unique, kept);
      return;
    }
    void this.deps.ui.info(this.batchMessage(0, unique, false));
  }

  /** "3 files discarded, 2 not discarded: a.ts, b.ts." (#235); Undo's hint if it can undo. */
  private batchMessage(count: number, left: readonly string[], undoable: boolean): string {
    const t = this.deps.t;
    const language = this.deps.language ?? 'en';
    const names = left.slice(0, MAX_BATCH_NAMED).map(nameOf).join(', ');
    const named =
      left.length > MAX_BATCH_NAMED
        ? t('{0} and {1} more', names, left.length - MAX_BATCH_NAMED)
        : names;
    const text =
      left.length === 0
        ? plural(
            count,
            { one: t('{0} file discarded.', count), other: t('{0} files discarded.', count) },
            language,
          )
        : plural(
            count,
            {
              one: t('{0} file discarded, {1} not discarded: {2}.', count, left.length, named),
              other: t('{0} files discarded, {1} not discarded: {2}.', count, left.length, named),
            },
            language,
          );
    return undoable ? `${text} ${t('Undo puts them back.')}` : text;
  }

  /** The states, the note, and the message with Undo, for the changes a discard took out. */
  private async finish(
    sessionID: string,
    done: readonly Discarded[],
    /** Discard all (#235): the paths left; its message says how many. */
    left?: readonly string[],
    /**
     * Paths a subagent with no change of its own here (deleted since, or one of "N more") changed
     * too (#333): the message says what stays of them.
     */
    kept: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const { ui, log } = this.deps;
    const t = this.deps.t;
    const language = this.deps.language ?? 'en';
    // The message counts the files the user discarded; later turns taken out with one are in it.
    // A file once, however many sources of a task row changed it (#303); one left is not counted.
    const leftPaths = new Set(left);
    const firstOf = new Map<string, Discarded>();
    for (const each of done) {
      if (each.also || leftPaths.has(each.path) || firstOf.has(each.path)) continue;
      firstOf.set(each.path, each);
    }
    const own = [...firstOf.values()];
    const [saved, told] = await Promise.all([
      this.setStates(
        sessionID,
        done.map(({ session, turn, path }) => ({
          ...(session === undefined ? {} : { session }),
          turn,
          path,
          state: 'discarded' as const,
        })),
      ),
      this.tellAll(sessionID, done, discardNote),
    ]);
    log.info(`Discarded ${String(own.length)} files of a session`);
    if (!saved) {
      log.warn(`Could not save the review states of session ${sessionID}`);
      ui.warn(t('The review state could not be saved.'));
    }
    if (!told) {
      log.warn(`Could not tell the agent of session ${sessionID} about a discard`);
      ui.warn(t('The agent was not told.'));
    }
    const undoable = done.some((each) => each.undo !== undefined);
    const first = own[0];
    const said = left
      ? this.batchMessage(own.length, left, undoable)
      : own.length === 1 && first
        ? first.step?.kind === 'edit' && undoable
          ? t(
              'Discarded the changes to {0}. Undo, or Ctrl+Z in its editor, puts them back.',
              nameOf(first.path),
            )
          : undoable
            ? t('Discarded the changes to {0}. Undo puts them back.', nameOf(first.path))
            : t('Discarded the changes to {0}.', nameOf(first.path))
        : plural(
            own.length,
            undoable
              ? {
                  one: t('Discarded the changes to {0} file. Undo puts them back.', own.length),
                  other: t('Discarded the changes to {0} files. Undo puts them back.', own.length),
                }
              : {
                  one: t('Discarded the changes to {0} file.', own.length),
                  other: t('Discarded the changes to {0} files.', own.length),
                },
            language,
          );
    const note = this.keptNote(
      own.filter((each) => kept.has(each.path)),
      !left && own.length === 1,
    );
    const message = note === undefined ? said : `${said} ${note}`;
    if (!undoable) {
      void ui.info(message);
      return;
    }
    const undo = t('Undo');
    const signature = this.signatureOf(sessionID, done);
    // Not awaited: the message stays while the user works on.
    void Promise.resolve(ui.info(message, undo)).then(async (chosen) => {
      if (chosen === undo) await this.undo(sessionID, done, signature);
    });
  }

  /**
   * What a discard left of subagents whose part of a file lives under the main session (#333: one
   * deleted since, or one of "N more subagents"): their changes to these files are not known, so
   * their rows stay to review until Accept. `single`: the message names one file. Undefined if
   * none. The sentence counts files, whatever the number of subagents (review 1 of #335, N2).
   */
  private keptNote(kept: readonly Discarded[], single: boolean): string | undefined {
    const t = this.deps.t;
    const [one] = kept;
    if (!one) return undefined;
    if (single) {
      return t(
        'A subagent changed {0} too, and its change is not known: the row stays to review until you accept it.',
        nameOf(one.path),
      );
    }
    const language = this.deps.language ?? 'en';
    const count = exact(kept.length, language);
    return plural(
      kept.length,
      {
        one: t(
          '{0} of these files was also changed by a subagent whose change is not known: its row stays to review until you accept it.',
          count,
        ),
        other: t(
          '{0} of these files were also changed by a subagent whose change is not known: their rows stay to review until you accept them.',
          count,
        ),
      },
      language,
    );
  }

  /**
   * Undo of a discard (review 1 of #279: the guards of Discard): only while the session is idle
   * and connected, only if it neither worked nor was reverted since (`signature`), and per file
   * only if the review manager still lists the change, the file is looked up to the same place,
   * and it is still what the discard left. Files go back in the reverse order of the discard; the
   * states as they were; one note names the files put back. One warning names every problem.
   */
  private async undo(
    sessionID: string,
    done: readonly Discarded[],
    signature: string,
  ): Promise<void> {
    const { source, log } = this.deps;
    const t = this.deps.t;
    if (this.running.has(sessionID)) {
      this.deps.ui.warn(t('A discard in this session is already on its way.'));
      return;
    }
    this.running.add(sessionID);
    const problems: string[] = [];
    try {
      const refused = this.refusal(sessionID, true);
      if (refused !== undefined) {
        problems.push(refused);
        return;
      }
      if (signature !== this.signatureOf(sessionID, done)) {
        problems.push(
          t('The session changed since the discard, so Undo no longer puts the files back.'),
        );
        return;
      }
      // Each session's own lookup (#303: a subagent's changes of a task row).
      const lookups = new Map<string, Lookup>();
      const back: StateEntry[] = [];
      const restored: Discarded[] = [];
      const kept = new Set<Discarded>();
      for (const each of [...done].reverse()) {
        const name = nameOf(each.path);
        const stop = this.refusal(sessionID, true);
        if (stop !== undefined) {
          problems.push(stop);
          break;
        }
        const owner = ownerOf(sessionID, each);
        const session = owner === sessionID ? {} : { session: owner };
        // A change of a shared path (#303) goes back with the write that took it out, or not at all.
        if (each.with && !kept.has(each.with)) continue;
        // One that went with the holder's write is back with it: its state follows the file, not
        // a read that may fail now (review 2 of #303, N1).
        if (!each.with && !(await source.patches(owner, each.turn, each.path))) {
          problems.push(
            t('{0}: this change is no longer available, so Undo did not put it back.', name),
          );
          continue;
        }
        if (each.undo) {
          if (!lookups.has(owner)) lookups.set(owner, await this.lookup(owner));
          const resolve = lookups.get(owner);
          const found = resolve ? await resolve(each.path) : undefined;
          if (found?.file !== each.file) {
            problems.push(
              t('{0} is not in a workspace folder, so Undo did not put it back.', name),
            );
            continue;
          }
          const outcome = await this.write(each.file, each.undo);
          if (outcome !== 'done' && outcome !== 'altered' && outcome !== 'modeLost') {
            problems.push(
              outcome === 'changed'
                ? t('{0} changed since the discard, so Undo did not put it back.', name)
                : this.writeText(outcome, name),
            );
            continue;
          }
          if (outcome === 'altered') {
            problems.push(
              t(
                '{0} was saved, but saving changed it again (format on save, for example). Check the file.',
                name,
              ),
            );
          }
          if (outcome === 'modeLost') {
            problems.push(t('{0} was written, but its permission bits could not be set.', name));
          }
          restored.push(each);
        } else if (each.with && restored.includes(each.with)) {
          restored.push(each);
        }
        kept.add(each);
        // As they were before the discard, one by one (a task's turns and its own state).
        if (each.before) {
          for (const one of each.before)
            back.push({ ...session, turn: one.turn, path: each.path, state: one.state });
        } else {
          back.push({ ...session, turn: each.turn, path: each.path, state: each.state });
        }
      }
      if (back.length > 0 && !(await this.restoreStates(sessionID, back))) {
        this.deps.ui.warn(t('The review state could not be saved.'));
      }
      // `restored` holds what Undo wrote: each counts as written for its note.
      if (!(await this.tellAll(sessionID, restored, (paths) => undoNote(paths)))) {
        this.deps.ui.warn(t('The agent was not told.'));
      }
      log.info(`Undid a discard of ${String(back.length)} files of a session`);
    } finally {
      this.warnAll(problems);
      this.running.delete(sessionID);
    }
  }

  private refusalText(reason: Refusal, name: string): string {
    const t = this.deps.t;
    switch (reason) {
      case 'useRevert':
        return t('{0} cannot be discarded on its own. Use Revert to before this message.', name);
      case 'unsaved':
        return t('Save or revert your unsaved changes to {0} first.', name);
      case 'changedSince':
        return t(
          '{0} changed since the agent created it, so it is not deleted. Use Revert to before this message.',
          name,
        );
    }
  }

  private writeText(
    outcome: Exclude<WriteOutcome, 'done' | 'altered' | 'modeLost'>,
    name: string,
  ): string {
    const t = this.deps.t;
    switch (outcome) {
      case 'changed':
        return t('{0} changed while it was discarded. Nothing was written.', name);
      case 'lineEnds':
        return t('{0} cannot be discarded on its own. Use Revert to before this message.', name);
      case 'unsaved':
        return t(
          '{0} changed in its editor while it was written, so it was not saved. Check its unsaved changes.',
          name,
        );
      case 'failed':
        return t('Could not write {0}.', name);
    }
  }
}

/** Whether two plans write the same: the check right before the write. */
function sameStep(a: Plan, b: Plan): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'refused' || b.kind === 'refused') return false;
  const x = a.step;
  const y = b.step;
  if (x === undefined || y === undefined) return x === y;
  if (x.kind !== y.kind) return false;
  if (x.mode !== y.mode) return false;
  if (x.kind === 'edit' && y.kind === 'edit') {
    return x.expected === y.expected && x.text === y.text && x.undoMode === y.undoMode;
  }
  if (x.kind === 'create' && y.kind === 'create') return x.text === y.text;
  if (x.kind === 'delete' && y.kind === 'delete') return x.expected === y.expected;
  return false;
}

/**
 * The whole "before" side of a full-context patch (`sides` of patch.ts); undefined if it does not
 * rebuild, or holds U+FFFD (OpenCode's stand-in for bytes that are no UTF-8: nothing to restore).
 */
export function beforeSide(file: FilePatch): string | undefined {
  const both = sides(file, { fullContext: true });
  if (!both.ok || both.value.before.includes('\uFFFD')) return undefined;
  return both.value.before;
}
