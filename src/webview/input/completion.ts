// Inline completion in the input box (SPEC-CHAT-02): where a `/` command or an `@` mention is
// being typed, and what a source of entries for it gives. Pure, no DOM. The slash commands
// (SPEC-CHAT-08) and the @-mentions (SPEC-CHAT-09) are sources; the input box (inputBox.tsx) finds
// the token at the caret, asks the source of its trigger, shows its entries in the popup
// (popup.tsx), and puts the accepted entry in place of the token.

/** The characters that start a token. A full-width `＠` (U+FF20) is an `@` too. */
export type Trigger = '/' | '@';

/** The text typed after the trigger is at most this long (UTF-16 code units); longer is no token. */
export const MAX_QUERY_LENGTH = 256;

/** The popup shows at most this many entries; it says how many more there are. */
export const MAX_ENTRIES = 100;

/** Each group shows at least this many of its entries before the others fill the rest. */
export const MIN_GROUP_ENTRIES = 5;

/** A command or mention being typed: the trigger, where it is, and what is typed after it. */
export interface Token {
  trigger: Trigger;
  /** Where the trigger is (UTF-16 code units). */
  start: number;
  /** Where the token ends: the first white space after the caret, or the end of the text. */
  end: number;
  /** The caret the token was found at. */
  caret: number;
  /** The text between the trigger and the caret: what the source filters by. */
  query: string;
}

/** White space ends a token: a space (also the ideographic one), a tab, a line break. */
const SPACE = /\s/;

/** `@` and the full-width `＠` (U+FF20) of East Asian input methods. */
const isAt = (char: string) => char === '@' || char === '＠';

/**
 * The characters after which `@` starts a mention: white space or an opening parenthesis, also the
 * full-width `（` (U+FF08).
 */
const isMentionBoundary = (char: string | undefined) =>
  char === undefined || char === '(' || char === '（' || SPACE.test(char);

/**
 * The token at the caret of a field holding `value`, if one is being typed there: `/` at the very
 * start of the text (a command), or `@` at the start or after white space or `(` (a mention); the
 * caret after the trigger with no white space between them, and no selection. Offsets are UTF-16
 * code units, as the field gives them: a surrogate pair is two, and never a boundary. At most
 * `MAX_QUERY_LENGTH` code units are looked at on either side of the caret, so a draft of any length
 * costs the same.
 */
export function findToken(
  value: string,
  selectionStart: number,
  selectionEnd: number = selectionStart,
): Token | undefined {
  if (selectionStart !== selectionEnd) return undefined;
  const caret = selectionStart;
  if (caret < 1 || caret > value.length) return undefined;
  // Back from the caret to the trigger, over no white space.
  let start = -1;
  const limit = Math.max(0, caret - MAX_QUERY_LENGTH - 1);
  for (let index = caret - 1; index >= limit; index--) {
    const char = value[index] as string;
    if (SPACE.test(char)) return undefined;
    if (isAt(char) && isMentionBoundary(value[index - 1])) {
      start = index;
      break;
    }
    if (char === '/' && index === 0) {
      start = index;
      break;
    }
  }
  if (start < 0) return undefined;
  // On from the caret to the end of the word.
  let end = caret;
  while (end < value.length && !SPACE.test(value[end] as string)) {
    end++;
    if (end - start - 1 > MAX_QUERY_LENGTH) return undefined;
  }
  return {
    trigger: value[start] === '/' ? '/' : '@',
    start,
    end,
    caret,
    query: value.slice(start + 1, caret),
  };
}

/** Whether two tokens are the same one being typed: the same trigger at the same place. */
export const sameToken = (a: Token | undefined, b: Token | undefined): boolean =>
  a !== undefined && b !== undefined && a.trigger === b.trigger && a.start === b.start;

