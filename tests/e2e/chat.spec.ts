// SPEC-DIST-05 (webview, Playwright), SPEC-CHAT-11 (NFR-SEC-06), SPEC-CHAT-17, SPEC-PLAT-03 AC-1:
// the real chat page in Chromium. Every state of the fixtures is shown in the loud palette, Dark
// Modern and Light Modern; it must raise no content security policy violation, no error and no
// request outside the page's origin; the loud palette finds every colour that is not a variable's
// (a hard-coded one, or an element nobody styled); axe finds no critical or serious violation in
// the two real themes. Screenshots are the artifacts of the CI job; there is no visual diff.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { strayColours } from './colors';
import { FIXTURES } from './fixtures';
import { type Finding, isKnown, KNOWN_FINDINGS, type KnownFinding } from './known-axe';
import { openChat, type Chat } from './harness';
import { DARK_MODERN, LOUD, PALETTE, THEMES } from './themes';

const SCREENSHOTS =
  process.env.E2E_SCREENSHOTS ?? join(__dirname, '..', '..', 'e2e-output', 'screenshots');

/** Two frames: the app renders after the message, and the history lays out after that. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
  );

/** The whole turn, from its first message to its last. */
async function playTurn(chat: Chat): Promise<void> {
  const turn = FIXTURES.find((fixture) => fixture.name === 'turn');
  for (const step of turn?.steps ?? []) if (step.message) await chat.send(step.message);
  await settle(chat.page);
}

/** What no state may show, in any theme. */
async function expectClean(chat: Chat): Promise<void> {
  expect(await chat.violations(), 'content security policy violations').toEqual([]);
  expect(chat.errors, 'console errors').toEqual([]);
  expect(chat.foreign, 'requests outside the webview origin').toEqual([]);
}

/** The colours of the page are all the palette's (loud theme). */
async function expectPaletteOnly(chat: Chat): Promise<void> {
  const found = await chat.colours();
  expect(found.length).toBeGreaterThan(100);
  expect(strayColours(found, PALETTE)).toEqual([]);
}

/** A node of an axe finding. */
type NodeResult = Awaited<ReturnType<AxeBuilder['analyze']>>['violations'][number]['nodes'][number];

/** `color-contrast`: the colours axe measured. */
function contrastColours(node: NodeResult): { fg?: string; bg?: string } {
  const data = node.any[0]?.data as { fgColor?: string; bgColor?: string } | undefined;
  return data?.fgColor === undefined ? {} : { fg: data.fgColor, bg: data.bgColor };
}

/** The critical and serious findings of axe on the page now. */
async function seriousFindings(page: Page): Promise<Finding[]> {
  // `document-title`: the page is the content of a frame of VS Code, which names it (the editor tab
  // and its frame); it has no window title of its own to give, and the harness is no window.
  const { violations } = await new AxeBuilder({ page }).disableRules(['document-title']).analyze();
  return violations
    .filter((violation) => violation.impact === 'critical' || violation.impact === 'serious')
    .flatMap((violation) =>
      violation.nodes.map((node) => ({
        rule: violation.id,
        impact: violation.impact ?? '',
        help: violation.help,
        target: node.target.join(' '),
        html: node.html,
        ...contrastColours(node),
      })),
    );
}

for (const fixture of FIXTURES) {
  for (const theme of THEMES) {
    test(`${fixture.name} in ${theme.name}`, async ({ page }) => {
      const chat = await openChat(page, theme);
      const known = KNOWN_FINDINGS.filter(
        (finding) => finding.theme === theme.slug && finding.fixture === fixture.name,
      );
      const seen = new Set<KnownFinding>();
      mkdirSync(SCREENSHOTS, { recursive: true });
      for (const [index, step] of fixture.steps.entries()) {
        await test.step(step.label, async () => {
          if (step.message) await chat.send(step.message);
          await step.act?.(page);
          await settle(page);
          await expect(page.locator('[data-oc-id="chat.app"]')).toBeVisible();
          // Every state, for a look by eye: fixture, step, theme.
          const label = step.label
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '');
          await page.screenshot({
            path: join(
              SCREENSHOTS,
              `${fixture.name}-${String(index + 1)}-${label}--${theme.slug}.png`,
            ),
            animations: 'disabled',
          });
          await expectClean(chat);
          if (theme === LOUD) await expectPaletteOnly(chat);
          if (theme.realContrast) {
            const unknown: Finding[] = [];
            for (const finding of await seriousFindings(page)) {
              const match = known.find((entry) => isKnown(entry, finding));
              if (match) seen.add(match);
              else unknown.push(finding);
            }
            expect(unknown, 'axe: critical and serious findings').toEqual([]);
          }
        });
      }
      // A known finding that is gone: its entry goes too.
      expect(
        known.filter((entry) => !seen.has(entry)).map((entry) => entry.reason),
        'known-axe.ts entries that no longer occur',
      ).toEqual([]);
    });
  }
}

