// The commands Rename, Delete and Compact (SPEC-SES-02, SPEC-SES-06) and the menu of the chat
// editor's `...` button. What they do is in manage.ts and chat/actions.ts; this file connects it to
// the VS Code API: the input box, the modal, the progress Notification and the Quick Picks.
import * as vscode from 'vscode';
import { isRecord } from '../api/json';
import type { ActionOutcome } from '../chat/actions';
import { COMMANDS } from '../ids';
import type { Logger } from '../log/logger';
import { plural } from '../plural';
import type { SessionRow } from '../ui/sessionRows';
import { notifyText } from '../ui/safeText';
import { escapeCodicons, focusedRow, selectionOf } from './commands';
import {
  checkTitle,
  cleanTitle,
  MAX_TITLE_LENGTH,
  SHOWN_TITLE_LENGTH,
  type SessionManager,
  type SessionPlan,
} from './manage';

const t = vscode.l10n.t;

export interface ManageCommandDeps {
  manager: SessionManager;
  /** `ChatActionRunner.compact`. */
  compact(sessionID: string): Promise<ActionOutcome>;
  logger: Logger;
  /** The rows of the Sessions view, in its order. */
  rows(): readonly SessionRow[];
  /** The session of the active chat editor. */
  activeSessionID(): string | undefined;
  /** The selected row of the Sessions view; F2 and Delete act on the row with the keyboard focus. */
  selectedSessionID(): string | undefined;
  /** `TreeView.onDidChangeSelection` of the Sessions view (`focusedRow`). */
  onDidChangeSelection?(listener: () => void): { dispose(): void };
  /** Closes the chat editors of these sessions. */
  closeChats(sessionIDs: readonly string[]): void;
}

/** One entry of the menu of the chat editor's `...` button. */
export interface SessionAction {
  /** The command it runs, with the session ID. */
  command: string;
  /** The codicon in front of the label. */
  icon: string;
  /** The label, localized. */
  label(): string;
  /** A hint right of the label while the action is not offered now; the entry is still listed. */
  unavailable?(plan: SessionPlan): string | undefined;
  /** The command takes no session ID: it is run without one (the client instructions, #393). */
  global?: boolean;
}

/**
 * The entries of the `...` menu, in order (decision 7.1). Another feature adds its entry here: a
 * command that takes the session ID, and a label.
 */
export const SESSION_ACTIONS: readonly SessionAction[] = [
  { command: COMMANDS.sessionRename, icon: 'edit', label: () => t('Rename...') },
  {
    command: COMMANDS.sessionCompact,
    icon: 'fold',
    label: () => t('Compact'),
    unavailable: (plan) => (plan.busy ? t('Not while the session works') : undefined),
  },
  // SPEC-PERM-09 (#178): the saved approvals of the project and the grants of this session. Always
  // offered: without a connection the list still shows the grants and says OpenCode is not connected.
  { command: COMMANDS.approvalsShow, icon: 'shield', label: () => t('Saved approvals...') },
  // SPEC-CFG-03 (#393): the client instruction levels; they are not the session's, so no session ID.
  {
    command: COMMANDS.instructionsEdit,
    icon: 'book',
    label: () => t('Client instructions...'),
    global: true,
  },
  // SPEC-CFG-06 (#394): the combined text, read-only; no session ID either.
  {
    command: COMMANDS.instructionsShowCombined,
    icon: 'preview',
    label: () => t('Show combined client instructions'),
    global: true,
  },
  { command: COMMANDS.sessionDelete, icon: 'trash', label: () => t('Delete...') },
];

export function registerManageCommands(deps: ManageCommandDeps): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand(COMMANDS.sessionRename, (target?: unknown) =>
      rename(deps, target),
    ),
    vscode.commands.registerCommand(COMMANDS.sessionDelete, (target?: unknown) =>
      remove(deps, target),
    ),
    vscode.commands.registerCommand(COMMANDS.sessionCompact, (target?: unknown) =>
      compact(deps, target),
    ),
    vscode.commands.registerCommand(COMMANDS.sessionActions, (sessionID?: unknown) =>
      showActions(deps, sessionID),
    ),
  ];
}

