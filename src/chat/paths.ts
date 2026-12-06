// File paths in model output (SPEC-CHAT-12, FR-UI-04): what is a candidate for a file link, and
// the place it names. Shared by the webview, which finds candidates in the text of an answer, and
// the host, which reads the place again from the candidate the webview sends and decides on its
// own whether it is a file in a workspace folder (chat/files.ts). A candidate is only ever a
// question to the host: the webview never learns more than "this one is a file there".
// Pure functions and constants only: no VS Code API, no DOM, no Node.

/** A message is checked with at most this many candidates, the first in reading order. */
export const MAX_PATH_CANDIDATES = 500;

/** Longer candidates are no paths (in UTF-16 units; 4096 is `PATH_MAX` on Linux). */
export const MAX_PATH_LENGTH = 4096;

/** The highest line or column a candidate names; a longer number is no line. */
const MAX_NUMBER_DIGITS = 9;

/** A file and, if the candidate names one, a line and a column (1-based). */
export interface FileLocation {
  path: string;
  line?: number;
  column?: number;
}

const DIGITS = `\\d{1,${String(MAX_NUMBER_DIGITS)}}`;

/**
 * The place at the end of a candidate: `:line`, `:line:col`, or GitHub's `#Lline`, `#LlineCcol`
 * and a range `#L10-L20` (its first line).
 */
const PLACE = new RegExp(
  `(?::(${DIGITS})(?::(${DIGITS}))?|#L(${DIGITS})(?:C(${DIGITS}))?(?:-L?${DIGITS}(?:C${DIGITS})?)?)$`,
);

/** Control characters: never in a path the chat editor links. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** A scheme (`http:`, `file:`, `command:`, ...); a Windows drive letter is none. */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const DRIVE = /^[A-Za-z]:[\\/]/;

/**
 * Whether the last segment has an extension with a letter in it (`.ts`, `.env`, `.d.ts`; not `.5`).
 * No regular expression over the whole segment: one that backtracks takes quadratic time on a
 * long segment of dots and letters.
 */
function hasExtension(last: string): boolean {
  const extension = last.slice(last.lastIndexOf('.') + 1);
  return last.includes('.') && /^[\p{L}\p{N}_-]+$/u.test(extension) && /\p{L}/u.test(extension);
}

/**
 * Whether `path` looks like a file path: not empty, at most `MAX_PATH_LENGTH` long, no control
 * characters and no URL (a scheme other than a drive letter), and a slash or backslash in it or an
 * extension on its last segment, with a letter or digit somewhere. Whether it is a file is the
 * host's question.
 */
export function isPathLike(path: string): boolean {
  if (path === '' || path.length > MAX_PATH_LENGTH || CONTROL.test(path)) return false;
  if (SCHEME.test(path) && !DRIVE.test(path)) return false;
  if (!/[\p{L}\p{N}]/u.test(path)) return false;
  const last = path.split(/[\\/]/).at(-1) ?? '';
  return /[\\/]/.test(path) || hasExtension(last);
}

/**
 * The file and the place a candidate names (`src/a.ts:42:7` is `src/a.ts`, line 42, column 7), or
 * undefined if it is no path. Line and column 0 count as 1.
 */
export function parseLocation(candidate: string): FileLocation | undefined {
  if (candidate.length > MAX_PATH_LENGTH) return undefined;
  const place = PLACE.exec(candidate);
  const path = place ? candidate.slice(0, place.index) : candidate;
  if (!isPathLike(path)) return undefined;
  const location: FileLocation = { path };
  const line = place?.[1] ?? place?.[3];
  const column = place?.[2] ?? place?.[4];
  if (line !== undefined) location.line = Math.max(1, Number(line));
  if (column !== undefined) location.column = Math.max(1, Number(column));
  return location;
}

/** A candidate as it stands in a text: where it starts and ends, and its text. */
export interface PathMatch {
  start: number;
  end: number;
  candidate: string;
}

/**
 * A run of characters that can be a path in running text: no white space, quotes, backticks,
 * brackets, commas, semicolons, pipes or asterisks (Markdown leaves some of them in the text).
 */
const WORD = /[^\s"'`<>()[\]{},;|*]+/gu;

/** Punctuation that ends a sentence rather than a path: `see src/a.ts.` names `src/a.ts`. */
const TRAILING = new Set(['.', ',', ':', ';', '!', '?']);

/** `word` without its trailing sentence punctuation: a loop, linear in the length of the word. */
function trimTrailing(word: string): string {
  let end = word.length;
  while (end > 0 && TRAILING.has(word.charAt(end - 1))) end--;
  return word.slice(0, end);
}

/**
 * The candidates of running text, in order: paths with an extension or a slash, optionally with a
 * place (`:line`, `:line:col`, `#Lline`). White space ends a candidate here; a path with spaces is
 * found in inline code (`codePath`) or a Markdown link (`linkPath`). It stops after `limit`.
 */
export function findPaths(text: string, limit = Infinity): PathMatch[] {
  const found: PathMatch[] = [];
  for (const match of text.matchAll(WORD)) {
    if (found.length >= limit) break;
    const word = match[0];
    // A long run is no path: not even trimmed, so a line of a million characters costs one test.
    if (word.length > MAX_PATH_LENGTH + 32) continue;
    const candidate = trimTrailing(word);
    if (candidate.includes('://') || parseLocation(candidate) === undefined) continue;
    found.push({ start: match.index, end: match.index + candidate.length, candidate });
  }
  return found;
}

/** The candidate of an inline code span: all of its text, trimmed (spaces allowed), or none. */
export function codePath(code: string): string | undefined {
  const candidate = code.trim();
  if (/[\r\n]/.test(candidate) || candidate.includes('://')) return undefined;
  return parseLocation(candidate) === undefined ? undefined : candidate;
}

/**
 * The candidate of a Markdown link's target: a path without a scheme (`[a](src/a.ts#L3)`,
 * `[b](<my file.ts>)`), percent-decoded as markdown-it encoded it; none for a URL.
 */
export function linkPath(href: string): string | undefined {
  if (href === '' || href.startsWith('#') || SCHEME.test(href) || href.startsWith('//')) {
    // Drive letters are written `C:/...` here too: a scheme for markdown-it, a path for us.
    if (!DRIVE.test(href)) return undefined;
  }
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    // Not percent-encoded as markdown-it does it: taken as it is.
  }
  return parseLocation(decoded) === undefined ? undefined : decoded;
}
