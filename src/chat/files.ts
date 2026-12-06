// Which file a path in model output names (SPEC-CHAT-12, FR-UI-04, overview §3.4): the host's
// decision, for the candidates of a message (`resolvePaths`) and again on every click
// (`opencode.chat.openFile`). The candidate comes from the webview, which renders model output: it
// is untrusted, and so is anything the webview says about it.
//
// A candidate names a file only if all of this holds (decision 8.1 of issue 172: an existing file
// outside the workspace folders stays plain text):
// 1. It is a path (chat/paths.ts), not a URL; it does not start with `~` (no home folder), and it is
//    no UNC or device path (`\\server\share`, `//server/share`, `\\?\`), so no check ever reaches
//    the network. On Windows a colon is allowed only after the drive letter (no alternate data
//    streams, no drive-relative `C:file`).
// 2. A relative path is tried against the session's folder first, then against each workspace
//    folder; an absolute one as it is. Before the file system is asked, the joined path must lie
//    in a workspace folder by its text, so `../../etc/passwd` is never even looked at.
// 3. Its real path (`realpath`: symbolic links and `..` resolved) lies in the real path of a
//    workspace folder: a link out of the workspace is no file of it.
// 4. The real path is a file (not a folder, not missing).
// The answer for a missing file, a folder and a path outside the workspace folders is the same
// ("no"), so the webview cannot ask what exists outside them.
import { realpath, stat } from 'node:fs/promises';
import * as nodePath from 'node:path';
import { type FileLocation, parseLocation } from './paths';

/** Where relative paths are tried, and where a file must be. File system paths. */
export interface FileRoots {
  /** The session's folder (`location.directory`), if the store knows it. */
  session?: string;
  /** The workspace folders on the file system (`file` URIs only). */
  folders: readonly string[];
}

/** The file system calls of the check, so the tests can count them. */
export interface FileSystem {
  realpath(path: string): Promise<string>;
  /** Whether `path` (a real path) is a file; false for a folder, a device, anything else. */
  isFile(path: string): Promise<boolean>;
}

export const NODE_FILE_SYSTEM: FileSystem = {
  realpath: (path) => realpath(path),
  isFile: async (path) => (await stat(path)).isFile(),
};

/** A file in a workspace folder: its real path, and the line and column the candidate named. */
export interface ResolvedFile extends FileLocation {
  /** The real path: what is opened, not what the model wrote. */
  real: string;
}

type PathApi = Pick<typeof nodePath, 'isAbsolute' | 'relative' | 'resolve' | 'sep'>;

/** Whether `target` lies in `root` (both normalized, absolute); `root` itself is no file in it. */
export function isInside(path: PathApi, root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    // Another drive on Windows.
    !path.isAbsolute(relative)
  );
}

/** Rule 1: a path the check never looks up. */
function refused(path: string, windows: boolean): boolean {
  if (path.startsWith('~')) return true;
  // UNC and device paths: `\\server\share`, `//server/share`, `\\?\C:\`, `\\.\pipe\`.
  if (/^[\\/]{2}/.test(path)) return true;
  if (windows && /:/.test(/^[A-Za-z]:[\\/]/.test(path) ? path.slice(2) : path)) return true;
  return false;
}

/**
 * Checks candidates against one set of roots, with a cache: the real paths of the workspace
 * folders are looked up once, and a path written twice (`a.ts:1`, `a.ts:9`) is checked once.
 */
export class FileResolver {
  private realFolders: Promise<string[]> | undefined;
  private readonly checked = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly roots: FileRoots,
    private readonly fs: FileSystem = NODE_FILE_SYSTEM,
    private readonly path: PathApi = nodePath,
    private readonly windows = process.platform === 'win32',
  ) {}

  /** The file a candidate names, or undefined (rules 1 to 4). Never throws. */
  async resolve(candidate: string): Promise<ResolvedFile | undefined> {
    const location = parseLocation(candidate);
    if (!location) return undefined;
    let real = this.checked.get(location.path);
    if (!real) {
      real = this.lookUp(location.path);
      this.checked.set(location.path, real);
    }
    const found = await real;
    return found === undefined ? undefined : { ...location, real: found };
  }

  private async lookUp(written: string): Promise<string | undefined> {
    if (refused(written, this.windows)) return undefined;
    const { path } = this;
    const folders = this.roots.folders.filter((folder) => path.isAbsolute(folder));
    if (folders.length === 0) return undefined;
    const realFolders = await this.folders(folders);
    const inFolder = (target: string, roots: readonly string[]) =>
      roots.some((root) => isInside(path, root, target));
    const bases = path.isAbsolute(written)
      ? [path.resolve(written)]
      : [this.roots.session, ...folders]
          .filter((base): base is string => base !== undefined && path.isAbsolute(base))
          .map((base) => path.resolve(base, written));
    for (const joined of new Set(bases)) {
      // Rule 2: by its text in a workspace folder (as written, or as the real folder's path).
      if (!inFolder(joined, folders) && !inFolder(joined, realFolders)) continue;
      try {
        const real = await this.fs.realpath(joined);
        // Rules 3 and 4.
        if (inFolder(real, realFolders) && (await this.fs.isFile(real))) return real;
      } catch {
        // Missing, unreadable, a loop of links: no file.
      }
    }
    return undefined;
  }

  private folders(folders: readonly string[]): Promise<string[]> {
    this.realFolders ??= Promise.all(
      folders.map((folder) => this.fs.realpath(folder).catch(() => undefined)),
    ).then((reals) => reals.filter((real): real is string => real !== undefined));
    return this.realFolders;
  }
}

/**
 * The candidates of a message that name a file in a workspace folder, in the order given; each
 * checked one after the other, so a batch of 500 never floods the file system.
 */
export async function resolvedCandidates(
  candidates: readonly string[],
  resolver: FileResolver,
): Promise<string[]> {
  const files: string[] = [];
  for (const candidate of new Set(candidates)) {
    if ((await resolver.resolve(candidate)) !== undefined) files.push(candidate);
  }
  return files;
}
