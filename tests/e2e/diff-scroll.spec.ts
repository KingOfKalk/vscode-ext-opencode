// SPEC-CHG-03, issue 270: a long diff takes no room of its own in the history, and the view stays
// where the user is. The hidden "added line 12" of every diff line is positioned inside the box, so
// the box clips and scrolls it: the history ends at its last message, not 4,500 px below (blank
// space that "Jump to latest" and following the newest content scrolled into). The whole file
// scrolls its box to the first change when it comes; switching between the compact diff and the
// whole file keeps the row of the button where it is, the old lines staying until the new ones come.
// Measured on the laid out page for 0, 1, 25, 26, 252 and 5,000 lines, the change on the first, a
// middle and the last line, the history following the newest content and not following it. The
// diff in the row of an edit call (issue 234) is the same box: no blank space either, for 0, 1, 26
// and 252 lines.
import { expect, test, type Page } from '@playwright/test';
import { PROTOCOL, type ViewMessage } from '../../src/chat/protocol';
import {
  changedFile,
  init,
  toggleBlockOf,
  toggleChange,
  toggleWholeDiff,
  toolTurn,
  user,
} from './fixtures';
import { openChat, type Chat } from './harness';
import { DARK_MODERN } from './themes';

const PATH = 'package.json';
const HISTORY = '[data-oc-id="chat.history"]';
const DIFF = '[data-oc-id="chat.diff"]';
const LINES = '[data-oc-id="chat.diff-lines"]';
const TOGGLE = '[data-oc-id="chat.diff-whole-toggle"]';

const isQuery = (message: unknown, view: string): boolean =>
  typeof message === 'object' &&
  message !== null &&
  (message as { type?: string }).type === 'diffQuery' &&
  (message as { view?: string }).view === view;

/** The `seq` of the query the host answered last, by chat: the next answer is to a newer one. */
const answered = new WeakMap<Chat, number>();

/** The host's answer to a diff query of the file in `view` that it has not answered yet. */
async function answer(chat: Chat, patch: string, view: 'compact' | 'whole'): Promise<void> {
  const newest = async () =>
    (await chat.posted())
      .filter((m) => isQuery(m, view))
      .map((m) => (m as { seq: number }).seq)
      .at(-1);
  await expect
    .poll(async () => (await newest()) ?? -1, { message: `a new ${view} diff query` })
    .toBeGreaterThan(answered.get(chat) ?? -1);
  const seq = await newest();
  if (seq === undefined) throw new Error('no query');
  answered.set(chat, seq);
  await chat.send({
    type: 'diff',
    protocol: PROTOCOL,
    seq,
    turn: 'msg_c1',
    path: PATH,
    view,
    patch,
  });
}

/**
 * The patch of a file of `total` lines with line `changed` replaced (none: no change), `context`
 * lines around it (none: the whole file, one hunk). No lines: an empty patch.
 */
function filePatch(total: number, changed: number | undefined, context?: number): string {
  if (total === 0) return '';
  const middle = changed ?? 1;
  const from = context === undefined ? 1 : Math.max(1, middle - context);
  const to = context === undefined ? total : Math.min(total, middle + context);
  const out: string[] = [];
  for (let n = from; n <= to; n++) {
    if (n === changed) {
      out.push(`-  "line${String(n)}": "old",`, `+  "line${String(n)}": "new",`);
    } else out.push(`   "line${String(n)}": ${String(n)},`);
  }
  const count = to - from + 1;
  return [
    `@@ -${String(from)},${String(count)} +${String(from)},${String(count)} @@`,
    ...out,
    '',
  ].join('\n');
}

const filler = (count: number): ViewMessage[] =>
  Array.from({ length: count }, (_, index) => [
    user(`msg_u${String(index)}`, `Question ${String(index)}`),
    {
      id: `msg_a${String(index)}`,
      role: 'assistant' as const,
      parts: [
        {
          kind: 'text' as const,
          text: `Answer ${String(index)}.\n\n${'Some text of the answer. '.repeat(20)}`,
          state: 'done' as const,
        },
      ],
    },
  ]).flat();

