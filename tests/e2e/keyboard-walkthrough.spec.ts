// SPEC-PLAT-02 AC-1, SPEC-PLAT-03, NFR-UX-01.1 (issue #429), in the real browser: a chat editor
// used with the keyboard only, from a fresh chat. The test plays VS Code's part where the page
// hands a key or a button to it (a keybinding runs a command, the host answers with `run` or with
// the new state), and it only presses keys: type and send, expand a tool block, answer a
// permission card (Ctrl+Alt+P), answer a form, open the changes panel and a diff, switch the
// review mode, open the todo list, show a diagram's source, cancel. At every step the focus is on
// a control (never on the body), shows an outline, and the control has an accessible name.
// Also: a chat with 0, 1 and 1,000 messages (the focus survives scrolling by keyboard through the
// virtualized history), and 3 pending cards in a row.
import { expect, test, type Page } from '@playwright/test';
import {
  type HostMessage,
  type PatchMessage,
  PROTOCOL,
  type ViewMessage,
  type ViewPending,
  type ViewSession,
  type ViewTool,
  WEBVIEW_ACTIONS,
} from '../../src/chat/protocol';
import { viewTodo } from '../../src/chat/todo';
import {
  card,
  CHANGED_FILES,
  changesTurn,
  configDiff,
  DIAGRAM_SOURCE,
  heldCard,
  init,
  PANEL_GROUPS,
  QUESTION,
  sessionChanges,
  toolbarSession,
  user,
  WORKING,
} from './fixtures';
import { type Chat, openChat } from './harness';
import {
  commandsSince,
  expectFocusOn,
  expectFocusShown,
  hostRuns,
  latestQuery,
  keyOf,
  stopAt,
  tabTo,
} from './keyboard';
import { DARK_MODERN } from './themes';

const INPUT = '[data-oc-id="chat.input"]';
const PROMPT = 'Fix the failing build';

const patch = (extra: Omit<PatchMessage, 'type' | 'protocol'>) =>
  ({ type: 'patch', protocol: PROTOCOL, ...extra }) as HostMessage;

const idle = (extra: Partial<ViewSession> = {}) => toolbarSession(extra);
const working = (extra: Partial<ViewSession> = {}) => toolbarSession({ ...WORKING, ...extra });
const waiting = (pending: ViewPending[], extra: Partial<ViewSession> = {}) =>
  toolbarSession({
    status: 'waiting-permission',
    statusText: 'Waiting for permission',
    icon: 'shield',
    busy: true,
    pending,
    ...extra,
  });

const bash: ViewTool = {
  kind: 'tool',
  id: 'call_bash',
  name: 'bash',
  status: 'completed',
  icon: 'terminal',
  target: 'npm test',
  input: '{"command": "npm test"}',
  output: 'ok  tests/unit/build.test.ts',
  duration: 1200,
};

const answer = (id: string, tools: ViewTool[] = [bash]): ViewMessage => ({
  id,
  role: 'assistant',
  parts: [{ kind: 'text', text: 'I ran the tests.', state: 'done' }, ...tools],
});

/** The text of the latest announcement of a live region (empty when it said nothing). */
const said = (page: Page, region: 'chat.announcer' | 'chat.pending-announcer') =>
  page.locator(`[data-oc-id="${region}"]`).innerText();

/** Where a key goes: VS Code's keybinding hears it first (the window), then the page acts. */
async function press(page: Page, chat: Chat, key: string): Promise<string> {
  await page.keyboard.press(key);
  const keys = await chat.forwarded();
  return keys.at(-1) ?? '';
}

