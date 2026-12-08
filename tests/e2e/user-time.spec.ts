// SPEC-CHAT-15, FR-CHAT-23, issues #221 (revising #203) and #261: the time of a user message is in
// the first line below its box, right-aligned on the right text column where the end of every row
// ends, not above the box, where it read like a second time of the answer before it. One empty line
// follows it, so the time does not run into the time of the first row of the answer (#261).
// Measured on the laid out page for 0 characters, 1 line, 5 lines and a message of 262,144
// characters, and for three user messages in a row, in a narrow and a wide window: one line above
// the box, two below (the time, then the empty line).
import { expect, test, type Page } from '@playwright/test';
import { type HostMessage, type ViewMessage, type ViewPart } from '../../src/chat/protocol';
import { pendingMessage } from './fixtures';
import { openChat } from './harness';
import { DARK_MODERN } from './themes';

/** 09:41:03 UTC on 6 December 2026. */
const AT = Date.UTC(2026, 11, 6, 9, 41, 3);

const userMessage = (index: number, text: string): ViewMessage => ({
  id: `msg_user_${String(index)}`,
  role: 'user',
  text,
  at: AT + index * 60_000,
});

/** The first state of the pending fixture, with these messages instead of its own. */
function withMessages(messages: ViewMessage[]): HostMessage {
  const base = pendingMessage([], true);
  if (base.type !== 'init') throw new Error('the pending fixture does not start with init');
  return { ...base, messages };
}

interface Layout {
  line: number;
  messages: {
    article: { top: number; bottom: number };
    box: { top: number; bottom: number; contentRight: number };
    time: { top: number; bottom: number; right: number } | undefined;
    /** The Revert button, if the message has one. */
    revert: { top: number; bottom: number; left: number } | undefined;
    /** The time comes after the text box in the DOM, as the last child. */
    last: boolean;
  }[];
}

async function layoutOf(page: Page): Promise<Layout> {
  return page.evaluate((): Layout => {
    const articles = [
      ...document.querySelectorAll<HTMLElement>('[data-oc-id="chat.user-message"]'),
    ];
    return {
      line: parseFloat(getComputedStyle(document.body).lineHeight),
      messages: articles.map((article) => {
        const box = article.querySelector<HTMLElement>('[data-oc-id="chat.user-text"]');
        const time = article.querySelector<HTMLElement>('[data-oc-id="chat.time"]');
        if (!box) throw new Error('no box');
        const boxRect = box.getBoundingClientRect();
        const style = getComputedStyle(box);
        const rect = time?.getBoundingClientRect();
        const revert = article
          .querySelector<HTMLElement>('[data-oc-id="chat.revert"]')
          ?.getBoundingClientRect();
        return {
          article: {
            top: article.getBoundingClientRect().top,
            bottom: article.getBoundingClientRect().bottom,
          },
          box: {
            top: boxRect.top,
            bottom: boxRect.bottom,
            contentRight:
              boxRect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
          },
          time: rect ? { top: rect.top, bottom: rect.bottom, right: rect.right } : undefined,
          revert: revert
            ? { top: revert.top, bottom: revert.bottom, left: revert.left }
            : undefined,
          last: article.lastElementChild === time,
        };
      }),
    };
  });
}

const CASES: { label: string; texts: string[] }[] = [
  { label: '0: no text', texts: [''] },
  { label: '1: one line', texts: ['Why does the build fail?'] },
  {
    label: 'n: five lines',
    texts: [Array.from({ length: 5 }, (_, i) => `Line ${String(i + 1)}`).join('\n')],
  },
  { label: 'very large: 262,144 characters', texts: ['word '.repeat(52_429).slice(0, 262_144)] },
  { label: 'n: three messages in a row', texts: ['One', 'Two\nlines', 'Three'] },
];

test.describe('the time of a user message is below its box (#221, #261)', () => {
  for (const width of [320, 1600]) {
    for (const { label, texts } of CASES) {
      test(`${label}, ${String(width)} px: the time is in the line below the box, on the text column`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 1000 });
        const chat = await openChat(page, DARK_MODERN);
        await chat.send(withMessages(texts.map((text, index) => userMessage(index, text))));
        await page.locator('[data-oc-id="chat.time"]').first().waitFor();
        const { line, messages } = await layoutOf(page);
        expect(messages).toHaveLength(texts.length);
        messages.forEach((each, index) => {
          const where = `message ${String(index + 1)}`;
          if (!each.time) throw new Error(`${where}: no time`);
          // Below the box, inside the message, not above or beside the box.
          expect(each.time.top, `${where}: below the box`).toBeGreaterThanOrEqual(
            each.box.bottom - 1,
          );
          expect(each.time.bottom, `${where}: inside the message`).toBeLessThanOrEqual(
            each.article.bottom + 1,
          );
          // One line above the box (none after a user message: the empty line of that one is the
          // space), two below: the line of the time, then one empty line (#261).
          expect(
            each.box.top - each.article.top,
            `${where}: one line above, none after a user message`,
          ).toBeCloseTo(index === 0 ? line : 0, 0);
          expect(each.article.bottom - each.box.bottom, `${where}: two lines below`).toBeCloseTo(
            2 * line,
            0,
          );
          expect(
            each.article.bottom - each.time.bottom,
            `${where}: one empty line after the time`,
          ).toBeCloseTo(line, 0);
          // The right edge of the text column, where the end of every row ends.
          expect(each.time.right, `${where}: right edge`).toBeCloseTo(each.box.contentRight, 0);
          expect(each.last, `${where}: the time comes last`).toBe(true);
        });
        // Two messages in a row: the time of the first, then one empty line, then the next box.
        messages.slice(1).forEach((each, index) => {
          const before = messages[index];
          if (!before?.time) throw new Error('no time');
          expect(
            each.box.top - before.time.bottom,
            'one line between the time and the next box',
          ).toBeCloseTo(line, 0);
        });
        expect(chat.errors, 'console errors').toEqual([]);
      });
    }
  }
});