/** Questions and answers, then the turn that changed `package.json`: the last message. */
const history = (): ViewMessage[] => [
  ...filler(6),
  user('msg_c1', 'change something in the package.json and show me the diff'),
  {
    id: 'msg_c2',
    role: 'assistant' as const,
    parts: [{ kind: 'text' as const, text: 'Changed one line.', state: 'done' as const }],
    changes: {
      turn: 'msg_c1',
      state: 'ready' as const,
      files: [changedFile(PATH, { added: 1, removed: 1 })],
    },
  },
];

/** The chat of that history, the file's row open, a window of 1,000 x 800 px. */
async function openHistory(page: Page): Promise<Chat> {
  await page.setViewportSize({ width: 1000, height: 800 });
  const chat = await openChat(page, DARK_MODERN);
  await chat.send(init({ messages: history() }));
  await toggleChange(page, PATH);
  await page.locator(DIFF).waitFor();
  return chat;
}

/** The compact diff came: its lines show (none for an empty patch). */
async function answerCompact(chat: Chat, page: Page, patch: string): Promise<void> {
  await answer(chat, patch, 'compact');
  await expect(page.locator(DIFF)).toHaveAttribute('data-oc-state', 'compact');
  if (patch !== '') await page.locator('[data-oc-id="chat.diff-line"]').first().waitFor();
}

/** The whole file came: the diff shows it. */
async function answerWhole(chat: Chat, page: Page, patch: string): Promise<void> {
  await answer(chat, patch, 'whole');
  await expect(page.locator(DIFF)).toHaveAttribute('data-oc-state', 'whole');
}

/** How far the history ends below its last message, and what the end may hold. */
const measure = (page: Page) =>
  page.evaluate(
    ([selector]) => {
      const h = document.querySelector<HTMLElement>(selector ?? '');
      if (!h) throw new Error('no history');
      const top = h.getBoundingClientRect().top;
      const last = [...h.querySelectorAll<HTMLElement>('[data-message-id]')].at(-1);
      if (!last) throw new Error('no message');
      const after = h.querySelector<HTMLElement>('[data-oc-id="chat.history-spacer-after"]');
      const lastBottom = last.getBoundingClientRect().bottom - top + h.scrollTop;
      return {
        below: h.scrollHeight - lastBottom,
        allowed: parseFloat(getComputedStyle(h).paddingBottom) + (after?.offsetHeight ?? 0),
        scrollHeight: h.scrollHeight,
        scrollTop: h.scrollTop,
        clientHeight: h.clientHeight,
        lastInView: lastBottom - h.scrollTop,
      };
    },
    [HISTORY],
  );

/** The history ends at its last message and its padding, not below hidden texts of the lines. */
async function expectNoBlank(page: Page, label: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const m = await measure(page);
        return m.below - m.allowed;
      },
      { message: `${label}: the history ends at its last message` },
    )
    .toBeLessThanOrEqual(1.5);
}

// The sizes of the issue: 0, 1, a box full (25), one more (26), n, very large.
const SIZES = [0, 1, 25, 26, 252, 5000];

test.describe('a long diff leaves no blank space below it (issue 270)', () => {
  for (const size of SIZES) {
    test(`${String(size)} lines, compact and whole: the history ends at its last message`, async ({
      page,
    }) => {
      const chat = await openHistory(page);
      const patch = filePatch(size, Math.ceil(size / 2));
      await answerCompact(chat, page, patch);
      await expectNoBlank(page, `${String(size)} lines compact`);
      await toggleWholeDiff(page);
      await answerWhole(chat, page, patch);
      await expectNoBlank(page, `${String(size)} lines whole`);
      expect(chat.errors, 'console errors').toEqual([]);
    });
  }

  for (const size of [252, 5000]) {
    test(`${String(size)} lines: Jump to latest ends with the last message in view`, async ({
      page,
    }) => {
      const chat = await openHistory(page);
      await answerCompact(chat, page, filePatch(size, Math.ceil(size / 2)));
      await expectNoBlank(page, 'before the scroll');
      // The user scrolls up, by the wheel over the first message.
      const bounds = await page.locator(HISTORY).boundingBox();
      if (!bounds) throw new Error('no history');
      await page.mouse.move(bounds.x + 20, bounds.y + 20);
      await page.mouse.wheel(0, -400);
      const jump = page.getByRole('button', { name: 'Jump to latest' });
      await expect(jump).toBeVisible();
      await jump.click();
      await chat.send({ type: 'run', protocol: PROTOCOL, action: 'jumpToLatest' });
      await expect(jump).toBeHidden();
      await expect
        .poll(async () => {
          const m = await measure(page);
          // The last message ends where the viewport ends, less the padding below it: no blank.
          return Math.abs(m.clientHeight - m.lastInView - m.allowed);
        })
        .toBeLessThanOrEqual(1.5);
      await expectNoBlank(page, 'after Jump to latest');
      expect(chat.errors, 'console errors').toEqual([]);
    });
  }
});

