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
// 3. Ignored: the repository's ignore rules, asked of the Git extension (as the chips' badge,
//    FR-CTX-07); an answer is kept until a `.gitignore` changes. Without Git, or after its time-out,
//    nothing counts as ignored.
// 4. Confined: the resolver of the clickable file paths (chat/files.ts) finds it in a workspace
//    folder as a file or a folder, walked from the folder's real path, a link followed only to a
//    target in a workspace folder. A file behind a link out of the workspace is never named.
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

/** The index holds at most this many files; past it the finder of OpenCode answers. */
export const MAX_INDEX_FILES = 50_000;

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
  /** Of `paths`, those the repository's ignore rules match; none without Git. */
  ignored(paths: readonly string[]): Promise<Set<string>>;
  /**
   * The check of one answer: the checked path if the resolver finds it in a workspace folder as
   * `kind` (chat/files.ts). A new one per answer, so its cache lasts one answer.
   */
  checker(): (path: string, kind: 'file' | 'folder') => Promise<string | undefined>;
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

/**
 * Glob patterns as `files.exclude` writes them, as one test of a path relative to its workspace
 * folder (`/` between segments): `**`, `*`, `?`, `{a,b}` and `[...]`. A pattern hides the paths it
 * matches and everything below them. A pattern this cannot read hides nothing.
 */
