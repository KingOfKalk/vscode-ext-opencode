// Editing the client instruction levels (SPEC-CFG-03, FR-CFG-07, FR-CFG-08, FR-CFG-16; decision 4a
// of #19): what the Quick Pick and the CodeLens show of a level, and the guarded creation of the
// workspace and project files. No VS Code API, so the unit tests use real files in a temporary
// folder.
//
// Files are written only in the extension's storage (the workspace level) or, on the user's
// command, as `.opencode/vscode-instructions.md` in the session root folder (the project level).
// The project file is refused when `.opencode` or the file is a symbolic link, when its real path
// leaves the folder, when it is not a regular file or has another hard link, and in an untrusted
// workspace. The checks run when the Quick Pick opens, again right before the file is created or
// opened, and once more on the open file after it was created (`createLevelFile`).
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, realpath, rm, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { type BoundedRead, isInside } from '../instance/boundedRead';
import { type Level, LEVELS, type LevelText } from './combined';
import { MAX_LEVEL_BYTES, WORKSPACE_FILE } from './levels';

/** From this size a level says "Long instructions cost tokens in every request." (32 KiB). */
export const LONG_LEVEL_BYTES = 32 * 1024;

/** The first line of a level in the Quick Pick: at most this many characters, then "…". */
export const FIRST_LINE_LENGTH = 80;

/** The folder of the project file in the session root folder, and the file in it. */
export const PROJECT_FOLDER = '.opencode';
export const PROJECT_NAME = 'vscode-instructions.md';

/** The folder of the workspace level in the workspace storage. */
export const WORKSPACE_FOLDER = 'instructions';

/**
 * The first lines of a new project file. Model-facing, so English (SPEC-CFG-05); a comment, so the
 * agent gets no text from it.
 */
export const PROJECT_HEADER =
  '<!-- Project instructions for the OpenCode agent in VS Code (OpenCode extension). This file is in the project folder and can be committed. -->\n\n';

/** Whether a value from outside (a CodeLens, a menu) is one of the four levels. */
export function isLevel(value: unknown): value is Level {
  return typeof value === 'string' && (LEVELS as readonly string[]).includes(value);
}

/** The SHA-256 of a text, hex: the shipped default an override was made from (SPEC-CFG-03). */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Whether the override's editor says "A newer default is available": an override with text whose
 * recorded shipped default is not the one shipped now. No record (an override written by hand in
 * the settings) counts as newer: over-mark, never under-mark.
 */
export function newerDefault(override: string, base: string, shipped: string): boolean {
  return override.trim() !== '' && base !== sha256(shipped);
}

/** The number of lines of a text; none for a text of only white space. */
export function lineCount(text: string): number {
  if (text.trim() === '') return 0;
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) end--;
  let lines = 1;
  for (let index = 0; index < end; index++) {
    const char = text[index];
    if (char === '\n') lines++;
    else if (char === '\r' && text[index + 1] !== '\n') lines++;
  }
  return lines;
}

/**
 * How much of a line `firstLine` looks at: the Quick Pick shows about `FIRST_LINE_LENGTH`
 * characters, so a longer line is cut before its comments are left out.
 */
const LINE_BOUND = 4096;

/**
 * Leaves out the HTML comments on one line (a capability tag, the project file's header). A
 * comment without its end stays. Linear: every character is looked at once, no backtracking.
 */
function withoutComments(line: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const start = line.indexOf('<!--', at);
    if (start === -1) return out + line.slice(at);
    const end = line.indexOf('-->', start + 4);
    if (end === -1) return out + line.slice(at);
    out += line.slice(at, start);
    at = end + 3;
  }
}

/**
 * The first line of a level with text, for the Quick Pick: comments (capability tags, the header)
 * left out, white space trimmed; undefined if there is none. Reads only up to that line, and at
 * most `LINE_BOUND` characters of each. The caller cuts it (`pickText`).
 */
