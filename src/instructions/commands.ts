// The commands that edit, turn on and off and reset the client instruction levels (SPEC-CFG-03,
// FR-CFG-07, FR-CFG-08, FR-CFG-16; #393, decision 4a of #19): a Quick Pick of the four levels with
// their state, opening a level in a normal editor tab with a CodeLens line on top (lens.ts). The
// user level and the default override open as virtual files that save into their settings
// (settingFiles.ts); the workspace and project levels are real files (edit.ts guards them).
//
// The commands are run from the Command Palette, the Sessions view's title menu, the session
// actions of a chat editor and the CodeLens: their arguments are checked, never trusted (an
// unknown level or a non-boolean does nothing and is logged at debug). The combined file follows
// from the settings' change events and the file watchers of client.ts; nothing here triggers it.
// Logs name levels, sizes and reasons, never instruction text.
import * as vscode from 'vscode';
import { COMMANDS, SETTINGS } from '../ids';
import type { Logger } from '../log/logger';
import { plural } from '../plural';
import { pickText } from '../ui/safeText';
import type { ClientInstructions } from './client';
import type { Level } from './combined';
import {
  createProjectFile,
  createWorkspaceFile,
  enableValue,
  FIRST_LINE_LENGTH,
  type Guard,
  guardProject,
  guardWorkspace,
  isLevel,
  type LevelView,
  levelViews,
  LONG_LEVEL_BYTES,
  type Refusal,
  sha256,
} from './edit';
import { InstructionLenses, toggleText } from './lens';
import { ENABLED_SETTINGS, TEXT_SETTINGS } from './levels';
import { SETTING_SCHEME, SettingFiles, type SettingStore, settingUri } from './settingFiles';

const t = vscode.l10n.t;

/** The settings the editors and the CodeLens show: a change refreshes them. */
const WATCHED = [
  ...Object.values(ENABLED_SETTINGS),
  ...Object.values(TEXT_SETTINGS),
  SETTINGS.instructionsDefaultOverrideBase,
];

/** Where an enable setting is written: the user settings, or those of the workspace. */
export type SettingTarget = 'global' | 'workspace';

/** The settings the commands read and write. */
export interface Settings extends SettingStore {
  /** An enable setting as it applies now (on unless set to `false`). */
  flag(key: string): boolean;
  /** An enable setting as it would apply without the layer `target`: what a removal gives. */
  below(key: string, target: SettingTarget): boolean;
  /** Writes an enable setting into `target`; undefined removes it there. */
  writeFlag(key: string, value: boolean | undefined, target: SettingTarget): Thenable<void>;
}

/** The settings of VS Code. */
export function vscodeSettings(): Settings {
  const config = () => vscode.workspace.getConfiguration();
  const targetOf = (target: SettingTarget) =>
    target === 'global' ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace;
  return {
    text: (key) => {
      const value = config().get<unknown>(key, '');
      return typeof value === 'string' ? value : '';
    },
    write: (key, value) => config().update(key, value, vscode.ConfigurationTarget.Global),
    flag: (key) => config().get<unknown>(key, true) !== false,
    below: (key, target) => {
      const values = config().inspect<unknown>(key);
      const fallback = values?.defaultValue !== false;
      if (target === 'global') return fallback;
      return values?.globalValue === undefined ? fallback : values.globalValue !== false;
    },
    writeFlag: (key, value, target) => config().update(key, value, targetOf(target)),
  };
}

export interface InstructionCommandDeps {
  instructions: Pick<ClientInstructions, 'sources' | 'shippedDefault' | 'root' | 'fittedLevels'>;
  /** The workspace storage (`context.storageUri`), undefined in a window without a folder. */
  storage: string | undefined;
  settings: Settings;
  logger: Logger;
  /** The workspace folders' names and paths, for the project level of a multi-root workspace. */
  folders(): readonly { name: string; fsPath: string }[];
  /** Opens a document in an editor tab (tests replace it). */
  open?(uri: vscode.Uri): Promise<void>;
}

