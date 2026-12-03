// @vitest-environment jsdom
// SPEC-CHAT-03 (issue #97): the first block inside a quote, a list item or a cell has no top margin and the last no bottom
// margin, so the space above and below the content of a quote is the same. The computed margins
// come from the real `styles/markdown.css`: jsdom cannot read native nesting, so the sheet is
// flattened first (esbuild, in a child process: esbuild does not run inside jsdom) and the spacing
// tokens are filled in, as jsdom does not resolve `var()` in a shorthand.
import { cleanup, render } from '@testing-library/preact';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Markdown, type MarkdownContext } from '../../src/webview/markdown';

const STYLES = join(import.meta.dirname, '..', '..', 'src', 'webview', 'styles');
const CONTEXT: MarkdownContext = {
  task: 'Task',
  plainText: 'Text',
  copy: 'Copy',
  copied: 'Copied',
  copyCode: () => undefined,
};

/** The spacing tokens of `tokens.css`, by name, in px. */
function spacing(): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const match of readFileSync(join(STYLES, 'tokens.css'), 'utf8').matchAll(
    /(--oc-space-[\w-]+):\s*(\d+px)/g,
  )) {
    tokens.set(match[1] ?? '', match[2] ?? '');
  }
  return tokens;
}

/** `markdown.css` without nesting and without the spacing tokens. */
function flatSheet(): string {
  const flat = execFileSync(
    process.execPath,
    [
      '-e',
      "const { transformSync } = require('esbuild'); process.stdout.write(transformSync(require('node:fs').readFileSync(process.argv[1], 'utf8'), { loader: 'css', target: 'chrome100' }).code)",
      join(STYLES, 'markdown.css'),
    ],
    { encoding: 'utf8' },
  );
  const tokens = spacing();
  return flat.replace(
    /var\((--oc-space-[\w-]+)\)/g,
    (whole, name: string) => tokens.get(name) ?? whole,
  );
}

let style: HTMLStyleElement;
beforeAll(() => {
  style = document.createElement('style');
  style.textContent = flatSheet();
  document.head.append(style);
});
afterAll(() => {
  style.remove();
});
afterEach(cleanup);

/** The answer's text as the page draws it: `.oc-markdown` around the rendered Markdown. */
function answer(source: string): HTMLElement {
  const { container } = render(
    <div class="oc-markdown">
      <Markdown source={source} context={CONTEXT} />
    </div>,
  );
  return container.firstElementChild as HTMLElement;
}

/** The bottom margin of `element`, in px. */
const bottom = (element: Element): number =>
  Number.parseFloat(getComputedStyle(element).marginBottom);
/** The top margin of `element`, in px. */
const top = (element: Element): number => Number.parseFloat(getComputedStyle(element).marginTop);
/** The block children of `element`. */
const children = (element: Element): Element[] => [...element.children];
const quotes = (root: ParentNode): HTMLElement[] => [
  ...root.querySelectorAll<HTMLElement>('[data-oc-id="chat.md-blockquote"]'),
];

/** The gap between blocks the quote's own text keeps: the token `--oc-space-2`. */
const GAP = Number.parseFloat(spacing().get('--oc-space-2') ?? '');

describe('the sheet', () => {
  it('is what makes the difference: without its rule the last block keeps the gap', () => {
    const rule = /\.oc-markdown :is\(blockquote, li, td, th\) > :last-child \{[^}]*\}/;
    expect(rule.test(style.textContent ?? '')).toBe(true);
    const root = answer('> text');
    const paragraph = root.querySelector('p') as Element;
    expect(GAP).toBeGreaterThan(0);
    expect(bottom(paragraph)).toBe(0);
    const control = document.createElement('style');
    control.textContent = (style.textContent ?? '').replace(rule, '');
    style.disabled = true;
    document.head.append(control);
    expect(bottom(paragraph)).toBe(GAP);
    control.remove();
    style.disabled = false;
    expect(bottom(paragraph)).toBe(0);
  });
});