export function firstLine(text: string): string | undefined {
  let start = text.startsWith('\uFEFF') ? 1 : 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = withoutComments(text.slice(start, Math.min(end, start + LINE_BOUND))).trim();
    if (line !== '') return line;
    start = end + 1;
  }
  return undefined;
}

/** Why a level file cannot be edited (`guardFile`). */
export type Refusal =
  | 'untrusted'
  | 'no-folder'
  | 'folder-link'
  | 'folder-not-folder'
  | 'file-link'
  | 'not-file'
  | 'hard-link'
  | 'outside'
  | 'error';

/** The result of `guardFile`: the path to open, and whether the file is there. */
export type Guard =
  { ok: true; path: string; exists: boolean } | { ok: false; reason: Refusal; detail?: string };

const refuse = (reason: Refusal, detail?: string): Guard =>
  detail === undefined ? { ok: false, reason } : { ok: false, reason, detail };

const codeOf = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'error';

/** `lstat`, with `missing` for no entry at the path. */
async function lstatOf(path: string): Promise<Stats | 'missing'> {
  try {
    return await lstat(path);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return 'missing';
    throw error;
  }
}

/**
 * Whether `<root>/<folder>/<name>` may be opened and written: `folder` and the file no symbolic
 * link (nor a Windows junction), `folder` a folder, the file a regular file with one link, and its
 * real path inside the real path of `root`. A missing folder or file is fine (`exists: false`):
 * the caller creates it with `createLevelFile`. Never throws.
 */
export async function guardFile(root: string, folder: string, name: string): Promise<Guard> {
  const folderPath = join(root, folder);
  const path = join(folderPath, name);
  try {
    let realRoot: string;
    try {
      realRoot = await realpath(root);
    } catch (error) {
      // A storage folder not made yet: nothing in it to check.
      if (codeOf(error) === 'ENOENT') return { ok: true, path, exists: false };
      throw error;
    }
    const folderInfo = await lstatOf(folderPath);
    if (folderInfo === 'missing') return { ok: true, path, exists: false };
    if (folderInfo.isSymbolicLink()) return refuse('folder-link');
    if (!folderInfo.isDirectory()) return refuse('folder-not-folder');
    if (!isInside(realRoot, await realpath(folderPath))) return refuse('outside');
    const info = await lstatOf(path);
    if (info === 'missing') return { ok: true, path, exists: false };
    if (info.isSymbolicLink()) return refuse('file-link');
    if (!info.isFile()) return refuse('not-file');
    if (info.nlink > 1) return refuse('hard-link');
    if (!isInside(realRoot, await realpath(path))) return refuse('outside');
    return { ok: true, path, exists: true };
  } catch (error) {
    return refuse('error', codeOf(error));
  }
}

/**
 * The project file's guard (FR-CFG-16, F14): refused in an untrusted workspace and in a window
 * without a folder, else `guardFile` of `.opencode/vscode-instructions.md` in the session root
 * folder.
 */
export function guardProject(root: string | undefined, trusted: boolean): Promise<Guard> {
  if (!trusted) return Promise.resolve(refuse('untrusted'));
  if (root === undefined) return Promise.resolve(refuse('no-folder'));
  return guardFile(root, PROJECT_FOLDER, PROJECT_NAME);
}

/** The workspace file's guard: `instructions/workspace.md` in the workspace storage. */
export function guardWorkspace(storage: string | undefined): Promise<Guard> {
  if (storage === undefined) return Promise.resolve(refuse('no-folder'));
  return guardFile(storage, WORKSPACE_FOLDER, WORKSPACE_FILE);
}

/** `O_NOFOLLOW` where the platform has it (not on Windows). */
const NO_FOLLOW = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/**
 * Creates `<root>/<folder>/<name>` with `text`, under the checks of `guardFile`, run again at write
 * time (the folder may have been swapped since the Quick Pick or the confirmation): the folder is
 * made without following a link, the file with `O_CREAT | O_EXCL | O_NOFOLLOW` (an existing file
 * or a link at the path is never written), and the open file must be the one at the path, inside
 * `root`, before its text is written; otherwise the empty file just created is removed and the
 * creation refused. A file that appeared meanwhile is left as it is (`exists: true`). Never throws.
 */
