// The command message of the buttons that run contributed commands through the host (FR-UI-01),
// shared by the app and the input box (the Stop button is in input/inputBox.tsx).
import type { WebviewAction } from '../chat/protocol';
import type { WebviewApi } from './state';

/** Posts the command message of a button (FR-UI-01), with the argument of its action. */
export function postCommand(
  api: WebviewApi,
  sessionID: string,
  action: WebviewAction,
  args: {
    text?: string;
    block?: string;
    message?: string;
    path?: string;
    item?: string;
    card?: string;
    call?: { message: string; part: string };
    change?: { turn: string; path: string; to?: string; task?: true };
    turn?: string;
    to?: string;
    task?: true;
    subagent?: { turn: string; to?: string; child: string };
  } = {},
): void {
  api.postMessage({ type: 'command', command: action.command, sessionID, ...args });
}
