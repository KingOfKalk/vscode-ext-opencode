// SPEC-CHAT-15, FR-CHAT-23, issue #221 (revising #203): the time of a user message is in the empty
// line below its box, right-aligned on the right text column where the end of every row ends, not
// above the box, where it read like a second time of the answer before it. Measured on the laid out
// page for 0 characters, 1 line, 5 lines and a message of 262,144 characters, and for three user
// messages in a row, in a narrow and a wide window: the space around the box stays one line above and
// one below, the time sits in the one below.
import { expect, test, type Page } from '@playwright/test';
import { type HostMessage, type ViewMessage } from '../../src/chat/protocol';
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

test.describe('the time of a user message is below its box (#221)', () => {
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
          // The space around the box is as before: one line above and one below, the time in the
          // one below.
          expect(each.box.top - each.article.top, `${where}: one line above`).toBeCloseTo(line, 0);
          expect(each.article.bottom - each.box.bottom, `${where}: one line below`).toBeCloseTo(
            line,
            0,
          );
          // The right edge of the text column, where the end of every row ends.
          expect(each.time.right, `${where}: right edge`).toBeCloseTo(each.box.contentRight, 0);
          expect(each.last, `${where}: the time comes last`).toBe(true);
        });
        // Two messages in a row: the time of the first is the only thing between the boxes.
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
