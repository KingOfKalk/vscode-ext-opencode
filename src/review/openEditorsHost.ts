// The VS Code side of the guard of open editors (SPEC-CHG-08, openEditors.ts): the text documents
// of files, the workspace folders, a `FileSystemWatcher` over them, the notifications, Compare and
// the revert of one document. Nothing is watched or read before the guard starts (SPEC-INST-02).
//
// Use agent's version reverts with `workbench.action.files.revert`. That command takes no document:
// it runs in the renderer on the selection of the Open Editors view when that list has the focus,
// else on the active editor, and the extension host sees the renderer's state a round trip late.
// So (review 1 of #246, blocker 1): the document is shown first, with the focus, in the group that
// has it; the command runs only if the host then sees it as the active editor and as the active
// tab of the active group, with the version the user confirmed; and every other document that lost
// its unsaved changes meanwhile is reported, so that the guard names it (Undo brings them back).
import { lstat, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import {
  type Disposable,
  type DocumentChange,
  findGitRoot,
  type OpenEditorsHost,
  type PickItem,
  type RevertResult,
} from './openEditors';

const isFile = (document: vscode.TextDocument) => document.uri.scheme === 'file';

/** The host of the guard; dispose it with the guard. */
export function vscodeOpenEditorsHost(): OpenEditorsHost & Disposable {
  const subscriptions: vscode.Disposable[] = [];
  const own = <T extends vscode.Disposable>(disposable: T): T => {
    subscriptions.push(disposable);
    return disposable;
  };
  let watcher: vscode.FileSystemWatcher | undefined;
  /** The unsaved state each document had at its last event: VS Code reports every edit. */
  let dirty: Map<string, boolean> | undefined;
  const listeners = new Set<(change: DocumentChange) => void>();
  const fire = (document: vscode.TextDocument, open: boolean, saved = false) => {
    if (!isFile(document) || !dirty) return;
    const path = document.uri.fsPath;
    if (!open) dirty.delete(path);
    else dirty.set(path, document.isDirty);
    const change: DocumentChange = { path, dirty: document.isDirty, open };
    if (saved) change.saved = true;
    for (const listener of [...listeners]) listener(change);
  };
  const watchDocuments = () => {
    if (dirty) return;
    dirty = new Map();
    for (const document of vscode.workspace.textDocuments) {
      if (isFile(document)) dirty.set(document.uri.fsPath, document.isDirty);
    }
    own(vscode.workspace.onDidOpenTextDocument((document) => fire(document, true)));
    own(vscode.workspace.onDidCloseTextDocument((document) => fire(document, false)));
    own(vscode.workspace.onDidSaveTextDocument((document) => fire(document, true, true)));
    own(
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (isFile(document) && dirty?.get(document.uri.fsPath) !== document.isDirty) {
          fire(document, true);
        }
      }),
    );
  };
  const fileOf = (path: string) =>
    vscode.workspace.textDocuments.find(
      (document) => isFile(document) && document.uri.fsPath === path,
    );

  return {
    documents: () =>
      vscode.workspace.textDocuments
        .filter(isFile)
        .map((document) => ({ path: document.uri.fsPath, dirty: document.isDirty })),
    workspaceFolders: () =>
      (vscode.workspace.workspaceFolders ?? [])
        .filter((folder) => folder.uri.scheme === 'file')
        .map((folder) => folder.uri.fsPath),
    realpath: (path) => realpath(path).catch(() => undefined),
    gitRoot: async (directory) => {
      const root = await findGitRoot(
        directory,
        (path) =>
          lstat(path).then(
            () => true,
            () => false,
          ),
        dirname,
      );
      return root === undefined ? undefined : realpath(root).catch(() => undefined);
    },
    onDidChangeFile: (listener) => {
      // Over the workspace folders, where VS Code watches anyway; a deletion changes no document.
      watcher ??= own(vscode.workspace.createFileSystemWatcher('**/*', false, false, true));
      const take = (uri: vscode.Uri) => {
        if (uri.scheme === 'file') listener(uri.fsPath);
      };
      const created = watcher.onDidCreate(take);
      const changed = watcher.onDidChange(take);
      return {
        dispose: () => {
          created.dispose();
          changed.dispose();
        },
      };
    },
    onDidChangeDocument: (listener) => {
      watchDocuments();
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    onDidChangeWorkspaceFolders: (listener) =>
      vscode.workspace.onDidChangeWorkspaceFolders(() => listener()),
    warn: (message, ...actions) => vscode.window.showWarningMessage(message, ...actions),
    confirm: async (message, action) =>
      (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action,
    pick: async (items: readonly PickItem[], placeHolder) =>
      (await vscode.window.showQuickPick([...items], { placeHolder }))?.path,
    info: (message) => {
      void vscode.window.showInformationMessage(message);
    },
    compare: async (path) => {
      await vscode.commands.executeCommand(
        'workbench.files.action.compareWithSaved',
        vscode.Uri.file(path),
      );
    },
    version: (path) => fileOf(path)?.version,
    revert: async (path, version): Promise<RevertResult> => {
      const document = fileOf(path);
      if (!document) return { outcome: 'failed', others: [] };
      if (!document.isDirty) return { outcome: 'reverted', others: [] };
      const changed = () => version !== undefined && document.version !== version;
      if (changed()) return { outcome: 'changed', others: [] };
      const uri = document.uri.toString();
      const isTarget = (input: unknown) =>
        input instanceof vscode.TabInputText && input.uri.toString() === uri;
      const group = vscode.window.tabGroups.all.find((candidate) =>
        candidate.tabs.some((tab) => isTarget(tab.input)),
      );
      await vscode.window.showTextDocument(document, {
        viewColumn: group?.viewColumn,
        preview: false,
        preserveFocus: false,
      });
      // Typed in meanwhile: not what the user confirmed.
      if (changed()) return { outcome: 'changed', others: [] };
      // Never another document: the command reverts whatever is active.
      if (
        vscode.window.activeTextEditor?.document !== document ||
        !isTarget(vscode.window.tabGroups.activeTabGroup.activeTab?.input)
      ) {
        return { outcome: 'notActive', others: [] };
      }
      const before = vscode.workspace.textDocuments.filter(
        (other) => other !== document && other.isDirty,
      );
      // A document the user saved while the command ran is clean, but lost nothing (#250, N1).
      const saved = new Set<vscode.TextDocument>();
      const saving = vscode.workspace.onDidSaveTextDocument((savedDocument) => {
        saved.add(savedDocument);
      });
      try {
        await vscode.commands.executeCommand('workbench.action.files.revert');
      } finally {
        saving.dispose();
      }
      const others = before
        .filter((other) => !other.isDirty && !saved.has(other))
        .map((other) => (other.uri.scheme === 'file' ? other.uri.fsPath : other.uri.path));
      return { outcome: document.isDirty ? 'stillDirty' : 'reverted', others };
    },
    relativePath: (path) => vscode.workspace.asRelativePath(path),
    dispose: () => {
      listeners.clear();
      for (const subscription of subscriptions.splice(0)) subscription.dispose();
      watcher = undefined;
      dirty = undefined;
    },
  };
}

/**
 * A watch of the files of the workspace folders (where VS Code watches anyway) for writes, creates
 * and deletes, of `file` URIs only (#339, review 2 of #338, Nit 1): the task results start it while
 * a check of a staged revert holds changes (`SummaryDeps.watchFiles`), and end it with `dispose`.
 */
export function watchWorkspaceFiles(listener: (file: string) => void): Disposable {
  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  const take = (uri: vscode.Uri) => {
    if (uri.scheme === 'file') listener(uri.fsPath);
  };
  const events = [watcher.onDidCreate(take), watcher.onDidChange(take), watcher.onDidDelete(take)];
  return {
    dispose: () => {
      for (const event of events) event.dispose();
      watcher.dispose();
    },
  };
}
