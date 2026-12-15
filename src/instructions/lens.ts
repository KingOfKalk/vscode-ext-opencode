// The CodeLens line on the first line of a client instruction level's editor (SPEC-CFG-03; #393,
// decision 4a of #19): "<Level> client instructions · On · Turn off", Reset and "A newer default is
// available" with Compare on the default, the token warning of a long level. Its commands check
// their arguments again (commands.ts): a CodeLens is no trusted source.
import { join } from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS, SETTINGS } from '../ids';
import type { Level } from './combined';
import { LONG_LEVEL_BYTES, newerDefault } from './edit';
import { ENABLED_SETTINGS, PROJECT_FILE, TEXT_SETTINGS } from './levels';
import { SETTING_SCHEME, settingFileOf } from './settingFiles';
import type { Settings } from './commands';
import { workspaceLevelPath } from './client';

const t = vscode.l10n.t;

export interface LensDeps {
  settings: Pick<Settings, 'text' | 'flag'>;
  /** The workspace storage; none in a window without a folder. */
  storage: string | undefined;
  /** The session root folder. */
  root(): string | undefined;
  trusted(): boolean;
  shipped(): Promise<string>;
}

/** The title of a level's editor. */
const levelTitle = (level: Level): string => {
  switch (level) {
    case 'default':
      return t('Default client instructions');
    case 'user':
      return t('User client instructions');
    case 'workspace':
      return t('Workspace client instructions');
    case 'project':
      return t('Project client instructions');
  }
};

/** A CodeLens that only shows text. */
const note = (range: vscode.Range, title: string): vscode.CodeLens =>
  new vscode.CodeLens(range, { title, command: '' });

/** "Show combined" (SPEC-CFG-06, #394): the combined client instructions, read-only. */
const showCombined = (range: vscode.Range): vscode.CodeLens =>
  new vscode.CodeLens(range, {
    title: t('Show combined'),
    command: COMMANDS.instructionsShowCombined,
    arguments: [],
    tooltip: t('Open what the agent gets from all four levels together (read-only).'),
  });

const action = (
  range: vscode.Range,
  title: string,
  command: string,
  args: unknown[] = [],
  tooltip?: string,
): vscode.CodeLens =>
  new vscode.CodeLens(range, {
    title,
    command,
    arguments: args,
    ...(tooltip === undefined ? {} : { tooltip }),
  });

/**
 * Turn off or Turn on; for the workspace and project levels also where the switch is saved: the
 * workspace settings, which in a folder are `.vscode/settings.json`, in the repository.
 */
export function toggleText(level: Level, enabled: boolean): string {
  if (level === 'default' || level === 'user') return enabled ? t('Turn off') : t('Turn on');
  return enabled
    ? t('Turn off: saved in the workspace settings (.vscode/settings.json)')
    : t('Turn on: saved in the workspace settings (.vscode/settings.json)');
}

export class InstructionLenses implements vscode.CodeLensProvider, vscode.Disposable {
  /** The editors it serves: the virtual files and the Markdown files the levels live in. */
  static readonly selector: vscode.DocumentSelector = [
    { scheme: SETTING_SCHEME },
    { scheme: 'file', pattern: '**/{workspace.md,vscode-instructions.md}' },
  ];

  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;

  constructor(private readonly deps: LensDeps) {}

  /** Settings or trust changed: the lines are drawn again. */
  refresh(): void {
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }

  /** The level a document holds, or `shipped` for the shipped default; undefined for another. */
  levelOf(uri: vscode.Uri): Level | 'shipped' | undefined {
    const file = settingFileOf(uri);
    if (file !== undefined) return file;
    if (uri.scheme !== 'file') return undefined;
    if (uri.fsPath === workspaceLevelPath(this.deps.storage)) return 'workspace';
    const root = this.deps.root();
    if (root !== undefined && uri.fsPath === join(root, PROJECT_FILE)) return 'project';
    return undefined;
  }

  async provideCodeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    const level = this.levelOf(document.uri);
    if (level === undefined) return [];
    const range = new vscode.Range(0, 0, 0, 0);
    if (level === 'shipped') {
      return [
        note(range, t('The shipped default client instructions (read-only)')),
        showCombined(range),
      ];
    }
    const { settings } = this.deps;
    const title = levelTitle(level);
    if (level === 'project' && !this.deps.trusted()) {
      return [
        note(range, `${title} · ${t('Not used: the workspace is not trusted')}`),
        showCombined(range),
      ];
    }
    const enabled = settings.flag(ENABLED_SETTINGS[level]);
    const lenses = [
      note(range, `${title} · ${enabled ? t('On') : t('Off')}`),
      action(
        range,
        enabled ? t('Turn off') : t('Turn on'),
        COMMANDS.instructionsSetEnabled,
        [level, !enabled],
        toggleText(level, enabled),
      ),
      showCombined(range),
    ];
    if (level === 'default') {
      const override = settings.text(TEXT_SETTINGS.defaultOverride);
      if (override.trim() === '') {
        lenses.push(note(range, t('The shipped default: saving a change makes it your own.')));
      } else {
        lenses.push(action(range, t('Reset'), COMMANDS.instructionsReset));
        const base = settings.text(SETTINGS.instructionsDefaultOverrideBase);
        if (newerDefault(override, base, await this.deps.shipped())) {
          lenses.push(
            note(range, `$(info) ${t('A newer default is available')}`),
            action(range, t('Compare'), COMMANDS.instructionsCompareDefault),
            action(
              range,
              t('Dismiss notice'),
              COMMANDS.instructionsDismissNewerDefault,
              [],
              t('Hide this notice until the shipped default changes again.'),
            ),
          );
        }
      }
    }
    if (Buffer.byteLength(document.getText(), 'utf8') >= LONG_LEVEL_BYTES) {
      lenses.push(
        note(range, `$(warning) ${t('Long instructions cost tokens in every request.')}`),
      );
    }
    return lenses;
  }
}
