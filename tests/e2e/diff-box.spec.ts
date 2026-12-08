// SPEC-CHG-03, issue 264: the diff box under a changed file is roomy, like VS Code's diff editor:
// an empty line between the file's row and the box, half a line of space inside it above and below
// the lines, a bar of at least a row's height whose button has an icon and a text, the editor's own
// font size and a line height of at least 1.4 times it, a gutter for five digits, a light band
// across the box for a hunk header, and at most 25 lines before it scrolls. Measured on the laid
// out page for 1, 6 and 5,000 lines, a very long line and five-digit line numbers, at 320, 800 and
// 1600 px and in the four real themes.
import { expect, test, type Page } from '@playwright/test';
import { PROTOCOL, type HostMessage } from '../../src/chat/protocol';
import { changedFile, changesTurn, init, toggleChange, toggleWholeDiff } from './fixtures';
import { openChat, type Chat } from './harness';
import { DARK_MODERN, HC_DARK, HC_LIGHT, LIGHT_MODERN, type Theme } from './themes';

const PATH = 'src/build/config.ts';

/**
 * The answer of the host to the newest diff query of `PATH` in `view`: waits until the page has
 * asked, as the host answers only a query it got, and answers with its `seq`.
 */
async function answerDiff(
  chat: Chat,
  patch: string,
  view: 'compact' | 'whole',
  extra: Partial<HostMessage> = {},
): Promise<void> {
  await expect
    .poll(async () => (await chat.posted()).some((m) => isQuery(m, view)), {
      message: 'a diff query',
    })
    .toBe(true);
  const queries = (await chat.posted()).filter((m) => isQuery(m, view));
  const seq = (queries.at(-1) as { seq: number }).seq;
  await chat.send({
    type: 'diff',
    protocol: PROTOCOL,
    seq,
    turn: 'msg_c1',
    path: PATH,
    view,
    patch,
    ...extra,
  } as HostMessage);
}

const isQuery = (message: unknown, view: string): boolean =>
  typeof message === 'object' &&
  message !== null &&
  (message as { type?: string }).type === 'diffQuery' &&
  (message as { view?: string }).view === view;

/** A patch of one hunk: `count` lines, each `text(n)`; every fifth one is changed (added, removed). */
function hunk(count: number, first: number, text: (n: number) => string): string {
  const lines = Array.from({ length: count }, (_, index) => {
    const n = first + index;
    return index % 5 === 3 ? `-${text(n)}` : index % 5 === 4 ? `+${text(n)}` : ` ${text(n)}`;
  });
  const old = lines.filter((line) => !line.startsWith('+')).length;
  const next = lines.filter((line) => !line.startsWith('-')).length;
  return [
    `@@ -${String(first)},${String(old)} +${String(first)},${String(next)} @@`,
    ...lines,
    '',
  ].join('\n');
}

interface Case {
  label: string;
  patch: string;
  extra?: Partial<HostMessage>;
  /** The lines are more than the box shows: it scrolls down. */
  scrolls?: 'down' | 'sideways' | 'no';
}

const CASES: Case[] = [
  { label: '1: one added line', patch: '@@ -0,0 +1 @@\n+export const one = 1;\n', scrolls: 'no' },
  {
    label: '6: a hunk of six lines',
    patch: hunk(6, 10, (n) => `const line${String(n)} = ${String(n)};`),
    scrolls: 'no',
  },
  {
    label: 'n: 40 lines, five-digit line numbers',
    patch: hunk(40, 12_340, (n) => `const line${String(n)} = ${String(n)};`),
    scrolls: 'down',
  },
  {
    label: 'very large: 5,000 lines, cut',
    patch: hunk(5000, 1, (n) => `const line${String(n)} = ${String(n)};`),
    extra: { moreLines: 3000 },
    scrolls: 'down',
  },
  {
    label: 'a line of 5,000 characters',
    patch: hunk(6, 10, (n) => (n === 12 ? 'x'.repeat(5000) : `const line${String(n)} = 1;`)),
    scrolls: 'sideways',
  },
];

