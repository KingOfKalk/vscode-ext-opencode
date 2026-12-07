// Where one of OpenCode's commands is defined for a folder (SPEC-CHAT-08, #170 owner decisions 2
// and B1 of 2026-12-06, security review of PR #198): the files of the project that OpenCode reads a
// command's template from, so that the answer of the modal is kept per command and those files, and
// a file changed later (by a pull) asks again. No VS Code API: the unit tests drive it with real
// temporary folders.
//
// OpenCode 2.4.1 (`packages/core/src/config/discovery.ts`, `config.ts`, `plugin/command.ts`,
// `variable.ts`, `normalize.ts`) walks from the session's folder up to the root of the file system
// and reads in every folder `opencode.json` and `opencode.jsonc`, and in its `.opencode` folder
// `opencode.json`, `opencode.jsonc` and the Markdown files `command/**/*.md` and `commands/**/*.md`
// (dot files and links included; the path below `command/` or `commands/` with `\` as `/`, without
// `.md`, is the name: `a\b.md` is `a/b`, so the folders are listed, not looked up by name; of
// several files of one name the last of the sorted paths wins; on macOS and Windows the search
// ignores case, so `Commands/` and `x.MD` count, the latter as the name `x.MD`; elsewhere it does
// not). A JSON(C) file defines a command under `command.<name>` (the old key) or
// `commands.<name>`. Before it parses a JSON(C) file, OpenCode replaces every `{env:NAME}` of the
// raw text with the variable, then every `{file:path}` (`/\{file:[^}]+\}/g`, not on a line that
// starts with `//`) with the text of that file, relative to the JSON file's folder (`~/` the home
// folder), read as written (no JSON escapes): so a `{file:}` may be anywhere, in a key too, and a
// key `__proto__` hands its object to `normalize` as inherited settings.
//
// So what counts is the whole raw text of every `opencode.json(c)` of the walk (whether or not the
// command shows in it) with every file its `{file:}`s pull in, and every Markdown file of the name.
// It fails closed (the command asks every time, nothing is kept) where the extension cannot see
// what OpenCode reads: a file it cannot read or parse, a path through `/proc`, `/dev` or `/sys` (the
// extension host's `/proc/self` is not OpenCode's), a `{file:}` that is no regular file, a
// `{file:}` that `{env:}` forms or changes, more than `MAX_FILE_REFERENCES` of them, a key
// `__proto__`, `constructor` or `prototype`, a `.opencode` or command folder it cannot list, with a
// link loop or past the limits of `listCommands` (entries, file system calls, time, depth), more
// than `MAX_NAME_FILES` Markdown files of the name, more than `MAX_LOOKUP_BYTES` to read or longer
// than `LOOKUP_DEADLINE_MS`. It also fails closed when the walk has an `opencode.json(c)`, or a
// `.opencode` folder with a `command` or `commands` entry or an `opencode.json(c)`, but no file of
// it defines the name: OpenCode may read it from one in a way this lookup does not see. Only a
// command with none of them in the whole walk (OpenCode's own, its global configuration's or a
// plugin's) is allowed per name; a `.opencode` with neither entry (`~/.opencode/bin` of OpenCode's
// install) does not count (#170 owner decision of 2026-12-07).
//
// Known limit: `~/` of a `{file:}` is the extension host's home folder; an OpenCode with another
// HOME (a server started by hand, remote, WSL) reads another file.
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';

/** A larger file is not read: the command asks every time (fail closed). */
export const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
/** A JSON(C) file with more `{file:}`s fails closed. */
export const MAX_FILE_REFERENCES = 100;
/**
 * Bytes one lookup reads at most: every file of the walk, and the text of a `{file:}` once per
 * reference (OpenCode puts it in each place). More fails closed.
 */
export const MAX_LOOKUP_BYTES = 16 * 1024 * 1024;
/** Milliseconds one lookup takes at most, the listings included; longer fails closed. */
export const LOOKUP_DEADLINE_MS = 5_000;
/** Markdown files of one name at most in the walk; more fail closed. */
export const MAX_NAME_FILES = 8;

