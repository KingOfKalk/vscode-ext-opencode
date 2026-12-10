// The context chips of the input box and its `+` button (SPEC-CHAT-09, FR-CTX-05; issue 168): what goes
// with the next message, visible before it is sent.
//
// The chips row is a toolbar above the text, inside the box, named "Context" and described by its
// keys, so a screen reader passes the arrow keys through. A chip shows an icon for its kind, its
// label (a selection with its lines, `src/a.ts:3-10`), the badges "ignored" (FR-CTX-07), "unsaved"
// and "sensitive" (by its name, issue 196), and a remove button named with the badges too ("Remove
// .env, ignored, sensitive") and described by
// what they mean, without hovering. The remove buttons are one tab stop (a roving tabindex): the
// arrow keys move between them, Home and End go to the first and the last, Delete or Backspace
// removes the chip. A remove runs `opencode.chat.removeContext` through the host (FR-UI-01), naming
// the chip by a digest of its `contextKey` (`chipID`), so a row that changed meanwhile (a send, an
// add) still loses the chip meant; the host hands it back as a `run`. The focus then goes to the
// next chip's remove button, else the one before, else the text area. A long label is cut with "…",
// its whole text in the tooltip. The `+` opens the host's Quick Pick (`opencode.chat.addContext`).
// Both show only when the host sends the strings of the chips.
//
// A sent message shows its chips in the history too (`SentChips`, FR-CTX-05, issue 195): the same look
// (`ChipFace`: icon, label), read-only, so no remove button and no tab stop. A list named "Context",
// one list item per chip, which says it in words ("src/a.ts, lines 3 to 10", "subagent build").
import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { contextKey } from '../../chat/contextItems';
import {
  type ContextItem,
  type ContextStrings,
  type ViewChip,
  WEBVIEW_ACTIONS,
} from '../../chat/protocol';
import { Codicon } from '../codicon';
import { postCommand } from '../commands';
import { type ElementId, elementProps } from '../elements';
import {
  type ChatState,
  type ChipFacts,
  chipSpoken,
  chipText,
  format,
  type WebviewApi,
} from '../state';

/** The codicon of each kind of chip. */
const ICONS: Record<ContextItem['kind'], string> = {
  file: 'file',
  folder: 'folder',
  selection: 'list-selection',
  agent: 'hubot',
};

/** The element IDs of the descriptions: the keys of the row, the meaning of each badge. */
const KEYS_ID = 'oc-chips-keys';
const HINT_IDS = {
  ignored: 'oc-chip-hint-ignored',
  unsaved: 'oc-chip-hint-unsaved',
  sensitive: 'oc-chip-hint-sensitive',
  agent: 'oc-chip-hint-agent',
} as const;

/**
 * The look of a chip, shared by the chips row of the input box and the read-only row of a sent
 * message: the icon of its kind and its label (`text`), then what the row adds (its badges).
 */
function ChipFace({
  kind,
  text,
  icon,
  label,
  tooltip,
  children,
}: {
  kind: ContextItem['kind'];
  text: string;
  icon: ElementId;
  label: ElementId;
  /** The label as a tooltip, and hidden from screen readers, which hear the spoken words instead. */
  tooltip?: string;
  children?: ComponentChildren;
}) {
  return (
    <>
      <Codicon id={icon} name={ICONS[kind]} />
      <span
        {...elementProps(label)}
        class="oc-chip-label"
        title={tooltip}
        aria-hidden={tooltip === undefined ? undefined : 'true'}
      >
        {text}
      </span>
      {children}
    </>
  );
}

/**
 * The chips a sent user message went with (SPEC-CHAT-09, FR-CTX-05, issue 195), below its text: display
 * only, so no remove button, no tab stop and nothing to act on. A list named by `strings.list`
 * ("Context"), one list item per chip. A screen reader hears the words of `chipSpoken` from a
 * visually hidden span, not from an `aria-label` (a browse mode reads the text of an item), and the
 * visible label is hidden from it. The whole label is the tooltip of the visible label only: a
 * `title` on the item would be read a second time as its description. A long label is cut with "…".
 * Nothing without chips.
 */
