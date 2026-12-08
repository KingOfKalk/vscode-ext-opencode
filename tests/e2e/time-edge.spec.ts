// SPEC-CHAT-04, SPEC-CHAT-12, SPEC-CHAT-14, SPEC-CHAT-15, issues #203 and #275: every time ends on one
// right edge, the end of every row: in a tool row with and without a file link (the link sits
// before the end of the row, not after it), in Thinking, in the status row of an answer and under
// a user message. Measured on the laid out page at 320, 800 and 1,600 px in the four themes, for
// 0, 1 and 50 tool rows and a path of 1,000 characters (truncated: the link and the time stay in
// view). The name a screen reader reads for a tool row stays one button (with its whole state) and
// the link; the Tab order is button, then link.
import { expect, test, type Page } from '@playwright/test';
import {
  PROTOCOL,
  type HostMessage,
  type ViewMessage,
  type ViewPart,
  type ViewTool,
} from '../../src/chat/protocol';
import { init } from './fixtures';
import { openChat } from './harness';
import { DARK_MODERN, HC_DARK, HC_LIGHT, LIGHT_MODERN, type Theme } from './themes';

/** 09:41:03 UTC on 6 December 2026. */
const AT = Date.UTC(2026, 11, 6, 9, 41, 3);

const THEME_LIST: Theme[] = [DARK_MODERN, LIGHT_MODERN, HC_DARK, HC_LIGHT];
const WIDTHS = [320, 800, 1600];

const tool = (index: number, target: string, file: string | undefined): ViewTool => ({
  kind: 'tool',
  id: `call_${String(index)}`,
  name: 'read',
  status: 'completed',
  icon: 'file',
  target,
  ...(file === undefined ? {} : { file }),
  input: '{}',
  duration: 40,
  at: AT + 1000 + index,
});

interface Scene {
  messages: ViewMessage[];
  /** The files of the tool rows the host found in a workspace folder. */
  paths: string[];
  files: number;
  rows: number;
}

/**
 * A user message, then an answer: Thinking, `rows` tool rows (every second one without a file,
 * the first with one), and text with the status row of its step.
 */
function scene(rows: number, target?: string): Scene {
  const parts: ViewPart[] = [
    { kind: 'reasoning', text: 'Look at the build.', state: 'done', at: AT + 500, duration: 900 },
  ];
  const paths: string[] = [];
  for (let index = 0; index < rows; index++) {
    const withFile = index % 2 === 0;
    const name = target ?? `src/file-${String(index)}.ts`;
    if (withFile) paths.push(name);
    parts.push(tool(index, name, withFile ? name : undefined));
  }
  parts.push({ kind: 'text', text: 'The bundle option is off.', state: 'done', at: AT + 2000 });
  return {
    messages: [
      { id: 'msg_user', role: 'user', text: 'Why does the build fail?', at: AT },
      {
        id: 'msg_answer',
        role: 'assistant',
        parts,
        step: {
          model: 'claude-sonnet-4',
          created: AT + 100,
          firstToken: AT + 1200,
          completed: AT + 9800,
          tokens: { input: 2100, output: 380, reasoning: 20, cacheRead: 0, cacheWrite: 0 },
          cost: 0.004,
        },
      },
    ],
    paths,
    files: paths.length,
    rows,
  };
}

async function open(page: Page, theme: Theme, width: number, shown: Scene) {
  // Tall enough for every row to be in view: the browser skips the layout of what is far outside.
  await page.setViewportSize({ width, height: shown.rows > 10 ? 4000 : 1000 });
  const chat = await openChat(page, theme);
  await chat.send(init({ messages: shown.messages }));
  await page.locator('[data-oc-id="chat.answer-status"]').waitFor();
  if (shown.paths.length > 0) {
    const message: HostMessage = {
      type: 'paths',
      protocol: PROTOCOL,
      messageID: 'msg_answer',
      paths: shown.paths,
    };
    await chat.send(message);
    await expect(page.locator('[data-oc-id="chat.tool-file-link"]')).toHaveCount(shown.files);
  }
  return chat;
}

/** The right edge of every time on the page, and what else is needed to judge the layout. */
function edges() {
  const rect = (element: Element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, right: box.right, width: box.width };
  };
  const shown = (element: Element) => rect(element).width > 0;
  const times = [...document.querySelectorAll('[data-oc-id="chat.time"]')].filter(shown);
  return {
    viewport: document.documentElement.clientWidth,
    times: times.map((time) => ({
      ...rect(time),
      in: time
        .closest('[data-oc-id]:not([data-oc-id="chat.time"]):not([data-oc-id="chat.row-meta"])')
        ?.getAttribute('data-oc-id'),
    })),
    links: [...document.querySelectorAll('[data-oc-id="chat.tool-file-link"]')].map(rect),
    // Per tool row: its link (if any) and its time.
    rows: [...document.querySelectorAll('[data-oc-id="chat.tool-part"]')].map((row) => {
      const link = row.querySelector('[data-oc-id="chat.tool-file-link"]');
      const time = row.querySelector('[data-oc-id="chat.time"]');
      return {
        link: link ? rect(link) : undefined,
        time: time ? rect(time) : undefined,
      };
    }),
  };
}

const COUNTS: { label: string; rows: number }[] = [
  { label: '0 tool rows', rows: 0 },
  { label: '1 tool row (with a file link)', rows: 1 },
  { label: '50 tool rows (25 with a file link)', rows: 50 },
];

