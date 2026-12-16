// The combined client instructions as a read-only document (SPEC-CFG-06, FR-CFG-17): the virtual
// document `opencode-instructions:/combined.md` with a header block (each level and its state, the
// size, what a change does) and, below a rule, exactly the text OpenCode reads.
//
// - The text below the rule is the text the writer left in the combined file (`snapshot()` of
//   `ClientInstructions`, the result of the write), never a second computation, so it equals the
//   file byte for byte (SPEC-CFG-06 AC-1). Nothing in here edits, normalises or cuts it.
// - It follows the writer: every write that changes the file or a level's state fires
//   `onDidChange`, and VS Code reads the document again. The scheme is a
//   `TextDocumentContentProvider`, so the document cannot be saved or edited.
// - A CodeLens on each level line runs Edit and Turn on/off of the levels commands (#393) by their
//   command IDs; the arguments are checked by those commands, not trusted here.
// Logs name nothing of a text.
import * as vscode from 'vscode';
import { COMMANDS } from '../ids';
import type { Logger } from '../log/logger';
import { plural } from '../plural';
import { type InstructionsSnapshot, LARGE_COMBINED_BYTES } from './client';
import { type Level, LEVELS, type LevelState } from './combined';
import { toggleText } from './lens';

const t = vscode.l10n.t;

/** The scheme of the document, and its URI (SPEC-CFG-06). */
export const COMBINED_SCHEME = 'opencode-instructions';
export const COMBINED_PATH = '/combined.md';

/**
 * The line between the header and the text OpenCode reads: the header holds no text of a level,
 * so the first one is the end of the header (`textBelowRule`).
 */
export const RULE = '\n---\n\n';

/** The first of the four level lines of the header; the others follow, in the order of `LEVELS`. */
export const FIRST_LEVEL_LINE = 4;

/** What the header says of a level state (a level that is not read says why). */
function stateText(state: LevelState): string {
  switch (state) {
    case 'enabled':
      return t('on');
    case 'disabled':
      return t('off');
    case 'empty':
      return t('on, no text');
    case 'untrusted':
      return t('on, left out (workspace not trusted)');
    case 'too-large':
      return t('on, left out (larger than 128 KB)');
    case 'over-limit':
      return t('on, left out (all levels together larger than 512 KB)');
    case 'unreadable':
      return t('on, left out (file cannot be read)');
  }
}

/** The name of a level. */
function levelName(level: Level): string {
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
}

/** The number of lines of a text: a last line without a line end counts; no text has none. */
export function linesOf(text: string): number {
  if (text === '') return 0;
  let count = 0;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count++;
  return text.endsWith('\n') ? count : count + 1;
}

/** A number with one decimal at most, in the display language. */
function number(value: number, language: string): string {
  try {
    return new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(value);
  } catch {
    return String(Math.round(value * 10) / 10);
  }
}

/** The size as bytes below 1 KB, then KB, then MB (1 KB = 1,024 bytes). */
export function sizeText(bytes: number, language: string): string {
  if (bytes < 1024) {
    return plural(
      bytes,
      { one: t('1 byte'), other: t('{0} bytes', number(bytes, language)) },
      language,
    );
  }
  if (bytes < 1024 * 1024) return t('{0} KB', number(bytes / 1024, language));
  return t('{0} MB', number(bytes / (1024 * 1024), language));
}

/** The header of the document: no text of a level, only names, states and numbers. */
function headerOf(snapshot: InstructionsSnapshot, language: string): string {
  const bytes = Buffer.byteLength(snapshot.text);
  const lines = linesOf(snapshot.text);
  const levels = LEVELS.map(
    (level) => `- ${levelName(level)}: ${stateText(snapshot.states[level])}`,
  );
  const size = t(
    'Size: {0}, {1}.',
    sizeText(bytes, language),
    plural(lines, { one: t('1 line'), other: t('{0} lines', number(lines, language)) }, language),
  );
  const large =
    bytes > LARGE_COMBINED_BYTES
      ? ` ${t('Above {0} KB: a model with a small context may not take it.', LARGE_COMBINED_BYTES / 1024)}`
      : '';
  const head = [
    `# ${t('Client instructions: what the agent reads')}`,
    '',
    t('Sessions get changes with their next message.'),
    '',
    ...levels,
    '',
    `${size}${large}`,
  ];
  if (snapshot.failed !== undefined) {
    // One line: a rule in the detail must not end the header early.
    head.push(
      '',
      t(
        'The file could not be written: {0}. The agent reads the text of the write before.',
        snapshot.failed.replace(/\s+/g, ' '),
      ),
    );
  }
  return `${head.join('\n')}\n`;
}

