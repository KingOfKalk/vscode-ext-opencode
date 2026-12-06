// Recalling earlier messages in the input box with the arrow keys (FR-CHAT-24, SPEC-CHAT-18): the
// state and the decision for one key press, pure, with no DOM. The input box feeds it the key, the
// field and two questions about the caret; it answers whether the key is the recall's and what
// the field and the state become. The key order of the input box (IME composing, an open list,
// then recall, then plain keys) is kept by the caller passing `composing` and `listOpen`.

/** What the recall keeps between two key presses. */
export interface Recall {
  /**
   * The recalled message, 0 being the newest, or -1 while the field shows the draft (nothing
   * recalled, or the recalled text was edited: it is the draft then).
   */
  readonly position: number;
  /** The draft the user had before the first ArrowUp, restored past the newest message. */
  readonly draft: string;
  /** The text the recall put into the field: a field that holds anything else is edited. */
  readonly shown: string;
}

export const NOT_RECALLING: Recall = { position: -1, draft: '', shown: '' };

/** The part of a view message the recall reads. */
export interface RecallSource {
  readonly role: string;
  readonly text?: string;
}

/**
 * The messages to recall, newest first: the text of the user messages, the ones that have text.
 * Messages that follow one another with the same text show once (a message sent again and again
 * is one entry). One pass over what the webview holds; the caller asks only when a key may recall.
 */
export function recallTexts(messages: readonly RecallSource[]): string[] {
  const texts: string[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== 'user' || message.text === undefined || message.text.trim() === '') {
      continue;
    }
    if (texts.at(-1) !== message.text) texts.push(message.text);
  }
  return texts;
}

/** One key press in the input box, and the field it happened in. */
export interface RecallKey {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  /** An IME composes (`isComposing`, or keyCode 229): its keys are none of ours. */
  composing: boolean;
  /** A list of the input box (slash commands, mentions) is open: it takes the arrow keys. */
  listOpen: boolean;
  /** The text of the field, and its selection in UTF-16 code units, as the browser gives them. */
  value: string;
  selectionStart: number;
  selectionEnd: number;
  /**
   * Whether the caret is on the first / last line as the user sees it, which a wrapped line makes
   * more than a line break does. Asked only when no line break is in the way, so a very long line
   * is measured only then.
   */
  onFirstLine: () => boolean;
  onLastLine: () => boolean;
}

/** What a key press does to the field. */
export type RecallResult =
  | { handled: false }
  | {
      handled: true;
      /** The new text of the field. */
      text: string;
      /** Where the caret goes: the start after ArrowUp, the end after ArrowDown. */
      caret: number;
      recall: Recall;
      /**
       * For the screen reader: which message is shown, counted from 1 at the newest, of how many,
       * or the draft's return.
       */
      said: { kind: 'message'; number: number; total: number } | { kind: 'draft' };
    };

const NOT_HANDLED: RecallResult = { handled: false };

/**
 * What an ArrowUp or ArrowDown does (SPEC-CHAT-18). It is the recall's only on a plain press (no
 * modifier key) with the caret and no selection on the first line (up) or the last (down), outside
 * an IME composition and while no list is open. Not handled means the key keeps its default: the
 * caret moves.
 *
 * - Up: the first press keeps the draft and shows the newest message, the next ones the older
 *   ones; at the oldest the key keeps its default. The caret goes to the start, so that the next
 *   Up is on the first line again, also in a message of several lines.
 * - Down: goes towards the newest message and past it back to the draft, the caret at the end.
 *   While the field shows the draft it keeps its default.
 * - A field that holds anything but what the recall put there was edited (or the draft changed):
 *   that text is the draft, and the recall starts again from it.
 * - A message that came while an unedited recalled message shows changes no draft: the shown
 *   message is looked up again in the list, and the kept draft stays.
 */
export function recallKey(
  press: RecallKey,
  state: Recall,
  messages: readonly RecallSource[],
): RecallResult {
  const up = press.key === 'ArrowUp';
  if (!up && press.key !== 'ArrowDown') return NOT_HANDLED;
  if (press.composing || press.listOpen) return NOT_HANDLED;
  if (press.shiftKey || press.altKey || press.ctrlKey || press.metaKey) return NOT_HANDLED;
  if (press.selectionStart !== press.selectionEnd) return NOT_HANDLED;
  const caret = press.selectionStart;
  // A line break before (up) or after (down) the caret: the caret is not on that line.
  const broken = up
    ? caret > 0 && press.value.lastIndexOf('\n', caret - 1) !== -1
    : press.value.indexOf('\n', caret) !== -1;
  if (broken) return NOT_HANDLED;
  // Down goes back only from a recalled message; while the field shows the draft it keeps its default.
  if (!up && state.position < 0) return NOT_HANDLED;
  const texts = recallTexts(messages);
  // Recalling while the field still holds what the recall showed. Where that message stands in the
  // list may have moved (a message came, the list reloaded): -1 if it is no longer in it.
  const recalling = state.position >= 0 && press.value === state.shown;
  const position = !recalling
    ? -1
    : texts[state.position] === state.shown
      ? state.position
      : texts.indexOf(state.shown);
  const draft = recalling ? state.draft : press.value;
  // Down goes back only from a text the recall showed: an edited one is the draft.
  if (!up && !recalling) return NOT_HANDLED;
  // The very start is the first line and the very end the last, whatever wraps: nothing to measure.
  const atEdge = up ? caret === 0 : caret === press.value.length;
  if (!atEdge && (up ? !press.onFirstLine() : !press.onLastLine())) return NOT_HANDLED;
  if (up) {
    // None, or the oldest already: the caret moves as usual.
    if (position + 1 >= texts.length) return NOT_HANDLED;
    const text = texts[position + 1] as string;
    return {
      handled: true,
      text,
      caret: 0,
      recall: { position: position + 1, draft, shown: text },
      said: { kind: 'message', number: position + 2, total: texts.length },
    };
  }
  // The newest, or one that is no longer in the list: the draft comes back.
  if (position <= 0) {
    return {
      handled: true,
      text: draft,
      caret: draft.length,
      recall: NOT_RECALLING,
      said: { kind: 'draft' },
    };
  }
  const text = texts[position - 1] as string;
  return {
    handled: true,
    text,
    caret: text.length,
    recall: { position: position - 1, draft, shown: text },
    said: { kind: 'message', number: position, total: texts.length },
  };
}
