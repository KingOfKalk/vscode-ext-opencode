// Which file a path in model output names (SPEC-CHAT-12, FR-UI-04, overview §3.4): the host's
// decision, for the candidates of a message (`resolvePaths`) and again on every click
// (`opencode.chat.openFile`). The candidate comes from the webview, which renders model output: it
// is untrusted, and so is anything the webview says about it. Send to OpenCode (SPEC-CHAT-09, #168)
// checks the files and folders of its chips with the same rules (`check`, chat/context.ts); `locate`
// also names the target the links on the way lead to, so the filters of the @-mentions and the
// `.git` refusal of the chips judge that target too (#169).
//
// A candidate names a file only if all of this holds (decision 8.1 of issue 172: an existing file
// outside the workspace folders stays plain text):
// 1. It is a path (chat/paths.ts), not a URL; it does not start with `~` (no home folder), it is
//    no UNC or device path (`\\server\share`, `//server/share`, `\\?\`, `\??\`), and on Windows a
//    colon is allowed only after the drive letter (no alternate data streams, no drive-relative
//    `C:file`) and no segment is a reserved device name (`CON`, `NUL`, `COM1`, `LPT1`, ...).
// 2. A relative path is tried against the session's folder first, then against each workspace
//    folder; an absolute one as it is. The joined path must lie in a workspace folder by its text,
//    so `../../etc/passwd` is never looked at.
// 3. The joined path is walked one segment at a time from the real path of its workspace folder,
//    with `lstat`, never following a link by the file system: a symbolic link is read
//    (`readlink`), its target joined by text, and followed only if that target lies in the real
//    path of a workspace folder (and is no UNC or device path). The walk goes on there.
// 4. The last segment is a file (not a folder, not missing).
// What is guaranteed: the check calls the file system only for the real paths of the workspace
// folders and for paths in them whose every parent folder is a real folder in them; a link to a
// network share, to a mount outside the workspace or out and back in makes the path no file before
// anything outside is touched. What is opened is the joined path in the workspace folder, not its
// real path. The answer for a missing file, a folder and a path outside the workspace folders is
// the same ("no"), so the webview cannot ask what exists outside them.
import { lstat, readlink, realpath } from 'node:fs/promises';
import * as nodePath from 'node:path';
import { type FileLocation, parseLocation } from './paths';

/** Where relative paths are tried, and where a file must be. File system paths. */
export interface FileRoots {
  /** The session's folder (`location.directory`), if the store knows it. */
  session?: string;
  /** The workspace folders on the file system (`file` URIs only). */
  folders: readonly string[];
}

