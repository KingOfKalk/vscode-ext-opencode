// The @-mentions of the input box on the host (SPEC-CHAT-09, FR-CTX-02, FR-SUB-06; #169): what the
// popup offers for the text typed after `@`, and what a pick adds. No VS Code API: the glue is
// chat/mentionHost.ts, the tests drive this with fakes.
//
// Files and folders (decision 4.1 of #15, option a):
// - An index of the workspace's files, built on the first query from `workspace.findFiles` (which
//   leaves out what `files.exclude` hides, and here also `search.exclude` and `.git`), at most
//   `MAX_INDEX_FILES`, then kept up to date by a file system watcher. The visible files are listed
//   first; the hidden ones fill what is left of the cap (#220), so a large hidden folder (`.venv`)
//   never pushes a visible file out. The folders are those the files are in. It needs no OpenCode,
//   so the popup works while OpenCode starts.
// - Past the cap the index is incomplete: a query goes to OpenCode's finder (`GET /api/fs/find`,
//   probe P9) instead. It ignores `.gitignore`, `files.exclude` and hidden files, so its entries are
//   filtered here like the index's (owner decision of 2026-12-06). Without OpenCode, or for an
//   empty query, the incomplete index answers. If only the hidden files did not all fit, the index
//   answers, and for a typed query the finder's entries join its own.
// Each answer is filtered before the webview sees a path (the webview renders model output and is
// untrusted, overview §3.4):
// 1. Hidden: a path with a segment that starts with `.` (relative to its workspace folder) is
//    offered only if Git answered that it is not ignored (rule 3), about the path itself; without
//    that answer (no repository, Git slow or failing) it is not (owner decision on #220: the
//    fail-closed rule of #169, applied to hidden paths always). Anything in a `.git` folder, or a
//    `.git` file, at any depth (files.ts `inGitFolder`), is never offered, nor asked of Git, nor
//    anything in a folder that holds `HEAD`, `objects/` and `refs/` (a Git directory under another
//    name: `.bare`, `x.git`; files.ts `FileResolver.inGitDirectory`, #242). Nested workspace
//    folders (`/repo` and `/repo/.cfg`): a path is hidden, in `.git` or excluded if it is so
//    relative to any workspace folder it is in (#242: one rule, the stricter view). A hidden folder
//    is offered only if each entry of its listing (what OpenCode sends for a folder: the names of
//    its entries, one level; contract probe of #242) has Git's "not ignored" too, and it has at
//    most `MAX_HIDDEN_FOLDER_ENTRIES` (`.vscode/` with `.vscode/*` and `!settings.json` is not).
// 2. Excluded: `files.exclude` and `search.exclude` (the finder's entries; the index never has them).
//    The patterns come from settings a cloned repository can bring, so they are matched with
//    bounded work and capped (`globMatcher`).
// 3. Ignored: the repository's ignore rules, asked of the Git extension (as the chips' badge,
//    FR-CTX-07) after rule 4, about paths without a link above them (files.ts `ignoreCheckPaths`);
//    an answer is kept until the rules may have changed (a `.gitignore` or `.git/info/exclude`,
//    Git's settings, Workspace Trust), a "not ignored" at most `NOT_IGNORED_ANSWER_TTL_MS` (#242:
//    the watcher misses rule files, see there); an answer to a question asked before such a change
//    is dropped. Git's
//    answers that refuse an entry leave it out of the next ranking. It fails closed where a
//    repository exists (owner decision on #169): a path Git has a repository for but gives no
//    answer about (its check failed, timed out or hangs; the repository failed lately; Git still
//    starting) is not offered either, for that answer only; nothing is kept for it here
//    (contextCommands.ts `ignoreStatus` does not ask Git again about a path or a repository that
//    failed for 30 s). A visible path is
//    offered without an answer only if Git has no repository for it and no `.git` is in its folder
//    or any folder above it, up to the file system root (`IgnoreStatus` in files.ts); a hidden one
//    never (rule 1).
// 4. Confined: the resolver of the clickable file paths (chat/files.ts) finds it in a workspace
//    folder as a file or a folder, walked from the folder's real path, a link followed only to a
//    target in a workspace folder. A file behind a link out of the workspace is never named. A path
//    behind a link in the workspace is judged by its target too: a target that is hidden, excluded,
//    ignored or in `.git` (`notes.txt` -> `.env`, `cfg` -> `.git`) is not offered.
// 5. Plain: a label or a subagent's name with a hidden character (bidi, zero-width, a Unicode tag;
//    ui/safeText.ts `hasHidden`) is not offered: it could show as another name in the popup, or put
//    text into the message that nobody sees. A subagent's description shows them as escapes.
// One search runs per chat editor at a time; the newest query waits for it (`MentionSession`).
// Subagents: the agents of `GET /api/agent` with mode `subagent` or `all`, not hidden (api/pickers.ts).
//
// The query is at most `MAX_MENTION_QUERY_LENGTH` characters (checks.ts drops a longer one; the
// finder refuses 100,000 with 431). Matching is fuzzy and case-insensitive: the characters of the
// query in order, best first (the name itself, then a name that starts with it, then the text in
// one piece, then the characters spread out), for the same score a visible path before a hidden one
// (#220), then shorter paths before longer ones. The best `MAX_MENTION_CANDIDATES` visible and the
// best as many hidden ones are the candidates, so hidden matches never crowd out visible ones (the
// finder's entries alone keep its order: it gives no score). An answer has at most
// `MAX_MENTION_RESULTS` entries, the files and folders first; each group gets at least
// `MIN_GROUP_RESULTS` of its matches before the other one fills the rest.
//
// A pick names an entry of an answer by its key (`MentionSession`); the host adds what it offered
// there, a file or folder through the checks of the `+` button (chat/contextCommands.ts), never a
// path the webview names. The webview cannot list or read anything outside the workspace folders:
// every path it sees passed rule 4.
import * as nodePath from 'node:path';
import {
  MAX_MENTION_DESCRIPTION_LENGTH,
  MAX_MENTION_QUERY_LENGTH,
  MAX_MENTION_RESULTS,
  type ViewMention,
} from './protocol';
import { escapeHidden, hasHidden } from '../ui/safeText';
import { type CheckedPath, ignoreCheckPaths, type IgnoreStatus, inGitFolder } from './files';

/** The index holds at most this many files; past it the finder of OpenCode answers. */
export const MAX_INDEX_FILES = 50_000;

/**
 * How long the first query waits for the listing of the files (`findFiles`); past it the index is
 * incomplete (the finder answers a typed query) until the listing comes.
 */
export const INDEX_LIST_TIMEOUT_MS = 10_000;

/**
 * How long the first query waits for the listing of the hidden files, after the visible ones came
 * (#220); past it the visible files answer, and the hidden ones join when their listing comes.
 */
export const INDEX_HIDDEN_LIST_TIMEOUT_MS = 3_000;

/** Of the ranked matches, at most this many are filtered for one answer (and asked of the finder). */
export const MAX_MENTION_CANDIDATES = 200;

/**
 * If Git refuses most hidden candidates of an answer as ignored (`.venv`, `.cache`), the next best
 * hidden ones are tried, up to this many rounds of `MAX_MENTION_CANDIDATES` in all (#220).
 */
export const MAX_HIDDEN_ROUNDS = 5;

/**
 * The resolver and Git check at least this many candidates at once, so 400 refused candidates
 * cost a few Git checks, not one per candidate.
 */
export const MIN_CONFINE_SLICE = 50;

/**
 * Git's "not ignored" about a path, hidden or visible, is kept this long (#220, #242): a rule the
 * extension does not see change offers a file at most this long after it. Unseen are
 * `core.excludesFile`, a `.gitignore` above the workspace folder, `git rm --cached`, Git turned
 * off, and every rule file the watcher does not report: one in a Git directory outside the
 * workspace (a gitfile that points elsewhere) or under another name (`.bare`), and anything
 * `files.watcherExclude` leaves out, which a cloned repository can set for `.git/**` (VS Code's
 * workspace watcher applies it, and the watcher of a string glob gets only its events). "Ignored"
 * is kept until the ignore rules change: a missing offer, not an exposure.
 */
export const NOT_IGNORED_ANSWER_TTL_MS = 30_000;

/**
 * A hidden folder is offered only if it has at most this many entries, each with Git's "not
 * ignored" (#242): OpenCode sends a folder as the names of its entries, ignored ones too.
 */
export const MAX_HIDDEN_FOLDER_ENTRIES = 100;

/**
 * One answer reads and asks Git about at most this many entries of hidden folders' listings in all
 * (security review 1 of #242, R3); a hidden folder whose listing does not fit is not offered.
 */
export const MAX_LISTED_ENTRIES_PER_ANSWER = 1000;

/** What one answer may still list of hidden folders' entries. */
interface Budget {
  left: number;
}

/**
 * At most this many hidden files the watcher saw come while the hidden listing was pending are
 * kept for it (#242); past it the hidden files stay incomplete (the finder fills in).
 */
export const MAX_CREATED_WHILE_LISTING = 1000;

/** Each group gets at least this many of its matches. */
export const MIN_GROUP_RESULTS = 25;

