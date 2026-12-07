// The scenes of the button states test (chat.spec.ts, issue #99): states of the page with buttons,
// each the steps of a fixture up to a step, then a message or an action. Their own file, so that a
// unit test can check the lists of known-axe.ts against them. Test code only.
import { expect, type Page } from '@playwright/test';
import type { HostMessage } from '../../src/chat/protocol';
import { expandTools, STOPPING } from './fixtures';

/** A state of the page with buttons: the steps of a fixture up to `until`, then `act`. */
export interface Scene {
  label: string;
  fixture: string;
  until: string;
  /** Then the host sends this. */
  message?: HostMessage;
  act?: (page: Page) => Promise<void>;
}

/**
 * The button of a step waits 0.75 s after the step opened (issue 135): the scene waits for it, so
 * that it does not change between its look at rest and hovered.
 */
const stepSettled = async (page: Page): Promise<void> => {
  await page.waitForFunction(
    () => document.querySelector('[data-step] [data-oc-state="settling"]') === null,
  );
};

/** The mouse away, so the button the click left it over is at rest; the step's button settled. */
const stepAtRest = async (page: Page) => {
  await page.mouse.move(0, 0);
  await stepSettled(page);
};

/**
 * The buttons in every state they have (issue #99): permission cards (Allow, Allow all, Save, Deny...,
 * the deny step and the confirmations of Allow all and Save (#135), inert while a reply is on its way), form cards (Submit, Dismiss... and the dismiss step, inert
 * while the answers are on their way), Send and the Stops (inert while a Stop is under way), Retry
 * and Compact and retry (disabled while a retry is on its way), the provider buttons and Retry of
 * the connection, Copy, the toggles of Thinking, tool calls and unknown parts, Show all and Jump to
 * latest, the approval mode picker.
 */
export const SCENES: Scene[] = [
  {
    label: 'a finished turn, its calls expanded',
    fixture: 'turn',
    until: 'finished',
    act: (page) => expandTools(page, ['bash', 'edit']),
  },
  { label: 'a permission card and a question', fixture: 'pending', until: 'a permission card' },
  { label: 'the deny step', fixture: 'pending', until: 'a deny that rejects', act: stepSettled },
  {
    label: 'one card for three requests',
    fixture: 'many-pending',
    until: 'three requests of one step',
  },
  {
    label: 'the confirmation of Allow all',
    fixture: 'shell-pending-1000',
    until: 'Allow all of 1000 commands',
    // The click that opened it leaves the mouse over its Allow all: away, so it is at rest.
    act: stepAtRest,
  },
  {
    label: 'the confirmation of Save',
    fixture: 'shell-pending-1000',
    until: 'Save of 1000 patterns',
    // The click that opened it leaves the mouse over its Save all: away, so it is at rest.
    act: stepAtRest,
  },
  { label: 'a reply is on its way', fixture: 'pending', until: 'a reply is on its way' },
  { label: 'a form card', fixture: 'forms', until: 'a form with every type of field' },
  {
    label: 'the dismiss step',
    fixture: 'forms',
    until: 'the dismiss step of the questions',
    act: stepSettled,
  },
  { label: 'answers are on their way', fixture: 'forms', until: 'the answers are on their way' },
  { label: 'subagents work', fixture: 'pending', until: 'subagents work' },
  {
    label: 'a Stop is under way',
    fixture: 'pending',
    until: 'a permission card',
    message: STOPPING,
  },
  { label: 'failed answers', fixture: 'error', until: 'failed answers' },
  {
    label: 'a retry is on its way',
    fixture: 'error',
    until: 'failed answers',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.retry-message"]').first().click();
      await expect(page.locator('[data-oc-id="chat.retry-message"]').first()).toBeDisabled();
    },
  },
  { label: 'disconnected, no provider', fixture: 'connection', until: 'disconnected' },
  // A staged revert (SPEC-CHG-07): Revert of the user messages, Undo revert of the banner; inert
  // while a subagent works or not connected (with Edit and Remove of a held message), and Revert
  // inert while the session itself works.
  { label: 'a staged revert', fixture: 'revert', until: 'a staged revert, the banner' },
  {
    label: 'a staged revert while a subagent works',
    fixture: 'revert',
    until: 'a subagent works: Revert and Undo revert inert',
  },
  {
    label: 'a staged revert, not connected',
    fixture: 'revert',
    until: 'not connected: Revert, Undo revert and the held message inert',
  },
  {
    label: 'Revert while the session works',
    fixture: 'revert',
    until: 'the session works: Revert inert',
  },
  {
    label: 'a session run unattended',
    fixture: 'approval',
    until: 'unattended, three calls approved automatically',
  },
  {
    // The `/` of the slash commands (SPEC-CHAT-08, #170), next to the `+`; the list closed again.
    label: 'the slash commands',
    fixture: 'slash-commands',
    until: "0: only the extension's commands, the / in the toolbar",
    act: async (page) => {
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-oc-id="chat.completion"]')).toHaveCount(0);
    },
  },
  {
    label: 'scrolled up in 1000 messages',
    fixture: 'history',
    until: '1000 messages',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.history"]').evaluate((history) => {
        history.scrollTop = 0;
        history.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
      });
      await expect(page.locator('[data-oc-id="chat.jump-to-latest"]')).toBeVisible();
    },
  },
];
