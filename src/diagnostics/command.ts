// "OpenCode: Collect Bug Report" (NFR-REL-06, SPEC-PLAT-04; decision 6 (a) of #20): the report of
// report.ts opens as an untitled Markdown document for the user to read and edit; Copy puts the
// document's text on the clipboard, Open Issue Page copies it too and opens the repository's issue
// form in the browser. The extension sends nothing itself. The log names sizes and counts only.
import { realpath } from 'node:fs/promises';
import { homedir, release } from 'node:os';
import * as vscode from 'vscode';
import { COMMANDS, SETTINGS } from '../ids';
import type { CheckedBinary } from '../instance/binary';
import type { InstanceFailure, InstanceState } from '../instance/manager';
import { TESTED_RANGE } from '../instance/opencodeVersion';
import type { ExitInfo, RunningInstance } from '../instance/process';
import type { Logger } from '../log/logger';
import type { LogRing } from '../log/ring';
import type { PermissionRequest } from '../store/model';
import { type PathRoot, pathShortener } from './paths';
import { buildReport, type ReportFacts, type ReportSection } from './report';
import { type BinaryResolved, type SettingSchema, settingLines } from './settings';

const t = vscode.l10n.t;

/** GitHub takes at most this many characters in an issue's text. */
export const ISSUE_MAX_CHARS = 65_536;
/** Workspace folders beyond the first that get a name of their own (`<folder 2>`, ...). */
const MAX_FOLDER_ROOTS = 50;

/** What the report reads of the instance manager. */
export interface ManagerFacts {
  readonly state: InstanceState;
  readonly failure: InstanceFailure | undefined;
  readonly instance: RunningInstance | undefined;
  readonly checkedBinary: CheckedBinary | undefined;
  onDidChangeState(listener: (change: { state: InstanceState }) => void): { dispose(): void };
}

/** What the report reads of the session store: counts only. */
export interface StoreFacts {
  rootSessions(): readonly unknown[];
  sessions(): readonly unknown[];
  workingSessions(): readonly string[];
  waitingSessions(): readonly string[];
  permissions(): readonly PermissionRequest[];
  readonly held: ((request: PermissionRequest) => boolean) | undefined;
}

export interface BugReportDeps {
  manager: ManagerFacts;
  connection: { readonly status: { readonly state: string } };
  providers: { readonly state: string };
  store: StoreFacts;
  logger: Logger;
  rings: { readonly extension: LogRing; readonly server: LogRing };
  /** `vscode.LogLevel` of "OpenCode", and of "OpenCode Server" once it exists. */
  logLevel: () => number;
  serverLogLevel: () => number | undefined;
  /** The session root folder (SPEC-INST-12). */
  rootFolder: () => string;
  extension: { version: string; commit: string | undefined; dev: boolean; packageJSON: unknown };
  storage: { workspace: string | undefined; global: string };
  /**
   * More sections of the report: the MCP servers come here with the Status view (#428). Each line
   * is a name and a state, never a config value.
   */
  sections?: () => readonly ReportSection[] | Promise<readonly ReportSection[]>;
}

/** The issue form of the repository of package.json: `<repo>/issues/new?template=bug.yml`. */
export function issueFormUrl(packageJSON: unknown): string | undefined {
  const repository = (packageJSON as { repository?: { url?: unknown } } | undefined)?.repository;
  const url = typeof repository?.url === 'string' ? repository.url : undefined;
  const match =
    url === undefined ? null : /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url);
  return match ? `${match[1] ?? ''}/issues/new?template=bug.yml` : undefined;
}

/** The kind of a failure and its numbers; never its detail, output, stderr, path or URL. */
export function describeFailure(failure: InstanceFailure | undefined): string | undefined {
  if (!failure) return undefined;
  switch (failure.kind) {
    case 'crashed':
      return `crashed (code ${String(failure.exit.code ?? 'none')}, signal ${failure.exit.signal ?? 'none'})`;
    case 'exitedEarly':
      return `exitedEarly (code ${String(failure.code ?? 'none')}, signal ${failure.signal ?? 'none'})`;
    case 'tooOld':
      return `tooOld (${failure.version}, minimum ${failure.minimum})`;
    case 'pathTooLong':
      return `pathTooLong (${String(failure.length)} of ${String(failure.limit)} characters)`;
    default:
      return failure.kind;
  }
}