/**
 * A search that has not ended after this long is given up (`MentionSession`): longer than the
 * listing's wait and a few ignore checks of 3 s together, so only a search that hangs reaches it.
 */
export const MENTION_SEARCH_TIMEOUT_MS = 30_000;

/** How many answers of a chat editor a pick may name: the newest ones. */
export const MAX_KEPT_ANSWERS = 4;

/** What an entry stands for on the host: never sent to the webview as it is. */
export type MentionTarget =
  | { kind: 'file' | 'folder'; path: string; label: string }
  | { kind: 'agent'; name: string; description?: string };

/** A subagent the popup may offer. */
export interface MentionAgent {
  name: string;
  description?: string;
}

/** A workspace folder on the file system. */
export interface MentionFolder {
  name: string;
  path: string;
}

/** What the index needs of VS Code and OpenCode. */
export interface MentionHost {
  /** The workspace folders on the file system (`file` URIs). */
  folders(): readonly MentionFolder[];
  /**
   * Up to `max` files of the workspace, as file system paths: `findFiles`, without what
   * `files.exclude`, `search.exclude` and hidden files leave out.
   */
  list(max: number): Promise<string[]>;
  /**
   * Up to `max` hidden files of the workspace (a segment that starts with `.`), as file system
   * paths: `findFiles`, without what `files.exclude`, `search.exclude` and `.git` leave out (#220).
   * The index takes only hidden paths of it, never one in `.git`, whatever it lists.
   */
  listHidden(max: number): Promise<string[]>;
  /** Whether `files.exclude` or `search.exclude` hide a path relative to its workspace folder. */
  excluded(relative: string): boolean;
  /**
   * What the repository's ignore rules say of each of `paths` (files.ts `IgnoreStatus`). A path
   * missing from the answer is `unknown`.
   */
  ignored(paths: readonly string[]): Promise<ReadonlyMap<string, IgnoreStatus>>;
  /**
   * The check of one answer: the checked path, and the target its links lead to, if the resolver
   * finds it in a workspace folder as `kind` (chat/files.ts) and its target is in no Git directory
   * under another name (`FileResolver.inGitDirectory`, #242). A new one per answer, so its cache
   * lasts one answer.
   */
  checker(): (path: string, kind: 'file' | 'folder') => Promise<CheckedPath | undefined>;
  /**
   * The names of the entries of a checked folder (a `CheckedPath.target`), at most `max + 1` of
   * them read; undefined if it cannot be read (#242).
   */
  entries(folder: string, max: number): Promise<string[] | undefined>;
  /**
   * OpenCode's finder: up to `limit` files and folders for `query`, as file system paths, best
   * first; undefined when it cannot answer (not connected, an error).
   */
  find(
    query: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<{ path: string; kind: 'file' | 'folder' }[] | undefined>;
  /** The subagents of the catalog: mode `subagent` or `all`, not hidden. */
  subagents(): readonly MentionAgent[];
}

/** `text` cut to `max` characters (code points), the last of them "…". */
function cut(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`;
}

/** The segments of a path relative to its folder (either separator). */
const segments = (relative: string) => relative.split(/[\\/]/).filter((part) => part !== '');

/**
 * Rule 1: a segment that starts with `.` (`.env`, `.github/ci.yml`, `a/.cache/b`): offered only
 * with Git's "not ignored" (#220).
 */
export function isHiddenPath(relative: string): boolean {
  return segments(relative).some((part) => part.startsWith('.'));
}

/**
 * The score of `label` for `query` (both compared in lower case), higher is better; undefined if
 * the characters of the query are not in it in order. An empty query matches everything, the
 * shallow paths first.
 */
export function fuzzyScore(query: string, label: string): number | undefined {
  const text = label.toLowerCase();
  if (query === '') return -segments(text).length;
  const wanted = query.toLowerCase();
  let score = 0;
  let from = 0;
  for (const char of wanted) {
    const at = text.indexOf(char, from);
    if (at < 0) return undefined;
    // In one piece with the one before, and at the start of a name or a word.
    if (score > 0 && at === from) score += 5;
    score += 1;
    const before = text[at - 1];
    if (at === 0 || before === '/' || before === '.' || before === '-' || before === '_') {
      score += 3;
    }
    from = at + char.length;
  }
  const trimmed = text.endsWith('/') ? text.slice(0, -1) : text;
  const name = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  if (name === wanted || trimmed === wanted) score += 1000;
  else if (name.startsWith(wanted)) score += 500;
  else if (text.includes(wanted)) score += 200;
  return score;
}

interface Ranked<T> {
  item: T;
  score: number;
  /** A hidden path: after a visible one of the same score (#220). */
  hidden: boolean;
  label: string;
}

const better = <T>(a: Ranked<T>, b: Ranked<T>) =>
  b.score - a.score ||
  Number(a.hidden) - Number(b.hidden) ||
  a.label.length - b.label.length ||
  (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);

/**
 * The best `max` of `items` for `query`, best first: a bounded selection, so 50,000 paths cost one
 * pass and no sort of all of them. For the same score an item `hiddenOf` names comes after one it
 * does not (#220: `src/…` before `.github/…`).
 */
export function rank<T>(
  items: Iterable<T>,
  labelOf: (item: T) => string,
  query: string,
  max: number,
  hiddenOf: (item: T) => boolean = () => false,
): T[] {
  const best: Ranked<T>[] = [];
  if (max <= 0) return [];
  for (const item of items) {
    const label = labelOf(item);
    const score = fuzzyScore(query, label);
    if (score === undefined) continue;
    const ranked = { item, score, hidden: hiddenOf(item), label };
    if (best.length === max && better(ranked, best[max - 1] as Ranked<T>) >= 0) continue;
    // Binary search for its place.
    let low = 0;
    let high = best.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (better(best[middle] as Ranked<T>, ranked) <= 0) low = middle + 1;
      else high = middle;
    }
    best.splice(low, 0, ranked);
    if (best.length > max) best.pop();
  }
  return best.map((ranked) => ranked.item);
}

/** At most this many exclude patterns are read (`files.exclude` and `search.exclude` together). */
export const MAX_EXCLUDE_PATTERNS = 100;

/** An exclude pattern longer than this (characters) hides nothing. */
export const MAX_EXCLUDE_PATTERN_LENGTH = 256;

/** An exclude pattern whose braces make more alternatives than this hides nothing. */
export const MAX_GLOB_ALTERNATIVES = 32;

/**
 * At most this many globs are tested: the brace alternatives of all patterns together, each once.
 * The pattern that would go past it hides nothing, nor does any pattern after it.
 */
export const MAX_EXCLUDE_GLOBS = 256;

/** The globs tested have at most this many characters together; past it as `MAX_EXCLUDE_GLOBS`. */
export const MAX_EXCLUDE_GLOB_TEXT = 8192;

/**
 * The work of one step of the exclude test (all globs against one segment of a path, in character
 * comparisons) is capped at this; past it the test gives up on that segment: it hides nothing, nor
 * anything below it. Real patterns stay far below it (a step costs about the patterns' length).
 */
export const MAX_EXCLUDE_STEP_WORK = 10_000;

/**
 * A step that reaches more places of the globs than this gives up as at `MAX_EXCLUDE_STEP_WORK`.
 * Real patterns reach a few per glob (a `**` and the segment after it).
 */
export const MAX_EXCLUDE_LIVE = 1024;

/**
 * The work of the exclude test in all (the steps' comparisons and places, and the characters of the
 * paths it reads) is at most this at once, about 0.1 to 0.2 s; then it comes back at
 * `EXCLUDE_WORK_PER_SECOND`, counted between tests (not while one runs). Without work left a path
 * is not hidden, and nothing is kept for it, so a listing of 50,000 paths against costly patterns
 * ends in time. 50,000 paths against the default patterns cost up to about 15 million.
 */
export const MAX_EXCLUDE_WORK = 20_000_000;

/** How fast the work of the exclude test comes back after it was spent: a tenth per second. */
export const EXCLUDE_WORK_PER_SECOND = MAX_EXCLUDE_WORK / 10;

/** The exclude test keeps what it found for at most this many folders, then starts again. */
export const MAX_EXCLUDE_FOLDERS = 4096;

/**
 * What the exclude test keeps for its folders holds at most this many places and name characters
 * together (a few MB), then it starts again.
 */
export const MAX_EXCLUDE_KEPT = 1 << 20;

/** One character of a segment pattern: itself, `?`, or `[...]`. */
type GlobChar =
  | { kind: 'char'; char: string }
  | { kind: 'any' }
  | { kind: 'class'; negated: boolean; ranges: [string, string][] };

/** A segment pattern: its characters, `*` (a run of `*` is one) as `star`. */
type GlobToken = GlobChar | { kind: 'star' };

/**
 * The characters between two `*` of a segment pattern: as text if they are plain characters (then
 * found with `indexOf`), else as characters to compare one by one.
 */
interface GlobPiece {
  chars: GlobChar[];
  text: string | undefined;
}

/**
 * A segment pattern as its pieces between the `*`: without a `*` one piece, which is the whole
 * name; with `*` the first piece starts the name, the last ends it, and the ones between come in
 * order, each found as early as it can be (which finds a match whenever there is one).
 */
interface SegmentPattern {
  pieces: GlobPiece[];
  stars: boolean;
}

/** One segment of a glob: `**` (any number of segments), a plain name, or a pattern. */
type GlobSegment =
  | { kind: 'globstar' }
  | { kind: 'name'; name: string }
  | { kind: 'pattern'; pattern: SegmentPattern };

/**
 * Where the class `[...]` that opens at `index` of `text` ends (its `]`); -1 if none does. Braces,
 * commas and `/` in a class are characters of it, and so is a `]` first in it (`[]x]`, `[!]x]`), as
 * in VS Code's globs.
 */
function classEnd(text: string, index: number): number {
  if (text[index] !== '[') return -1;
  let from = index + 1;
  if (text[from] === '!' || text[from] === '^') from++;
  if (text[from] === ']') from++;
  return text.indexOf(']', from);
}

/**
 * The alternatives of a glob's braces (`{a,b}c` is `ac` and `bc`, nested braces too), each once;
 * undefined for an open brace or more than `MAX_GLOB_ALTERNATIVES` alternatives. Each step replaces
 * one text by its alternatives, so the count only grows: past the cap it stops.
 */
export function braceAlternatives(glob: string): string[] | undefined {
  const done = new Set<string>();
  const seen = new Set([glob]);
  const todo = [glob];
  while (todo.length > 0) {
    const text = todo.pop() as string;
    let open = -1;
    let depth = 0;
    const commas: number[] = [];
    let close = -1;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      const end = classEnd(text, index);
      if (end > index) {
        index = end;
        continue;
      }
      if (char === '{') {
        if (depth === 0) open = index;
        depth++;
      } else if (char === '}' && depth > 0) {
        depth--;
        if (depth === 0) {
          close = index;
          break;
        }
      } else if (char === ',' && depth === 1) commas.push(index);
    }
    if (depth > 0) return undefined;
    if (close < 0) {
      done.add(text);
      continue;
    }
    const before = text.slice(0, open);
    const after = text.slice(close + 1);
    const bounds = [open, ...commas, close];
    for (let part = 0; part + 1 < bounds.length; part++) {
      const alternative = `${before}${text.slice((bounds[part] as number) + 1, bounds[part + 1])}${after}`;
      if (seen.has(alternative)) continue;
      seen.add(alternative);
      todo.push(alternative);
    }
    if (done.size + todo.length > MAX_GLOB_ALTERNATIVES) return undefined;
  }
  return [...done];
}

/** The tokens of one segment pattern (no braces; a `/` only in a class, where it is dropped). */
function segmentTokens(segment: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index] as string;
    if (char === '*') {
      if (tokens.at(-1)?.kind !== 'star') tokens.push({ kind: 'star' });
    } else if (char === '?') tokens.push({ kind: 'any' });
    else if (classEnd(segment, index) > index) {
      const close = classEnd(segment, index);
      let body = segment
        .slice(index + 1, close)
        .split('/')
        .join('');
      const negated = body.startsWith('!') || body.startsWith('^');
      if (negated) body = body.slice(1);
      const ranges: [string, string][] = [];
      for (let at = 0; at < body.length; at++) {
        const from = body[at] as string;
        if (body[at + 1] === '-' && at + 2 < body.length) {
          ranges.push([from, body[at + 2] as string]);
          at += 2;
        } else ranges.push([from, from]);
      }
      tokens.push({ kind: 'class', negated, ranges });
      index = close;
    } else tokens.push({ kind: 'char', char });
  }
  return tokens;
}

/** The tokens of a segment pattern as its pieces between the `*`. */
function segmentPattern(tokens: readonly GlobToken[]): SegmentPattern {
  const pieces: GlobPiece[] = [];
  let chars: GlobChar[] = [];
  const piece = () => ({
    chars,
    text: chars.every((each) => each.kind === 'char')
      ? chars.map((each) => (each as { char: string }).char).join('')
      : undefined,
  });
  for (const token of tokens) {
    if (token.kind !== 'star') {
      chars.push(token);
      continue;
    }
    pieces.push(piece());
    chars = [];
  }
  pieces.push(piece());
  return { pieces, stars: pieces.length > 1 };
}

/** The segments of a glob: split at `/`, but not at one in a class (`[a/b]`). */
function globParts(glob: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (let index = 0; index <= glob.length; index++) {
    const end = classEnd(glob, index);
    if (end > index) {
      index = end;
      continue;
    }
    if (index < glob.length && glob[index] !== '/') continue;
    if (index > from) parts.push(glob.slice(from, index));
    from = index + 1;
  }
  return parts;
}

/**
 * One alternative of a glob as its segments; `**` alone in a segment is any number of them, and a
 * run of them is one.
 */
function globSegments(glob: string): GlobSegment[] {
  const parsed: GlobSegment[] = [];
  for (const segment of globParts(glob)) {
    if (segment === '**') {
      if (parsed.at(-1)?.kind !== 'globstar') parsed.push({ kind: 'globstar' });
      continue;
    }
    const tokens = segmentTokens(segment);
    parsed.push(
      tokens.every((token) => token.kind === 'char')
        ? { kind: 'name', name: segment }
        : { kind: 'pattern', pattern: segmentPattern(tokens) },
    );
  }
  return parsed;
}

/** A key of a glob's segments: the same for globs that differ only in `/` or runs of `**`. */
function globKey(glob: readonly GlobSegment[]): string {
  return JSON.stringify(glob);
}

/** Whether one character token matches `char`. */
function charMatches(token: GlobChar, char: string): boolean {
  if (token.kind === 'any') return true;
  if (token.kind === 'char') return token.char === char;
  const inside = token.ranges.some(([from, to]) => from <= char && char <= to);
  return inside !== token.negated;
}

/**
 * The work a step of the exclude test may still do: `MAX_EXCLUDE_STEP_WORK`, or less if the
 * matcher has less left (`byBudget`). Once it is spent, every match fails, and the step gives up
 * (`spent`).
 */
class Work {
  private left: number;
  private readonly start: number;
  /** The matcher's work left was less than a step's: running out is not the step's own cost. */
  readonly byBudget: boolean;
  constructor(budget: number) {
    this.start = Math.max(0, Math.min(MAX_EXCLUDE_STEP_WORK, budget));
    this.left = this.start;
    this.byBudget = budget < MAX_EXCLUDE_STEP_WORK;
  }
  get spent(): boolean {
    return this.left < 0;
  }
  /** What the step spent. */
  get used(): number {
    return this.start - this.left;
  }
  /** Spends `amount`; false once the work is spent. */
  spend(amount: number): boolean {
    this.left -= amount;
    return this.left >= 0;
  }
}

/** Whether `piece` matches `name` at `at` (the caller made sure it fits). */
function pieceAt(piece: GlobPiece, name: string, at: number, work: Work): boolean {
  if (!work.spend(piece.chars.length)) return false;
  if (piece.text !== undefined) return name.startsWith(piece.text, at);
  return piece.chars.every((char, index) => charMatches(char, name[at + index] as string));
}

/** Where `piece` first matches `name` from `from`, ending by `end`; -1 for nowhere. */
function pieceFrom(piece: GlobPiece, name: string, from: number, end: number, work: Work): number {
  const last = end - piece.chars.length;
  if (last < from) return -1;
  if (piece.text !== undefined) {
    if (!work.spend(end - from)) return -1;
    const found = name.indexOf(piece.text, from);
    return found >= 0 && found <= last ? found : -1;
  }
  for (let at = from; at <= last && !work.spent; at++) {
    if (pieceAt(piece, name, at, work)) return at;
  }
  return -1;
}

/**
 * Whether a segment pattern matches a whole name: the first piece at the start, the last at the
 * end, the ones between each at the first place it fits. Without regular expressions and without
 * going back, so the work is at most the name's length times the pattern's (and capped by `work`).
 */
function segmentMatches({ pieces, stars }: SegmentPattern, name: string, work: Work): boolean {
  const first = pieces[0] as GlobPiece;
  if (!stars) return name.length === first.chars.length && pieceAt(first, name, 0, work);
  const last = pieces.at(-1) as GlobPiece;
  const end = name.length - last.chars.length;
  if (end < first.chars.length || !pieceAt(first, name, 0, work)) return false;
  if (!pieceAt(last, name, end, work)) return false;
  let at = first.chars.length;
  for (let index = 1; index < pieces.length - 1; index++) {
    const piece = pieces[index] as GlobPiece;
    const found = pieceFrom(piece, name, at, end, work);
    if (found < 0) return false;
    at = found + piece.chars.length;
  }
  return true;
}

/** What the exclude test knows after the segments of a folder: hidden, else the places reached. */
interface GlobState {
  hidden: boolean;
  /** The places of the globs reached (indexes into the places of all globs), each once. */
  live: Int32Array;
}

const NOTHING_BELOW: GlobState = { hidden: false, live: new Int32Array(0) };
const HIDDEN: GlobState = { hidden: true, live: new Int32Array(0) };

/** What the exclude test keeps for a folder: its state, and its subfolders' by their names. */
interface KeptFolder {
  state: GlobState;
  children: Map<string, KeptFolder>;
}

/**
 * Glob patterns as `files.exclude` writes them, as one test of a path relative to its workspace
 * folder (`/` between segments): `**`, `*`, `?`, `{a,b}` and `[...]`. A pattern hides the paths it
 * matches and everything below them. A pattern this cannot read (an open brace) hides nothing.
 *
 * The patterns come from the workspace's settings, which a cloned repository can bring
 * (`.vscode/settings.json`), with its own file names, so the test does bounded work whatever they
 * are: no RegExp; all globs advance together one path segment at a time (the places reached in
 * each glob, each once, at most `MAX_EXCLUDE_LIVE`), and what a folder reached is kept, by its
 * names from the workspace folder down, so the files of a folder cost one step each
 * (`MAX_EXCLUDE_FOLDERS`, `MAX_EXCLUDE_KEPT`); each step's work is capped (`MAX_EXCLUDE_STEP_WORK`),
 * and so is the work of all tests together (`MAX_EXCLUDE_WORK`, coming back at
 * `EXCLUDE_WORK_PER_SECOND`). At most `MAX_EXCLUDE_PATTERNS` patterns of at most
 * `MAX_EXCLUDE_PATTERN_LENGTH` characters and `MAX_GLOB_ALTERNATIVES` alternatives each are read,
 * and at most `MAX_EXCLUDE_GLOBS` globs of `MAX_EXCLUDE_GLOB_TEXT` characters together. Past a cap
 * a pattern (or a step, or a path without work left) hides nothing: the filter is the user's
 * convenience, the hidden, ignored and confined rules do not depend on it.
 *
 * `now` (milliseconds) is the clock the work comes back by.
 */
export function globMatcher(
  patterns: readonly string[],
  now: () => number = () => performance.now(),
): (relative: string) => boolean {
  const globs: GlobSegment[][] = [];
  const keys = new Set<string>();
  let text = 0;
  for (const pattern of patterns.slice(0, MAX_EXCLUDE_PATTERNS)) {
    if (pattern.length > MAX_EXCLUDE_PATTERN_LENGTH) continue;
    const alternatives = braceAlternatives(pattern.replace(/\\/g, '/').replace(/^\.\//, ''));
    if (!alternatives) continue;
    const fresh = new Map<string, { glob: GlobSegment[]; length: number }>();
    for (const alternative of alternatives) {
      const glob = globSegments(alternative);
      const key = globKey(glob);
      if (glob.length > 0 && !keys.has(key)) fresh.set(key, { glob, length: alternative.length });
    }
    const length = [...fresh.values()].reduce((sum, each) => sum + each.length, 0);
    // The budget: this pattern and every one after it hide nothing.
    if (globs.length + fresh.size > MAX_EXCLUDE_GLOBS || text + length > MAX_EXCLUDE_GLOB_TEXT) {
      break;
    }
    text += length;
    for (const [key, { glob }] of fresh) {
      keys.add(key);
      globs.push(glob);
    }
  }
  if (globs.length === 0) return () => false;

  // The places of all globs in one list: a glob of n segments has n + 1, the last one its end.
  const at: (GlobSegment | undefined)[] = [];
  const starts: number[] = [];
  for (const glob of globs) {
    starts.push(at.length);
    at.push(...glob, undefined);
  }
  const marks = new Uint8Array(at.length);

  /** Adds a place and the places a `**` there reaches without a segment; true at a glob's end. */
  const reach = (place: number, into: number[]): boolean => {
    let next = place;
    for (;;) {
      if (marks[next] === 0) {
        marks[next] = 1;
        into.push(next);
      }
      const segment = at[next];
      if (segment === undefined) return true;
      if (segment.kind !== 'globstar') return false;
      next++;
    }
  };
  const unmark = (places: readonly number[]) => {
    for (const place of places) marks[place] = 0;
  };

  const root: number[] = [];
  for (const start of starts) reach(start, root);
  unmark(root);
  // A glob of `**` alone ends at the start: it hides any path, not the workspace folder.
  const rootState: GlobState = {
    hidden: false,
    live: Int32Array.from(root.filter((place) => at[place])),
  };

  // The work left (`MAX_EXCLUDE_WORK`), and when the last test ended: it comes back between tests.
  let budget = MAX_EXCLUDE_WORK;
  let ended = now();

  /** Whether the glob at `place` ends there, or after a `**` only. */
  const endsAt = (place: number): boolean => {
    for (let next = place; ; next++) {
      const segment = at[next];
      if (segment === undefined) return true;
      if (segment.kind !== 'globstar') return false;
    }
  };

  /** Whether `segment` takes the path segment `part`; `**` takes any. */
  const takes = (segment: GlobSegment, part: string, work: Work): boolean =>
    segment.kind === 'globstar' ||
    (segment.kind === 'name' ? segment.name === part : segmentMatches(segment.pattern, part, work));

  /**
   * The state after one more segment, a folder; undefined if the matcher's work ran out on the way.
   */
  const step = (state: GlobState, part: string): GlobState | undefined => {
    if (state.hidden || state.live.length === 0) return state;
    const next: number[] = [];
    let hidden = false;
    const work = new Work(budget);
    // A step makes a list of places and keeps it: about as much as 32 places.
    work.spend(32);
    for (const place of state.live) {
      const segment = at[place] as GlobSegment;
      // A place costs its comparison and the places it reaches.
      if (!work.spend(2)) break;
      // `**` takes this segment and stays; another segment that takes it moves on.
      if (takes(segment, part, work)) {
        hidden = reach(segment.kind === 'globstar' ? place : place + 1, next);
      }
      // A glob's end hides this path and all below it: the other places do not matter.
      if (hidden || next.length > MAX_EXCLUDE_LIVE) break;
    }
    unmark(next);
    budget -= work.used;
    if (work.spent) return work.byBudget ? undefined : NOTHING_BELOW;
    if (hidden) return HIDDEN;
    // Past a cap the step gives up: it hides nothing, nor anything below it.
    if (next.length > MAX_EXCLUDE_LIVE) return NOTHING_BELOW;
    return { hidden: false, live: Int32Array.from(next) };
  };

  /**
   * Whether the last segment of a path ends a glob: `step` without the places it reaches.
   * Undefined if the matcher's work ran out on the way.
   */
  const ends = (state: GlobState, part: string): boolean | undefined => {
    if (state.hidden || state.live.length === 0) return state.hidden;
    const work = new Work(budget);
    let hidden = false;
    for (const place of state.live) {
      const segment = at[place] as GlobSegment;
      if (!work.spend(1)) break;
      if (takes(segment, part, work)) {
        hidden = endsAt(segment.kind === 'globstar' ? place : place + 1);
        if (hidden) break;
      }
    }
    budget -= work.used;
    if (work.spent) return work.byBudget ? undefined : false;
    return hidden;
  };

  /** What the folders reached, by their names from the workspace folder down. */
  let kept: KeptFolder = { state: rootState, children: new Map() };
  let keptFolders = 0;
  let keptSize = 0;
  /** Keeps `state` for the folder `name` in `parent`; undefined if it starts again instead. */
  const keep = (parent: KeptFolder, name: string, state: GlobState): KeptFolder | undefined => {
    const size = state.live.length + name.length;
    if (keptFolders >= MAX_EXCLUDE_FOLDERS || keptSize + size > MAX_EXCLUDE_KEPT) {
      kept = { state: rootState, children: new Map() };
      keptFolders = 0;
      keptSize = 0;
      return undefined;
    }
    const folder: KeptFolder = { state, children: new Map() };
    parent.children.set(name, folder);
    keptFolders++;
    keptSize += size;
    return folder;
  };

  const test = (relative: string): boolean => {
    // Reading the path and looking up its folders cost about its length.
    if (budget <= 0) return false;
    budget -= 1 + 2 * relative.length;
    const parts = segments(relative);
    const name = parts.pop();
    if (name === undefined) return false;
    let folder: KeptFolder | undefined = kept;
    let state = rootState;
    for (const part of parts) {
      if (state.hidden || state.live.length === 0) return state.hidden;
      const known: KeptFolder | undefined = folder?.children.get(part);
      if (known) {
        folder = known;
        state = known.state;
        continue;
      }
      const reached = step(state, part);
      // Out of work: not hidden, and nothing kept, so it is tested again once the work came back.
      if (!reached) return false;
      state = reached;
      // Once the kept folders started again, nothing below is kept for this path.
      if (folder) folder = keep(folder, part, state);
    }
    // The last segment may be a file: not kept, and the places it reaches are not needed.
    const known = folder?.children.get(name);
    if (known) return known.state.hidden;
    return ends(state, name) === true;
  };

  return (relative) => {
    budget = Math.min(
      MAX_EXCLUDE_WORK,
      budget + ((now() - ended) * EXCLUDE_WORK_PER_SECOND) / 1000,
    );
    try {
      return test(relative);
    } finally {
      ended = now();
    }
  };
}

/** A file or folder of the index or the finder, with what the popup shows and matches. */
interface PathEntry {
  kind: 'file' | 'folder';
  path: string;
  label: string;
  /** A segment of its path relative to its workspace folder starts with `.` (rule 1). */
  hidden: boolean;
}

/** A path in a workspace folder that rules 1 (`.git`) and 2 let through. */
interface Allowed {
  /** Relative to its workspace folder, `/` between segments. */
  relative: string;
  /** Rule 1: offered only with Git's "not ignored" (#220). */
  hidden: boolean;
}

/** A kept answer of the ignore rules, until `until` (milliseconds of the index's clock). */
interface KeptAnswer {
  ignored: boolean;
  until: number;
}

/**
 * The hidden files the watcher saw come while the hidden listing was pending (#242), and the
 * folders above them with how many of them each holds, so a delete event costs one lookup unless it
 * names such a folder (security review 1, R5). `overflow`: more came than
 * `MAX_CREATED_WHILE_LISTING`.
 */
interface PendingCreated {
  paths: Set<string>;
  folders: Map<string, number>;
  overflow: boolean;
}

/** The folders above `path`, up to the file system root. */
function foldersAbove(path: string): string[] {
  const folders: string[] = [];
  for (let dir = nodePath.dirname(path); ;) {
    folders.push(dir);
    const parent = nodePath.dirname(dir);
    if (parent === dir) return folders;
    dir = parent;
  }
}

function addPending(pending: PendingCreated, path: string): void {
  if (pending.paths.has(path)) return;
  pending.paths.add(path);
  for (const dir of foldersAbove(path))
    pending.folders.set(dir, (pending.folders.get(dir) ?? 0) + 1);
}

function dropPending(pending: PendingCreated, path: string): void {
  if (!pending.paths.delete(path)) return;
  for (const dir of foldersAbove(path)) {
    const left = (pending.folders.get(dir) ?? 0) - 1;
    if (left > 0) pending.folders.set(dir, left);
    else pending.folders.delete(dir);
  }
}

/**
 * A delete event while the hidden listing is pending: the path, or everything pending below it if
 * it is a folder of them. One lookup unless it is such a folder.
 */
function deletePending(pending: PendingCreated, path: string): void {
  dropPending(pending, path);
  if (!pending.folders.has(path)) return;
  const below = path.endsWith(nodePath.sep) ? path : `${path}${nodePath.sep}`;
  for (const each of [...pending.paths]) if (each.startsWith(below)) dropPending(pending, each);
}

/** What a listing that took too long resolves to in `within`. */
const LATE = Symbol('late');

/** The value of `promise`, or `LATE` if it takes longer than `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A key of a path for comparing the index's paths with the finder's: normalized, the drive letter
 * in lower case (`findFiles` writes `c:\`, a joined path may have `C:\`).
 */
export function pathKey(path: string): string {
  const normal = nodePath.normalize(path);
  return /^[A-Za-z]:/.test(normal) ? `${normal[0]?.toLowerCase() ?? ''}${normal.slice(1)}` : normal;
}

/**
 * Rule 3 (and 1) for what the resolver found, by Git's answers about its `ignoreCheckPaths`: none
 * of them ignored or unknown; a `hidden` path only if Git answered "not ignored" about each of
 * them, the path itself among them (#220: no repository, or no answer, is not enough), and about
 * each entry of its `listing` (a hidden folder, #242).
 */
function passesIgnoreRules(
  found: CheckedPath,
  hidden: boolean,
  statusOf: (path: string) => IgnoreStatus,
  listing: readonly string[] = [],
): boolean {
  const paths = ignoreCheckPaths(found);
  const statuses = paths.map(statusOf);
  if (statuses.some((status) => status === 'ignored' || status === 'unknown')) return false;
  if (!hidden) return true;
  return (
    paths.includes(found.path) &&
    statuses.every((status) => status === 'not-ignored') &&
    listing.every((path) => statusOf(path) === 'not-ignored')
  );
}

/**
 * The index of the workspace's files and the search of the popup. One per window: every chat
 * editor asks the same one.
 */
export class MentionIndex {
  /** Path to label, in the order found. */
  private files = new Map<string, string>();
  /** The hidden files of `files` (rule 1), in the order found. */
  private hiddenFiles = new Set<string>();
  /** Each folder the files are in, with the number of files below it (a deleted folder's scan). */
  private folderFiles = new Map<string, number>();
  /** The folders the files are in, derived on demand. */
  private folderCache: PathEntry[] | undefined;
  /**
   * More visible files than `MAX_INDEX_FILES`, or a listing that took too long: the index is
   * incomplete, and the finder answers a typed query.
   */
  private capped = false;
  /**
   * Not every hidden file fit in the room the visible ones left, they could not be listed, or
   * their listing has not come yet: the finder's entries join the index's for a typed query (#220).
   */
  private hiddenCapped = false;
  /** How many visible files the listing found (before the filters): the hidden ones get the rest. */
  private listedVisible = 0;
  /**
   * While the hidden listing is pending: the hidden files the watcher saw come meanwhile, which a
   * listing that started before them may lack (#242); they join it when it comes. `overflow`: more
   * than `MAX_CREATED_WHILE_LISTING` came, so the hidden files stay incomplete.
   */
  private createdWhileListing: PendingCreated | undefined;
  private building: Promise<void> | undefined;
  /** Raised on every reset, so a build that a reset overtook is dropped. */
  private generation = 0;
  /**
   * The ignore rules' answers per path: "ignored" until the rules change (`ignoreRulesChanged`),
   * "not ignored" for `NOT_IGNORED_ANSWER_TTL_MS` only. Unknown ones are not kept.
   */
  private readonly ignoreCache = new Map<string, KeptAnswer>();
  /**
   * Raised whenever the ignore rules change (and on a reset): an answer to a question asked before
   * is dropped, neither kept nor used (#220).
   */
  private ignoreGeneration = 0;
  private readonly hiddenListTimeoutMs: number;
  /** The clock of the kept answers (milliseconds). */
  private readonly now: () => number;

  constructor(
    private readonly host: MentionHost,
    private readonly max = MAX_INDEX_FILES,
    private readonly listTimeoutMs = INDEX_LIST_TIMEOUT_MS,
    options: { hiddenListTimeoutMs?: number; now?: () => number } = {},
  ) {
    this.hiddenListTimeoutMs = options.hiddenListTimeoutMs ?? INDEX_HIDDEN_LIST_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** Whether the index holds fewer visible files than the workspace has (built, past its cap). */
  get incomplete(): boolean {
    return this.capped;
  }

  /** Whether some hidden files of the workspace are not in the index (#220). */
  get hiddenIncomplete(): boolean {
    return this.hiddenCapped;
  }

  /** How many files it holds. */
  get size(): number {
    return this.files.size;
  }

  /**
   * Every workspace folder a path is in, and the path relative to each with `/`: more than one for
   * nested workspace folders (`/repo` and `/repo/.cfg`), the innermost first.
   */
  private placesOf(path: string): { folder: MentionFolder; relative: string }[] {
    const places: { folder: MentionFolder; relative: string }[] = [];
    for (const folder of this.host.folders()) {
      const relative = nodePath.relative(folder.path, path);
      if (relative === '' || relative.startsWith('..') || nodePath.isAbsolute(relative)) continue;
      places.push({ folder, relative: relative.split(nodePath.sep).join('/') });
    }
    return places.sort((a, b) => a.relative.length - b.relative.length);
  }

  /** The innermost workspace folder of a path, and the path relative to it with `/`. */
  private placeOf(path: string): { folder: MentionFolder; relative: string } | undefined {
    return this.placesOf(path)[0];
  }

  /**
   * Rule 1 for nested workspace folders (#242): a path is hidden if it is relative to any
   * workspace folder it is in (`/repo/.cfg/x` is hidden for `/repo`, though not for `/repo/.cfg`).
   */
  private hiddenIn(path: string): boolean {
    return this.placesOf(path).some((place) => isHiddenPath(place.relative));
  }

  /**
   * What the popup shows: relative to the workspace folder, its name first in a multi-root one.
   * Undefined outside the workspace folders, and for a name with a hidden character (rule 5).
   */
  private labelOf(path: string): string | undefined {
    const place = this.placeOf(path);
    if (!place) return undefined;
    const label =
      this.host.folders().length > 1 ? `${place.folder.name}/${place.relative}` : place.relative;
    return hasHidden(label) ? undefined : label;
  }

  /** Rules 1 and 2 for a path relative to its workspace folder: in `.git`, or excluded. */
  private refusedRelative(relative: string): boolean {
    return inGitFolder(relative) || this.host.excluded(relative);
  }

  /**
   * Rules 1 and 2 for a path: where it is if they let it through (its innermost workspace folder),
   * and whether it is hidden. A path in `.git` is refused by its whole path too (a workspace folder
   * opened inside `.git`). With nested workspace folders it is refused, or hidden, if it is so
   * relative to any of them (#242).
   */
  private allowed(path: string): Allowed | undefined {
    if (inGitFolder(path)) return undefined;
    const places = this.placesOf(path);
    const place = places[0];
    if (!place || places.some((each) => this.refusedRelative(each.relative))) return undefined;
    return {
      relative: place.relative,
      hidden: places.some((each) => isHiddenPath(each.relative)),
    };
  }

  /**
   * Rules 1, 2 and 4 for what the resolver found: in `.git` by its path or its target (relative or
   * whole), a target that is excluded, or a link to a hidden target (`notes.txt` -> `.env`, `cfg`
   * -> `.git`); relative to the resolver's workspace folder and to every one the target is in
   * (#242).
   */
  private refusedTarget(found: CheckedPath): boolean {
    const linked = found.target !== found.path;
    return (
      inGitFolder(found.path) ||
      inGitFolder(found.target) ||
      inGitFolder(found.relative) ||
      this.refusedRelative(found.targetRelative) ||
      this.placesOf(found.target).some((place) => this.refusedRelative(place.relative)) ||
      (linked && (isHiddenPath(found.targetRelative) || this.hiddenIn(found.target)))
    );
  }

  /**
   * Whether what the resolver found is hidden (rule 1): by the resolver's workspace folder, or by
   * any workspace folder its path or its target is in (#242: nested workspace folders).
   */
  private hiddenFound(found: CheckedPath): boolean {
    return (
      isHiddenPath(found.relative) ||
      isHiddenPath(found.targetRelative) ||
      this.hiddenIn(found.path) ||
      this.hiddenIn(found.target)
    );
  }

  /** Builds the index if it has none. */
  private ensure(): Promise<void> {
    this.building ??= this.build();
    return this.building;
  }

  /**
   * Lists the files: the visible ones, then the hidden ones in the room they left of the cap
   * (#220), so a hidden folder of many files (`.venv`) never pushes a visible file out. Each
   * listing has its own wait: past `listTimeoutMs` for the visible files (`findFiles` that hangs)
   * the index is incomplete meanwhile (the finder answers a typed query); past
   * `hiddenListTimeoutMs` for the hidden ones the visible files answer, and the finder's entries
   * join them for a typed query. A listing that comes later is taken then.
   */
  private async build(): Promise<void> {
    const generation = this.generation;
    const listing = this.host.list(this.max + 1).catch(() => [] as string[]);
    const found = await within(listing, this.listTimeoutMs);
    if (generation !== this.generation) return;
    if (found === LATE) {
      this.capped = true;
      this.hiddenCapped = true;
      void listing.then((files) => {
        if (generation !== this.generation) return;
        this.fillVisible(files);
        void this.listHidden(generation);
      });
      return;
    }
    this.fillVisible(found);
    await this.listHidden(generation);
  }

  /**
   * The index of the visible listing (rules 1, 2 and 5): no hidden path, nothing in `.git`. The
   * hidden files count as incomplete until their listing comes.
   */
  private fillVisible(visible: readonly string[]): void {
    const files = new Map<string, string>();
    for (const path of visible) {
      if (files.size >= this.max) break;
      if (files.has(path) || this.allowed(path)?.hidden !== false) continue;
      const label = this.labelOf(path);
      if (label !== undefined) files.set(path, label);
    }
    this.files = files;
    this.hiddenFiles = new Set();
    this.folderFiles = new Map();
    for (const path of files.keys()) this.count(path, 1);
    this.listedVisible = visible.length;
    this.capped = visible.length > this.max;
    this.hiddenCapped = true;
    this.folderCache = undefined;
  }

  /**
   * Lists the hidden files in the room the visible ones left, waiting for them at most
   * `hiddenListTimeoutMs`; a listing that comes later is taken then. Never rejects.
   */
  private async listHidden(generation: number): Promise<void> {
    const room = this.max - this.listedVisible;
    if (room <= 0) return;
    this.createdWhileListing = { paths: new Set(), folders: new Map(), overflow: false };
    const listing = this.host.listHidden(room + 1).catch(() => undefined);
    const take = (hidden: readonly string[] | undefined) => {
      if (generation !== this.generation) return;
      const created = this.createdWhileListing;
      this.createdWhileListing = undefined;
      this.fillHidden(hidden, room, created);
    };
    const found = await within(listing, this.hiddenListTimeoutMs);
    if (found === LATE) void listing.then(take);
    else take(found);
  }

  /**
   * Adds the hidden listing to the index (rules 1, 2 and 5): only hidden paths, nothing in `.git`,
   * up to the cap, then the hidden files the watcher saw come while it was pending (#242). `hidden`
   * undefined: the listing failed, the hidden files stay incomplete.
   */
  private fillHidden(
    hidden: readonly string[] | undefined,
    room: number,
    created?: PendingCreated,
  ): void {
    let cut = hidden === undefined || hidden.length > room || created?.overflow === true;
    for (const path of [...(hidden ?? []), ...(created?.paths ?? [])]) {
      if (this.files.size >= this.max) {
        cut = true;
        break;
      }
      if (this.files.has(path) || this.allowed(path)?.hidden !== true) continue;
      const label = this.labelOf(path);
      if (label === undefined) continue;
      this.files.set(path, label);
      this.hiddenFiles.add(path);
      this.count(path, 1);
    }
    this.hiddenCapped = cut;
    this.folderCache = undefined;
  }

  /** Counts a file in (or out of) the folders above it, up to its workspace folder. */
  private count(path: string, change: 1 | -1): void {
    const roots = new Set(this.host.folders().map((folder) => folder.path));
    let dir = nodePath.dirname(path);
    while (!roots.has(dir)) {
      const left = (this.folderFiles.get(dir) ?? 0) + change;
      if (left > 0) this.folderFiles.set(dir, left);
      else this.folderFiles.delete(dir);
      const parent = nodePath.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  /** The workspace changed (folders, settings): the next query builds the index again. */
  reset(): void {
    this.generation++;
    this.building = undefined;
    this.files = new Map();
    this.hiddenFiles = new Set();
    this.folderFiles = new Map();
    this.folderCache = undefined;
    this.capped = false;
    this.hiddenCapped = false;
    this.listedVisible = 0;
    this.createdWhileListing = undefined;
    this.ignoreRulesChanged();
  }

  /**
   * The ignore rules may have changed (a `.gitignore` or `.git/info/exclude`, Git's settings,
   * Workspace Trust): every path is asked again, and an answer to a question asked before is
   * dropped (#220).
   */
  ignoreRulesChanged(): void {
    this.ignoreGeneration++;
    this.ignoreCache.clear();
  }

  /** The kept answer about `path`: ignored or not; undefined if none is kept (or it expired). */
  private keptAnswer(path: string): boolean | undefined {
    const kept = this.ignoreCache.get(path);
    if (kept === undefined) return undefined;
    if (kept.until <= this.now()) {
      this.ignoreCache.delete(path);
      return undefined;
    }
    return kept.ignored;
  }

  /**
   * The watcher saw a file come (`isFile` is asked only for a path rules 1 and 2 let through: never
   * one in `.git`). In a full index a visible file takes the place of a hidden one (#220). A hidden
   * file that comes while the hidden listing is pending is kept for it (#242).
   */
  async created(path: string, isFile: () => Promise<boolean>): Promise<void> {
    if (!this.building || this.capped || this.files.has(path)) return;
    const allowed = this.allowed(path);
    if (!allowed) return;
    if (allowed.hidden && this.hiddenCapped && !this.createdWhileListing) return;
    // Past the cap of the pending ones: no `stat` (security review 1 of #242, R4).
    if (allowed.hidden && this.createdWhileListing && this.pendingFull(this.createdWhileListing)) {
      return;
    }
    if (!(await isFile().catch(() => false))) return;
    if (this.files.has(path)) return;
    if (allowed.hidden && this.createdWhileListing) {
      const pending = this.createdWhileListing;
      if (!this.pendingFull(pending)) addPending(pending, path);
      return;
    }
    if (allowed.hidden && this.hiddenCapped) return;
    const label = this.labelOf(path);
    if (label === undefined) return;
    if (this.files.size >= this.max && !this.makeRoom(allowed.hidden)) return;
    this.files.set(path, label);
    if (allowed.hidden) this.hiddenFiles.add(path);
    this.count(path, 1);
    this.folderCache = undefined;
  }

  /**
   * Whether `MAX_CREATED_WHILE_LISTING` hidden files are pending: then the next one only marks the
   * overflow (the hidden files stay incomplete).
   */
  private pendingFull(pending: PendingCreated): boolean {
    if (pending.paths.size < MAX_CREATED_WHILE_LISTING) return false;
    pending.overflow = true;
    return true;
  }

  /**
   * The index is full and a file comes: a visible one takes the place of a hidden one; a hidden one
   * does not go in. Either way the hidden files are incomplete from then on; without a hidden file
   * to drop, the index is incomplete. Whether the new file goes in.
   */
  private makeRoom(hidden: boolean): boolean {
    this.hiddenCapped = true;
    if (hidden) return false;
    const dropped: string | undefined = this.hiddenFiles.values().next().value;
    if (dropped === undefined) {
      this.capped = true;
      return false;
    }
    this.remove(dropped);
    return true;
  }

  /** Takes a file of the index out. */
  private remove(path: string): void {
    this.files.delete(path);
    this.hiddenFiles.delete(path);
    this.count(path, -1);
    this.folderCache = undefined;
  }

  /**
   * The watcher saw a file or folder go: it and everything below it leave the index. A file of the
   * index or a path it does not know costs one lookup; only a folder the files are in is scanned.
   */
  deleted(path: string): void {
    if (!this.building) return;
    this.ignoreCache.delete(path);
    if (this.createdWhileListing) deletePending(this.createdWhileListing, path);
    if (this.files.has(path)) {
      this.remove(path);
      return;
    }
    if (!this.folderFiles.has(path)) return;
    const below = path.endsWith(nodePath.sep) ? path : `${path}${nodePath.sep}`;
    for (const file of [...this.files.keys()]) {
      if (!file.startsWith(below)) continue;
      this.files.delete(file);
      this.hiddenFiles.delete(file);
      this.count(file, -1);
    }
    this.folderFiles.delete(path);
    this.folderCache = undefined;
  }

  /** The files and the folders they are in (not the workspace folders themselves). */
  private entries(): PathEntry[] {
    if (!this.folderCache) {
      const folders: PathEntry[] = [];
      for (const dir of this.folderFiles.keys()) {
        const place = this.placeOf(dir);
        const label = this.labelOf(dir);
        if (place && label !== undefined && label !== '') {
          const hidden = this.hiddenIn(dir);
          folders.push({ kind: 'folder', path: dir, label: `${label}/`, hidden });
        }
      }
      this.folderCache = folders;
    }
    const files: PathEntry[] = [];
    for (const [path, label] of this.files) {
      files.push({ kind: 'file', path, label, hidden: this.hiddenFiles.has(path) });
    }
    return [...this.folderCache, ...files];
  }

  /** The finder's answer as entries; those in `.git`, excluded ones dropped (rules 1, 2 and 5). */
  private async found(query: string, signal: AbortSignal): Promise<PathEntry[] | undefined> {
    const found = await this.host
      .find(query, MAX_MENTION_CANDIDATES, signal)
      .catch(() => undefined);
    if (!found) return undefined;
    const entries: PathEntry[] = [];
    for (const { path, kind } of found) {
      const allowed = this.allowed(path);
      if (!allowed) continue;
      const label = this.labelOf(path);
      if (label === undefined || label === '') continue;
      entries.push({
        kind,
        path,
        label: kind === 'folder' ? `${label}/` : label,
        hidden: allowed.hidden,
      });
    }
    return entries;
  }

  /**
   * The candidates of an answer from `pool`: the best `MAX_MENTION_CANDIDATES` visible entries and
   * the best as many hidden ones, ranked together, a visible one first for the same score (#220:
   * hidden matches, ignored ones above all, never push a visible one out). An entry Git already
   * said is ignored (a kept answer about its path) is left out before ranking, so it makes room for
   * the next; `hiddenOnly` leaves the visible entries out.
   */
  private candidates(pool: readonly PathEntry[], query: string, hiddenOnly = false): PathEntry[] {
    const labelOf = (entry: PathEntry) => entry.label;
    const open = pool.filter((entry) => this.keptAnswer(entry.path) !== true);
    const visible = hiddenOnly
      ? []
      : rank(
          open.filter((entry) => !entry.hidden),
          labelOf,
          query,
          MAX_MENTION_CANDIDATES,
        );
    const hidden = rank(
      open.filter((entry) => entry.hidden),
      labelOf,
      query,
      MAX_MENTION_CANDIDATES,
    );
    return rank(
      [...visible, ...hidden],
      labelOf,
      query,
      visible.length + hidden.length,
      (entry) => entry.hidden,
    );
  }

  /**
   * Rule 3: Git's answer about each of `paths` (`IgnoreStatus`), asking only for those without a
   * kept answer. Only Git's answers are kept: "ignored" until the rules change, "not ignored" for
   * `NOT_IGNORED_ANSWER_TTL_MS` (#220; for visible paths too since #242). An unknown path,
   * and one without a repository (`no-repository`), are asked again by the next query. A host that
   * fails answers nothing. IF the rules changed while Git was asked (`ignoreRulesChanged`), THEN
   * its answers are dropped: neither kept nor used (the paths are unknown this time).
   */
  private async ignoreAnswers(paths: readonly string[]): Promise<(path: string) => IgnoreStatus> {
    const asked = [...new Set(paths)].filter((path) => this.keptAnswer(path) === undefined);
    let answers: ReadonlyMap<string, IgnoreStatus> = new Map();
    if (asked.length > 0) {
      const rules = this.ignoreGeneration;
      answers = await this.host.ignored(asked).catch(() => new Map<string, IgnoreStatus>());
      if (rules !== this.ignoreGeneration) answers = new Map();
      const wanted = new Set(asked);
      const now = this.now();
      for (const [path, status] of answers) {
        if (!wanted.has(path)) continue;
        if (status === 'ignored' || status === 'not-ignored') {
          const ignored = status === 'ignored';
          const until = ignored ? Number.POSITIVE_INFINITY : now + NOT_IGNORED_ANSWER_TTL_MS;
          this.ignoreCache.set(path, { ignored, until });
        }
      }
    }
    return (path) => {
      const kept = this.keptAnswer(path);
      if (kept !== undefined) return kept ? 'ignored' : 'not-ignored';
      return answers.get(path) ?? 'unknown';
    };
  }

  /**
   * The paths of the entries of a hidden folder, each of which needs Git's "not ignored" for the
   * folder to be offered (#242: OpenCode sends their names); undefined (not offered) if the folder
   * cannot be read, has more than `MAX_HIDDEN_FOLDER_ENTRIES` entries, holds a `.git` (a nested
   * repository, whose paths Git is not asked about), or its entries do not fit in what `budget`
   * (one answer's, `MAX_LISTED_ENTRIES_PER_ANSWER`) has left (security review 1 of #242, R3).
   */
  private async listing(folder: string, budget: Budget): Promise<string[] | undefined> {
    if (budget.left <= 0) return undefined;
    const names = await this.host.entries(folder, MAX_HIDDEN_FOLDER_ENTRIES).catch(() => undefined);
    if (!names || names.length > MAX_HIDDEN_FOLDER_ENTRIES || names.length > budget.left) {
      return undefined;
    }
    if (names.some((name) => name === '' || /[\\/]/.test(name) || inGitFolder(name))) {
      return undefined;
    }
    budget.left -= names.length;
    return names.map((name) => nodePath.join(folder, name));
  }

  /**
   * Rules 4, 1 and 3: the first `max` entries the resolver finds in a workspace folder, in order,
   * that are not in `.git` and whose target the links on the way lead to is neither excluded nor
   * hidden (`notes.txt` -> `.env`, `cfg` -> `.git`), that the ignore rules do not match, and that
   * Git did not leave unknown; a hidden one only with Git's "not ignored" (`passesIgnoreRules`).
   *
   * Git is asked about paths without a link above them only (files.ts `ignoreCheckPaths`): `git
   * check-ignore` fails for a path beyond a link, and with it every path asked with it, so one
   * `link/a.ts` among the candidates would make every path next to it unknown (and withheld).
   */
  private async confined(
    entries: readonly PathEntry[],
    max: number,
    signal: AbortSignal,
    budget: Budget,
  ): Promise<PathEntry[]> {
    const kept: PathEntry[] = [];
    const check = this.host.checker();
    let at = 0;
    while (at < entries.length && kept.length < max) {
      if (signal.aborted) return [];
      // As many as are still wanted, at least `MIN_CONFINE_SLICE`, at once; a refused one makes
      // room for the next, and what passes past `max` is dropped.
      const slice = entries.slice(at, at + Math.max(MIN_CONFINE_SLICE, max - kept.length));
      at += slice.length;
      const checked = await Promise.all(
        slice.map((entry) => check(entry.path, entry.kind).catch(() => undefined)),
      );
      if (signal.aborted) return [];
      const shown = checked.map((found) =>
        found === undefined || this.refusedTarget(found) ? undefined : found,
      );
      const hidden = shown.map((found) => found !== undefined && this.hiddenFound(found));
      const own = await this.ignoreAnswers(
        shown.flatMap((found) => (found === undefined ? [] : ignoreCheckPaths(found))),
      );
      if (signal.aborted) return [];
      // A hidden folder that passed itself: the entries of its listing, which OpenCode sends
      // (#242), within the answer's budget; read and asked only then (security review 1, R3).
      // One after the other, so the budget decides which are read.
      const listings: (string[] | undefined)[] = [];
      for (const [index, entry] of slice.entries()) {
        const found = shown[index];
        if (found === undefined || hidden[index] !== true || entry.kind !== 'folder') {
          listings.push([]);
        } else if (!passesIgnoreRules(found, true, own)) {
          listings.push(undefined);
        } else {
          listings.push(await this.listing(found.target, budget));
          if (signal.aborted) return [];
        }
      }
      if (signal.aborted) return [];
      const listed = listings.flatMap((listing) => listing ?? []);
      const ofListed = listed.length > 0 ? await this.ignoreAnswers(listed) : own;
      if (signal.aborted) return [];
      const inListing = new Set(listed);
      const statusOf = (path: string) => (inListing.has(path) ? ofListed(path) : own(path));
      slice.forEach((entry, index) => {
        const found = shown[index];
        const listing = listings[index];
        if (
          kept.length < max &&
          found !== undefined &&
          listing !== undefined &&
          passesIgnoreRules(found, hidden[index] === true, statusOf, listing)
        ) {
          kept.push(entry);
        }
      });
    }
    return kept;
  }

  /**
   * The files and folders of an answer from the index, with the finder's entries the index lacks
   * (`found`: the hidden files did not all fit), compared by `pathKey`, so the same file never
   * comes twice. IF fewer than `wanted` pass and Git refused most of the hidden candidates as
   * ignored (`.venv`, `.cache`, `.next`), THEN the next best hidden entries are tried, those Git
   * already refused left out, at most `MAX_HIDDEN_ROUNDS` rounds in all; the entries found are then
   * ranked together again (#220: a tracked `.github/workflows/release.yml` behind 500 ignored
   * `.venv/release*`).
   */
  private async fromIndex(
    query: string,
    found: readonly PathEntry[],
    wanted: number,
    signal: AbortSignal,
    budget: Budget,
  ): Promise<PathEntry[]> {
    const pool = this.entries();
    if (found.length > 0) {
      const known = new Set(pool.map((entry) => pathKey(entry.path)));
      for (const entry of found) {
        const key = pathKey(entry.path);
        if (known.has(key)) continue;
        known.add(key);
        pool.push(entry);
      }
    }
    let candidates = this.candidates(pool, query);
    const files = await this.confined(candidates, wanted, signal, budget);
    const tried = new Set(candidates.map((entry) => entry.path));
    let widened = false;
    for (let round = 1; round < MAX_HIDDEN_ROUNDS && files.length < wanted; round++) {
      if (signal.aborted) return [];
      const hidden = candidates.filter((entry) => entry.hidden);
      const refused = hidden.filter((entry) => this.keptAnswer(entry.path) === true).length;
      if (hidden.length === 0 || refused * 2 <= hidden.length) break;
      candidates = this.candidates(
        pool.filter((entry) => entry.hidden && !tried.has(entry.path)),
        query,
        true,
      );
      if (candidates.length === 0) break;
      for (const entry of candidates) tried.add(entry.path);
      files.push(...(await this.confined(candidates, wanted - files.length, signal, budget)));
      widened = true;
    }
    if (signal.aborted) return [];
    return widened
      ? rank(
          files,
          (entry) => entry.label,
          query,
          files.length,
          (entry) => entry.hidden,
        )
      : files;
  }

  /**
   * Whether a file or folder an answer offered would be offered now (security review 1 of #242,
   * R1): rules 1 to 5 again when it is picked, with a new resolver and a hidden folder's listing
   * read again, so a change since the answer (an ignored entry put in the folder, a link turned to a
   * Git directory) refuses the pick. Git's kept answers count as for a query.
   */
  async stillOffered(
    kind: 'file' | 'folder',
    path: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<boolean> {
    const allowed = this.allowed(path);
    const label = this.labelOf(path);
    if (!allowed || label === undefined || label === '') return false;
    const entry: PathEntry = { kind, path, label, hidden: allowed.hidden };
    const budget: Budget = { left: MAX_LISTED_ENTRIES_PER_ANSWER };
    return (await this.confined([entry], 1, signal, budget)).length === 1;
  }

  /**
   * The answer for `query`: at most `MAX_MENTION_RESULTS` targets, the files and folders first,
   * then the subagents. A query longer than `MAX_MENTION_QUERY_LENGTH` is cut (checks.ts refuses it
   * before it gets here). An aborted search stops before each step that asks Git or the file system.
   */
  async search(raw: string, signal: AbortSignal): Promise<MentionTarget[]> {
    const query = raw.slice(0, MAX_MENTION_QUERY_LENGTH);
    await this.ensure();
    if (signal.aborted) return [];
    const agents = rank(
      this.host.subagents().filter((agent) => !hasHidden(agent.name)),
      (agent) => agent.name,
      query,
      MAX_MENTION_RESULTS,
    );
    const wanted = MAX_MENTION_RESULTS - Math.min(agents.length, MIN_GROUP_RESULTS);
    // What the listings of hidden folders may cost this answer (security review 1 of #242, R3).
    const budget: Budget = { left: MAX_LISTED_ENTRIES_PER_ANSWER };
    const askFinder = query !== '' && (this.capped || this.hiddenCapped);
    const fromFinder = askFinder ? await this.found(query, signal) : undefined;
    if (signal.aborted) return [];
    let files: PathEntry[];
    // Past the cap the finder alone answers, in its order (it gives no score).
    if (this.capped && fromFinder) files = await this.confined(fromFinder, wanted, signal, budget);
    else files = await this.fromIndex(query, fromFinder ?? [], wanted, signal, budget);
    if (signal.aborted) return [];
    const taken = agents.slice(0, MAX_MENTION_RESULTS - files.length);
    return [
      ...files.map(({ kind, path, label }): MentionTarget => ({ kind, path, label })),
      ...taken.map((agent): MentionTarget =>
        agent.description === undefined
          ? { kind: 'agent', name: agent.name }
          : { kind: 'agent', name: agent.name, description: agent.description },
      ),
    ];
  }
}

/**
 * What the webview gets of a target: its key, its kind and its label; a subagent's description cut,
 * with its hidden characters as escapes (`\u{202E}`), so it cannot reorder or hide text in the popup.
 */
export function viewMention(target: MentionTarget, key: string): ViewMention {
  if (target.kind !== 'agent') return { key, kind: target.kind, label: target.label };
  const description = target.description?.trim();
  return description
    ? {
        key,
        kind: 'agent',
        label: target.name,
        description: cut(
          [...description].map(escapeHidden).join(''),
          MAX_MENTION_DESCRIPTION_LENGTH,
        ),
      }
    : { key, kind: 'agent', label: target.name };
}

/** A query that waits for the search before it, and how its asker gets the answer. */
interface WaitingQuery {
  seq: number;
  query: string;
  search: (query: string, signal: AbortSignal) => Promise<MentionTarget[]>;
  answer: (entries: ViewMention[] | undefined) => void;
}

/**
 * The @-mentions of one chat editor: its newest query, and what the newest answers offered, by key,
 * so a pick names an entry, never a path. A query that a newer one overtook gets no answer.
 *
 * One search runs at a time (like `resolvePaths`): a query that comes while one runs aborts it and
 * waits; a newer one takes its place (the newest wins). A flood of queries runs at most two
 * searches, the one running and the newest.
 */
export class MentionSession {
  private latest = -1;
  private abort: AbortController | undefined;
  private running = false;
  private waiting: WaitingQuery | undefined;
  private readonly offers = new Map<number, Map<string, MentionTarget>>();

  constructor(private readonly searchTimeoutMs = MENTION_SEARCH_TIMEOUT_MS) {}

  /**
   * Answers query `seq` with `search`, or undefined if a newer query came meanwhile (or this one is
   * not newer than the last).
   */
  query(
    seq: number,
    query: string,
    search: (query: string, signal: AbortSignal) => Promise<MentionTarget[]>,
  ): Promise<ViewMention[] | undefined> {
    if (seq <= this.latest) return Promise.resolve(undefined);
    this.latest = seq;
    this.abort?.abort();
    this.waiting?.answer(undefined);
    return new Promise((answer) => {
      this.waiting = { seq, query, search, answer };
      this.next();
    });
  }

  /**
   * Runs the waiting query once no search runs. A search that has not ended after
   * `searchTimeoutMs` (a file system that hangs) is aborted and given up: the newest query gets no
   * entries (the popup does not wait for ever), and the next query runs.
   */
  private next(): void {
    const waiting = this.waiting;
    if (this.running || !waiting) return;
    this.waiting = undefined;
    this.running = true;
    let done = false;
    const finish = (entries: ViewMention[] | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      waiting.answer(entries);
      this.running = false;
      this.next();
    };
    const timer = setTimeout(() => {
      this.abort?.abort();
      finish(waiting.seq === this.latest ? [] : undefined);
    }, this.searchTimeoutMs);
    void this.run(waiting).then(finish, () => finish(undefined));
  }

  private async run({ seq, query, search }: WaitingQuery): Promise<ViewMention[] | undefined> {
    const abort = new AbortController();
    this.abort = abort;
    let targets: MentionTarget[];
    try {
      targets = await search(query, abort.signal);
    } catch {
      targets = [];
    }
    if (this.abort === abort) this.abort = undefined;
    if (seq !== this.latest || abort.signal.aborted) return undefined;
    const offered = new Map<string, MentionTarget>();
    const entries = targets.slice(0, MAX_MENTION_RESULTS).map((target, index) => {
      const key = index.toString(36);
      offered.set(key, target);
      return viewMention(target, key);
    });
    this.offers.set(seq, offered);
    for (const oldest of this.offers.keys()) {
      if (this.offers.size <= MAX_KEPT_ANSWERS) break;
      this.offers.delete(oldest);
    }
    return entries;
  }

  /** What entry `key` of answer `seq` offered; undefined for one this chat editor never got. */
  offered(seq: number, key: string): MentionTarget | undefined {
    return this.offers.get(seq)?.get(key);
  }

  /**
   * The webview (re)loaded: it counts its queries from the start again, and nothing it offered
   * before can be picked.
   */
  reset(): void {
    this.dispose();
    this.latest = -1;
  }

  /** The chat editor closed: a search on its way is dropped, a waiting query gets no answer. */
  dispose(): void {
    this.abort?.abort();
    this.abort = undefined;
    this.waiting?.answer(undefined);
    this.waiting = undefined;
    this.offers.clear();
  }
}
