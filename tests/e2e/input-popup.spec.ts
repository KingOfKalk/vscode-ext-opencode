// SPEC-CHAT-02 (#164), in the real browser: the keys of the completion popup never reach VS Code.
// VS Code's webview host forwards every keydown that bubbles up to the window to its keybindings
// (Enter sends, Escape stops); the harness listens the same way (`Chat.forwarded`). With the popup
// open, Enter and Tab accept and Escape closes, and none of them gets there; without it, Enter and
// Escape do, and Tab moves the focus. The bundle with the fake sources (tests/e2e/global-setup.ts).
import { expect, test, type Page } from '@playwright/test';
import { type InitMessage, PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { openChat } from './harness';
import { DARK_MODERN } from './themes';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

const init: InitMessage = {
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_popup',
  language: 'en',
  strings,
  theme: 'dark',
  session: {
    id: 'ses_popup',
    title: 'Popup',
    status: 'idle',
    statusText: 'Idle',
    icon: 'circle-outline',
    presence: 'known',
    approval: 'asConfigured',
  },
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
};

const FIELD = '[data-oc-id="chat.input"]';
const POPUP = '[data-oc-id="chat.completion"]';
/** The keys of the table that reached the window; typed characters always do. */
const isKey = (key: string) => ['Enter', 'Escape', 'Tab', 'ArrowDown', 'End'].includes(key);
const value = (page: Page) => page.locator(FIELD).inputValue();
const focused = (page: Page) =>
  page.evaluate(() => document.activeElement?.getAttribute('data-oc-id') ?? null);

test.describe('the completion popup, in the browser (SPEC-CHAT-02)', () => {
  test('Enter, Tab and Escape stay in the popup; without it they go on to VS Code', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN, 'completion');
    await chat.send(init);
    await page.locator(FIELD).focus();
    await page.keyboard.type('/');
    await expect(page.getByRole('combobox', { name: 'Message to OpenCode' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(page.getByRole('listbox', { name: 'Commands' }).getByRole('option')).toHaveCount(
      5,
    );
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    expect(await value(page)).toBe('/compact ');
    await expect(page.locator(POPUP)).toHaveCount(0);

    await page.keyboard.type('@');
    await page.keyboard.press('Tab');
    expect(await value(page)).toBe('/compact @src/a.ts ');
    expect(await focused(page)).toBe('chat.input');

    await page.keyboard.type('@');
    await expect(page.locator(POPUP)).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator(POPUP)).toHaveCount(0);
    expect(await value(page)).toBe('/compact @src/a.ts @');
    // None of the popup's keys reached the window; the typed characters did, as they always do.
    expect((await chat.forwarded()).filter(isKey)).toEqual([]);

    // Without the popup: Escape and Enter go on (Stop, Send), and Tab moves the focus on.
    await page.keyboard.press('Escape');
    await page.keyboard.press('Enter');
    expect((await chat.forwarded()).filter(isKey)).toEqual(['Escape', 'Enter']);
    expect(await value(page)).toBe('/compact @src/a.ts @');
    await page.keyboard.press('Tab');
    expect(await focused(page)).not.toBe('chat.input');
  });

  test('the popup sits above the input box and inside the window, 10 rows at most', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN, 'completion');
    await chat.send(init);
    await page.locator(FIELD).focus();
    await page.keyboard.type('/500');
    const popup = await page.locator(POPUP).boundingBox();
    const box = await page.locator('[data-oc-id="chat.input-row"]').boundingBox();
    const option = await page
      .locator('[data-oc-id="chat.completion-option"]')
      .first()
      .boundingBox();
    const list = await page.locator('[data-oc-id="chat.completion-list"]').boundingBox();
    expect(popup && box && option && list).toBeTruthy();
    if (!popup || !box || !option || !list) return;
    expect(popup.y).toBeGreaterThanOrEqual(0);
    expect(popup.y + popup.height).toBeLessThanOrEqual(box.y + 1);
    expect(Math.round(popup.width)).toBe(Math.round(box.width));
    expect(list.height).toBeLessThanOrEqual(option.height * 10 + 1);
    // End reaches the 100th entry, and the list scrolls it into view.
    await page.keyboard.press('End');
    const last = page.locator('[data-oc-id="chat.completion-option"]').last();
    await expect(last).toHaveAttribute('data-oc-state', 'active');
    await expect(last).toBeInViewport();
  });

  test('the release bundle has no source: `/` is text, Enter goes on to VS Code', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init);
    await page.locator(FIELD).focus();
    await page.keyboard.type('/');
    await expect(page.locator(POPUP)).toHaveCount(0);
    await page.keyboard.press('Enter');
    expect((await chat.forwarded()).filter(isKey)).toEqual(['Enter']);
    expect(await value(page)).toBe('/');
  });

  test('@-mentions (#169): Enter while the entries load does nothing, then Enter accepts', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init);
    await page.locator(FIELD).focus();
    // A fast "@src/a" and Enter: the host has not answered, so nothing is sent or accepted.
    await page.keyboard.type('@src/a');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-oc-id="chat.completion-status"]')).toHaveAttribute(
      'data-oc-state',
      'searching',
    );
    expect(await value(page)).toBe('@src/a');
    expect((await chat.forwarded()).filter(isKey)).toEqual([]);
    // The query the host gets, 50 ms after the last key: the newest, numbered.
    const queries = async () =>
      (await chat.posted()).filter(
        (message) => (message as { type?: unknown }).type === 'mentionQuery',
      ) as { seq: number; query: string }[];
    await expect.poll(async () => (await queries()).at(-1)?.query).toBe('src/a');
    const seq = (await queries()).at(-1)?.seq ?? -1;
    await chat.send({
      type: 'mentionResults',
      protocol: PROTOCOL,
      seq,
      entries: [
        { key: '0', kind: 'file', label: 'src/a.ts' },
        { key: '1', kind: 'agent', label: 'reviewer', description: 'Reviews code' },
      ],
    });
    await expect(page.getByRole('listbox', { name: 'Mentions' }).getByRole('option')).toHaveCount(
      2,
    );
    await page.keyboard.press('Enter');
    expect(await value(page)).toBe('@src/a.ts ');
    await expect(page.locator(POPUP)).toHaveCount(0);
    expect((await chat.forwarded()).filter(isKey)).toEqual([]);
    const posted = await chat.posted();
    expect(posted).toContainEqual({ type: 'mentionPick', sessionID: 'ses_popup', seq, key: '0' });
    expect(posted.some((message) => (message as { type?: unknown }).type === 'send')).toBe(false);
    expect(chat.errors).toEqual([]);
  });

  test('only a real pointer move makes an entry active: not opening or scrolling under it', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN, 'completion');
    await chat.send(init);
    await page.locator(FIELD).focus();
    await page.keyboard.type('/100');
    const option = page.locator('[data-oc-id="chat.completion-option"]');
    const box = await option.nth(3).boundingBox();
    expect(box).toBeTruthy();
    if (!box) return;
    await page.keyboard.press('Escape');
    await expect(page.locator(POPUP)).toHaveCount(0);
    // The pointer rests where the fourth entry will be; typing opens the popup under it.
    await page.mouse.move(box.x + 20, box.y + box.height / 2);
    await page.keyboard.press('Backspace');
    await page.keyboard.type('0');
    await expect(option).toHaveCount(100);
    await page.waitForTimeout(200);
    await expect(option.nth(0)).toHaveAttribute('data-oc-state', 'active');
    // A move of the pointer makes the entry under it active.
    await page.mouse.move(box.x + 24, box.y + box.height / 2);
    await expect(option.nth(3)).toHaveAttribute('data-oc-state', 'active');
    // Scrolling the list under the resting pointer leaves it so.
    await page.mouse.wheel(0, box.height * 3);
    await page.waitForTimeout(200);
    await expect(option.nth(3)).toHaveAttribute('data-oc-state', 'active');
    expect(chat.errors).toEqual([]);
  });
});
