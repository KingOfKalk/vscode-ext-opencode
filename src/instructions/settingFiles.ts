// The user level and the default override as files in a normal editor tab (SPEC-CFG-03, decision 2a
// of #19): a `FileSystemProvider` of the scheme `opencode-instruction-settings` whose files are the
// application settings `opencode.instructions.user` and `opencode.instructions.defaultOverride`. A
// save writes the setting; the combined file follows from the setting's change event (client.ts),
// so this file adds no trigger of its own. A third, read-only file is the shipped default, the left
// side of "Compare".
//
// - `default-instructions.md` reads the override, or the shipped text while there is none: the
//   override is created from the shipped text on the first save that changes it (SPEC-CFG-03). A
//   save of the shipped text itself removes the override: the shipped default applies again. A save
//   of only white space is refused, as autosave makes it an ordinary moment while the text is
//   retyped; Reset and Turn off are the ways back. With a new override, the SHA-256 of the shipped
//   default it was made from goes into `opencode.instructions.defaultOverrideBase`, for "A newer
//   default is available".
// - A save above 128 KiB or not in UTF-8 is refused, as a level file above that size is left out
//   (F14) and other bytes would be corrupted in the setting.
// - Logs name the level and the size, never the text.
import * as vscode from 'vscode';
import type { Logger } from '../log/logger';
import { sha256 } from './edit';
import { MAX_LEVEL_BYTES, TEXT_SETTINGS } from './levels';
import { SETTINGS } from '../ids';

const t = vscode.l10n.t;

/** The scheme of the virtual files; not that of the combined view (#394). */
export const SETTING_SCHEME = 'opencode-instruction-settings';

/** The paths of the virtual files. */
export const SETTING_PATHS = {
  default: '/default-instructions.md',
  user: '/user-instructions.md',
  shipped: '/shipped-default-instructions.md',
} as const;

export type SettingFile = keyof typeof SETTING_PATHS;

/** The URI of a virtual file. */
export const settingUri = (file: SettingFile): vscode.Uri =>
  vscode.Uri.from({ scheme: SETTING_SCHEME, path: SETTING_PATHS[file] });

/** Which virtual file a URI is, if any. */
export function settingFileOf(uri: vscode.Uri): SettingFile | undefined {
  if (uri.scheme !== SETTING_SCHEME) return undefined;
  for (const [file, path] of Object.entries(SETTING_PATHS)) {
    if (uri.path === path) return file as SettingFile;
  }
  return undefined;
}

/** The settings the files read and write; application scope, so `global`. */
export interface SettingStore {
  /** A string setting; '' when it is not a string. */
  text(key: string): string;
  /** Writes a setting to the user settings; undefined removes it. */
  write(key: string, value: string | undefined): Thenable<void>;
}

export interface SettingFilesDeps {
  settings: SettingStore;
  /** The shipped default text. */
  shipped(): Promise<string>;
  logger: Logger;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export class SettingFiles implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;
  /** The modification time of each file: when its text last changed. */
  private readonly times = new Map<SettingFile, number>();
  /** The text each file last had, to tell a change of its setting from one that changes nothing. */
  private readonly texts = new Map<SettingFile, string>();
  private readonly start = Date.now();
  /** The saves running: their own setting changes are no news to the editor (`refresh`). */
  private writing = 0;

  constructor(private readonly deps: SettingFilesDeps) {}

  dispose(): void {
    this.emitter.dispose();
  }

  /** The text of a file now. */
  textOf(file: SettingFile): Promise<string> {
    const { settings } = this.deps;
    switch (file) {
      case 'user':
        return Promise.resolve(settings.text(TEXT_SETTINGS.user));
      case 'default': {
        const override = settings.text(TEXT_SETTINGS.defaultOverride);
        return override.trim() === '' ? this.deps.shipped() : Promise.resolve(override);
      }
      case 'shipped':
        return this.deps.shipped();
    }
  }

  /**
   * A setting under `opencode.instructions` changed (or the window learned of it): the files whose
   * text changed tell their editors, which read them again.
   */
  async refresh(): Promise<void> {
    // A save writes up to two settings; their events are its own, and `texts` already holds what
    // the file reads after it. A change from elsewhere in that time is found by the next event.
    if (this.writing > 0) return;
    const changed: vscode.FileChangeEvent[] = [];
    for (const file of ['default', 'user'] as const) {
      const text = await this.textOf(file);
      const known = this.texts.get(file);
      this.texts.set(file, text);
      if (known === undefined || known === text) continue;
      this.times.set(file, Date.now());
      changed.push({ type: vscode.FileChangeType.Changed, uri: settingUri(file) });
    }
    if (changed.length > 0) this.emitter.fire(changed);
  }

