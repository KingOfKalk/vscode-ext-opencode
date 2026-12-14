// SPEC-CHAT-13 (issue 392), in the real browser, with the keyboard only: the todo line's button
// takes Tab focus; Enter on it runs `opencode.chat.toggleTodo` through the host, whose `run` opens
// the list; Tab reaches the list (it scrolls); Escape closes it, puts the focus back on the button
// and does not reach VS Code (where Escape would stop the session). Enter again opens it again.
import { expect, test } from '@playwright/test';
import {
  type InitMessage,
  PROTOCOL,
  type RunMessage,
  type ViewSession,
  WEBVIEW_ACTIONS,
} from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { viewTodo } from '../../src/chat/todo';
import { type Chat, openChat } from './harness';
import { DARK_MODERN } from './themes';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

const SESSION: ViewSession = {
  id: 'ses_todo',
  title: 'Todo keys',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  todo: viewTodo({
    message: 'msg_2',
    call: 'call_1',
    todos: Array.from({ length: 40 }, (_, index) => ({
      content: `Step ${String(index + 1)}`,
      status: index < 2 ? 'completed' : index === 2 ? 'in_progress' : 'pending',
    })),
  }),
};

const init: InitMessage = {
  type: 'init',
  protocol: PROTOCOL,
  sessionID: SESSION.id,
  language: 'en',
  strings,
  theme: 'dark',
  session: SESSION,
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [{ id: 'msg_1', role: 'user', text: 'Plan it' }],
};

const BUTTON = '[data-oc-id="chat.todo-button"]';
const LIST = '[data-oc-id="chat.todo-list"]';

/** The commands the page posted since `from`. */
async function commands(chat: Chat, from: number): Promise<unknown[]> {
  return (await chat.posted())
    .slice(from)
    .filter((message) => (message as { type?: unknown }).type === 'command');
}

/** What the host does with the command: it has the page carry it out. */
const run: RunMessage = { type: 'run', protocol: PROTOCOL, action: 'toggleTodo' };

test('the todo line with the keyboard only: Enter opens the list, Escape closes it and gives the focus back (issue 392)', async ({
  page,
}) => {
  const chat = await openChat(page, DARK_MODERN);
  await chat.send(init);
  const button = page.locator(BUTTON);
  await expect(button).toHaveAccessibleName('Todo 2/40 Step 3');
  await expect(button).toHaveAttribute('aria-expanded', 'false');

  // Tab from the title reaches the button (the header's controls come first).
  await page.locator('[data-oc-id="chat.title"]').click();
  for (let step = 0; step < 10; step++) {
    if (await button.evaluate((element) => element === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(button).toBeFocused();

  const before = (await chat.posted()).length;
  await page.keyboard.press('Enter');
  await expect
    .poll(() => commands(chat, before))
    .toEqual([
      { type: 'command', command: WEBVIEW_ACTIONS.toggleTodo.command, sessionID: SESSION.id },
    ]);
  await chat.send(run);
  await expect(page.locator(LIST)).toBeVisible();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  await expect(button).toBeFocused();

  // The list scrolls (40 items, at most 40 % of the window): Tab reaches it, the keys scroll it.
  await page.keyboard.press('Tab');
  await expect(page.locator(LIST)).toBeFocused();
  await page.keyboard.press('End');
  await expect
    .poll(() => page.locator(LIST).evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);

  const forwarded = (await chat.forwarded()).length;
  await page.keyboard.press('Escape');
  await expect(page.locator(LIST)).toHaveCount(0);
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await expect(button).toBeFocused();
  expect((await chat.forwarded()).slice(forwarded)).not.toContain('Escape');

  // Enter again: the command again, and the list opens again.
  const again = (await chat.posted()).length;
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await commands(chat, again)).length).toBe(1);
  await chat.send(run);
  await expect(page.locator(LIST)).toBeVisible();
  expect(chat.errors).toEqual([]);
});
