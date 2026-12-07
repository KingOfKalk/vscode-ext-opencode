// Revert to before a message, Undo revert, `/undo` and `/redo` (SPEC-CHG-07, SPEC-CHAT-08,
// FR-CHG-04, -05, -19, -20, FR-CHAT-07.2): what revert.ts decides, connected to the VS Code API:
// the Quick Pick of the messages, the modals of the pre-checks, and the file system as the user
// sees it (workspace folders, unsaved editors). The chat editors run it (chat/editors.ts) and show
// how it ended.
import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import type { ActionOutcome } from '../chat/actions';
import { isInside } from '../chat/files';
import { notifyText, pickText } from '../ui/safeText';
import {
  type FileNow,
  isClean,
  listed,
  type PreCheck,
  type RevertFiles,
  type RevertOutcome,
  type RevertPlanner,
} from './revert';

const t = vscode.l10n.t;

/** What the chat editors need of the revert (chat/editors.ts). */
export interface RevertControl {
  /** "Revert to before this message"; without `messageID`, a Quick Pick of the user messages. */
  revert(sessionID: string, messageID?: string): Promise<ActionOutcome>;
  /** "Undo revert" of the banner: the whole revert is undone. */
  undoRevert(sessionID: string): Promise<ActionOutcome>;
  /** `/undo`: one more message back. */
  undo(sessionID: string): Promise<ActionOutcome>;
  /** `/redo`: one message forward, the whole revert undone past the last. */
  redo(sessionID: string): Promise<ActionOutcome>;
}

/** The modal's question and its button (VS Code adds Cancel). */
type Kind = 'revert' | 'undo';

/** A Git root is looked for at most this many folders up. */
const MAX_ROOT_DEPTH = 64;

/** A file larger than this is not read for a comparison: it cannot be compared. */
export const MAX_COMPARED_BYTES = 64 * 1024 * 1024;

const OK: ActionOutcome = { ok: true };

/** The message of a revert that did not work (FR-CHG-19, -20). */
function outcomeOf(outcome: RevertOutcome, undo: boolean): ActionOutcome {
  if (outcome.ok) return OK;
  switch (outcome.reason) {
    case 'busy':
      return { ok: false, error: t('Stop the agent first to revert.') };
    case 'disconnected':
      return { ok: false, error: t('Not connected to OpenCode.') };
    case 'rejected': {
      const reason = notifyText(outcome.message);
      return {
        ok: false,
        error: undo
          ? t('Undo revert not possible: {0}', reason)
          : t('Revert not possible: {0}', reason),
      };
    }
  }
}

/** A list of the modal: at most `MAX_LISTED_FILES` names, each on its line, then "and N more". */
function section(heading: string, names: readonly string[]): string {
  const { shown, more } = listed(names);
  const lines = [heading, ...shown.map((name) => `  ${notifyText(name)}`)];
  if (more > 0) lines.push(`  ${t('and {0} more', more)}`);
  return lines.join('\n');
}

/** The detail of the pre-check's modal. */
export function checkDetail(check: PreCheck, kind: Kind): string {
  const parts: string[] = [];
  if (check.changed.length > 0) {
    parts.push(
      section(
        kind === 'revert'
          ? t('Changed since the agent changed them:')
          : t('Changed since the revert:'),
        check.changed,
      ),
    );
  }
  if (check.unchecked.length > 0) {
    parts.push(section(t('Could not be compared with what the agent left:'), check.unchecked));
  }
  if (check.notRestored.length > 0) {
    parts.push(section(t('These files will not be restored:'), check.notRestored));
  }
  if (check.snapshotsOff) {
    parts.push(
      t(
        'OpenCode keeps no snapshots in this folder: no file is restored, only the messages are reverted.',
      ),
    );
  }
  return parts.join('\n\n');
}

/** Asks before a revert or an undo that the pre-check has something to say about. */
async function confirm(check: PreCheck, kind: Kind): Promise<boolean> {
  if (isClean(check)) return true;
  const changes = check.changed.length > 0;
  const message =
    kind === 'revert'
      ? changes
        ? t('Reverting will overwrite changes not made by the agent.')
        : t('Revert to before this message?')
      : changes
        ? t('Undoing the revert will overwrite your changes since the revert.')
        : t('Undo the revert?');
  const go = kind === 'revert' ? t('Revert anyway') : t('Undo anyway');
  const answer = await vscode.window.showWarningMessage(
    message,
    { modal: true, detail: checkDetail(check, kind) },
    go,
  );
  return answer === go;
}

/** The time of a message for the Quick Pick, in the display language. */
const timeOf = (at: number) =>
  new Date(at).toLocaleString(vscode.env.language, { dateStyle: 'short', timeStyle: 'short' });

export class RevertActions implements RevertControl {
  /** One revert at a time per session: a second click while the first asks is refused. */
  private readonly running = new Set<string>();

  constructor(
    private readonly planner: RevertPlanner,
    private readonly log: { info(message: string): void },
  ) {}

