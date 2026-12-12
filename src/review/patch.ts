// The diff engine of the review (SPEC-CHG-01, SPEC-CHG-03, SPEC-CHG-05, SPEC-CHG-02 for FR-CHG-18;
// #226): reads the unified diffs OpenCode returns as `FileDiff.Info.patch`, rebuilds both sides of a
// full-context patch, cuts it to a compact diff, lays out the whole-file view, applies a change in
// reverse for Discard, and tells text changes from binary, too large, deleted and renamed ones.
// Our own strict parser and applier, no dependency (owner decision 6 on #16).
// Pure functions and constants only: no VS Code API, no DOM, no Node.
//
// Lines are split at `\n` only. A `\r` before it stays part of the line's text, so CRLF, LF and
// mixed files come back byte for byte; a BOM is part of the first line's text. A line marked by
// `\ No newline at end of file` (any text after the backslash: the marker is localised by some
// tools) has no line break on its side, or on both sides for a context line.
//
// Strict: a hunk must hold exactly the lines its header counts; hunks come in order, do not overlap,
// and their starts agree with the lines the hunks before them add and remove; a no-newline marker
// is the last line of its side in the file. Anything else is a typed error, never a guess. Lenient
// only where every diff tool is: an empty line in a hunk is an empty context line, and old jsdiff's
// `-1,0` start of a first hunk without old lines reads as `-0,0`. Quoted git paths are unquoted; a
// quote that does not read, a header path above `MAX_PATH_LENGTH` units, and git's mode lines
// against a `---`/`+++` that is not /dev/null are `badFileHeader`. Header paths are untrusted: one
// that is not confined to the repository or names a file dangerous to write (`isConfinedPath`) is
// left out and the file flagged `unsafePath` (#255, review 1 of #256).
//
// Bounded: the text of a patch or of a file is at most `maxLength` UTF-16 units and `maxLines`
// lines (checked before the text is split; callers pass `limitsForTextSize`, the defaults are hard
// ceilings); the reverse apply searches at most `maxOffset` lines
// either side of a hunk's place and compares at most `maxWork` units in all. A hostile patch costs
// time linear in its length, never more. No function of this module throws: an unexpected failure
// is the error `internal`.

import type { components } from '../api/schema';

/** One file's change as OpenCode's diff route returns it (`GET /api/session/{id}/diff`). */
export type FileDiffInfo = components['schemas']['FileDiff.Info'];

/** How a line of a hunk reads: on both sides, only before, or only after the change. */
export type LineKind = 'context' | 'added' | 'removed';

/** A line of a hunk, without its prefix and its `\n` (a `\r` stays). */
export interface PatchLine {
  readonly kind: LineKind;
  readonly text: string;
  /** The line has no line break: it is the last of its side, followed by `\ No newline …`. */
  readonly noNewline?: true;
}

/** A hunk as its header has it: 1-based starts; a start with a count of 0 is the line before. */
export interface Hunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  /** The text after the closing `@@` (a function name in git's diffs), without the blank. */
  readonly section: string;
  readonly lines: readonly PatchLine[];
}

/**
 * One file of a patch. The paths are informational and untrusted, the patch's own text:
 * `FileDiff.Info.file` names the file. A path is only handed out when `isConfinedPath` holds for it
 * (relative, inside the repository); none is ever a write target unless it is the `file` of a
 * change of the same turn (#255).
 */
export interface FilePatch {
  /** The path of `---` (git: without `a/`); `undefined` for `/dev/null`, no header or `unsafePath`. */
  readonly oldPath?: string;
  /** The path of `+++` (git: without `b/`); `undefined` for `/dev/null`, no header or `unsafePath`. */
  readonly newPath?: string;
  /** `--- /dev/null` (quoted or not) or git's `new file mode`. */
  readonly isNew: boolean;
  /** `+++ /dev/null` (quoted or not) or git's `deleted file mode`. */
  readonly isDeleted: boolean;
  /** git's `rename from` and `rename to`. */
  readonly renameFrom?: string;
  readonly renameTo?: string;
  /**
   * A header (`diff --git`, `---`, `+++`, `rename from`, `rename to`) named a path that is not
   * confined (absolute, `..`, a control character, `.git`, a Windows device name, … as
   * `isConfinedPath` has it; also the absolute paths of a jsdiff patch of a tool call): that path is
   * left out, as if the header had none.
   */
  readonly unsafePath?: true;
  /** `Binary files … differ` or `GIT binary patch`: there are no lines to show or apply. */
  readonly binary: boolean;
  readonly hunks: readonly Hunk[];
}

export type PatchErrorCode =
  /** The argument is not what the function takes (not a string, no hunks, a bad option). */
  | 'invalidInput'
  /** Longer than `maxLength` or more lines than `maxLines`. */
  | 'tooLarge'
  /** A line that is no part of a patch where it stands. */
  | 'unexpectedLine'
  /**
   * `---` without `+++`; a header that contradicts the hunks (a new file with old lines) or git's
   * mode lines (`new file mode` with a `---` path); a quoted path that does not read; a path above
   * `MAX_PATH_LENGTH` units.
   */
  | 'badFileHeader'
  /** A hunk header that does not read `@@ -a[,b] +c[,d] @@`, or impossible numbers. */
  | 'badHunkHeader'
  /** A hunk whose lines do not match its header's counts: it ends early, or a side has more. */
  | 'hunkCount'
  /** Hunks out of order, overlapping, or with starts the hunks before them do not explain. */
  | 'hunkOrder'
  /** `\ No newline` after no line, twice on a side, or followed by more lines of that side. */
  | 'noNewlineMisplaced'
  /** More than one file where one is expected. */
  | 'multipleFiles'
  /** A binary patch: no text lines. */
  | 'binary'
  /** The hunks do not cover the file from its first line without gaps. */
  | 'notFullContext'
  /** A removed line holds U+FFFD, OpenCode's stand-in for bytes that are no UTF-8 (#225). */
  | 'lossy'
  /** A failure this module did not expect (a bug); never thrown. */
  | 'internal';

export interface PatchError {
  readonly code: PatchErrorCode;
  /** English, for the log only; never shown to the user. */
  readonly message: string;
  /** The 1-based line of the patch text it is about, where there is one. */
  readonly line?: number;
}

export type PatchResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: PatchError };

/**
 * Bounds for the text of a patch or a file. Callers pass the bounds of `limitsForTextSize` (from
 * `opencode.diff.maxTextSizeKB`); the defaults are hard ceilings that no option raises.
 */
export interface PatchLimits {
  /** At most this many UTF-16 units. */
  readonly maxLength?: number;
  /** At most this many lines. */
  readonly maxLines?: number;
}

/**
 * The ceiling of `maxLength`, 32 Mi units. A patch this long costs some hundred MB of heap to parse
 * and apply: callers pass the smaller bounds of `limitsForTextSize`. The ceiling binds from about
 * 8 MiB of `opencode.diff.maxTextSizeKB` on (4 units per byte), and the line ceiling from about
 * 1,000 KB (2 lines per byte): above those, a file under `maxTextSizeKB` whose every line changed
 * can still have a patch that is `tooLarge`.
 */
export const DEFAULT_MAX_LENGTH = 32 * 1024 * 1024;

/** The ceiling of `maxLines`: two million lines. */
export const DEFAULT_MAX_LINES = 2_000_000;

/** The reverse apply looks this many lines up and down from a hunk's place; also the ceiling. */
export const DEFAULT_MAX_OFFSET = 1000;

/**
 * The reverse apply compares at most this many UTF-16 units in all (about 0.1 s); also the
 * ceiling.
 */
export const DEFAULT_MAX_WORK = 64 * 1024 * 1024;

/** The context of a compact diff (SPEC-CHG-03). */
export const COMPACT_CONTEXT = 3;

/** The largest context `compact` takes. */
export const MAX_CONTEXT = 100_000;

/**
 * The longest path a header may name, in UTF-16 units, as the header writes it (unquoted, git's
 * `a/`/`b/` included); a longer one is `badFileHeader`. A quoted path is read no further than this
 * bound, so a hostile one costs no more than a short one (review 1 of #256).
 */
export const MAX_PATH_LENGTH = 4096;

/** A NUL in this many first units of a side makes it binary (FR-CHG-18). */
export const BINARY_PROBE = 8192;

/** `opencode.diff.maxTextSizeKB`: the default and the bounds (SPEC-CHG-02, #227). */
export const DEFAULT_MAX_TEXT_SIZE_KB = 512;
export const MIN_MAX_TEXT_SIZE_KB = 1;
export const MAX_MAX_TEXT_SIZE_KB = 10_240;

// ---------------------------------------------------------------------------------------------
// Results and limits

