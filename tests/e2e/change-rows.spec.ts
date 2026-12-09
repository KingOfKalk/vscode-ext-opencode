// SPEC-CHG-02, issue #281: the changed-file rows - under an answer, in a task result and in the
// changes panel - hold at every width and font size. At 320 px the meta (kind, note, size, lines,
// state) wraps below the path, starting where the path starts, when the path would get narrower
// than --oc-change-path-min; Open diff, Accept and Discard stay on the first line, inside the text
// column, visible and clickable; nothing is hidden (the whole path is the tooltip and the name a
// screen reader reads); at 800 px and wider a normal row stays on one line. Measured on the laid
// out page for 0, 1, 30 and 1,000 files, a file name and a folder of 1,000 characters, a row with
// every piece of meta, and the font sizes 13 and 16.
import { expect, test, type Page } from '@playwright/test';
import { PROTOCOL, type ViewChange } from '../../src/chat/protocol';
import {
  CHANGED_FILES,
  changedFile,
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
  /** Per visible row: whether its meta is below its path. */
  wrapped: boolean[];
  /** Per visible row: the height of the line. */
  heights: number[];
  rows: number;
  /** The history scrolls sideways. */
  scrollsSideways: boolean;
}

/** Opens the chat at `width` and `size` with `message` and waits for the page to settle. */
async function open(page: Page, width: number, size: number, ...messages: unknown[]) {
  await page.setViewportSize({ width, height: 1000 });
  const chat = await openChat(page, DARK_MODERN);
  await page.evaluate((px) => {
    document.documentElement.style.setProperty('--vscode-font-size', `${String(px)}px`);
  }, size);
  for (const message of messages) await chat.send(message as Parameters<typeof chat.send>[0]);
  return chat;
}

/** Every visible row against the text column; runs in the page. */
const measure = (page: Page): Promise<Measured> =>
  page.evaluate(() => {
    const TOL = 1;
    const problems: string[] = [];
    const wrapped: boolean[] = [];
    const heights: number[] = [];
    const u = parseFloat(getComputedStyle(document.body).lineHeight) / 2;
    const visible = (el: Element) => {
      const box = el.getBoundingClientRect();
      return box.width > 1 && box.height > 1;
    };
    const round = (value: number) => Math.round(value * 100) / 100;
    const lines = [...document.querySelectorAll('[data-oc-id="chat.change-line"]')].filter(visible);
    lines.forEach((line, index) => {
      const at = `row ${String(index + 1)}`;
      // Under the header or the input box, a click does not reach it: scroll the row into view.
      line.scrollIntoView({ block: 'center' });
      const frame = line.getBoundingClientRect();
      heights.push(frame.height);
      if (frame.right > document.documentElement.clientWidth + TOL) {
        problems.push(`${at}: the line ends at ${String(round(frame.right))}px, past the window`);
      }
      const row = line.querySelector(
        '[data-oc-id="chat.change-toggle"], [data-oc-id="chat.change-row"]',
      );
      const rowRight = row?.getBoundingClientRect().right ?? frame.right;
      for (const el of line.querySelectorAll('[data-oc-id]')) {
        if (!visible(el) || el === row) continue;
        const box = el.getBoundingClientRect();
        const edge = row?.contains(el) === true ? rowRight : frame.right;
        if (box.right > edge + TOL) {
          problems.push(
            `${at}: ${el.getAttribute('data-oc-id') ?? '?'} ends at ${String(round(box.right))}px, past ${String(round(edge))}px`,
          );
        }
      }
      // Open diff, Accept and Discard: on the first line, in the line, and what a click reaches.
      const buttons = [...line.children].filter((child) => child !== row && visible(child));
      if (buttons.length === 0) problems.push(`${at}: no buttons`);
      for (const button of buttons) {
        const id = button.getAttribute('data-oc-id') ?? 'a button';
        const box = button.getBoundingClientRect();
        if (box.right > frame.right + TOL || box.left < rowRight - TOL) {
          problems.push(
            `${at}: ${id} is ${String(round(box.left))} to ${String(round(box.right))}px`,
          );
        }
        if (box.top > frame.top + u + TOL) problems.push(`${at}: ${id} is not on the first line`);
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        if (!hit || (hit !== button && !button.contains(hit))) {
          problems.push(`${at}: ${id} is covered by ${hit?.getAttribute('data-oc-id') ?? '?'}`);
        }
      }
      const path = line.querySelector<HTMLElement>('[data-oc-id="chat.change-path"]');
      const meta = line.querySelector<HTMLElement>('[data-oc-id="chat.change-meta"]');
      if (!path || !meta) return;
      const a = path.getBoundingClientRect();
      const b = meta.getBoundingClientRect();
      // The path keeps at least about ten characters of its font.
      if (a.width < 6 * parseFloat(getComputedStyle(path).fontSize)) {
        problems.push(`${at}: the path is ${String(round(a.width))}px wide`);
      }
      const below = b.top >= a.bottom - TOL;
      wrapped.push(below);
      if (below) {
        if (Math.abs(b.left - a.left) > TOL) {
          problems.push(
            `${at}: the meta is below the path but starts at ${String(round(b.left))}px, the path at ${String(round(a.left))}px`,
          );
        }
        // A line of the meta is one line of text high: the second line is on the grid.
        const lineCount = b.height / (2 * u);
        if (Math.abs(lineCount - Math.round(lineCount)) * 2 * u > TOL) {
          problems.push(`${at}: the meta is ${String(round(b.height))}px high, not whole lines`);
        }
      } else if (Math.abs(b.top + b.height / 2 - (a.top + a.height / 2)) > 4) {
        problems.push(`${at}: the meta is beside the path but not level with it`);
      }
      if (meta.scrollWidth > meta.clientWidth + TOL) {
        problems.push(
          `${at}: the meta is cut (${String(meta.scrollWidth)} > ${String(meta.clientWidth)})`,
        );
      }
    });
    const history = document.querySelector('[data-oc-id="chat.history"]');
    return {
      problems,
      wrapped,
      heights,
      rows: lines.length,
      scrollsSideways: history ? history.scrollWidth > history.clientWidth + TOL : false,
    };
  });

