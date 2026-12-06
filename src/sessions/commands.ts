// The session commands (SPEC-SES-02, -04, SPEC-SES-06): `opencode.session.new`,
// `opencode.session.open` and `opencode.session.quickPick` (the click on the Status Bar item), plus
// the command the welcome content uses to open the user guide. What they do is in actions.ts and
// ui/sessionOverview.ts; this file connects it to the VS Code API.
import * as vscode from 'vscode';
import type { Connection } from '../api/connection';
import { COMMANDS, GUIDE_SECTIONS } from '../ids';
import type { Logger } from '../log/logger';
import type { RunningInstance } from '../instance/process';
import { notifyText, safeType } from '../ui/safeText';
import type { PickEntry } from '../ui/sessionOverview';
import type { SessionRow } from '../ui/sessionRows';
import { type CreateOutcome, createSession, type OpenTarget, type SessionOpeners } from './actions';

const t = vscode.l10n.t;

export interface SessionCommandDeps {
  connection: Connection;
  openers: SessionOpeners;
  logger: Logger;
  /** The session root folder (SPEC-INST-12). */
  rootFolder(): string;
  /** Starts the instance if needed (SPEC-INST-02, with the Workspace Trust gate). */
  ensureInstance(): Promise<RunningInstance | undefined>;
  /** The rows of the Sessions view, in its order. */
  rows(): readonly SessionRow[];
  /** The sessions of the Quick Pick in its order (SPEC-SES-04). */
  pickEntries(): readonly PickEntry[];
  /** Selects the row of a session in the Sessions view (SPEC-SES-01), without focus. */
  reveal(sessionID: string): void;
  openGuide(section: string): Promise<void>;
}

/** Text from outside in a label that VS Code reads for `$(icon)`: `\$(` stays text. */
export function escapeCodicons(text: string): string {
  return text.replace(/\$\(/g, '\\$(');
}

export function registerSessionCommands(deps: SessionCommandDeps): vscode.Disposable[] {
  const creating = { active: false };
  return [
    vscode.commands.registerCommand(COMMANDS.sessionNew, () => newSession(deps, creating)),
    vscode.commands.registerCommand(COMMANDS.sessionOpen, (sessionID?: unknown) =>
      openSession(deps, sessionID),
    ),
    vscode.commands.registerCommand(COMMANDS.sessionQuickPick, () => quickPick(deps)),
    vscode.commands.registerCommand(COMMANDS.guideOpen, (section?: unknown) => {
      // Only the anchors we know: a command link in a Markdown text must not open anything else.
      const known = Object.values<string>(GUIDE_SECTIONS);
      return deps.openGuide(typeof section === 'string' && known.includes(section) ? section : '');
    }),
  ];
}

/**
 * SPEC-SES-02 "New session": `POST /api/session` in the session root folder, then the chat editor
 * opens (through the `SessionOpeners` seam). An error from OpenCode is shown as a Notification
 * with its type and message (overview §6), never only logged. A second call while the first still
 * starts the instance or waits for OpenCode (a double click on `+`) is ignored: it would create a
 * second session.
 */
async function newSession(deps: SessionCommandDeps, creating: { active: boolean }): Promise<void> {
  if (creating.active) return;
  creating.active = true;
  let created: CreateOutcome;
  try {
    const instance = await deps.ensureInstance();
    const client = deps.connection.client;
    if (!instance || !client) return;
    created = await createSession(client, deps.rootFolder());
  } finally {
    creating.active = false;
  }
  if (!created.ok) {
    const type = safeType(created.type);
    deps.logger.warn(`Creating a session failed: ${type}`);
    // The server's text: no link, no icon, at most 200 characters (SPEC-API-01, #173).
    void vscode.window.showErrorMessage(
      t('The session could not be created: {0} ({1})', notifyText(created.message), type),
    );
    return;
  }
  deps.logger.info('Created a session');
  await deps.openers.open(created.id);
}

/**
 * SPEC-SES-02 "Open": a row click passes the session ID; from the Command Palette a Quick Pick of
 * the sessions in the order of the view asks for it.
 */
async function openSession(deps: SessionCommandDeps, sessionID: unknown): Promise<void> {
  if (typeof sessionID === 'string') {
    await openAndReveal(deps, sessionID);
    return;
  }
  const rows = deps.rows();
  if (rows.length === 0) {
    void vscode.window.showInformationMessage(t('There are no sessions yet.'));
    return;
  }
  const picked = await vscode.window.showQuickPick(
    rows.map((row) => ({
      // A title like "$(rocket) x" would draw an icon: escape the codicon syntax.
      label: `$(${row.icon}) ${escapeCodicons(row.label)}`,
      description: row.description,
      detail: row.statusText,
      id: row.id,
    })),
    { placeHolder: t('Select a session to open') },
  );
  if (picked) await openAndReveal(deps, picked.id);
}

/**
 * Opens the chat editor, then selects the row in the Sessions view (SPEC-SES-01). The view follows
 * the active chat editor, but opening the one that is active already changes nothing, so the
 * selection a user made elsewhere would stay. Nothing opened (no chat editor): nothing to select.
 */
async function openAndReveal(
  deps: SessionCommandDeps,
  sessionID: string,
  target?: OpenTarget,
): Promise<void> {
  if (await deps.openers.open(sessionID, target)) deps.reveal(sessionID);
}

/**
 * SPEC-SES-04: the click on the Status Bar item. All sessions, those waiting for the user first;
 * choosing one opens its chat editor, and for a waiting one it focuses what waits.
 */
async function quickPick(deps: SessionCommandDeps): Promise<void> {
  const entries = deps.pickEntries();
  if (entries.length === 0) {
    void vscode.window.showInformationMessage(t('There are no sessions yet.'));
    return;
  }
  const picked = await vscode.window.showQuickPick(
    entries.map((entry) => ({
      // A title like "$(rocket) x" would draw an icon: escape the codicon syntax.
      label: `$(${entry.icon}) ${escapeCodicons(entry.label)}`,
      description: escapeCodicons(entry.description),
      detail: entry.detail,
      id: entry.id,
      waiting: entry.waiting,
    })),
    { placeHolder: t('Select a session to open'), matchOnDescription: true },
  );
  if (picked) await openAndReveal(deps, picked.id, picked.waiting ? 'pending' : undefined);
}
