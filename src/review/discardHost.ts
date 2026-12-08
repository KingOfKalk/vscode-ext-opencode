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
//   anything changes: the editor would turn them into its own. If the document's text is not what
//   the edit made (the user typed in it meanwhile), it is left unsaved (`unsaved`). If the save
//   fails, only the edit is taken out again, and nothing is saved (review 2 of #279). After the
//   save the disk is read again: a save participant (format on save) that changed it makes the
//   write `altered`.
// - A file is created only where none is (`wx`, also not through a dangling link), its folders with
//   it; a file is deleted only if it is still a file with the text planned on and no editor has
//   unsaved changes to it.
// - git's permission bits (POSIX; Windows has none): only whether the file is executable, set the
//   way git does it (execute bits where the read bits are, so the umask holds), on the file itself,
//   never through a link (`O_NOFOLLOW`). A failure makes the write `modeLost`.
// Logs nothing: paths are the user's.
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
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

/**
 * The permission bits for a file that has `current` and should have git's `mode` (0o755 or
 * 0o644): git keeps only whether a file is executable, so the execute bits go where the read bits
 * are (what the umask left), or all go (review 2 of #279).
 */
export function modeBits(current: number, mode: number): number {
  const bits = current & 0o7777;
  return mode & 0o111 ? bits | ((bits & 0o444) >> 2) : bits & ~0o111;
}

/** git's `mode` on the file itself (never through a link); true if set or nothing to set. */
async function setMode(file: string, mode: number | undefined): Promise<boolean> {
  if (mode === undefined || process.platform === 'win32') return true;
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const now = await handle.stat();
      if (!now.isFile()) return false;
      const bits = modeBits(now.mode, mode);
      if (bits !== (now.mode & 0o7777)) await handle.chmod(bits);
      return true;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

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
  if (change) {
    const workspaceEdit = new vscode.WorkspaceEdit();
    workspaceEdit.replace(
      uri,
      new vscode.Range(document.positionAt(change.start), document.positionAt(change.end)),
      change.insert,
    );
    // Checked once more in the same tick as the edit goes out.
    if (document.isDirty || document.getText() !== from) return 'changed';
    if (!(await vscode.workspace.applyEdit(workspaceEdit))) return 'failed';
    // The user typed in it meanwhile: their text and the edit stay, unsaved, for them to check.
    if (document.getText() !== to) return 'unsaved';
    let saved: boolean;
    try {
      saved = await document.save();
    } catch {
      saved = false;
    }
    if (!saved) {
      await takeOut(document, change, from, to);
      return 'failed';
    }
  }
  // A save participant (format on save) may have changed what was saved; its warning comes first.
  const altered = change !== undefined && !(await holds(file, step.text));
  const moded = await setMode(file, step.mode);
  return altered ? 'altered' : moded ? 'done' : 'modeLost';
}

/**
 * After a failed save: only the edit taken out again, while the document still holds just what
 * it made (`to`), and nothing saved (review 2 of #279). Best effort: what does not work stays.
 */
async function takeOut(
  document: vscode.TextDocument,
  change: { start: number; end: number; insert: string },
  from: string,
  to: string,
): Promise<void> {
  try {
    if (document.getText() !== to) return;
    const back = new vscode.WorkspaceEdit();
    back.replace(
      document.uri,
      new vscode.Range(
        document.positionAt(change.start),
        document.positionAt(change.start + change.insert.length),
      ),
      from.slice(change.start, change.end),
    );
    await vscode.workspace.applyEdit(back);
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
  return (await setMode(file, mode)) ? 'done' : 'modeLost';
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