interface Box {
  /** The row of the file above the box, and the box. */
  row: { bottom: number };
  box: { top: number; bottom: number; left: number; right: number };
  bar: { top: number; bottom: number; height: number; right: number; paddingRight: number };
  /** Open diff (issue 232): the last button of the bar, after Whole file. */
  openDiff: { height: number; right: number; text: string; iconBeforeText: boolean; left: number };
  toggle: {
    height: number;
    right: number;
    text: string;
    iconCount: number;
    iconDrawn: boolean;
    iconBeforeText: boolean;
    iconId: string | null;
  };
  lines: {
    top: number;
    bottom: number;
    left: number;
    clientWidth: number;
    clientHeight: number;
    /** The height of a scroll bar at the bottom (a line wider than the box): 0 or 10. */
    barHeight: number;
    scrollWidth: number;
    scrollHeight: number;
    paddingTop: number;
    paddingBottom: number;
    fontSize: number;
    lineHeight: number;
  };
  /** The first line that is a hunk header, and the line after it. */
  hunk: {
    left: number;
    width: number;
    top: number;
    bottom: number;
    background: string;
    next: number | undefined;
  } | null;
  lineBoxes: { top: number; bottom: number }[];
  /** A number column and the width of five digits of the same font. */
  gutter: { content: number; fiveDigits: number } | null;
  /** Texts of the lines. */
  count: number;
  /** The unit of the layout grid and the row height. */
  line: number;
  row22: number;
  editorFontSize: number;
  boxBackground: string;
}

/** Everything the checks measure, in one pass over the page. */
function measure(): Box {
  const q = <T extends Element>(selector: string, root: ParentNode = document): T => {
    const found = root.querySelector<T>(selector);
    if (!found) throw new Error(`no ${selector}`);
    return found;
  };
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;visibility:hidden;height:var(--oc-row-height)';
  const mono = document.createElement('span');
  mono.style.cssText =
    'position:absolute;visibility:hidden;font-family:var(--vscode-editor-font-family);font-size:var(--vscode-editor-font-size);white-space:pre';
  mono.textContent = '00000';
  document.body.append(probe, mono);
  const rowHeight = probe.getBoundingClientRect().height;
  const fiveDigits = mono.getBoundingClientRect().width;
  const editorFontSize = parseFloat(getComputedStyle(mono).fontSize);
  probe.remove();
  mono.remove();

  const diff = q<HTMLElement>('[data-oc-id="chat.diff"]');
  const toggle = q<HTMLElement>('[data-oc-id="chat.diff-whole-toggle"]');
  const openDiff = q<HTMLElement>('[data-oc-id="chat.diff-open-diff"]');
  const bar = q<HTMLElement>('[data-oc-id="chat.diff-bar"]');
  const row = q<HTMLElement>('[data-oc-id="chat.change-toggle"]');
  const lines = q<HTMLElement>('[data-oc-id="chat.diff-lines"]');
  const lineEls = [...lines.querySelectorAll<HTMLElement>('[data-oc-id="chat.diff-line"]')];
  const rect = (el: Element) => el.getBoundingClientRect();
  const style = getComputedStyle(lines);
  const hunkEl = lineEls.find((el) => el.getAttribute('data-oc-state') === 'hunk');
  const hunkAt = hunkEl ? lineEls.indexOf(hunkEl) : -1;
  const icon = toggle.querySelector<HTMLElement>('[data-oc-id="chat.diff-toggle-icon"]');
  const numberEl = lines.querySelector<HTMLElement>('[data-oc-id="chat.diff-number"]');
  const numberStyle = numberEl ? getComputedStyle(numberEl) : null;
  const before = icon ? getComputedStyle(icon, '::before') : null;
  const barStyle = getComputedStyle(bar);
  return {
    row: { bottom: rect(row).bottom },
    box: {
      top: rect(diff).top,
      bottom: rect(diff).bottom,
      left: rect(diff).left,
      right: rect(diff).right,
    },
    bar: {
      top: rect(bar).top,
      bottom: rect(bar).bottom,
      height: rect(bar).height,
      right: rect(bar).right,
      paddingRight: parseFloat(barStyle.paddingRight) + parseFloat(barStyle.borderRightWidth),
    },
    openDiff: {
      height: rect(openDiff).height,
      left: rect(openDiff).left,
      right: rect(openDiff).right,
      text: openDiff.innerText.trim(),
      iconBeforeText:
        openDiff.firstElementChild?.getAttribute('data-oc-id') === 'chat.diff-open-diff-icon',
    },
    toggle: {
      height: rect(toggle).height,
      right: rect(toggle).right,
      text: toggle.innerText.trim(),
      iconCount: toggle.querySelectorAll('[data-oc-id="chat.diff-toggle-icon"]').length,
      iconDrawn:
        before !== null &&
        /codicon/i.test(before.fontFamily) &&
        before.content !== 'none' &&
        icon !== null &&
        rect(icon).width > 0,
      iconBeforeText: icon !== null && icon === toggle.firstElementChild,
      iconId: icon?.getAttribute('data-oc-id') ?? null,
    },
    lines: {
      top: rect(lines).top,
      bottom: rect(lines).bottom,
      left: rect(lines).left,
      clientWidth: lines.clientWidth,
      clientHeight: lines.clientHeight,
      barHeight: lines.offsetHeight - lines.clientHeight,
      scrollWidth: lines.scrollWidth,
      scrollHeight: lines.scrollHeight,
      paddingTop: parseFloat(style.paddingTop),
      paddingBottom: parseFloat(style.paddingBottom),
      fontSize: parseFloat(style.fontSize),
      lineHeight: lineEls.length > 0 ? rect(lineEls[lineEls.length - 1] as Element).height : 0,
    },
    hunk: hunkEl
      ? {
          left: rect(hunkEl).left,
          width: rect(hunkEl).width,
          top: rect(hunkEl).top,
          bottom: rect(hunkEl).bottom,
          background: getComputedStyle(hunkEl).backgroundColor,
          next: lineEls[hunkAt + 1] ? rect(lineEls[hunkAt + 1] as Element).top : undefined,
        }
      : null,
    lineBoxes: lineEls.slice(0, 50).map((el) => ({ top: rect(el).top, bottom: rect(el).bottom })),
    gutter: numberEl
      ? {
          content:
            rect(numberEl).width -
            parseFloat(numberStyle?.paddingLeft ?? '0') -
            parseFloat(numberStyle?.paddingRight ?? '0'),
          fiveDigits,
        }
      : null,
    count: lineEls.length,
    line: parseFloat(getComputedStyle(document.body).lineHeight),
    row22: rowHeight,
    editorFontSize,
    boxBackground: getComputedStyle(diff).backgroundColor,
  };
}

