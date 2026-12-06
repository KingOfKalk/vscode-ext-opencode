// The @-mentions of the input box on the host (SPEC-CHAT-09, FR-CTX-02, FR-SUB-06; #169): what the
// popup offers for the text typed after `@`, and what a pick adds. No VS Code API: the glue is
// chat/mentionHost.ts, the tests drive this with fakes.
//
// Files and folders (decision 4.1 of #15, option a):
// - An index of the workspace's files, built on the first query from `workspace.findFiles` (which
//   leaves out what `files.exclude` hides, and here also `search.exclude` and hidden files), at most
//   `MAX_INDEX_FILES`, then kept up to date by a file system watcher. The folders are those the
//   files are in. It needs no OpenCode, so the popup works while OpenCode starts.
// - Past the cap the index is incomplete: a query goes to OpenCode's finder (`GET /api/fs/find`,
//   probe P9) instead. It ignores `.gitignore`, `files.exclude` and hidden files, so its entries are
//   filtered here like the index's (owner decision of 2026-12-06). Without OpenCode, or for an
//   empty query, the incomplete index answers.
// Each answer is filtered before the webview sees a path (the webview renders model output and is
// untrusted, overview §3.4):
// 1. Hidden: a path with a segment that starts with `.` (relative to its workspace folder).
// 2. Excluded: `files.exclude` and `search.exclude` (the finder's entries; the index never has them).
//    The patterns come from settings a cloned repository can bring, so they are matched with
//    bounded work and capped (`globMatcher`).
// 3. Ignored: the repository's ignore rules, asked of the Git extension (as the chips' badge,
//    FR-CTX-07); an answer is kept until a `.gitignore` changes. A path Git gives no answer for (not
//    ready yet, no repository, its time-out, an error) counts as not ignored for that answer only;
//    nothing is kept for it, so the next query asks again.
// 4. Confined: the resolver of the clickable file paths (chat/files.ts) finds it in a workspace
//    folder as a file or a folder, walked from the folder's real path, a link followed only to a
//    target in a workspace folder. A file behind a link out of the workspace is never named. A path
//    behind a link in the workspace is judged by its target too: a target that is hidden, excluded
//    or ignored (`notes.txt` -> `.env`, `cfg` -> `.git`) is not offered.
// 5. Plain: a label or a subagent's name with a hidden character (bidi, zero-width, a Unicode tag;
//    ui/safeText.ts `hasHidden`) is not offered: it could show as another name in the popup, or put
//    text into the message that nobody sees. A subagent's description shows them as escapes.
// One search runs per chat editor at a time; the newest query waits for it (`MentionSession`).
// Subagents: the agents of `GET /api/agent` with mode `subagent` or `all`, not hidden (api/pickers.ts).
//
// The query is at most `MAX_MENTION_QUERY_LENGTH` characters (checks.ts drops a longer one; the
// finder refuses 100,000 with 431). Matching is fuzzy and case-insensitive: the characters of the
// query in order, best first (the name itself, then a name that starts with it, then the text in
// one piece, then the characters spread out), shorter paths before longer ones. An answer has at
// most `MAX_MENTION_RESULTS` entries, the files and folders first; each group gets at least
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
import type { CheckedPath } from './files';

/** The index holds at most this many files; past it the finder of OpenCode answers. */
export const MAX_INDEX_FILES = 50_000;

/**
 * How long the first query waits for the listing of the files (`findFiles`); past it the index is
 * incomplete (the finder answers a typed query) until the listing comes.
 */
export const INDEX_LIST_TIMEOUT_MS = 10_000;

/** Of the ranked matches, at most this many are filtered for one answer (and asked of the finder). */
export const MAX_MENTION_CANDIDATES = 200;

/** Each group gets at least this many of its matches. */
export const MIN_GROUP_RESULTS = 25;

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
  /** Whether `files.exclude` or `search.exclude` hide a path relative to its workspace folder. */
  excluded(relative: string): boolean;
  /**
   * The answers of the repository's ignore rules: for each of `paths` Git answered for, whether
   * they match it. A path without an answer (Git not ready, no repository, its time-out, an error)
   * is missing: unknown, not "not ignored".
   */
  ignored(paths: readonly string[]): Promise<ReadonlyMap<string, boolean>>;
  /**
   * The check of one answer: the checked path, and the target its links lead to, if the resolver
   * finds it in a workspace folder as `kind` (chat/files.ts). A new one per answer, so its cache
   * lasts one answer.
   */
  checker(): (path: string, kind: 'file' | 'folder') => Promise<CheckedPath | undefined>;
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