/** What `lstat` says about a path: the link itself, never its target. */
export interface FileKind {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** The file system calls of the check, so the tests can count them. */
export interface FileSystem {
  /** Only for the workspace folders themselves, which the user opened. */
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<FileKind>;
  readlink(path: string): Promise<string>;
}

export const NODE_FILE_SYSTEM: FileSystem = {
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  readlink: (path) => readlink(path),
};

/** A file in a workspace folder, and the line and column the candidate named. */
export interface ResolvedFile extends FileLocation {
  /**
   * The checked path in its workspace folder, as VS Code shows the folder: what is opened. Not its
   * real path, which may be a network path (a mapped drive) or outside the workspace (a linked
   * workspace folder).
   */
  file: string;
}

/**
 * A file or folder `FileResolver.locate` found in a workspace folder, and where its links lead
 * (#169). Without a link on the way, `target` is `path`.
 */
export interface CheckedPath {
  /** The checked path in its workspace folder, as VS Code shows the folder (what `check` returns). */
  path: string;
  /** `path` relative to its workspace folder, `/` between segments; '' for the folder itself. */
  relative: string;
  /**
   * The file or folder the walk ended at after following the links on the way, in the workspace
   * folder whose real path holds it, as VS Code shows that folder.
   */
  target: string;
  /** `target` relative to its workspace folder, `/` between segments; '' for the folder itself. */
  targetRelative: string;
}

/**
 * What the repository's ignore rules say of a path (FR-CTX-07, #169), asked of the Git extension:
 * - `ignored`, `not-ignored`: Git answered.
 * - `unknown`: Git has a repository for the path, or may have one, but no answer came: its check
 *   failed, timed out or hangs, the repository failed lately, the Git extension is still starting
 *   (activating, or not done finding the repositories), the path is in a submodule or nested
 *   repository Git did not open, or Git has no repository for it but a `.git` is in its folder or
 *   any folder above it (Git off or not trusted, a repository Git did not open).
 * - `no-repository`: Git has no repository for the path (or there is no Git extension, Git is off,
 *   the workspace is not trusted) and no `.git` is in its folder or any folder above
 *   it, up to the file system root.
 * The @-mentions offer a path only for `not-ignored` and `no-repository` (owner decision on #169:
 * fail closed when a repository exists), a hidden path only for `not-ignored` (#220); the chips'
 * badge shows only for `ignored`.
 */
export type IgnoreStatus = 'ignored' | 'not-ignored' | 'unknown' | 'no-repository';

/**
 * The paths of a checked path that the ignore rules are asked about (FR-CTX-07, #169): only paths
 * without a link above them, as `git check-ignore` fails for a path beyond a link ("is beyond a
 * symbolic link"), and with it every path asked with it. The target the links lead to (the walk
 * ends at a path without links), and the path itself when its folder has none: no link at all, or
 * the last segment is one (`notes.txt` -> `.env`), whose own name the rules may match. A path beyond
 * a link (`link/a.ts`) is judged by its target only. A folder whose written path differs from where
 * the walk went has a link in it (equal would need a link to itself, which the walk refuses).
 * Each of them is judged on its own (`IgnoreStatus`): one in a repository that cannot answer
 * withholds the entry from the @-mentions, whatever the other says.
 */
export function ignoreCheckPaths(
  found: Pick<CheckedPath, 'path' | 'target'>,
  path: Pick<PathApi, 'dirname'> = nodePath,
): string[] {
  if (found.path === found.target) return [found.path];
  return path.dirname(found.path) === path.dirname(found.target)
    ? [found.target, found.path]
    : [found.target];
}

type PathApi = Pick<typeof nodePath, 'dirname' | 'isAbsolute' | 'relative' | 'resolve' | 'sep'>;

/** A relative path with `/` between its segments. */
const slashed = (path: Pick<PathApi, 'sep'>, relative: string) =>
  relative.split(path.sep).join('/');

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

/** At most this many links on the way to one file: a loop of links ends as no file. */
const MAX_LINKS = 40;

/** Windows' reserved device names, with any extension (`NUL.txt` is the device too). */
const DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]|CONIN\$|CONOUT\$)(?:\..*)?$/i;

/** Whether a segment names a device on Windows (trailing dots and spaces are dropped there). */
export function isDeviceName(segment: string): boolean {
  let end = segment.length;
  while (end > 0 && (segment.charAt(end - 1) === '.' || segment.charAt(end - 1) === ' ')) end--;
  return DEVICE_NAME.test(segment.slice(0, end));
}

/** Rule 1: a path (or a link's target) the check never looks up. */
function refused(path: string, windows: boolean): boolean {
  if (path.startsWith('~')) return true;
  // UNC and device paths: `\\server\share`, `//server/share`, `\\?\C:\`, `\\.\pipe\`, `\??\`.
  if (/^[\\/]{2}/.test(path) || path.startsWith('\\??\\')) return true;
  if (!windows) return false;
  if (path.slice(/^[A-Za-z]:[\\/]/.test(path) ? 2 : 0).includes(':')) return true;
  return path.split(/[\\/]/).some(isDeviceName);
}

/** A walked path: a real folder or file in a workspace folder, no link. */
interface Node {
  path: string;
  kind: FileKind;
}

/** A workspace folder as VS Code shows it, and its real path. */
interface Folder {
  shown: string;
  real: string;
}

/** A workspace folder's real path is a folder. */
const DIRECTORY: FileKind = {
  isFile: () => false,
  isDirectory: () => true,
  isSymbolicLink: () => false,
};

/**
 * Checks candidates against one set of roots, with caches for one batch: the real paths of the
 * workspace folders are looked up once, each walked path once (so the folders a batch shares are
 * walked once), and a path written twice (`a.ts:1`, `a.ts:9`) is checked once.
 */
