// SPEC-CHAT-09, FR-CTX-05, issue 195: the chips of a sent message are the lower part of its box.
// Measured on the laid out page for 0, 1, n and 100 chips, a label of 600 characters and 200 chips,
// in a narrow and a wide window: the row closes the box right below the text (one box, one edge on
// each side), every chip is inside it, the time stays in the line below the box, and the page does
// not scroll sideways.
import { expect, test, type Page } from '@playwright/test';
import { type HostMessage, type ViewChip, type ViewMessage } from '../../src/chat/protocol';
import { pendingMessage } from './fixtures';
import { openChat } from './harness';
import { DARK_MODERN } from './themes';

const file = (label: string): ViewChip => ({ kind: 'file', label });
const many = (count: number): ViewChip[] =>
  Array.from({ length: count }, (_, index) => file(`src/part-${String(index)}.ts`));

const CASES: { label: string; chips: ViewChip[] | undefined }[] = [
  { label: '0: no chips', chips: undefined },
  { label: '1: one chip', chips: [file('src/a.ts')] },
  {
    label: 'n: every kind',
    chips: [
      file('src/a.ts'),
      { kind: 'selection', label: 'src/b.ts', start: 3, end: 10 },
      { kind: 'folder', label: 'docs/' },
      { kind: 'agent', label: 'reviewer' },
    ],
  },
  { label: 'n: 100 chips', chips: many(100) },
  {
    label: 'very large: a label of 600 characters',
    chips: [file(`src/${'deep/'.repeat(119)}x.ts`)],
  },
  {
    label: 'very large: 200 chips',
    chips: [
      ...many(100),
      ...Array.from({ length: 100 }, (_, index): ViewChip => ({
        kind: 'agent',
        label: `agent-${String(index)}`,
      })),
    ],
  },
];

function withMessage(message: ViewMessage): HostMessage {
  const base = pendingMessage([], true);
  if (base.type !== 'init') throw new Error('the pending fixture does not start with init');
  return { ...base, messages: [message] };
}

interface Layout {
  line: number;
  text: { left: number; right: number; bottom: number };
  row:
    | {
        left: number;
        right: number;
        top: number;
        bottom: number;
        contentLeft: number;
        contentRight: number;
      }
    | undefined;
  chips: { left: number; right: number; top: number; bottom: number }[];
  time: { top: number } | undefined;
  article: { bottom: number };
  scrollsSideways: boolean;
}

function layoutOf(page: Page): Promise<Layout> {
  return page.evaluate((): Layout => {
    const q = (id: string) => document.querySelector<HTMLElement>(`[data-oc-id="${id}"]`);
    const text = q('chat.user-text')?.getBoundingClientRect();
    const rowElement = q('chat.user-chips');
    const row = rowElement?.getBoundingClientRect();
    const style = rowElement ? getComputedStyle(rowElement) : undefined;
    const time = q('chat.time')?.getBoundingClientRect();
    const article = q('chat.user-message')?.getBoundingClientRect();
    const history = q('chat.history');
    if (!text || !article) throw new Error('no message');
    return {
      line: parseFloat(getComputedStyle(document.body).lineHeight),
      text: { left: text.left, right: text.right, bottom: text.bottom },
      row:
        row && style
          ? {
              left: row.left,
              right: row.right,
              top: row.top,
              bottom: row.bottom,
              contentLeft:
                row.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
              contentRight:
                row.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
            }
          : undefined,
      chips: [...document.querySelectorAll<HTMLElement>('[data-oc-id="chat.user-chip"]')].map(
        (chip) => {
          const rect = chip.getBoundingClientRect();
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        },
      ),
      time: time ? { top: time.top } : undefined,
      article: { bottom: article.bottom },
      scrollsSideways: history ? history.scrollWidth > history.clientWidth : false,
    };
  });
}

test.describe('the chips of a sent message are the lower part of its box (issue 195)', () => {
  for (const width of [320, 1600]) {
    for (const { label, chips } of CASES) {
      test(`${label}, ${String(width)} px: inside the box, right below the text`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 1000 });
        const chat = await openChat(page, DARK_MODERN);
        await chat.send(
          withMessage({
            id: 'msg_u',
            role: 'user',
            text: 'Fix the build, look at these',
            at: Date.UTC(2026, 11, 6, 9, 41, 3),
            ...(chips === undefined ? {} : { context: chips }),
          }),
        );
        await page.locator('[data-oc-id="chat.user-text"]').waitFor();
        const layout = await layoutOf(page);
        expect(layout.scrollsSideways, 'no sideways scroll').toBe(false);
        if (chips === undefined) {
          expect(layout.row, 'no row without chips').toBeUndefined();
          expect(layout.chips).toHaveLength(0);
          return;
        }
        const { row } = layout;
        if (!row) throw new Error('no row');
        expect(layout.chips).toHaveLength(chips.length);
        // One box: the row has the edges of the text on both sides and follows it without a gap.
        expect(row.left, 'left edge of the box').toBeCloseTo(layout.text.left, 0);
        expect(row.right, 'right edge of the box').toBeCloseTo(layout.text.right, 0);
        expect(row.top, 'right below the text').toBeCloseTo(layout.text.bottom, 0);
        // Every chip is inside the row's content box, on its rows one under the other.
        for (const chip of layout.chips) {
          expect(chip.left, 'chip inside, left').toBeGreaterThanOrEqual(row.contentLeft - 1);
          expect(chip.right, 'chip inside, right').toBeLessThanOrEqual(row.contentRight + 1);
          expect(chip.top).toBeGreaterThanOrEqual(row.top);
          expect(chip.bottom).toBeLessThanOrEqual(row.bottom);
        }
        // The time stays in the line below the box, two lines above the end of the message.
        expect(layout.time?.top ?? Infinity, 'the time is below the box').toBeGreaterThanOrEqual(
          row.bottom - 1,
        );
        expect(layout.article.bottom - row.bottom, 'two lines below the box').toBeCloseTo(
          2 * layout.line,
          0,
        );
      });
    }
  }
});
