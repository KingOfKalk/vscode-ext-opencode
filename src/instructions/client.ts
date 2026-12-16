// The VS Code side of the client instructions (SPEC-CFG-03, SPEC-CFG-04, FR-CFG-14, FR-CFG-16):
// reads the levels from the settings, the storage and the session root folder, and keeps the
// combined file up to date. The logic is in the modules next to this one.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { Logger } from '../log/logger';
import { KNOWN_CAPABILITIES, TODO_CAPABILITY } from './capabilities';
import {
  defaultBody,
  fitLevels,
  type Level,
  LEVELS,
  type LevelState,
  type LevelText,
} from './combined';
import { TIMED_OUT } from '../instance/boundedRead';
import {
  describeLevels,
  ENABLED_SETTINGS,
  type FileRead,
  type LevelSources,
  PROJECT_FOLDER_GLOB,
  type ReadLevels,
  PROJECT_GLOB,
  readLevels,
  TEXT_SETTINGS,
  WORKSPACE_FILE,
} from './levels';
import { InstructionsWriter, type WriteResult } from './writer';

const t = vscode.l10n.t;

/** The settings of the client instructions: a change of any of them rewrites the file. */
const WATCHED = [...Object.values(ENABLED_SETTINGS), ...Object.values(TEXT_SETTINGS)];

/** Where the shipped default is in the extension (esbuild.mjs copies it there). */
export const SHIPPED_DEFAULT = ['dist', 'instructions', 'default.md'] as const;

/** How long a start waits for the combined file before it starts without it (SPEC-CFG-04). */
export const PREPARE_MS = 10_000;

/** A combined file above this size is logged as a warning: it may not fit a model's context (n7). */
export const LARGE_COMBINED_BYTES = 100 * 1024;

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

/** The states of the four levels (SPEC-CFG-06). */
export type LevelStates = Readonly<Record<Level, LevelState>>;

/**
 * What the combined view shows (SPEC-CFG-06): the combined file as it is on disk (`text`, the text
 * the last write left there, not a second computation) and the state of each level as that text
 * was made. `failed`: the last write failed, `text` and `states` are those of the write before.
 */
export interface InstructionsSnapshot {
  states: LevelStates;
  text: string;
  failed?: string;
}

/** No level read yet: what a snapshot says until a write succeeded. */
const UNKNOWN_STATES: LevelStates = {
  default: 'empty',
  user: 'empty',
  workspace: 'empty',
  project: 'empty',
};

/** The warning of a level above 128 KiB (F14, #427). */
function largeMessage(level: Level): string {
  switch (level) {
    case 'default':
      return t('The default instructions are larger than 128 KB and are left out.');
    case 'user':
      return t('The user instructions are larger than 128 KB and are left out.');
    case 'workspace':
      return t('The workspace instructions are larger than 128 KB and are left out.');
    case 'project':
      return t('The project instructions are larger than 128 KB and are left out.');
  }
}

const statesOf = (levels: readonly LevelText[]): LevelStates => {
  const states = { ...UNKNOWN_STATES } as Record<Level, LevelState>;
  for (const each of levels) states[each.level] = each.state;
  return states;
};

const sameSnapshot = (a: InstructionsSnapshot, b: InstructionsSnapshot): boolean =>
  a.text === b.text &&
  a.failed === b.failed &&
  LEVELS.every((level) => a.states[level] === b.states[level]);

export interface ClientInstructionsDeps {
  context: Pick<vscode.ExtensionContext, 'storageUri' | 'globalStorageUri' | 'extensionUri'>;
  /** The session root folder, if the window has a folder on disk (SPEC-INST-12). */
  root(): string | undefined;
  logger: Logger;
  delayMs?: number;
  /** For the tests: `PREPARE_MS` and the file read timeout (`READ_TIMEOUT_MS`). */
  prepareMs?: number;
  readTimeoutMs?: number;
}

