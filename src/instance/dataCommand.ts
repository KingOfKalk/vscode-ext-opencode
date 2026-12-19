// "Delete OpenCode Data of This Workspace..." (#430, owner decision 5a on #20; SPEC-INST-14): the
// VS Code side of dataDelete.ts. A modal names what goes and what stays; the second choice also
// deletes the files of windows without a folder. The instance is stopped first and stays stopped
// while the files go (`InstanceManager.whileStopped`): the database must not be in use. A stop that
// does not end in time deletes nothing; a delete that fails says what is still there.
import * as vscode from 'vscode';
import type { Logger } from '../log/logger';
import { plural } from '../plural';
import {
  type DataScope,
  type DataTarget,
  type DeleteOptions,
  deleteData,
  dataTargets,
  type TargetResult,
} from './dataDelete';
import type { InstanceManager } from './manager';

const t = vscode.l10n.t;

/**
 * How long the delete waits for the instance to stop: `beforeStop` (at most 3 s), then stdin EOF,
 * SIGTERM after 2 s and SIGKILL after 2 s more (SPEC-INST-05, -08), with room to spare. The text
 * "did not stop within 15 s" names it.
 */
export const DELETE_STOP_TIMEOUT_MS = 15_000;

export interface DataCommandDeps {
  /** `context.storageUri`: undefined in a window without a folder. */
  storage: { scheme: string; fsPath: string } | undefined;
  /** `context.globalStorageUri`. */
  globalStorage: { scheme: string; fsPath: string };
  /** The workspace folders on disk: nothing in them is ever deleted. */
  folders(): string[];
  /** Folders no target may be or hold (the home folder, OpenCode's config folder). */
  keep?(): string[];
  manager: Pick<InstanceManager, 'whileStopped'>;
  /** The sessions that work now (SPEC-INST-08): the stop cancels them. */
  workingSessions(): number;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  showLog(): void;
  language(): string;
  /** For the tests. */
  stopTimeoutMs?: number;
  deleteOptions?: DeleteOptions;
}

/** What one target is called in a message. */
function label(target: DataTarget): string {
  const workspace = target.scope === 'workspace';
  if (target.kind === 'database') {
    return workspace
      ? t('the database of this workspace')
      : t('the database of windows without a folder');
  }
  return workspace
    ? t('the client instructions of this workspace')
    : t('the client instructions of windows without a folder');
}

/** The text of the modal under its question: what goes, what stays, what the second choice adds. */
function detail(deps: DataCommandDeps, also: string | undefined): string {
  const working = deps.workingSessions();
  const parts = [
    deps.storage === undefined
      ? t(
          'This deletes the OpenCode database that all windows without a folder share, with its sessions and the provider logins stored in it (API keys, OAuth tokens), and their combined client instructions file. Close the other windows without a folder first: their OpenCode server uses this database.',
        )
      : t(
          'This deletes the OpenCode database of this workspace, with its sessions and the provider logins stored in it (API keys, OAuth tokens), and the client instructions of this workspace with the combined client instructions file.',
        ),
    t(
      'The OpenCode server of this window is stopped first. The next time it is needed, it starts with an empty database.',
    ),
    ...(working > 0
      ? [
          plural(
            working,
            {
              one: t('{0} session is working: its work is cancelled.', working),
              other: t('{0} sessions are working: their work is cancelled.', working),
            },
            deps.language(),
          ),
        ]
      : []),
    deps.storage === undefined
      ? t('Not deleted: your settings, and the data of workspaces.')
      : t(
          'Not deleted: your settings (they hold the user client instructions and your version of the default client instructions), the project file .opencode/vscode-instructions.md, and the data of other workspaces.',
        ),
    ...(also === undefined
      ? []
      : [
          t(
            '"{0}" also deletes the OpenCode database and the combined client instructions file that all windows without a folder share. Close those windows first.',
            also,
          ),
        ]),
  ];
  return parts.join('\n\n');
}

/** The modal: which scopes the user chose, or undefined for Cancel. */
async function confirm(deps: DataCommandDeps): Promise<boolean | undefined> {
  const remove = t('Delete');
  if (deps.storage === undefined) {
    const picked = await vscode.window.showWarningMessage(
      t('Delete the OpenCode data of windows without a folder?'),
      { modal: true, detail: detail(deps, undefined) },
      remove,
    );
    return picked === remove ? false : undefined;
  }
  const also = t('Also Delete Data of Windows Without a Folder');
  const picked = await vscode.window.showWarningMessage(
    t('Delete the OpenCode data of this workspace?'),
    { modal: true, detail: detail(deps, also) },
    remove,
    also,
  );
  if (picked === remove) return false;
  if (picked === also) return true;
  return undefined;
}