  watch(): vscode.Disposable {
    return { dispose: () => undefined };
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    if (uri.path === '/') {
      return { type: vscode.FileType.Directory, ctime: this.start, mtime: this.start, size: 0 };
    }
    const file = this.fileOf(uri);
    const text = await this.textOf(file);
    if (!this.texts.has(file)) this.texts.set(file, text);
    return {
      type: vscode.FileType.File,
      ctime: this.start,
      mtime: this.times.get(file) ?? this.start,
      size: encoder.encode(text).byteLength,
      ...(file === 'shipped' ? { permissions: vscode.FilePermission.Readonly } : {}),
    };
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const file = this.fileOf(uri);
    const text = await this.textOf(file);
    this.texts.set(file, text);
    return encoder.encode(text);
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const file = this.fileOf(uri);
    if (file === 'shipped') throw vscode.FileSystemError.NoPermissions(uri);
    if (content.byteLength > MAX_LEVEL_BYTES) {
      throw vscode.FileSystemError.NoPermissions(
        t('The client instructions are larger than 128 KB and were not saved.'),
      );
    }
    const text = decode(content);
    if (file === 'default' && text.trim() === '') {
      throw vscode.FileSystemError.NoPermissions(
        t(
          'The default client instructions are empty and were not saved. To use the shipped default, reset them; to leave them out, turn them off.',
        ),
      );
    }
    const { settings, logger } = this.deps;
    const shipped = file === 'default' ? await this.deps.shipped() : '';
    // What the file reads after the save: the change event of the setting then finds nothing new.
    const known = this.texts.get(file);
    const after = file === 'user' ? userText(text) : defaultText(text, shipped);
    this.texts.set(file, after);
    this.writing++;
    try {
      if (file === 'user') {
        await settings.write(TEXT_SETTINGS.user, after === '' ? undefined : after);
      } else {
        await this.writeDefault(after, shipped);
      }
    } catch (error) {
      if (known === undefined) this.texts.delete(file);
      else this.texts.set(file, known);
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn(`The ${file} client instructions could not be saved: ${detail}`);
      throw vscode.FileSystemError.Unavailable(
        t('The client instructions could not be saved in the settings: {0}', detail),
      );
    } finally {
      this.writing--;
    }
    logger.info(`The ${file} client instructions were saved (${String(content.byteLength)} bytes)`);
    this.times.set(file, Date.now());
    // The editor reads the file again when it now says something else than was saved (the user
    // level saved as only white space, or the default back to the shipped text).
    if (after !== text) this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  /**
   * The default: the shipped text removes the override (and its record); a new override records the
   * shipped default it was made from first; a changed one keeps that record.
   */
  private async writeDefault(after: string, shipped: string): Promise<void> {
    const { settings } = this.deps;
    if (after === shipped) {
      await settings.write(TEXT_SETTINGS.defaultOverride, undefined);
      await settings.write(SETTINGS.instructionsDefaultOverrideBase, undefined);
      return;
    }
    if (settings.text(TEXT_SETTINGS.defaultOverride).trim() === '') {
      await settings.write(SETTINGS.instructionsDefaultOverrideBase, sha256(shipped));
    }
    await settings.write(TEXT_SETTINGS.defaultOverride, after);
  }

  readDirectory(): [string, vscode.FileType][] {
    return [
      [SETTING_PATHS.default.slice(1), vscode.FileType.File],
      [SETTING_PATHS.user.slice(1), vscode.FileType.File],
      [SETTING_PATHS.shipped.slice(1), vscode.FileType.File],
    ];
  }

  createDirectory(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  delete(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  rename(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  private fileOf(uri: vscode.Uri): SettingFile {
    const file = settingFileOf(uri);
    if (file === undefined) throw vscode.FileSystemError.FileNotFound(uri);
    return file;
  }
}

/** The user level after a save of `text`: only white space removes it. */
const userText = (text: string): string => (text.trim() === '' ? '' : text);

/** Line ends as `\n`, for comparing a saved text with the shipped one. */
const lf = (text: string): string => text.replace(/\r\n?/g, '\n');

/**
 * The default after a save of `text` (not only white space, `writeFile`): the shipped text again for
 * the shipped text itself (with any line ends), else `text`, the override.
 */
const defaultText = (text: string, shipped: string): string =>
  lf(text) === lf(shipped) ? shipped : text;

/** The saved bytes as text; bytes that are no UTF-8 refuse the save instead of being replaced. */
function decode(content: Uint8Array): string {
  try {
    return decoder.decode(content);
  } catch {
    throw vscode.FileSystemError.NoPermissions(
      t('The client instructions must be saved as UTF-8 and were not saved.'),
    );
  }
}
