// The VS Code side of the guard of open editors (SPEC-CHG-08, openEditors.ts): the text documents
// of files, the workspace folders, a `FileSystemWatcher` over them, the notifications, Compare and
// the revert of one document. Nothing is watched or read before the guard starts (SPEC-INST-02).
//
// Use agent's version reverts with `workbench.action.files.revert`. That command takes no document:
// it reverts the selection of the Open Editors view when that list has the focus, else the active
// editor. So the document is shown first, with the focus, in the group that has it, and the command
// runs only if the active editor is then that document: never another one.
import { lstat, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import {
  type Disposable,
  type DocumentChange,
  findGitRoot,
  type OpenEditorsHost,
  type PickItem,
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
  const fire = (document: vscode.TextDocument, open: boolean) => {
    if (!isFile(document) || !dirty) return;
    const path = document.uri.fsPath;
    if (!open) dirty.delete(path);
    else dirty.set(path, document.isDirty);
    for (const listener of [...listeners]) listener({ path, dirty: document.isDirty, open });
  };
  const watchDocuments = () => {
    if (dirty) return;
    dirty = new Map();
    for (const document of vscode.workspace.textDocuments) {
      if (isFile(document)) dirty.set(document.uri.fsPath, document.isDirty);
    }
    own(vscode.workspace.onDidOpenTextDocument((document) => fire(document, true)));
    own(vscode.workspace.onDidCloseTextDocument((document) => fire(document, false)));
    own(vscode.workspace.onDidSaveTextDocument((document) => fire(document, true)));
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
    revert: async (path) => {
      const document = fileOf(path);
      if (!document) return false;
      const uri = document.uri.toString();
      const group = vscode.window.tabGroups.all.find((candidate) =>
        candidate.tabs.some(
          (tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri,
        ),
      );
      await vscode.window.showTextDocument(document, {
        viewColumn: group?.viewColumn,
        preview: false,
        preserveFocus: false,
      });
      // Never another document: the command reverts whatever is active.
      if (vscode.window.activeTextEditor?.document !== document) return false;
      await vscode.commands.executeCommand('workbench.action.files.revert');
      return !document.isDirty;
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