function fail<T>(code: PatchErrorCode, message: string, line?: number): PatchResult<T> {
  return { ok: false, error: line === undefined ? { code, message } : { code, message, line } };
}

function ok<T>(value: T): PatchResult<T> {
  return { ok: true, value };
}

function internal<T>(error: unknown): PatchResult<T> {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown failure';
  return fail('internal', message);
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

interface Limits {
  readonly maxLength: number;
  readonly maxLines: number;
}

function limitsOf(limits: PatchLimits | undefined): Limits {
  return {
    maxLength: Math.min(DEFAULT_MAX_LENGTH, positiveInteger(limits?.maxLength, DEFAULT_MAX_LENGTH)),
    maxLines: Math.min(DEFAULT_MAX_LINES, positiveInteger(limits?.maxLines, DEFAULT_MAX_LINES)),
  };
}

/**
 * `opencode.diff.maxTextSizeKB` in bytes: clamped to 1–10,240 KB (±Infinity to the bounds), 512 KB
 * if it is no number or NaN.
 */
function textSizeBytes(maxTextSizeKB: unknown): number {
  const kb =
    typeof maxTextSizeKB === 'number' && !Number.isNaN(maxTextSizeKB)
      ? Math.min(MAX_MAX_TEXT_SIZE_KB, Math.max(MIN_MAX_TEXT_SIZE_KB, Math.floor(maxTextSizeKB)))
      : DEFAULT_MAX_TEXT_SIZE_KB;
  return kb * 1024;
}

/**
 * The bounds for the patches and files of text changes up to `maxTextSizeKB` (#227's setting): a
 * patch of a file of N bytes is at most 4N units (both sides, a prefix per line, every line
 * changed) and 2N lines, plus room for headers and markers. A longer patch is no text change
 * `classify` shows; the host passes these bounds to `parsePatch` and `reverseApply` too.
 */
export function limitsForTextSize(maxTextSizeKB?: number): Required<PatchLimits> {
  const bytes = textSizeBytes(maxTextSizeKB);
  return {
    maxLength: Math.min(DEFAULT_MAX_LENGTH, 4 * bytes + 64 * 1024),
    maxLines: Math.min(DEFAULT_MAX_LINES, 2 * bytes + 1024),
  };
}

/**
 * The lines of a patch text: split at `\n`, the empty rest after a final `\n` dropped; `undefined`
 * past `maxLines` (counted while splitting, so a hostile text never makes a larger array).
 */
function patchLines(text: string, maxLines: number): string[] | undefined {
  const lines: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (lines.length >= maxLines) return undefined;
    const end = text.indexOf('\n', start);
    if (end === -1) {
      lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, end));
    start = end + 1;
  }
  return lines;
}

/** The lines of a file, each with its `\n` (the last one may have none); `undefined` past the limit. */
function fileTokens(text: string, maxLines: number): string[] | undefined {
  const tokens: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (tokens.length >= maxLines) return undefined;
    const end = text.indexOf('\n', start);
    if (end === -1) {
      tokens.push(text.slice(start));
      break;
    }
    tokens.push(text.slice(start, end + 1));
    start = end + 1;
  }
  return tokens;
}

/** A line of a hunk as it stands in its file: its text and, unless marked, its `\n`. */
function token(line: PatchLine): string {
  return line.noNewline ? line.text : `${line.text}\n`;
}

const onOld = (line: PatchLine) => line.kind !== 'added';
const onNew = (line: PatchLine) => line.kind !== 'removed';

/** The 0-based index of a hunk's first line on a side (the line after which, for a count of 0). */
function startIndex(start: number, count: number): number {
  return count > 0 ? start - 1 : start;
}

function isFilePatch(value: unknown): value is FilePatch {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { hunks?: unknown }).hunks)
  );
}

// ---------------------------------------------------------------------------------------------
// parsePatch

const HUNK_HEADER = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@(.*)$/s;
const SEPARATOR = /^={3,}\r?$/;
const GIT_IGNORED =
  /^(?:old mode|new mode|similarity index|dissimilarity index|index|copy from|copy to) /;
const BINARY_FILES = /^Binary files .* differ\r?$/s;
/** A line of git's binary data: a block header, a base85 line (no blank in it), or a blank line. */
const BINARY_DATA = /^(?:(?:literal|delta) \d+|[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]*)?\r?$/;

interface Draft {
  git: boolean;
  oldPath?: string;
  newPath?: string;
  isNew: boolean;
  isDeleted: boolean;
  renameFrom?: string;
  renameTo?: string;
  /** A header named a path that is not confined (`isConfinedPath`); it was left out. */
  unsafePath: boolean;
  binary: boolean;
  /** In git's binary data: its `literal`/`delta` lines, base85 lines and blank lines. */
  binaryData: boolean;
  sawHeader: boolean;
  hunks: Hunk[];
  /** The end (0-based, exclusive) of the last hunk on each side, and new minus old so far. */
  oldEnd: number;
  newEnd: number;
  delta: number;
  /** A no-newline marker was read for that side. */
  oldEof: boolean;
  newEof: boolean;
}

function newDraft(git: boolean): Draft {
  return {
    git,
    isNew: false,
    isDeleted: false,
    unsafePath: false,
    binary: false,
    binaryData: false,
    sawHeader: false,
    hunks: [],
    oldEnd: 0,
    newEnd: 0,
    delta: 0,
    oldEof: false,
    newEof: false,
  };
}

/** Nothing of this file but its `Index:`, `====` or `diff --git` lines yet. */
function isFresh(draft: Draft): boolean {
  return !draft.sawHeader && draft.hunks.length === 0 && !draft.binary;
}

function finish(draft: Draft): FilePatch {
  const file: {
    -readonly [K in keyof FilePatch]: FilePatch[K];
  } = {
    isNew: draft.isNew,
    isDeleted: draft.isDeleted,
    binary: draft.binary,
    hunks: draft.hunks,
  };
  if (draft.oldPath !== undefined) file.oldPath = draft.oldPath;
  if (draft.newPath !== undefined) file.newPath = draft.newPath;
  if (draft.renameFrom !== undefined) file.renameFrom = draft.renameFrom;
  if (draft.renameTo !== undefined) file.renameTo = draft.renameTo;
  if (draft.unsafePath) file.unsafePath = true;
  return file;
}

/** Sets a path of a draft: `/dev/null` is none; a path that is not confined is none, flagged. */
function setPath(
  draft: Draft,
  key: 'oldPath' | 'newPath' | 'renameFrom' | 'renameTo',
  path: HeaderPath,
): void {
  if (path.kind === 'path') {
    draft[key] = path.path;
    return;
  }
  draft[key] = undefined;
  if (path.kind === 'unsafe') draft.unsafePath = true;
}

/** git's escapes in a quoted path, besides octal bytes. */
const ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '"': '"',
  '\\': '\\',
};

/**
 * The most UTF-8 bytes of a path of `MAX_PATH_LENGTH` units: a unit is at most 3 bytes (a surrogate
 * pair is 4 bytes for 2 units), so more bytes are more units.
 */
const MAX_PATH_BYTES = 3 * MAX_PATH_LENGTH;

/**
 * A path git quoted (`"a/x\"y"`: C escapes, three-digit octal bytes of UTF-8 such as `\303\274`):
 * the path and the text after the closing quote; `undefined` if `text` starts with no quote, the
 * quote does not close, an escape is unknown, an octal byte has fewer than three digits or is
 * above `\377`, the bytes are no UTF-8 (overlong forms and surrogates included), or the path is
 * longer than `MAX_PATH_LENGTH` units (read no further than that). A BOM stays part of the path.
 * Never the raw text: a caller treats `undefined` after a quote as a bad header.
 */