/** The box of the lines and its first changed line, as laid out. */
const boxOf = (page: Page) =>
  page.locator(LINES).evaluate((box) => {
    const change = box.querySelector<HTMLElement>(
      '[data-oc-id="chat.diff-line"][data-oc-state="added"], [data-oc-id="chat.diff-line"][data-oc-state="removed"]',
    );
    const rect = box.getBoundingClientRect();
    const line = change?.getBoundingClientRect();
    return {
      scrollTop: box.scrollTop,
      maxScroll: box.scrollHeight - box.clientHeight,
      clientHeight: box.clientHeight,
      changeFromTop: line ? line.top - rect.top : null,
      lineHeight: line?.height ?? 0,
      changeVisible: line ? line.top >= rect.top && line.bottom <= rect.bottom : null,
    };
  });

test.describe('the whole file scrolls its box to the first change (issue 270)', () => {
  const CASES = [
    { label: 'the change on line 1 of 252', total: 252, changed: 1 as number | undefined },
    { label: 'the change on line 120 of 252', total: 252, changed: 120 },
    { label: 'the change on the last line of 5,000', total: 5000, changed: 5000 },
    { label: 'no change in 252 lines', total: 252, changed: undefined },
  ];
  for (const each of CASES) {
    test(each.label, async ({ page }) => {
      const chat = await openHistory(page);
      await answerCompact(chat, page, filePatch(each.total, each.changed, 3));
      await toggleWholeDiff(page);
      await answerWhole(chat, page, filePatch(each.total, each.changed));
      const scrolls = each.changed !== undefined && each.changed > 1;
      if (scrolls) await expect.poll(async () => (await boxOf(page)).scrollTop).toBeGreaterThan(0);
      const box = await boxOf(page);
      if (each.changed === undefined || each.changed === 1) {
        expect(box.scrollTop, 'a file without a change, or a change on line 1: the top').toBe(0);
      } else if (each.changed === each.total) {
        expect(box.scrollTop, 'the last line: the end of the box').toBeGreaterThanOrEqual(
          box.maxScroll - 1,
        );
        expect(box.changeVisible, 'the change shows').toBe(true);
      } else {
        // About three lines above the change.
        expect(box.changeFromTop ?? 0, 'about 3 lines above the change').toBeGreaterThan(
          2 * box.lineHeight,
        );
        expect(box.changeFromTop ?? 0, 'about 3 lines above the change').toBeLessThan(
          4 * box.lineHeight,
        );
        expect(box.changeVisible, 'the change shows').toBe(true);
      }
      // Only the box scrolled: the history is where it was, at its end.
      await expectNoBlank(page, each.label);
      expect(chat.errors, 'console errors').toEqual([]);
    });
  }

  test('back to the compact diff: the box starts at its top', async ({ page }) => {
    const chat = await openHistory(page);
    await answerCompact(chat, page, filePatch(252, 120, 3));
    await toggleWholeDiff(page);
    await answerWhole(chat, page, filePatch(252, 120));
    await expect.poll(async () => (await boxOf(page)).scrollTop).toBeGreaterThan(0);
    await toggleWholeDiff(page);
    await answer(chat, filePatch(252, 120, 3), 'compact');
    await expect(page.locator(DIFF)).toHaveAttribute('data-oc-state', 'compact');
    expect((await boxOf(page)).scrollTop).toBe(0);
  });
});