/** The level a command acts on, of the levels that may be written now. */
const SETTING_TARGET: Readonly<Record<Level, SettingTarget>> = {
  default: 'global',
  user: 'global',
  workspace: 'workspace',
  project: 'workspace',
};

/** The name of a level in the Quick Pick. */
const levelName = (level: Level): string => {
  switch (level) {
    case 'default':
      return t('Default');
    case 'user':
      return t('User');
    case 'workspace':
      return t('Workspace');
    case 'project':
      return t('Project');
  }
};

/** The codicon of a level in the Quick Pick. */
const LEVEL_ICON: Readonly<Record<Level, string>> = {
  default: 'package',
  user: 'account',
  workspace: 'folder',
  project: 'repo',
};

/** Why a level cannot be edited, as the Quick Pick and a warning say it. */
export function refusalText(refusal: { reason: Refusal; detail?: string }): string {
  switch (refusal.reason) {
    case 'untrusted':
      return t('Not used: the workspace is not trusted');
    case 'no-folder':
      return t('Not available: no folder is open');
    case 'folder-link':
      return t('Cannot be edited here: .opencode is a symbolic link.');
    case 'folder-not-folder':
      return t('Cannot be edited here: .opencode is not a folder.');
    case 'file-link':
      return t('Cannot be edited here: the file is a symbolic link.');
    case 'not-file':
      return t('Cannot be edited here: it is not a regular file.');
    case 'hard-link':
      return t('Cannot be edited here: the file has another hard link.');
    case 'outside':
      return t('Cannot be edited here: its real path is outside the folder.');
    case 'error':
      return t('Cannot be edited here: {0}', refusal.detail ?? '');
  }
}

/** The state of a level, the description of its Quick Pick item. */
export function stateText(view: LevelView): string {
  switch (view.kind) {
    case 'text': {
      const lines = plural(
        view.lines,
        { one: t('On · {0} line', view.lines), other: t('On · {0} lines', view.lines) },
        vscode.env.language,
      );
      return view.overridden ? `${lines} · ${t('your own text')}` : lines;
    }
    case 'empty':
      return t('On · empty');
    case 'no-text':
      return t('On · no text yet');
    case 'no-file':
      return t('On · no file yet');
    case 'off':
      return t('Off');
    case 'untrusted':
      return t('Not used: the workspace is not trusted');
    case 'no-folder':
      return t('Not available: no folder is open');
    case 'too-large':
      return t('Too large: more than 128 KB, left out');
    case 'over-limit':
      return t('Left out: all levels together are larger than 512 KB');
    case 'unreadable':
      return t('Not used: the file cannot be read');
  }
}

/**
 * The second line of a level's Quick Pick item: why it cannot be edited, else the token warning
 * of a long level, else its first line, cut after `FIRST_LINE_LENGTH` characters (hidden
 * characters and codicons shown as text).
 */
export function detailText(view: LevelView): string | undefined {
  if (view.refusal && view.kind !== 'untrusted' && view.kind !== 'no-folder') {
    return `$(lock) ${refusalText(view.refusal)}`;
  }
  if (view.kind === 'text' && view.bytes >= LONG_LEVEL_BYTES) {
    return `$(warning) ${t('Long instructions cost tokens in every request.')}`;
  }
  if (view.kind !== 'text' || view.first === undefined) return undefined;
  return pickText(view.first, FIRST_LINE_LENGTH).text;
}

interface LevelButton extends vscode.QuickInputButton {
  action: 'toggle' | 'reset';
}

export interface LevelItem extends vscode.QuickPickItem {
  level: Level;
  view: LevelView;
  buttons: LevelButton[];
}

/** The last item of the Quick Pick (SPEC-CFG-06, #394): the combined text, read-only. */
export interface CombinedItem extends vscode.QuickPickItem {
  combined: true;
}

/** A level item of the Quick Pick (the others are the separator and "Show combined"). */
const isLevelItem = (item: vscode.QuickPickItem): item is LevelItem => 'level' in item;