function unquote(text: string): { path: string; rest: string } | undefined {
  if (!text.startsWith('"')) return undefined;
  const bytes = new Uint8Array(MAX_PATH_BYTES + 4);
  let size = 0;
  /** Appends a code point as UTF-8; a lone surrogate as U+FFFD, as `TextEncoder` writes it. */
  const add = (point: number) => {
    const code = point >= 0xd800 && point <= 0xdfff ? 0xfffd : point;
    if (code < 0x80) {
      bytes[size++] = code;
    } else if (code < 0x800) {
      bytes[size++] = 0xc0 | (code >> 6);
      bytes[size++] = 0x80 | (code & 0x3f);
    } else if (code < 0x10000) {
      bytes[size++] = 0xe0 | (code >> 12);
      bytes[size++] = 0x80 | ((code >> 6) & 0x3f);
      bytes[size++] = 0x80 | (code & 0x3f);
    } else {
      bytes[size++] = 0xf0 | (code >> 18);
      bytes[size++] = 0x80 | ((code >> 12) & 0x3f);
      bytes[size++] = 0x80 | ((code >> 6) & 0x3f);
      bytes[size++] = 0x80 | (code & 0x3f);
    }
  };
  let i = 1;
  while (i < text.length) {
    if (size > MAX_PATH_BYTES) return undefined;
    const char = text.charAt(i);
    if (char === '"') {
      let path: string;
      try {
        path = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          bytes.subarray(0, size),
        );
      } catch {
        return undefined;
      }
      if (path.length > MAX_PATH_LENGTH) return undefined;
      return { path, rest: text.slice(i + 1) };
    }
    if (char !== '\\') {
      const point = text.codePointAt(i) ?? 0;
      add(point);
      i += point > 0xffff ? 2 : 1;
      continue;
    }
    const next = text.charAt(i + 1);
    if (next >= '0' && next <= '7') {
      // git writes every octal byte with three digits, `\000` to `\377`.
      const octal = /^[0-3][0-7]{2}/.exec(text.slice(i + 1, i + 4));
      if (octal === null) return undefined;
      bytes[size++] = parseInt(octal[0], 8);
      i += 4;
      continue;
    }
    const escaped = ESCAPES[next];
    if (escaped === undefined) return undefined;
    add(escaped.charCodeAt(0));
    i += 2;
  }
  return undefined;
}

/**
 * Besides the controls: a bidi control (U+061C, U+200E/F, U+202A–E, U+2066–9), which can make a
 * name read as another, or `:` (a drive letter, an NTFS stream such as `::$DATA`).
 */
const UNSAFE_CHARACTER = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069:]/u;

/**
 * Whether a path holds a character no confined path holds: a C0 or C1 control (NUL, line breaks
 * and tab included), DEL, or one of `UNSAFE_CHARACTER`.
 */
function hasUnsafeCharacter(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const unit = path.charCodeAt(i);
    if (unit < 0x20 || (unit >= 0x7f && unit <= 0x9f)) return true;
  }
  return UNSAFE_CHARACTER.test(path);
}

/** Code points HFS+ ignores in a name (as git's `is_hfs_dotgit`): there, `.g\u200cit` is `.git`. */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

/**
 * A segment Windows reads as a device (any case, with any extension, blanks before it): `CON`,
 * `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM0`–`COM9`, `LPT0`–`LPT9`, also with `¹²³`.
 */
const DEVICE_NAME =
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3]) *(?:\.|$)/iu;

/**
 * Whether a path from a patch stays inside the repository when joined to its root, and names no
 * file that is dangerous to write (git's `protectNTFS` and `protectHFS` checks): relative (no `/`,
 * `\` or drive letter in front); no `..`, `.` or empty segment (split at `/` and `\`, so a Windows
 * host reads it the same); no segment that ends in a dot or a blank (Windows drops them, so `.. `
 * is `..`); no `.git` segment in any case, also as HFS+ (ignored code points) or NTFS (`git~1`)
 * reads it; no Windows device name; no `:`, control or bidi character (`hasUnsafeCharacter`).
 * The paths of a patch are its text, as untrusted as the patch: a path that is not confined is
 * never handed out (SPEC-CHG-05, #255, review 1 of #256).
 */
export function isConfinedPath(path: string): boolean {
  if (typeof path !== 'string' || path === '') return false;
  if (hasUnsafeCharacter(path)) return false;
  for (const segment of path.split(/[/\\]/)) {
    if (segment === '' || segment.endsWith('.') || segment.endsWith(' ')) return false;
    if (DEVICE_NAME.test(segment)) return false;
    const name = segment.replace(HFS_IGNORED, '').toLowerCase();
    if (name === '.git' || name === 'git~1') return false;
  }
  return true;
}

/** A path of a header: `/dev/null`, a path, or one that is not confined (left out, flagged). */
type HeaderPath =
  | { readonly kind: 'devNull' }
  | { readonly kind: 'path'; readonly path: string }
  | { readonly kind: 'unsafe' };

/**
 * A path git may have quoted, with nothing after it but what `rest` allows; `undefined` if bad. A
 * plain path is the whole text: its caller checks its length (`tooLong`).
 */
function quotedOrPlain(text: string, rest: (after: string) => boolean): string | undefined {
  if (!text.startsWith('"')) return text;
  const quoted = unquote(text);
  return quoted !== undefined && rest(quoted.rest) ? quoted.path : undefined;
}

/** A path longer than `MAX_PATH_LENGTH` units: a bad header (review 1 of #256). */
function tooLong(path: string): boolean {
  return path.length > MAX_PATH_LENGTH;
}

/** A path as it is handed out: confined, or flagged and left out. */
function confined(path: string): HeaderPath {
  return isConfinedPath(path) ? { kind: 'path', path } : { kind: 'unsafe' };
}

/**
 * The path of a `---`/`+++` line: no `\r`, unquoted (git quotes a name with `"`, a control or,
 * unless told otherwise, a non-ASCII character), no tab and what follows it (git puts a tab after a
 * name with a blank; jsdiff a tab before its header), git's prefix dropped. `/dev/null`, quoted or
 * not, is no path. `undefined` for a quote that is no quoted path, or a path above
 * `MAX_PATH_LENGTH` units.
 */
function headerPath(rest: string, git: boolean, prefix: 'a/' | 'b/'): HeaderPath | undefined {
  const text = stripCr(rest);
  let path = quotedOrPlain(text, (after) => after === '' || after.startsWith('\t'));
  if (path === undefined) return undefined;
  if (!text.startsWith('"')) {
    const tab = path.indexOf('\t');
    if (tab !== -1) path = path.slice(0, tab);
  }
  if (tooLong(path)) return undefined;
  if (path === '/dev/null') return { kind: 'devNull' };
  if (git && path.startsWith(prefix)) path = path.slice(2);
  return confined(path);
}

/**
 * A path as git's `rename from`/`rename to` have it, quoted or not; `undefined` for a bad quote or
 * a path above `MAX_PATH_LENGTH` units.
 */
function pathOf(text: string): HeaderPath | undefined {
  const path = quotedOrPlain(text, (after) => after === '');
  return path === undefined || tooLong(path) ? undefined : confined(path);
}

/**
 * The two paths of `diff --git a/… b/…`, quoted or not, without the prefixes; `null` for a quote
 * that is no quoted path or a path above `MAX_PATH_LENGTH` units, `undefined` for a line that
 * names no two paths.
 */
function gitPaths(text: string): [HeaderPath, HeaderPath] | null | undefined {
  let old: string;
  let rest: string;
  if (text.startsWith('"')) {
    const quoted = unquote(text);
    if (quoted === undefined || !quoted.rest.startsWith(' ')) return null;
    old = quoted.path;
    rest = quoted.rest;
  } else {
    const at = text.search(/ "?b\//);
    if (at === -1) return undefined;
    old = text.slice(0, at);
    rest = text.slice(at);
  }
  if (!rest.startsWith(' ')) return undefined;
  const neu = quotedOrPlain(rest.slice(1), (after) => after === '');
  if (neu === undefined || tooLong(old) || tooLong(neu)) return null;
  if (!old.startsWith('a/') || !neu.startsWith('b/')) return undefined;
  return [confined(old.slice(2)), confined(neu.slice(2))];
}

function stripCr(text: string): string {
  return text.endsWith('\r') ? text.slice(0, -1) : text;
}

interface OpenHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly section: string;
  readonly lines: PatchLine[];
  remOld: number;
  remNew: number;
}

/**
 * Reads a unified diff: the files it holds, each with its headers and hunks. Takes OpenCode's
 * patches (jsdiff: `Index:`, `====`, `---`, `+++`), git's (`diff --git` and its extended headers,
 * binary markers) and bare hunks. An empty text has no files; a file with headers and no hunks
 * (an empty new file, a mode change) has no hunks.
 */
export function parsePatch(text: unknown, limits?: PatchLimits): PatchResult<FilePatch[]> {
  try {
    return parse(text, limitsOf(limits));
  } catch (error) {
    return internal(error);
  }
}

