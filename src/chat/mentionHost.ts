// The VS Code glue of the @-mentions (SPEC-CHAT-09, #169): the index of chat/mentions.ts over
// `workspace.findFiles` and a file system watcher, the finder of OpenCode past the index's cap, the
// ignore rules through the Git extension and the resolver of the clickable file paths. One per
// window; every chat editor asks it. Logs name counts, never a path or a query.
import { opendir } from 'node:fs/promises';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import type { ApiClient } from '../api/client';
import { type Json, str } from '../api/json';
import { ignoreStatus } from './contextCommands';
import { FileResolver, inGitFolder, isInside } from './files';
import {
  globMatcher,
  MAX_EXCLUDE_PATTERN_LENGTH,
  MAX_EXCLUDE_PATTERNS,
  type MentionAgent,
  type MentionFolder,
  type MentionHost,
  MentionIndex,
  type MentionTarget,
} from './mentions';

/** Hidden files and folders: the listing of the visible files leaves them out, the other has them. */
export const HIDDEN_GLOBS = ['**/.*', '**/.*/**'];

/** Never listed (#220): a `.git` folder and what is in it, or a `.git` file. */
export const GIT_GLOBS = ['**/.git', '**/.git/**'];

/**
 * Whether a change of this file may change the ignore rules: a `.gitignore`; any `info/exclude`
 * (#220), so a submodule's (`.git/modules/<name>/info/exclude`) and that of a Git directory under
 * another name (`.bare/info/exclude`) too (#242); and a `config` in a `.git` folder, which can set
 * `core.excludesFile` (security review 1 of #242, R6). Rules the watcher does not report (the file
 * `core.excludesFile` names, a `.gitignore` above the workspace folder, a Git directory outside the
 * workspace, what `files.watcherExclude` leaves out) are not seen; a "not ignored" expires instead
 * (`NOT_IGNORED_ANSWER_TTL_MS`).
 */
export function isIgnoreRulesFile(path: string): boolean {
  const parts = path.split(/[\\/]/);
  const name = parts.at(-1);
  if (name === '.gitignore') return true;
  if (name === 'exclude') return parts.at(-2) === 'info';
  return name === 'config' && inGitFolder(parts.slice(0, -1).join('/'));
}

/**
 * The names of a folder's entries, at most `max + 1` read (#242: a hidden folder's listing);
 * undefined if it cannot be read.
 */
export async function folderEntries(folder: string, max: number): Promise<string[] | undefined> {
  const names: string[] = [];
  try {
    const dir = await opendir(folder);
    try {
      for await (const entry of dir) {
        names.push(entry.name);
        if (names.length > max) break;
      }
    } finally {
      await dir.close().catch(() => undefined);
    }
  } catch {
    return undefined;
  }
  return names;
}

export interface MentionServiceDeps {
  /** The client while connected. */
  client(): ApiClient | undefined;
  /** The session root folder: the location the finder searches (SPEC-INST-12). */
  directory(): string;
  /** The subagents of the catalog (api/pickers.ts `subagentsOf`). */
  subagents(): readonly MentionAgent[];
  log: { debug(message: string): void };
}

/** The workspace folders on this computer. */
function folders(): MentionFolder[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => ({ name: folder.name, path: folder.uri.fsPath }));
}

/** The patterns of an exclude setting that are on (`true`); a `when` clause counts as off. */
function patternsOf(section: 'files' | 'search'): string[] {
  const value: unknown = vscode.workspace.getConfiguration(section).get('exclude', {});
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value as Record<string, unknown>)
    .filter(([, on]) => on === true)
    .map(([pattern]) => pattern);
}

/** The @-mentions of the window: the index, and its glue to VS Code and OpenCode. */
export class MentionService implements vscode.Disposable {
  readonly index: MentionIndex;
  private watcher: vscode.Disposable[] = [];
  private excludedTest: ((relative: string) => boolean) | undefined;
  private readonly subscriptions: vscode.Disposable[];