test.describe('a chat editor with the keyboard only (SPEC-PLAT-02 AC-1)', () => {
  test('type and send, expand a tool block, answer a permission card and a form, open the changes and a diff, switch the review mode, open the todo list, show a diagram source, cancel', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const chat = await openChat(page, DARK_MODERN);
    const input = page.locator(INPUT);
    let posted = 0;
    /** The commands the page posted since the last look, run by the host. */
    const runCommands = async () => {
      const before = posted;
      posted = await hostRuns(chat, posted);
      return commandsSince(chat, before);
    };

    await test.step('a fresh chat: the host opens it and puts the focus in the input box', async () => {
      await chat.send(init({ session: idle(), messages: [] }));
      await chat.send({ type: 'focusInput', protocol: PROTOCOL });
      await expectFocusOn(page, input, 'fresh chat');
      await expect(page.locator('[data-oc-id="chat.history-empty"]')).toBeVisible();
    });

    await test.step('type and send: Enter reaches VS Code, which runs Send', async () => {
      await page.keyboard.type(PROMPT);
      posted = (await chat.posted()).length;
      expect(await press(page, chat, keyOf('opencode.chat.send'))).toBe('Enter');
      await chat.send({ type: 'run', protocol: PROTOCOL, action: 'send' });
      const sent = (await chat.posted())
        .slice(posted)
        .filter((m) => (m as { type: string }).type === 'send');
      expect(sent).toEqual([{ type: 'send', sessionID: 'ses_e2e', text: PROMPT }]);
      // The host answers: sent, the message in the history, the session works.
      await chat.send({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: true,
        text: PROMPT,
      });
      await chat.send(
        patch({
          session: working(),
          messages: [user('msg_1', PROMPT)],
          order: ['msg_1'],
        }),
      );
      await expect(input).toHaveValue('');
      await expectFocusOn(page, input, 'after Send');
      await expect.poll(() => said(page, 'chat.announcer')).toContain('OpenCode is answering');
      posted = (await chat.posted()).length;
    });

    await test.step('expand a tool block: Shift+Tab to its button, Enter', async () => {
      await chat.send(
        patch({
          session: working(),
          messages: [{ ...answer('msg_2'), streaming: true }],
          order: ['msg_1', 'msg_2'],
        }),
      );
      const toggle = page.locator('[data-oc-id="chat.tool-toggle"]').first();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await tabTo(page, toggle, { back: true });
      await page.keyboard.press('Enter');
      const sent = await runCommands();
      expect(sent.map((c) => c.command)).toEqual([WEBVIEW_ACTIONS.toggleBlock.command]);
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expectFocusOn(page, toggle, 'expanded tool block');
      await expect(page.locator('[data-oc-id="chat.tool-output"]').first()).toBeVisible();
    });

    await test.step('a permission card: announced without moving the focus; Ctrl+Alt+P focuses it, Tab and Enter answer', async () => {
      const toggle = page.locator('[data-oc-id="chat.tool-toggle"]').first();
      await chat.send(patch({ session: waiting([card(1)]) }));
      await expect
        .poll(() => said(page, 'chat.pending-announcer'))
        .toBe('Permission needed: shell npm run task-1');
      // SPEC-PLAT-03 AC-2: the request is announced, the focus stays where it was.
      await expect(toggle).toBeFocused();
      await press(page, chat, keyOf('opencode.pending.focusNext'));
      await chat.send({ type: 'run', protocol: PROTOCOL, action: 'focusNext' });
      const cardElement = page.getByRole('group', {
        name: 'Permission needed: shell npm run task-1',
      });
      await expectFocusOn(page, cardElement, 'the permission card');
      const allow = cardElement.getByRole('button', { name: 'Allow once' });
      await expect(allow).not.toHaveAttribute('aria-disabled', 'true');
      await tabTo(page, allow);
      await page.keyboard.press('Enter');
      const sent = await runCommands();
      expect(sent).toEqual([
        expect.objectContaining({
          command: WEBVIEW_ACTIONS.allowOnce.command,
          request: 'per_1',
        }),
      ]);
      // The host answers: the request is gone; the focus goes to the input box, not to the body.
      await chat.send(patch({ session: working() }));
      await expectFocusOn(page, input, 'after the card went');
    });

    await test.step('a form: Ctrl+Alt+P focuses it, Tab through the fields, Submit with Enter', async () => {
      await chat.send(patch({ session: waiting([QUESTION]) }));
      await expect
        .poll(() => said(page, 'chat.pending-announcer'))
        .toBe('Question waiting: Which branch should the fix go to?');
      await expectFocusOn(page, input, 'the form is announced, the focus stays');
      await press(page, chat, keyOf('opencode.pending.focusNext'));
      await chat.send({ type: 'run', protocol: PROTOCOL, action: 'focusNext' });
      const cardElement = page.getByRole('group', {
        name: 'Question waiting: Which branch should the fix go to?',
      });
      await expectFocusOn(page, cardElement, 'the form card');
      const submit = cardElement.getByRole('button', { name: 'Submit' });
      await expect(submit).not.toHaveAttribute('aria-disabled', 'true');
      // The first control of the card: the options; the arrow keys choose, Space selects.
      await page.keyboard.press('Tab');
      await expectFocusShown(page, 'the first option of the form');
      await page.keyboard.press('Space');
      await tabTo(page, submit);
      await page.keyboard.press('Enter');
      const sent = await runCommands();
      expect(sent).toEqual([
        expect.objectContaining({ command: WEBVIEW_ACTIONS.submitForm.command, form: 'que_1' }),
      ]);
      await chat.send(patch({ session: working() }));
      await expectFocusOn(page, input, 'after the form went');
    });

    await test.step('the answer is done and changed files: open the changes panel and a diff', async () => {
      await chat.send(
        patch({
          session: idle({ changes: CHANGED_FILES.length }),
          messages: changesTurn(CHANGED_FILES),
          order: ['msg_1', 'msg_2', 'msg_c1', 'msg_c2'],
        }),
      );
      const changes = page.locator('[data-oc-id="chat.changes-button"]');
      await tabTo(page, changes, { back: true });
      await page.keyboard.press('Enter');
      expect((await runCommands()).map((c) => c.command)).toEqual([
        WEBVIEW_ACTIONS.showChanges.command,
      ]);
      await expect(page.locator('[data-oc-id="chat.changes-panel"]')).toBeVisible();
      const asked = await latestQuery(chat, 'changesQuery');
      await chat.send(sessionChanges(asked.seq, PANEL_GROUPS, true));
      await expect(page.locator('[data-oc-id="chat.changes-group"]')).toHaveCount(3);
      await expectFocusOn(page, changes, 'the changes panel is open');
      // Enter again closes it.
      await page.keyboard.press('Enter');
      await runCommands();
      await expect(page.locator('[data-oc-id="chat.changes-panel"]')).toHaveCount(0);
      await expectFocusOn(page, changes, 'the changes panel is closed');

      // A row opens with Enter, its diff comes, Open diff posts its command.
      const row = page.locator('[data-oc-id="chat.change-toggle"]').first();
      await tabTo(page, row, { back: true });
      await page.keyboard.press('Enter');
      await runCommands();
      await expect(page.locator('[data-oc-id="chat.diff"]')).toBeVisible();
      // The host answers the page's query, by the number the page asked with.
      const query = await latestQuery(chat, 'diffQuery');
      await chat.send(configDiff(query.seq, 'compact'));
      await expect(page.locator('[data-oc-id="chat.diff"]')).toHaveAttribute(
        'data-oc-state',
        'compact',
      );
      await expectFocusOn(page, row, 'the row is open');
      const openDiff = page.locator('[data-oc-id="chat.diff-open-diff"]').first();
      await tabTo(page, openDiff);
      await page.keyboard.press('Enter');
      const sent = await runCommands();
      expect(sent).toEqual([
        expect.objectContaining({
          command: WEBVIEW_ACTIONS.openDiff.command,
          change: { path: 'src/build/config.ts', turn: 'msg_c1' },
        }),
      ]);
      await expectFocusOn(page, openDiff, 'Open diff');
    });

    await test.step('switch the review mode: Enter opens the list, the arrow keys move, Enter chooses', async () => {
      const picker = page.locator('[data-oc-id="chat.review-picker"]');
      await tabTo(page, picker);
      await expect(picker).toHaveAttribute('aria-expanded', 'false');
      await page.keyboard.press('Enter');
      const list = page.getByRole('listbox');
      await expect(list).toBeFocused();
      await expectFocusShown(page, 'the review mode list');
      // Per task is chosen; Down moves to None.
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      const sent = await runCommands();
      expect(sent).toEqual([
        expect.objectContaining({
          command: WEBVIEW_ACTIONS.setReviewMode.command,
          reviewMode: 'none',
        }),
      ]);
      await expectFocusOn(page, picker, 'the review mode picker after the choice');
      await chat.send(patch({ session: idle({ review: 'none', changes: CHANGED_FILES.length }) }));
      await expect(picker).toHaveAccessibleName('Review: No review');
    });

    await test.step('the todo list: Enter on its line opens it, Escape closes it, the focus stays', async () => {
      const todo = viewTodo({
        message: 'msg_2',
        call: 'call_todo',
        todos: [
          { content: 'Read the build script', status: 'completed' },
          { content: 'Fix the esbuild configuration', status: 'in_progress' },
          { content: 'Run the whole test suite', status: 'pending' },
        ],
      });
      await chat.send(patch({ session: idle({ todo, review: 'none' }) }));
      const button = page.locator('[data-oc-id="chat.todo-button"]');
      await tabTo(page, button, { back: true });
      await page.keyboard.press('Enter');
      await runCommands();
      await expect(page.locator('[data-oc-id="chat.todo-list"]')).toBeVisible();
      await expectFocusOn(page, button, 'the todo list is open');
      const forwarded = (await chat.forwarded()).length;
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-oc-id="chat.todo-list"]')).toHaveCount(0);
      await expectFocusOn(page, button, 'the todo list is closed');
      // Escape in the todo list is the page's: it never reaches VS Code, where it would stop the session.
      expect((await chat.forwarded()).slice(forwarded)).not.toContain('Escape');
    });

    await test.step('a diagram: Enter on Show source shows the source', async () => {
      await chat.send(
        patch({
          messages: [
            {
              id: 'msg_d',
              role: 'assistant',
              parts: [
                {
                  kind: 'text',
                  text: `The flow:\n\n\`\`\`mermaid\n${DIAGRAM_SOURCE}\n\`\`\``,
                  state: 'done',
                },
              ],
            },
          ],
          order: ['msg_1', 'msg_2', 'msg_c1', 'msg_c2', 'msg_d'],
        }),
      );
      const diagram = page.locator('[data-oc-id="chat.diagram"]').first();
      // A diagram is drawn when it is in view.
      await diagram.scrollIntoViewIfNeeded();
      await expect(diagram).toHaveAttribute('data-oc-state', 'rendered', { timeout: 30_000 });
      const toggle = page.locator('[data-oc-id="chat.diagram-toggle"]').first();
      await expect(toggle).toHaveAttribute('aria-pressed', 'false');
      await tabTo(page, toggle, { back: true });
      await page.keyboard.press('Enter');
      expect((await runCommands()).map((c) => c.command)).toEqual([
        WEBVIEW_ACTIONS.toggleDiagramSource.command,
      ]);
      await expect(toggle).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('[data-oc-id="chat.diagram-source"]').first()).toBeVisible();
      await expectFocusOn(page, toggle, 'Show source');
    });

    await test.step('cancel: Escape in the input box reaches VS Code, Stop is a button', async () => {
      await chat.send(patch({ session: working({ review: 'none' }) }));
      await input.focus();
      await expectFocusOn(page, input, 'the input box while it works');
      expect(await press(page, chat, keyOf('opencode.chat.cancel'))).toBe('Escape');
      // The page leaves the key to VS Code's keybinding and keeps the focus.
      await expectFocusOn(page, input, 'after Escape');
      const stop = page.locator('[data-oc-id="chat.stop"]');
      await tabTo(page, stop);
      await page.keyboard.press('Enter');
      expect((await runCommands()).map((c) => c.command)).toEqual([WEBVIEW_ACTIONS.cancel.command]);
      // The host stops it: the session is cancelled and idle, the focus is not lost.
      await chat.send(patch({ session: idle({ review: 'none', status: 'cancelled' }) }));
      expect((await stopAt(page)).lost).toBe(false);
    });

    expect(await chat.violations(), 'content security policy violations').toEqual([]);
    expect(chat.errors, 'console errors').toEqual([]);
  });
});