const rowsOf = (files: number, path = (index: number) => `src/module-${String(index)}/file.ts`) =>
  Array.from({ length: files }, (_, index) => changedFile(path(index)));

test.describe('the changed-file rows at every width and font size (#281)', () => {
  for (const size of FONT_SIZES) {
    for (const width of WIDTHS) {
      const at = `font size ${String(size)}, ${String(width)} px`;

      test(`every kind of row, every piece of meta: ${at}`, async ({ page }) => {
        await open(page, width, size, init({ messages: changesTurn(CHANGED_FILES) }));
        await expect(page.locator('[data-oc-id="chat.change"]')).toHaveCount(5);
        const found = await measure(page);
        expect(found.problems).toEqual([]);
        expect(found.rows).toBe(5);
        expect(found.scrollsSideways, 'the history scrolls sideways').toBe(false);
        if (width === 320) {
          // At 320 px the longest meta (kind, note, size, lines, state) sits below its path.
          expect(found.wrapped.some(Boolean), 'a meta wrapped').toBe(true);
        } else {
          // A normal row stays on one line, as today.
          expect(found.wrapped, 'no meta wrapped').toEqual([false, false, false, false, false]);
          for (const height of found.heights) expect(height).toBeLessThan(30);
        }
      });

      test(`the buttons are visible and clickable, nothing is cut from the accessible name: ${at}`, async ({
        page,
      }) => {
        const chat = await open(page, width, size, init({ messages: changesTurn(CHANGED_FILES) }));
        const row = page.locator('[data-oc-id="chat.change"]').last();
        await expect(row.locator('[data-oc-id="chat.change-open-diff"]')).toBeVisible();
        await row.locator('[data-oc-id="chat.change-accept"]').click();
        await row.locator('[data-oc-id="chat.change-discard"]').click();
        await row.locator('[data-oc-id="chat.change-open-diff"]').click();
        const posted = JSON.stringify(await chat.posted());
        expect(posted).toContain('data/fixtures.json');
        // The whole row is one accessible name, and the whole path the tooltip.
        await expect(row.locator('[data-oc-id="chat.change-spoken"]')).toHaveText(
          /^data\/fixtures\.json, modified, too large for a diff, 878\.9 KB, .*Not reviewed$/,
        );
        await expect(row.locator('[data-oc-id="chat.change-path"]')).toHaveAttribute(
          'title',
          'data/fixtures.json',
        );
      });

      for (const files of [0, 1, 30]) {
        test(`${String(files)} files: ${at}`, async ({ page }) => {
          await open(page, width, size, init({ messages: changesTurn(rowsOf(files)) }));
          // 0 files: no block, no row.
          await expect(page.locator('[data-oc-id="chat.change"]')).toHaveCount(files);
          const found = await measure(page);
          expect(found.problems).toEqual([]);
          expect(found.rows).toBe(files);
          expect(found.scrollsSideways).toBe(false);
        });
      }

      test(`1,000 files, all shown: ${at}`, async ({ page }) => {
        const chat = await open(page, width, size, init({ messages: changesTurn(rowsOf(1000)) }));
        await expect(page.locator('[data-oc-id="chat.change"]')).toHaveCount(50);
        // Show all is the host's: it sends the block back as shown in full.
        const block = await page
          .locator('[data-oc-id="chat.changes-show-all"]')
          .getAttribute('data-block');
        await chat.send({ type: 'run', protocol: PROTOCOL, action: 'showAll', block: block ?? '' });
        await expect(page.locator('[data-oc-id="chat.change"]')).toHaveCount(1000);
        const found = await measure(page);
        expect(found.problems.slice(0, 5)).toEqual([]);
        expect(found.scrollsSideways).toBe(false);
      });

      test(`a file name of 1,000 characters: cut, the whole path in the tooltip: ${at}`, async ({
        page,
      }) => {
        const name = `${'n'.repeat(1000)}.ts`;
        await open(
          page,
          width,
          size,
          init({ messages: changesTurn([changedFile(`src/${name}`), changedFile('src/a.ts')]) }),
        );
        const found = await measure(page);
        expect(found.problems).toEqual([]);
        expect(found.scrollsSideways).toBe(false);
        const path = page.locator('[data-oc-id="chat.change-path"]').first();
        await expect(path).toHaveAttribute('title', `src/${name}`);
        await expect(page.locator('[data-oc-id="chat.change-spoken"]').first()).toContainText(
          `src/${name}`,
        );
        const cut = await page
          .locator('[data-oc-id="chat.change-name"]')
          .first()
          .evaluate((el) => el.scrollWidth > el.clientWidth);
        expect(cut, 'the name is cut with an ellipsis').toBe(true);
      });

      test(`a folder of 1,000 characters: the folder is cut first, the name stays whole: ${at}`, async ({
        page,
      }) => {
        const folder = 'f'.repeat(1000);
        await open(
          page,
          width,
          size,
          init({ messages: changesTurn([changedFile(`${folder}/file.ts`)]) }),
        );
        const found = await measure(page);
        expect(found.problems).toEqual([]);
        expect(found.scrollsSideways).toBe(false);
        const parts = await page.evaluate(() => {
          const get = (id: string) => document.querySelector<HTMLElement>(`[data-oc-id="${id}"]`);
          const name = get('chat.change-name');
          const folder = get('chat.change-folder');
          return {
            name: name ? name.scrollWidth <= name.clientWidth + 1 : false,
            folder: folder ? folder.scrollWidth > folder.clientWidth : false,
          };
        });
        expect(parts, 'the name whole, the folder cut').toEqual({ name: true, folder: true });
      });
    }

    test(`the rows of a task result at 320 px: font size ${String(size)}`, async ({ page }) => {
      await open(
        page,
        320,
        size,
        init({
          messages: taskTurns({
            unlisted: [{ path: 'generated/api-client/index.ts', state: 'unreviewed' }],
          }),
        }),
      );
      await expect(page.locator('[data-oc-id="chat.task-result"]')).toHaveAttribute(
        'data-oc-state',
        'ready',
      );
      const found = await measure(page);
      expect(found.problems).toEqual([]);
      // The five rows and the one no diff lists.
      expect(found.rows).toBe(6);
      expect(found.wrapped.some(Boolean), 'a meta wrapped').toBe(true);
    });

    // "Changed again after this task" (#286, #288) is a safety cue: it is shown whole, inside its
    // row, at every width: beside the other pieces, below them, or wrapped within itself.
    for (const width of WIDTHS) {
      const at = `font size ${String(size)}, ${String(width)} px`;
      const again = (path: string, extra: Partial<ViewChange> = {}) =>
        changedFile(path, { changedAgain: true, ...extra });
      const cases: [string, ViewChange[], number][] = [
        // 0 marks: a row that did not change again shows none.
        ['0 marked rows', [changedFile('src/a.ts')], 0],
        // 1 mark: the least meta (kind, lines, state) and the most (note, size too).
        ['1 marked row, the least meta', [again('src/a.ts')], 1],
        [
          '1 marked row, every piece of meta',
          [
            again('data/fixtures.json', {
              added: 9000,
              removed: 120,
              size: 900_000,
              tooLarge: true,
            }),
          ],
          1,
        ],
        [
          '1 marked row, a binary file',
          [again('media/logo.png', { added: 0, removed: 0, binary: true, size: 2_097_152 })],
          1,
        ],
        // n marks, and a name of 1,000 characters.
        [
          '30 marked rows',
          Array.from({ length: 30 }, (_, index) =>
            index % 2 === 0
              ? again(`src/module-${String(index)}/file.ts`)
              : again(`src/m-${String(index)}.json`, { size: 900_000, tooLarge: true }),
          ),
          30,
        ],
        ['1 marked row, a name of 1,000 characters', [again(`src/${'n'.repeat(1000)}.ts`)], 1],
      ];
      for (const [label, files, marks] of cases) {
        test(`the mark of a file that changed again stays in its row, ${label}: ${at}`, async ({
          page,
        }) => {
          await open(
            page,
            width,
            size,
            init({ messages: taskTurns({ files, unresolved: files.length, changedAgain: marks }) }),
          );
          await expect(page.locator('[data-oc-id="chat.task-result"]')).toHaveAttribute(
            'data-oc-state',
            'ready',
          );
          await expect(page.locator('[data-oc-id="chat.change-again"]')).toHaveCount(marks);
          const found = await measure(page);
          expect(found.problems).toEqual([]);
          expect(found.scrollsSideways).toBe(false);
          // Each mark: its whole text, inside its row, not cut.
          const marked = await page.evaluate(() =>
            [...document.querySelectorAll<HTMLElement>('[data-oc-id="chat.change-again"]')].map(
              (mark) => {
                const row = mark.closest(
                  '[data-oc-id="chat.change-toggle"], [data-oc-id="chat.change-row"]',
                );
                const box = mark.getBoundingClientRect();
                const frame = row?.getBoundingClientRect();
                return {
                  text: mark.textContent,
                  shown: box.width > 1 && box.height > 1,
                  inside:
                    frame !== undefined &&
                    box.left >= frame.left - 1 &&
                    box.right <= frame.right + 1 &&
                    box.top >= frame.top - 1 &&
                    box.bottom <= frame.bottom + 1,
                  cut: mark.scrollWidth > mark.clientWidth + 1,
                };
              },
            ),
          );
          expect(marked).toHaveLength(marks);
          for (const mark of marked) {
            expect(mark).toEqual({
              text: 'Changed again after this task',
              shown: true,
              inside: true,
              cut: false,
            });
          }
        });
      }
    }

    test(`the rows of the changes panel at 320 px: font size ${String(size)}`, async ({ page }) => {
      const session = { ...init().session, changes: 7 };
      const chat = await open(
        page,
        320,
        size,
        init({ messages: changesTurn(CHANGED_FILES), session }),
      );
      await chat.send({ type: 'run', protocol: PROTOCOL, action: 'showChanges' });
      await expect(page.locator('[data-oc-id="chat.changes-panel"]')).toHaveAttribute(
        'data-oc-state',
        'reading',
      );
      await chat.send(sessionChanges(0, PANEL_GROUPS, true));
      await expect(page.locator('[data-oc-id="chat.changes-group"]')).toHaveCount(3);
      const found = await measure(page);
      expect(found.problems).toEqual([]);
      expect(found.rows).toBeGreaterThan(5);
      expect(found.wrapped.some(Boolean), 'a meta wrapped').toBe(true);
    });
  }
});
