// `opencode.subagents.show` (SPEC-SUB-04, FR-SUB-02, FR-UI-01, issue 301): a Quick Pick of the running
// subagents of a chat's session, from the Command Palette. It lists what the "N agents" pill's list
// lists (`runningAgents`), with more rows (the Quick Pick filters and scrolls itself); choosing one
// opens its chat editor with `opencode.subagent.open` for the chat's session, which checks that it
// is a descendant. The names and tasks are outside text: they go through `pickText`, so a `$(icon)`
// in them stays text and hidden characters show as escapes.
import * as vscode from 'vscode';
import { COMMANDS } from '../ids';
import { plural } from '../plural';
import { pickText } from '../ui/safeText';
import { type RunningAgentsSource, runningAgents } from './runningAgents';

const t = vscode.l10n.t;

/** The Quick Pick lists this many subagents at most; the title says how many more run. */
export const MAX_PICK_ROWS = 1000;

/** The longest label or description of an entry, in UTF-16 units. */
const PICK_LENGTH = 200;

interface AgentItem extends vscode.QuickPickItem {
  id: string;
}

/**
 * Shows the Quick Pick of the running subagents below `sessionID`, or says there are none; the
 * subagent picked opens in its own chat editor. Resolves to whether one was opened.
 */
export async function showRunningAgents(
  store: RunningAgentsSource & { descendants(id: string): { id: string }[] },
  sessionID: string,
): Promise<boolean> {
  const found = runningAgents(store, sessionID, store.descendants(sessionID), MAX_PICK_ROWS);
  if (found.total === 0) {
    void vscode.window.showInformationMessage(t('No subagents are working'));
    return false;
  }
  const items: AgentItem[] = found.rows.map((row) => ({
    label: `$(${row.status === 'waiting' ? 'bell' : 'sync~spin'}) ${
      pickText(row.agent ?? t('Subagent'), PICK_LENGTH).text
    }`,
    description: row.task === undefined ? undefined : pickText(row.task, PICK_LENGTH).text,
    detail: row.status === 'waiting' ? t('Waiting for you') : t('Working...'),
    id: row.id,
  }));
  const more = found.total - found.rows.length;
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: t('Select a subagent to open'),
    title:
      more > 0
        ? plural(
            found.total,
            {
              one: t('{0} subagent running', found.total),
              other: t('{0} subagents running', found.total),
            },
            vscode.env.language,
          )
        : undefined,
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!picked) return false;
  const opened: unknown = await vscode.commands.executeCommand(COMMANDS.subagentOpen, {
    sessionID,
    childID: picked.id,
  });
  return opened === true;
}
