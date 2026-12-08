// The session grants button of the input toolbar (SPEC-PERM-09, FR-PERM-13; issue 177): "N session
// grants", next to the approval mode picker. It counts the grants the user gave with "Allow for this
// session" in this chat and in its subagent sessions, and opens the list of the saved approvals and
// session grants (`opencode.approvals.show`, run by the host for this chat's session), where they
// are revoked. Hidden at 0, and while the host sends no count or no strings. The count is the
// host's: a grant added or revoked comes as a new view, so the number is always the list's.
import { type ChatStrings, type ViewSession, WEBVIEW_ACTIONS } from '../chat/protocol';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import { counted } from './format';
import type { WebviewApi } from './state';

/** Over this many the button says "999+": the label stays short. */
export const MAX_GRANTS_SHOWN = 999;

/** The text of the button: "1 session grant", "7 session grants", "999+ session grants"; none at 0. */
export function grantsText(
  count: number | undefined,
  strings: ChatStrings,
  language: string,
): string | undefined {
  const texts = strings.grants;
  if (texts === undefined || count === undefined || !Number.isInteger(count) || count < 1) {
    return undefined;
  }
  return counted(
    texts.count,
    count,
    language,
    count > MAX_GRANTS_SHOWN ? `${String(MAX_GRANTS_SHOWN)}+` : String(count),
  );
}

interface Props {
  session: ViewSession;
  strings: ChatStrings;
  language: string;
  api: WebviewApi;
}

/** The button; nothing at 0 grants. */
export function GrantsButton({ session, strings, language, api }: Props) {
  const text = grantsText(session.grants, strings, language);
  if (text === undefined || strings.grants === undefined) return null;
  return (
    <div {...elementProps('chat.grants')} class="oc-picker oc-picker-fixed oc-picker-grants">
      <button
        {...elementProps('chat.grants-button')}
        class="oc-picker-button"
        type="button"
        // Its text is its name and the first line of its tooltip: the narrow toolbar shows the icon
        // only (issue 216, tokens.css).
        aria-label={text}
        title={`${text}\n${strings.grants.hint}`}
        onClick={() =>
          api.postMessage({
            type: 'command',
            command: WEBVIEW_ACTIONS.manageApprovals.command,
            sessionID: session.id,
          })
        }
      >
        <Codicon id="chat.grants-icon" name="checklist" />
        <span {...elementProps('chat.grants-text')} class="oc-picker-text">
          {text}
        </span>
      </button>
    </div>
  );
}