/** The chat with one changed file whose diff is open and has answered with `patch`. */
async function openDiff(
  page: Page,
  theme: Theme,
  patch: string,
  extra: Partial<HostMessage> = {},
): Promise<Chat> {
  const chat = await openChat(page, theme);
  await chat.send(init({ messages: changesTurn([changedFile(PATH)]) }));
  await toggleChange(page, PATH);
  await page.locator('[data-oc-id="chat.diff"]').waitFor();
  await answerDiff(chat, patch, 'compact', extra);
  // 0 lines: the diff leaves its state `reading`, and there are no lines.
  if (patch === '') {
    await expect(page.locator('[data-oc-id="chat.diff"]')).toHaveAttribute(
      'data-oc-state',
      'compact',
    );
  } else {
    await page.locator('[data-oc-id="chat.diff-line"]').first().waitFor();
  }
  return chat;
}

/** The checks of one diff box, whatever its lines. */
function check(box: Box, label: string): void {
  const near = (actual: number, expected: number, what: string) =>
    expect(actual, `${label}: ${what}`).toBeCloseTo(expected, 0);
  // Space: an empty line between the file's row and its box.
  near(box.box.top - box.row.bottom, box.line, 'an empty line between the row and the box');
  // The bar: at least a row high, its button right-aligned with an icon and a text.
  expect(box.bar.height, `${label}: the bar is at least a row high`).toBeGreaterThanOrEqual(
    box.row22 - 0.5,
  );
  expect(box.toggle.height, `${label}: the button is at least a row high`).toBeGreaterThanOrEqual(
    box.row22 - 0.5,
  );
  expect(box.toggle.text, `${label}: the button's visible text`).toBe('Whole file');
  expect(box.toggle.iconCount, `${label}: one icon in the button`).toBe(1);
  expect(box.toggle.iconDrawn, `${label}: the icon is drawn in the icon font`).toBe(true);
  expect(box.toggle.iconBeforeText, `${label}: the icon comes first`).toBe(true);
  // Open diff (issue 232) after it, the last button, alike: it ends on the bar's right padding.
  expect(box.openDiff.text, `${label}: Open diff's visible text`).toBe('Open diff');
  expect(box.openDiff.iconBeforeText, `${label}: Open diff's icon comes first`).toBe(true);
  expect(box.openDiff.height, `${label}: Open diff is at least a row high`).toBeGreaterThanOrEqual(
    box.row22 - 0.5,
  );
  expect(box.openDiff.left, `${label}: Open diff is after Whole file`).toBeGreaterThanOrEqual(
    box.toggle.right,
  );
  expect(
    box.bar.right - box.bar.paddingRight - box.openDiff.right,
    `${label}: the last button ends on the bar's right padding`,
  ).toBeLessThan(1.5);
  // Space inside: half a line above and below the lines.
  near(box.lines.paddingTop, box.line / 2, 'half a line of padding above the lines');
  near(box.lines.paddingBottom, box.line / 2, 'half a line of padding below the lines');
  // The lines: the editor's own font size and a line height of at least 1.4 times it.
  near(box.lines.fontSize, box.editorFontSize, "the editor's font size");
  expect(
    box.lines.lineHeight,
    `${label}: a line is at least 1.4 times the font size`,
  ).toBeGreaterThanOrEqual(1.4 * box.lines.fontSize - 0.5);
  // The gutter: five digits.
  if (box.gutter) {
    expect(
      box.gutter.content,
      `${label}: a number column holds five digits`,
    ).toBeGreaterThanOrEqual(box.gutter.fiveDigits - 0.5);
  }
  // The hunk header: a band across the whole box, half a line of space below it.
  if (box.hunk) {
    near(box.hunk.left, box.lines.left, 'the hunk band starts at the box edge');
    expect(box.hunk.width, `${label}: the hunk band spans the box`).toBeGreaterThanOrEqual(
      box.lines.clientWidth - 0.5,
    );
    expect(box.hunk.background, `${label}: the hunk band is a colour of its own`).not.toBe(
      'rgba(0, 0, 0, 0)',
    );
    expect(box.hunk.background, `${label}: the band differs from the box`).not.toBe(
      box.boxBackground,
    );
    if (box.hunk.next !== undefined) {
      near(box.hunk.next - box.hunk.bottom, box.line / 2, 'half a line of space below the band');
    }
  }
}