/** The document for a snapshot: the header, a rule, and the text OpenCode reads, unchanged. */
export function renderCombined(snapshot: InstructionsSnapshot, language: string): string {
  return `${headerOf(snapshot, language)}${RULE}${snapshot.text}`;
}

/** The text below the rule of a document made by `renderCombined`: what OpenCode reads. */
export function textBelowRule(document: string): string {
  const at = document.indexOf(RULE);
  return at === -1 ? '' : document.slice(at + RULE.length);
}

/** Where the view gets the snapshot and its changes: `ClientInstructions`. */
export interface CombinedSource {
  snapshot(): Promise<InstructionsSnapshot>;
  onDidChange: vscode.Event<void>;
}

export interface CombinedViewDeps {
  source: CombinedSource;
  /** The display language (`env.language`). */
  language(): string;
  logger: Pick<Logger, 'debug'>;
}

/** The URI of the document. */
export const combinedUri = (): vscode.Uri =>
  vscode.Uri.from({ scheme: COMBINED_SCHEME, path: COMBINED_PATH });

export class CombinedView
  implements vscode.TextDocumentContentProvider, vscode.CodeLensProvider, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  private readonly lensesChanged = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  readonly onDidChangeCodeLenses = this.lensesChanged.event;
  private readonly subscription: vscode.Disposable;
  /** The states the last document showed: the lens says Turn on or Turn off by them. */
  private states: InstructionsSnapshot['states'] | undefined;

  constructor(private readonly deps: CombinedViewDeps) {
    this.subscription = deps.source.onDidChange(() => {
      deps.logger.debug('Combined client instructions changed');
      this.changed.fire(combinedUri());
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    if (uri.scheme !== COMBINED_SCHEME) return '';
    const snapshot = await this.deps.source.snapshot();
    const before = this.states;
    this.states = snapshot.states;
    if (before === undefined || LEVELS.some((level) => before[level] !== snapshot.states[level])) {
      this.lensesChanged.fire();
    }
    return renderCombined(snapshot, this.deps.language());
  }

  /** Edit and Turn on/off on each level line (the lines are fixed: `FIRST_LEVEL_LINE`). */
  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (document.uri.scheme !== COMBINED_SCHEME || this.states === undefined) return [];
    return LEVELS.flatMap((level, index) => {
      const line = FIRST_LEVEL_LINE + index;
      const range = new vscode.Range(line, 0, line, 0);
      const on = this.states?.[level] !== 'disabled';
      return [
        new vscode.CodeLens(range, {
          title: t('Edit'),
          command: COMMANDS.instructionsEdit,
          arguments: [level],
        }),
        new vscode.CodeLens(range, {
          title: on ? t('Turn off') : t('Turn on'),
          command: COMMANDS.instructionsSetEnabled,
          arguments: [level, !on],
          tooltip: toggleText(level, on),
        }),
      ];
    });
  }

  dispose(): void {
    this.subscription.dispose();
    this.changed.dispose();
    this.lensesChanged.dispose();
  }
}

/** Registers the document, its CodeLens and `opencode.instructions.showCombined`. */
export function registerCombinedView(deps: CombinedViewDeps): vscode.Disposable[] {
  const view = new CombinedView(deps);
  return [
    view,
    vscode.workspace.registerTextDocumentContentProvider(COMBINED_SCHEME, view),
    vscode.languages.registerCodeLensProvider({ scheme: COMBINED_SCHEME }, view),
    vscode.commands.registerCommand(COMMANDS.instructionsShowCombined, async () => {
      try {
        const document = await vscode.workspace.openTextDocument(combinedUri());
        await vscode.window.showTextDocument(document, { preview: true });
      } catch (error) {
        deps.logger.debug(
          `The combined client instructions did not open: ${error instanceof Error ? error.message : String(error)}`,
        );
        void vscode.window.showWarningMessage(t('The combined client instructions did not open.'));
      }
    }),
  ];
}