test.describe('every time ends on the same right edge (#203, #275)', () => {
  for (const theme of THEME_LIST) {
    for (const width of WIDTHS) {
      for (const { label, rows } of COUNTS) {
        test(`${theme.name}, ${String(width)} px, ${label}`, async ({ page }) => {
          const shown = scene(rows);
          const chat = await open(page, theme, width, shown);
          const found = await page.evaluate(edges);
          // The user's time, Thinking, the status row, and every tool row.
          expect(found.times, 'one time per row').toHaveLength(3 + rows);
          const first = found.times[0];
          if (!first) throw new Error('no time');
          for (const [index, time] of found.times.entries()) {
            expect(
              Math.abs(time.right - first.right),
              `time ${String(index + 1)} (${time.in ?? '?'}) ends at ${String(time.right)}, the first at ${String(first.right)}`,
            ).toBeLessThanOrEqual(1);
          }
          expect(found.links, 'one link per file').toHaveLength(shown.files);
          expect(chat.errors, 'console errors').toEqual([]);
        });
      }
    }
  }

  for (const width of WIDTHS) {
    test(`a path of 1,000 characters, ${String(width)} px: truncated, the link and the time stay in view`, async ({
      page,
    }) => {
      const path = `src/${'x'.repeat(996)}`;
      const shown = scene(1, path);
      const chat = await open(page, DARK_MODERN, width, shown);
      const found = await page.evaluate(edges);
      const [row] = found.rows;
      const first = found.times[0];
      if (!row?.link || !row.time || !first) throw new Error('no link or no time');
      expect(row.time.right, 'the time is in view').toBeLessThanOrEqual(found.viewport + 0.5);
      expect(row.time.width, 'the time has a width').toBeGreaterThan(0);
      expect(row.link.width, 'the link has a width').toBeGreaterThan(0);
      expect(row.link.left, 'the link is in view').toBeGreaterThanOrEqual(0);
      expect(row.link.right, 'the link ends before the time').toBeLessThanOrEqual(
        row.time.left + 0.5,
      );
      expect(
        Math.abs(row.time.right - first.right),
        'the time is on the common edge',
      ).toBeLessThanOrEqual(1);
      // The page does not scroll sideways.
      const sideways = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(sideways, 'no horizontal scroll').toBeLessThanOrEqual(0);
      expect(chat.errors, 'console errors').toEqual([]);
    });
  }
});

test.describe('the tool row for a screen reader and the keyboard (#275)', () => {
  test('one button with the whole state as its name, then the link; no second reading of the time', async ({
    page,
  }) => {
    const shown = scene(2);
    await open(page, DARK_MODERN, 800, shown);
    const withFile = page.locator('[data-oc-id="chat.tool-part"]').first();
    const withoutFile = page.locator('[data-oc-id="chat.tool-part"]').nth(1);
    // The top level of the tree: what a screen reader meets in the row, one thing after the other.
    const topLevel = async (row: typeof withFile) =>
      (await row.ariaSnapshot())
        .split('\n')
        .filter((line) => line.startsWith('- ') && !line.startsWith('- /url'))
        .map((line) => line.replace(/:$/, ''));
    expect(await topLevel(withFile)).toEqual([
      expect.stringMatching(/^- button "read src\/file-0\.ts, Done, 0\.04 s, [^"]+"/),
      '- link "Open src/file-0.ts"',
    ]);
    expect(await topLevel(withoutFile)).toEqual([
      expect.stringMatching(/^- button "read src\/file-1\.ts, Done, 0\.04 s, [^"]+"/),
    ]);
  });

  test('Tab goes from the button to the link, then on to the next row, never to the time', async ({
    page,
  }) => {
    const shown = scene(3);
    await open(page, DARK_MODERN, 800, shown);
    const focused = () =>
      page.evaluate(() => {
        const element = document.activeElement;
        return {
          id: element?.getAttribute('data-oc-id') ?? null,
          block: element?.getAttribute('data-block') ?? null,
        };
      });
    const toggles = page.locator('[data-oc-id="chat.tool-toggle"]');
    await toggles.first().focus();
    expect((await focused()).id).toBe('chat.tool-toggle');
    await page.keyboard.press('Tab');
    expect((await focused()).id, 'the link follows its button').toBe('chat.tool-file-link');
    await page.keyboard.press('Tab');
    expect((await focused()).id, 'the next row (no file) is next').toBe('chat.tool-toggle');
    await page.keyboard.press('Tab');
    expect((await focused()).id, 'the third row').toBe('chat.tool-toggle');
    await page.keyboard.press('Tab');
    expect((await focused()).id, 'its link').toBe('chat.tool-file-link');
  });

  test('the button still toggles the row, the link still opens the file', async ({ page }) => {
    const shown = scene(1);
    const chat = await open(page, DARK_MODERN, 800, shown);
    await page.locator('[data-oc-id="chat.tool-toggle"]').click();
    await page.locator('[data-oc-id="chat.tool-file-link"]').click();
    const posted = await chat.posted();
    expect(posted).toContainEqual(
      expect.objectContaining({ command: 'opencode.chat.toggleBlock' }),
    );
    expect(posted).toContainEqual(expect.objectContaining({ command: 'opencode.chat.openFile' }));
  });
});