/** A file of the project that counts for a command, and what of it counts for the allowance. */
export interface SourceFile {
  /** The absolute path. */
  path: string;
  /**
   * A Markdown file: its whole text; a JSON(C) file: its whole raw text and the path and SHA-256
   * of every file its `{file:}`s pull in.
   */
  content: string;
  /** It defines the command: a Markdown file of the name, a JSON(C) file with its entry. */
  defines: boolean;
  /** What "Open File" opens instead of `path`: the file the entry's `{file:}` template is. */
  open?: string;
}

/** Where a command is defined for a folder. */
export interface CommandSource {
  /**
   * The Markdown files of the name and every `opencode.json(c)` of the walk, the one OpenCode loads
   * last (which wins) first; none and no `failed`: the walk has no `opencode.json(c)` and no
   * `.opencode` folder with commands or one (see the file comment), so no project file can define it
   * (one of OpenCode's own, of its global configuration or of a plugin).
   */
  files: SourceFile[];
  /**
   * A file that may define it cannot be read or checked (see the file comment), or, with
   * `notFound`, the nearest OpenCode file or folder of the walk: an answer is not kept, the command
   * asks every time.
   */
  failed?: string;
  /**
   * The walk has an `opencode.json(c)` or a `.opencode` folder with commands, but no file of it
   * defines the name: it may still, in a way the lookup does not see, so this fails closed too.
   */
  notFound?: true;
}

/** What the lookup reads; the tests may replace it. */
export interface SourceReader {
  /**
   * The text of a regular file; undefined if there is none. Throws `NotAFile` for a directory, any
   * other kind of file and a path through `/proc`, `/dev` or `/sys`; throws when it fails or the
   * file has more than `limit` bytes (default `MAX_SOURCE_BYTES`).
   */
  read: (path: string, limit?: number) => Promise<string | undefined>;
  home: () => string;
  /** The environment `{env:}` reads (OpenCode inherits the extension host's); default its own. */
  env?: () => Readonly<Record<string, string | undefined>>;
  /** The platform, for whether OpenCode's search ignores case; default the extension host's. */
  platform?: NodeJS.Platform;
  /** The clock of `LOOKUP_DEADLINE_MS`; default `Date.now`. */
  now?: () => number;
}

/** A path that is no regular file the extension sees as OpenCode does. */
export class NotAFile extends Error {
  constructor(
    readonly path: string,
    readonly directory: boolean,
  ) {
    super(path);
  }
}

const MISSING = new Set(['ENOENT', 'ENOTDIR']);

const isMissing = (error: unknown): boolean =>
  MISSING.has((error as NodeJS.ErrnoException | undefined)?.code ?? '');

/**
 * Whether a path is one whose file depends on the process that reads it, or is a device: under
 * `/proc`, `/dev` or `/sys`, or on Windows in the device namespace (`\\.\`, `\\?\`).
 */
export function specialPath(path: string, separator: string = sep): boolean {
  if (separator === '\\') return /^[\\/]{2}[.?][\\/]/.test(path);
  return ['/proc', '/dev', '/sys'].some((root) => path === root || path.startsWith(`${root}/`));
}

/** Symbolic links followed at most; a longer chain fails closed. */
const MAX_LINKS = 40;

/**
 * Whether `path`, or any link on the way to it, goes through a `specialPath`. Walks the path one
 * part at a time and follows every symbolic link itself: `realpath` would resolve
 * `/proc/self/cwd` to the extension host's own folder. A missing part ends the walk; the rest is
 * checked as written. `tick` is called before each part is looked at; it may throw.
 */
export async function throughSpecial(path: string, tick?: () => void): Promise<boolean> {
  let target = resolve(path);
  if (specialPath(target)) return true;
  let { root } = parse(target);
  let rest = target.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  let links = 0;
  while (rest.length > 0) {
    const next = join(current, rest.shift() ?? '');
    if (specialPath(next)) return true;
    tick?.();
    let link: string | undefined;
    try {
      if ((await lstat(next)).isSymbolicLink()) link = await readlink(next);
    } catch {
      return specialPath(join(next, ...rest));
    }
    if (link === undefined) {
      current = next;
      continue;
    }
    if (++links > MAX_LINKS) return true;
    target = resolve(current, link);
    if (specialPath(target)) return true;
    root = parse(target).root;
    rest = [...target.slice(root.length).split(sep).filter(Boolean), ...rest];
    current = root;
  }
  return specialPath(current);
}

