// Where one of OpenCode's commands is defined for a folder (SPEC-CHAT-08, #170 owner decisions 2
// and B1 of 2026-12-06): the files of the project that OpenCode reads a command's template from, so
// that the answer of the modal is kept per command and template, and a template changed later (by
// a pull) asks again. No VS Code API: the unit tests drive it with real temporary folders.
//
// OpenCode 2.4.1 (`packages/core/src/config/discovery.ts`, `config.ts`, `plugin/command.ts`,
// `variable.ts`, `normalize.ts`) walks from the session's folder up to the root of the file system
// and reads in every folder `opencode.json` and `opencode.jsonc`, and in its `.opencode` folder
// `opencode.json`, `opencode.jsonc` and the Markdown files `command/**/*.md` and `commands/**/*.md`
// (the path below `command/` or `commands/`, without `.md`, is the name). A JSON(C) file defines a
// command under `command.<name>` (the old key) or `commands.<name>`, and may pull in a file with
// `{file:path}` (relative to the JSON file, `~/` the home folder). The global configuration
// (`~/.config/opencode`), the system one and plugins are not of the project: such a command, and
// OpenCode's own, has no file here and stays allowed per name.
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

/** A larger file is not read: the command asks every time (fail closed). */
export const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

/** A file of the project that defines the command, and what of it counts for the allowance. */
export interface SourceFile {
  /** The absolute path. */
  path: string;
  /** A Markdown file: its whole text; a JSON(C) file: the entry of the command and its `{file:}`s. */
  content: string;
}

/** Where a command is defined for a folder. */
export interface CommandSource {
  /**
   * The files of the project that define it, the one OpenCode loads last (which wins) first; none:
   * one of OpenCode's own, of its global configuration or of a plugin.
   */
  files: SourceFile[];
  /**
   * A file that may define it could not be read or parsed (too large, no access, invalid JSON):
   * an answer is not kept, the command asks every time.
   */
  failed?: string;
}

/** What the lookup reads; the tests may replace it. */
export interface SourceReader {
  /** The text of a file; undefined if there is none (or it is no file). Throws when it fails. */
  read: (path: string) => Promise<string | undefined>;
  home: () => string;
}

const MISSING = new Set(['ENOENT', 'ENOTDIR']);

export const fileReader: SourceReader = {
  async read(path) {
    try {
      const info = await stat(path);
      if (!info.isFile()) return undefined;
      if (info.size > MAX_SOURCE_BYTES) throw new Error('too large');
      return await readFile(path, 'utf8');
    } catch (error) {
      if (MISSING.has((error as NodeJS.ErrnoException).code ?? '')) return undefined;
      throw error;
    }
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
 * Whether `name` is a path below `command/` that a Markdown file could have: segments that are no
 * `.` or `..`, no backslash, no drive. A name from a JSON key may be anything; it has no file then.
 */
function markdownName(name: string): boolean {
  if (name.includes('\\') || name.includes(':') || name.includes('\0')) return false;
  return name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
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
      const end = source.indexOf('\n', index);
      return { out: ' ', next: end < 0 ? source.length : end };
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

/** The `{file:path}` tokens of every string in `value`. */
function fileTokens(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\{file:([^}]+)\}/g)) into.push(match[1] ?? '');
  } else if (Array.isArray(value)) {
    for (const item of value) fileTokens(item, into);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) fileTokens(item, into);
  }
  return into;
}

/** Thrown for a file that may define the command but cannot be read or parsed. */
class Unreadable extends Error {
  constructor(readonly path: string) {
    super(path);
  }
}

async function readOrFail(reader: SourceReader, path: string): Promise<string | undefined> {
  try {
    return await reader.read(path);
  } catch {
    throw new Unreadable(path);
  }
}

/**
 * The entry of `name` in a JSON(C) file (`command.<name>`, `commands.<name>`), with the text of the
 * files its `{file:}`s pull in (a missing one is empty, as OpenCode makes it); undefined if it has
 * none.
 */
async function configEntry(
  reader: SourceReader,
  path: string,
  text: string,
  name: string,
): Promise<string | undefined> {
  const parsed = parseJsonc(text);
  if (!isRecord(parsed)) throw new Unreadable(path);
  const entries: unknown[] = [];
  for (const key of ['command', 'commands']) {
    const map = parsed[key];
    if (isRecord(map) && Object.hasOwn(map, name)) entries.push({ [key]: map[name] });
  }
  if (entries.length === 0) return undefined;
  const pulled: { file: string; text: string }[] = [];
  for (const token of fileTokens(entries)) {
    const expanded = token.startsWith('~/') ? join(reader.home(), token.slice(2)) : token;
    const file = resolve(dirname(path), expanded);
    pulled.push({ file, text: (await readOrFail(reader, file)) ?? '' });
  }
  return JSON.stringify(pulled.length > 0 ? { entries, pulled } : { entries });
}

/** The paths OpenCode may read the command `name` from, the one it loads last first. */
export function sourcePaths(folder: string, name: string): { path: string; kind: 'md' | 'json' }[] {
  const folders = foldersUp(folder);
  const paths: { path: string; kind: 'md' | 'json' }[] = [];
  // The `.opencode` folders load after the direct files, the nearest folder last; in a folder the
  // Markdown files after its JSON files, `commands/` after `command/` (sorted paths).
  for (const at of folders) {
    const project = join(at, '.opencode');
    if (markdownName(name)) {
      paths.push({ path: join(project, 'commands', `${name}.md`), kind: 'md' });
      paths.push({ path: join(project, 'command', `${name}.md`), kind: 'md' });
    }
    paths.push({ path: join(project, 'opencode.jsonc'), kind: 'json' });
    paths.push({ path: join(project, 'opencode.json'), kind: 'json' });
  }
  for (const at of folders) {
    paths.push({ path: join(at, 'opencode.jsonc'), kind: 'json' });
    paths.push({ path: join(at, 'opencode.json'), kind: 'json' });
  }
  return paths;
}

/** Where the command `name` is defined for the session folder `folder` (see the file comment). */
export async function commandSource(
  folder: string,
  name: string,
  reader: SourceReader = fileReader,
): Promise<CommandSource> {
  const files: SourceFile[] = [];
  let failed: string | undefined;
  for (const { path, kind } of sourcePaths(folder, name)) {
    try {
      const text = await readOrFail(reader, path);
      if (text === undefined) continue;
      if (kind === 'md') {
        files.push({ path, content: text });
        continue;
      }
      const entry = await configEntry(reader, path, text, name);
      if (entry !== undefined) files.push({ path, content: entry });
    } catch (error) {
      failed ??= error instanceof Unreadable ? error.path : path;
    }
  }
  return failed === undefined ? { files } : { files, failed };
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
