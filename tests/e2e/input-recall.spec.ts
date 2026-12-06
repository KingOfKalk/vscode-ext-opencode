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

  test('a draft of 262,144 characters on one line: every press takes about 200 ms at most', async ({
    page,
  }, testInfo) => {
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
    /** Runs one key press in the page and returns how long its handler took, with the result. */
    const timed = (key: string, caretAt?: 'start' | 'end') =>
      page.locator(FIELD).evaluate(
        (field: HTMLTextAreaElement, args: { key: string; caretAt?: string }) => {
          if (args.caretAt === 'start') field.setSelectionRange(0, 0);
          if (args.caretAt === 'end')
            field.setSelectionRange(field.value.length, field.value.length);
          const began = performance.now();
          const event = new KeyboardEvent('keydown', {
            key: args.key,
            bubbles: true,
            cancelable: true,
          });
          field.dispatchEvent(event);
          return { ms: performance.now() - began, recalled: event.defaultPrevented };
        },
        { key, caretAt },
      );
    // From the end of a line of thousands of wrapped lines: not the first line, the caret moves.
    const fromEnd = await timed('ArrowUp', 'end');
    expect(fromEnd.recalled).toBe(false);
    expect(await value(page)).toBe(longDraft);
    // From its start: the first line, recalled; the draft of 262,144 characters leaves the field.
    const recall = await timed('ArrowUp', 'start');
    expect(recall.recalled).toBe(true);
    expect(await value(page)).toBe('earlier');
    // And back: the whole draft is written again.
    const back = await timed('ArrowDown');
    expect(back.recalled).toBe(true);
    expect(await value(page)).toBe(longDraft);
    // The same text as a recalled message: Down from its start is not on its last line.
    await page.locator(FIELD).fill('d');
    await chat.send(init([user(1, 'earlier'), user(2, longDraft)]));
    expect((await timed('ArrowUp', 'start')).recalled).toBe(true);
    expect(await value(page)).toBe(longDraft);
    const fromStart = await timed('ArrowDown', 'start');
    expect(fromStart.recalled).toBe(false);
    expect(await value(page)).toBe(longDraft);
    testInfo.annotations.push({
      type: 'handler ms',
      description: `end ${fromEnd.ms.toFixed(0)}, recall ${recall.ms.toFixed(0)}, back ${back.ms.toFixed(0)}, down from start ${fromStart.ms.toFixed(0)}`,
    });
    for (const press of [fromEnd, recall, back, fromStart]) expect(press.ms).toBeLessThan(200);
    expect(await mirrors(page)).toBe(0);
  });

  test('a caret at a wrap point counts for the line it is drawn on', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    // One word with no break: the browser breaks it where the line is full.
    const word = 'x'.repeat(1500);
    await chat.send(init([user(1, 'earlier')]));
    await page.locator(FIELD).fill(word);
    await page.keyboard.press('Control+Home');
    // One line down: the caret stands at the wrap point, the start of the second line.
    await page.keyboard.press('ArrowDown');
    const wrap = await caret(page);
    expect(wrap).toBeGreaterThan(10);
    expect(wrap).toBeLessThan(word.length);
    // It is on the second line: ArrowUp moves it, nothing is recalled.
    await page.keyboard.press('ArrowUp');
    expect(await value(page)).toBe(word);
    expect(await caret(page)).toBe(0);
    // The same at the start of the last line, for ArrowDown, with the word recalled.
    await page.locator(FIELD).fill('');
    await chat.send(init([user(1, word), user(2, 'x')]));
    await page.locator(FIELD).focus();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    expect(await value(page)).toBe(word);
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Home');
    const lastLineStart = await caret(page);
    expect(lastLineStart).toBeGreaterThan(wrap);
    expect(lastLineStart).toBeLessThan(word.length);
    // Its last line: the next message comes ('x', the newer one), not a caret move.
    await page.keyboard.press('ArrowDown');
    expect(await value(page)).toBe('x');
  });

  test('ArrowUp then a keystroke: Ctrl+Z brings the draft back', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init([user(1, 'earlier')]));
    await page.locator(FIELD).fill('my draft');
    await page.keyboard.press('ArrowUp');
    expect(await value(page)).toBe('earlier');
    await page.keyboard.type('x');
    expect(await value(page)).toBe('xearlier');
    // The browser's undo history holds the recall as an edit: at most two steps back.
    let steps = 0;
    while ((await value(page)) !== 'my draft' && steps < 3) {
      await page.keyboard.press('Control+z');
      steps++;
    }
    expect(await value(page)).toBe('my draft');
  });

  test('the end of a text of more than ten lines is in view after ArrowDown, its start after ArrowUp', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    const tall = Array.from({ length: 40 }, (_, index) => `line ${String(index + 1)}`).join('\n');
    await chat.send(init([user(1, 'older'), user(2, tall)]));
    await page.locator(FIELD).focus();
    const view = () =>
      page.locator(FIELD).evaluate((field: HTMLTextAreaElement) => ({
        top: field.scrollTop,
        bottom: field.scrollHeight - field.clientHeight - field.scrollTop,
        scrolls: field.scrollHeight > field.clientHeight,
      }));
    await page.keyboard.press('ArrowUp');
    expect(await value(page)).toBe(tall);
    expect(await view()).toMatchObject({ top: 0, scrolls: true });
    await page.keyboard.press('ArrowUp');
    expect(await value(page)).toBe('older');
    // Down: the tall message, the caret at its end, scrolled to its last line.
    await page.keyboard.press('ArrowDown');
    expect(await value(page)).toBe(tall);
    expect(await caret(page)).toBe(tall.length);
    const end = await view();
    expect(end.scrolls).toBe(true);
    expect(Math.abs(end.bottom)).toBeLessThan(2);
    // And Up to it from the draft shows its start: the caret is at 0, the text area at the top.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    expect(await value(page)).toBe('');
    await page.keyboard.press('ArrowUp');
    expect(await value(page)).toBe(tall);
    expect((await view()).top).toBe(0);
  });
});