export function globMatcher(patterns: readonly string[]): (relative: string) => boolean {
  const tests = patterns.flatMap((pattern) => {
    const source = globSource(pattern.replace(/\\/g, '/').replace(/^\.\//, ''));
    if (source === undefined) return [];
    try {
      return [new RegExp(`^${source}$`)];
    } catch {
      return [];
    }
  });
  if (tests.length === 0) return () => false;
  return (relative) => {
    const parts = segments(relative);
    for (let end = 1; end <= parts.length; end++) {
      const prefix = parts.slice(0, end).join('/');
      if (tests.some((test) => test.test(prefix))) return true;
    }
    return false;
  };
}

/** The regular expression of one glob, or undefined for one it cannot read (an open brace). */
function globSource(glob: string): string | undefined {
  let source = '';
  let braces = 0;
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index] as string;
    if (char === '*') {
      if (glob[index + 1] === '*') {
        // `**/` is any number of folders, `**` at the end anything.
        if (glob[index + 2] === '/') {
          source += '(?:.*/)?';
          index += 2;
        } else {
          source += '.*';
          index += 1;
        }
      } else source += '[^/]*';
    } else if (char === '?') source += '[^/]';
    else if (char === '{') {
      braces++;
      source += '(?:';
    } else if (char === '}' && braces > 0) {
      braces--;
      source += ')';
    } else if (char === ',' && braces > 0) source += '|';
    else if (char === '[') {
      const close = glob.indexOf(']', index + 1);
      if (close < 0) {
        source += '\\[';
        continue;
      }
      let body = glob.slice(index + 1, close);
      if (body.startsWith('!')) body = `^${body.slice(1)}`;
      source += `[${body.replace(/[\\\]]/g, '\\$&')}]`;
      index = close;
    } else source += char.replace(/[.+^$()|\\\]}]/g, '\\$&');
  }
  return braces === 0 ? source : undefined;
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
  /** The folders the files are in, derived on demand. */
  private folderCache: PathEntry[] | undefined;
  /** More files than `MAX_INDEX_FILES`: the index is incomplete. */
  private capped = false;
  private building: Promise<void> | undefined;
  /** Raised on every reset, so a build that a reset overtook is dropped. */
  private generation = 0;
  /** The ignore rules' answers per path, until a `.gitignore` changes. */
  private readonly ignoreCache = new Map<string, boolean>();

  constructor(
    private readonly host: MentionHost,
    private readonly max = MAX_INDEX_FILES,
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

  /** What the popup shows: relative to the workspace folder, its name first in a multi-root one. */
  private labelOf(path: string): string | undefined {
    const place = this.placeOf(path);
    if (!place) return undefined;
    return this.host.folders().length > 1
      ? `${place.folder.name}/${place.relative}`
      : place.relative;
  }

  /** Rules 1 and 2: hidden or excluded (by its path relative to its workspace folder). */
  private hidden(path: string): boolean {
    const place = this.placeOf(path);
    return !place || isHiddenPath(place.relative) || this.host.excluded(place.relative);
  }

  /** Builds the index if it has none. */
  private ensure(): Promise<void> {
    this.building ??= this.build();
    return this.building;
  }

  private async build(): Promise<void> {
    const generation = this.generation;
    const found = await this.host.list(this.max + 1).catch(() => [] as string[]);
    if (generation !== this.generation) return;
    const files = new Map<string, string>();
    for (const path of found) {
      if (files.size >= this.max) break;
      if (this.hidden(path)) continue;
      const label = this.labelOf(path);
      if (label !== undefined) files.set(path, label);
    }
    this.files = files;
    this.capped = found.length > this.max;
    this.folderCache = undefined;
  }

  /** The workspace changed (folders, settings): the next query builds the index again. */
  reset(): void {
    this.generation++;
    this.building = undefined;
    this.files = new Map();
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
    if (this.files.size >= this.max) {
      this.capped = true;
      return;
    }
    const label = this.labelOf(path);
    if (label === undefined) return;
    this.files.set(path, label);
    this.folderCache = undefined;
  }

  /** The watcher saw a file or folder go: it and everything below it leave the index. */
  deleted(path: string): void {
    if (!this.building) return;
    let changed = this.files.delete(path);
    const below = path.endsWith(nodePath.sep) ? path : `${path}${nodePath.sep}`;
    for (const file of this.files.keys()) {
      if (file.startsWith(below)) changed = this.files.delete(file) || changed;
    }
    if (changed) this.folderCache = undefined;
    this.ignoreCache.delete(path);
  }

  /** The files and the folders they are in (not the workspace folders themselves). */
  private entries(): PathEntry[] {
    if (!this.folderCache) {
      const roots = new Set(this.host.folders().map((folder) => folder.path));
      const folders = new Map<string, PathEntry>();
      for (const path of this.files.keys()) {
        let dir = nodePath.dirname(path);
        while (!roots.has(dir) && !folders.has(dir)) {
          const label = this.labelOf(dir);
          if (label === undefined || label === '') break;
          folders.set(dir, { kind: 'folder', path: dir, label: `${label}/` });
          const parent = nodePath.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      }
      this.folderCache = [...folders.values()];
    }
    const files: PathEntry[] = [];
    for (const [path, label] of this.files) files.push({ kind: 'file', path, label });
    return [...this.folderCache, ...files];
  }

  /** The finder's answer as entries; hidden and excluded ones dropped (rules 1 and 2). */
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

  /** Rule 3: drops what the ignore rules match; asks only for paths not asked before. */
  private async withoutIgnored(entries: readonly PathEntry[]): Promise<PathEntry[]> {
    const unknown = entries
      .map((entry) => entry.path)
      .filter((path) => !this.ignoreCache.has(path));
    if (unknown.length > 0) {
      const ignored = await this.host.ignored(unknown).catch(() => undefined);
      // No answer (no Git, its time-out): nothing counts as ignored, and it is asked again.
      if (ignored) for (const path of unknown) this.ignoreCache.set(path, ignored.has(path));
    }
    return entries.filter((entry) => this.ignoreCache.get(entry.path) !== true);
  }

  /** Rule 4: the first `max` entries the resolver finds in a workspace folder, in order. */
  private async confined(entries: readonly PathEntry[], max: number): Promise<PathEntry[]> {
    const kept: PathEntry[] = [];
    const check = this.host.checker();
    let at = 0;
    while (at < entries.length && kept.length < max) {
      // As many as are still wanted at once; a refused one makes room for the next.
      const slice = entries.slice(at, at + max - kept.length);
      at += slice.length;
      const checked = await Promise.all(
        slice.map((entry) => check(entry.path, entry.kind).catch(() => undefined)),
      );
      slice.forEach((entry, index) => {
        if (checked[index] !== undefined) kept.push(entry);
      });
    }
    return kept;
  }

  /**
   * The answer for `query`: at most `MAX_MENTION_RESULTS` targets, the files and folders first,
   * then the subagents. A query longer than `MAX_MENTION_QUERY_LENGTH` is cut (checks.ts refuses it
   * before it gets here).
   */
  async search(raw: string, signal: AbortSignal): Promise<MentionTarget[]> {
    const query = raw.slice(0, MAX_MENTION_QUERY_LENGTH);
    await this.ensure();
    if (signal.aborted) return [];
    const agents = rank(this.host.subagents(), (agent) => agent.name, query, MAX_MENTION_RESULTS);
    const wanted = MAX_MENTION_RESULTS - Math.min(agents.length, MIN_GROUP_RESULTS);
    const fromFinder = this.capped && query !== '' ? await this.found(query, signal) : undefined;
    if (signal.aborted) return [];
    const candidates =
      fromFinder ?? rank(this.entries(), (entry) => entry.label, query, MAX_MENTION_CANDIDATES);
    const allowed = await this.withoutIgnored(candidates);
    if (signal.aborted) return [];
    const files = await this.confined(allowed, wanted);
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

/** What the webview gets of a target: its key, its kind and its label. */
export function viewMention(target: MentionTarget, key: string): ViewMention {
  if (target.kind !== 'agent') return { key, kind: target.kind, label: target.label };
  const description = target.description?.trim();
  return description
    ? {
        key,
        kind: 'agent',
        label: target.name,
        description: cut(description, MAX_MENTION_DESCRIPTION_LENGTH),
      }
    : { key, kind: 'agent', label: target.name };
}

/**
 * The @-mentions of one chat editor: its newest query, and what the newest answers offered, by key,
 * so a pick names an entry, never a path. A query that a newer one overtook gets no answer.
 */
export class MentionSession {
  private latest = -1;
  private abort: AbortController | undefined;
  private readonly offers = new Map<number, Map<string, MentionTarget>>();

  /**
   * Answers query `seq` with `search`, or undefined if a newer query came meanwhile (or this one is
   * not newer than the last).
   */
  async query(
    seq: number,
    query: string,
    search: (query: string, signal: AbortSignal) => Promise<MentionTarget[]>,
  ): Promise<ViewMention[] | undefined> {
    if (seq <= this.latest) return undefined;
    this.latest = seq;
    this.abort?.abort();
    const abort = new AbortController();
    this.abort = abort;
    let targets: MentionTarget[];
    try {
      targets = await search(query, abort.signal);
    } catch {
      targets = [];
    }
    if (seq !== this.latest || abort.signal.aborted) return undefined;
    this.abort = undefined;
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

  /** The chat editor closed: a search on its way is dropped. */
  dispose(): void {
    this.abort?.abort();
    this.abort = undefined;
    this.offers.clear();
  }
}