/** `count` messages: a question and an answer with a tool call each (the toggles of the tool calls are Tab stops). */
const conversation = (count: number): ViewMessage[] =>
  Array.from({ length: count }, (_, index): ViewMessage[] =>
    index % 2 === 0
      ? [user(`msg_u${String(index)}`, `Question ${String(index)}`)]
      : [answer(`msg_a${String(index)}`, [{ ...bash, id: `call_${String(index)}` }])],
  ).flat();

test.describe('a chat with 0, 1 and 1,000 messages', () => {
  const open = async (page: Page, messages: ViewMessage[]) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init({ session: idle(), messages }));
    await chat.send({ type: 'focusInput', protocol: PROTOCOL });
    await expectFocusOn(page, page.locator(INPUT), 'the input box of the chat');
    return chat;
  };

  test('0 messages: the history is a region with a name, Tab goes from it to the input box and out of the page', async ({
    page,
  }) => {
    await open(page, []);
    await expect(page.locator('[data-oc-id="chat.history-empty"]')).toBeVisible();
    const history = page.getByRole('log', { name: 'Messages' });
    // Shift+Tab from the input box reaches the history (a scrolling region is a Tab stop).
    await tabTo(page, history, { back: true });
    await expectFocusOn(page, history, 'the empty history');
    const stops = await tabTo(page, page.locator(INPUT));
    expect(stops.at(-1)).toBe('chat.input');
  });

  test('1 message: Tab goes through the history, its button and on to the input box', async ({
    page,
  }) => {
    await open(page, [user('msg_1', 'Hello'), answer('msg_2')]);
    const toggle = page.locator('[data-oc-id="chat.tool-toggle"]');
    await tabTo(page, toggle, { back: true });
    await expectFocusOn(page, toggle, 'the tool button');
    // Down the page again to the input box: every stop shows its focus.
    await tabTo(page, page.locator(INPUT));
  });

  test('1,000 messages: the focus on a button survives scrolling the virtualized history by keyboard', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const messages = conversation(1000);
    expect(messages).toHaveLength(1000);
    const chat = await open(page, messages);
    const history = page.locator('[data-oc-id="chat.history"]');
    // The history draws a part of it only.
    const drawn = () => page.locator('[data-message-id]').count();
    expect(await drawn()).toBeLessThan(200);
    const toggle = page.locator('[data-oc-id="chat.tool-toggle"]').last();
    await tabTo(page, toggle, { back: true });
    const block = await toggle.getAttribute('data-block');
    expect(block).not.toBeNull();
    const focusedBlock = () =>
      page.evaluate(() => document.activeElement?.getAttribute('data-block') ?? null);
    const top = () => history.evaluate((element) => element.scrollTop);
    const start = await top();
    // Page Up 40 times, Home, then Page Down and End: the focused button stays in the page and has
    // the focus, though it is far out of view and 990 messages lie between.
    for (let press = 0; press < 40; press++) await page.keyboard.press('PageUp');
    await expect.poll(top).toBeLessThan(start - 10_000);
    expect(await focusedBlock()).toBe(block);
    await page.keyboard.press('Home');
    await expect.poll(top).toBeLessThan(300);
    expect(await focusedBlock()).toBe(block);
    await expectFocusShown(page, 'the button after Page Up and Home');
    // The page keeps drawing a part of the history, plus the message that has the focus.
    expect(await drawn()).toBeLessThan(200);
    await page.keyboard.press('End');
    await expect.poll(async () => (await top()) > start - 5).toBe(true);
    expect(await focusedBlock()).toBe(block);
    // Tab goes on from the button, not from the top of the page.
    const before = await stopAt(page);
    await page.keyboard.press('Tab');
    const after = await expectFocusShown(page, 'the stop after the button');
    expect(after.id).not.toBe(before.id === 'body' ? '' : 'body');
    expect(chat.errors).toEqual([]);
  });

  test('Jump to latest goes away while it has the focus: the focus goes to the history, not to the page', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const chat = await open(page, conversation(60));
    const history = page.locator('[data-oc-id="chat.history"]');
    const jump = page.locator('[data-oc-id="chat.jump-to-latest"]');
    // The user scrolled up: "Jump to latest" shows.
    await history.evaluate((element) => {
      element.scrollTop -= 3000;
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
    });
    await expect(jump).toBeVisible();
    await tabTo(page, jump, { back: true });
    await expectFocusOn(page, jump, 'Jump to latest');
    // The history reaches its end by other means (the answer grows, or the wheel): the button goes.
    await history.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }));
    });
    await expect(jump).toHaveCount(0);
    await expectFocusShown(page, 'after Jump to latest went away');
    expect(chat.errors).toEqual([]);
  });
});