export function SentChips({
  chips,
  strings,
  language,
}: {
  chips: readonly ViewChip[];
  strings: ContextStrings;
  language: string;
}) {
  if (chips.length === 0) return null;
  return (
    <div
      {...elementProps('chat.user-chips')}
      class="oc-chips oc-chips-sent"
      role="list"
      aria-label={strings.list}
    >
      {chips.map((chip, index) => {
        const facts: ChipFacts = chip;
        const text = chipText(facts);
        return (
          <div
            {...elementProps('chat.user-chip')}
            // A message may carry the same file twice (a path and its lines): the place tells them apart.
            key={`${String(index)}\u0000${text}`}
            class="oc-chip oc-chip-sent"
            role="listitem"
          >
            <ChipFace
              kind={chip.kind}
              text={text}
              icon="chat.user-chip-icon"
              label="chat.user-chip-label"
              tooltip={text}
            >
              {chip.sensitive === true && (
                <span
                  {...elementProps('chat.user-chip-badge', 'sensitive')}
                  class="oc-chip-badge"
                  // The spoken words below say it: hidden from screen readers like the label.
                  aria-hidden="true"
                >
                  {strings.sensitive}
                </span>
              )}
            </ChipFace>
            <span {...elementProps('chat.user-chip-spoken')} class="oc-visually-hidden">
              {chipSpoken(facts, strings, language)}
            </span>
          </div>
        );
      })}
    </div>
  );
}
/** A chip's name in a `removeContext` (its `block`): 1 to 11 of `0-9` and `a-z`. */
const CHIP_ID = /^[0-9a-z]{1,11}$/;

/**
 * The name of a chip in `removeContext` (SPEC-CHAT-09): a 53-bit digest (cyrb53) of its
 * `contextKey`, in base 36. A key can be longer than a block may be (`MAX_BLOCK_LENGTH`); two items
 * of one row with the same digest are as good as impossible, and would only remove the first.
 */