/**
 * The session a command acts on, by what it was given: a session ID (the chat editor's button), a
 * row of the Sessions view (its context menu: `{id}`), `{selected: true}` (F2 and Delete in the
 * view: the row with the keyboard focus, `focusedRow`); nothing (the Command Palette): the active
 * chat editor's session, else a Quick Pick of the sessions. Anything else, an empty ID included,
 * acts on nothing.
 */
async function targetOf(
  deps: ManageCommandDeps,
  target: unknown,
  placeholder: string,
): Promise<string | undefined> {
  if (typeof target === 'string') return target === '' ? undefined : target;
  if (isRecord(target)) {
    if (typeof target.id === 'string' && target.id !== '') return target.id;
    return target.selected === true ? focusedRow(selectionOf(deps)) : undefined;
  }
  if (target !== undefined) return undefined;
  const active = deps.activeSessionID();
  if (active !== undefined) return active;
  const rows = deps.rows();
  if (rows.length === 0) {
    void vscode.window.showInformationMessage(t('There are no sessions yet.'));
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    rows.map((row) => ({
      // A title like "$(rocket) x" would draw an icon: escape the codicon syntax.
      label: `$(${row.icon}) ${escapeCodicons(row.label)}`,
      description: row.description,
      detail: row.statusText,
      id: row.id,
    })),
    { placeHolder: placeholder, matchOnDescription: true },
  );
  return picked?.id;
}

/** A key of the Sessions view gave the target (`{selected: true}`, no ID). */
function byKey(target: unknown): boolean {
  return (
    isRecord(target) &&
    target.selected === true &&
    !(typeof target.id === 'string' && target.id !== '')
  );
}

function gone(): void {
  void vscode.window.showInformationMessage(t('This session was deleted.'));
}

/** SPEC-SES-02 Rename: an input box with the title; an empty or too long title is refused as typed. */
async function rename(deps: ManageCommandDeps, target: unknown): Promise<void> {
  const id = await targetOf(deps, target, t('Select a session to rename'));
  if (id === undefined) return;
  if (deps.manager.plan(id) === undefined) {
    gone();
    return;
  }
  const value = deps.manager.titleOf(id);
  const input = await vscode.window.showInputBox({
    title: t('Rename Session'),
    prompt: t('Enter a new title for the session.'),
    value,
    valueSelection: [0, value.length],
    validateInput: (text) => {
      const checked = checkTitle(text);
      if (checked.ok) return undefined;
      return checked.problem === 'empty'
        ? t('The title must not be empty.')
        : t(
            'The title is too long: {0} characters, {1} at most.',
            checked.length,
            MAX_TITLE_LENGTH,
          );
    },
  });
  // Escape: nothing changes.
  if (input === undefined) return;
  // An untouched title sends nothing: it could undo a rename made in the TUI while the box was open.
  if (cleanTitle(input) === cleanTitle(value)) return;
  const outcome = await deps.manager.rename(id, input);
  if (outcome.ok) deps.logger.info('Renamed a session');
  else void vscode.window.showErrorMessage(outcome.error);
}

/** The text of the delete modal under its question (FR-SES-11). */
function deleteDetail(plan: SessionPlan): string {
  const detail =
    plan.children === 0
      ? t('Its messages are deleted too. Files are not changed.')
      : plural(
          plan.children,
          {
            one: t(
              'Its messages and its {0} child session are deleted too. Files are not changed.',
              plan.children,
            ),
            other: t(
              'Its messages and its {0} child sessions are deleted too. Files are not changed.',
              plan.children,
            ),
          },
          vscode.env.language,
        );
  return plan.busy ? `${detail}\n\n${t('The session is working. It is stopped first.')}` : detail;
}

