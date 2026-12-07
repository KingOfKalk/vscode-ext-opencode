// The key order of the input box (SPEC-CHAT-02): which of its parts a key press belongs to, the
// first match winning. Pure, no DOM; the input box (inputBox.tsx) carries the decision out.
//
// | # | State        | Keys                                        | Effect                                  |
// | 1 | IME composes | all                                         | left to the IME                         |
// | 2 | popup open   | Up, Down, Home, End, PageUp, PageDown (an entry) | move in the list                   |
// |   |              | Enter, Tab (an entry is active)             | accept it: no send, no newline          |
// |   |              | Enter (newer entries are loading)           | nothing: no send or accept (issue 169)  |
// |   |              | Escape                                      | close the popup only, no Stop           |
// | 3 | recall       | Up on the first line, Down on the last      | previous / next own message (#59)       |
// | 4 | plain        | Enter                                       | send (VS Code's keybinding)             |
// |   |              | Shift/Alt/Ctrl/Meta+Enter                   | newline (Ctrl+Enter stays free)         |
// |   |              | Escape                                      | stop while working (VS Code's binding)  |
// |   |              | Tab                                         | moves the focus, never trapped          |
//
// Rows 1 and 2 keep their keys from VS Code: the webview's host forwards every keydown that
// reaches its window (bubbling) to VS Code's keybindings, so they stop its propagation; row 2 also
// prevents the default (no newline, no caret move, no focus move). Row 4 lets Enter and Escape
// reach VS Code, whose keybindings `opencode.chat.send` and `opencode.chat.cancel` act on them.

/** A key press in the input box, as far as the order needs it. */
export interface InputKey {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  /** An IME composes (`isComposing`, or keyCode 229). */
  composing: boolean;
  /** The completion popup: closed, open, or open with an active entry to accept. */
  popup: 'closed' | 'open' | 'active';
  /**
   * The popup's source has not answered the text typed yet ("Loading suggestions...", or older
   * entries while newer ones load). Optional: false without it.
   */
  loading?: boolean;
}

/** Where a key moves in the popup's list. */
export type ListMove = 'next' | 'previous' | 'first' | 'last' | 'next-page' | 'previous-page';

/** What a key press does in the input box. */
export type KeyDecision =
  /** Row 1: the IME's; stop its propagation, nothing else. */
  | { kind: 'ime' }
  /** Row 2: move in the popup's list. */
  | { kind: 'move'; move: ListMove }
  /** Row 2: accept the active entry. */
  | { kind: 'accept' }
  /** Row 2: close the popup. */
  | { kind: 'close' }
  /**
   * Row 2: Enter while the entries load (owner decision of issue 169): it neither sends nor accepts, so
   * a fast "@src/a" and Enter never sends a half-typed mention. Kept from the text area and VS Code.
   */
  | { kind: 'wait' }
  /** Row 3: ArrowUp or ArrowDown, which the recall may take (it decides on the lines). */
  | { kind: 'recall' }
  /** Row 4: plain Enter. No newline; VS Code's keybinding sends. */
  | { kind: 'send' }
  /** Everything else keeps its default: a newline, a Stop through VS Code, Tab moving on. */
  | { kind: 'default' };

const MOVES: Record<string, ListMove> = {
  ArrowDown: 'next',
  ArrowUp: 'previous',
  Home: 'first',
  End: 'last',
  PageDown: 'next-page',
  PageUp: 'previous-page',
};

/** The decision for one key press: the first row of the order that matches. */
export function inputKey(press: InputKey): KeyDecision {
  if (press.composing) return { kind: 'ime' };
  const modified = press.shiftKey || press.altKey || press.ctrlKey || press.metaKey;
  if (press.popup !== 'closed' && !modified) {
    if (press.key === 'Escape') return { kind: 'close' };
    if (press.key === 'Enter' && press.loading === true) return { kind: 'wait' };
    // With no entry (loading, no matches) the keys are the text's: Home and End move the caret,
    // Enter sends (once the source answered: no matches) and Tab moves on, as without the popup.
    const move = MOVES[press.key];
    if (move && press.popup === 'active') return { kind: 'move', move };
    if ((press.key === 'Enter' || press.key === 'Tab') && press.popup === 'active') {
      return { kind: 'accept' };
    }
  }
  if (press.key === 'ArrowUp' || press.key === 'ArrowDown') return { kind: 'recall' };
  if (press.key === 'Enter' && !modified) return { kind: 'send' };
  return { kind: 'default' };
}

/** How many rows a page is: the rows the popup shows at most. */
export const PAGE_ROWS = 10;

/** The active index after `move` in a list of `count` entries; it stops at either end. */
export function moved(move: ListMove, active: number, count: number): number {
  if (count === 0) return 0;
  const last = count - 1;
  const next = {
    next: active + 1,
    previous: active - 1,
    first: 0,
    last,
    'next-page': active + PAGE_ROWS,
    'previous-page': active - PAGE_ROWS,
  }[move];
  return Math.min(last, Math.max(0, next));
}