export async function createLevelFile(
  root: string,
  folder: string,
  name: string,
  text: string,
): Promise<Guard> {
  const before = await guardFile(root, folder, name);
  if (!before.ok || before.exists) return before;
  const made = join(root, folder);
  let created = false;
  try {
    await mkdir(made);
    created = true;
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') return refuse('error', codeOf(error));
  }
  const result = await createChecked(root, folder, name, text);
  // A refused creation leaves no folder behind that this call made. Not recursive: only an empty
  // folder goes, so a folder swapped in meanwhile keeps its content.
  if (created && !result.ok) await rmdir(made).catch(() => undefined);
  return result;
}

/** `createLevelFile` once the folder is there: checked, created exclusively, checked again. */
async function createChecked(
  root: string,
  folder: string,
  name: string,
  text: string,
): Promise<Guard> {
  const checked = await guardFile(root, folder, name);
  if (!checked.ok || checked.exists) return checked;
  let handle;
  try {
    handle = await open(
      checked.path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
      0o666,
    );
  } catch (error) {
    // Created by someone else since the check: checked again, never written.
    if (codeOf(error) === 'EEXIST') return guardFile(root, folder, name);
    return refuse('error', codeOf(error));
  }
  try {
    const created = await handle.stat();
    const after = await guardFile(root, folder, name);
    const there = await stat(checked.path).catch(() => undefined);
    if (!after.ok || there?.ino !== created.ino || there.dev !== created.dev) {
      // The folder was swapped between the check and the open: the file is not where it should
      // be. It is removed only if it still is the empty file this call made.
      if (there?.ino === created.ino && there.dev === created.dev && there.size === 0) {
        await rm(checked.path, { force: true }).catch(() => undefined);
      }
      return after.ok ? refuse('outside') : after;
    }
    await handle.writeFile(text, 'utf8');
    return { ok: true, path: checked.path, exists: true };
  } catch (error) {
    return refuse('error', codeOf(error));
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Creates the project file with its header (`createLevelFile`), after the user confirmed. */
export async function createProjectFile(
  root: string | undefined,
  trusted: boolean,
): Promise<Guard> {
  const guard = await guardProject(root, trusted);
  if (!guard.ok || guard.exists || root === undefined) return guard;
  return createLevelFile(root, PROJECT_FOLDER, PROJECT_NAME, PROJECT_HEADER);
}

/** Creates the empty workspace file in the workspace storage, with its folders. */
export async function createWorkspaceFile(storage: string | undefined): Promise<Guard> {
  if (storage === undefined) return refuse('no-folder');
  try {
    await mkdir(storage, { recursive: true });
  } catch (error) {
    return refuse('error', codeOf(error));
  }
  return createLevelFile(storage, WORKSPACE_FOLDER, WORKSPACE_FILE, '');
}

/** What the Quick Pick and the CodeLens show of a level. */
export type LevelKind =
  /** On, with text. */
  | 'text'
  /** On, a setting or file with no text (white space only). */
  | 'empty'
  /** A setting level without text. */
  | 'no-text'
  /** A file level without a file. */
  | 'no-file'
  | 'off'
  | 'untrusted'
  /** A window without a folder: no workspace and no project level. */
  | 'no-folder'
  | 'too-large'
  | 'unreadable'
  /** On, with text, but left out so the combined file stays within what OpenCode reads (#427). */
  | 'over-limit';

export interface LevelView {
  level: Level;
  kind: LevelKind;
  /** The level's enable setting. */
  enabled: boolean;
  /** Lines and bytes of its text, when read. */
  lines: number;
  bytes: number;
  /** The first line (`firstLine`), when there is text. */
  first: string | undefined;
  /** The reason of an unreadable file (`BoundedRead`), for the log and the Quick Pick. */
  unreadable: string | undefined;
  /** The default level holds the user's override. */
  overridden: boolean;
  /** Why it cannot be edited; undefined: it can. */
  refusal: { reason: Refusal; detail?: string } | undefined;
  /** It can be turned on and off here. */
  canToggle: boolean;
}

export interface ViewSources {
  /** The levels as `readLevels` read them. */
  levels: readonly LevelText[];
  /** The reads of the file levels. */
  files: Partial<Record<'workspace' | 'project', BoundedRead>>;
  /** The enable settings. */
  enabled: Readonly<Record<Level, boolean>>;
  /** The default override setting (empty: none). */
  defaultOverride: string;
  /** The window has a workspace storage: a workspace level. */
  storage: boolean;
  /** The window has a session root folder on disk: a project level. */
  root: boolean;
  trusted: boolean;
  /** The guards of the file levels (`guardWorkspace`, `guardProject`). */
  guards: Partial<Record<'workspace' | 'project', Guard>>;
}

/** What each level shows, in the order of `LEVELS`. Pure. */
export function levelViews(sources: ViewSources): LevelView[] {
  return LEVELS.map((level) => {
    const found = sources.levels.find((each) => each.level === level);
    const enabled = sources.enabled[level];
    const text = found?.text ?? '';
    const view: LevelView = {
      level,
      kind: 'empty',
      enabled,
      lines: lineCount(text),
      bytes: Buffer.byteLength(text, 'utf8'),
      first: firstLine(text),
      unreadable: undefined,
      overridden: level === 'default' && sources.defaultOverride.trim() !== '',
      refusal: undefined,
      canToggle: true,
    };
    const fileLevel = level === 'workspace' || level === 'project';
    if ((level === 'workspace' && !sources.storage) || (level === 'project' && !sources.root)) {
      return { ...view, kind: 'no-folder', refusal: { reason: 'no-folder' }, canToggle: false };
    }
    if (level === 'project' && !sources.trusted) {
      return { ...view, kind: 'untrusted', refusal: { reason: 'untrusted' }, canToggle: false };
    }
    const guard = fileLevel ? sources.guards[level] : undefined;
    if (guard && !guard.ok) {
      view.refusal = guard.detail === undefined ? { reason: guard.reason } : guard;
      if (guard.reason === 'no-folder' || guard.reason === 'untrusted') view.canToggle = false;
    }
    if (!enabled || found === undefined) return { ...view, kind: 'off' };
    const read = fileLevel ? sources.files[level] : undefined;
    switch (found.state) {
      case 'enabled':
        return { ...view, kind: 'text' };
      case 'disabled':
        return { ...view, kind: 'off' };
      case 'untrusted':
        return { ...view, kind: 'untrusted', canToggle: false };
      case 'too-large':
        return {
          ...view,
          kind: 'too-large',
          bytes: read?.kind === 'too-large' ? read.size : (found.bytes ?? MAX_LEVEL_BYTES + 1),
        };
      case 'over-limit':
        return { ...view, kind: 'over-limit' };
      case 'unreadable':
        return {
          ...view,
          kind: 'unreadable',
          unreadable: read?.kind === 'unreadable' ? read.reason : undefined,
        };
      case 'empty':
        if (!fileLevel) return { ...view, kind: 'no-text' };
        return { ...view, kind: read?.kind === 'text' ? 'empty' : 'no-file' };
    }
  });
}

/**
 * The value to write to an enable setting so the level is `enabled`: nothing (the setting removed
 * from that layer) when the layers below already give that value, so `.vscode/settings.json` gets
 * no `true` that only repeats the default.
 */
export function enableValue(enabled: boolean, below: boolean): boolean | undefined {
  return enabled === below ? undefined : enabled;
}