/** What follows the first row of an answer. */
const TEXT_AFTER: ViewPart = { kind: 'text', text: 'Done.', state: 'done' };

/** The first row of an answer: Thinking, a tool call or text (the rows have an end with a time). */
const FIRST_ROWS: { label: string; part: ViewPart; id: string }[] = [
  {
    label: 'Thinking',
    part: { kind: 'reasoning', text: 'Look at the build.', state: 'done', duration: 1100, at: AT },
    id: 'chat.reasoning-part',
  },
  {
    label: 'a tool call',
    part: {
      kind: 'tool',
      id: 'tool_1',
      name: 'read',
      status: 'completed',
      icon: 'file',
      target: 'src/file.ts',
      input: '{}',
      duration: 20,
      at: AT,
    },
    id: 'chat.tool-part',
  },
  { label: 'text', part: { kind: 'text', text: 'It fails.', state: 'done' }, id: 'chat.text-part' },
];

const USER_TEXTS: { label: string; text: string }[] = [
  { label: '1 line', text: 'Why does the build fail?' },
  {
    label: '30 lines',
    text: Array.from({ length: 30 }, (_, i) => `Line ${String(i + 1)}`).join('\n'),
  },
  { label: '262,144 characters', text: 'word '.repeat(52_429).slice(0, 262_144) },
];

test.describe('one empty line between the time of a user message and the answer (#261)', () => {
  for (const width of [320, 800, 1600]) {
    for (const row of FIRST_ROWS) {
      for (const { label, text } of USER_TEXTS) {
        test(`${label}, answer starts with ${row.label}, ${String(width)} px: the gap is at least one line`, async ({
          page,
        }) => {
          await page.setViewportSize({ width, height: 1000 });
          const chat = await openChat(page, DARK_MODERN);
          await chat.send(
            withMessages([
              userMessage(0, text),
              { id: 'msg_answer', role: 'assistant', parts: [row.part, TEXT_AFTER] },
            ]),
          );
          await page.locator(`[data-oc-id="${row.id}"]`).first().waitFor();
          const gap = await page.evaluate((id) => {
            const time = document.querySelector(
              '[data-oc-id="chat.user-message"] [data-oc-id="chat.time"]',
            );
            const first = document.querySelector(
              `[data-oc-id="chat.assistant-message"] [data-oc-id="${id}"]`,
            );
            if (!time || !first) throw new Error('no time or no first row');
            return {
              line: parseFloat(getComputedStyle(document.body).lineHeight),
              gap: first.getBoundingClientRect().top - time.getBoundingClientRect().bottom,
            };
          }, row.id);
          expect(gap.gap, 'time bottom to the top of the first row').toBeGreaterThanOrEqual(
            gap.line - 1,
          );
          expect(chat.errors, 'console errors').toEqual([]);
        });
      }
    }
  }

  test('the Revert button stays at the left of the time line, below the box', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 1000 });
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(
      withMessages([
        userMessage(0, 'Change it'),
        { id: 'msg_answer', role: 'assistant', parts: [TEXT_AFTER] },
      ]),
    );
    await page.locator('[data-oc-id="chat.time"]').first().waitFor();
    const { line, messages } = await layoutOf(page);
    const [first] = messages;
    if (!first?.time) throw new Error('no time');
    if (!first.revert) throw new Error('no Revert button');
    // In the first line below the box: its bottom is the bottom of the time's line, never in the
    // empty line or the row below.
    expect(first.revert.bottom, 'bottom of the time line').toBeCloseTo(first.time.bottom, 0);
    expect(first.revert.left, 'at the left of the time').toBeLessThan(first.time.right);
    expect(
      first.article.bottom - first.revert.bottom,
      'one empty line below',
    ).toBeGreaterThanOrEqual(line - 1);
    expect(chat.errors, 'console errors').toEqual([]);
  });

  test('the last message: two lines below its box, the time in the first', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 1000 });
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(withMessages([userMessage(0, 'Only me')]));
    await page.locator('[data-oc-id="chat.time"]').first().waitFor();
    const { line, messages } = await layoutOf(page);
    const [only] = messages;
    if (!only?.time) throw new Error('no time');
    expect(
      only.article.bottom - only.time.bottom,
      'one empty line after the time',
    ).toBeGreaterThanOrEqual(line - 1);
  });
});
