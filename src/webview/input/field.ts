// Writing into the input box's text area as typing would (SPEC-CHAT-02, SPEC-CHAT-18).

/**
 * Puts `text` in place of `start` to `end` of the field as typing would, so that the browser's
 * undo (Ctrl+Z) brings back what the text area held; where the browser cannot, or does not give
 * the text, it sets the value. The caret ends after `text`.
 */
export function replaceRange(
  field: HTMLTextAreaElement,
  start: number,
  end: number,
  text: string,
): void {
  const value = field.value;
  const expected = value.slice(0, start) + text + value.slice(end);
  field.setSelectionRange(start, end);
  let written: boolean;
  try {
    written =
      typeof document.execCommand === 'function' &&
      (text === ''
        ? start === end || document.execCommand('delete')
        : document.execCommand('insertText', false, text));
  } catch {
    written = false;
  }
  if (!written || field.value !== expected) field.value = expected;
  const caret = start + text.length;
  field.setSelectionRange(caret, caret);
}