describe('a quote (SPEC-CHAT-03, #97)', () => {
  it('0: an empty quote has no content and no margin of its own to keep', () => {
    const root = answer('>\n\nafter');
    const [quote] = quotes(root);
    expect(quote?.children).toHaveLength(0);
    // It is followed by a paragraph, so its own gap stays.
    expect(bottom(quote as Element)).toBe(GAP);
  });

  it('1: the only paragraph has no bottom margin', () => {
    const [quote] = quotes(answer('> quoted'));
    expect(children(quote as Element).map((child) => bottom(child))).toEqual([0]);
  });

  it('n: the paragraphs keep their gap, the last one has none', () => {
    const [quote] = quotes(answer('> one\n>\n> two\n>\n> three'));
    expect(children(quote as Element).map((child) => bottom(child))).toEqual([GAP, GAP, 0]);
  });

  it('a list at the end of a quote has no bottom margin, its items keep theirs apart', () => {
    const [quote] = quotes(answer('> intro\n>\n> - a\n> - b'));
    expect(children(quote as Element).map((child) => [child.tagName, bottom(child)])).toEqual([
      ['P', GAP],
      ['UL', 0],
    ]);
  });

  it('a code block at the end of a quote has no bottom margin', () => {
    const [quote] = quotes(answer('> intro\n>\n> ```ts\n> const a = 1;\n> ```'));
    const blocks = children(quote as Element);
    expect(
      blocks.map((child) => [child.getAttribute('data-oc-id') ?? child.tagName, bottom(child)]),
    ).toEqual([
      ['chat.md-paragraph', GAP],
      ['chat.code-block', 0],
    ]);
  });

  it('a quote inside a quote: the inner one has no bottom margin, the outer text keeps its gap', () => {
    const [outer, inner] = quotes(answer('> outer\n>\n> > inner'));
    expect(children(outer as Element).map((child) => bottom(child))).toEqual([GAP, 0]);
    expect(children(inner as Element).map((child) => bottom(child))).toEqual([0]);
  });

  it('a quote at the end of the answer, and one before more text', () => {
    const root = answer('> first\n\nbetween\n\n> second');
    const [first, second] = quotes(root);
    expect(bottom(first as Element)).toBe(GAP);
    expect(bottom(second as Element)).toBe(0);
    // The paragraph inside either: no margin at its bottom.
    expect(bottom(first?.firstElementChild as Element)).toBe(0);
    expect(bottom(second?.firstElementChild as Element)).toBe(0);
  });

  it('very large: a very long wrapping line is one paragraph without a margin', () => {
    const [quote] = quotes(answer(`> ${'word '.repeat(20_000)}`));
    expect(quote?.children).toHaveLength(1);
    expect(bottom(quote?.firstElementChild as Element)).toBe(0);
  });

  it('very large: 1000 paragraphs, only the last one has no margin', () => {
    const source = Array.from({ length: 1000 }, (_, index) => `> paragraph ${String(index)}`).join(
      '\n>\n',
    );
    const [quote] = quotes(answer(source));
    const margins = children(quote as Element).map((child) => bottom(child));
    expect(margins).toHaveLength(1000);
    expect(margins.slice(0, -1).every((margin) => margin === GAP)).toBe(true);
    expect(margins.at(-1)).toBe(0);
  });
});

describe('a list item (SPEC-CHAT-03, #97)', () => {
  const items = (root: ParentNode): HTMLElement[] => [...root.querySelectorAll<HTMLElement>('li')];

  it('0: a list without an item has none to measure; an empty item has no content', () => {
    const [item] = items(answer('-\n- b'));
    expect(item?.children).toHaveLength(0);
  });

  it('1: a loose item with one paragraph has no bottom margin on it', () => {
    const root = answer('- a\n\n- b');
    const found = items(root);
    expect(found).toHaveLength(2);
    for (const item of found) expect(children(item).map((child) => bottom(child))).toEqual([0]);
  });

  it('n: a loose item with several paragraphs keeps the gap between them', () => {
    const [item] = items(answer('- one\n\n  two\n\n  three\n\n- next'));
    expect(children(item as Element).map((child) => bottom(child))).toEqual([GAP, GAP, 0]);
  });

  it('a tight item has no paragraph; a nested list at its end has no bottom margin', () => {
    const [outer] = items(answer('- a\n  - b\n  - c\n- d'));
    expect(children(outer as Element).map((child) => [child.tagName, bottom(child)])).toEqual([
      ['UL', 0],
    ]);
  });

  it('a list at the end of the answer, and one before more text', () => {
    const root = answer('- a\n- b\n\nafter');
    expect(bottom(root.querySelector('ul') as Element)).toBe(GAP);
  });

  it('very large: 1000 loose items, each with a last block without margin', () => {
    const source = Array.from({ length: 1000 }, (_, index) => `- item ${String(index)}`).join(
      '\n\n',
    );
    const found = items(answer(source));
    expect(found).toHaveLength(1000);
    expect(found.every((item) => bottom(item.lastElementChild as Element) === 0)).toBe(true);
  });

  it('very large: a very long wrapping item', () => {
    const [item] = items(answer(`- ${'word '.repeat(20_000)}\n\n  second`));
    expect(children(item as Element).map((child) => bottom(child))).toEqual([GAP, 0]);
  });
});