function parse(text: unknown, limits: Limits): PatchResult<FilePatch[]> {
  if (typeof text !== 'string') return fail('invalidInput', 'the patch is not a string');
  if (text.length > limits.maxLength) {
    return fail('tooLarge', `the patch is longer than ${String(limits.maxLength)} units`);
  }
  const lines = patchLines(text, limits.maxLines);
  if (lines === undefined) {
    return fail('tooLarge', `the patch has more than ${String(limits.maxLines)} lines`);
  }

  const files: FilePatch[] = [];
  let draft: Draft | undefined;
  let hunk: OpenHunk | undefined;
  /** The line before was a line of a hunk (a marker may follow it). */
  let afterContent = false;

  const start = (git: boolean): Draft => {
    if (draft !== undefined) files.push(finish(draft));
    draft = newDraft(git);
    hunk = undefined;
    afterContent = false;
    return draft;
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const no = index + 1;

    // The body of a hunk: exactly the lines its header counts.
    if (hunk !== undefined && draft !== undefined && (hunk.remOld > 0 || hunk.remNew > 0)) {
      const prefix = line.charAt(0);
      if (prefix === '\\') {
        const marked = markNoNewline(draft, hunk, afterContent, no);
        if (marked !== undefined) return marked;
        afterContent = false;
        continue;
      }
      // An empty line is an empty context line whose blank was stripped (as git, GNU patch and
      // jsdiff read it), while both sides still have lines to come.
      const kind: LineKind | undefined =
        prefix === ' ' || (line === '' && hunk.remOld > 0 && hunk.remNew > 0)
          ? 'context'
          : prefix === '-'
            ? 'removed'
            : prefix === '+'
              ? 'added'
              : undefined;
      if (kind === undefined) {
        return fail(
          'hunkCount',
          `the hunk ends with ${String(hunk.remOld)} old and ${String(hunk.remNew)} new lines missing`,
          no,
        );
      }
      const old = kind !== 'added';
      const neu = kind !== 'removed';
      if ((old && hunk.remOld === 0) || (neu && hunk.remNew === 0)) {
        return fail('hunkCount', `a ${kind} line past the count of its side`, no);
      }
      if ((old && draft.oldEof) || (neu && draft.newEof)) {
        return fail('noNewlineMisplaced', 'a line after the last line of its side', no);
      }
      hunk.lines.push({ kind, text: line.slice(1) });
      if (old) hunk.remOld--;
      if (neu) hunk.remNew--;
      afterContent = true;
      continue;
    }

    // Git's binary data, up to the first line that is none (the next file's header).
    if (draft?.binaryData === true) {
      if (BINARY_DATA.test(line)) continue;
      draft.binaryData = false;
    }

    if (line.startsWith('\\')) {
      if (hunk === undefined || draft === undefined) {
        return fail('noNewlineMisplaced', 'a no-newline marker outside a hunk', no);
      }
      const marked = markNoNewline(draft, hunk, afterContent, no);
      if (marked !== undefined) return marked;
      afterContent = false;
      continue;
    }
    afterContent = false;

    if (line.startsWith('@@')) {
      const current = draft ?? start(false);
      const opened = openHunk(current, line, no);
      if (!opened.ok) return opened;
      hunk = opened.value;
      // The hunk as it is returned, without the counters; it shares the open hunk's lines.
      current.hunks.push({
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        section: hunk.section,
        lines: hunk.lines,
      });
      continue;
    }

    if (line.startsWith('diff --git ')) {
      const current = start(true);
      const paths = gitPaths(stripCr(line.slice('diff --git '.length)));
      if (paths === null) return fail('badFileHeader', 'a header path that does not read', no);
      if (paths !== undefined) {
        setPath(current, 'oldPath', paths[0]);
        setPath(current, 'newPath', paths[1]);
      }
      continue;
    }

    if (line.startsWith('Index: ')) {
      start(false);
      continue;
    }

    if (SEPARATOR.test(line)) {
      if (draft === undefined || !isFresh(draft)) start(false);
      continue;
    }

    if (line.startsWith('--- ')) {
      const next = lines[index + 1];
      if (next === undefined || !next.startsWith('+++ ')) {
        return fail('badFileHeader', 'a `---` line without a `+++` line after it', no);
      }
      const current = draft !== undefined && isFresh(draft) ? draft : start(false);
      const oldPath = headerPath(line.slice(4), current.git, 'a/');
      const newPath = headerPath(next.slice(4), current.git, 'b/');
      if (oldPath === undefined)
        return fail('badFileHeader', 'a header path that does not read', no);
      if (newPath === undefined) {
        return fail('badFileHeader', 'a header path that does not read', no + 1);
      }
      // git's mode lines name a new or a deleted file: its `---` (`+++`) must be /dev/null then,
      // as `git apply` has it (review 1 of #256).
      if (current.isNew && oldPath.kind !== 'devNull') {
        return fail('badFileHeader', '`new file mode` with a `---` path', no);
      }
      if (current.isDeleted && newPath.kind !== 'devNull') {
        return fail('badFileHeader', '`deleted file mode` with a `+++` path', no + 1);
      }
      // These win over the paths of `diff --git`, which names both sides even for a new file.
      setPath(current, 'oldPath', oldPath);
      setPath(current, 'newPath', newPath);
      if (oldPath.kind === 'devNull') current.isNew = true;
      if (newPath.kind === 'devNull') current.isDeleted = true;
      if (current.isNew && current.isDeleted) {
        return fail('badFileHeader', 'both sides are /dev/null', no);
      }
      current.sawHeader = true;
      index++;
      continue;
    }

    if (BINARY_FILES.test(line)) {
      const current = draft !== undefined && isFresh(draft) ? draft : start(false);
      current.binary = true;
      continue;
    }

    if (draft !== undefined && draft.git && isFresh(draft)) {
      if (line.startsWith('GIT binary patch')) {
        draft.binary = true;
        draft.binaryData = true;
        continue;
      }
      if (line.startsWith('new file mode ')) {
        if (draft.isDeleted) return fail('badFileHeader', 'a file both new and deleted', no);
        draft.isNew = true;
        continue;
      }
      if (line.startsWith('deleted file mode ')) {
        if (draft.isNew) return fail('badFileHeader', 'a file both new and deleted', no);
        draft.isDeleted = true;
        continue;
      }
      if (line.startsWith('rename from ')) {
        const path = pathOf(stripCr(line.slice('rename from '.length)));
        if (path === undefined)
          return fail('badFileHeader', 'a header path that does not read', no);
        setPath(draft, 'renameFrom', path);
        continue;
      }
      if (line.startsWith('rename to ')) {
        const path = pathOf(stripCr(line.slice('rename to '.length)));
        if (path === undefined)
          return fail('badFileHeader', 'a header path that does not read', no);
        setPath(draft, 'renameTo', path);
        continue;
      }
      if (GIT_IGNORED.test(line)) continue;
    }

    // Blank lines between files (jsdiff joins the files of a patch with one).
    if (line === '' || line === '\r') continue;

    return fail('unexpectedLine', 'a line that is no part of a patch here', no);
  }

  if (hunk !== undefined && (hunk.remOld > 0 || hunk.remNew > 0)) {
    return fail(
      'hunkCount',
      `the patch ends with ${String(hunk.remOld)} old and ${String(hunk.remNew)} new lines missing`,
      lines.length,
    );
  }
  if (draft !== undefined) files.push(finish(draft));
  return ok(files);
}

function openHunk(draft: Draft, line: string, no: number): PatchResult<OpenHunk> {
  const match = HUNK_HEADER.exec(line);
  if (match === null) return fail('badHunkHeader', 'not `@@ -a[,b] +c[,d] @@`', no);
  if (draft.oldEof || draft.newEof) {
    return fail('noNewlineMisplaced', 'a hunk after the last line of a side', no);
  }
  let oldStart = Number(match[1]);
  const oldLines = match[2] === undefined ? 1 : Number(match[2]);
  let newStart = Number(match[3]);
  const newLines = match[4] === undefined ? 1 : Number(match[4]);
  // Old jsdiff wrote `-1,0` (`+1,0`) for a first hunk without old (new) lines, where git and
  // jsdiff today write `-0,0`: read as the start of the file.
  if (draft.hunks.length === 0) {
    if (oldLines === 0 && oldStart === 1 && startIndex(newStart, newLines) === 0) oldStart = 0;
    if (newLines === 0 && newStart === 1 && startIndex(oldStart, oldLines) === 0) newStart = 0;
  }
  if (oldLines === 0 && newLines === 0) return fail('badHunkHeader', 'a hunk of no lines', no);
  if ((oldLines > 0 && oldStart === 0) || (newLines > 0 && newStart === 0)) {
    return fail('badHunkHeader', 'line 0 with lines in it', no);
  }
  if (draft.isNew && oldLines > 0) return fail('badFileHeader', 'a new file with old lines', no);
  if (draft.isDeleted && newLines > 0) {
    return fail('badFileHeader', 'a deleted file with new lines', no);
  }
  const oldIndex = startIndex(oldStart, oldLines);
  const newIndex = startIndex(newStart, newLines);
  if (oldIndex < draft.oldEnd || newIndex < draft.newEnd) {
    return fail('hunkOrder', 'a hunk before or inside the one before it', no);
  }
  if (newIndex - oldIndex !== draft.delta) {
    return fail('hunkOrder', 'the starts disagree with the lines the hunks before it change', no);
  }
  draft.oldEnd = oldIndex + oldLines;
  draft.newEnd = newIndex + newLines;
  draft.delta += newLines - oldLines;
  let section = (match[5] ?? '').replace(/\r$/, '');
  if (section.startsWith(' ')) section = section.slice(1);
  return ok({
    oldStart,
    oldLines,
    newStart,
    newLines,
    section,
    lines: [],
    remOld: oldLines,
    remNew: newLines,
  });
}

