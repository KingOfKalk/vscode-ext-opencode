// The VS Code side of Accept and Discard (SPEC-CHG-05, discard.ts): what is at a file now, the
// writes and the dialogs. The lookups (Git root, workspace folders by real path, no link out of
// one) are files.ts's.
//
// - A file is read from disk with its BOM (`ignoreBOM`), unless an editor has unsaved changes to it
//   (also through a link: files.ts `unsaved`), which blocks the discard. A symbolic link is never
//   read or written through (`lstat`).
// - An edit goes through the file's text document: opened (not shown) if it is not open, checked
//   to hold the text the discard planned on (without the BOM, which the document keeps itself),
//   with the disk checked too, then one `WorkspaceEdit` over the lines that differ, and saved. So
//   Ctrl+Z in its editor undoes it (AC-2), and the guard of open editors (SPEC-CHG-08) sees a saved
//   document, not unsaved changes. A text whose line ends are not the document's is refused before
//   anything changes: the editor would turn them into its own. If the edit or the save fails, the
//   document goes back to the disk's text (no unsaved changes left); after the save the disk is
//   read again: a save participant (format on save) that changed it makes the write `altered`.
// - A file is created only where none is (`wx`, also not through a dangling link), its folders with
//   it, then given git's permission bits (POSIX); a file is deleted only if it
//   is still a file with the text planned on and no editor has unsaved changes to it.
// Logs nothing: paths are the user's.
import { chmod, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import {
  type DiscardFiles,
  type DiscardUi,
  type DiskFile,
  lineEdit,
  lineEndOf,
  type Step,
  withoutBom,
  type WriteOutcome,
} from './discard';
import { type ChangeFiles, MAX_COMPARED_BYTES, unsaved } from './files';

/** The text of a file's bytes as Discard compares it: UTF-8, a BOM kept (U+FEFF). */
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);

/** What is at `file`: a link, a file's text, nothing; never through a link. */
async function readDisk(file: string): Promise<DiskFile> {
  let kind;
  try {
    kind = await lstat(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { state: 'missing' } : { state: 'unreadable' };
  }
  if (kind.isSymbolicLink()) return { state: 'link' };
  if (!kind.isFile() || kind.size > MAX_COMPARED_BYTES) return { state: 'unreadable' };
  try {
    return { state: 'text', text: decode(await readFile(file)), dirty: false };
  } catch {
    return { state: 'unreadable' };
  }
}

/** Whether the file on disk still holds `text` (and is a file, no link). */
async function holds(file: string, text: string): Promise<boolean> {
  const now = await readDisk(file);
  return now.state === 'text' && now.text === text;
}

async function edit(file: string, step: Extract<Step, { kind: 'edit' }>): Promise<WriteOutcome> {
  if ((await unsaved(file)) !== undefined || !(await holds(file, step.expected))) return 'changed';
  const uri = vscode.Uri.file(file);
  const document = await vscode.workspace.openTextDocument(uri);
  // The document keeps the file's BOM itself; its text has none.
  const from = withoutBom(step.expected);
  const to = withoutBom(step.text);
  if (document.isDirty || document.getText() !== from) return 'changed';
  const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  const wanted = lineEndOf(to);
  if (wanted !== undefined && wanted !== eol) return 'lineEnds';
  const change = lineEdit(from, to);
  if (!change) return 'done';
  const workspaceEdit = new vscode.WorkspaceEdit();
  workspaceEdit.replace(
    uri,
    new vscode.Range(document.positionAt(change.start), document.positionAt(change.end)),
    change.insert,
  );
  // Checked once more in the same tick as the edit goes out.
  if (document.isDirty || document.getText() !== from) return 'changed';
  if (!(await vscode.workspace.applyEdit(workspaceEdit))) return 'failed';
  let saved: boolean;
  try {
    saved = document.getText() === to && (await document.save());
  } catch {
    saved = false;
  }
  if (!saved) {
    await rollBack(document, from);
    return 'failed';
  }
  // A save participant (format on save) may have changed what was saved.
  return (await holds(file, step.text)) ? 'done' : 'altered';
}

/**
 * After a failed edit or save: the document's text back to `from` (what the disk still holds) and
 * saved, so no unsaved changes are left behind. Best effort: what does not work stays as it is.
 */
async function rollBack(document: vscode.TextDocument, from: string): Promise<void> {
  try {
    if (document.getText() !== from) {
      const back = new vscode.WorkspaceEdit();
      back.replace(
        document.uri,
        new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
        from,
      );
      await vscode.workspace.applyEdit(back);
    }
    if (document.isDirty) await document.save();
  } catch {
    // Left as it is: the warning says the write failed.
  }
}

async function create(file: string, text: string, mode: number | undefined): Promise<WriteOutcome> {
  try {
    await mkdir(dirname(file), { recursive: true });
    // `wx`: never over a file that is there now, nor through a link (also a dangling one).
    await writeFile(file, new TextEncoder().encode(text), { flag: 'wx' });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'changed' : 'failed';
  }
  // git's permission bits (an executable script); Windows has none.
  if (mode !== undefined && process.platform !== 'win32') {
    try {
      await chmod(file, mode);
    } catch {
      return 'altered';
    }
  }
  return 'done';
}

async function remove(file: string, expected: string): Promise<WriteOutcome> {
  if ((await unsaved(file)) !== undefined || !(await holds(file, expected))) return 'changed';
  try {
    await unlink(file);
    return 'done';
  } catch {
    return 'failed';
  }
}

/** The file system of Discard: the lookups of `files`, the reads and writes here. */
export function discardFiles(files: Pick<ChangeFiles, 'root' | 'resolver'>): DiscardFiles {
  return {
    root: (directory) => files.root(directory),
    resolver: (root) => files.resolver(root),
    async read(file) {
      const editor = await unsaved(file);
      if (editor !== undefined) return { state: 'text', text: editor, dirty: true };
      return readDisk(file);
    },
    async write(file, step) {
      switch (step.kind) {
        case 'edit':
          return edit(file, step);
        case 'create':
          return create(file, step.text, step.mode);
        case 'delete':
          return remove(file, step.expected);
      }
    },
  };
}

/** The dialogs of Discard: a modal, a message with buttons, a warning. */
export const discardUi: DiscardUi = {
  async confirm(message, detail, action) {
    const answer = await vscode.window.showWarningMessage(message, { modal: true, detail }, action);
    return answer === action;
  },
  info: (message, ...actions) => vscode.window.showInformationMessage(message, ...actions),
  warn(message) {
    void vscode.window.showWarningMessage(message);
  },
};
