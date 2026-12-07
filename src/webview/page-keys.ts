// The session keys of a chat editor (SPEC-SES-02, issue 202): F2 renames its session, Delete (on
// macOS Cmd+Backspace) deletes it. They are keybindings of VS Code, and VS Code's webview host
// forwards every keydown that bubbles up to the page's window to them, whatever its target and
// whether it was `defaultPrevented`; its `inputFocus` and `listFocus` are false while the focus is
// in a webview, and `activeWebviewPanelId` stays the chat editor's while the focus is elsewhere.
// So the page decides itself:
//
// - A field or a list of the page keeps these keys (`keepsKeys`): a keydown of Delete, Backspace or
//   F2 there stops at the document and never reaches VS Code (`keepSessionKeys`). The field still
//   edits its text: only the propagation stops, not the default.
// - The page tells the host whether it has the focus outside a field or a list (`trackPageFocus`,
//   the message `pageFocus`): the context key `opencode.chat.pageFocused`, which the `when` clause
//   of F2 and Delete needs. Focus in the Side Bar, the Panel, another webview or the Status Bar is
//   not in the page.

/** The keys of the session's keybindings: F2, Delete, and Backspace (Cmd+Backspace on macOS). */
const SESSION_KEYS = new Set(['Delete', 'Backspace', 'F2']);

/** A list, a menu or a dialog of the page: the pickers' lists (listbox.tsx) are `listbox`es. */
const LISTS = '[role="listbox"], [role="menu"], [role="menubar"], [role="dialog"]';

/**
 * Whether the element at `target` keeps the session keys: an `input`, a `textarea`, a `select`,
 * text that can be edited (`contenteditable`), or anything inside a list, a menu or a dialog.
 */
export function keepsKeys(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    return true;
  }
  // `isContentEditable` is not in every DOM (jsdom); the attribute is.
  if (target.closest('[contenteditable]:not([contenteditable="false"])') !== null) return true;
  return target.closest(LISTS) !== null;
}

/**
 * Stops Delete, Backspace and F2 in a field or a list of the page from reaching VS Code (they would
 * delete or rename the session). Listens on `document`, bubbling: the handlers of the field run
 * first, then this, and VS Code's listener on the window never hears the key. Returns the undo.
 */
export function keepSessionKeys(document: Document): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (SESSION_KEYS.has(event.key) && keepsKeys(event.target)) event.stopPropagation();
  };
  document.addEventListener('keydown', onKeyDown);
  return () => document.removeEventListener('keydown', onKeyDown);
}

/**
 * Tells `report` whether the page has the focus outside a field or a list: the window has it, and
 * the focused element (or the body, after a click on text) keeps no keys. Reports only changes,
 * starting from false; `report` is called once at the start if the page already has it. A focus
 * that leaves an element for no other is looked at after the current task: if it left the window,
 * the window's `blur` comes first and nothing true is reported in between. Returns the undo.
 */
export function trackPageFocus(window: Window, report: (focused: boolean) => void): () => void {
  const { document } = window;
  let windowFocused = document.hasFocus();
  let last = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const update = () => {
    clearTimeout(timer);
    timer = undefined;
    const focused = windowFocused && !keepsKeys(document.activeElement);
    if (focused === last) return;
    last = focused;
    report(focused);
  };
  const onFocusIn = () => update();
  const onFocusOut = (event: FocusEvent) => {
    // Another element of the page takes the focus: its `focusin` follows.
    if (event.relatedTarget !== null) return;
    clearTimeout(timer);
    timer = setTimeout(update, 0);
  };
  const onWindowFocus = () => {
    windowFocused = true;
    update();
  };
  const onWindowBlur = () => {
    windowFocused = false;
    update();
  };
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('focusout', onFocusOut);
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('blur', onWindowBlur);
  update();
  return () => {
    clearTimeout(timer);
    document.removeEventListener('focusin', onFocusIn);
    document.removeEventListener('focusout', onFocusOut);
    window.removeEventListener('focus', onWindowFocus);
    window.removeEventListener('blur', onWindowBlur);
  };
}
