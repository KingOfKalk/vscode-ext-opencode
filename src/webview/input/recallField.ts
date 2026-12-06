// The recall of earlier messages (recall.ts) in the input box's text area: reads the key and the
// field, measures the lines the user sees, and writes the result back (FR-CHAT-24, SPEC-CHAT-18).
import { format, type ChatState } from '../state';
import { recallKey } from './recall';

/** What decides how the text of the field wraps: the mirror copies it. */
const WRAPPING = [
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'fontVariant',
  'fontStretch',
  'fontKerning',
  'letterSpacing',
  'wordSpacing',
  'textTransform',
  'textIndent',
  'tabSize',
  'lineHeight',
  'wordBreak',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
] as const;

/** Lines that start less than this many pixels apart are one line (sub-pixel layout). */
const SAME_LINE_PX = 2;

/**
 * Whether the caret is on the first and on the last line of `field` as the user sees them, a
 * wrapped line being several. The text area gives no line of its caret, so a hidden copy of its
 * text lays out with markers at the start, the caret and the end; the lines they sit on are
 * compared. The copy has the width of the text area's content box (a scroll bar excluded) and its
 * font and wrapping, and it is gone again before this returns.
 */
export function caretLines(field: HTMLTextAreaElement): { first: boolean; last: boolean } {
  const { value } = field;
  const caret = field.selectionStart;
  const mirror = document.createElement('div');
  // Empty inline elements: they take no width and no break opportunity, so the text wraps as in
  // the field, and each has a box at its place.
  const start = document.createElement('span');
  const here = document.createElement('span');
  const end = document.createElement('span');
  mirror.append(start, value.slice(0, caret), here, value.slice(caret), end);
  const computed = getComputedStyle(field);
  const style = mirror.style;
  for (const property of WRAPPING) style[property] = computed[property];
  style.position = 'absolute';
  style.visibility = 'hidden';
  style.pointerEvents = 'none';
  style.top = '0';
  style.left = '0';
  style.boxSizing = 'border-box';
  style.width = `${String(field.clientWidth)}px`;
  style.whiteSpace = 'pre-wrap';
  style.overflowWrap = 'break-word';
  mirror.setAttribute('aria-hidden', 'true');
  document.body.append(mirror);
  try {
    const top = (element: HTMLElement) => element.getBoundingClientRect().top;
    return {
      first: Math.abs(top(here) - top(start)) < SAME_LINE_PX,
      last: Math.abs(top(end) - top(here)) < SAME_LINE_PX,
    };
  } finally {
    mirror.remove();
  }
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
  let lines: { first: boolean; last: boolean } | undefined;
  const measured = () => (lines ??= caretLines(field));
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
      onFirstLine: () => measured().first,
      onLastLine: () => measured().last,
    },
    state.recall,
    state.messages.peek(),
  );
  if (!result.handled) return false;
  event.preventDefault();
  state.recall = result.recall;
  // The field and the draft change together: the draft is what `onInput` would have stored.
  field.value = result.text;
  field.setSelectionRange(result.caret, result.caret);
  state.draft.value = result.text;
  const text =
    result.said.kind === 'draft'
      ? strings.recallDraft
      : format(strings.recallMessage, String(result.said.number), String(result.said.total));
  state.inputSaid.value = { text, count: state.inputSaid.peek().count + 1 };
  changed();
  return true;
}
