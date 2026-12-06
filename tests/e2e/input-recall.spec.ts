// FR-CHAT-24, SPEC-CHAT-18, in the real browser: ArrowUp recalls an earlier message only when the
// caret is on the first line the user sees, ArrowDown brings the draft back only from the last,
// so a line that wraps (which jsdom cannot lay out) counts as several lines. Also with a draft of
// the longest allowed length, and the hidden copy that measures the lines leaves nothing behind.
import { expect, test, type Page } from '@playwright/test';
import {
  type InitMessage,
  MAX_PROMPT_LENGTH,
  PROTOCOL,
  type ViewMessage,
} from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { openChat } from './harness';
import { DARK_MODERN } from './themes';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

/** Words that wrap over several lines of the input box at 800 px. */
const WRAPPED = Array.from({ length: 160 }, (_, index) => `word${String(index)}`).join(' ');

const init = (messages: ViewMessage[]): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_recall',
  language: 'en',
  strings,
  theme: 'dark',
  session: {
    id: 'ses_recall',
    title: 'Recall',
    status: 'idle',
    statusText: 'Idle',
    icon: 'circle-outline',
    presence: 'known',
  },
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages,
});

const user = (index: number, text: string): ViewMessage => ({
  id: `msg_${String(index)}`,
  role: 'user',
  text,
});

const FIELD = '[data-oc-id="chat.input"]';
const value = (page: Page) => page.locator(FIELD).inputValue();
const caret = (page: Page) =>
  page.locator(FIELD).evaluate((field: HTMLTextAreaElement) => field.selectionStart);
/** The copies of the text the measurement lays out: none stays in the page. */
const mirrors = (page: Page) => page.locator('body > div[aria-hidden="true"]').count();

/** Presses `key` until the field's text changes; returns the presses it took (at most `limit`). */
async function pressUntilChanged(page: Page, key: string, limit: number): Promise<number> {
  const before = await value(page);
  for (let presses = 1; presses <= limit; presses++) {
    await page.keyboard.press(key);
    if ((await value(page)) !== before) return presses;
  }
  return Number.POSITIVE_INFINITY;
}

test.describe('recall in the input box, in the browser (SPEC-CHAT-18)', () => {
  test('a wrapped draft: ArrowUp walks its lines first and recalls from the first one', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init([user(1, 'older'), user(2, 'newest')]));
    await page.locator(FIELD).fill(WRAPPED);
    expect(await caret(page)).toBe(WRAPPED.length);
    const lines = await page
      .locator(FIELD)
      .evaluate((field: HTMLTextAreaElement) => Math.round(field.scrollHeight / 20));
    expect(lines).toBeGreaterThan(3);
    // The caret is on the last line: the key moves it up until the first, then recalls.
    const presses = await pressUntilChanged(page, 'ArrowUp', 40);
    expect(presses).toBeGreaterThan(2);
    expect(await value(page)).toBe('newest');
    expect(await mirrors(page)).toBe(0);
    // The draft is kept: ArrowDown (a line, the last) brings it back whole.
    await page.keyboard.press('ArrowDown');
    expect(await value(page)).toBe(WRAPPED);
    expect(await page.locator('[data-oc-id="chat.announcement"]').textContent()).toBe('Draft');
  });

  test('a recalled wrapped message: ArrowDown walks its lines before the draft returns', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init([user(1, WRAPPED)]));
    await page.locator(FIELD).fill('mine');
    await page.keyboard.press('ArrowUp');
    expect(await value(page)).toBe(WRAPPED);
    expect(await caret(page)).toBe(0);
    expect(await page.locator('[data-oc-id="chat.announcement"]').textContent()).toBe(
      'Message 1 of 1',
    );
    // From its first line, Down moves the caret down line by line, then brings the draft back.
    const presses = await pressUntilChanged(page, 'ArrowDown', 40);
    expect(presses).toBeGreaterThan(2);
    expect(await value(page)).toBe('mine');
    expect(await mirrors(page)).toBe(0);
  });

  test('0 earlier messages: the arrow keys move the caret', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init([]));
    await page.locator(FIELD).fill('one\ntwo');
    await page.keyboard.press('ArrowUp');
    expect(await caret(page)).toBeLessThan(4);
    expect(await value(page)).toBe('one\ntwo');
  });

  test('modifier keys and a selection keep the caret keys', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init([user(1, 'earlier')]));
    await page.locator(FIELD).fill('draft');
    await page.keyboard.press('Shift+ArrowUp');
    await page.keyboard.press('Alt+ArrowUp');
    expect(await value(page)).toBe('draft');
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+End');
    await page.keyboard.press('ArrowUp');
    expect(await value(page)).toBe('draft');
  });

  test('a draft of 262,144 characters on one line: not recalled from its end, recalled from its start, in time', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    const longDraft = WRAPPED.repeat(Math.ceil(MAX_PROMPT_LENGTH / WRAPPED.length)).slice(
      0,
      MAX_PROMPT_LENGTH,
    );
    await chat.send(init([user(1, 'earlier')]));
    await page.locator(FIELD).focus();
    await page.locator(FIELD).evaluate((field: HTMLTextAreaElement, text: string) => {
      field.value = text;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.setSelectionRange(text.length, text.length);
    }, longDraft);
    // Thousands of lines above the caret: it is not on the first one.
    await page.keyboard.press('ArrowUp');
    expect(await value(page)).toBe(longDraft);
    await page.keyboard.press('Control+Home');
    const started = Date.now();
    await page.keyboard.press('ArrowUp');
    expect(await value(page)).toBe('earlier');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await mirrors(page)).toBe(0);
    // And back to the whole draft.
    await page.keyboard.press('ArrowDown');
    expect(await value(page)).toBe(longDraft);
  });
});