/** Where the toggle's button is on the page. */
const buttonTop = async (page: Page): Promise<number> => {
  const box = await page.locator(TOGGLE).boundingBox();
  if (!box) throw new Error('no toggle');
  return box.y;
};

test.describe('switching keeps the row of the button in place (issue 270)', () => {
  for (const total of [1, 252, 5000]) {
    for (const following of [true, false]) {
      test(`${String(total)} lines, the history ${following ? 'follows' : 'does not follow'}`, async ({
        page,
      }) => {
        const chat = await openHistory(page);
        const middle = Math.ceil(total / 2);
        // Start in the whole file: the box is tall, and the way to the compact diff shrinks it.
        await answerCompact(chat, page, filePatch(total, middle, 3));
        await toggleWholeDiff(page);
        await answerWhole(chat, page, filePatch(total, middle));
        await expectNoBlank(page, 'the whole file');
        const jump = page.getByRole('button', { name: 'Jump to latest' });
        if (!following) {
          const bounds = await page.locator(HISTORY).boundingBox();
          if (!bounds) throw new Error('no history');
          await page.mouse.move(bounds.x + 20, bounds.y + 20);
          await page.mouse.wheel(0, -150);
          await expect(jump).toBeVisible();
        } else {
          // The whole file grew below the button, which the history held: it follows from here.
          if ((await jump.count()) > 0) {
            await chat.send({
              type: 'run',
              protocol: PROTOCOL,
              action: 'jumpToLatest',
            });
          }
          await expect(jump).toHaveCount(0);
        }
        // The wheel scrolls smoothly: the button is still when two looks 100 ms apart agree.
        let start = await buttonTop(page);
        await expect
          .poll(async () => {
            const before = start;
            await page.waitForTimeout(100);
            start = await buttonTop(page);
            return Math.abs(start - before);
          })
          .toBeLessThan(0.5);
        expect(start, 'the button is on screen').toBeGreaterThan(0);

        // To the compact diff: the old lines stay until the answer comes, no "Loading".
        await toggleWholeDiff(page);
        await expect(page.locator(DIFF)).toHaveAttribute('data-oc-state', 'reading');
        await expect(page.locator('[data-oc-id="chat.diff-line"]').first()).toBeVisible();
        await expect(page.locator('[data-oc-id="chat.diff-note"]')).toHaveCount(0);
        expect(Math.abs((await buttonTop(page)) - start), 'before the answer').toBeLessThan(1.5);
        await answer(chat, filePatch(total, middle, 3), 'compact');
        await expect(page.locator(DIFF)).toHaveAttribute('data-oc-state', 'compact');
        // The box got smaller: the button stays, unless the end of the history would show blank.
        await expect
          .poll(
            async () => {
              const top = await buttonTop(page);
              const m = await measure(page);
              const atEnd = m.scrollHeight - m.scrollTop - m.clientHeight < 1.5;
              return atEnd ? top >= start - 1.5 : Math.abs(top - start) < 1.5;
            },
            { message: 'the button stays in place when the box shrinks' },
          )
          .toBe(true);
        await expectNoBlank(page, 'the compact diff');

        // And back to the whole file: the box grows below the button, which stays.
        const compactStart = await buttonTop(page);
        await toggleWholeDiff(page);
        await expect(page.locator(DIFF)).toHaveAttribute('data-oc-state', 'reading');
        await expect(page.locator('[data-oc-id="chat.diff-line"]').first()).toBeVisible();
        await expect(page.locator('[data-oc-id="chat.diff-note"]')).toHaveCount(0);
        await answer(chat, filePatch(total, middle), 'whole');
        await expect(page.locator(DIFF)).toHaveAttribute('data-oc-state', 'whole');
        await expect
          .poll(async () => Math.abs((await buttonTop(page)) - compactStart), {
            message: 'the button stays in place when the box grows',
          })
          .toBeLessThan(1.5);
        await expectNoBlank(page, 'the whole file again');
        expect(chat.errors, 'console errors').toEqual([]);
      });
    }
  }
});