  constructor(private readonly deps: MentionServiceDeps) {
    const host: MentionHost = {
      folders,
      list: (max) => this.list(max),
      listHidden: (max) => this.listHidden(max),
      excluded: (relative) => this.excluded(relative),
      ignored: (paths) => ignoreStatus(paths),
      // One resolver per answer: its cache lasts the checks of that answer. A target in a Git
      // directory under another name (`.bare`, `x.git`) is refused (#242).
      checker: () => {
        const resolver = new FileResolver({ folders: folders().map((folder) => folder.path) });
        return async (path, kind) => {
          const found = await resolver.locate(path, kind);
          if (!found || (await resolver.inGitDirectory(found, kind))) return undefined;
          return found;
        };
      },
      entries: (folder, max) => folderEntries(folder, max),
      find: (query, limit, signal) => this.find(query, limit, signal),
      subagents: () => deps.subagents(),
    };
    this.index = new MentionIndex(host);
    this.subscriptions = [
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reset()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration('files.exclude') ||
          event.affectsConfiguration('search.exclude')
        ) {
          this.reset();
        } else if (event.affectsConfiguration('git')) {
          // Git turned on or off, repositories ignored or found otherwise (#220).
          this.index.ignoreRulesChanged();
        }
      }),
      // Restricted Mode left: the Git extension answers now (#220).
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.index.ignoreRulesChanged()),
    ];
  }

  /** The answer of the popup for `query` (chat/mentions.ts). */
  search(query: string, signal: AbortSignal): Promise<MentionTarget[]> {
    this.watch();
    return this.index.search(query, signal);
  }

  /**
   * Whether a picked file or folder would still be offered (security review 1 of #242, R1): the
   * checks of `@` again before the pick goes through those of the `+`.
   */
  stillOffered(candidate: {
    kind: 'file' | 'folder' | 'selection';
    path: string;
  }): Promise<boolean> {
    // `@` offers no selections.
    if (candidate.kind === 'selection') return Promise.resolve(false);
    return this.index.stillOffered(candidate.kind, candidate.path).catch(() => false);
  }

  dispose(): void {
    for (const each of [...this.watcher, ...this.subscriptions]) each.dispose();
    this.watcher = [];
  }

  private reset(): void {
    this.excludedTest = undefined;
    this.index.reset();
  }

  private excluded(relative: string): boolean {
    this.excludedTest ??= globMatcher([...patternsOf('files'), ...patternsOf('search')]);
    return this.excludedTest(relative);
  }

  /**
   * `findFiles` of the visible files the index may hold: `files.exclude` applies (the exclude glob
   * comes on top), the glob leaves out hidden files and `search.exclude`, as Quick Open does, so a
   * large `node_modules` does not fill the cap.
   */
  private list(max: number): Promise<string[]> {
    return this.listed('**/*', HIDDEN_GLOBS, max, 'files');
  }

  /**
   * `findFiles` of the hidden files the index may hold (#220): `files.exclude` and `search.exclude`
   * apply as for `list`, and nothing in `.git` is listed, whatever `files.exclude` says.
   */
  private listHidden(max: number): Promise<string[]> {
    return this.listed(`{${HIDDEN_GLOBS.join(',')}}`, GIT_GLOBS, max, 'hidden files');
  }

  private async listed(
    include: string,
    left: readonly string[],
    max: number,
    what: string,
  ): Promise<string[]> {
    const extra = patternsOf('search')
      .filter((pattern) => pattern.length <= MAX_EXCLUDE_PATTERN_LENGTH && !/[{},]/.test(pattern))
      .slice(0, MAX_EXCLUDE_PATTERNS);
    const exclude = `{${[...left, ...extra].join(',')}}`;
    const found = await vscode.workspace.findFiles(include, exclude, max);
    this.deps.log.debug(`Mentions: the index found ${String(found.length)} ${what}`);
    return found.filter((uri) => uri.scheme === 'file').map((uri) => uri.fsPath);
  }

  /** Watches the workspace once the index is asked for (SPEC-CHAT-09: "watched"). */
  private watch(): void {
    if (this.watcher.length > 0) return;
    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    const isGitignore = (uri: vscode.Uri) => isIgnoreRulesFile(uri.fsPath);
    this.watcher = [
      watcher,
      watcher.onDidCreate((uri) => {
        if (uri.scheme !== 'file') return;
        if (isGitignore(uri)) this.index.ignoreRulesChanged();
        void this.index.created(uri.fsPath, async () => {
          const stat = await vscode.workspace.fs.stat(uri);
          return (stat.type & vscode.FileType.File) !== 0;
        });
      }),
      watcher.onDidDelete((uri) => {
        if (uri.scheme !== 'file') return;
        if (isGitignore(uri)) this.index.ignoreRulesChanged();
        this.index.deleted(uri.fsPath);
      }),
      watcher.onDidChange((uri) => {
        if (uri.scheme === 'file' && isGitignore(uri)) this.index.ignoreRulesChanged();
      }),
    ];
  }

  /**
   * The finder of OpenCode (`GET /api/fs/find`) in the session root folder, its entries as
   * `finderEntries` reads them. Undefined without a connection or on an error.
   */
  private async find(
    query: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<{ path: string; kind: 'file' | 'folder' }[] | undefined> {
    const client = this.deps.client();
    if (!client) return undefined;
    const root = this.deps.directory();
    let listed: Json[];
    try {
      listed = await client.findFiles(root, query, limit, signal);
    } catch {
      this.deps.log.debug('Mentions: the finder of OpenCode did not answer');
      return undefined;
    }
    const entries = finderEntries(root, listed, limit);
    this.deps.log.debug(`Mentions: the finder found ${String(entries.length)} entries`);
    return entries;
  }
}

/** The longest path of the finder that is read (characters). */
export const MAX_FINDER_PATH_LENGTH = 4096;

/**
 * The finder's entries (relative paths, a folder's with `/` or `type: "directory"`) as file system
 * paths in `root`, at most `limit`. An entry that is empty, longer than `MAX_FINDER_PATH_LENGTH`,
 * absolute (`/etc/passwd`, `C:x`, `//srv/share`), has a `..` segment (with either separator) or is
 * in `.git` (`.git/config`, `a/.GIT/x`) is dropped; a hidden one (`.github/ci.yml`, `a/.env`) is
 * kept (#220) and needs Git's "not ignored" there; the rest is filtered like the index
 * (chat/mentions.ts) and checked by the resolver before the webview sees it.
 */
export function finderEntries(
  root: string,
  listed: readonly Json[],
  limit: number,
): { path: string; kind: 'file' | 'folder' }[] {
  const entries: { path: string; kind: 'file' | 'folder' }[] = [];
  for (const entry of listed.slice(0, limit)) {
    const written = str(entry.path);
    if (written === undefined || written === '' || written.length > MAX_FINDER_PATH_LENGTH)
      continue;
    const folder = written.endsWith('/') || entry.type === 'directory';
    let end = written.length;
    while (end > 0 && written[end - 1] === '/') end--;
    const relative = written.slice(0, end);
    if (relative === '' || /^[\\/]/.test(relative) || /^[a-z]:/i.test(relative)) continue;
    if (nodePath.isAbsolute(relative)) continue;
    if (relative.split(/[\\/]/).some((part) => part === '..')) continue;
    const joined = nodePath.join(root, relative);
    if (!isInside(nodePath, root, joined) || inGitFolder(relative)) continue;
    entries.push({ path: joined, kind: folder ? 'folder' : 'file' });
  }
  return entries;
}
