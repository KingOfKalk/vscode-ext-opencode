// SPEC-CHG-02, issue #281: the bars above the changed-file rows hold at every width and font size:
// the heading of the changed files under an answer and of a task result with Accept all, Discard
// all and Open all, and a group of the changes panel with its button (title, time, counts) and
// Open all. Where the buttons do not fit beside the heading they wrap below it, at the right end;
// where the title of a group would get narrower than about 12 characters its time and counts wrap
// below it, starting where the title starts. Nothing is hidden or lies over another piece, the
// buttons are visible and clickable, the history and the panel do not scroll sideways, and at 800
// px and wider a bar is one line. Measured on the laid out page at 320, 800 and 1,600 px, the font
// sizes 13 and 16, for 0, 1, n and very large (1,000 files; a title of 200 characters; 30 groups).
import { expect, test, type Page } from '@playwright/test';
import { PROTOCOL, type HostMessage } from '../../src/chat/protocol';
import {
  CHANGED_FILES,
  changedFile,
  changesGroup,
  changesTurn,
  init,
  PANEL_GROUPS,
  sessionChanges,
  taskTurns,
} from './fixtures';
import { openChat } from './harness';
import { DARK_MODERN } from './themes';

const WIDTHS = [320, 800, 1600] as const;
const FONT_SIZES = [13, 16] as const;

interface Measured {
  problems: string[];
  bars: number;
  /** Per bar: its buttons or its time and counts are below its heading or title. */
  wrapped: boolean[];
  /** Per bar: its height. */
  heights: number[];
}

async function open(page: Page, width: number, size: number, message: HostMessage) {
  await page.setViewportSize({ width, height: 1000 });
  const chat = await openChat(page, DARK_MODERN);
  await page.evaluate((px) => {
    document.documentElement.style.setProperty('--vscode-font-size', `${String(px)}px`);
  }, size);
  await chat.send(message);
  return chat;
}

/** Every visible bar; runs in the page. */
const measure = (page: Page): Promise<Measured> =>
  page.evaluate(() => {
    const TOL = 1;
    const problems: string[] = [];
    const wrapped: boolean[] = [];
    const heights: number[] = [];
    const round = (value: number) => Math.round(value * 100) / 100;
    const visible = (el: Element) => {
      const box = el.getBoundingClientRect();
      return box.width > 1 && box.height > 1;
    };
    const bars = [
      ...document.querySelectorAll(
        '[data-oc-id="chat.changes-bar"], [data-oc-id="chat.task-bar"], [data-oc-id="chat.changes-group-bar"]',
      ),
    ].filter(visible);
    bars.forEach((bar, index) => {
      const at = `${bar.getAttribute('data-oc-id') ?? 'bar'} #${String(index + 1)}`;
      // Under the header or the input box a click does not reach a button: scroll the bar into view.
      bar.scrollIntoView({ block: 'center' });
      const frame = bar.getBoundingClientRect();
      heights.push(frame.height);
      if (frame.right > document.documentElement.clientWidth + TOL) {
        problems.push(`${at}: the bar ends past the window`);
      }
      for (const el of bar.querySelectorAll('[data-oc-id]')) {
        if (!visible(el)) continue;
        const box = el.getBoundingClientRect();
        // The group's button reaches out a little on the left, as every row's.
        if (box.right > frame.right + TOL || box.left < frame.left - 4 - TOL) {
          problems.push(
            `${at}: ${el.getAttribute('data-oc-id') ?? '?'} is ${String(round(box.left))} to ${String(round(box.right))}px, the bar ${String(round(frame.left))} to ${String(round(frame.right))}px`,
          );
        }
      }
      // The buttons: visible, not covered, nothing over another.
      const children = [...bar.children].filter(visible);
      children.forEach((child, i) => {
        const a = child.getBoundingClientRect();
        for (const other of children.slice(i + 1)) {
          const b = other.getBoundingClientRect();
          const across = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const down = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (across > TOL && down > TOL) {
            problems.push(
              `${at}: ${child.getAttribute('data-oc-id') ?? '?'} lies over ${other.getAttribute('data-oc-id') ?? '?'}`,
            );
          }
        }
      });
      for (const button of bar.querySelectorAll('button:not([aria-expanded])')) {
        if (!visible(button)) continue;
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        if (!hit || (hit !== button && !button.contains(hit))) {
          problems.push(`${at}: ${button.getAttribute('data-oc-id') ?? '?'} is covered`);
        }
      }
      // The heading, or the title and its time and counts.
      const heading = bar.querySelector<HTMLElement>(
        '[data-oc-id="chat.changes-heading"], [data-oc-id="chat.task-heading"], [data-oc-id="chat.changes-group-title"]',
      );
      const buttons = [...bar.querySelectorAll<HTMLElement>('button')].filter(
        (button) => visible(button) && button.getAttribute('aria-expanded') === null,
      );
      // What wraps: a group's time and counts below its title, else the buttons below the heading.
      const metas = [
        ...bar.querySelectorAll<HTMLElement>(
          '[data-oc-id="chat.changes-group-time"], [data-oc-id="chat.changes-group-counts"]',
        ),
      ];
      const after = (metas.length > 0 ? metas : buttons).filter(visible);
      if (heading && visible(heading)) {
        const h = heading.getBoundingClientRect();
        const below =
          after.length > 0 && after.every((el) => el.getBoundingClientRect().top >= h.bottom - TOL);
        wrapped.push(below);
        if (heading.getAttribute('data-oc-id') === 'chat.changes-group-title') {
          // The title keeps about ten characters, the time and the counts start under it.
          if (h.width < 6 * parseFloat(getComputedStyle(heading).fontSize)) {
            problems.push(`${at}: the title is ${String(round(h.width))}px wide`);
          }
          for (const el of after.filter((each) => each.tagName !== 'BUTTON')) {
            const box = el.getBoundingClientRect();
            if (
              box.top >= h.bottom - TOL &&
              Math.abs(box.left - h.left) > TOL &&
              box.left < h.left
            ) {
              problems.push(`${at}: below the title but left of it`);
            }
          }
          const first = after.find((each) => each.tagName !== 'BUTTON');
          if (first && first.getBoundingClientRect().top >= h.bottom - TOL) {
            if (Math.abs(first.getBoundingClientRect().left - h.left) > TOL) {
              problems.push(
                `${at}: the time or counts wrapped but start at ${String(round(first.getBoundingClientRect().left))}px, the title at ${String(round(h.left))}px`,
              );
            }
          }
        }
      }
    });
    const scrolls = (id: string): string | undefined => {
      const el = document.querySelector(`[data-oc-id="${id}"]`);
      return el && visible(el) && el.scrollWidth > el.clientWidth + TOL
        ? `${id} scrolls sideways (${String(el.scrollWidth)} of ${String(el.clientWidth)}px)`
        : undefined;
    };
    for (const id of ['chat.history', 'chat.changes-panel']) {
      const found = scrolls(id);
      if (found) problems.push(found);
    }
    return { problems, bars: bars.length, wrapped, heights };
  });

