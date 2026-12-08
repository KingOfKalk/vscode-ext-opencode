// The files of OpenCode's changes in the workspace, as the user sees them (SPEC-CHG-04, -07;
// FR-CHG-02, -19): OpenCode names a changed file by its path from the Git root of the session's
// folder (`probes-review` P1, P5). Only a file in a workspace folder is read or opened, never through
// a link out of it: the real path of the file's folder, and of the file if it is a link, must be in
// the real path of a workspace folder. The pre-checks of the revert read the file (`read`); the
// native diff editor only needs where it is (`resolve`). Moved here from revertCommands.ts (#232).
// Logs nothing: paths are the user's.
import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { isInside } from '../chat/files';

/** What a file is now, as the user sees it (`RevertFiles.read`). */
export type FileNow =
  | { state: 'missing' }
  /** Its text; `dirty`: an editor has unsaved changes to it (the text is the editor's). */
  | { state: 'text'; text: string; dirty: boolean }
  /** A symbolic link and its target (git keeps a link's target as its content). */
  | { state: 'link'; target: string }
  /** Outside every workspace folder, behind a link out of it, a folder, or not readable. */
  | { state: 'unreadable' };

/** The file system as the pre-checks need it (the host's: workspace folders, dirty editors). */
export interface RevertFiles {
  /** The Git root above a folder (where OpenCode's paths start), if there is one. */
  root(directory: string): Promise<string | undefined>;
  /** A file by its path relative to `root` (`/` between segments). */
  read(root: string, path: string): Promise<FileNow>;
}

/** A changed file in a workspace folder (`ChangeFiles.resolve`). */
export interface WorkspaceFile {
  /** Its path in the workspace folder (not its real path: a linked folder stays as the user named it). */
  file: string;
  /** It is a file now; false: it is gone (deleted, or its folder is). */
  exists: boolean;
}

/** The file system as the native diff editor needs it (SPEC-CHG-04). */
export interface ChangeFiles extends RevertFiles {
  /**
   * The file of a change by its path relative to `root` (`/` between segments), if it is in a
   * workspace folder by real path: not outside every folder, not behind a link out of one (its
   * folder's or its own), not a folder, no empty segment (a leading or trailing `/`, `//`: git
   * names no file so, and no URI carries a path that starts with `//`). Undefined for any other;
   * nothing is read.
   */
  resolve(root: string, path: string): Promise<WorkspaceFile | undefined>;
  /**
   * `resolve` for many files of one root (Open all): the workspace folders and their real paths
   * are looked up once, when it is made, not per file.
   */
  resolver(root: string): Promise<(path: string) => Promise<WorkspaceFile | undefined>>;
}

/** A Git root is looked for at most this many folders up. */
const MAX_ROOT_DEPTH = 64;

/** A file larger than this is not read for a comparison: it cannot be compared. */
export const MAX_COMPARED_BYTES = 64 * 1024 * 1024;

/** Whether two paths name the same file, as the platform compares them. */
const samePath = (a: string, b: string) =>
  process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase();

/** Its real path (links resolved), or the path itself if it has none (a missing file). */
async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/**
 * The unsaved text of an editor of the file: a text editor or a notebook (its text is not read:
 * unsaved changes count whatever they are), also one opened through a link to it (their real
 * paths are compared). Undefined: no editor has unsaved changes to it.
 */
export async function unsaved(file: string): Promise<string | undefined> {
  const open = [
    ...vscode.workspace.textDocuments
      .filter((document) => document.isDirty)
      .map((document) => ({ uri: document.uri, text: () => document.getText() })),
    ...vscode.workspace.notebookDocuments
      .filter((notebook) => notebook.isDirty)
      .map((notebook) => ({ uri: notebook.uri, text: () => '' })),
  ].filter((editor) => editor.uri.scheme === 'file');
  if (open.length === 0) return undefined;
  const direct = open.find((editor) => samePath(editor.uri.fsPath, file));
  if (direct) return direct.text();
  const target = await real(file);
  for (const editor of open) {
    if (samePath(await real(editor.uri.fsPath), target)) return editor.text();
  }
  return undefined;
}

/** Whether a real path is a real workspace folder or in one. */
const inAny = (realFolders: readonly string[], path: string) =>
  realFolders.some((folder) => path === folder || isInside(nodePath, folder, path));

