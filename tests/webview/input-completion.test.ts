// SPEC-CHAT-02 (#164): the pure parts of the input bar foundation: the token at the caret
// (completion.ts), the entries the popup shows, and the key order of the input box (keys.ts). The
// app's wiring is in input-bar-app.test.tsx; the popup in a real browser in the E2E fixture
// `completion`.
import { describe, expect, it } from 'vitest';
import { MAX_PROMPT_LENGTH } from '../../src/chat/protocol';
import {
  type CompletionEntry,
  type CompletionGroup,
  findToken,
  insertedRange,
  MAX_ENTRIES,
  MIN_GROUP_ENTRIES,
  MAX_QUERY_LENGTH,
  sameToken,
  shownEntries,
} from '../../src/webview/input/completion';
import { type InputKey, inputKey, moved, PAGE_ROWS } from '../../src/webview/input/keys';
import { contextItemOf, contextItemsOf as restoredContextItems } from '../../src/chat/contextItems';
import { idPart } from '../../src/webview/listbox';

/** The token of `text` with the caret at `|` (removed). */
const at = (text: string) => {
  const caret = text.indexOf('|');
  const value = text.slice(0, caret) + text.slice(caret + 1);
  return findToken(value, caret);
};

describe('the token at the caret (completion.ts)', () => {
  it('0 tokens: plain text, an empty draft, a caret at the start', () => {
    expect(at('|')).toBeUndefined();
    expect(at('hello world|')).toBeUndefined();
    expect(at('|/new')).toBeUndefined();
    expect(at('|@src')).toBeUndefined();
  });

  it('1 token: `/` at offset 0, the query up to the caret, the end at the next white space', () => {
    expect(at('/|')).toEqual({ trigger: '/', start: 0, end: 1, caret: 1, query: '' });
    expect(at('/com|')).toEqual({ trigger: '/', start: 0, end: 4, caret: 4, query: 'com' });
    expect(at('/co|mpact rest')).toEqual({
      trigger: '/',
      start: 0,
      end: 8,
      caret: 3,
      query: 'co',
    });
    // White space between the trigger and the caret: the command is typed, its argument follows.
    expect(at('/compact |')).toBeUndefined();
    expect(at('/compact src|')).toBeUndefined();
  });

  it('`/` anywhere but at offset 0 is text: after a space, on a later line, in a path', () => {
    expect(at('see /new|')).toBeUndefined();
    expect(at('first\n/new|')).toBeUndefined();
    expect(at('src/a|')).toBeUndefined();
    expect(at(' /new|')).toBeUndefined();
  });

  it('`@` at the start, after white space (a space, a tab, a line break) or `(`', () => {
    expect(at('@|')?.query).toBe('');
    expect(at('@src|')).toMatchObject({ trigger: '@', start: 0, query: 'src' });
    expect(at('look at @src/a|')).toMatchObject({ trigger: '@', start: 8, query: 'src/a' });
    expect(at('a\t@b|')).toMatchObject({ start: 2, query: 'b' });
    expect(at('a\n@b|')).toMatchObject({ start: 2, query: 'b' });
    expect(at('(see @b|)')).toMatchObject({ start: 5, query: 'b', end: 8 });
    expect(at('(@b|')).toMatchObject({ start: 1, query: 'b' });
  });

  it('`@` inside a word is text: an e-mail address, `a@b`, a `@` after `/`', () => {
    expect(at('mail me@example.com|')).toBeUndefined();
    expect(at('a@b|')).toBeUndefined();
    // A command whose query has an `@` in it stays the command.
    expect(at('/a@b|')).toMatchObject({ trigger: '/', query: 'a@b' });
  });

  it('n tokens: the one at the caret, not the others', () => {
    const value = '@a and @b and @c';
    expect(findToken(value, 2)).toMatchObject({ start: 0, query: 'a' });
    expect(findToken(value, 9)).toMatchObject({ start: 7, query: 'b' });
    expect(findToken(value, value.length)).toMatchObject({ start: 14, query: 'c' });
    expect(findToken(value, 5)).toBeUndefined();
  });

  it('a selection is no token', () => {
    expect(findToken('/new', 1, 4)).toBeUndefined();
    expect(findToken('/new', 4, 4)).toMatchObject({ query: 'new' });
  });

  it('surrogate pairs: offsets in UTF-16 code units, never a boundary', () => {
    expect(at('@😀|')).toEqual({ trigger: '@', start: 0, end: 3, caret: 3, query: '😀' });
    expect(at('😀 @a|')).toMatchObject({ start: 3, query: 'a' });
    // A pair right before `@` is no white space: no token.
    expect(at('😀@a|')).toBeUndefined();
    expect(at('/😀|x')).toMatchObject({ query: '😀', end: 4 });
  });

  it(`a query of ${String(MAX_QUERY_LENGTH)} code units is one, one more is none`, () => {
    const long = 'a'.repeat(MAX_QUERY_LENGTH);
    expect(at(`@${long}|`)?.query).toBe(long);
    expect(at(`@${long}a|`)).toBeUndefined();
    expect(at(`/${long}a|`)).toBeUndefined();
    // The word after the caret counts too.
    expect(at(`@a|${long}`)).toBeUndefined();
  });

  it(`very large: a draft of ${String(MAX_PROMPT_LENGTH)} characters costs the same`, () => {
    const big = 'word '.repeat(MAX_PROMPT_LENGTH / 5);
    const value = `${big.slice(0, MAX_PROMPT_LENGTH - 4)} @ab`;
    expect(value.length).toBe(MAX_PROMPT_LENGTH);
    const started = performance.now();
    for (let index = 0; index < 1000; index++) findToken(value, value.length);
    expect(performance.now() - started).toBeLessThan(200);
    expect(findToken(value, value.length)).toMatchObject({ trigger: '@', query: 'ab' });
    // One line without white space: looked at only near the caret.
    const line = `/${'x'.repeat(MAX_PROMPT_LENGTH - 1)}`;
    expect(findToken(line, line.length)).toBeUndefined();
    expect(findToken(line, 3)).toBeUndefined();
    expect(findToken(`/ab${' '.repeat(10)}${'y'.repeat(MAX_PROMPT_LENGTH - 13)}`, 3)).toMatchObject(
      {
        query: 'ab',
        end: 3,
      },
    );
  });

  it('a full-width ＠ is a trigger, and a full-width （ a boundary; the trigger is `@`', () => {
    expect(at('＠sr|')).toEqual({ trigger: '@', start: 0, end: 3, caret: 3, query: 'sr' });
    expect(at('見て ＠a|')?.start).toBe(3);
    expect(at('（@a|')?.query).toBe('a');
    expect(at('（＠a|')?.query).toBe('a');
    // The ideographic space ends a token too.
    expect(at('@a　b|')).toBeUndefined();
    expect(at('x＠a|')).toBeUndefined();
  });

  it('sameToken: the same trigger at the same place, whatever is typed after it', () => {
    expect(sameToken(at('@a|'), at('@ab|'))).toBe(true);
    expect(sameToken(at('@a|'), at('x @a|'))).toBe(false);
    expect(sameToken(undefined, at('@a|'))).toBe(false);
  });
});