const WIDTHS = [320, 800, 1600];

test.describe('the diff box is roomy, like VS Code’s diff editor (issue 264)', () => {
  for (const width of WIDTHS) {
    for (const each of CASES) {
      test(`${each.label}, ${String(width)} px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 1000 });
        const chat = await openDiff(page, DARK_MODERN, each.patch, each.extra);
        const box = await page.evaluate(measure);
        check(box, each.label);
        // At most 25 lines high, then it scrolls; and to the side for a long line.
        const room = 25 * box.lines.lineHeight + box.lines.paddingTop + box.lines.paddingBottom;
        expect(box.lines.clientHeight, 'at most 25 lines high').toBeLessThanOrEqual(room + 1);
        if (each.scrolls === 'down') {
          expect(box.lines.scrollHeight, 'it scrolls down').toBeGreaterThan(box.lines.clientHeight);
          expect(box.lines.clientHeight, 'the box is 25 lines high').toBeGreaterThanOrEqual(
            room - box.lines.barHeight - 2,
          );
        } else {
          expect(box.lines.scrollHeight, 'it does not scroll down').toBeLessThanOrEqual(
            box.lines.clientHeight + 1,
          );
        }
        if (each.scrolls === 'sideways') {
          expect(box.lines.scrollWidth, 'a long line scrolls sideways').toBeGreaterThan(
            box.lines.clientWidth,
          );
          // The band and the colours reach across the whole width of the scrolled box.
          const hunkWidth = await page
            .locator('[data-oc-id="chat.diff-line"][data-oc-state="hunk"]')
            .first()
            .evaluate((el) => el.getBoundingClientRect().width);
          expect(hunkWidth, 'the band spans the scrolled width').toBeGreaterThanOrEqual(
            box.lines.scrollWidth - 1,
          );
        }
        // The space below the last line, at the end of the scroll.
        const below = await page.locator('[data-oc-id="chat.diff-lines"]').evaluate((el) => {
          el.scrollTop = el.scrollHeight;
          const last = [...el.querySelectorAll('[data-oc-id="chat.diff-line"]')].at(-1);
          if (!last) throw new Error('no line');
          // The visible area ends where a scroll bar at the bottom (a long line) starts.
          return (
            el.getBoundingClientRect().top + el.clientHeight - last.getBoundingClientRect().bottom
          );
        });
        // `clientHeight` is a whole number of pixels: within 1px.
        expect(
          Math.abs(below - box.line / 2),
          'half a line of space below the last line',
        ).toBeLessThanOrEqual(1);
        expect(chat.errors, 'console errors').toEqual([]);
      });
    }
  }

  for (const theme of [LIGHT_MODERN, HC_DARK, HC_LIGHT]) {
    test(`6 lines in ${theme.name}: the same space, the band shows`, async ({ page }) => {
      const six = CASES[1];
      if (!six) throw new Error('no case');
      await openDiff(page, theme, six.patch);
      const box = await page.evaluate(measure);
      check(box, theme.name);
    });
  }

  test('0: no lines, the bar and the space below the row stay', async ({ page }) => {
    const chat = await openDiff(page, DARK_MODERN, '');
    await expect(page.locator('[data-oc-id="chat.diff-lines"]')).toHaveCount(0);
    const bar = await page.locator('[data-oc-id="chat.diff-bar"]').boundingBox();
    expect(bar?.height ?? 0, 'the bar is at least a row high').toBeGreaterThanOrEqual(22 - 0.5);
    await expect(page.getByRole('button', { name: 'Whole file' })).toBeVisible();
    expect(chat.errors, 'console errors').toEqual([]);
  });

  test('the button switches to the whole file: "Compact diff" with an icon of its own', async ({
    page,
  }) => {
    const patch = CASES[1]?.patch ?? '';
    const chat = await openDiff(page, DARK_MODERN, patch);
    const glyph = () =>
      page
        .locator('[data-oc-id="chat.diff-toggle-icon"]')
        .evaluate((el) => getComputedStyle(el, '::before').content);
    const compactGlyph = await glyph();
    await expect(page.getByRole('button', { name: 'Whole file' })).toBeVisible();
    await toggleWholeDiff(page);
    await answerDiff(chat, patch, 'whole');
    await expect(page.getByRole('button', { name: 'Compact diff' })).toBeVisible();
    await expect(page.locator('[data-oc-id="chat.diff-whole-toggle"]')).toHaveText('Compact diff');
    expect(await glyph(), 'the icon of the other view').not.toBe(compactGlyph);
    const box = await page.evaluate(measure);
    expect(box.toggle.iconCount).toBe(1);
    expect(box.toggle.iconDrawn).toBe(true);
    expect(chat.errors, 'console errors').toEqual([]);
  });

  test('the button has the toolbar look: a hover background and a focus ring', async ({ page }) => {
    await openDiff(page, DARK_MODERN, CASES[1]?.patch ?? '');
    const button = page.getByRole('button', { name: 'Whole file' });
    const look = () =>
      button.evaluate((el) => {
        const style = getComputedStyle(el);
        return `${style.backgroundColor}|${style.borderTopStyle}`;
      });
    const rest = await look();
    await button.hover();
    expect(await look(), 'hover changes the background').not.toBe(rest);
    await page.mouse.move(0, 0);
    await page.keyboard.press('Tab');
    await button.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(button).toBeFocused();
    const ring = await button.evaluate((el) => {
      const style = getComputedStyle(el);
      return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
    });
    expect(ring.style, 'a focus ring').not.toBe('none');
    expect(ring.width, 'a focus ring').toBeGreaterThan(0);
  });
});