/** The real paths of the folders; a folder that is gone has none. */
async function realFolders(folders: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const folder of folders) {
    try {
      found.push(await realpath(folder));
    } catch {
      // Gone: no file is in it.
    }
  }
  return found;
}

/** The real path of the nearest folder of `file` that exists, up to the root of the file system. */
async function nearestFolder(file: string): Promise<string | undefined> {
  let at = nodePath.dirname(file);
  for (;;) {
    try {
      return await realpath(at);
    } catch {
      const up = nodePath.dirname(at);
      if (up === at) return undefined;
      at = up;
    }
  }
}

/**
 * The file system of the pre-checks (FR-CHG-19) and the native diff editor (SPEC-CHG-04), as the
 * user sees it: an editor's unsaved text wins over the disk. Only files in a workspace folder are
 * read, never through a link out of it (the real path of the file's folder must be in the real
 * path of a workspace folder); any other path is `unreadable`, and its file is named as one that
 * could not be compared. `resolve` asks the same of the folder and, for a link, of its target too.
 */
export function workspaceFiles(
  folders: () => readonly string[] = () =>
    (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => folder.uri.scheme === 'file')
      .map((folder) => folder.uri.fsPath),
): ChangeFiles {
  const exists = async (path: string) => {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  };
  const resolver: ChangeFiles['resolver'] = async (root) => {
    // The folders and their real paths once, for every file of this root.
    const named = folders().map((one) => nodePath.resolve(one));
    const reals = await realFolders(named);
    return async (path) => {
      // An empty path or segment (`/x`, `a//b`, `a/`): no file git names, and `/x` no URI carries.
      const segments = path.split('/');
      if (segments.some((segment) => segment === '')) return undefined;
      const file = nodePath.resolve(root, ...segments);
      if (!named.some((folder) => isInside(nodePath, folder, file))) return undefined;
      try {
        // The folder the file is in, or the nearest one that exists for a file whose folder is gone.
        const parent = await nearestFolder(file);
        if (parent === undefined || !inAny(reals, parent)) return undefined;
        let kind;
        try {
          kind = await lstat(file);
        } catch {
          return { file, exists: false };
        }
        if (kind.isSymbolicLink()) {
          let target: string;
          try {
            target = await realpath(file);
          } catch {
            // A link to nothing: no file to show.
            return { file, exists: false };
          }
          // A link out of every workspace folder opens nothing (VS Code would read its target).
          if (!inAny(reals, target)) return undefined;
          kind = await stat(target);
        }
        return kind.isFile() ? { file, exists: true } : undefined;
      } catch {
        return undefined;
      }
    };
  };
  return {
    async root(directory) {
      let at = nodePath.resolve(directory);
      for (let depth = 0; depth < MAX_ROOT_DEPTH; depth++) {
        if (await exists(nodePath.join(at, '.git'))) return at;
        const up = nodePath.dirname(at);
        if (up === at) return undefined;
        at = up;
      }
      return undefined;
    },
    async read(root, path): Promise<FileNow> {
      const file = nodePath.resolve(root, ...path.split('/'));
      const folder = folders().find((one) => isInside(nodePath, nodePath.resolve(one), file));
      if (folder === undefined) return { state: 'unreadable' };
      try {
        const realFolder = await realpath(folder);
        let parent: string;
        try {
          parent = await realpath(nodePath.dirname(file));
        } catch {
          // Its folder is gone: so is the file.
          return { state: 'missing' };
        }
        if (parent !== realFolder && !isInside(nodePath, realFolder, parent)) {
          return { state: 'unreadable' };
        }
        const editor = await unsaved(file);
        if (editor !== undefined) return { state: 'text', text: editor, dirty: true };
        let kind;
        try {
          kind = await lstat(file);
        } catch {
          return { state: 'missing' };
        }
        if (kind.isSymbolicLink()) return { state: 'link', target: await readlink(file) };
        if (!kind.isFile() || kind.size > MAX_COMPARED_BYTES) return { state: 'unreadable' };
        // A BOM stays: git's patches keep it as part of the first line.
        const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await readFile(file));
        return { state: 'text', text, dirty: false };
      } catch {
        return { state: 'unreadable' };
      }
    },
    async resolve(root, path) {
      return (await resolver(root))(path);
    },
    resolver,
  };
}