export class FileResolver {
  private realFolders: Promise<Folder[]> | undefined;
  private readonly checked = new Map<string, Promise<string | undefined>>();
  /** Walked paths: the node they lead to, or null for none. Only finished steps, so no cycles. */
  private readonly walked = new Map<string, Node | null>();
  /** Real folders `inGitDirectory` looked at: whether each is a Git directory. */
  private readonly gitDirectories = new Map<string, Promise<boolean>>();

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
    let file = this.checked.get(location.path);
    if (!file) {
      file = this.lookUp(location.path).then(
        (found) => found?.path,
        () => undefined,
      );
      this.checked.set(location.path, file);
    }
    const found = await file;
    return found === undefined ? undefined : { ...location, file: found };
  }

  /**
   * The checked path of a file or folder by its absolute path (Send to OpenCode, SPEC-CHAT-09,
   * #168): rules 1 to 3 as for a candidate, then rule 4 for `file`, or a folder for `folder`, where a
   * workspace folder itself counts. No line or column is read from the path: it is a file system
   * path, not text of model output. Never throws.
   */
  async check(written: string, kind: 'file' | 'folder'): Promise<string | undefined> {
    return (await this.locate(written, kind))?.path;
  }

  /**
   * `check` with where its links lead (#169): the checked path, and the file or folder the walk
   * ended at, each relative to its workspace folder too. A caller that filters hidden, excluded or
   * ignored paths judges the target as well, so a link in the workspace (`notes.txt` -> `.env`,
   * `cfg` -> `.git`) cannot carry a path past its filters. Never throws.
   */
  async locate(written: string, kind: 'file' | 'folder'): Promise<CheckedPath | undefined> {
    if (!this.path.isAbsolute(written)) return undefined;
    return this.lookUp(written, kind).catch(() => undefined);
  }

  /**
   * Whether the target of `found` (`locate`) is in a Git directory under another name (#242): a
   * folder that holds `HEAD` and either `commondir` (the administrative folder of a linked work
   * tree) or `objects` and `refs`, as Git takes one (a bare repository `x.git`, the `.bare` a work
   * tree's `.git` file points to, the repositories in `.repo`; security review 1, R2a). Checked from
   * the outermost workspace folder whose real path holds the target (nested workspace folders: the
   * folders above an inner one too, R2b) down to the folder the target is in, or the target itself
   * if it is a folder. Its `config` can hold credentials, and `inGitFolder` knows only the name
   * `.git`. The `lstat`s stay in the real path of that workspace folder, in folders the walk found
   * real; one that fails otherwise than "not there" counts as yes, as does a target in no workspace
   * folder. Each folder is looked at once per resolver. Never throws.
   */
  async inGitDirectory(found: CheckedPath, kind: 'file' | 'folder'): Promise<boolean> {
    const { path } = this;
    try {
      const folders = await this.folders();
      const home = folders.find(
        (each) => path.resolve(each.shown, found.targetRelative) === found.target,
      );
      if (!home) return true;
      const real = path.resolve(home.real, found.targetRelative);
      // The outermost workspace folder whose real path holds the target.
      let top = home;
      for (const each of folders) {
        const holds = path.relative(each.real, real) === '' || isInside(path, each.real, real);
        if (holds && each.real.length < top.real.length) top = each;
      }
      const segments = path
        .relative(top.real, real)
        .split(path.sep)
        .filter((segment) => segment !== '');
      if (kind === 'file') segments.pop();
      for (let depth = 0; depth <= segments.length; depth++) {
        if (await this.gitDirectory(path.resolve(top.real, ...segments.slice(0, depth)))) {
          return true;
        }
      }
      return false;
    } catch {
      return true;
    }
  }

  /**
   * Whether a real folder holds `HEAD` and either `commondir` or `objects` and `refs`
   * (`inGitDirectory`).
   */
  private gitDirectory(folder: string): Promise<boolean> {
    let known = this.gitDirectories.get(folder);
    if (!known) {
      const there = (name: string) =>
        this.fs.lstat(this.path.resolve(folder, name)).then(
          () => true,
          (error: unknown) => {
            const code = (error as { code?: unknown } | null)?.code;
            return code === 'ENOENT' || code === 'ENOTDIR' ? false : 'error';
          },
        );
      known = Promise.all(['HEAD', 'commondir', 'objects', 'refs'].map(there)).then(
        ([head, commondir, objects, refs]) =>
          [head, commondir, objects, refs].includes('error') ||
          (head === true && (commondir === true || (objects === true && refs === true))),
      );
      this.gitDirectories.set(folder, known);
    }
    return known;
  }

  private async lookUp(
    written: string,
    kind: 'file' | 'folder' = 'file',
  ): Promise<CheckedPath | undefined> {
    if (refused(written, this.windows)) return undefined;
    const { path } = this;
    const folders = await this.folders();
    if (folders.length === 0) return undefined;
    const bases = path.isAbsolute(written)
      ? [path.resolve(written)]
      : [this.roots.session, ...folders.map((folder) => folder.shown)]
          .filter((base): base is string => base !== undefined && path.isAbsolute(base))
          .map((base) => path.resolve(base, written));
    for (const joined of new Set(bases)) {
      // A workspace folder itself, as VS Code shows it or as its real path: a folder (#168).
      const root = folders.find(
        (each) =>
          path.relative(each.shown, joined) === '' || path.relative(each.real, joined) === '',
      );
      if (root) {
        if (kind === 'folder') {
          return { path: root.shown, relative: '', target: root.shown, targetRelative: '' };
        }
        continue;
      }
      // Rule 2: by its text in a workspace folder, as VS Code shows it or as its real path.
      const shown = folders.find((each) => isInside(path, each.shown, joined));
      const folder = shown ?? folders.find((each) => isInside(path, each.real, joined));
      if (!folder) continue;
      const relative = path.relative(shown ? folder.shown : folder.real, joined);
      // Rules 3 and 4 (a folder for `folder`).
      const node = await this.walk(path.resolve(folder.real, relative), 0);
      const found = kind === 'file' ? node?.kind.isFile() : node?.kind.isDirectory();
      if (found !== true || !node) continue;
      // Where the walk ended, in the workspace folder whose real path holds it.
      const home = folders.find(
        (each) =>
          path.relative(each.real, node.path) === '' || isInside(path, each.real, node.path),
      );
      if (!home) continue;
      const targetRelative = path.relative(home.real, node.path);
      return {
        path: path.resolve(folder.shown, relative),
        relative: slashed(path, relative),
        target: path.resolve(home.shown, targetRelative),
        targetRelative: slashed(path, targetRelative),
      };
    }
    return undefined;
  }

  /**
   * Rule 3: the node a path in the real path of a workspace folder leads to, one segment at a
   * time from that folder; undefined for none (missing, a link out, too many links).
   */
  private async walk(target: string, links: number): Promise<Node | undefined> {
    const { path } = this;
    const folders = await this.folders();
    const folder = folders.find(
      (each) => path.relative(each.real, target) === '' || isInside(path, each.real, target),
    );
    if (!folder) return undefined;
    let node: Node = { path: folder.real, kind: DIRECTORY };
    for (const segment of path.relative(folder.real, target).split(path.sep)) {
      if (segment === '') continue;
      if (!node.kind.isDirectory()) return undefined;
      const next = await this.step(path.resolve(node.path, segment), links);
      if (!next) return undefined;
      node = next;
    }
    return node;
  }

  /** One segment: `child` of a real folder in a workspace folder, or the target of its link. */
  private async step(child: string, links: number): Promise<Node | undefined> {
    const known = this.walked.get(child);
    if (known !== undefined) return known ?? undefined;
    const node = await this.stepOnce(child, links);
    this.walked.set(child, node ?? null);
    return node;
  }

  private async stepOnce(child: string, links: number): Promise<Node | undefined> {
    const { path } = this;
    if (this.windows && isDeviceName(child.split(/[\\/]/).at(-1) ?? '')) return undefined;
    let kind: FileKind;
    try {
      kind = await this.fs.lstat(child);
    } catch {
      return undefined;
    }
    if (!kind.isSymbolicLink()) return { path: child, kind };
    if (links >= MAX_LINKS) return undefined;
    let target: string;
    try {
      target = await this.fs.readlink(child);
    } catch {
      return undefined;
    }
    // A link's target is refused, or joined by its text and checked, before it is followed.
    if (target === '' || refused(target, this.windows)) return undefined;
    return this.walk(path.resolve(path.dirname(child), target), links + 1);
  }

  /** The workspace folders that are absolute and exist, with their real paths. */
  private folders(): Promise<Folder[]> {
    const { path } = this;
    this.realFolders ??= Promise.all(
      this.roots.folders
        .filter((folder) => path.isAbsolute(folder))
        .map(async (folder): Promise<Folder | undefined> => {
          const shown = path.resolve(folder);
          try {
            return { shown, real: await this.fs.realpath(shown) };
          } catch {
            return undefined;
          }
        }),
    ).then((found) => found.filter((folder): folder is Folder => folder !== undefined));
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

/**
 * Whether a path relative to its workspace folder (`/` between segments) is a `.git` folder or in
 * one (#169): what Send to OpenCode, the `+` and the @-mentions never send. Any case, and without
 * the trailing dots and spaces Windows drops (`.GIT`, `.git.`).
 */
export function inGitFolder(relative: string): boolean {
  return relative
    .split(/[\\/]/)
    .some((segment) => segment.replace(/[. ]+$/, '').toLowerCase() === '.git');
}
