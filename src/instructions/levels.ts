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
//   of at most 128 KiB (F14, FR-CFG-16).
import { join, posix } from 'node:path';
import { type BoundedRead, readBounded } from '../instance/boundedRead';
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

/** The glob of the project file for a `FileSystemWatcher`: VS Code globs use `/` on every platform. */
export const PROJECT_GLOB = `**/${posix.join('.opencode', 'vscode-instructions.md')}`;

/** The glob of the `.opencode` folders: a folder moved or deleted sends no event for its files. */
export const PROJECT_FOLDER_GLOB = '**/.opencode';

/** The workspace level's file and the combined file, below the folder `instructions` of a storage. */
export const WORKSPACE_FILE = 'workspace.md';

/**
 * A level above this size is left out (F14): "larger than 128 KB". A file level is not read; a
 * setting level (the user level, the default override) is left out the same way, so a text saved
 * by an older version or written into settings.json by hand counts too. 128 KiB, so the three
 * levels at the limit with the shipped default stay below what OpenCode reads (owner decision of
 * 2026-12-16 on #427, `OPENCODE_MAX_BYTES` in combined.ts).
 */
export const MAX_LEVEL_BYTES = 128 * 1024;

/** What reading a level file gave (`readBounded`). */
export type FileRead = BoundedRead;

/**
 * Reads a level file of at most `MAX_LEVEL_BYTES`, as UTF-8, under the guards of `readBounded`: a
 * regular file only (a FIFO or a device is refused before it is opened), with `inside` its real
 * path inside that folder's real path (F14), checked again after the open; a read that takes longer
 * than `timeoutMs` is given up (`unreadable`, "timed out").
 */
export function readLevelFile(
  path: string,
  inside?: string,
  timeoutMs?: number,
): Promise<FileRead> {
  return readBounded(path, { max: MAX_LEVEL_BYTES, inside, timeoutMs });
}

/**
 * A level whose text came from a setting or the shipped file. Above `MAX_LEVEL_BYTES` (UTF-8 bytes,
 * not characters) it is left out, as a file of that size is.
 */
export function textLevel(level: Level, enabled: boolean, text: string): LevelText {
  if (!enabled) return { level, state: 'disabled' };
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_LEVEL_BYTES) return { level, state: 'too-large', bytes };
  return text.trim() === '' ? { level, state: 'empty' } : { level, state: 'enabled', text };
}

/** A level whose text came from a file (`readLevelFile`). */
export function fileLevel(level: Level, enabled: boolean, read: FileRead): LevelText {
  if (!enabled) return { level, state: 'disabled' };
  switch (read.kind) {
    case 'missing':
      return { level, state: 'empty' };
    case 'too-large':
      return { level, state: 'too-large', bytes: read.size };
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
  /** How long a file read may take (`READ_TIMEOUT_MS` by default). */
  readTimeoutMs?: number | undefined;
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
    files.workspace = await readLevelFile(sources.workspaceFile, undefined, sources.readTimeoutMs);
    levels.push(fileLevel('workspace', true, files.workspace));
  }
  if (!enabled.project) {
    levels.push({ level: 'project', state: 'disabled' });
  } else if (!sources.trusted) {
    levels.push({ level: 'project', state: 'untrusted' });
  } else if (sources.root === undefined) {
    levels.push({ level: 'project', state: 'empty' });
  } else {
    files.project = await readLevelFile(
      join(sources.root, PROJECT_FILE),
      sources.root,
      sources.readTimeoutMs,
    );
    levels.push(fileLevel('project', true, files.project));
  }
  return { levels, files };
}

/** The states of the levels for the log: names and states only, never a text. */
export function describeLevels(levels: readonly LevelText[]): string {
  return levels.map((each) => `${each.level} ${each.state}`).join(', ');
}
