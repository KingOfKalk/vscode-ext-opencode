// The header line of a subagent's chat editor (SPEC-SUB-06, FR-SUB-03, issue 299): "Subagent <agent> of
// <parent>", the parent a link that opens its chat editor (`opencode.session.openParent`; the host
// reads the parent from the store, so no ID goes along). A subagent of a subagent shows the chain
// "<main> › … › <parent>": the host sends at most three names and says whether some were left out.
// A parent that is gone is plain text, "(deleted)". Nothing for a main session, and nothing while the
// host sends no strings.
import { type ChatStrings, type ViewSession, WEBVIEW_ACTIONS } from '../chat/protocol';
import { postCommand } from './commands';
import { elementProps } from './elements';
import { format, type WebviewApi } from './state';

/** The separator of the chain, and the mark of the names left out. */
const SEPARATOR = ' › ';
const LEFT_OUT = '…';

/** The names before the parent: "<main> › … › <grandparent> › ", empty when the parent is the main session. */
export function ancestorsText(chain: readonly string[], more: boolean): string {
  const names = chain.slice(0, -1);
  if (more) names.splice(1, 0, LEFT_OUT);
  return names.length === 0 ? '' : `${names.join(SEPARATOR)}${SEPARATOR}`;
}

export function ParentLine({
  session,
  strings,
  api,
}: {
  session: ViewSession;
  strings: ChatStrings;
  api: WebviewApi;
}) {
  const parent = session.parent;
  const texts = strings.subagent;
  if (!parent || !texts || session.presence !== 'known') return null;
  const name = parent.chain.at(-1) ?? '';
  const ancestors = ancestorsText(parent.chain, parent.more === true);
  return (
    <div {...elementProps('chat.parent')} class="oc-parent">
      <span {...elementProps('chat.parent-prefix')}>{`${format(texts.of, parent.agent)} `}</span>
      {ancestors !== '' && <span {...elementProps('chat.parent-ancestors')}>{ancestors}</span>}
      {parent.deleted === true || name === '' ? (
        <span {...elementProps('chat.parent-deleted')}>{texts.deleted}</span>
      ) : (
        <button
          {...elementProps('chat.parent-link')}
          class="oc-link-button oc-parent-link"
          type="button"
          title={format(texts.openParent, name)}
          onClick={() => postCommand(api, session.id, WEBVIEW_ACTIONS.openParent)}
        >
          {name}
        </button>
      )}
    </div>
  );
}
