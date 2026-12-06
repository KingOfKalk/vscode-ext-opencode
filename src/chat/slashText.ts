// How a text that is sent names a slash command (SPEC-CHAT-08), shared by the host and the webview:
// no imports, no VS Code API, no DOM.

/**
 * The name after a `/` at the very start of `text`, up to the first white space, and the rest after
 * that white space, trimmed (the argument, of any number of lines). Undefined for a text that does
 * not start with `/` (also one that starts with a space or a line break: `/` in the middle is text)
 * or has white space right after it.
 */
export function splitSlash(text: string): { name: string; text: string } | undefined {
  if (!text.startsWith('/')) return undefined;
  const space = text.slice(1).search(/\s/);
  const end = space < 0 ? text.length : space + 1;
  const name = text.slice(1, end);
  if (name === '') return undefined;
  return { name, text: text.slice(end).trim() };
}
