// Text from outside in a notification (SPEC-PERM-09, SPEC-API-01; #173): no link, no icon, no
// hidden character, at most 200 characters; error types plain.
import { describe, expect, it } from 'vitest';
import {
  capText,
  codePoints,
  escapeHidden,
  hasHidden,
  NOTIFY_LENGTH,
  notifyText,
  safeType,
} from '../../src/ui/safeText';

describe('notifyText', () => {
  it('shows an empty and a short text as it is', () => {
    expect(notifyText('')).toBe('');
    expect(notifyText('Not found.')).toBe('Not found.');
  });

  it('forms no link: [x](command:y) shows with other brackets', () => {
    expect(notifyText('[x](command:y)')).toBe('［x］(command:y)');
    expect(notifyText('see [the docs](https://example.com "t")')).toBe(
      'see ［the docs］(https://example.com "t")',
    );
  });

  it('draws no icon', () => {
    expect(notifyText('$(check) done $(sync~spin)')).toBe('\\$(check) done \\$(sync~spin)');
    expect(notifyText('costs $5')).toBe('costs $5');
  });

  it('shows newlines, bidi and other hidden characters as escapes', () => {
    expect(notifyText('one\ntwo\r\n\tthree')).toBe('one\\ntwo\\r\\n\\tthree');
    expect(notifyText('txt.\u202Eexe')).toBe('txt.\\u{202E}exe');
    expect(notifyText('a\u0085b\u2028c')).toBe('a\\u{0085}b\\u{2028}c');
  });

  it('cuts a 10,000-character message after 200 characters', () => {
    const text = notifyText('a'.repeat(10_000));
    expect(text).toBe(`${'a'.repeat(NOTIFY_LENGTH)}…`);
  });

  it('counts the escapes: 1,000 hidden characters stay within 200', () => {
    const text = notifyText('\u202E'.repeat(1000));
    expect(text.length).toBeLessThanOrEqual(NOTIFY_LENGTH + 1);
    expect(text).toBe(`${'\\u{202E}'.repeat(25)}…`);
  });
});

describe('capText and escapeHidden', () => {
  it('cuts at the last part that fits, never inside a surrogate pair, and counts code points', () => {
    const token = /[\s\S]/gu;
    expect(capText('ab😀c', 3, token, (part) => part)).toEqual({ text: 'ab…', cut: 2 });
    expect(capText('ab😀c', 4, token, (part) => part)).toEqual({ text: 'ab😀…', cut: 1 });
    expect(capText('', 0, token, (part) => part)).toEqual({ text: '', cut: 0 });
    expect(codePoints('a😀\uD800')).toBe(3);
  });

  it('escapes what is hidden and leaves the rest', () => {
    expect(escapeHidden('a')).toBe('a');
    expect(escapeHidden('😀')).toBe('😀');
    expect(escapeHidden('\uD800')).toBe('\\u{D800}');
    expect(escapeHidden('\u{E0041}')).toBe('\\u{E0041}');
  });
});

describe('safeType', () => {
  it('keeps a plain type and replaces anything else', () => {
    expect(safeType('PermissionSavedNotFoundError')).toBe('PermissionSavedNotFoundError');
    expect(safeType('a.b:c-d_e')).toBe('a.b:c-d_e');
    expect(safeType('')).toBe('Error');
    expect(safeType('x'.repeat(65))).toBe('Error');
    expect(safeType('[x](command:y)')).toBe('Error');
    expect(safeType('two\nlines')).toBe('Error');
    expect(safeType(42)).toBe('Error');
    expect(safeType(undefined)).toBe('Error');
  });
});

describe('hasHidden (#169)', () => {
  it('finds one hidden character anywhere: control, bidi, zero-width, BOM, a Unicode tag, a lone surrogate', () => {
    for (const char of [
      '\u0000',
      '\t',
      '\n',
      '\u007F',
      '\u0085',
      '\u200B',
      '\u200D',
      '\u202E',
      '\u2066',
      '\u2028',
      '\uFEFF',
      String.fromCodePoint(0xe0041),
      '\uD800',
    ]) {
      expect(hasHidden(`a${char}b`)).toBe(true);
    }
  });

  it('0, 1 and very many plain characters have none', () => {
    expect(hasHidden('')).toBe(false);
    expect(hasHidden('a')).toBe(false);
    expect(hasHidden('src/Übersicht 数据 😀.ts'.repeat(10_000))).toBe(false);
    expect(hasHidden(`${'a'.repeat(100_000)}\u202E`)).toBe(true);
  });
});
