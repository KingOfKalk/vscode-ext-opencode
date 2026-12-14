// The four client instruction levels (SPEC-CFG-03, decision 2a of #19), where each is kept and how
// its state is read. No VS Code API: the settings and the trust state come in as values, so the
// unit tests read real files in a temporary folder.
//
// - default: the shipped `dist/instructions/default.md`, or the user's override in the application
//   setting `opencode.instructions.defaultOverride` (edited by #393);
// - user: the application setting `opencode.instructions.user` (edited by #393), so it holds in
//   every workspace, across DevContainers and with Settings Sync (decision 2a);
// - workspace: `<storageUri>/instructions/workspace.md`, the workspace storage (not committed);
// - project: `.opencode/vscode-instructions.md` in the session root folder (committable), read only
//   in a trusted workspace, only when its real path is inside the folder and it is a regular file
//   of at most 1 MiB (F14, FR-CFG-16).
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { SETTINGS } from '../ids';
import type { Level, LevelText } from './combined';

/** The settings that turn a level on or off (SPEC-CFG-03); all default to on. */
export const ENABLED_SETTINGS: Readonly<Record<Level, string>> = {
  default: SETTINGS.instructionsDefaultEnabled,
  user: SETTINGS.instructionsUserEnabled,
  workspace: SETTINGS.instructionsWorkspaceEnabled,
  project: SETTINGS.instructionsProjectEnabled,
};

/** The application settings that hold the user level and the default override (decision 2a). */
export const TEXT_SETTINGS = {
  user: SETTINGS.instructionsUser,
  defaultOverride: SETTINGS.instructionsDefaultOverride,
} as const;

/** The project level's file, relative to the session root folder (SPEC-CFG-03). */
export const PROJECT_FILE = join('.opencode', 'vscode-instructions.md');

/** The workspace level's file and the combined file, below the folder `instructions` of a storage. */
export const WORKSPACE_FILE = 'workspace.md';

/** A level file above this size is left out (F14): "larger than 1 MB". */
export const MAX_LEVEL_BYTES = 1024 * 1024;

/** What reading a level file gave. */
export type FileRead =
  | { kind: 'text'; text: string }
  /** No file (or no storage): nothing to add. */
  | { kind: 'missing' }
  | { kind: 'too-large'; size: number }
  /** Not a regular file, not inside the folder, or an error while reading. */
  | { kind: 'unreadable'; reason: string };

/**
 * Reads a level file of at most `MAX_LEVEL_BYTES`, as UTF-8. With `inside`, the file's real path
 * (symbolic links resolved) must be inside that folder's real path (F14). The checks and the read
 * use one open file, so a file swapped in between is not read.
 */
export async function readLevelFile(path: string, inside?: string): Promise<FileRead> {
  let real: string;
  try {
    real = await realpath(path);
  } catch (error) {
    return codeOf(error) === 'ENOENT' || codeOf(error) === 'ENOTDIR'
      ? { kind: 'missing' }
      : { kind: 'unreadable', reason: reasonOf(error) };
  }
  if (inside !== undefined) {
    let root: string;
    try {
      root = await realpath(inside);
    } catch (error) {
      return { kind: 'unreadable', reason: reasonOf(error) };
    }
    const rel = relative(root, real);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      return { kind: 'unreadable', reason: 'outside the folder' };
    }
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(real, 'r');
    const info = await handle.stat();
    if (!info.isFile()) return { kind: 'unreadable', reason: 'not a regular file' };
    if (info.size > MAX_LEVEL_BYTES) return { kind: 'too-large', size: info.size };
    // One byte more than allowed: a file that grew since `stat` is still caught.
    const buffer = Buffer.alloc(MAX_LEVEL_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > MAX_LEVEL_BYTES) return { kind: 'too-large', size: length };
    }
    return { kind: 'text', text: buffer.subarray(0, length).toString('utf8') };
  } catch (error) {
    return { kind: 'unreadable', reason: reasonOf(error) };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

const codeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

const reasonOf = (error: unknown): string => {
  const code = codeOf(error);
  return typeof code === 'string' ? code : error instanceof Error ? error.message : String(error);
};

/** A level whose text came from a setting or the shipped file. */
export function textLevel(level: Level, enabled: boolean, text: string): LevelText {
  if (!enabled) return { level, state: 'disabled' };
  return text.trim() === '' ? { level, state: 'empty' } : { level, state: 'enabled', text };
}

/** A level whose text came from a file (`readLevelFile`). */
export function fileLevel(level: Level, enabled: boolean, read: FileRead): LevelText {
  if (!enabled) return { level, state: 'disabled' };
  switch (read.kind) {
    case 'missing':
      return { level, state: 'empty' };
    case 'too-large':
      return { level, state: 'too-large' };
    case 'unreadable':
      return { level, state: 'unreadable' };
    case 'text':
      return textLevel(level, true, read.text);
  }
}

/** What the levels are read from. */
export interface LevelSources {
  /** The value of each enable setting. */
  enabled: Readonly<Record<Level, boolean>>;
  /** The shipped default text. */
  shippedDefault: string;
  /** The default override setting; empty: none. */
  defaultOverride: string;
  /** The user level setting. */
  user: string;
  /** The workspace level's file; undefined in a window without a folder (no workspace storage). */
  workspaceFile: string | undefined;
  /** The session root folder; the project file is below it. Undefined: no folder, no project level. */
  root: string | undefined;
  /** `workspace.isTrusted` (FR-CFG-16). */
  trusted: boolean;
}

/** What a level file read gave, for the warnings of the caller. */
export interface ReadLevels {
  levels: LevelText[];
  /** The reads of the two file levels, when they were read. */
  files: Partial<Record<'workspace' | 'project', FileRead>>;
}

/**
 * Reads the four levels. The default level is the override if it has text, else the shipped text;
 * the capability tags are handled by the caller (`defaultBody`). A disabled level is not read; the
 * project level is not read in an untrusted workspace.
 */
export async function readLevels(sources: LevelSources): Promise<ReadLevels> {
  const { enabled } = sources;
  const files: ReadLevels['files'] = {};
  const defaultText =
    sources.defaultOverride.trim() === '' ? sources.shippedDefault : sources.defaultOverride;
  const levels: LevelText[] = [
    textLevel('default', enabled.default, defaultText),
    textLevel('user', enabled.user, sources.user),
  ];
  if (!enabled.workspace) {
    levels.push({ level: 'workspace', state: 'disabled' });
  } else if (sources.workspaceFile === undefined) {
    levels.push({ level: 'workspace', state: 'empty' });
  } else {
    files.workspace = await readLevelFile(sources.workspaceFile);
    levels.push(fileLevel('workspace', true, files.workspace));
  }
  if (!enabled.project) {
    levels.push({ level: 'project', state: 'disabled' });
  } else if (!sources.trusted) {
    levels.push({ level: 'project', state: 'untrusted' });
  } else if (sources.root === undefined) {
    levels.push({ level: 'project', state: 'empty' });
  } else {
    files.project = await readLevelFile(join(sources.root, PROJECT_FILE), sources.root);
    levels.push(fileLevel('project', true, files.project));
  }
  return { levels, files };
}

/** The states of the levels for the log: names and states only, never a text. */
export function describeLevels(levels: readonly LevelText[]): string {
  return levels.map((each) => `${each.level} ${each.state}`).join(', ');
}