/** The delete modal of a plan: whether the user confirmed. */
async function confirmDelete(plan: SessionPlan): Promise<boolean> {
  const label = plan.busy ? t('Stop and Delete') : t('Delete');
  const answer = await vscode.window.showWarningMessage(
    t('Delete the session "{0}"?', plan.title),
    { modal: true, detail: deleteDetail(plan) },
    label,
  );
  return answer === label;
}

/**
 * SPEC-SES-02 Delete (FR-SES-11): a modal that names the title and the number of child sessions;
 * "Stop and Delete" while the session works (decision 7.2). The chat editors of the session and of
 * its children close afterwards.
 */
async function remove(deps: ManageCommandDeps, target: unknown): Promise<void> {
  const id = await targetOf(deps, target, t('Select a session to delete'));
  if (id === undefined) return;
  // Delete in the view acts on the row with the keyboard focus: a subagent's row is not deleted
  // alone, it goes with its main session (SPEC-SES-01 AC-10, decision 8). The rows are the main ones.
  if (byKey(target) && !deps.rows().some((row) => row.id === id)) return;
  let plan = deps.manager.plan(id);
  if (plan === undefined) {
    gone();
    return;
  }
  if (!(await confirmDelete(plan))) return;
  // The modal may have stood open for a while: a session that began to work or got other child
  // sessions meanwhile is asked about once more, with the numbers as they are now.
  const now = deps.manager.plan(id);
  if (now === undefined) {
    gone();
    return;
  }
  if (now.busy !== plan.busy || now.children !== plan.children) {
    plan = now;
    if (!(await confirmDelete(plan))) return;
  }
  const outcome = await deps.manager.delete(id);
  if (!outcome.ok) {
    void vscode.window.showErrorMessage(outcome.error);
    return;
  }
  deps.logger.info(
    outcome.ids.length === 1
      ? 'Deleted a session'
      : `Deleted a session and ${outcome.ids.length - 1} below it`,
  );
  deps.closeChats(outcome.ids);
}

/**
 * SPEC-SES-02 Compact (FR-SES-06): refused while the session works; else a progress Notification
 * "Compacting..." until the compaction ended (the chat editor says so too), and an error if it failed.
 */
async function compact(deps: ManageCommandDeps, target: unknown): Promise<void> {
  const id = await targetOf(deps, target, t('Select a session to compact'));
  if (id === undefined) return;
  const plan = deps.manager.plan(id);
  if (plan === undefined) {
    gone();
    return;
  }
  if (plan.busy) {
    void vscode.window.showWarningMessage(
      t('OpenCode is still working on this session. Wait for it or stop it.'),
    );
    return;
  }
  const outcome = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      // A title is text from outside: no link, no icon, no hidden character in the Notification.
      title: t('Compacting "{0}"...', notifyText(plan.title, SHOWN_TITLE_LENGTH)),
    },
    () => deps.compact(id),
  );
  if (outcome.ok) deps.logger.info('Compacted a session');
  else void vscode.window.showErrorMessage(outcome.error);
}

/**
 * The menu of the chat editor's `...` button (decision 7.1): a Quick Pick of {@link SESSION_ACTIONS}.
 * The session ID goes to the chosen command: `opencode.approvals.show` lists for that session.
 */
async function showActions(deps: ManageCommandDeps, sessionID: unknown): Promise<void> {
  const id = typeof sessionID === 'string' ? sessionID : deps.activeSessionID();
  const plan = id === undefined ? undefined : deps.manager.plan(id);
  if (id === undefined || plan === undefined) {
    void vscode.window.showInformationMessage(
      t('Open the chat editor of a session to use its actions.'),
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(
    SESSION_ACTIONS.map((action) => ({
      label: `$(${action.icon}) ${action.label()}`,
      description: action.unavailable?.(plan),
      command: action.command,
      ...(action.global === true ? { global: true } : {}),
    })),
    { placeHolder: t('Session actions') },
  );
  if (!picked) return;
  if (picked.global === true) await vscode.commands.executeCommand(picked.command);
  else await vscode.commands.executeCommand(picked.command, id);
}