const entry = (key: string): CompletionEntry => ({ key, label: key, insert: `@${key} ` });
const group = (key: string, count: number): CompletionGroup => ({
  key,
  label: key,
  entries: Array.from({ length: count }, (_, index) => entry(`${key}-${String(index)}`)),
});

describe('the entries the popup shows', () => {
  it('0, 1 and n entries; empty groups are left out', () => {
    expect(shownEntries([])).toEqual({ groups: [], flat: [], more: 0 });
    expect(shownEntries([group('a', 0)]).groups).toEqual([]);
    expect(shownEntries([group('a', 1)]).flat.map((each) => each.key)).toEqual(['a-0']);
    const two = shownEntries([group('a', 3), group('b', 0), group('c', 2)]);
    expect(two.groups.map((each) => each.key)).toEqual(['a', 'c']);
    expect(two.flat).toHaveLength(5);
    expect(two.more).toBe(0);
  });

  it(`very large: at most ${String(MAX_ENTRIES)} entries over all groups, the rest counted`, () => {
    const shown = shownEntries([group('a', 60), group('b', 60), group('c', 380)]);
    expect(shown.flat).toHaveLength(MAX_ENTRIES);
    // Every group its first five, then the rest in order.
    expect(shown.groups.map((each) => [each.key, each.entries.length])).toEqual([
      ['a', 60],
      ['b', 35],
      ['c', 5],
    ]);
    expect(shown.more).toBe(400);
  });

  it('256 files do not hide the subagents after them; a small group shows whole', () => {
    const shown = shownEntries([group('files', 256), group('agents', 2)]);
    expect(shown.groups.map((each) => [each.key, each.entries.length])).toEqual([
      ['files', 98],
      ['agents', 2],
    ]);
    expect(shown.more).toBe(158);
    // The order stays: the files first.
    expect(shown.flat[0]?.key).toBe('files-0');
    expect(shown.flat[98]?.key).toBe('agents-0');
  });

  it('50 groups: the first 20 show their first five each, the rest are counted', () => {
    const groups = Array.from({ length: 50 }, (_, index) => group(`g${String(index)}`, 10));
    const shown = shownEntries(groups);
    expect(shown.flat).toHaveLength(MAX_ENTRIES);
    expect(shown.groups).toHaveLength(MAX_ENTRIES / MIN_GROUP_ENTRIES);
    expect(shown.groups.every((each) => each.entries.length === MIN_GROUP_ENTRIES)).toBe(true);
    expect(shown.more).toBe(400);
  });

  it('accepting puts the insert in place of the whole token: its range, the caret at its end', () => {
    const value = 'see @src/a.ts now';
    const token = findToken(value, 7);
    if (!token) throw new Error('no token');
    expect(token.end).toBe(13);
    expect(insertedRange(token, { key: 'x', label: 'x', insert: '@src/a.ts ' })).toEqual({
      start: 4,
      end: 14,
    });
  });
});