/** The entry of the Quick Pick that opens the combined client instructions. */
export const combinedItem = (): CombinedItem => ({
  label: `$(preview) ${t('Show combined')}`,
  description: t('What the agent gets from all levels together (read-only)'),
  combined: true,
});

const toggleButton = (level: Level, enabled: boolean): LevelButton => ({
  action: 'toggle',
  iconPath: new vscode.ThemeIcon(enabled ? 'circle-slash' : 'check'),
  tooltip: toggleText(level, enabled),
});

const resetButton = (): LevelButton => ({
  action: 'reset',
  iconPath: new vscode.ThemeIcon('discard'),
  tooltip: t('Reset'),
});

export class InstructionCommands {
  readonly files: SettingFiles;
  readonly lenses: InstructionLenses;
  constructor(private readonly deps: InstructionCommandDeps) {
    this.files = new SettingFiles({
      settings: deps.settings,
      shipped: () => deps.instructions.shippedDefault(),
      logger: deps.logger,
    });
    this.lenses = new InstructionLenses({
      settings: deps.settings,
      storage: deps.storage,
      root: () => deps.instructions.root(),
      trusted: () => vscode.workspace.isTrusted,
      shipped: () => deps.instructions.shippedDefault(),
    });
  }

  /** The commands, the virtual files and the CodeLens, registered. */
  register(): vscode.Disposable[] {
    const { files, lenses } = this;
    return [
      files,
      lenses,
      vscode.workspace.registerFileSystemProvider(SETTING_SCHEME, files, { isCaseSensitive: true }),
      vscode.languages.registerCodeLensProvider(InstructionLenses.selector, lenses),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!WATCHED.some((key) => event.affectsConfiguration(key))) return;
        void files.refresh();
        lenses.refresh();
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => lenses.refresh()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => lenses.refresh()),
      vscode.commands.registerCommand(COMMANDS.instructionsEdit, (level?: unknown) =>
        this.edit(level),
      ),
      vscode.commands.registerCommand(
        COMMANDS.instructionsSetEnabled,
        (level?: unknown, enabled?: unknown) => this.setEnabled(level, enabled),
      ),
      vscode.commands.registerCommand(COMMANDS.instructionsReset, () => this.reset()),
      vscode.commands.registerCommand(COMMANDS.instructionsCompareDefault, () => this.compare()),
      vscode.commands.registerCommand(COMMANDS.instructionsDismissNewerDefault, () =>
        this.dismissNewer(),
      ),
    ];
  }

  /** `opencode.instructions.edit`: a level's editor, or the Quick Pick without an argument. */
  async edit(level?: unknown): Promise<void> {
    if (level === undefined) return this.showLevels();
    if (!isLevel(level)) {
      this.deps.logger.debug('Client instructions: Edit with an argument that is no level');
      return;
    }
    await this.openLevel(level);
  }

  /** What each level shows now. */
  async views(): Promise<LevelView[]> {
    const { instructions, storage, settings } = this.deps;
    const sources = await instructions.sources();
    // Levels that do not fit what OpenCode reads are left out, the same as in the combined file
    // (#427); the text shown is the level as read.
    const { read, levels: fitted } = await instructions.fittedLevels(sources);
    const levels = read.levels.map((level) => {
      const state = fitted.find((each) => each.level === level.level)?.state;
      return state === 'over-limit' ? { ...level, state } : level;
    });
    return levelViews({
      levels,
      files: read.files,
      enabled: sources.enabled,
      defaultOverride: settings.text(TEXT_SETTINGS.defaultOverride),
      storage: sources.workspaceFile !== undefined,
      root: sources.root !== undefined,
      trusted: sources.trusted,
      guards: {
        workspace: await guardWorkspace(storage),
        project: await guardProject(sources.root, sources.trusted),
      },
    });
  }

  /** The Quick Pick items of the levels. */
  async items(): Promise<LevelItem[]> {
    const folders = this.deps.folders();
    const root = this.deps.instructions.root();
    const folder = folders.length > 1 ? folders.find((each) => each.fsPath === root) : undefined;
    return (await this.views()).map((view) => {
      let description = stateText(view);
      // A multi-root workspace: the project level is that of the session root folder (the first).
      if (view.level === 'project' && folder !== undefined) {
        description += ` · ${t('in {0}', pickText(folder.name, FIRST_LINE_LENGTH).text)}`;
      }
      const buttons: LevelButton[] = [];
      if (view.canToggle) buttons.push(toggleButton(view.level, view.enabled));
      if (view.level === 'default' && view.overridden) buttons.push(resetButton());
      const detail = detailText(view);
      return {
        label: `$(${LEVEL_ICON[view.level]}) ${levelName(view.level)}`,
        description,
        detail,
        buttons,
        level: view.level,
        view,
      };
    });
  }

  /** The Quick Pick of the levels (decision 4a): Enter opens a level, the buttons switch it. */
  async showLevels(): Promise<void> {
    const pick = vscode.window.createQuickPick<vscode.QuickPickItem>();
    pick.title = t('Client Instructions');
    pick.placeholder = t('Select a level to edit its client instructions');
    pick.matchOnDescription = true;
    const refresh = async () => {
      pick.items = [
        ...(await this.items()),
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        combinedItem(),
      ];
    };
    pick.onDidTriggerItemButton(({ item, button }) => {
      void (async () => {
        if ((button as LevelButton).action === 'reset') {
          pick.hide();
          await this.reset();
          return;
        }
        if (!isLevelItem(item)) return;
        await this.setEnabled(item.level, !item.view.enabled);
        await refresh();
      })();
    });
    pick.onDidAccept(() => {
      const [item] = pick.selectedItems;
      if (item === undefined) return;
      if (!isLevelItem(item)) {
        if (!('combined' in item)) return;
        pick.hide();
        void vscode.commands.executeCommand(COMMANDS.instructionsShowCombined);
        return;
      }
      // A level that cannot be edited stays in the list: its line says why.
      if (item.view.refusal !== undefined) return;
      pick.hide();
      void this.openLevel(item.level);
    });
    pick.onDidHide(() => pick.dispose());
    await refresh();
    pick.show();
  }

  /**
   * Opens a level's editor. The default and the user level are virtual files of their settings;
   * the workspace file is created empty in the storage when missing; the project file is created
   * with its header only after a modal that names its path, and is checked again right before it
   * is created or opened.
   */
  async openLevel(level: Level): Promise<void> {
    const { logger } = this.deps;
    if (level === 'default' || level === 'user') {
      logger.info(`Client instructions: editing the ${level} level`);
      await this.open(settingUri(level));
      return;
    }
    if (level === 'workspace') {
      const guard = await createWorkspaceFile(this.deps.storage);
      if (this.refused(level, guard)) return;
      logger.info('Client instructions: editing the workspace level');
      await this.open(vscode.Uri.file(guard.path));
      return;
    }
    const root = this.deps.instructions.root();
    const guard = await guardProject(root, vscode.workspace.isTrusted);
    if (this.refused(level, guard) || root === undefined) return;
    let path = guard.path;
    if (!guard.exists) {
      const create = t('Create');
      const answer = await vscode.window.showInformationMessage(
        t('Create the project instructions file {0}?', guard.path),
        {
          modal: true,
          detail: t(
            'It is in the project folder, so it can be committed: everyone who opens the project in a trusted workspace gives the agent these instructions.',
          ),
        },
        create,
      );
      if (answer !== create) return;
      // The folders may have changed meanwhile: only the file the modal named is created.
      if (this.deps.instructions.root() !== root) {
        logger.info('Client instructions: the session root folder changed; nothing created');
        return;
      }
      const created = await createProjectFile(root, vscode.workspace.isTrusted);
      if (this.refused(level, created)) return;
      path = created.path;
      logger.info('Client instructions: the project file was created');
    } else {
      // Checked again right before the open.
      const again = await guardProject(root, vscode.workspace.isTrusted);
      if (this.refused(level, again)) return;
    }
    logger.info('Client instructions: editing the project level');
    await this.open(vscode.Uri.file(path));
  }

  /** `opencode.instructions.setEnabled`: writes the level's enable setting, checked first. */
  async setEnabled(level: unknown, enabled: unknown): Promise<void> {
    const { logger, settings } = this.deps;
    if (!isLevel(level) || typeof enabled !== 'boolean') {
      logger.debug(
        'Client instructions: Turn on or off with arguments that are no level and state',
      );
      return;
    }
    if (level === 'workspace' && this.deps.storage === undefined) {
      logger.debug('Client instructions: no workspace level in a window without a folder');
      return;
    }
    if (
      level === 'project' &&
      (this.deps.instructions.root() === undefined || !vscode.workspace.isTrusted)
    ) {
      logger.debug('Client instructions: no project level without a trusted folder');
      return;
    }
    const key = ENABLED_SETTINGS[level];
    const target = SETTING_TARGET[level];
    try {
      await settings.writeFlag(key, enableValue(enabled, settings.below(key, target)), target);
      logger.info(`Client instructions: the ${level} level turned ${enabled ? 'on' : 'off'}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn(`Client instructions: the ${level} level could not be switched: ${detail}`);
      void vscode.window.showWarningMessage(t('The setting could not be changed: {0}', detail));
    }
  }

  /** `opencode.instructions.reset` (SPEC-CFG-03 AC-2): the override removed after a modal. */
  async reset(): Promise<void> {
    const { settings, logger } = this.deps;
    if (settings.text(TEXT_SETTINGS.defaultOverride).trim() === '') {
      void vscode.window.showInformationMessage(
        t('The default client instructions have no changes of yours to reset.'),
      );
      return;
    }
    const reset = t('Reset');
    const answer = await vscode.window.showWarningMessage(
      t('Reset the default client instructions? Your changes to them are removed.'),
      { modal: true },
      reset,
    );
    if (answer !== reset) return;
    try {
      await settings.write(TEXT_SETTINGS.defaultOverride, undefined);
      await settings.write(SETTINGS.instructionsDefaultOverrideBase, undefined);
      logger.info('Client instructions: the default override was reset');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn(`Client instructions: the default override could not be reset: ${detail}`);
      void vscode.window.showWarningMessage(t('The setting could not be changed: {0}', detail));
    }
  }

  /** "Compare": the shipped default against the override, in a diff editor. */
  async compare(): Promise<void> {
    await vscode.commands.executeCommand(
      'vscode.diff',
      settingUri('shipped'),
      settingUri('default'),
      t('Shipped default ↔ Your default client instructions'),
    );
  }

  /** "Dismiss notice": the override counts as made from the shipped default of now. */
  async dismissNewer(): Promise<void> {
    const { settings, logger } = this.deps;
    if (settings.text(TEXT_SETTINGS.defaultOverride).trim() === '') return;
    const shipped = await this.deps.instructions.shippedDefault();
    await settings.write(SETTINGS.instructionsDefaultOverrideBase, sha256(shipped));
    logger.info('Client instructions: the notice of a newer default was dismissed');
  }

  /** Shows why a level cannot be edited; true if it cannot. */
  private refused(level: Level, guard: Guard): guard is Extract<Guard, { ok: false }> {
    if (guard.ok) return false;
    this.deps.logger.info(
      `Client instructions: the ${level} level cannot be edited: ${guard.reason}${guard.detail === undefined ? '' : ` (${guard.detail})`}`,
    );
    void vscode.window.showWarningMessage(refusalText(guard));
    return true;
  }

  private async open(uri: vscode.Uri): Promise<void> {
    try {
      if (this.deps.open) {
        await this.deps.open(uri);
        return;
      }
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document, { preview: false });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.deps.logger.warn(`Client instructions: the editor could not be opened: ${detail}`);
      void vscode.window.showWarningMessage(
        t('The client instructions could not be opened: {0}', detail),
      );
    }
  }
}

/** Registers the client instruction commands (#393); `InstructionCommands.register`. */
export function registerInstructionCommands(deps: InstructionCommandDeps): vscode.Disposable[] {
  return new InstructionCommands(deps).register();
}
