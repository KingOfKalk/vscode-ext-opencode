// SPEC-CHAT-04 AC-7, AC-8 (issue 476), FR-CHAT-02, NFR-UX-01: "Thinking" is collapsed from the start, also while the
// model streams its thinking as text; its row says "Thinking… N s" and its step dot pulses while it
// streams. In the four themes: the row at 0, 3 and 3,600 seconds, a part with text and one without,
// two parts in one answer, the pulse (and none with reduced motion, the counter still counting) and
// the contrast of the row (axe). The page clock is the browser's own, driven by Playwright's clock.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { PROTOCOL, type ViewMessage, type ViewPart } from '../../src/chat/protocol';
import { init, toggleBlockOf } from './fixtures';
import { openChat } from './harness';
import { DARK_MODERN, HC_DARK, HC_LIGHT, LIGHT_MODERN, type Theme } from './themes';

/** 09:41:03 UTC on 6 December 2026. */
const AT = Date.UTC(2026, 11, 6, 9, 41, 3);
const THEMES: Theme[] = [DARK_MODERN, LIGHT_MODERN, HC_DARK, HC_LIGHT];
const SHOTS = join(__dirname, '..', '..', 'e2e-output', 'thinking');

const thinking = (extra: Partial<ViewPart> = {}): ViewPart =>
  ({
    kind: 'reasoning',
    text: 'The bundle option is off, so the build never joins the files.',
    state: 'streaming',
    at: AT,
    ...extra,
  }) as ViewPart;

const answer = (parts: ViewPart[], streaming = true): ViewMessage[] => [
  { id: 'msg_user', role: 'user', text: 'Why does the build fail?', at: AT - 1000 },
  {
    id: 'msg_answer',
    role: 'assistant',
    ...(streaming ? { streaming: true as const } : {}),
    parts,
  },
];

async function open(page: Page, theme: Theme, messages: ViewMessage[]) {
  await page.clock.install({ time: AT });
  const chat = await openChat(page, theme);
  await chat.send(init({ messages }));
  await page.locator('[data-oc-id="chat.reasoning-part"]').first().waitFor();
  return chat;
}

const clocks = (page: Page) =>
  page
    .locator('[data-oc-id="chat.reasoning-clock"]')
    .evaluateAll((clocks) => clocks.map((clock) => clock.getAttribute('data-text')));
const dotAnimation = (page: Page) =>
  page
    .locator('[data-oc-id="chat.reasoning-part"] > [data-oc-id="chat.step-dot"]')
    .first()
    .evaluate((dot) => getComputedStyle(dot).animationName);

for (const theme of THEMES) {
  test.describe(theme.name, () => {
    test('streamed thinking text is collapsed; the row counts the seconds and its dot pulses', async ({
      page,
    }) => {
      const chat = await open(page, theme, answer([thinking()]));
      const toggle = page.locator('[data-oc-id="chat.reasoning-toggle"]');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('[data-oc-id="chat.reasoning-text"]')).toHaveCount(0);
      expect(await clocks(page)).toEqual(['Thinking… 0 s']);
      await page.clock.runFor(3000);
      expect(await clocks(page)).toEqual(['Thinking… 3 s']);
      expect(await dotAnimation(page)).toBe('oc-pulse');
      await page
        .locator('[data-oc-id="chat.reasoning-part"]')
        .screenshot({ path: join(SHOTS, `${theme.name}-thinking-collapsed.png`) });
      // After the end: the row reads as before, no pulse, no counter.
      await chat.send({
        type: 'patch',
        protocol: PROTOCOL,
        messages: answer([thinking({ state: 'done', duration: 3000 })], false),
      });
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(await clocks(page)).toEqual([]);
      expect(await dotAnimation(page)).toBe('none');
      await page
        .locator('[data-oc-id="chat.reasoning-part"]')
        .screenshot({ path: join(SHOTS, `${theme.name}-thinking-done.png`) });
      expect(chat.errors, 'console errors').toEqual([]);
    });

    test('opened by the user, it stays open while it streams on', async ({ page }) => {
      await open(page, theme, answer([thinking()]));
      await toggleBlockOf(page, 'msg_answer/reasoning/0');
      const toggle = page.locator('[data-oc-id="chat.reasoning-toggle"]');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('[data-oc-id="chat.reasoning-text"]')).toBeVisible();
      await page.clock.runFor(5000);
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(await clocks(page)).toEqual(['Thinking… 5 s']);
    });

    test('a part without text is a plain row that counts; two parts in one answer count on their own', async ({
      page,
    }) => {
      await open(
        page,
        theme,
        answer([
          thinking({ text: '', at: AT - 2000 }),
          { kind: 'text', text: 'Between', state: 'done' },
          thinking({ at: AT - 61_000 }),
        ]),
      );
      await expect(
        page.locator('[data-oc-id="chat.reasoning-row"] [data-oc-id="chat.reasoning-clock"]'),
      ).toHaveAttribute('data-text', 'Thinking… 2 s');
      expect(await clocks(page)).toEqual(['Thinking… 2 s', 'Thinking… 1 min 1 s']);
      await page.clock.runFor(1000);
      expect(await clocks(page)).toEqual(['Thinking… 3 s', 'Thinking… 1 min 2 s']);
    });

    test('0 s, 59 s and 3,600 s', async ({ page }) => {
      await open(page, theme, answer([thinking({ at: AT - 59_000 })]));
      expect(await clocks(page)).toEqual(['Thinking… 59 s']);
      await page.clock.runFor(1000);
      expect(await clocks(page)).toEqual(['Thinking… 1 min 0 s']);
      await page.clock.runFor(3_540_000);
      expect(await clocks(page)).toEqual(['Thinking… 1 h 0 min']);
    });

    test('reduced motion: no pulse, the counter still counts', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await open(page, theme, answer([thinking()]));
      expect(await dotAnimation(page)).toBe('none');
      await page.clock.runFor(2000);
      expect(await clocks(page)).toEqual(['Thinking… 2 s']);
    });

    test("VS Code's reduce-motion setting: no pulse either", async ({ page }) => {
      await open(page, theme, answer([thinking()]));
      expect(await dotAnimation(page)).toBe('oc-pulse');
      await page.evaluate(() => document.body.classList.add('vscode-reduce-motion'));
      expect(await dotAnimation(page)).toBe('none');
    });

    test('the row of a thinking part reaches the contrast of its theme (axe)', async ({ page }) => {
      await open(page, theme, answer([thinking(), thinking({ text: '' })]));
      const result = await new AxeBuilder({ page })
        .include('[data-oc-id="chat.reasoning-part"]')
        .withRules(['color-contrast'])
        .analyze();
      expect(result.violations.map((violation) => violation.id)).toEqual([]);
    });
  });
}
