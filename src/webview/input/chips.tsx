// The context chips of the input box and its `+` button (SPEC-CHAT-09, FR-CTX-05; issue 168): what goes
// with the next message, visible before it is sent.
//
// The chips row is a list above the text, inside the box. A chip shows an icon for its kind, its
// label (a selection with its lines, `src/a.ts:3-10`), the badges "ignored" (FR-CTX-07) and
// "unsaved", and a remove button named with the badges too ("Remove .env, ignored"). The remove
// buttons are one tab stop (a roving tabindex): the arrow keys move between them, Home and End go
// to the first and the last, Delete or Backspace removes the chip. A remove runs
// `opencode.chat.removeContext` through the host (FR-UI-01), which hands it back as a `run`; the focus
// then goes to the next chip's remove button, else the one before, else the text area. A long label
// is cut with "…", its whole text in the tooltip. The `+` opens the host's Quick Pick
// (`opencode.chat.addContext`). Both show only when the host sends the strings of the chips.
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { type ContextItem, type ContextStrings, WEBVIEW_ACTIONS } from '../../chat/protocol';
import { Codicon } from '../codicon';
import { postCommand } from '../commands';
import { elementProps } from '../elements';
import { type ChatState, chipSpoken, chipText, format, type WebviewApi } from '../state';

/** The codicon of each kind of chip. */
const ICONS: Record<ContextItem['kind'], string> = {
  file: 'file',
  folder: 'folder',
  selection: 'list-selection',
  agent: 'hubot',
};

interface ChipsProps {
  state: ChatState;
  api: WebviewApi;
  strings: ContextStrings;
}

/** Asks the host to remove the chip at `index` (FR-UI-01: through the command). */
function requestRemove(state: ChatState, api: WebviewApi, index: number): void {
  const sessionID = state.sessionID.peek();
  if (sessionID !== undefined) {
    postCommand(api, sessionID, WEBVIEW_ACTIONS.removeContext, { block: String(index) });
  }
}

/** The chips row; nothing without chips. */
export function ContextChips({ state, api, strings }: ChipsProps) {
  const items = state.contextItems.value;
  const list = useRef<HTMLUListElement>(null);
  /** The chip whose remove button is the row's tab stop. */
  const [current, setCurrent] = useState(0);
  const focus = state.chipFocus.value;
  // A removed chip's remove button had the focus: the next one takes it, or the text area.
  useLayoutEffect(() => {
    if (!focus) return;
    state.chipFocus.value = undefined;
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('button[data-chip]');
    const next = focus.index >= 0 ? buttons?.[focus.index] : undefined;
    if (next) next.focus();
    else state.focusRequest.value++;
  }, [state, focus]);
  if (items.length === 0) return null;
  const language = state.language.value;
  // The tab stop stays on a chip that is there.
  const stop = Math.min(Math.max(current, 0), items.length - 1);
  /** Moves the focus to the remove button of the chip at `index`. */
  const focusChip = (index: number) => {
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('button[data-chip]');
    const target = buttons?.[Math.min(Math.max(index, 0), items.length - 1)];
    target?.focus();
  };
  const onKeyDown = (event: KeyboardEvent, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        focusChip(index + 1);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        focusChip(index - 1);
        break;
      case 'Home':
        focusChip(0);
        break;
      case 'End':
        focusChip(items.length - 1);
        break;
      case 'Delete':
      case 'Backspace':
        requestRemove(state, api, index);
        break;
      default:
        return;
    }
    event.preventDefault();
  };
  return (
    <ul
      {...elementProps('chat.context-chips')}
      ref={list}
      class="oc-chips"
      aria-label={strings.list}
    >
      {items.map((item, index) => {
        const text = chipText(item);
        const spoken = chipSpoken(item, strings, language);
        const ignored = item.kind !== 'agent' && item.ignored === true;
        const unsaved = item.kind !== 'agent' && item.unsaved === true;
        return (
          <li
            {...elementProps('chat.context-chip')}
            key={`${String(index)}\u0000${text}`}
            class="oc-chip"
            title={text}
          >
            <Codicon id="chat.context-chip-icon" name={ICONS[item.kind]} />
            <span {...elementProps('chat.context-chip-label')} class="oc-chip-label">
              {text}
            </span>
            {ignored && (
              <span
                {...elementProps('chat.context-chip-badge', 'ignored')}
                class="oc-chip-badge"
                title={strings.ignoredHint}
              >
                {strings.ignored}
              </span>
            )}
            {unsaved && (
              <span
                {...elementProps('chat.context-chip-badge', 'unsaved')}
                class="oc-chip-badge"
                title={strings.unsavedHint}
              >
                {strings.unsaved}
              </span>
            )}
            <button
              {...elementProps('chat.context-chip-remove')}
              class="oc-icon-button oc-chip-remove"
              type="button"
              data-chip={String(index)}
              tabIndex={index === stop ? 0 : -1}
              aria-label={format(strings.remove, spoken)}
              title={format(strings.remove, spoken)}
              onFocus={() => setCurrent(index)}
              onKeyDown={(event) => onKeyDown(event, index)}
              onClick={() => requestRemove(state, api, index)}
            >
              <Codicon id="chat.context-chip-remove-icon" name="close" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** The `+` of the input toolbar: the host's Quick Pick of what to add (SPEC-CHAT-09). */
export function AddContextButton({
  state,
  api,
  strings,
}: {
  state: ChatState;
  api: WebviewApi;
  strings: ContextStrings;
}) {
  return (
    <button
      {...elementProps('chat.context-add')}
      class="oc-picker-button oc-toolbar-icon-button"
      type="button"
      aria-label={strings.add}
      title={strings.add}
      onClick={() => {
        const sessionID = state.sessionID.peek();
        if (sessionID !== undefined) postCommand(api, sessionID, WEBVIEW_ACTIONS.addContext);
      }}
    >
      <Codicon id="chat.context-add-icon" name="add" />
    </button>
  );
}

/**
 * `removeContext` of the host (SPEC-CHAT-09): the chip `block` names (its index); without one, the
 * chip whose remove button has the focus, else the last chip.
 */
export function removeChip(state: ChatState, root: HTMLElement, block: string | undefined): void {
  const active = document.activeElement;
  const focusedChip =
    active instanceof HTMLElement && root.contains(active) ? active.dataset.chip : undefined;
  const chip = /^\d{1,3}$/;
  // A chip the host names that is no index of this row: nothing is removed.
  if (block !== undefined && !chip.test(block)) return;
  const named =
    block ?? (focusedChip !== undefined && chip.test(focusedChip) ? focusedChip : undefined);
  const index = named !== undefined ? Number(named) : state.contextItems.peek().length - 1;
  state.removeContextAt(index, focusedChip !== undefined && String(index) === focusedChip);
}