  async revert(sessionID: string, messageID?: string): Promise<ActionOutcome> {
    if (this.planner.blocked(sessionID)) return outcomeOf({ ok: false, reason: 'busy' }, false);
    let target = messageID;
    if (target === undefined) {
      const targets = this.planner.targets(sessionID);
      if (targets.length === 0) {
        return { ok: false, error: t('This session has no message to revert to.') };
      }
      const picked = await vscode.window.showQuickPick(
        targets.map((one) => ({
          // A message like "$(rocket) x" would draw an icon: no codicons, no hidden characters.
          label: pickText(one.text.split('\n')[0] ?? '', 80).text,
          description: timeOf(one.at),
          detail: one.reverted ? t('Reverted') : undefined,
          id: one.id,
        })),
        {
          placeHolder: t(
            'Revert to before which message? It and everything after it are undone, files included.',
          ),
          matchOnDescription: true,
        },
      );
      if (!picked) return OK;
      target = picked.id;
    } else if (!this.planner.isTarget(sessionID, target)) {
      return { ok: false, error: t('This message is no longer in the session.') };
    }
    const to = target;
    return this.exclusive(sessionID, () => this.stageTo(sessionID, to));
  }

  async undoRevert(sessionID: string): Promise<ActionOutcome> {
    if (this.planner.boundary(sessionID) === undefined) {
      return { ok: false, error: t('Nothing is reverted in this session.') };
    }
    return this.exclusive(sessionID, () => this.clear(sessionID));
  }

  async undo(sessionID: string): Promise<ActionOutcome> {
    const target = this.planner.undoTarget(sessionID);
    if (target === undefined) {
      return {
        ok: false,
        error:
          this.planner.boundary(sessionID) === undefined
            ? t('There is no message to undo.')
            : t('There is no earlier message to undo.'),
      };
    }
    return this.exclusive(sessionID, () => this.stageTo(sessionID, target));
  }

  async redo(sessionID: string): Promise<ActionOutcome> {
    const next = this.planner.redoTarget(sessionID);
    if (!next) return { ok: false, error: t('There is nothing to redo.') };
    return this.exclusive(sessionID, () =>
      next.kind === 'stage' ? this.stageTo(sessionID, next.id) : this.clear(sessionID),
    );
  }

  private async exclusive(
    sessionID: string,
    run: () => Promise<ActionOutcome>,
  ): Promise<ActionOutcome> {
    if (this.running.has(sessionID)) {
      return { ok: false, error: t('A revert of this session is already on its way.') };
    }
    this.running.add(sessionID);
    try {
      return await run();
    } finally {
      this.running.delete(sessionID);
    }
  }

  /** The pre-check, its modal, then the stage; nothing changes before the user said yes. */
  private async stageTo(sessionID: string, target: string): Promise<ActionOutcome> {
    if (this.planner.blocked(sessionID)) return outcomeOf({ ok: false, reason: 'busy' }, false);
    const check = await this.planner.checkRevert(sessionID, target);
    if (!(await confirm(check, 'revert'))) return OK;
    const outcome = await this.planner.stage(sessionID, target);
    if (outcome.ok) this.log.info('Reverted a session');
    return outcomeOf(outcome, false);
  }

  /** Undo revert: the pre-check (decision 11 of #16), its modal, then `DELETE …/revert`. */
  private async clear(sessionID: string): Promise<ActionOutcome> {
    if (this.planner.blocked(sessionID)) return outcomeOf({ ok: false, reason: 'busy' }, true);
    const check = await this.planner.checkUndo(sessionID);
    if (!(await confirm(check, 'undo'))) return OK;
    const outcome = await this.planner.clear(sessionID);
    if (outcome.ok) this.log.info('Undid the revert of a session');
    return outcomeOf(outcome, true);
  }
}

/** Whether two paths name the same file, as the platform compares them. */
const samePath = (a: string, b: string) =>
  process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase();

/**
 * The file system of the pre-checks (FR-CHG-19), as the user sees it: an editor's unsaved text
 * wins over the disk. Only files in a workspace folder are read, never through a link out of it
 * (the real path of the file's folder must be in the real path of a workspace folder); any other
 * path is `unreadable`, and its file is named as one that could not be compared.
 */
export function workspaceFiles(
  folders: () => readonly string[] = () =>
    (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => folder.uri.scheme === 'file')
      .map((folder) => folder.uri.fsPath),
): RevertFiles {
  const exists = async (path: string) => {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  };
  return {
    async root(directory) {
      let at = nodePath.resolve(directory);
      for (let depth = 0; depth < MAX_ROOT_DEPTH; depth++) {
        if (await exists(nodePath.join(at, '.git'))) return at;
        const up = nodePath.dirname(at);
        if (up === at) return undefined;
        at = up;
      }
      return undefined;
    },
    async read(root, path): Promise<FileNow> {
      const file = nodePath.resolve(root, ...path.split('/'));
      const folder = folders().find((one) => isInside(nodePath, nodePath.resolve(one), file));
      if (folder === undefined) return { state: 'unreadable' };
      try {
        const realFolder = await realpath(folder);
        let parent: string;
        try {
          parent = await realpath(nodePath.dirname(file));
        } catch {
          // Its folder is gone: so is the file.
          return { state: 'missing' };
        }
        if (parent !== realFolder && !isInside(nodePath, realFolder, parent)) {
          return { state: 'unreadable' };
        }
        const document = vscode.workspace.textDocuments.find(
          (open) => open.uri.scheme === 'file' && samePath(open.uri.fsPath, file),
        );
        if (document?.isDirty) return { state: 'text', text: document.getText(), dirty: true };
        let kind;
        try {
          kind = await lstat(file);
        } catch {
          return { state: 'missing' };
        }
        if (kind.isSymbolicLink()) return { state: 'link', target: await readlink(file) };
        if (!kind.isFile() || kind.size > MAX_COMPARED_BYTES) return { state: 'unreadable' };
        // A BOM stays: git's patches keep it as part of the first line.
        const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await readFile(file));
        return { state: 'text', text, dirty: false };
      } catch {
        return { state: 'unreadable' };
      }
    },
  };
}
