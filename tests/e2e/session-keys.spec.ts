// SPEC-SES-02, SPEC-CHAT-02 (issue 202, review), in the real browser: F2, Delete and Backspace in
// a field or a list of the page never reach VS Code's keybindings (the harness listens on the
// window, as VS Code's webview host does); in the history they do. The page tells the host
// whether it has the focus outside its fields and lists (`pageFocus`). And the hint of the text
// box, which follows the state, never changes its height, also in German at 320 px.
import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ChatStrings,
  type InitMessage,
  PROTOCOL,
  type ViewSession,
} from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { type Chat, openChat } from './harness';
import { DARK_MODERN } from './themes';

const DE = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
) as Record<string, string>;

const strings = (bundle?: Record<string, string>): ChatStrings =>
  chatStrings((key, ...args) =>
    (bundle?.[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
  );

const SESSION: ViewSession = {
  id: 'ses_keys',
  title: 'Keys',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  approval: 'asConfigured',
};

const init = (
  session: Partial<ViewSession> = {},
  bundle?: Record<string, string>,
): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_keys',
  language: bundle ? 'de' : 'en',
  strings: strings(bundle),
  theme: 'dark',
  session: { ...SESSION, ...session },
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [{ id: 'msg_1', role: 'user', text: 'Hello' }],
});

const FIELD = '[data-oc-id="chat.input"]';
const SESSION_KEYS = ['Delete', 'Backspace', 'F2'];

/** Presses the session keys where the focus is; returns those that reached the window. */
async function press(page: Page, chat: Chat): Promise<string[]> {
  const before = (await chat.forwarded()).length;
  for (const key of SESSION_KEYS) await page.keyboard.press(key);
  return (await chat.forwarded()).slice(before);
}

/** The last `pageFocus` the page posted, or undefined. */
async function pageFocus(chat: Chat): Promise<boolean | undefined> {
  const reports = (await chat.posted()).filter(
    (message): message is { type: string; focused: boolean } =>
      (message as { type?: unknown }).type === 'pageFocus',
  );
  return reports.at(-1)?.focused;
}

test.describe('F2, Delete and Backspace in the chat editor (issue 202)', () => {
  test('the text box keeps them and edits its text; Enter still reaches VS Code', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init());
    await page.locator(FIELD).focus();
    await page.keyboard.type('abc');
    expect(await press(page, chat)).toEqual([]);
    // Backspace deleted a character: only the keybinding is kept from it.
    await expect(page.locator(FIELD)).toHaveValue('ab');
    await page.keyboard.press('Enter');
    expect((await chat.forwarded()).at(-1)).toBe('Enter');
    await expect.poll(() => pageFocus(chat)).toBe(false);
  });

  test('the open list of the approval mode picker keeps them', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init());
    await page.locator('[data-oc-id="chat.approval-picker"]').click();
    await expect(page.getByRole('listbox')).toBeFocused();
    expect(await press(page, chat)).toEqual([]);
    await expect.poll(() => pageFocus(chat)).toBe(false);
  });

  test('the history and a button let them through, and the page says it has the focus', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init());
    await page.locator('[data-oc-id="chat.send"]').focus();
    await expect.poll(() => pageFocus(chat)).toBe(true);
    expect(await press(page, chat)).toEqual(SESSION_KEYS);
    await page.locator(FIELD).focus();
    await expect.poll(() => pageFocus(chat)).toBe(false);
    // A click on the text of a message: the body has the focus.
    await page.getByText('Hello').click();
    await expect.poll(() => pageFocus(chat)).toBe(true);
    expect(await press(page, chat)).toEqual(SESSION_KEYS);
  });
});

test.describe('the hint of the text box follows the state without moving the layout (issue 202)', () => {
  for (const [language, bundle] of [
    ['English', undefined],
    ['German', DE],
  ] as const) {
    for (const width of [320, 800]) {
      test(`${language} at ${String(width)} px: idle, working and held have one height`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 800 });
        const chat = await openChat(page, DARK_MODERN);
        const heights: number[] = [];
        const queue = [{ id: 'msg_q1', text: 'one' }];
        for (const state of [
          {},
          { busy: true, status: 'working', statusText: 'Working' },
          { held: true, queue },
          { held: true, queue, busy: true, stopping: true },
        ] as Partial<ViewSession>[]) {
          await chat.send(init(state, bundle));
          const box = await page.locator(FIELD).boundingBox();
          heights.push(Math.round(box?.height ?? 0));
          // The hint does not make the empty box scroll either.
          const scrolls = await page
            .locator(FIELD)
            .evaluate((field: HTMLTextAreaElement) => field.scrollHeight > field.clientHeight);
          expect(scrolls).toBe(false);
        }
        expect(heights[0]).toBeGreaterThan(0);
        expect(new Set(heights).size).toBe(1);
        await page.screenshot({
          path: test.info().outputPath(`hint-${language}-${String(width)}.png`),
        });
        // Text still grows the box: three lines are higher than the empty box.
        await page.locator(FIELD).fill('one\ntwo\nthree');
        const grown = await page.locator(FIELD).boundingBox();
        expect(Math.round(grown?.height ?? 0)).toBeGreaterThan(heights[0] ?? 0);
      });
    }
  }
});
