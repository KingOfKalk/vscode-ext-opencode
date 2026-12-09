// The keys of the blocks of the history (SPEC-CHAT-04): what `toggleBlock`, `showAll` and
// `toggleWhole` name, and the element IDs made from them for `aria-controls`.

/** The key of a block, for `toggleBlock`, `showAll` and `toggleWhole`: unique in the session. */
export const blockKey = (messageID: string, kind: string, id: string | number): string =>
  `${messageID}/${kind}/${String(id)}`;

/** An element ID (the `id` attribute) for `aria-controls`, from a block key. */
export const domId = (key: string): string =>
  // Every other character as `_<code point>_`, `_` too: two keys never get the same ID.
  `oc-block-${key.replace(/[^A-Za-z0-9-]/gu, (char) => `_${(char.codePointAt(0) ?? 0).toString(16)}_`)}`;

/** The block of `showChanges` that opens the changes panel at a turn's group and page (issue 254). */
export const panelBlock = (turn: string, page: number): string => blockKey(turn, 'page', page);

/** The turn and the page a `showChanges` block names, or undefined for none. */
export function panelTarget(block: unknown): { turn: string; page: number } | undefined {
  if (typeof block !== 'string') return undefined;
  const at = block.lastIndexOf('/page/');
  if (at <= 0) return undefined;
  const text = block.slice(at + '/page/'.length);
  const page = /^\d{1,9}$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(page)) return undefined;
  return { turn: block.slice(0, at), page };
}