const press = (key: string, extra: Partial<InputKey> = {}): InputKey => ({
  key,
  shiftKey: false,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  composing: false,
  popup: 'closed',
  ...extra,
});

describe('the key order of the input box (keys.ts)', () => {
  it('1: an IME that composes takes every key, in every state', () => {
    for (const popup of ['closed', 'open', 'active'] as const) {
      for (const key of ['Enter', 'Escape', 'ArrowUp', 'Tab', 'a']) {
        expect(inputKey(press(key, { composing: true, popup })), `${popup} ${key}`).toEqual({
          kind: 'ime',
        });
      }
    }
  });

  it('2: the open popup takes the list keys, Enter and Tab (with an entry), and Escape', () => {
    const active = { popup: 'active' as const };
    expect(inputKey(press('ArrowDown', active))).toEqual({ kind: 'move', move: 'next' });
    expect(inputKey(press('ArrowUp', active))).toEqual({ kind: 'move', move: 'previous' });
    expect(inputKey(press('Home', active))).toEqual({ kind: 'move', move: 'first' });
    expect(inputKey(press('End', active))).toEqual({ kind: 'move', move: 'last' });
    expect(inputKey(press('PageDown', active))).toEqual({ kind: 'move', move: 'next-page' });
    expect(inputKey(press('PageUp', active))).toEqual({ kind: 'move', move: 'previous-page' });
    expect(inputKey(press('Enter', active))).toEqual({ kind: 'accept' });
    expect(inputKey(press('Tab', active))).toEqual({ kind: 'accept' });
    expect(inputKey(press('Escape', active))).toEqual({ kind: 'close' });
  });

  it("2: an open popup without an entry (loading, no matches): the keys are the text's", () => {
    const open = { popup: 'open' as const };
    expect(inputKey(press('Enter', open))).toEqual({ kind: 'send' });
    expect(inputKey(press('Tab', open))).toEqual({ kind: 'default' });
    expect(inputKey(press('Escape', open))).toEqual({ kind: 'close' });
    // Home and End move the caret; Up and Down go on to the recall, which stands back.
    expect(inputKey(press('Home', open))).toEqual({ kind: 'default' });
    expect(inputKey(press('End', open))).toEqual({ kind: 'default' });
    expect(inputKey(press('PageDown', open))).toEqual({ kind: 'default' });
    expect(inputKey(press('ArrowDown', open))).toEqual({ kind: 'recall' });
  });

  it('2: Enter while the entries load does nothing: no send, no accept (#169); then it accepts', () => {
    for (const popup of ['open', 'active'] as const) {
      expect(inputKey(press('Enter', { popup, loading: true })), popup).toEqual({ kind: 'wait' });
    }
    // Tab, Escape and the moves keep their meaning; Shift+Enter is still a newline.
    expect(inputKey(press('Tab', { popup: 'active', loading: true }))).toEqual({ kind: 'accept' });
    expect(inputKey(press('Escape', { popup: 'open', loading: true }))).toEqual({ kind: 'close' });
    expect(inputKey(press('Enter', { popup: 'open', loading: true, shiftKey: true }))).toEqual({
      kind: 'default',
    });
    // Ready: Enter accepts the active entry, or sends when nothing matched.
    expect(inputKey(press('Enter', { popup: 'active', loading: false }))).toEqual({
      kind: 'accept',
    });
    expect(inputKey(press('Enter', { popup: 'open', loading: false }))).toEqual({ kind: 'send' });
    expect(inputKey(press('Enter', { popup: 'closed', loading: true }))).toEqual({ kind: 'send' });
  });

  it('2: with a modifier the popup takes nothing: Shift+Tab goes back, Shift+Enter is a newline', () => {
    const active = { popup: 'active' as const };
    expect(inputKey(press('Tab', { ...active, shiftKey: true }))).toEqual({ kind: 'default' });
    expect(inputKey(press('Enter', { ...active, shiftKey: true }))).toEqual({ kind: 'default' });
    expect(inputKey(press('ArrowUp', { ...active, altKey: true }))).toEqual({ kind: 'recall' });
    expect(inputKey(press('Escape', { ...active, ctrlKey: true }))).toEqual({ kind: 'default' });
  });

  it('3: without the popup, ArrowUp and ArrowDown go to the recall (which checks the lines)', () => {
    expect(inputKey(press('ArrowUp'))).toEqual({ kind: 'recall' });
    expect(inputKey(press('ArrowDown'))).toEqual({ kind: 'recall' });
  });

  it('4: plain Enter sends; with a modifier it is a newline; Escape and Tab keep their default', () => {
    expect(inputKey(press('Enter'))).toEqual({ kind: 'send' });
    for (const modifier of ['shiftKey', 'altKey', 'ctrlKey', 'metaKey'] as const) {
      expect(inputKey(press('Enter', { [modifier]: true })), modifier).toEqual({
        kind: 'default',
      });
    }
    expect(inputKey(press('Escape'))).toEqual({ kind: 'default' });
    expect(inputKey(press('Tab'))).toEqual({ kind: 'default' });
    expect(inputKey(press('Home'))).toEqual({ kind: 'default' });
    expect(inputKey(press('a'))).toEqual({ kind: 'default' });
  });

  it('moves stop at either end; a page is ten rows; an empty list stays at 0', () => {
    expect(moved('next', 0, 0)).toBe(0);
    expect(moved('next', 0, 1)).toBe(0);
    expect(moved('previous', 0, 5)).toBe(0);
    expect(moved('next', 4, 5)).toBe(4);
    expect(moved('next', 1, 5)).toBe(2);
    expect(moved('last', 0, 500)).toBe(499);
    expect(moved('first', 400, 500)).toBe(0);
    expect(moved('next-page', 0, 500)).toBe(PAGE_ROWS);
    expect(moved('next-page', 495, 500)).toBe(499);
    expect(moved('previous-page', 5, 500)).toBe(0);
  });
});