/** Marks the last line read as having no line break; an error result if it may not be. */
function markNoNewline(
  draft: Draft,
  hunk: OpenHunk,
  afterContent: boolean,
  no: number,
): PatchResult<never> | undefined {
  const last = hunk.lines.at(-1);
  if (!afterContent || last === undefined) {
    return fail('noNewlineMisplaced', 'a no-newline marker after no line', no);
  }
  const old = last.kind !== 'added';
  const neu = last.kind !== 'removed';
  if ((old && draft.oldEof) || (neu && draft.newEof)) {
    return fail('noNewlineMisplaced', 'a second no-newline marker on a side', no);
  }
  if (old) draft.oldEof = true;
  if (neu) draft.newEof = true;
  hunk.lines[hunk.lines.length - 1] = { kind: last.kind, text: last.text, noNewline: true };
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// sides and wholeFile

/**
 * What the caller knows about how much of the file a patch holds. A patch cannot show whether lines
 * follow its last hunk, so `sides` and `wholeFile` need one of these, unless the patch proves it
 * itself (a `/dev/null` side, or a no-newline marker that ends a side).
 */
export interface Coverage {
  /**
   * The caller fetched the patch with full context (OpenCode's diff without `context`, #225) and
   * OpenCode did not cut it (`more`); or the file was added or deleted, so every line is in it.
   */
  readonly fullContext?: true;
  /** The number of lines of the file before or after (a last line without line break counts). */
  readonly oldLines?: number;
  readonly newLines?: number;
}

/** Whether the hunks hold the whole file: from the first line on, without gaps, to the end. */
function coversWhole(file: FilePatch, coverage: Coverage | undefined): PatchResult<true> {
  if (file.binary) return fail('binary', 'a binary patch has no lines');
  let oldAt = 0;
  let newAt = 0;
  let oldEnds = false;
  let newEnds = false;
  for (const hunk of file.hunks) {
    if (
      startIndex(hunk.oldStart, hunk.oldLines) !== oldAt ||
      startIndex(hunk.newStart, hunk.newLines) !== newAt
    ) {
      return fail('notFullContext', 'the hunks leave lines out');
    }
    oldAt += hunk.oldLines;
    newAt += hunk.newLines;
    for (const line of hunk.lines) {
      if (line.noNewline && onOld(line)) oldEnds = true;
      if (line.noNewline && onNew(line)) newEnds = true;
    }
  }
  if (coverage?.oldLines !== undefined && coverage.oldLines !== oldAt) {
    return fail('notFullContext', 'the hunks hold another number of old lines than the file');
  }
  if (coverage?.newLines !== undefined && coverage.newLines !== newAt) {
    return fail('notFullContext', 'the hunks hold another number of new lines than the file');
  }
  // Lines after the last hunk would be unchanged, so on both sides: the end of one side is the end
  // of the other.
  const reachesEnd =
    coverage?.fullContext === true ||
    coverage?.oldLines !== undefined ||
    coverage?.newLines !== undefined ||
    file.isNew ||
    file.isDeleted ||
    oldEnds ||
    newEnds;
  if (!reachesEnd) {
    return fail('notFullContext', 'nothing shows that the hunks reach the end of the file');
  }
  return ok(true);
}

/** Both sides of a change. */
export interface Sides {
  readonly before: string;
  readonly after: string;
}

/**
 * The file before and after the change, from a full-context patch (one that holds every line;
 * SPEC-CHG-01). A patch with a gap, or one that nothing (`coverage`, a `/dev/null` side, a
 * no-newline marker) shows to reach the end of the file, is `notFullContext`: a compact patch that
 * starts at line 1 would otherwise give a cut file.
 */
export function sides(file: FilePatch, coverage: Coverage): PatchResult<Sides> {
  try {
    if (!isFilePatch(file)) return fail('invalidInput', 'not a parsed file patch');
    const full = coversWhole(file, coverage);
    if (!full.ok) return full;
    const before: string[] = [];
    const after: string[] = [];
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (onOld(line)) before.push(token(line));
        if (onNew(line)) after.push(token(line));
      }
    }
    return ok({ before: before.join(''), after: after.join('') });
  } catch (error) {
    return internal(error);
  }
}

/** A line of the whole-file view, with its 1-based numbers on the sides it is on. */
export interface WholeLine {
  readonly kind: LineKind;
  readonly text: string;
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly noNewline?: true;
}

/**
 * The whole-file view (SPEC-CHG-03): every line of the new file, added ones tagged, and the removed
 * lines at their place (before the lines that replace them). Needs a full-context patch, as
 * `sides` does.
 */
export function wholeFile(file: FilePatch, coverage: Coverage): PatchResult<WholeLine[]> {
  try {
    if (!isFilePatch(file)) return fail('invalidInput', 'not a parsed file patch');
    const full = coversWhole(file, coverage);
    if (!full.ok) return full;
    const rows: WholeLine[] = [];
    let oldLine = 0;
    let newLine = 0;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        const row: { -readonly [K in keyof WholeLine]: WholeLine[K] } = {
          kind: line.kind,
          text: line.text,
        };
        if (onOld(line)) row.oldLine = ++oldLine;
        if (onNew(line)) row.newLine = ++newLine;
        if (line.noNewline) row.noNewline = true;
        rows.push(row);
      }
    }
    return ok(rows);
  } catch (error) {
    return internal(error);
  }
}

// ---------------------------------------------------------------------------------------------
// compact

/**
 * The compact diff (SPEC-CHG-03): only the changed lines, with `context` lines of context around
 * each run of changes; runs closer than twice the context share a hunk, as in `diff -U`. Hunks that
 * touch (as the parts of a full-context patch do) are read as one. A hunk without changes is
 * dropped. The `section` of the new hunks is empty. Takes the hunks of `parsePatch` only: their
 * order, starts and counts are not checked again here (nor in `reverseApply`).
 */
export function compact(
  hunks: readonly Hunk[],
  context: number = COMPACT_CONTEXT,
): PatchResult<Hunk[]> {
  try {
    const list: unknown = hunks;
    if (!Array.isArray(list)) return fail('invalidInput', 'the hunks are not a list');
    if (!Number.isSafeInteger(context) || context < 0 || context > MAX_CONTEXT) {
      return fail(
        'invalidInput',
        `the context is not a whole number from 0 to ${String(MAX_CONTEXT)}`,
      );
    }
    const out: Hunk[] = [];
    let group:
      | { oldIndex: number; newIndex: number; oldEnd: number; newEnd: number; lines: PatchLine[] }
      | undefined;
    for (const hunk of hunks) {
      const oldIndex = startIndex(hunk.oldStart, hunk.oldLines);
      const newIndex = startIndex(hunk.newStart, hunk.newLines);
      if (group !== undefined && group.oldEnd === oldIndex && group.newEnd === newIndex) {
        for (const line of hunk.lines) group.lines.push(line);
      } else {
        if (group !== undefined) cut(group, context, out);
        group = { oldIndex, newIndex, oldEnd: oldIndex, newEnd: newIndex, lines: [...hunk.lines] };
      }
      group.oldEnd = oldIndex + hunk.oldLines;
      group.newEnd = newIndex + hunk.newLines;
    }
    if (group !== undefined) cut(group, context, out);
    return ok(out);
  } catch (error) {
    return internal(error);
  }
}