const group = (index: number) =>
  changesGroup(`msg_g${String(index)}a`, `msg_g${String(index)}b`, `Change ${String(index)}.`, [
    changedFile(`src/module-${String(index)}/file.ts`),
  ]);

/** Opens the panel with `groups` as the host's answer. */
async function openPanel(
  page: Page,
  width: number,
  size: number,
  groups: ReturnType<typeof changesGroup>[],
) {
  const session = { ...init().session, changes: 7 };
  const chat = await open(
    page,
    width,
    size,
    init({ messages: changesTurn(CHANGED_FILES), session }),
  );
  await chat.send({ type: 'run', protocol: PROTOCOL, action: 'showChanges' });
  await expect(page.locator('[data-oc-id="chat.changes-panel"]')).toHaveAttribute(
    'data-oc-state',
    'reading',
  );
  await chat.send(sessionChanges(0, groups, false));
  await expect(page.locator('[data-oc-id="chat.changes-group"]')).toHaveCount(groups.length);
  return chat;
}

test.describe('the bars of the changed files at every width and font size (#281)', () => {
  for (const size of FONT_SIZES) {
    for (const width of WIDTHS) {
      const at = `font size ${String(size)}, ${String(width)} px`;

      test(`the heading of the changed files under an answer: ${at}`, async ({ page }) => {
        await open(page, width, size, init({ messages: changesTurn(CHANGED_FILES) }));
        const found = await measure(page);
        expect(found.problems).toEqual([]);
        expect(found.bars).toBe(1);
      });

      const states: [string, Parameters<typeof taskTurns>[0]][] = [
        ['5 files, Accept all, Discard all and Open all', { unresolved: 4 }],
        ['0 files: no Open all', { files: [], unresolved: 0 }],
        ['1 file', { files: [changedFile('src/a.ts')], unresolved: 1 }],
        ['reverted: Open all only', { reverted: true }],
        [
          '1,000 files and more',
          {
            files: Array.from({ length: 1000 }, (_, i) => changedFile(`src/f${String(i)}.ts`)),
            unresolved: 1000,
          },
        ],
      ];
      for (const [label, task] of states) {
        test(`the bar of a task result, ${label}: ${at}`, async ({ page }) => {
          await open(page, width, size, init({ messages: taskTurns(task) }));
          const found = await measure(page);
          expect(found.problems).toEqual([]);
          expect(found.bars).toBe(1);
          if (label.startsWith('5 files')) {
            if (width === 320) {
              expect(found.wrapped, 'the buttons are below the heading').toEqual([true]);
            } else {
              // Wide: the heading and the three buttons are one line.
              expect(found.wrapped, 'one line').toEqual([false]);
              expect(found.heights[0]).toBeLessThan(40);
            }
          }
        });
      }

      test(`the groups of the changes panel, three: ${at}`, async ({ page }) => {
        await openPanel(page, width, size, PANEL_GROUPS);
        const found = await measure(page);
        expect(found.problems).toEqual([]);
        expect(found.bars).toBeGreaterThanOrEqual(3);
        if (width === 320) {
          // The group with the title of 200 characters: its time and counts are below it.
          expect(found.wrapped.some(Boolean), 'a group wrapped').toBe(true);
        } else {
          expect(found.wrapped.some(Boolean), 'no group wrapped').toBe(false);
        }
      });

      test(`the groups of the changes panel, one: ${at}`, async ({ page }) => {
        await openPanel(page, width, size, [group(1)]);
        const found = await measure(page);
        expect(found.problems).toEqual([]);
        // The answer's block above the panel has a bar too.
        expect(found.bars).toBeGreaterThanOrEqual(1);
      });

      test(`the groups of the changes panel, 30: ${at}`, async ({ page }) => {
        await openPanel(
          page,
          width,
          size,
          Array.from({ length: 30 }, (_, index) => group(index)),
        );
        const found = await measure(page);
        expect(found.problems).toEqual([]);
        expect(found.bars).toBeGreaterThan(5);
      });
    }
  }
});
