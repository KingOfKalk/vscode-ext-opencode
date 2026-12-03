// The virtualizer of the history (SPEC-CHAT-03, SPEC-API-10, ADR-3) and the reading of
// highlight.js output (SPEC-CHAT-03, NFR-SEC-06): pure logic, no DOM.
import { describe, expect, it } from 'vitest';
import { highlight, parseHighlighted, textOf } from '../../src/webview/highlight';
import {
  all,
  DEFAULT_HEIGHT,
  Heights,
  keyAt,
  lastRange,
  offsetOf,
  plan,
  sameRange,
  visibleRange,
} from '../../src/webview/virtual';

const keys = (count: number) => Array.from({ length: count }, (_, index) => `m${String(index)}`);

describe('Heights', () => {
  it('counts a message with its measured height, the others with the average', () => {
    const heights = new Heights();
    expect(heights.get('a')).toBe(DEFAULT_HEIGHT);
    expect(heights.set('a', 100)).toBe(true);
    expect(heights.set('b', 300)).toBe(true);
    expect(heights.get('a')).toBe(100);
    expect(heights.get('c')).toBe(200);
    // The same height, or none (not laid out), changes nothing.
    expect(heights.set('a', 100)).toBe(false);
    expect(heights.set('a', 0)).toBe(false);
    // A streaming message grows.
    expect(heights.set('b', 500)).toBe(true);
    expect(heights.get('c')).toBe(300);
    heights.keep(new Set(['a']));
    expect(heights.get('b')).toBe(100);
  });
});

describe('visibleRange', () => {
  const heights = new Heights();
  for (const key of keys(100)) heights.set(key, 100);

  it('renders the messages that overlap the viewport and the overscan, spacers for the rest', () => {
    const range = visibleRange(keys(100), heights, 5000, 500, 200);
    expect(range).toEqual({ start: 48, end: 57, before: 4800, after: 4300 });
    // The spacers and the rendered messages add up to the whole list.
    expect(range.before + (range.end - range.start) * 100 + range.after).toBe(10_000);
  });

  it('starts at the top and ends at the bottom', () => {
    expect(visibleRange(keys(100), heights, 0, 500, 200)).toEqual({
      start: 0,
      end: 7,
      before: 0,
      after: 9300,
    });
    expect(visibleRange(keys(100), heights, 9500, 500, 200)).toEqual({
      start: 93,
      end: 100,
      before: 9300,
      after: 0,
    });
  });

  it('renders the last message when scrolled past the end (the list shrank), none of an empty list', () => {
    expect(visibleRange(keys(10), heights, 50_000, 500, 200)).toEqual({
      start: 9,
      end: 10,
      before: 900,
      after: 0,
    });
    expect(visibleRange([], heights, 0, 500, 200)).toEqual({
      start: 0,
      end: 0,
      before: 0,
      after: 0,
    });
  });

  it('counts unmeasured messages with the estimate: a streaming message that grows moves the rest', () => {
    const fresh = new Heights();
    const list = keys(20);
    expect(visibleRange(list, fresh, 0, 300, 0).end).toBe(Math.ceil(300 / DEFAULT_HEIGHT));
    fresh.set('m0', 1000);
    // m0 alone fills the viewport now.
    expect(visibleRange(list, fresh, 0, 300, 0)).toMatchObject({ start: 0, end: 1 });
  });

  it('finds where a message begins, for scroll anchoring', () => {
    expect(offsetOf(keys(100), heights, 'm42')).toBe(4200);
    expect(offsetOf(keys(100), heights, 'gone')).toBeUndefined();
    // The message at an offset: where a fast scroll into a spacer lands.
    expect(keyAt(keys(100), heights, 4250)).toEqual({ key: 'm42', start: 4200 });
    expect(keyAt(keys(100), heights, 1e6)).toEqual({ key: 'm99', start: 9900 });
    expect(keyAt([], heights, 0)).toBeUndefined();
    expect(sameRange(all(3), { start: 0, end: 3, before: 0, after: 0 })).toBe(true);
    expect(sameRange(all(3), all(4))).toBe(false);
  });
});

describe('highlight.js output (NFR-SEC-06)', () => {
  it('reads escaped text and token spans into a tree whose text is the code', () => {
    const code = 'const a = "<b>" && 1;';
    const nodes = highlight(code, 'ts');
    expect(textOf(nodes)).toBe(code);
    expect(nodes[0]).toEqual({ classes: ['hljs-keyword'], children: ['const'] });
    expect(
      nodes.some((node) => typeof node !== 'string' && node.classes[0] === 'hljs-string'),
    ).toBe(true);
  });

  it('keeps the hljs-* classes only: scope suffixes and language classes are dropped', () => {
    expect(
      parseHighlighted(
        '<span class="hljs-title function_">f</span><span class="language-xml">x</span>',
      ),
    ).toEqual([
      { classes: ['hljs-title'], children: ['f'] },
      { classes: [], children: ['x'] },
    ]);
  });

  it('refuses any other markup, an unknown entity or broken nesting', () => {
    for (const html of [
      '<img src=x onerror=alert(1)>',
      '<span class="hljs-x" onclick="alert(1)">a</span>',
      '<span>a</span>',
      '<span class="hljs-x">a',
      'a</span>',
      '&nbsp;',
      '<script>alert(1)</script>',
    ]) {
      expect(parseHighlighted(html), html).toBeUndefined();
    }
    expect(textOf(parseHighlighted('&lt;b&gt; &amp; &quot;&#x27;') ?? [])).toBe('<b> & "\'');
  });

  it('shows code of an unknown language, or too long a code, as one text', () => {
    expect(highlight('<b>x</b>', 'no-such-language')).toEqual(['<b>x</b>']);
    expect(highlight('x', '')).toEqual(['x']);
    const long = 'a'.repeat(100_001);
    expect(highlight(long, 'ts')).toEqual([long]);
  });
});

describe('plan', () => {
  const heights = new Heights();
  for (const key of keys(100)) heights.set(key, 100);
  const range = visibleRange(keys(100), heights, 5000, 500, 200);

  it('renders the range between two spacers, and the focused message where it is', () => {
    expect(plan(range, keys(100), heights)).toEqual({
      before: 4800,
      items: [48, 49, 50, 51, 52, 53, 54, 55, 56],
      after: 4300,
    });
    expect(plan(range, keys(100), heights, 50).items).toHaveLength(9);
    expect(plan(range, keys(100), heights, 10)).toEqual({
      before: 1000,
      items: [10, { gap: 3700 }, 48, 49, 50, 51, 52, 53, 54, 55, 56],
      after: 4300,
    });
    expect(plan(range, keys(100), heights, 90)).toEqual({
      before: 4800,
      items: [48, 49, 50, 51, 52, 53, 54, 55, 56, { gap: 3300 }, 90],
      after: 900,
    });
  });
});

describe('lastRange', () => {
  it('renders the newest messages before the viewport is known, a spacer for the others', () => {
    const heights = new Heights();
    expect(lastRange(keys(50), heights, 20)).toEqual({
      start: 30,
      end: 50,
      before: 30 * DEFAULT_HEIGHT,
      after: 0,
    });
    expect(lastRange(keys(5), heights, 20)).toEqual({ start: 0, end: 5, before: 0, after: 0 });
  });
});
