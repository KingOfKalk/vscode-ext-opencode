// Inline completion in the input box (SPEC-CHAT-02): where a `/` command or an `@` mention is
// being typed, and what a source of entries for it gives. Pure, no DOM. The slash commands
// (SPEC-CHAT-08) and the @-mentions (SPEC-CHAT-09) are sources; the input box (inputBox.tsx) finds
// the token at the caret, asks the source of its trigger, shows its entries in the popup
// (popup.tsx), and puts the accepted entry in place of the token.

/** The characters that start a token. */
export type Trigger = '/' | '@';

/** The text typed after the trigger is at most this long (UTF-16 code units); longer is no token. */
export const MAX_QUERY_LENGTH = 256;

/** The popup shows at most this many entries; it says how many more there are. */
export const MAX_ENTRIES = 100;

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

/** White space ends a token: a space, a tab, a line break. */
const SPACE = /\s/;

/** The characters after which `@` starts a mention: white space or an opening parenthesis. */
const isMentionBoundary = (char: string | undefined) =>
  char === undefined || char === '(' || SPACE.test(char);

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
    if (char === '@' && isMentionBoundary(value[index - 1])) {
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
    trigger: value[start] as Trigger,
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
  /** Unique among the entries the source gives at once. */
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
  key: string;
  label?: string;
  entries: readonly CompletionEntry[];
}

/** What a source has for a query: still loading, or its entries in groups (none: "No matches"). */
export type CompletionResults =
  { status: 'loading' } | { status: 'ready'; groups: readonly CompletionGroup[] };

/**
 * A source of entries for one trigger. `results` is called while rendering: a source that reads
 * signals (results from the host) makes the popup render again when they change; it may post a
 * query to the host then and say `loading` until the answer comes.
 */
export interface CompletionSource {
  readonly trigger: Trigger;
  /** The accessible name of the popup's list ("Commands", "Mentions"). */
  readonly label: string;
  results(query: string): CompletionResults;
  /** The entry was accepted and is in the text now: e.g. a chip goes with it (SPEC-CHAT-09). */
  accepted?(entry: CompletionEntry, token: Token): void;
}

/** The entries of `results` as the popup shows them: groups cut to `MAX_ENTRIES` in all. */
export interface ShownEntries {
  groups: CompletionGroup[];
  /** The entries in the order they show: the index of the active one is into this. */
  flat: CompletionEntry[];
  /** How many entries are not shown. */
  more: number;
}

/** The groups of ready results cut to `max` entries in all; empty groups are left out. */
export function shownEntries(
  groups: readonly CompletionGroup[],
  max: number = MAX_ENTRIES,
): ShownEntries {
  const shown: CompletionGroup[] = [];
  const flat: CompletionEntry[] = [];
  let more = 0;
  for (const group of groups) {
    const room = Math.max(0, max - flat.length);
    const entries = group.entries.slice(0, room);
    more += group.entries.length - entries.length;
    if (entries.length === 0) continue;
    shown.push({ ...group, entries });
    flat.push(...entries);
  }
  return { groups: shown, flat, more };
}

/** The text after accepting `entry` for `token`, and where the caret goes: after the insert. */
export function accept(
  value: string,
  token: Token,
  entry: CompletionEntry,
): { text: string; caret: number } {
  return {
    text: value.slice(0, token.start) + entry.insert + value.slice(token.end),
    caret: token.start + entry.insert.length,
  };
}