/** Rule 1: a segment that starts with `.` (`.env`, `.git/config`, `a/.cache/b`). */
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
  label: string;
}

const better = <T>(a: Ranked<T>, b: Ranked<T>) =>
  b.score - a.score ||
  a.label.length - b.label.length ||
  (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);

/**
 * The best `max` of `items` for `query`, best first: a bounded selection, so 50,000 paths cost one
 * pass and no sort of all of them.
 */
export function rank<T>(
  items: Iterable<T>,
  labelOf: (item: T) => string,
  query: string,
  max: number,
): T[] {
  const best: Ranked<T>[] = [];
  if (max <= 0) return [];
  for (const item of items) {
    const label = labelOf(item);
    const score = fuzzyScore(query, label);
    if (score === undefined) continue;
    const ranked = { item, score, label };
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

/** One character of a segment pattern: itself, `?`, or `[...]`. */
type GlobChar =
  | { kind: 'char'; char: string }
  | { kind: 'any' }
  | { kind: 'class'; negated: boolean; ranges: [string, string][] };

/** A segment pattern: its characters, `*` (a run of `*` is one) as `star`. */
type GlobToken = GlobChar | { kind: 'star' };

/** One segment of a glob: `**` (any number of segments), a plain name, or a pattern. */
type GlobSegment =
  { kind: 'globstar' } | { kind: 'name'; name: string } | { kind: 'tokens'; tokens: GlobToken[] };

/**
 * The alternatives of a glob's braces (`{a,b}c` is `ac` and `bc`, nested braces too); undefined for
 * an open brace or more than `MAX_GLOB_ALTERNATIVES` alternatives. Each step replaces one text by
 * its alternatives, so the count only grows: past the cap it stops.
 */
export function braceAlternatives(glob: string): string[] | undefined {
  const done: string[] = [];
  const todo = [glob];
  while (todo.length > 0) {
    const text = todo.pop() as string;
    let open = -1;
    let depth = 0;
    const commas: number[] = [];
    let close = -1;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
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
      done.push(text);
      continue;
    }
    const before = text.slice(0, open);
    const after = text.slice(close + 1);
    const bounds = [open, ...commas, close];
    for (let part = 0; part + 1 < bounds.length; part++) {
      todo.push(`${before}${text.slice((bounds[part] as number) + 1, bounds[part + 1])}${after}`);
    }
    if (done.length + todo.length > MAX_GLOB_ALTERNATIVES) return undefined;
  }
  return done;
}

/** The tokens of one segment pattern (no `/`, no braces). */
function segmentTokens(segment: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index] as string;
    if (char === '*') {
      if (tokens.at(-1)?.kind !== 'star') tokens.push({ kind: 'star' });
    } else if (char === '?') tokens.push({ kind: 'any' });
    else if (char === '[' && segment.indexOf(']', index + 1) > index) {
      const close = segment.indexOf(']', index + 1);
      let body = segment.slice(index + 1, close);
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

/** One alternative of a glob as its segments; `**` alone in a segment is any number of them. */
function globSegments(glob: string): GlobSegment[] {
  return segments(glob).map((segment): GlobSegment => {
    if (segment === '**') return { kind: 'globstar' };
    const tokens = segmentTokens(segment);
    return tokens.every((token) => token.kind === 'char')
      ? { kind: 'name', name: segment }
      : { kind: 'tokens', tokens };
  });
}

/** Whether one character token matches `char`. */
function charMatches(token: GlobChar, char: string): boolean {
  if (token.kind === 'any') return true;
  if (token.kind === 'char') return token.char === char;
  const inside = token.ranges.some(([from, to]) => from <= char && char <= to);
  return inside !== token.negated;
}

/**
 * Whether a segment pattern matches a whole name: one pass with one way back to the last `*`, so
 * the work is at most the length of the name times the length of the pattern, never more (no
 * backtracking over several `*`, which made `*a*a*a…c` take exponential time as a RegExp).
 */
function segmentMatches(tokens: readonly GlobToken[], name: string): boolean {
  let token = 0;
  let at = 0;
  let star = -1;
  let starAt = 0;
  while (at < name.length) {
    const current = tokens[token];
    if (
      current !== undefined &&
      current.kind !== 'star' &&
      charMatches(current, name[at] as string)
    ) {
      token++;
      at++;
    } else if (current?.kind === 'star') {
      star = token++;
      starAt = at;
    } else if (star >= 0) {
      token = star + 1;
      at = ++starAt;
    } else return false;
  }
  while (tokens[token]?.kind === 'star') token++;
  return token === tokens.length;
}

/**
 * Whether a glob's segments match the first segments of a path (one or more): one pass over the
 * path's segments with the set of places in the glob reached so far, so the work is at most the
 * path's segments times the glob's (each match bounded as above).
 */
function prefixMatches(glob: readonly GlobSegment[], parts: readonly string[]): boolean {
  const size = glob.length;
  const close = (reached: Uint8Array) => {
    for (let place = 0; place < size; place++) {
      if (reached[place] === 1 && glob[place]?.kind === 'globstar') reached[place + 1] = 1;
    }
  };
  let reached = new Uint8Array(size + 1);
  reached[0] = 1;
  close(reached);
  for (const part of parts) {
    const next = new Uint8Array(size + 1);
    let any = false;
    for (let place = 0; place < size; place++) {
      if (reached[place] !== 1) continue;
      const segment = glob[place] as GlobSegment;
      if (segment.kind === 'globstar') next[place] = 1;
      else if (
        segment.kind === 'name' ? segment.name === part : segmentMatches(segment.tokens, part)
      ) {
        next[place + 1] = 1;
      } else continue;
      any = true;
    }
    if (!any) return false;
    close(next);
    if (next[size] === 1) return true;
    reached = next;
  }
  return false;
}

/**
 * Glob patterns as `files.exclude` writes them, as one test of a path relative to its workspace
 * folder (`/` between segments): `**`, `*`, `?`, `{a,b}` and `[...]`. A pattern hides the paths it
 * matches and everything below them. A pattern this cannot read (an open brace) hides nothing.
 *
 * The patterns come from the workspace's settings, which a cloned repository can bring
 * (`.vscode/settings.json`), so the test does bounded work whatever they are: no RegExp, matched one
 * segment at a time (see `segmentMatches`); at most `MAX_EXCLUDE_PATTERNS` patterns of at most
 * `MAX_EXCLUDE_PATTERN_LENGTH` characters and `MAX_GLOB_ALTERNATIVES` alternatives each. Past the
 * caps a pattern hides nothing: the filter is the user's convenience, the hidden, ignored and
 * confined rules do not depend on it.
 */
export function globMatcher(patterns: readonly string[]): (relative: string) => boolean {
  const globs = patterns.slice(0, MAX_EXCLUDE_PATTERNS).flatMap((pattern) => {
    if (pattern.length > MAX_EXCLUDE_PATTERN_LENGTH) return [];
    const alternatives = braceAlternatives(pattern.replace(/\\/g, '/').replace(/^\.\//, ''));
    return (alternatives ?? []).map(globSegments).filter((glob) => glob.length > 0);
  });
  if (globs.length === 0) return () => false;
  return (relative) => {
    const parts = segments(relative);
    return parts.length > 0 && globs.some((glob) => prefixMatches(glob, parts));
  };
}

/** A file or folder of the index or the finder, with what the popup shows and matches. */
interface PathEntry {
  kind: 'file' | 'folder';
  path: string;
  label: string;
}

/**
 * The index of the workspace's files and the search of the popup. One per window: every chat
 * editor asks the same one.
 */
export class MentionIndex {
  /** Path to label, in the order found. */
  private files = new Map<string, string>();
  /** Each folder the files are in, with the number of files below it (a deleted folder's scan). */
  private folderFiles = new Map<string, number>();
  /** The folders the files are in, derived on demand. */
  private folderCache: PathEntry[] | undefined;
  /** More files than `MAX_INDEX_FILES`, or a listing that took too long: the index is incomplete. */
  private capped = false;
  private building: Promise<void> | undefined;
  /** Raised on every reset, so a build that a reset overtook is dropped. */
  private generation = 0;
  /** The ignore rules' answers per path, until a `.gitignore` changes. Unknown ones are not kept. */
  private readonly ignoreCache = new Map<string, boolean>();

  constructor(
    private readonly host: MentionHost,
    private readonly max = MAX_INDEX_FILES,
    private readonly listTimeoutMs = INDEX_LIST_TIMEOUT_MS,
  ) {}

  /** Whether the index holds fewer files than the workspace has (built, past its cap). */
  get incomplete(): boolean {
    return this.capped;
  }

  /** How many files it holds. */
  get size(): number {
    return this.files.size;
  }

  /** The workspace folder of a path, and the path relative to it with `/`. */
  private placeOf(path: string): { folder: MentionFolder; relative: string } | undefined {
    let found: { folder: MentionFolder; relative: string } | undefined;
    for (const folder of this.host.folders()) {
      const relative = nodePath.relative(folder.path, path);
      if (relative === '' || relative.startsWith('..') || nodePath.isAbsolute(relative)) continue;
      // The innermost folder of nested workspace folders.
      if (!found || relative.length < found.relative.length) found = { folder, relative };
    }
    return (
      found && { folder: found.folder, relative: found.relative.split(nodePath.sep).join('/') }
    );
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

  /** Rules 1 and 2 for a path relative to its workspace folder. */
  private hiddenRelative(relative: string): boolean {
    return isHiddenPath(relative) || this.host.excluded(relative);
  }

  /** Rules 1 and 2: hidden or excluded (by its path relative to its workspace folder). */
  private hidden(path: string): boolean {
    const place = this.placeOf(path);
    return !place || this.hiddenRelative(place.relative);
  }

  /** Builds the index if it has none. */
  private ensure(): Promise<void> {
    this.building ??= this.build();
    return this.building;
  }

  /**
   * Lists the files. A listing that takes longer than `listTimeoutMs` (`findFiles` that hangs) ends
   * the wait: the index is incomplete meanwhile (the finder answers a typed query), and takes the
   * listing if it comes later.
   */
  private async build(): Promise<void> {
    const generation = this.generation;
    const listing = this.host.list(this.max + 1).catch(() => [] as string[]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), this.listTimeoutMs);
    });
    const found = await Promise.race([listing, late]);
    clearTimeout(timer);
    if (generation !== this.generation) return;
    if (found === undefined) {
      this.capped = true;
      void listing.then((files) => {
        if (generation === this.generation) this.fill(files);
      });
      return;
    }
    this.fill(found);
  }

  /** The index of a listing (rules 1, 2 and 5). */
  private fill(found: readonly string[]): void {
    const files = new Map<string, string>();
    for (const path of found) {
      if (files.size >= this.max) break;
      if (this.hidden(path)) continue;
      const label = this.labelOf(path);
      if (label !== undefined) files.set(path, label);
    }
    this.files = files;
    this.folderFiles = new Map();
    for (const path of files.keys()) this.count(path, 1);
    this.capped = found.length > this.max;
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
    this.folderFiles = new Map();
    this.folderCache = undefined;
    this.capped = false;
    this.ignoreCache.clear();
  }

  /** A `.gitignore` changed: the ignore rules are asked again. */
  ignoreRulesChanged(): void {
    this.ignoreCache.clear();
  }

  /** The watcher saw a file come (`isFile` is asked only for a path that is not hidden). */
  async created(path: string, isFile: () => Promise<boolean>): Promise<void> {
    if (!this.building || this.capped || this.files.has(path) || this.hidden(path)) return;
    if (!(await isFile().catch(() => false))) return;
    if (this.files.has(path)) return;
    if (this.files.size >= this.max) {
      this.capped = true;
      return;
    }
    const label = this.labelOf(path);
    if (label === undefined) return;
    this.files.set(path, label);
    this.count(path, 1);
    this.folderCache = undefined;
  }

  /**
   * The watcher saw a file or folder go: it and everything below it leave the index. A file of the
   * index or a path it does not know costs one lookup; only a folder the files are in is scanned.
   */
  deleted(path: string): void {
    if (!this.building) return;
    this.ignoreCache.delete(path);
    if (this.files.delete(path)) {
      this.count(path, -1);
      this.folderCache = undefined;
      return;
    }
    if (!this.folderFiles.has(path)) return;
    const below = path.endsWith(nodePath.sep) ? path : `${path}${nodePath.sep}`;
    for (const file of [...this.files.keys()]) {
      if (!file.startsWith(below)) continue;
      this.files.delete(file);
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
        const label = this.labelOf(dir);
        if (label !== undefined && label !== '') {
          folders.push({ kind: 'folder', path: dir, label: `${label}/` });
        }
      }
      this.folderCache = folders;
    }
    const files: PathEntry[] = [];
    for (const [path, label] of this.files) files.push({ kind: 'file', path, label });
    return [...this.folderCache, ...files];
  }

  /** The finder's answer as entries; hidden and excluded ones dropped (rules 1, 2 and 5). */
  private async found(query: string, signal: AbortSignal): Promise<PathEntry[] | undefined> {
    const found = await this.host
      .find(query, MAX_MENTION_CANDIDATES, signal)
      .catch(() => undefined);
    if (!found) return undefined;
    const entries: PathEntry[] = [];
    for (const { path, kind } of found) {
      if (this.hidden(path)) continue;
      const label = this.labelOf(path);
      if (label === undefined || label === '') continue;
      entries.push({ kind, path, label: kind === 'folder' ? `${label}/` : label });
    }
    return entries;
  }

  /**
   * Rule 3: the paths of `paths` the ignore rules match, asking only for those without a kept
   * answer. A path Git gave no answer for (not ready, no repository, its time-out, an error) counts
   * as not ignored for this answer and is not kept, so the next query asks again.
   */
  private async ignoredOf(paths: readonly string[]): Promise<Set<string>> {
    const unknown = [...new Set(paths)].filter((path) => !this.ignoreCache.has(path));
    let answers: ReadonlyMap<string, boolean> = new Map();
    if (unknown.length > 0) {
      answers = await this.host.ignored(unknown).catch(() => new Map<string, boolean>());
      for (const [path, ignored] of answers) {
        if (unknown.includes(path)) this.ignoreCache.set(path, ignored);
      }
    }
    return new Set(
      paths.filter((path) => (this.ignoreCache.get(path) ?? answers.get(path)) === true),
    );
  }

  /**
   * Rules 4 and 3 again: the first `max` entries the resolver finds in a workspace folder, in order.
   * One behind a link is judged by the link and by its target too: a target that is hidden,
   * excluded or ignored (`notes.txt` -> `.env`, `cfg` -> `.git`) is not offered.
   */
  private async confined(
    entries: readonly PathEntry[],
    max: number,
    signal: AbortSignal,
  ): Promise<PathEntry[]> {
    const kept: PathEntry[] = [];
    const check = this.host.checker();
    let at = 0;
    while (at < entries.length && kept.length < max) {
      if (signal.aborted) return [];
      // As many as are still wanted at once; a refused one makes room for the next.
      const slice = entries.slice(at, at + max - kept.length);
      at += slice.length;
      const checked = await Promise.all(
        slice.map((entry) => check(entry.path, entry.kind).catch(() => undefined)),
      );
      if (signal.aborted) return [];
      const linked = checked.flatMap((found) =>
        found !== undefined && found.target !== found.path ? [found.target] : [],
      );
      const ignored = linked.length > 0 ? await this.ignoredOf(linked) : new Set<string>();
      slice.forEach((entry, index) => {
        const found = checked[index];
        if (found === undefined || this.hiddenRelative(found.targetRelative)) return;
        if (found.target !== found.path && ignored.has(found.target)) return;
        kept.push(entry);
      });
    }
    return kept;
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
    const fromFinder = this.capped && query !== '' ? await this.found(query, signal) : undefined;
    if (signal.aborted) return [];
    const candidates =
      fromFinder ?? rank(this.entries(), (entry) => entry.label, query, MAX_MENTION_CANDIDATES);
    if (signal.aborted) return [];
    const ignored = await this.ignoredOf(candidates.map((entry) => entry.path));
    if (signal.aborted) return [];
    const allowed = candidates.filter((entry) => !ignored.has(entry.path));
    const files = await this.confined(allowed, wanted, signal);
    if (signal.aborted) return [];
    const taken = agents.slice(0, MAX_MENTION_RESULTS - files.length);
    return [
      ...files.map((entry): MentionTarget => ({ ...entry })),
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

  /** Runs the waiting query once no search runs. */
  private next(): void {
    const waiting = this.waiting;
    if (this.running || !waiting) return;
    this.waiting = undefined;
    this.running = true;
    void this.run(waiting)
      .then(waiting.answer, () => waiting.answer(undefined))
      .finally(() => {
        this.running = false;
        this.next();
      });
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