export class ClientInstructions implements vscode.Disposable {
  readonly writer: InstructionsWriter;
  /** Capabilities that are off at run time (F15): `todo` while the todo tool is off. */
  private off = new Set<string>();
  private shipped: Promise<string> | undefined;
  /** The levels already warned about as too large, until they are not any more. */
  private readonly warnedLarge = new Set<Level>();
  /** Levels were already left out to stay within what OpenCode reads (#427), until none is. */
  private warnedOverLimit = false;
  /** The file levels already warned about as not read in time, until they are read again. */
  private readonly warnedSlowLevel = new Set<Level>();
  /** A start already went on without the file because the write took too long. */
  private warnedSlow = false;
  /** The levels of the last compute and the snapshot of the last write (SPEC-CFG-06). */
  private lastStates: LevelStates | undefined;
  private view: InstructionsSnapshot | undefined;
  private readonly changed = new vscode.EventEmitter<void>();
  /**
   * The combined view follows this (SPEC-CFG-06): fired after a write that changed the file or a
   * level state, never for the first one (nobody has read a snapshot before it).
   */
  readonly onDidChange = this.changed.event;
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
      settled: (result) => this.settled(result),
      ...(deps.delayMs === undefined ? {} : { delayMs: deps.delayMs }),
    });
    const workspaceFile = workspaceLevelPath(context.storageUri?.fsPath);
    const trigger = () => this.writer.trigger();
    // FR-CFG-14: a Git checkout changes the project file without a save in VS Code. A moved or
    // deleted `.opencode` folder sends no event for the file in it: the folder is watched too.
    const watcher = vscode.workspace.createFileSystemWatcher(PROJECT_GLOB);
    const folders = vscode.workspace.createFileSystemWatcher(PROJECT_FOLDER_GLOB);
    this.disposables.push(
      this.writer,
      this.changed,
      watcher,
      watcher.onDidCreate(trigger),
      watcher.onDidChange(trigger),
      watcher.onDidDelete(trigger),
      folders,
      folders.onDidCreate(trigger),
      folders.onDidDelete(trigger),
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

  /** The session root folder of the project level (SPEC-INST-12); none in a window without one. */
  root(): string | undefined {
    return this.deps.root();
  }

  /**
   * Before the spawn (SPEC-CFG-04): writes the file now, with the todo tool `todo` on or off, and
   * resolves its path; undefined if the write failed, took longer than `PREPARE_MS` (warned once,
   * as a failed write) or the start was aborted: the instance then starts without it.
   */
  async prepare(todo: boolean, signal?: AbortSignal): Promise<string | undefined> {
    this.off = todo ? new Set() : new Set([TODO_CAPABILITY]);
    if (signal?.aborted) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const late = new Promise<'timeout' | 'aborted'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.deps.prepareMs ?? PREPARE_MS);
      onAbort = () => resolve('aborted');
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const result = await Promise.race([this.writer.writeNow(), late]);
      if (result === 'aborted') return undefined;
      if (result === 'timeout') {
        this.deps.logger.warn('Client instructions not written in time; starting without them');
        this.warnSlow();
        return undefined;
      }
      return result.ok ? this.writer.path : undefined;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * The combined file and the state of each level for the combined view (SPEC-CFG-06). The text is
   * the one the writer left in the file (its result, not a second computation), so the view
   * equals the file byte for byte. Before any write it writes now.
   */
  async snapshot(): Promise<InstructionsSnapshot> {
    if (this.view === undefined) await this.writer.writeNow();
    return this.view ?? { states: this.lastStates ?? UNKNOWN_STATES, text: '' };
  }

  /** A write ended: the snapshot of the view, and a change event if it differs from the last. */
  private settled(result: WriteResult): void {
    const before = this.view;
    const next: InstructionsSnapshot = result.ok
      ? { states: this.lastStates ?? UNKNOWN_STATES, text: result.text }
      : {
          states: before?.states ?? this.lastStates ?? UNKNOWN_STATES,
          text: before?.text ?? '',
          failed: result.detail,
        };
    this.view = next;
    if (before !== undefined && !sameSnapshot(before, next)) this.changed.fire();
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
  }

  /** The shipped default text, read once; empty if it cannot be read (logged). */
  shippedDefault(): Promise<string> {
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

  /**
   * What the levels are read from now: the settings, the workspace file, the session root folder
   * and trust. The combined file and the commands that edit the levels (#393) read the same.
   */
  async sources(): Promise<LevelSources> {
    const config = vscode.workspace.getConfiguration();
    const enabled = Object.fromEntries(
      LEVELS.map((level) => [level, config.get<boolean>(ENABLED_SETTINGS[level], true) !== false]),
    ) as Record<Level, boolean>;
    const setting = (key: string) => {
      const value = config.get<unknown>(key, '');
      return typeof value === 'string' ? value : '';
    };
    const { context } = this.deps;
    return {
      enabled,
      shippedDefault: await this.shippedDefault(),
      defaultOverride: setting(TEXT_SETTINGS.defaultOverride),
      user: setting(TEXT_SETTINGS.user),
      workspaceFile: workspaceLevelPath(context.storageUri?.fsPath),
      root: this.deps.root(),
      trusted: vscode.workspace.isTrusted,
      readTimeoutMs: this.deps.readTimeoutMs,
    };
  }

  /**
   * The levels as the combined file takes them (#427): the default level's body with the
   * capabilities of the last start (`defaultBody`), then fitted to what OpenCode reads, so a level
   * that does not fit is `over-limit`. `read` keeps the levels as read, for what the commands show;
   * the Quick Pick and the file name the same levels as left out.
   */
  async fittedLevels(
    sources?: LevelSources,
  ): Promise<{ read: ReadLevels; levels: LevelText[]; text: string }> {
    const read = await readLevels(sources ?? (await this.sources()));
    const bodies = read.levels.map((level) =>
      level.level === 'default' && level.text !== undefined
        ? { ...level, text: defaultBody(level.text, KNOWN_CAPABILITIES, this.off) }
        : level,
    );
    return { read, ...fitLevels(bodies) };
  }

  /** The text of the combined file now. Logs the level states, never a text. */
  private async compute(): Promise<string> {
    const { read, levels, text } = await this.fittedLevels();
    this.lastStates = statesOf(levels);
    for (const level of levels) this.reportLarge(level);
    this.report('workspace', read.files.workspace);
    this.report('project', read.files.project);
    this.reportOverLimit(levels);
    this.deps.logger.debug(`Client instruction levels: ${describeLevels(levels)}`);
    const bytes = Buffer.byteLength(text);
    if (bytes > LARGE_COMBINED_BYTES) {
      this.deps.logger.warn(
        `The client instructions have ${String(bytes)} bytes: a model with a small context may not take them`,
      );
    }
    return text;
  }

  /** A file level that could not be read: logged; one whose read did not end in time also shown. */
  private report(level: 'workspace' | 'project', read: FileRead | undefined): void {
    const slow = read?.kind === 'unreadable' && read.reason === TIMED_OUT;
    if (!slow) this.warnedSlowLevel.delete(level);
    if (read?.kind === 'unreadable') {
      this.deps.logger.warn(`The ${level} instructions are left out: ${read.reason}`);
    }
    if (slow && !this.warnedSlowLevel.has(level)) {
      this.warnedSlowLevel.add(level);
      void vscode.window.showWarningMessage(
        level === 'project'
          ? t('The project instructions could not be read in time and are left out.')
          : t('The workspace instructions could not be read in time and are left out.'),
      );
    }
  }

  /**
   * A level above 128 KiB (F14, #427): logged, and shown once until it is not too large any more.
   * A setting level counts too (a text saved by an older version, or written by hand).
   */
  private reportLarge(level: LevelText): void {
    if (level.state !== 'too-large') {
      this.warnedLarge.delete(level.level);
      return;
    }
    this.deps.logger.warn(
      `The ${level.level} instructions are left out: ${String(level.bytes)} bytes, more than 128 KiB`,
    );
    if (this.warnedLarge.has(level.level)) return;
    this.warnedLarge.add(level.level);
    void vscode.window.showWarningMessage(largeMessage(level.level));
  }

  /** Levels left out so the file stays within what OpenCode reads (#427): logged, shown once. */
  private reportOverLimit(levels: readonly LevelText[]): void {
    const left = levels.filter((each) => each.state === 'over-limit').map((each) => each.level);
    if (left.length === 0) {
      this.warnedOverLimit = false;
      return;
    }
    this.deps.logger.warn(
      `The ${left.join(', ')} instructions are left out: all levels together are more than 512 KiB, which OpenCode does not read`,
    );
    if (this.warnedOverLimit) return;
    this.warnedOverLimit = true;
    void vscode.window.showWarningMessage(
      t(
        'The client instructions are larger than 512 KB together, more than OpenCode reads: some levels are left out. Show Combined Client Instructions names them.',
      ),
    );
  }

  /** A start went on without the combined file because its write took too long: shown once. */
  private warnSlow(): void {
    if (this.warnedSlow) return;
    this.warnedSlow = true;
    void vscode.window.showWarningMessage(
      t('Client instructions could not be written: {0}', TIMED_OUT),
    );
  }
}