test.describe('3 pending cards in a row', () => {
  const cards = (): ViewPending[] => [card(1), QUESTION, heldCard(1)];
  const names = [
    'Permission needed: shell npm run task-1',
    'Question waiting: Which branch should the fix go to?',
    'Review needed: apply_patch src/build/config.ts, src/build/targets.ts',
  ];

  test('Ctrl+Alt+P goes from card to card and round, the answer of a card moves the focus to the next', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(init({ session: idle(), messages: [user('msg_1', PROMPT)] }));
    await chat.send({ type: 'focusInput', protocol: PROTOCOL });
    // The three cards come at once: one assertive announcement of all three, the focus stays.
    await chat.send(patch({ session: waiting(cards()) }));
    await expect.poll(() => said(page, 'chat.pending-announcer')).toBe(names.join('. '));
    await expectFocusOn(page, page.locator(INPUT), 'the cards are announced, the focus stays');
    const group = (index: number) => page.getByRole('group', { name: names[index] });
    for (const index of [0, 1, 2, 0, 1]) {
      await press(page, chat, keyOf('opencode.pending.focusNext'));
      await chat.send({ type: 'run', protocol: PROTOCOL, action: 'focusNext' });
      await expectFocusOn(page, group(index), `card ${String(index + 1)} of 3`);
    }
    // Back on the first card: Tab to Allow once, Enter; the host answers; the second card has the focus.
    await press(page, chat, keyOf('opencode.pending.focusNext'));
    await chat.send({ type: 'run', protocol: PROTOCOL, action: 'focusNext' });
    await expectFocusOn(page, group(2), 'card 3 of 3');
    await press(page, chat, keyOf('opencode.pending.focusNext'));
    await chat.send({ type: 'run', protocol: PROTOCOL, action: 'focusNext' });
    const first = group(0);
    await expectFocusOn(page, first, 'card 1 of 3 again');
    const allow = first.getByRole('button', { name: 'Allow once' });
    await expect(allow).not.toHaveAttribute('aria-disabled', 'true');
    await tabTo(page, allow);
    const posted = (await chat.posted()).length;
    await page.keyboard.press('Enter');
    expect(await commandsSince(chat, posted)).toEqual([
      expect.objectContaining({ command: WEBVIEW_ACTIONS.allowOnce.command, request: 'per_1' }),
    ]);
    await chat.send(patch({ session: waiting(cards().slice(1)) }));
    // The card after the answered one takes the focus: not the body, not the input box.
    await expect
      .poll(() => group(1).evaluate((card) => card.contains(document.activeElement)))
      .toBe(true);
    await expectFocusShown(page, 'after the first card went');
    // The other two go: the focus ends in the input box.
    await chat.send(patch({ session: working() }));
    await expectFocusOn(page, page.locator(INPUT), 'after the last card went');
    expect(chat.errors).toEqual([]);
  });
});