/** The `seq` of the newest diff query of file 0 of the call `callID` (issue 234), if any. */
const toolQuery = async (chat: Chat, callID: string): Promise<number | undefined> =>
  (await chat.posted())
    .filter((m): m is { seq: number } => {
      if (typeof m !== 'object' || m === null) return false;
      const query = m as { type?: string; call?: { callID?: string; index?: number } };
      return query.type === 'diffQuery' && query.call?.callID === callID && query.call.index === 0;
    })
    .map((m) => m.seq)
    .at(-1);

/**
 * Questions and answers, then the tool-row fixture's turn (an edit, a patch, a write): its edit
 * opened, which opens its one file on its diff, answered with `patch`.
 */
async function openToolDiff(page: Page, patch: string): Promise<Chat> {
  await page.setViewportSize({ width: 1000, height: 800 });
  const chat = await openChat(page, DARK_MODERN);
  await chat.send(init({ messages: [...filler(6), ...toolTurn()] }));
  await toggleBlockOf(page, 'msg_t2/tool/call_edit');
  await expect
    .poll(async () => (await toolQuery(chat, 'call_edit')) ?? -1, { message: 'the edit asks' })
    .toBeGreaterThanOrEqual(0);
  const seq = await toolQuery(chat, 'call_edit');
  if (seq === undefined) throw new Error('no query');
  await chat.send({
    type: 'diff',
    protocol: PROTOCOL,
    seq,
    turn: 'msg_t2',
    path: 'call_edit/0',
    view: 'compact',
    patch,
  });
  await expect(page.locator(DIFF)).toHaveAttribute('data-oc-state', 'compact');
  if (patch !== '') await page.locator('[data-oc-id="chat.diff-line"]').first().waitFor();
  return chat;
}

test.describe('a long diff in a tool row leaves no blank space below it (issues 234, 270)', () => {
  // 0, 1, one more than a box full (26), n (252).
  for (const size of [0, 1, 26, 252]) {
    test(`${String(size)} lines: the history ends at its last message, the box clips the rest`, async ({
      page,
    }) => {
      const chat = await openToolDiff(page, filePatch(size, Math.ceil(size / 2)));
      // The tool row's diff has no bar: no Whole file, no Open diff (it is no change of the list).
      await expect(page.locator('[data-oc-id="chat.diff-bar"]')).toHaveCount(0);
      await expect(page.locator('[data-oc-id="chat.diff-open-diff"]')).toHaveCount(0);
      await expectNoBlank(page, `${String(size)} lines in the tool row`);
      // The history follows the newest content: its last message ends where the viewport ends.
      await expect
        .poll(async () => {
          const m = await measure(page);
          return Math.abs(m.clientHeight - m.lastInView - m.allowed);
        })
        .toBeLessThanOrEqual(1.5);
      if (size === 0) {
        await expect(page.locator(LINES)).toHaveCount(0);
      } else {
        const box = await boxOf(page);
        // Past 25 lines the box scrolls on its own; up to them it shows all.
        if (size > 25) expect(box.maxScroll, 'the box scrolls').toBeGreaterThan(0);
        else expect(box.maxScroll, 'the box shows all its lines').toBeLessThanOrEqual(0);
      }
      expect(chat.errors, 'console errors').toEqual([]);
    });
  }

  test('252 lines: Jump to latest ends with the last message in view', async ({ page }) => {
    const chat = await openToolDiff(page, filePatch(252, 126));
    const bounds = await page.locator(HISTORY).boundingBox();
    if (!bounds) throw new Error('no history');
    await page.mouse.move(bounds.x + 20, bounds.y + 20);
    await page.mouse.wheel(0, -400);
    const jump = page.getByRole('button', { name: 'Jump to latest' });
    await expect(jump).toBeVisible();
    await jump.click();
    await chat.send({ type: 'run', protocol: PROTOCOL, action: 'jumpToLatest' });
    await expect(jump).toBeHidden();
    await expect
      .poll(async () => {
        const m = await measure(page);
        return Math.abs(m.clientHeight - m.lastInView - m.allowed);
      })
      .toBeLessThanOrEqual(1.5);
    await expectNoBlank(page, 'after Jump to latest');
    expect(chat.errors, 'console errors').toEqual([]);
  });
});