export const fileReader: SourceReader = {
  async read(path, limit = MAX_SOURCE_BYTES) {
    if (await throughSpecial(path)) throw new NotAFile(path, false);
    let info;
    try {
      info = await stat(path);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    if (!info.isFile()) throw new NotAFile(path, info.isDirectory());
    if (info.size > Math.min(limit, MAX_SOURCE_BYTES)) throw new Error('too large');
    return await readFile(path, 'utf8');
  },
  home: () => homedir(),
};

/** The folders from `folder` up to the root of the file system, `folder` first. */
export function foldersUp(folder: string): string[] {
  const folders: string[] = [];
  let current = resolve(folder);
  for (;;) {
    folders.push(current);
    const parent = dirname(current);
    if (parent === current) return folders;
    current = parent;
  }
}

/**
 * The command name OpenCode gives the Markdown file `path` of the `.opencode` folder `project`
 * (`decode` of `plugin/command.ts`): the relative path with `\` as `/`, without the leading
 * `command/` or `commands/` and the `.md`. So `commands/a\b.md` is `a/b` and `commands/a:b.md` is
 * `a:b`.
 */
export function markdownCommandName(project: string, path: string): string {
  return relative(project, path)
    .replaceAll('\\', '/')
    .replace(/^(command|commands)\//, '')
    .replace(/\.md$/, '');
}

/** Entries (files and folders) listed at most below one `.opencode` folder. */
export const MAX_LISTED_ENTRIES = 10_000;
/**
 * File system calls at most for one `.opencode` folder: a folder's real path and listing, a link's
 * target, and each part a link check (`throughSpecial`) looks at.
 */
export const MAX_FILE_CALLS = 20_000;
/** Milliseconds one `.opencode` folder is listed at most. */
export const WALK_DEADLINE_MS = 2_000;
/** Folders nested at most below `command/` or `commands/`. */
const MAX_DEPTH = 40;

/**
 * Whether OpenCode's file search ignores case on `platform`: `glob`'s default (`nocase`) does on
 * macOS and Windows only.
 */
export const ignoresCase = (platform: NodeJS.Platform): boolean =>
  platform === 'darwin' || platform === 'win32';

/** The command Markdown files of one `.opencode` folder. */
interface Listing {
  /**
   * The `.opencode` folder has a `command` or `commands` entry (#170 owner decision of
   * 2026-12-07): one without (`~/.opencode` of OpenCode's install has only `bin/`) defines no
   * command, so it does not count.
   */
  present: boolean;
  /** Per command name its files, the one OpenCode loads last (which wins) first. */
  names: Map<string, string[]>;
}

/**
 * The Markdown files below `project/command` and `project/commands` (OpenCode's
 * `{command,commands}/**\/*.md`, dot files and links included) by name. Where OpenCode's search
 * ignores case (`nocase`: macOS, Windows), so does the match of the two folders and of `.md`;
 * elsewhere both match exactly, as OpenCode's do, so a `commandS/` OpenCode does not read is no
 * decoy. A missing `.opencode`, a broken link and a regular file of that name have no commands.
 * Throws `Unreadable` where the listing may not be OpenCode's: a `.opencode` that is no folder or
 * file (a FIFO, a device), a folder through `/proc`, `/dev` or `/sys`, one it cannot list, a link
 * back to a folder above (a loop: OpenCode lists it round after round, `self/x`, `self/self/x`, …,
 * as commands of their own), more than `MAX_LISTED_ENTRIES` entries or `MAX_FILE_CALLS` calls,
 * longer than `WALK_DEADLINE_MS`, folders nested deeper than `MAX_DEPTH`.
 */
async function listCommands(project: string, nocase: boolean): Promise<Listing> {
  let entries = MAX_LISTED_ENTRIES;
  let calls = MAX_FILE_CALLS;
  const deadline = Date.now() + WALK_DEADLINE_MS;
  const tick = () => {
    if (--calls < 0 || Date.now() > deadline) throw new Unreadable(project);
  };
  const names = new Map<string, string[]>();
  const absent: Listing = { present: false, names };
  const cased = (name: string) => (nocase ? name.toLowerCase() : name);
  // Errors of the walk that are not `Unreadable` (a tick) are the folder's.
  const guarded = async <T>(path: string, call: () => Promise<T>): Promise<T | undefined> => {
    tick();
    try {
      return await call();
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw new Unreadable(path);
    }
  };
  if ((await guarded(project, () => lstat(project))) === undefined) return absent;
  if (await throughSpecial(project, tick)) throw new Unreadable(project);
  const info = await guarded(project, () => stat(project));
  if (info === undefined || info.isFile()) return absent;
  if (!info.isDirectory()) throw new Unreadable(project);
  const pending: { dir: string; depth: number; above: readonly string[] }[] = [];
  for (const entry of (await guarded(project, () => readdir(project, { withFileTypes: true }))) ??
    []) {
    if (--entries < 0) throw new Unreadable(project);
    const top = cased(entry.name);
    if (top !== 'command' && top !== 'commands') continue;
    const dir = join(project, entry.name);
    if (await throughSpecial(dir, tick)) throw new Unreadable(dir);
    pending.push({ dir, depth: 0, above: [] });
  }
  const present = pending.length > 0;
  while (pending.length > 0) {
    const { dir, depth, above } = pending.pop() ?? { dir: project, depth: 0, above: [] };
    if (depth > MAX_DEPTH) throw new Unreadable(dir);
    const real = await guarded(dir, () => realpath(dir));
    if (real === undefined) continue;
    if (above.includes(real)) throw new Unreadable(dir);
    // A folder reached by two paths is listed under both, as each path gives other names.
    for (const entry of (await guarded(dir, () => readdir(dir, { withFileTypes: true }))) ?? []) {
      if (--entries < 0) throw new Unreadable(project);
      const path = join(dir, entry.name);
      let folder = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        if (await throughSpecial(path, tick)) throw new Unreadable(path);
        // A broken link is no file.
        const target = await guarded(path, () => stat(path));
        if (target === undefined) continue;
        folder = target.isDirectory();
      }
      if (folder) {
        pending.push({ dir: path, depth: depth + 1, above: [...above, real] });
      } else if (cased(entry.name).endsWith('.md')) {
        const name = markdownCommandName(project, path);
        const paths = names.get(name);
        if (paths) paths.push(path);
        else names.set(name, [path]);
      }
    }
  }
  for (const paths of names.values()) paths.sort().reverse();
  return { present, names };
}

/** The listings under way: lookups of one `.opencode` folder at the same time share one. */
const listings = new Map<string, Promise<Listing>>();

/** A listing under way of `project`, else a new one; `fresh`: always a new one. */
function sharedListing(project: string, nocase: boolean, fresh: boolean): Promise<Listing> {
  const key = `${String(nocase)}:${project}`;
  const running = listings.get(key);
  if (running && !fresh) return running;
  const listing = listCommands(project, nocase).finally(() => {
    if (listings.get(key) === listing) listings.delete(key);
  });
  listings.set(key, listing);
  return listing;
}

/**
 * `text` with `step` applied outside JSON strings (strings stay as they are); undefined when a
 * string is not closed.
 */
function outsideStrings(
  text: string,
  step: (text: string, index: number) => { out: string; next: number } | undefined,
): string | undefined {
  let out = '';
  let index = 0;
  while (index < text.length) {
    if (text[index] === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      if (end >= text.length) return undefined;
      out += text.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    const replaced = step(text, index);
    if (replaced) {
      out += replaced.out;
      index = replaced.next;
    } else {
      out += text[index] ?? '';
      index++;
    }
  }
  return out;
}

/**
 * JSON with comments (`//`, `/* *\/`) and trailing commas, as OpenCode's `jsonc-parser` reads it
 * (`allowTrailingComma`). Undefined when it is not valid: the caller fails closed.
 */
export function parseJsonc(text: string): unknown {
  let unclosed = false;
  const plain = outsideStrings(text.replace(/^\uFEFF/, ''), (source, index) => {
    if (source.startsWith('//', index)) {
      // jsonc-parser ends a line comment at `\n` or `\r` (`isLineBreak`).
      let end = index + 2;
      while (end < source.length && source[end] !== '\n' && source[end] !== '\r') end++;
      return { out: ' ', next: end };
    }
    if (source.startsWith('/*', index)) {
      const end = source.indexOf('*/', index + 2);
      if (end < 0) unclosed = true;
      return { out: ' ', next: end < 0 ? source.length : end + 2 };
    }
    return undefined;
  });
  if (plain === undefined || unclosed) return undefined;
  // A comma with only white space before the closing bracket is dropped.
  const json = outsideStrings(plain, (source, index) => {
    if (source[index] !== ',') return undefined;
    let next = index + 1;
    while (next < source.length && /\s/.test(source[next] ?? '')) next++;
    return source[next] === '}' || source[next] === ']' ? { out: '', next: index + 1 } : undefined;
  });
  if (json === undefined) return undefined;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Keys that reach a prototype: `normalize` of OpenCode would read their object's settings. */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Whether a parsed JSON value has a key of `PROTOTYPE_KEYS` at any depth (no recursion). */
export function hasPrototypeKey(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (Array.isArray(item)) {
      for (const entry of item as unknown[]) pending.push(entry);
    } else if (isRecord(item)) {
      for (const key of Object.keys(item)) {
        if (PROTOTYPE_KEYS.has(key)) return true;
        pending.push(item[key]);
      }
    }
  }
  return false;
}

/** `{file:path}` as OpenCode's `substituteFiles` finds it in the raw text. */
const FILE_TOKEN = /\{file:[^}]+\}/g;

/**
 * The `{file:}`s OpenCode reads in a text, in order: the `path` as written, where the token starts
 * and ends. Like OpenCode, not one on a line whose text before it starts with `//`.
 */
export function fileReferences(text: string): { path: string; start: number; end: number }[] {
  const references: { path: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(FILE_TOKEN)) {
    const start = match.index;
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    if (text.slice(lineStart, start).trimStart().startsWith('//')) continue;
    references.push({
      path: match[0].slice('{file:'.length, -1),
      start,
      end: start + match[0].length,
    });
  }
  return references;
}

/** OpenCode's `{env:NAME}`: the variable, or empty; JSON-escaped when `escape`. */
function withEnv(
  text: string,
  env: Readonly<Record<string, string | undefined>>,
  escape: boolean,
): string {
  return text.replace(/\{env:([^}]+)\}/g, (_, name: string) => {
    const value = env[name] || '';
    return escape ? JSON.stringify(value).slice(1, -1) : value;
  });
}