test.describe('interaction', () => {
  test('hover, focus and a keyboard walk keep the palette and the policy', async ({ page }) => {
    const chat = await openChat(page, LOUD);
    await playTurn(chat);
    await settle(page);
    await page.locator('[data-oc-id="chat.tool-toggle"]').first().click();
    await page.locator('[data-oc-id="chat.code-block"]').first().hover();
    await expectPaletteOnly(chat);
    await page.locator('[data-oc-id="chat.input"]').click();
    await page.locator('[data-oc-id="chat.input"]').fill('Is the build green?');
    await expectPaletteOnly(chat);
    // The keyboard: focus rings (SPEC-PLAT-02) are drawn in the focus colour, nothing else.
    await page.keyboard.press('Shift+Tab');
    for (let index = 0; index < 12; index += 1) {
      await page.keyboard.press('Shift+Tab');
      await expectPaletteOnly(chat);
    }
    await expectClean(chat);
  });
});

test.describe('content security policy (SPEC-CHAT-11)', () => {
  test('the page has the policy with its nonce, and nothing that bypasses it', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await playTurn(chat);
    await settle(page);
    const meta = await page
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute('content');
    expect(meta).toBe(chat.csp);
    expect(meta).toContain(`script-src 'nonce-${chat.nonce}'`);
    expect(meta).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
    expect(meta).toContain("default-src 'none'");
    expect(meta).toContain("connect-src 'none'");
    const page_ = await page.evaluate(() => ({
      scripts: [...document.scripts].map((script) => ({
        nonce: script.nonce,
        src: script.src,
      })),
      handlers: [...document.querySelectorAll('*')].flatMap((element) =>
        element.getAttributeNames().filter((name) => name.startsWith('on')),
      ),
      forms: document.forms.length,
      javascriptLinks: document.querySelectorAll('a[href^="javascript:"]').length,
    }));
    expect(page_.scripts).toEqual([{ nonce: chat.nonce, src: 'https://webview.test/main.js' }]);
    expect(page_.handlers).toEqual([]);
    expect(page_.forms).toBe(0);
    expect(page_.javascriptLinks).toBe(0);
    await expectClean(chat);
  });

  test('model output with HTML and script is text: nothing runs, nothing is blocked', async ({
    page,
  }) => {
    const dialogs: string[] = [];
    page.on('dialog', (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });
    const chat = await openChat(page, DARK_MODERN);
    await playTurn(chat);
    await settle(page);
    // The answer text names `<img src=x onerror=alert(1)>`: it is shown, never parsed.
    await expect(page.getByText('<img src=x onerror=alert(1)>')).toBeVisible();
    expect(await page.locator('img').count()).toBe(0);
    expect(dialogs).toEqual([]);
    await expectClean(chat);
  });

  // The controls: the watch sees what the policy blocks, and a script with the page's nonce runs.
  // Without them, "no violation" proves nothing. Eval is tried from a script with the nonce: the
  // code of Playwright's `evaluate` runs with eval allowed, so only a page script can show it.
  test('the policy blocks inline script, eval, network and foreign images, the nonce lets a script run, and the test sees both', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    await page.evaluate(async (nonce) => {
      const inline = document.createElement('script');
      inline.textContent = 'window.inlineRan = true';
      document.body.append(inline);
      // With the nonce: runs, and tries eval, which the policy blocks. From a timer task: while the
      // call of `evaluate` runs, DevTools lets eval through, also for the scripts it starts.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const nonced = document.createElement('script');
      nonced.nonce = nonce;
      nonced.textContent = [
        'window.noncedRan = true;',
        "try { eval('window.evalRan = true'); } catch { window.evalBlocked = true; }",
      ].join('\n');
      document.body.append(nonced);
      const probe = document.createElement('div');
      probe.setAttribute('onclick', 'window.handlerRan = true');
      document.body.append(probe);
      probe.click();
      try {
        await fetch('https://example.invalid/data');
      } catch {
        // Blocked: that is the point.
      }
      const image = new Image();
      image.src = 'https://example.invalid/pixel.png';
      document.body.append(image);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }, chat.nonce);
    expect(
      await page.evaluate(() => ({
        inline: 'inlineRan' in window,
        handler: 'handlerRan' in window,
        eval: 'evalRan' in window,
        nonced: 'noncedRan' in window,
        evalBlocked: 'evalBlocked' in window,
      })),
    ).toEqual({ inline: false, handler: false, eval: false, nonced: true, evalBlocked: true });
    const violations = await chat.violations();
    expect(violations.map((violation) => violation.directive)).toEqual(
      expect.arrayContaining(['script-src-elem', 'script-src-attr', 'connect-src', 'img-src']),
    );
    expect(violations).toContainEqual(
      expect.objectContaining({ directive: 'script-src', blocked: 'eval' }),
    );
    // Nothing reached the network: the blocked requests never left the page.
    expect(chat.foreign).toEqual([]);
  });
});