/** An entry of the popup. */
export interface CompletionEntry {
  /** Unique among the entries the source gives at once; the option's DOM `id` is made from it. */
  key: string;
  /** What the entry says: the command, the path, the subagent. */
  label: string;
  /** A second, muted text after the label. */
  description?: string;
  /** A codicon name, shown before the label. */
  icon?: string;
  /** The text that replaces the token, trigger included (`/compact `, `@src/a.ts `). */
  insert: string;
}

/** Entries under one heading ("Files and folders", "Subagents"); without a label, none shows. */
export interface CompletionGroup {
  /** Unique among the groups; the heading's DOM `id` is made from it. */
  key: string;
  label?: string;
  entries: readonly CompletionEntry[];
}

/**
 * What a source has for a query:
 * - `none`: the source declines it (`/usr/lib` typed as text): no popup;
 * - `loading`: nothing yet ("Loading suggestions...");
 * - `ready`: its entries in groups (none: "No matches"). With `pending`, newer ones are on their
 *   way: the popup keeps showing these meanwhile, instead of a blank "Loading" on each keystroke.
 */
export type CompletionResults =
  | { status: 'none' }
  | { status: 'loading' }
  | { status: 'ready'; groups: readonly CompletionGroup[]; pending?: boolean };

/** Where the accepted entry's text is now (UTF-16 code units, `end` exclusive). */
export interface InsertedRange {
  start: number;
  end: number;
}

/**
 * A source of entries for one trigger.
 *
 * `results` must be cheap and idempotent: the input box calls it when the query changes, inside a
 * computed signal, so it is called again only when the query or a signal it read changes (results
 * from the host). A source that asks the host posts the query then and answers `loading` (or its
 * last entries with `pending`) until the answer comes.
 */
export interface CompletionSource {
  readonly trigger: Trigger;
  /** The accessible name of the popup's list ("Commands", "Mentions"). */
  readonly label: string;
  results(query: string): CompletionResults;
  /**
   * The entry was accepted and is in the text now, at `inserted`: e.g. a chip goes with it
   * (SPEC-CHAT-09).
   */
  accepted?(entry: CompletionEntry, token: Token, inserted: InsertedRange): void;
  /** The popup of this source closed: a search on its way may be dropped. */
  closed?(): void;
}

/** The entries of `results` as the popup shows them: groups cut to `MAX_ENTRIES` in all. */
export interface ShownEntries {
  groups: CompletionGroup[];
  /** The entries in the order they show: the index of the active one is into this. */
  flat: CompletionEntry[];
  /** How many entries are not shown. */
  more: number;
}

/**
 * The groups of ready results cut to `max` entries in all; empty groups are left out. Every group
 * first gets up to `minimum` of its entries, in order, then the rest fills in order: 256 files do
 * not hide the subagents after them.
 */
export function shownEntries(
  groups: readonly CompletionGroup[],
  max: number = MAX_ENTRIES,
  minimum: number = MIN_GROUP_ENTRIES,
): ShownEntries {
  const counts = groups.map(() => 0);
  let room = max;
  for (const [index, group] of groups.entries()) {
    const take = Math.min(group.entries.length, minimum, room);
    counts[index] = take;
    room -= take;
  }
  for (const [index, group] of groups.entries()) {
    const take = Math.min(group.entries.length - (counts[index] ?? 0), room);
    counts[index] = (counts[index] ?? 0) + take;
    room -= take;
  }
  const shown: CompletionGroup[] = [];
  const flat: CompletionEntry[] = [];
  let more = 0;
  for (const [index, group] of groups.entries()) {
    const entries = group.entries.slice(0, counts[index]);
    more += group.entries.length - entries.length;
    if (entries.length === 0) continue;
    shown.push({ ...group, entries });
    flat.push(...entries);
  }
  return { groups: shown, flat, more };
}

/** Where `entry` goes in place of `token`: the caret goes to its end. */
export function insertedRange(token: Token, entry: CompletionEntry): InsertedRange {
  return { start: token.start, end: token.start + entry.insert.length };
}