export function chipID(item: ContextItem): string {
  const key = contextKey(item);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < key.length; index++) {
    const code = key.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

interface ChipsProps {
  state: ChatState;
  api: WebviewApi;
  strings: ContextStrings;
}

/** Asks the host to remove this chip (FR-UI-01: through the command). */
function requestRemove(state: ChatState, api: WebviewApi, item: ContextItem): void {
  const sessionID = state.sessionID.peek();
  if (sessionID !== undefined) {
    postCommand(api, sessionID, WEBVIEW_ACTIONS.removeContext, { block: chipID(item) });
  }
}

/** The chips row; nothing without chips. */
export function ContextChips({ state, api, strings }: ChipsProps) {
  const items = state.contextItems.value;
  const list = useRef<HTMLDivElement>(null);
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
  const onKeyDown = (event: KeyboardEvent, index: number, item: ContextItem) => {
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
        requestRemove(state, api, item);
        break;
      default:
        return;
    }
    event.preventDefault();
    // Delete removes the chip here, not the session: VS Code's Delete keybinding of the chat
    // editor (package.json, issue 202) never sees the key.
    event.stopPropagation();
  };
  const agentHint = strings.agentHint;
  const badged = (badge: 'ignored' | 'unsaved' | 'sensitive') =>
    items.some((item) => item.kind !== 'agent' && item[badge] === true);
  return (
    <div
      {...elementProps('chat.context-chips')}
      ref={list}
      class="oc-chips"
      role="toolbar"
      aria-label={strings.list}
      aria-describedby={strings.keys === undefined ? undefined : KEYS_ID}
    >
      {strings.keys !== undefined && (
        <span {...elementProps('chat.context-chips-keys')} class="oc-visually-hidden" id={KEYS_ID}>
          {strings.keys}
        </span>
      )}
      {/* What a badge means, once for the row: the remove buttons of its chips point here. */}
      {badged('ignored') && (
        <span
          {...elementProps('chat.context-chip-hint', 'ignored')}
          class="oc-visually-hidden"
          id={HINT_IDS.ignored}
        >
          {strings.ignoredHint}
        </span>
      )}
      {badged('unsaved') && (
        <span
          {...elementProps('chat.context-chip-hint', 'unsaved')}
          class="oc-visually-hidden"
          id={HINT_IDS.unsaved}
        >
          {strings.unsavedHint}
        </span>
      )}
      {badged('sensitive') && (
        <span
          {...elementProps('chat.context-chip-hint', 'sensitive')}
          class="oc-visually-hidden"
          id={HINT_IDS.sensitive}
        >
          {strings.sensitiveHint}
        </span>
      )}
      {/* What an agent chip does (issue 169): OpenCode only stores it with the message. */}
      {agentHint !== undefined && items.some((item) => item.kind === 'agent') && (
        <span
          {...elementProps('chat.context-chip-hint', 'agent')}
          class="oc-visually-hidden"
          id={HINT_IDS.agent}
        >
          {agentHint}
        </span>
      )}
      {items.map((item, index) => {
        const text = chipText(item);
        const spoken = chipSpoken(item, strings, language);
        const ignored = item.kind !== 'agent' && item.ignored === true;
        const unsaved = item.kind !== 'agent' && item.unsaved === true;
        const sensitive = item.kind !== 'agent' && item.sensitive === true;
        const hints: string[] = [];
        if (ignored) hints.push(HINT_IDS.ignored);
        if (unsaved) hints.push(HINT_IDS.unsaved);
        if (sensitive) hints.push(HINT_IDS.sensitive);
        const agent = item.kind === 'agent' && agentHint !== undefined;
        if (agent) hints.push(HINT_IDS.agent);
        return (
          <div
            {...elementProps('chat.context-chip')}
            key={contextKey(item)}
            class="oc-chip"
            title={agent ? `${text}\n${agentHint}` : text}
          >
            <ChipFace
              kind={item.kind}
              text={text}
              icon="chat.context-chip-icon"
              label="chat.context-chip-label"
            >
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
              {sensitive && (
                <span
                  {...elementProps('chat.context-chip-badge', 'sensitive')}
                  class="oc-chip-badge"
                  title={strings.sensitiveHint}
                >
                  {strings.sensitive}
                </span>
              )}
            </ChipFace>
            <button
              {...elementProps('chat.context-chip-remove')}
              class="oc-icon-button oc-chip-remove"
              type="button"
              data-chip={chipID(item)}
              tabIndex={index === stop ? 0 : -1}
              aria-label={format(strings.remove, spoken)}
              aria-describedby={hints.length > 0 ? hints.join(' ') : undefined}
              title={format(strings.remove, spoken)}
              onFocus={() => setCurrent(index)}
              onKeyDown={(event) => onKeyDown(event, index, item)}
              onClick={() => requestRemove(state, api, item)}
            >
              <Codicon id="chat.context-chip-remove-icon" name="close" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** The `+` of the input toolbar: the host's Quick Pick of what to add (SPEC-CHAT-09). */
export function AddContextButton({
  state,
  api,
  strings,
  locked = false,
}: {
  state: ChatState;
  api: WebviewApi;
  strings: ContextStrings;
  /** A subagent that works takes no message (SPEC-SUB-06): the button does nothing. */
  locked?: boolean;
}) {
  return (
    <button
      {...elementProps('chat.context-add')}
      class="oc-picker-button oc-toolbar-icon-button"
      type="button"
      aria-label={strings.add}
      title={strings.add}
      aria-disabled={locked ? 'true' : undefined}
      onClick={() => {
        const sessionID = state.sessionID.peek();
        if (!locked && sessionID !== undefined)
          postCommand(api, sessionID, WEBVIEW_ACTIONS.addContext);
      }}
    >
      <Codicon id="chat.context-add-icon" name="add" />
    </button>
  );
}

/**
 * `removeContext` of the host (SPEC-CHAT-09): the chip `block` names (its `chipID`); without one,
 * the chip whose remove button has the focus, else the last chip. A name of no chip in the row (it
 * went meanwhile) removes nothing.
 */
export function removeChip(state: ChatState, root: HTMLElement, block: string | undefined): void {
  const active = document.activeElement;
  const focusedChip =
    active instanceof HTMLElement && root.contains(active) ? active.dataset.chip : undefined;
  if (block !== undefined && !CHIP_ID.test(block)) return;
  const named =
    block ?? (focusedChip !== undefined && CHIP_ID.test(focusedChip) ? focusedChip : undefined);
  const items = state.contextItems.peek();
  const index =
    named !== undefined ? items.findIndex((item) => chipID(item) === named) : items.length - 1;
  if (index < 0) return;
  state.removeContextAt(index, focusedChip !== undefined && named === focusedChip);
}