/** The file a `{file:path}` of the JSON(C) file `config` reads, as OpenCode resolves it. */
function referencedFile(config: string, path: string, home: string): string {
  return resolve(dirname(config), path.startsWith('~/') ? join(home, path.slice(2)) : path);
}

/** `text` with each `{file:}` replaced by the file's trimmed text, JSON-escaped (OpenCode's). */
function withFiles(text: string, file: (path: string) => string): string {
  let out = '';
  let cursor = 0;
  for (const reference of fileReferences(text)) {
    out += text.slice(cursor, reference.start);
    out += JSON.stringify(file(reference.path).trim()).slice(1, -1);
    cursor = reference.end;
  }
  return out + text.slice(cursor);
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Thrown for a file that may define the command but cannot be read or checked. */
class Unreadable extends Error {
  constructor(readonly path: string) {
    super(path);
  }
}

/** What is left of one lookup: bytes (`MAX_LOOKUP_BYTES`) and time (`LOOKUP_DEADLINE_MS`). */
interface Budget {
  bytes: number;
  deadline: number;
  now: () => number;
}

/** Charges `bytes` to the budget; past the deadline or out of bytes, `path` fails closed. */
function spend(budget: Budget, path: string, bytes = 0): void {
  budget.bytes -= bytes;
  if (budget.bytes < 0 || budget.now() > budget.deadline) throw new Unreadable(path);
}

/** Reads `path` within the budget and charges what it read. */
async function readCharged(
  reader: SourceReader,
  budget: Budget,
  path: string,
): Promise<string | undefined> {
  spend(budget, path);
  const text = await reader.read(path, budget.bytes);
  if (text !== undefined) spend(budget, path, Buffer.byteLength(text, 'utf8'));
  return text;
}

/** A file of the walk: undefined if there is none (a folder of the name is none either). */
async function readWalked(
  reader: SourceReader,
  budget: Budget,
  path: string,
): Promise<string | undefined> {
  try {
    return await readCharged(reader, budget, path);
  } catch (error) {
    if (error instanceof NotAFile && error.directory) return undefined;
    if (error instanceof Unreadable) throw error;
    throw new Unreadable(error instanceof NotAFile ? error.path : path);
  }
}

/** A file a `{file:}` pulls in: empty if there is none (as OpenCode makes it), else a regular file. */
async function readPulled(reader: SourceReader, budget: Budget, path: string): Promise<string> {
  try {
    return (await readCharged(reader, budget, path)) ?? '';
  } catch {
    throw new Unreadable(path);
  }
}

/** The `opencode.json(c)` at `path` with its raw text: what counts of it (see the file comment). */
async function configFile(
  reader: SourceReader,
  budget: Budget,
  path: string,
  raw: string,
  name: string,
): Promise<SourceFile> {
  const env = reader.env?.() ?? process.env;
  const home = reader.home();
  const references = fileReferences(raw).map((reference) => reference.path);
  const hasEnv = raw.includes('{env:');
  if (hasEnv) {
    // A `{file:}` that `{env:}` forms or changes depends on a variable: OpenCode's may differ.
    const same = (text: string) => {
      const found = fileReferences(text).map((reference) => reference.path);
      return found.length === references.length && found.every((at, i) => at === references[i]);
    };
    if (![withEnv(raw, {}, false), withEnv(raw, env, false), withEnv(raw, env, true)].every(same)) {
      throw new Unreadable(path);
    }
  }
  if (references.length > MAX_FILE_REFERENCES) throw new Unreadable(path);
  const pulled = new Map<string, string>();
  for (const reference of references) {
    const file = referencedFile(path, reference, home);
    const known = pulled.get(file);
    // Read once, charged again for each further place it goes (the text below holds every one).
    if (known === undefined) pulled.set(file, await readPulled(reader, budget, file));
    else spend(budget, path, Buffer.byteLength(known, 'utf8'));
  }
  const text = (escape: boolean) =>
    withFiles(
      hasEnv ? withEnv(raw, env, escape) : raw,
      (at) => pulled.get(referencedFile(path, at, home)) ?? '',
    );
  // OpenCode escapes the variables only when the text does not parse without.
  let parsed = parseJsonc(text(false));
  if (parsed === undefined && hasEnv) parsed = parseJsonc(text(true));
  const plain = parseJsonc(raw);
  if (!isRecord(parsed) || hasPrototypeKey(parsed) || hasPrototypeKey(plain)) {
    throw new Unreadable(path);
  }
  const entryOf = (settings: unknown, key: string): unknown =>
    isRecord(settings) && isRecord(settings[key]) && Object.hasOwn(settings[key], name)
      ? settings[key][name]
      : undefined;
  const defines = ['command', 'commands'].some((key) => entryOf(parsed, key) !== undefined);
  // "Open File" opens the file of a template that is one `{file:}` as written, if any.
  let open: string | undefined;
  for (const key of ['commands', 'command']) {
    const entry = entryOf(plain, key);
    const template = isRecord(entry) ? entry.template : undefined;
    const match = typeof template === 'string' ? /^\s*\{file:([^}]+)\}\s*$/.exec(template) : null;
    if (defines && match?.[1] !== undefined && references.includes(match[1])) {
      open ??= referencedFile(path, match[1], home);
    }
  }
  const content = JSON.stringify({
    text: raw,
    pulled: [...pulled].map(([file, pulledText]) => [file, sha256(pulledText)]),
  });
  return open === undefined ? { path, content, defines } : { path, content, defines, open };
}