/** Cuts the lines of contiguous hunks into compact hunks, appended to `out`. */
function cut(
  group: { oldIndex: number; newIndex: number; lines: readonly PatchLine[] },
  context: number,
  out: Hunk[],
): void {
  const { lines } = group;
  const count = lines.length;
  // A cursor over the lines: how many old and new lines come before `at`.
  let at = 0;
  let oldBefore = 0;
  let newBefore = 0;
  const advance = (to: number) => {
    for (; at < to; at++) {
      const line = lines[at];
      if (line === undefined) break;
      if (onOld(line)) oldBefore++;
      if (onNew(line)) newBefore++;
    }
  };
  let index = 0;
  while (index < count) {
    if (lines[index]?.kind === 'context') {
      index++;
      continue;
    }
    const first = index;
    let last = index;
    let scan = index + 1;
    while (scan < count) {
      if (lines[scan]?.kind !== 'context') {
        last = scan;
        scan++;
        continue;
      }
      let run = scan;
      while (run < count && lines[run]?.kind === 'context') run++;
      if (run < count && run - scan <= 2 * context) {
        scan = run;
        continue;
      }
      break;
    }
    const from = Math.max(0, first - context);
    const to = Math.min(count, last + 1 + context);
    advance(from);
    const slice = lines.slice(from, to);
    let oldLines = 0;
    let newLines = 0;
    for (const line of slice) {
      if (onOld(line)) oldLines++;
      if (onNew(line)) newLines++;
    }
    const oldIndex = group.oldIndex + oldBefore;
    const newIndex = group.newIndex + newBefore;
    out.push({
      oldStart: oldLines > 0 ? oldIndex + 1 : oldIndex,
      oldLines,
      newStart: newLines > 0 ? newIndex + 1 : newIndex,
      newLines,
      section: '',
      lines: slice,
    });
    index = to;
  }
}

// ---------------------------------------------------------------------------------------------
// reverseApply

export interface ApplyOptions extends PatchLimits {
  /** Lines searched up and down from a hunk's place (default `DEFAULT_MAX_OFFSET`). */
  readonly maxOffset?: number;
  /** UTF-16 units compared in all (default `DEFAULT_MAX_WORK`). */
  readonly maxWork?: number;
  /** The context the patch is cut to before it is applied (default `COMPACT_CONTEXT`). */
  readonly context?: number;
}

/** Why a hunk did not apply. */
export type ConflictReason =
  /** Its lines are not in the file, at its place or within the offset searched. */
  | 'noMatch'
  /** Not at its place, and found twice within the offset searched. */
  | 'ambiguous'
  /** The search compared `maxWork` units before it found them. */
  | 'searchLimit';

export type ApplyResult =
  /** The file without the change; `offsets[i]` is how far hunk `i` was from its place (0: exact). */
  | { readonly status: 'applied'; readonly text: string; readonly offsets: readonly number[] }
  /** Hunk `hunk` (of the compacted patch) did not apply: the file is left as it is. */
  | { readonly status: 'conflict'; readonly hunk: number; readonly reason: ConflictReason }
  | { readonly status: 'error'; readonly error: PatchError };

/**
 * Takes a change back out of the current file (Discard, SPEC-CHG-05). The patch is first cut to a
 * compact one (`context`), so changes elsewhere in the file do not stand in the way. Each hunk's
 * new lines (context and added) must stand in the file exactly as they are, line breaks included:
 * first at the hunk's place (moved by how far the hunks before it were found), else anywhere at
 * most `maxOffset` lines up or down, where a second match is an `ambiguous` conflict. A hunk at the
 * start of the file, one with less trailing context than the patch has, and one whose restored
 * last line has no line break are pinned to the start or the end of the file (GNU patch's
 * `locate_hunk` without fuzz); one pinned to both must match the whole file. The patch's context
 * is GNU patch's `pch_context`: the most context lines a hunk shows where it is not cut by the
 * file's edge (before the first change of a hunk that does not start at line 1, after the last
 * change of a hunk that is not the last), at most `context`; `context` itself if no hunk shows it
 * (one hunk from line 1, as OpenCode's full-context patches have), and nothing is pinned by it at
 * 0 (a `-U0` patch, or `context` 0). No fuzz: a context line is never ignored. Takes the file
 * patches of `parsePatch` only; callers pass `limitsForTextSize(maxTextSizeKB)` to both. A hunk
 * without new lines has nothing to be found by: it applies only where the change emptied the whole
 * file and the file is still empty (a deleted file reads as empty); anywhere else it is a
 * conflict. A deleted file (`+++ /dev/null`) needs an empty current file. An added file (`isNew`)
 * comes back as the empty text, and only from a file that holds just the added lines, at any
 * `context` (an empty one for 0 hunks): anything else is a `noMatch` conflict of hunk 0. The
 * caller deletes the file then instead of writing the empty text. A removed line with U+FFFD is
 * the error `lossy`: OpenCode sends bytes that are no UTF-8 as U+FFFD (#225), so the patch does not
 * hold what to restore; so a lossy deleted file is never recreated.
 *
 * Known limit (git and GNU patch share it): a user line equal to a context line near the start or
 * the end of the file can make a hunk land one line off (4 of 20,000 random cases at context 3
 * before the pins of #255). The context stays 3; the Discard modal and Ctrl+Z are the safety net.
 */
export function reverseApply(
  current: string,
  file: FilePatch,
  options?: ApplyOptions,
): ApplyResult {
  try {
    return reverse(current, file, options);
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown failure';
    return applyError('internal', message);
  }
}

function applyError(code: PatchErrorCode, message: string): ApplyResult {
  return { status: 'error', error: { code, message } };
}

function reverse(current: unknown, file: unknown, options: ApplyOptions | undefined): ApplyResult {
  if (typeof current !== 'string') return applyError('invalidInput', 'the file is not a string');
  if (!isFilePatch(file)) return applyError('invalidInput', 'not a parsed file patch');
  if (file.binary) return applyError('binary', 'a binary patch has no lines');
  const limits = limitsOf(options);
  if (current.length > limits.maxLength) {
    return applyError('tooLarge', `the file is longer than ${String(limits.maxLength)} units`);
  }
  const lines = fileTokens(current, limits.maxLines);
  if (lines === undefined) {
    return applyError('tooLarge', `the file has more than ${String(limits.maxLines)} lines`);
  }
  // The defaults are hard ceilings, as for the length and the lines.
  const maxOffset =
    typeof options?.maxOffset === 'number' &&
    Number.isSafeInteger(options.maxOffset) &&
    options.maxOffset >= 0
      ? Math.min(DEFAULT_MAX_OFFSET, options.maxOffset)
      : DEFAULT_MAX_OFFSET;
  const maxWork = Math.min(DEFAULT_MAX_WORK, positiveInteger(options?.maxWork, DEFAULT_MAX_WORK));
  const context = options?.context ?? COMPACT_CONTEXT;
  const compacted = compact(file.hunks, context);
  if (!compacted.ok) return { status: 'error', error: compacted.error };
  const hunks = compacted.value;
  // A removed line with U+FFFD stands for bytes that are no UTF-8 (OpenCode 2.4.x, #225): putting
  // it back would write U+FFFD in their place.
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'removed' && line.text.includes('\uFFFD')) {
        return applyError('lossy', 'a line to restore holds U+FFFD');
      }
    }
  }

  if (file.isDeleted && current !== '') {
    return { status: 'conflict', hunk: 0, reason: 'noMatch' };
  }
  // The context the patch shows it has, at most `context`: the pins below assume no more.
  const pinContext = Math.min(context, patchContext(file.hunks) ?? context);

  let work = 0;
  /** Whether `wanted` stands at `at`: 'yes', 'no', or 'limit' once `maxWork` is spent. */
  const matchAt = (wanted: readonly string[], at: number, from: number): 'yes' | 'no' | 'limit' => {
    if (at < from || at + wanted.length > lines.length) return 'no';
    for (let j = 0; j < wanted.length; j++) {
      const have = lines[at + j] ?? '';
      const want = wanted[j] ?? '';
      work += have.length === want.length ? want.length + 1 : 1;
      if (work > maxWork) return 'limit';
      if (have !== want) return 'no';
    }
    return 'yes';
  };

  const out: string[] = [];
  const offsets: number[] = [];
  /** The lines up to here are copied (or replaced). */
  let copied = 0;
  /** How far the hunks before were found from their place. */
  let shift = 0;
  for (let index = 0; index < hunks.length; index++) {
    const hunk = hunks[index];
    if (hunk === undefined) continue;
    const wanted: string[] = [];
    const restored: string[] = [];
    for (const line of hunk.lines) {
      if (onNew(line)) wanted.push(token(line));
      if (onOld(line)) restored.push(token(line));
    }
    const place = startIndex(hunk.newStart, hunk.newLines);
    const expected = place + shift;
    const conflict = (reason: ConflictReason): ApplyResult => ({
      status: 'conflict',
      hunk: index,
      reason,
    });
    let found: number | undefined;
    if (wanted.length === 0) {
      // Nothing to find it by: only the change that emptied the whole file goes back (into an
      // empty file). A hunk that only removed lines has context unless the patch had none.
      if (hunks.length === 1 && place === 0 && lines.length === 0) found = 0;
    } else {
      // Pinned to the start or the end of the file (GNU patch's locate_hunk without fuzz): a hunk
      // that begins at the first line, one with less trailing context than the patch has (a diff
      // only cuts it short at the end of the file, and so does `compact`; #255, review 1 of #256),
      // and one whose restored last line has no line break.
      let trailing = 0;
      for (let j = hunk.lines.length - 1; j >= 0 && hunk.lines[j]?.kind === 'context'; j--) {
        trailing++;
      }
      const pinStart = pinContext > 0 && place === 0;
      const pinEnd = trailing < pinContext || restored.at(-1)?.endsWith('\n') === false;
      if (pinStart || pinEnd) {
        const at = pinEnd ? lines.length - wanted.length : 0;
        const match = pinStart && at !== 0 ? 'no' : matchAt(wanted, at, copied);
        if (match === 'limit') return conflict('searchLimit');
        if (match === 'yes') found = at;
      } else {
        const exact = matchAt(wanted, expected, copied);
        if (exact === 'limit') return conflict('searchLimit');
        if (exact === 'yes') found = expected;
        // Away from its place, the whole window is searched: a second match is a conflict, so a
        // nearer copy of the lines never wins over the moved original.
        for (let distance = 1; exact !== 'yes' && distance <= maxOffset; distance++) {
          const up = expected - distance;
          const down = expected + distance;
          if (up < copied && down + wanted.length > lines.length) break;
          for (const at of [up, down]) {
            const match = matchAt(wanted, at, copied);
            if (match === 'limit') return conflict('searchLimit');
            if (match === 'yes') {
              if (found !== undefined) return conflict('ambiguous');
              found = at;
            }
          }
        }
      }
    }
    if (found === undefined) return { status: 'conflict', hunk: index, reason: 'noMatch' };
    for (let j = copied; j < found; j++) out.push(lines[j] ?? '');
    for (const line of restored) out.push(line);
    copied = found + wanted.length;
    shift = found - place;
    offsets.push(shift);
  }
  for (let j = copied; j < lines.length; j++) out.push(lines[j] ?? '');
  const text = out.join('');
  // An added file goes back only as a whole: the file held just the agent's lines (none for an
  // empty one). Without this, a small `context` would leave the user's lines as the "old" file
  // (review 1 of #256); the caller deletes the file rather than writing the empty text.
  if (file.isNew && text !== '') return { status: 'conflict', hunk: 0, reason: 'noMatch' };
  return { status: 'applied', text, offsets };
}

