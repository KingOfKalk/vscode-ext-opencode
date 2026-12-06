// The recall of earlier messages (recall.ts) in the input box's text area: reads the key and the
// field, measures the lines the user sees, and writes the result back (FR-CHAT-24, SPEC-CHAT-18).
import { format, type ChatState } from '../state';
import { recallKey } from './recall';

/** What decides how the text of the field wraps: the measuring copy takes it from the field. */
const COPIED = [
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'font-variant',
  'font-stretch',
  'font-kerning',
  'font-feature-settings',
  'font-variation-settings',
  'text-rendering',
  'letter-spacing',
  'word-spacing',
  'text-transform',
  'text-indent',
  'tab-size',
  'line-height',
  'word-break',
  'hyphens',
  'direction',
  'line-break',
  'text-wrap',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
];

/** Lines that start less than this many pixels apart are one line (sub-pixel layout). */
const SAME_LINE_PX = 2;

/**
 * Whether the caret of `field` is on the first line (`edge` 'first') or the last (`'last'`) as the
 * user sees it, a wrapped line being several. The text area gives no line of its caret, so a hidden
 * copy of the text lays out with markers and the lines they sit on are compared. Only the logical
 * line (between line breaks) that holds the caret is copied: the first one, or the last one. The
 * caret's marker wraps the character after the caret, so that a caret at a wrap point counts for
 * the line it is drawn on, the next one. The copy has the field's font and wrapping (the style
 * sheet's `oc-measure` and `COPIED`) and the width of its content box, a scroll bar excluded, and
 * it is gone again before this returns.
 */
export function caretOnEdgeLine(field: HTMLTextAreaElement, edge: 'first' | 'last'): boolean {
  const { value } = field;
  const caret = field.selectionStart;
  const from = edge === 'first' ? 0 : value.lastIndexOf('\n', caret - 1) + 1;
  const found = edge === 'first' ? value.indexOf('\n') : -1;
  const line = value.slice(from, found === -1 ? value.length : found);
  const offset = caret - from;
  // One character, a surrogate pair whole; none at the end of the line.
  const next = [...line.slice(offset, offset + 2)][0] ?? '';
  const mirror = document.createElement('div');
  mirror.className = 'oc-measure';
  mirror.setAttribute('aria-hidden', 'true');
  // Empty inline elements take no width and no break opportunity, so the text wraps as in the
  // field, and each has a box at its place.
  const start = document.createElement('span');
  const here = document.createElement('span');
  here.textContent = next;
  const end = document.createElement('span');
  mirror.append(start, line.slice(0, offset), here, line.slice(offset + next.length), end);
  const computed = getComputedStyle(field);
  for (const property of COPIED) {
    mirror.style.setProperty(property, computed.getPropertyValue(property));
  }
  mirror.style.width = `${String(field.clientWidth)}px`;
  document.body.append(mirror);
  try {
    const top = (element: HTMLElement) => element.getBoundingClientRect().top;
    return edge === 'first'
      ? Math.abs(top(here) - top(start)) < SAME_LINE_PX
      : Math.abs(top(end) - top(here)) < SAME_LINE_PX;
  } finally {
    mirror.remove();
  }
}

/**
 * Puts `text` into the field as typing would, so that the browser's undo (Ctrl+Z) brings back what
 * the text area held; where the browser cannot, or does not give the text, it sets the value.
 */
function writeText(field: HTMLTextAreaElement, text: string): void {
  if (field.value === text) return;
  field.select();
  let written: boolean;
  try {
    written =
      typeof document.execCommand === 'function' &&
      (text === ''
        ? document.execCommand('delete')
        : document.execCommand('insertText', false, text));
  } catch {
    written = false;
  }
  if (!written || field.value !== text) field.value = text;
}

/**
 * Handles an ArrowUp or ArrowDown of the input box's text area (`event.currentTarget`): recalls an
 * earlier message or brings the draft back. Returns whether it did, so that the caller leaves the
 * key alone otherwise (the caret moves as usual). `changed` is the app's "view state changed".
 */
export function recallFromKey(
  event: KeyboardEvent & { currentTarget: HTMLTextAreaElement },
  state: ChatState,
  changed: () => void,
): boolean {
  const field = event.currentTarget;
  const strings = state.strings.peek();
  if (!strings) return false;
  const result = recallKey(
    {
      key: event.key,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      composing: event.isComposing || event.keyCode === 229,
      listOpen: state.listOpen,
      value: field.value,
      selectionStart: field.selectionStart,
      selectionEnd: field.selectionEnd,
      onFirstLine: () => caretOnEdgeLine(field, 'first'),
      onLastLine: () => caretOnEdgeLine(field, 'last'),
    },
    state.recall,
    state.messages.peek(),
  );
  if (!result.handled) return false;
  event.preventDefault();
  state.recall = result.recall;
  writeText(field, result.text);
  field.setSelectionRange(result.caret, result.caret);
  // The caret is at an end of the text: show that end (a text of more than ten lines scrolls).
  field.scrollTop = result.caret === 0 ? 0 : field.scrollHeight;
  state.draft.value = result.text;
  const text =
    result.said.kind === 'draft'
      ? strings.recallDraft
      : format(strings.recallMessage, String(result.said.number), String(result.said.total));
  state.inputSaid.value = { text, count: state.inputSaid.peek().count + 1 };
  changed();
  return true;
}