/**
 * Where OpenCode may read a command from, the one it loads last first: a `.opencode` folder
 * (`markdown`: its `command/` and `commands/` are listed) or a JSON(C) file.
 */
export function sourcePaths(folder: string): { path: string; kind: 'markdown' | 'json' }[] {
  const folders = foldersUp(folder);
  const paths: { path: string; kind: 'markdown' | 'json' }[] = [];
  // The `.opencode` folders load after the direct files, the nearest folder last; in a folder the
  // Markdown files after its JSON files.
  for (const at of folders) {
    const project = join(at, '.opencode');
    paths.push({ path: project, kind: 'markdown' });
    paths.push({ path: join(project, 'opencode.jsonc'), kind: 'json' });
    paths.push({ path: join(project, 'opencode.json'), kind: 'json' });
  }
  for (const at of folders) {
    paths.push({ path: join(at, 'opencode.jsonc'), kind: 'json' });
    paths.push({ path: join(at, 'opencode.json'), kind: 'json' });
  }
  return paths;
}

/**
 * Where the command `name` is defined for the session folder `folder` (see the file comment).
 * `fresh`: lists the `.opencode` folders again instead of joining a listing under way (the check
 * after Run).
 */
export async function commandSource(
  folder: string,
  name: string,
  reader: SourceReader = fileReader,
  options: { fresh?: boolean } = {},
): Promise<CommandSource> {
  const files: SourceFile[] = [];
  let failed: string | undefined;
  // The first OpenCode file or folder of the walk, in the order of `sourcePaths`.
  let nearest: string | undefined;
  const fail = (error: unknown, path: string) => {
    failed ??= error instanceof Unreadable ? error.path : path;
  };
  const now = reader.now ?? Date.now;
  const budget: Budget = { bytes: MAX_LOOKUP_BYTES, deadline: now() + LOOKUP_DEADLINE_MS, now };
  const nocase = ignoresCase(reader.platform ?? process.platform);
  const paths = sourcePaths(folder);
  // Every `.opencode` folder is listed at once, each within its own deadline.
  const listed = paths.map(({ path, kind }) =>
    kind === 'markdown' ? sharedListing(path, nocase, options.fresh === true) : undefined,
  );
  for (const listing of listed) listing?.catch(() => undefined);
  let nameFiles = 0;
  for (const [index, { path }] of paths.entries()) {
    const listing = listed[index];
    if (listing) {
      let found: string[] = [];
      try {
        const { present, names } = await listing;
        if (present) nearest ??= path;
        const ofName = names.get(name) ?? [];
        nameFiles += ofName.length;
        if (nameFiles > MAX_NAME_FILES) throw new Unreadable(path);
        found = ofName;
      } catch (error) {
        nearest ??= path;
        fail(error, path);
      }
      for (const file of found) {
        try {
          const text = await readWalked(reader, budget, file);
          if (text !== undefined) files.push({ path: file, content: text, defines: true });
        } catch (error) {
          fail(error, file);
        }
      }
      continue;
    }
    try {
      const text = await readWalked(reader, budget, path);
      if (text === undefined) continue;
      nearest ??= path;
      files.push(await configFile(reader, budget, path, text, name));
    } catch (error) {
      nearest ??= path;
      fail(error, path);
    }
  }
  // The listings are awaited outside the budget's checks: the deadline holds for them too.
  if (failed === undefined && now() > budget.deadline) failed = folder;
  if (failed !== undefined) return { files, failed };
  // OpenCode may read the name from a project file the lookup does not map to it (a link loop, a
  // case the file system ignores, a way not known yet): with any project file and none that
  // defines it, nothing is kept, not even per name.
  if (nearest !== undefined && !files.some((file) => file.defines)) {
    return { files, failed: nearest, notFound: true };
  }
  return { files };
}

/**
 * How a path shows in the modal: relative to the session folder when it is in it
 * (`.opencode/commands/review.md`), else whole.
 */
export function shownPath(folder: string, path: string): string {
  const base = resolve(folder);
  const prefix = base.endsWith(sep) ? base : base + sep;
  if (!path.startsWith(prefix)) return path;
  const relative = path.slice(prefix.length);
  return sep === '/' ? relative : relative.split(sep).join('/');
}
