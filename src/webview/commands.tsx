// Buttons that run contributed commands through the host (FR-UI-01), shared by the app and the
// input box: the command message, and the Stop button.
import type { Ref } from 'preact';
import type { ChatStrings, ViewSession, WebviewAction } from '../chat/protocol';
import { WEBVIEW_ACTIONS } from '../chat/protocol';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import type { WebviewApi } from './state';

/** Posts the command message of a button (FR-UI-01), with the argument of its action. */
export function postCommand(
  api: WebviewApi,
  sessionID: string,
  action: WebviewAction,
  args: { text?: string; block?: string; message?: string; path?: string; item?: string } = {},
): void {
  api.postMessage({ type: 'command', command: action.command, sessionID, ...args });
}

/** The Stop buttons: in the input toolbar and in the activity row. */
type StopId = 'chat.stop' | 'chat.activity-stop';

/**
 * A Stop button (SPEC-CHAT-07): runs `opencode.chat.cancel`, which stops the session and its
 * subagents (SPEC-SUB-05). While a Stop is under way it says "Stopping..." and does nothing, and
 * so it does while not connected; `aria-disabled` keeps it focusable, so the focus stays on it. A
 * function, not a component: in the input toolbar, Stop and Send are then one `button` element,
 * which keeps the focus when the one turns into the other.
 */
export function stopButton(
  id: StopId,
  session: ViewSession,
  strings: ChatStrings,
  connected: boolean,
  api: WebviewApi,
  ref?: Ref<HTMLButtonElement>,
) {
  const stopping = session.stopping === true;
  const disabled = stopping || !connected;
  return (
    <button
      {...elementProps(id, stopping ? 'stopping' : undefined)}
      ref={ref}
      class="oc-button oc-stop-button"
      type="button"
      aria-disabled={disabled ? 'true' : undefined}
      onClick={() => {
        if (!disabled) postCommand(api, session.id, WEBVIEW_ACTIONS.cancel);
      }}
    >
      <Codicon id="chat.stop-icon" name="debug-stop" />
      {stopping ? strings.stopping : strings.stop}
    </button>
  );
}