/**
 * The context a patch shows it has (GNU patch's `pch_context`): the most context lines of its runs
 * of touching hunks where the file's edge cannot have cut them, before the first change of a run
 * that does not start at line 1 and after the last change of a run that is not the last.
 * `undefined` if no run shows it (one run from line 1, as a full-context patch is). Runs without a
 * change show nothing.
 */
function patchContext(hunks: readonly Hunk[]): number | undefined {
  let most = -1;
  const seen = (count: number) => {
    most = Math.max(most, count);
  };
  let open = false;
  let oldEnd = 0;
  let newEnd = 0;
  let atStart = false;
  let changed = false;
  let leading = 0;
  let trailing = 0;
  const close = (last: boolean) => {
    if (!open || !changed) return;
    if (!atStart) seen(leading);
    if (!last) seen(trailing);
  };
  for (const hunk of hunks) {
    const oldIndex = startIndex(hunk.oldStart, hunk.oldLines);
    const newIndex = startIndex(hunk.newStart, hunk.newLines);
    if (!open || oldIndex !== oldEnd || newIndex !== newEnd) {
      close(false);
      open = true;
      atStart = oldIndex === 0 || newIndex === 0;
      changed = false;
      leading = 0;
      trailing = 0;
    }
    for (const line of hunk.lines) {
      if (line.kind !== 'context') {
        changed = true;
        trailing = 0;
      } else if (changed) trailing++;
      else leading++;
    }
    oldEnd = oldIndex + hunk.oldLines;
    newEnd = newIndex + hunk.newLines;
  }
  close(true);
  return most < 0 ? undefined : most;
}

// ---------------------------------------------------------------------------------------------
// classify

/** Whether a text or bytes are binary: a NUL in the first `BINARY_PROBE` units (FR-CHG-18). */
export function isBinary(content: string | Uint8Array): boolean {
  try {
    if (typeof content === 'string') return content.slice(0, BINARY_PROBE).includes('\0');
    if (!(content instanceof Uint8Array)) return false;
    return content.subarray(0, BINARY_PROBE).includes(0);
  } catch {
    return false;
  }
}

/**
 * The UTF-8 size of a side of the patch (all of the file for a full-context patch), counted no
 * further than past `stop`.
 */
function sideSize(file: FilePatch, side: (line: PatchLine) => boolean, stop: number): number {
  let size = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (!side(line)) continue;
      size = utf8Size(line.text, size, stop) + (line.noNewline ? 0 : 1);
      if (size > stop) return size;
    }
  }
  return size;
}

/** `size` plus the UTF-8 size of a text, counted no further than past `stop` (a lone surrogate
 * counts as U+FFFD, as `TextEncoder` writes it). */
function utf8Size(text: string, start: number, stop: number): number {
  let size = start;
  for (let i = 0; i < text.length && size <= stop; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) size += 1;
    else if (unit < 0x800) size += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        size += 4;
        i++;
      } else size += 3;
    } else size += 3;
  }
  return size;
}

/** A change to classify: OpenCode's `FileDiff.Info`, and the file's size if the host knows it. */
export type ChangeInput = Pick<FileDiffInfo, 'file' | 'patch' | 'status'> &
  Partial<Pick<FileDiffInfo, 'additions' | 'deletions'>> & {
    /** Not sent by OpenCode 2.4.1–2.4.3 (#225); read if a later version sends it. */
    readonly more?: boolean;
    /** The size in bytes on disk (`workspace.fs.stat`), of the removed file for a deletion. */
    readonly sizeBytes?: number;
  };

export interface ClassifyOptions extends PatchLimits {
  /** `opencode.diff.maxTextSizeKB`; clamped to 1–10,240, default 512. */
  readonly maxTextSizeKB?: number;
}

/** What a change is, for the change lists (SPEC-CHG-02, FR-CHG-18). */
export interface Classification {
  readonly file: string;
  readonly status: FileDiffInfo['status'];
  /**
   * `binary`: a binary patch or a NUL in the first 8 KB of a side; `tooLarge`: a side or the file
   * above `maxTextSizeKB`, or a patch above the parse limits; `malformed`: the patch did not parse;
   * `unknown`: no lines at all (an empty or header-only patch). OpenCode 2.4.x sends a binary file
   * as an empty patch with 0/0 counts (#225), so `unknown` with 0/0 is a binary or an empty file;
   * the host may look at the file.
   */
  readonly content: 'text' | 'binary' | 'tooLarge' | 'malformed' | 'unknown';
  /**
   * One half of a rename: a deleted and an added file with the same content, or git's headers.
   * `other` is untrusted: paired by content it is the `file` of another change in the list; from
   * git's `rename from`/`rename to` it is the patch's own text, confined (`isConfinedPath`) but
   * checked against nothing. The host never writes to `other` unless it is the `file` of a change
   * of the same turn (#255).
   */
  readonly rename?: { readonly role: 'from' | 'to'; readonly other: string };
  /**
   * The patch leaves lines out: `more`, or no lines while the counts are not 0/0 (OpenCode's
   * placeholder for the files past the 10 MB cap of one diff call, #225). The host fetches the
   * patch again with `context=3`.
   */
  readonly truncated: boolean;
  /**
   * A side holds U+FFFD, OpenCode's stand-in for bytes that are no UTF-8 (#225): the patch does
   * not hold the file's bytes, so nothing restores the file from it (`reverseApply` refuses a
   * removed line with it; a deleted file is not recreated from `sides`).
   */
  readonly lossy: boolean;
  /** A text diff is shown: text content, not deleted, not part of a rename. */
  readonly textDiff: boolean;
  /**
   * The parsed patch, when it parsed to one file (no hunks for an empty patch); not for `tooLarge`
   * nor for a `binary` change over `maxTextSizeKB`, so that nothing keeps a large patch in memory.
   */
  readonly patch?: FilePatch;
  /** Why it is `malformed`. */
  readonly error?: PatchError;
}

/** The first units of a side in the patch, no more than `BINARY_PROBE`. */
function sidePrefix(file: FilePatch, side: (line: PatchLine) => boolean): string {
  let text = '';
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (!side(line)) continue;
      text += token(line).slice(0, BINARY_PROBE - text.length);
      if (text.length >= BINARY_PROBE) return text;
    }
  }
  return text;
}

