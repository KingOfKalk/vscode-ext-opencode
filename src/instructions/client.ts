// The VS Code side of the client instructions (SPEC-CFG-03, SPEC-CFG-04, FR-CFG-14, FR-CFG-16):
// reads the levels from the settings, the storage and the session root folder, and keeps the
// combined file up to date. The logic is in the modules next to this one.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { Logger } from '../log/logger';
import { KNOWN_CAPABILITIES, TODO_CAPABILITY } from './capabilities';
import { combinedText, defaultBody, type Level, LEVELS } from './combined';
import {
  describeLevels,
  ENABLED_SETTINGS,
  type FileRead,
  PROJECT_FILE,
  readLevels,
  TEXT_SETTINGS,
  WORKSPACE_FILE,
} from './levels';
import { InstructionsWriter } from './writer';

const t = vscode.l10n.t;

/** The settings of the client instructions: a change of any of them rewrites the file. */
const WATCHED = [...Object.values(ENABLED_SETTINGS), ...Object.values(TEXT_SETTINGS)];

/** Where the shipped default is in the extension (esbuild.mjs copies it there). */
export const SHIPPED_DEFAULT = ['dist', 'instructions', 'default.md'] as const;

/**
 * The combined file (SPEC-CFG-04): `<storageUri>/instructions/combined.md`, in a window without a
 * folder `<globalStorageUri>/instructions/no-workspace-combined.md`.
 */
export function combinedPath(storage: string | undefined, globalStorage: string): string {
  return storage === undefined
    ? join(globalStorage, 'instructions', 'no-workspace-combined.md')
    : join(storage, 'instructions', 'combined.md');
}

/** The workspace level's file; none in a window without a folder. */
export function workspaceLevelPath(storage: string | undefined): string | undefined {
  return storage === undefined ? undefined : join(storage, 'instructions', WORKSPACE_FILE);
}

export interface ClientInstructionsDeps {
  context: Pick<vscode.ExtensionContext, 'storageUri' | 'globalStorageUri' | 'extensionUri'>;
  /** The session root folder, if the window has a folder on disk (SPEC-INST-12). */
  root(): string | undefined;
  logger: Logger;
  delayMs?: number;
}

export class ClientInstructions implements vscode.Disposable {
  readonly writer: InstructionsWriter;
  /** Capabilities that are off at run time (F15): `todo` while the todo tool is off. */
  private off = new Set<string>();
  private shipped: Promise<string> | undefined;
  /** The file levels already warned about as too large, until they are not any more. */
  private readonly warnedLarge = new Set<Level>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly deps: ClientInstructionsDeps) {
    const { context } = deps;
    this.writer = new InstructionsWriter({
      path: combinedPath(context.storageUri?.fsPath, context.globalStorageUri.fsPath),
      compute: () => this.compute(),
      log: deps.logger,
      failed: (detail) => {
        void vscode.window.showWarningMessage(
          t('Client instructions could not be written: {0}', detail),
        );
      },
      ...(deps.delayMs === undefined ? {} : { delayMs: deps.delayMs }),
    });
    const workspaceFile = workspaceLevelPath(context.storageUri?.fsPath);
    const trigger = () => this.writer.trigger();
    // FR-CFG-14: a Git checkout changes the project file without a save in VS Code.
    const watcher = vscode.workspace.createFileSystemWatcher(`**/${PROJECT_FILE}`);
    this.disposables.push(
      this.writer,
      watcher,
      watcher.onDidCreate(trigger),
      watcher.onDidChange(trigger),
      watcher.onDidDelete(trigger),
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (document.uri.scheme === 'file' && document.uri.fsPath === workspaceFile) trigger();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (WATCHED.some((key) => event.affectsConfiguration(key))) trigger();
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(trigger),
      vscode.workspace.onDidChangeWorkspaceFolders(trigger),
    );
  }

  /** The absolute path of the combined file, for `instructions` (SPEC-CFG-01). */
  get path(): string {
    return this.writer.path;
  }

  /**
   * Before the spawn (SPEC-CFG-04): writes the file now, with the todo tool `todo` on or off, and
   * resolves its path; undefined if the write failed (the instance then starts without it).
   */
  async prepare(todo: boolean): Promise<string | undefined> {
    this.off = todo ? new Set() : new Set([TODO_CAPABILITY]);
    const result = await this.writer.writeNow();
    return result.ok ? this.writer.path : undefined;
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
  }

  private shippedDefault(): Promise<string> {
    this.shipped ??= readFile(
      vscode.Uri.joinPath(this.deps.context.extensionUri, ...SHIPPED_DEFAULT).fsPath,
      'utf8',
    ).catch((error: unknown) => {
      this.deps.logger.warn(
        `The shipped default client instructions cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      );
      return '';
    });
    return this.shipped;
  }

  /** The text of the combined file now. Logs the level states, never a text. */
  private async compute(): Promise<string> {
    const config = vscode.workspace.getConfiguration();
    const enabled = Object.fromEntries(
      LEVELS.map((level) => [level, config.get<boolean>(ENABLED_SETTINGS[level], true) !== false]),
    ) as Record<Level, boolean>;
    const setting = (key: string) => {
      const value = config.get<unknown>(key, '');
      return typeof value === 'string' ? value : '';
    };
    const { context } = this.deps;
    const { levels, files } = await readLevels({
      enabled,
      shippedDefault: await this.shippedDefault(),
      defaultOverride: setting(TEXT_SETTINGS.defaultOverride),
      user: setting(TEXT_SETTINGS.user),
      workspaceFile: workspaceLevelPath(context.storageUri?.fsPath),
      root: this.deps.root(),
      trusted: vscode.workspace.isTrusted,
    });
    for (const level of levels) {
      if (level.level === 'default' && level.text !== undefined) {
        level.text = defaultBody(level.text, KNOWN_CAPABILITIES, this.off);
      }
    }
    this.report('workspace', files.workspace);
    this.report('project', files.project);
    this.deps.logger.debug(`Client instruction levels: ${describeLevels(levels)}`);
    return combinedText(levels);
  }

  /** A file level that is left out: logged; one above 1 MiB also shown once (F14). */
  private report(level: 'workspace' | 'project', read: FileRead | undefined): void {
    if (read?.kind !== 'too-large') this.warnedLarge.delete(level);
    if (read?.kind === 'unreadable') {
      this.deps.logger.warn(`The ${level} instructions are left out: ${read.reason}`);
    }
    if (read?.kind !== 'too-large') return;
    this.deps.logger.warn(
      `The ${level} instructions are left out: ${String(read.size)} bytes, more than 1 MiB`,
    );
    if (this.warnedLarge.has(level)) return;
    this.warnedLarge.add(level);
    void vscode.window.showWarningMessage(
      level === 'project'
        ? t('The project instructions are larger than 1 MB and are left out.')
        : t('The workspace instructions are larger than 1 MB and are left out.'),
    );
  }
}
