// The completion popup of the input box (SPEC-CHAT-02): above the box, as wide as it, the entries
// of a source for the token being typed (completion.ts) in the shared list (listbox.tsx), at most
// ten rows high (it scrolls beyond), in groups when the source gives them; a status line says
// "Loading suggestions...", "No matches" or how many more there are; it is no live region: the
// input box says these through the polite announcer (inputBox.tsx). The focus stays in the text
// area, which is the combobox of the list (ARIA 1.2: `aria-activedescendant` names the active
// entry; inputBox.tsx); a press on an entry does not take the focus from it.
import type { CompletionStrings } from '../../chat/protocol';
import { Codicon } from '../codicon';
import { elementProps } from '../elements';
import { idPart, Listbox } from '../listbox';
import { format } from '../state';
import type { CompletionEntry, CompletionResults, ShownEntries } from './completion';

/** The DOM `id` of the popup's list, for `aria-controls`. */
export const COMPLETION_LIST_ID = 'oc-completion-list';

/**
 * The DOM `id` of an entry, for `aria-activedescendant`: made from its key, so that it changes when
 * another entry becomes the active one at the same place (typing narrows the list).
 */
export const completionOptionId = (entry: CompletionEntry) =>
  `oc-completion-option-${idPart(entry.key)}`;

/** An entry and where it is in the popup. */
interface Placed {
  entry: CompletionEntry;
  index: number;
}

interface PopupProps {
  /** The accessible name of the list (the source's). */
  label: string;
  /** What the source has; never `none` (the popup is closed then). */
  results: Exclude<CompletionResults, { status: 'none' }>;
  shown: ShownEntries | undefined;
  active: number;
  strings: CompletionStrings;
  language: string;
  onHover: (index: number) => void;
  onChoose: (index: number) => void;
}

export function CompletionPopup(props: PopupProps) {
  const { results, shown, strings } = props;
  let index = 0;
  const groups = (shown?.groups ?? []).map((group) => ({
    key: group.key,
    ...(group.label === undefined ? {} : { label: group.label }),
    options: group.entries.map((entry): Placed => ({ entry, index: index++ })),
  }));
  const count = shown?.flat.length ?? 0;
  const more = shown?.more ?? 0;
  const status: { state: 'searching' | 'no-matches' | 'more'; text: string } | undefined =
    results.status === 'loading'
      ? { state: 'searching', text: strings.loading }
      : count === 0 && results.pending === true
        ? { state: 'searching', text: strings.loading }
        : count === 0
          ? { state: 'no-matches', text: strings.empty }
          : more > 0
            ? { state: 'more', text: format(strings.more, more.toLocaleString(props.language)) }
            : undefined;
  return (
    // A press in the popup (an entry, its scroll bar) leaves the focus in the text area.
    <div
      {...elementProps('chat.completion')}
      class="oc-dropdown oc-completion"
      onMouseDown={(event) => event.preventDefault()}
    >
      {count > 0 && (
        <Listbox
          ids={{
            list: 'chat.completion-list',
            option: 'chat.completion-option',
            group: 'chat.completion-group',
            groupLabel: 'chat.completion-group-label',
            groupOptions: 'chat.completion-group-options',
          }}
          id={COMPLETION_LIST_ID}
          label={props.label}
          listClass="oc-listbox oc-completion-list"
          optionClass="oc-listbox-option oc-completion-option"
          groups={groups}
          active={props.active}
          optionId={(placed) => completionOptionId(placed.entry)}
          keyOf={(placed) => placed.entry.key}
          selected={(_, at) => at === props.active}
          onHover={props.onHover}
          onChoose={props.onChoose}
          keepFocus
          render={({ entry }) => (
            <>
              <span {...elementProps('chat.completion-option-mark')} class="oc-listbox-mark">
                {entry.icon !== undefined && (
                  <Codicon id="chat.completion-option-icon" name={entry.icon} />
                )}
              </span>
              <span {...elementProps('chat.completion-option-label')} class="oc-completion-label">
                {entry.label}
              </span>
              {entry.description !== undefined && (
                <span
                  {...elementProps('chat.completion-option-description')}
                  class="oc-completion-description"
                >
                  {entry.description}
                </span>
              )}
            </>
          )}
        />
      )}
      {status && (
        <p {...elementProps('chat.completion-status', status.state)} class="oc-completion-status">
          {status.text}
        </p>
      )}
    </div>
  );
}