/** Whether the binary was found: a passed check, or a failed one past the lookup. */
export function binaryResolved(
  manager: Pick<ManagerFacts, 'checkedBinary' | 'failure'>,
): BinaryResolved {
  if (manager.checkedBinary) return 'yes';
  const kind = manager.failure?.kind;
  if (kind === 'notFound') return 'no';
  if (
    kind === 'unsafePath' ||
    kind === 'versionFailed' ||
    kind === 'versionTimeout' ||
    kind === 'versionUnreadable' ||
    kind === 'tooOld'
  ) {
    return 'yes';
  }
  return 'not checked yet';
}

/** The last exit of a process of this window, recorded from activation on. */
export class ExitRecorder {
  last: ExitInfo | undefined;
  private watched: RunningInstance | undefined;
  private readonly subscription: { dispose(): void };

  constructor(manager: ManagerFacts) {
    const watch = () => {
      const instance = manager.instance;
      if (!instance || instance === this.watched) return;
      this.watched = instance;
      void instance.exited.then((exit) => {
        this.last = exit;
      });
    };
    this.subscription = manager.onDidChangeState(watch);
    watch();
  }

  dispose(): void {
    this.subscription.dispose();
  }
}

/** The paths the report shortens; with the real path of each where it differs (a link). */
async function pathRoots(deps: BugReportDeps): Promise<PathRoot[]> {
  const home = homedir();
  const root = deps.rootFolder();
  const roots: PathRoot[] = [{ path: home, label: '~' }];
  if (deps.storage.workspace !== undefined) {
    roots.push({ path: deps.storage.workspace, label: '<storage>' });
  }
  roots.push({ path: deps.storage.global, label: '<global-storage>' });
  if (root !== home) roots.push({ path: root, label: '<workspace>' });
  const others = (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file' && folder.uri.fsPath !== root)
    .slice(0, MAX_FOLDER_ROOTS);
  others.forEach((folder, index) => {
    roots.push({ path: folder.uri.fsPath, label: `<folder ${String(index + 2)}>` });
  });
  const real = await Promise.all(
    roots.map(async (each) => {
      const resolved = await realpath(each.path).catch(() => each.path);
      return resolved === each.path ? undefined : { path: resolved, label: each.label };
    }),
  );
  return [...roots, ...real.filter((each): each is PathRoot => each !== undefined)];
}

/** The facts of the report, as they are now. */
export async function collectFacts(deps: BugReportDeps, exits: ExitRecorder): Promise<ReportFacts> {
  const { manager, store } = deps;
  const config = vscode.workspace.getConfiguration();
  const contributes = (
    deps.extension.packageJSON as {
      contributes?: { configuration?: { properties?: Record<string, SettingSchema> } };
    }
  ).contributes;
  const held = store.held;
  const roots = store.rootSessions().length;
  return {
    extension: {
      version: deps.extension.version,
      commit: deps.extension.commit,
      dev: deps.extension.dev,
    },
    opencode: {
      info: manager.instance?.version,
      binary: manager.checkedBinary && {
        version: manager.checkedBinary.version,
        verdict: manager.checkedBinary.verdict,
      },
      testedRange: TESTED_RANGE,
    },
    vscode: { version: vscode.version, appName: vscode.env.appName },
    environment: {
      remoteName: vscode.env.remoteName,
      uiKind: vscode.env.uiKind,
      appHost: vscode.env.appHost,
      platform: process.platform,
      release: release(),
      arch: process.arch,
      folders: vscode.workspace.workspaceFolders?.length ?? 0,
      trusted: vscode.workspace.isTrusted,
      language: vscode.env.language,
      logLevel: deps.logLevel(),
      serverLogLevel: deps.serverLogLevel(),
    },
    settings: settingLines({
      schema: contributes?.configuration?.properties ?? {},
      inspect: (key) => config.inspect(key),
      binaryPathKey: SETTINGS.binaryPath,
      binaryResolved: binaryResolved(manager),
    }),
    state: {
      instance: manager.state,
      failure: describeFailure(manager.failure),
      lastExit: exits.last,
      connection: deps.connection.status.state,
      providers: deps.providers.state,
      sessions: {
        main: roots,
        subagents: store.sessions().length - roots,
        running: store.workingSessions().length,
        waiting: store.waitingSessions().length,
        heldChanges: held === undefined ? 0 : store.permissions().filter(held).length,
      },
    },
    sections: (await deps.sections?.()) ?? [],
    logs: {
      extension: { lines: deps.rings.extension.lines(), dropped: deps.rings.extension.dropped },
      server: { lines: deps.rings.server.lines(), dropped: deps.rings.server.dropped },
    },
  };
}

/** The report, shortened and redacted, with the review line in the display language. */
export async function collectReport(deps: BugReportDeps, exits: ExitRecorder): Promise<string> {
  const facts = await collectFacts(deps, exits);
  const report = buildReport(facts, {
    reviewLine: t('Review this before you share it. It has no prompts, answers or file contents.'),
    shorten: pathShortener(await pathRoots(deps)),
    redact: (text) => deps.logger.redact(text),
  });
  deps.logger.info(
    `Collected a bug report: ${String(report.bytes)} bytes, ` +
      `${String(facts.logs.extension.lines.length)} + ${String(facts.logs.server.lines.length)} log lines`,
  );
  return report.text;
}

/** Registers `opencode.bugReport.collect` and starts recording the exits of the instance. */
export function registerBugReport(deps: BugReportDeps): vscode.Disposable[] {
  const exits = new ExitRecorder(deps.manager);
  return [
    exits,
    vscode.commands.registerCommand(COMMANDS.bugReportCollect, () => collectAndShow(deps, exits)),
  ];
}

async function collectAndShow(deps: BugReportDeps, exits: ExitRecorder): Promise<void> {
  let document: vscode.TextDocument;
  try {
    const report = await collectReport(deps, exits);
    document = await vscode.workspace.openTextDocument({ language: 'markdown', content: report });
    await vscode.window.showTextDocument(document, { preview: false });
  } catch (error) {
    deps.logger.error('Could not collect the bug report', error);
    void vscode.window.showErrorMessage(t('The bug report could not be collected.'));
    return;
  }
  // What the editor holds now, with the user's edits. Once it is closed (closed without saving, or
  // saved under a name, which closes the untitled document) the edits are out of reach: nothing is
  // copied, never the text as collected, which may hold what the user took out.
  const text = (): string | undefined => {
    if (!document.isClosed) return document.getText();
    void vscode.window.showWarningMessage(
      t('The report editor was closed. Collect the report again.'),
    );
    return undefined;
  };
  const url = issueFormUrl(deps.extension.packageJSON);
  const copy = t('Copy');
  const open = t('Open Issue Page');
  const actions = url === undefined ? [copy] : [copy, open];
  let picked = await vscode.window.showInformationMessage(
    t('Review the bug report in the editor, then copy it or open the issue page.'),
    ...actions,
  );
  if (picked === copy) {
    const edited = text();
    if (edited === undefined || !(await toClipboard(edited, deps.logger))) return;
    if (url === undefined) return;
    picked = await vscode.window.showInformationMessage(
      t('The bug report is on the clipboard.'),
      open,
    );
  }
  if (picked !== open || url === undefined) return;
  const copied = text();
  if (copied === undefined || !(await toClipboard(copied, deps.logger))) return;
  await vscode.env.openExternal(vscode.Uri.parse(url));
  void vscode.window.showInformationMessage(
    copied.length > ISSUE_MAX_CHARS
      ? t(
          'The bug report is on the clipboard, but it is longer than an issue takes (65,536 characters): save it as a file and attach it to the issue.',
        )
      : t('The bug report is on the clipboard: paste it into the issue form.'),
  );
}

async function toClipboard(text: string, logger: Logger): Promise<boolean> {
  try {
    await vscode.env.clipboard.writeText(text);
    return true;
  } catch (error) {
    logger.error('Could not copy the bug report', error);
    void vscode.window.showErrorMessage(t('The bug report could not be copied.'));
    return false;
  }
}