describe('context items (SPEC-CHAT-09): typed, validated when restored', () => {
  it('0, 1 and n items; anything else is none', () => {
    expect(restoredContextItems(undefined)).toEqual([]);
    expect(restoredContextItems('x')).toEqual([]);
    expect(restoredContextItems([])).toEqual([]);
    const file = { kind: 'file', uri: 'file:///w/a.ts', label: 'a.ts' };
    expect(restoredContextItems([file])).toEqual([file]);
    const items = [
      file,
      { kind: 'folder', uri: 'file:///w/src', label: 'src' },
      { kind: 'selection', uri: 'file:///w/a.ts', label: 'a.ts:3-10', start: 3, end: 10 },
      { kind: 'agent', name: 'reviewer', label: 'reviewer' },
    ];
    expect(restoredContextItems([...items, null, 1, { kind: 'x' }])).toEqual(items);
  });

  it('drops what is no item: another scheme, a bad range, empty or very long fields, extra fields', () => {
    expect(contextItemOf({ kind: 'file', uri: 'https://x/a.ts', label: 'a' })).toBeUndefined();
    expect(contextItemOf({ kind: 'file', uri: 'file:///a', label: '' })).toBeUndefined();
    expect(contextItemOf({ kind: 'file', uri: `file:///${'a'.repeat(5000)}`, label: 'a' })).toBe(
      undefined,
    );
    expect(
      contextItemOf({ kind: 'selection', uri: 'file:///a', label: 'a', start: 5, end: 3 }),
    ).toBeUndefined();
    expect(
      contextItemOf({ kind: 'selection', uri: 'file:///a', label: 'a', start: 0, end: 3 }),
    ).toBeUndefined();
    expect(contextItemOf({ kind: 'agent', name: '', label: 'a' })).toBeUndefined();
    expect(contextItemOf({ kind: 'agent', name: 'a', label: 'a', extra: 1 })).toEqual({
      kind: 'agent',
      name: 'a',
      label: 'a',
    });
  });

  it('very large: at most 100 items are kept', () => {
    const many = Array.from({ length: 1000 }, (_, index) => ({
      kind: 'agent',
      name: `a${String(index)}`,
      label: `a${String(index)}`,
    }));
    const kept = restoredContextItems(many);
    expect(kept).toHaveLength(100);
    expect(kept[99]).toMatchObject({ name: 'a99' });
  });
});

describe('DOM ids from keys (listbox.tsx)', () => {
  it('letters, digits and - stay; any other character is escaped, so two keys never meet', () => {
    expect(idPart('command-10')).toBe('command-10');
    expect(idPart('src/a.ts')).toBe('src_2f_a_2e_ts');
    expect(idPart('a b')).toBe('a_20_b');
    expect(idPart('a_20_b')).not.toBe(idPart('a b'));
    expect(idPart('😀')).toBe('_1f600_');
    expect(idPart('')).toBe('');
    const long = idPart('x'.repeat(4096));
    expect(long).toHaveLength(4096);
  });
});