/** A 32-bit FNV-1a hash of a text's UTF-16 units. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Classifies the changes of one turn or task (FR-CHG-18): text, binary, too large or malformed;
 * truncated; and the rename pairs among them (OpenCode lists a rename as a deleted and an added
 * file: paired when the deleted file's content equals the added one's, both non-empty and not cut
 * by `more`, in the order given). The binary test reads the first 8 KB of each side as the patch
 * has it, which is the file's start for a full-context patch. Patches are parsed within the bounds
 * of `limitsForTextSize(maxTextSizeKB)` (and the `maxLength`/`maxLines` given, if smaller): a longer
 * one is `tooLarge` without being parsed.
 */
export function classify(
  changes: readonly ChangeInput[],
  options?: ClassifyOptions,
): PatchResult<Classification[]> {
  try {
    const list: unknown = changes;
    if (!Array.isArray(list)) return fail('invalidInput', 'the changes are not a list');
    const given = limitsOf(options);
    const derived = limitsForTextSize(options?.maxTextSizeKB);
    const limits: Limits = {
      maxLength: Math.min(given.maxLength, derived.maxLength),
      maxLines: Math.min(given.maxLines, derived.maxLines),
    };
    const limit = textSizeBytes(options?.maxTextSizeKB);
    type Mutable = { -readonly [K in keyof Classification]: Classification[K] };
    const results: Mutable[] = [];
    for (const change of changes) results.push(classifyOne(change, limits, limit));
    pairRenames(results);
    return ok(results);
  } catch (error) {
    return internal(error);
  }
}

/**
 * Marks the rename pairs among `results`. Contents are keyed by length and hash (a JavaScript map
 * hashes a long string by its length only, so equal-length contents would make it quadratic) and
 * compared in full on a hit.
 */
function pairRenames(
  results: { -readonly [K in keyof Classification]: Classification[K] }[],
): void {
  /**
   * The content of an added or deleted text file, when its patch proves to hold it all: the
   * `/dev/null` side (`isNew`/`isDeleted`) is the proof, not the status, which a cut patch can
   * carry too (#255).
   */
  const contentOf = (result: Classification): string | undefined => {
    if (
      result.status === 'modified' ||
      result.content !== 'text' ||
      result.truncated ||
      result.patch === undefined ||
      result.rename !== undefined ||
      (result.status === 'deleted' ? !result.patch.isDeleted : !result.patch.isNew)
    ) {
      return undefined;
    }
    const both = sides(result.patch, {});
    if (!both.ok) return undefined;
    const content = result.status === 'deleted' ? both.value.before : both.value.after;
    return content === '' ? undefined : content;
  };
  const contents = results.map(contentOf);
  const keyOf = (content: string) => `${String(content.length)}:${String(fnv1a(content))}`;
  /** Deleted files by the key of their content, in order. */
  const deleted = new Map<string, number[]>();
  results.forEach((result, index) => {
    const content = contents[index];
    if (result.status !== 'deleted' || content === undefined) return;
    const key = keyOf(content);
    const queue = deleted.get(key);
    if (queue === undefined) deleted.set(key, [index]);
    else queue.push(index);
  });
  results.forEach((result, index) => {
    const content = contents[index];
    if (result.status !== 'added' || content === undefined) return;
    const queue = deleted.get(keyOf(content));
    if (queue === undefined) return;
    const at = queue.findIndex((candidate) => contents[candidate] === content);
    if (at === -1) return;
    const [from] = queue.splice(at, 1);
    const source = from === undefined ? undefined : results[from];
    if (source === undefined) return;
    source.rename = { role: 'from', other: result.file };
    source.textDiff = false;
    result.rename = { role: 'to', other: source.file };
    result.textDiff = false;
  });
}

function classifyOne(
  change: ChangeInput,
  limits: Limits,
  limit: number,
): { -readonly [K in keyof Classification]: Classification[K] } {
  const file = typeof change?.file === 'string' ? change.file : '';
  const status: FileDiffInfo['status'] =
    change?.status === 'added' || change?.status === 'deleted' ? change.status : 'modified';
  const truncated = change?.more === true;
  const base = { file, status, truncated, lossy: false, textDiff: false };
  const parsed = parse(change?.patch, limits);
  if (!parsed.ok) {
    if (parsed.error.code === 'tooLarge') return { ...base, content: 'tooLarge' };
    return { ...base, content: 'malformed', error: parsed.error };
  }
  if (parsed.value.length > 1) {
    return {
      ...base,
      content: 'malformed',
      error: { code: 'multipleFiles', message: 'the patch holds more than one file' },
    };
  }
  const patch = parsed.value[0] ?? {
    isNew: status === 'added',
    isDeleted: status === 'deleted',
    binary: false,
    hunks: [],
  };
  const rename =
    patch.renameFrom !== undefined &&
    patch.renameTo !== undefined &&
    patch.renameFrom !== patch.renameTo
      ? status === 'deleted'
        ? { role: 'from' as const, other: patch.renameTo }
        : { role: 'to' as const, other: patch.renameFrom }
      : undefined;
  const named = rename === undefined ? base : { ...base, rename };
  const overLimit = () =>
    (typeof change.sizeBytes === 'number' && change.sizeBytes > limit) ||
    sideSize(patch, onOld, limit) > limit ||
    sideSize(patch, onNew, limit) > limit;
  if (patch.binary || isBinary(sidePrefix(patch, onOld)) || isBinary(sidePrefix(patch, onNew))) {
    // Over the size limit, without the parsed patch, as for `tooLarge`.
    return overLimit() ? { ...named, content: 'binary' } : { ...named, patch, content: 'binary' };
  }
  // No lines: a binary or empty file (0/0, #225), or OpenCode's placeholder for a file past the
  // 10 MB cap of one diff call (counts kept, lines left out).
  if (patch.hunks.length === 0) {
    const counted = [change.additions, change.deletions].some(
      (count) => typeof count === 'number' && count > 0,
    );
    return { ...named, patch, content: 'unknown', truncated: truncated || counted };
  }
  // Without the parsed patch: nothing keeps it in memory for a change that shows no diff.
  if (overLimit()) return { ...named, content: 'tooLarge' };
  const lossy = patch.hunks.some((hunk) => hunk.lines.some((line) => line.text.includes('\uFFFD')));
  return {
    ...named,
    patch,
    lossy,
    content: 'text',
    textDiff: status !== 'deleted' && rename === undefined,
  };
}

// ---------------------------------------------------------------------------------------------
// invert, forwardApply (v0.7.0, #358)

/**
 * The same change the other way round (F9 of #18): added lines become removed ones and back, the
 * old and new starts and counts swap, an added file becomes a deleted one and back, and so do the
 * paths. A line's `noNewline` stays with it. Pure; takes the file patches of `parsePatch` only.
 */
export function invertPatch(file: FilePatch): FilePatch {
  const flip = (kind: LineKind): LineKind =>
    kind === 'added' ? 'removed' : kind === 'removed' ? 'added' : 'context';
  const inverted: {
    -readonly [K in keyof FilePatch]: FilePatch[K];
  } = {
    isNew: file.isDeleted,
    isDeleted: file.isNew,
    binary: file.binary,
    hunks: file.hunks.map((hunk) => ({
      oldStart: hunk.newStart,
      oldLines: hunk.newLines,
      newStart: hunk.oldStart,
      newLines: hunk.oldLines,
      section: hunk.section,
      // A removed line before an added one stays first: the order of a side's lines is kept.
      lines: hunk.lines.map((line) =>
        line.noNewline === true
          ? { kind: flip(line.kind), text: line.text, noNewline: true as const }
          : { kind: flip(line.kind), text: line.text },
      ),
    })),
  };
  if (file.newPath !== undefined) inverted.oldPath = file.newPath;
  if (file.oldPath !== undefined) inverted.newPath = file.oldPath;
  if (file.renameTo !== undefined) inverted.renameFrom = file.renameTo;
  if (file.renameFrom !== undefined) inverted.renameTo = file.renameFrom;
  if (file.unsafePath === true) inverted.unsafePath = true;
  return inverted;
}

/**
 * Applies a change to the current file (the "after" side of a held edit, SPEC-CHG-04, F9 of #18):
 * `reverseApply` of the inverted patch, with the same strictness, limits and pins. A conflict means
 * the file no longer holds what the change was made against: "Open diff not available". An added
 * file applies only to a missing or empty file; a deleted one only to a file that holds exactly its
 * lines (the result is then the empty text: the caller shows no file).
 */
export function forwardApply(
  current: string,
  file: FilePatch,
  options?: ApplyOptions,
): ApplyResult {
  try {
    return reverse(current, invertPatch(file), options);
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown failure';
    return applyError('internal', message);
  }
}