describe('a table cell (SPEC-CHAT-03, #97)', () => {
  it('Markdown cells hold inline content only: nothing in them has a margin to leave', () => {
    const root = answer('| a | b |\n| - | - |\n| `c` | d |');
    expect(root.querySelectorAll('td p, th p')).toHaveLength(0);
    expect(root.querySelectorAll('td, th')).toHaveLength(4);
  });

  it('a block at the end of a cell has no bottom margin, a block before it keeps its gap', () => {
    // No Markdown makes it (a cell is inline), but the sheet answers for it all the same.
    const root = answer('');
    root.innerHTML =
      '<table class="oc-table"><tbody><tr><th><p>one</p><p>two</p></th><td><p>only</p></td></tr></tbody></table>';
    const paragraphs = [...root.querySelectorAll('p')];
    expect(paragraphs.map((paragraph) => bottom(paragraph))).toEqual([GAP, 0, 0]);
  });
});

describe('the first block (SPEC-CHAT-03, #97)', () => {
  const HEADING_GAP = Number.parseFloat(spacing().get('--oc-space-1') ?? '');

  it('is what makes the difference: without its rule a heading first in a quote keeps its top margin', () => {
    const rule = /\.oc-markdown :is\(blockquote, li, td, th\) > :first-child \{[^}]*\}/;
    expect(rule.test(style.textContent ?? '')).toBe(true);
    const heading = quotes(answer('> # Title\n>\n> text'))[0]?.firstElementChild as Element;
    expect(top(heading)).toBe(0);
    const control = document.createElement('style');
    control.textContent = (style.textContent ?? '').replace(rule, '');
    style.disabled = true;
    document.head.append(control);
    expect(top(heading)).toBe(GAP);
    control.remove();
    style.disabled = false;
    expect(top(heading)).toBe(0);
  });

  it('1: a heading first in a quote has no top margin, and keeps the gap below it', () => {
    const [quote] = quotes(answer('> # Title\n>\n> text'));
    expect(
      children(quote as Element).map((child) => [child.tagName, top(child), bottom(child)]),
    ).toEqual([
      ['H3', 0, HEADING_GAP],
      ['P', 0, 0],
    ]);
  });

  it('1: a heading alone in a quote has no margin at either end', () => {
    const [quote] = quotes(answer('> # Title'));
    expect(
      children(quote as Element).map((child) => [child.tagName, top(child), bottom(child)]),
    ).toEqual([['H3', 0, 0]]);
  });

  it('n: a heading in the middle of a quote keeps both margins', () => {
    const [quote] = quotes(answer('> one\n>\n> # Title\n>\n> two'));
    expect(
      children(quote as Element).map((child) => [child.tagName, top(child), bottom(child)]),
    ).toEqual([
      ['P', 0, GAP],
      ['H3', GAP, HEADING_GAP],
      ['P', 0, 0],
    ]);
  });

  it('a quote first in a quote has no top margin, and a heading first in the inner one has none either', () => {
    const [outer, inner] = quotes(answer('> > # Inner title\n> >\n> > inner\n>\n> outer'));
    expect(
      children(outer as Element).map((child) => [child.tagName, top(child), bottom(child)]),
    ).toEqual([
      ['BLOCKQUOTE', 0, GAP],
      ['P', 0, 0],
    ]);
    expect(top(inner?.firstElementChild as Element)).toBe(0);
  });

  it('0: an empty quote has no first block', () => {
    const [quote] = quotes(answer('>'));
    expect(quote?.firstElementChild).toBeNull();
  });

  it('a heading first in a loose list item has no top margin', () => {
    const [item] = [...answer('- # Title\n\n  text\n\n- next').querySelectorAll('li')];
    expect(children(item as Element).map((child) => [child.tagName, top(child)])).toEqual([
      ['H3', 0],
      ['P', 0],
    ]);
  });

  it('a heading first in a cell has no top margin', () => {
    const root = answer('');
    root.innerHTML =
      '<table class="oc-table"><tbody><tr><th><h3>one</h3><p>two</p></th></tr></tbody></table>';
    expect(top(root.querySelector('h3') as Element)).toBe(0);
  });

  it('very large: 1000 paragraphs after a heading, only the heading was at risk', () => {
    const source = [
      '> # Title',
      ...Array.from({ length: 1000 }, (_, index) => `> paragraph ${String(index)}`),
    ].join('\n>\n');
    const [quote] = quotes(answer(source));
    expect(children(quote as Element)).toHaveLength(1001);
    expect(top(quote?.firstElementChild as Element)).toBe(0);
    expect(bottom(quote?.lastElementChild as Element)).toBe(0);
  });

  it('very large: a very long wrapping heading', () => {
    const [quote] = quotes(answer(`> # ${'word '.repeat(20_000)}\n>\n> text`));
    expect(top(quote?.firstElementChild as Element)).toBe(0);
  });
});

describe('the answer itself', () => {
  it('keeps the gap between blocks and none after the last one', () => {
    const root = answer('one\n\ntwo\n\n> quote');
    expect(children(root).map((child) => bottom(child))).toEqual([GAP, GAP, 0]);
  });
});