/** The log lines of a result: paths, counts and error codes, never file contents. */
function logResult(deps: DataCommandDeps, { path, outcome }: TargetResult): void {
  switch (outcome.state) {
    case 'deleted':
      deps.logger.info(`Deleted ${path} (${String(outcome.removed)} entries)`);
      return;
    case 'missing':
      deps.logger.info(`Nothing to delete at ${path}`);
      return;
    case 'refused':
      deps.logger.warn(`Did not delete ${path}: ${refusal(outcome.reason)}`);
      return;
    case 'failed': {
      const more = outcome.leftCount - outcome.left.length;
      deps.logger.error(
        `Could not delete all of ${path} (${outcome.error}): ${String(outcome.removed)} entries removed, ` +
          `${String(outcome.leftCount)} left: ${outcome.left.join(', ') || path}` +
          (more > 0 ? ` and ${String(more)} more` : ''),
      );
      return;
    }
  }
}

function refusal(reason: string): string {
  switch (reason) {
    case 'link':
      return 'it is a link, which is not followed';
    case 'notFolder':
      return 'it is not a folder';
    case 'moved':
      return 'its real path is elsewhere';
    case 'mount':
      return 'it is on another device (a mount)';
    case 'protected':
      return 'it overlaps a workspace folder';
    case 'kept':
      return 'it is or holds the home folder or the OpenCode config folder';
    default:
      return 'its storage path is not absolute';
  }
}

/** The message after the delete; an error unless every target is gone. */
function report(deps: DataCommandDeps, results: TargetResult[], scopes: Set<DataScope>): void {
  const done = results.filter(({ outcome }) => outcome.state === 'deleted');
  const left = results.filter(
    ({ outcome }) => outcome.state === 'failed' || outcome.state === 'refused',
  );
  if (left.length > 0) {
    const named = (result: TargetResult) =>
      result.outcome.state === 'failed' && result.outcome.removed > 0
        ? t('{0} (partly deleted)', label(result.target))
        : label(result.target);
    const deleted = done.map((result) => label(result.target)).join(', ') || t('nothing');
    const show = t('Show log');
    void vscode.window
      .showErrorMessage(
        t(
          'Not all OpenCode data was deleted. Deleted: {0}. Not deleted: {1}. The log names what is left.',
          deleted,
          left.map(named).join(', '),
        ),
        show,
      )
      .then((picked) => {
        if (picked === show) deps.showLog();
      });
    return;
  }
  if (done.length === 0) {
    void vscode.window.showInformationMessage(t('There was no OpenCode data to delete.'));
    return;
  }
  const message =
    scopes.size === 2
      ? t('Deleted the OpenCode data of this workspace and of windows without a folder.')
      : scopes.has('workspace')
        ? t('Deleted the OpenCode data of this workspace.')
        : t('Deleted the OpenCode data of windows without a folder.');
  void vscode.window.showInformationMessage(message);
}

/** `opencode.data.delete`. */
export async function deleteDataCommand(deps: DataCommandDeps): Promise<void> {
  const local = (uri: { scheme: string } | undefined) => uri === undefined || uri.scheme === 'file';
  if (!local(deps.storage) || !local(deps.globalStorage)) {
    deps.logger.warn('Deleting OpenCode data: the extension storage is not on a local file system');
    void vscode.window.showErrorMessage(
      t('The storage of the extension is not on a local file system here: nothing was deleted.'),
    );
    return;
  }
  const alsoNoWorkspace = await confirm(deps);
  if (alsoNoWorkspace === undefined) return;
  const targets = dataTargets(deps.storage?.fsPath, deps.globalStorage.fsPath, alsoNoWorkspace);
  const scopes = new Set(targets.map((target) => target.scope));
  deps.logger.info(
    `Deleting OpenCode data: ${[...scopes].join(' and ')} (${String(targets.length)} folders); stopping OpenCode first`,
  );
  const timeoutMs = deps.stopTimeoutMs ?? DELETE_STOP_TIMEOUT_MS;
  const outcome = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t('Deleting OpenCode data...') },
    () =>
      deps.manager.whileStopped(
        () =>
          deleteData(targets, {
            protect: deps.folders(),
            keep: deps.keep?.() ?? [],
            ...deps.deleteOptions,
          }),
        timeoutMs,
      ),
  );
  if (!outcome.ran) {
    deps.logger.error(
      `Deleting OpenCode data: nothing deleted, OpenCode ${outcome.reason === 'disposed' ? 'is shutting down' : `did not stop within ${String(timeoutMs / 1000)} s`}`,
    );
    if (outcome.reason === 'disposed') return;
    const show = t('Show log');
    const picked = await vscode.window.showErrorMessage(
      t('The OpenCode server did not stop within 15 s. Nothing was deleted.'),
      show,
    );
    if (picked === show) deps.showLog();
    return;
  }
  for (const result of outcome.value) logResult(deps, result);
  report(deps, outcome.value, scopes);
}
