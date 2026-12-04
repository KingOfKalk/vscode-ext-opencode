// SPEC-DIST-05 (webview, Playwright), SPEC-CHAT-11 (NFR-SEC-06), SPEC-CHAT-17, SPEC-PLAT-03 AC-1:
// the real chat page in Chromium. Every state of the fixtures is shown in the loud palette, Dark
// Modern, Light Modern, Dark High Contrast and Light High Contrast; it must raise no content
// security policy violation, no error and no request outside the page's origin; the loud palette
// finds every colour that is not a variable's (a hard-coded one, or an element nobody styled); axe
// finds no critical or serious violation in the four real themes. The buttons are checked the same
// way while hovered, pressed, focused and inert. Screenshots are the artifacts of the CI job; there
// is no visual diff.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { strayColours } from './colors';
import { type HostMessage, PROTOCOL } from '../../src/chat/protocol';
import {
  expandTools,
  FIXTURES,
  MANY_PENDING,
  pendingMessage,
  SQUEEZED,
  STOPPING,
} from './fixtures';
import {
  decideIncomplete,
  type Finding,
  isKnown,
  KNOWN_FINDINGS,
  type KnownFinding,
} from './known-axe';
import { openChat, type Chat } from './harness';
import { DARK_MODERN, LOUD, PALETTE, THEMES, type Theme } from './themes';

const OUTPUT = join(__dirname, '..', '..', 'e2e-output');
const SCREENSHOTS = process.env.E2E_SCREENSHOTS ?? join(OUTPUT, 'screenshots');
/** What axe could not decide about contrast, per test, with the decision: see known-axe.ts. */
const INCOMPLETE = join(OUTPUT, 'axe-incomplete');
/** The buttons the button states test checked, per theme. */
const BUTTON_STATES = join(OUTPUT, 'button-states');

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
async function expectPaletteOnly(chat: Chat, what = 'colours that are no variable'): Promise<void> {
  const found = await chat.colours();
  expect(found.length).toBeGreaterThan(100);
  expect(strayColours(found, PALETTE), what).toEqual([]);
}

/** A node of an axe finding. */
type NodeResult = Awaited<ReturnType<AxeBuilder['analyze']>>['violations'][number]['nodes'][number];
type Result = Awaited<ReturnType<AxeBuilder['analyze']>>['violations'][number];

/** `color-contrast`: the colours axe measured, and for an undecided node why. */
function contrastData(node: NodeResult): { fg?: string; bg?: string; reason?: string } {
  const data = node.any[0]?.data as
    { fgColor?: string; bgColor?: string; messageKey?: string } | undefined;
  return {
    ...(typeof data?.fgColor === 'string' ? { fg: data.fgColor } : {}),
    ...(typeof data?.bgColor === 'string' ? { bg: data.bgColor } : {}),
    ...(typeof data?.messageKey === 'string' ? { reason: data.messageKey } : {}),
  };
}

const findings = (results: Result[]): Finding[] =>
  results.flatMap((result) =>
    result.nodes.map((node) => ({
      rule: result.id,
      impact: result.impact ?? '',
      help: result.help,
      target: node.target.join(' '),
      html: node.html,
      ...contrastData(node),
    })),
  );

/**
 * axe on the page now, or only on the elements that match `include` and only for contrast: the
 * critical and serious findings, and the contrast axe could not decide (`incomplete`).
 */
async function runAxe(
  page: Page,
  include?: string,
): Promise<{ serious: Finding[]; incomplete: Finding[] }> {
  // `document-title`: the page is the content of a frame of VS Code, which names it (the editor tab
  // and its frame); it has no window title of its own to give, and the harness is no window.
  const builder = new AxeBuilder({ page }).disableRules(['document-title']);
  if (include !== undefined) builder.include(include).withRules(['color-contrast']);
  const { violations, incomplete } = await builder.analyze();
  return {
    serious: findings(
      violations.filter(
        (violation) => violation.impact === 'critical' || violation.impact === 'serious',
      ),
    ),
    incomplete: findings(incomplete.filter((result) => result.id === 'color-contrast')),
  };
}

/** An undecided contrast node, where it was seen, and what was decided (known-axe.ts). */
interface Undecided extends Finding {
  where: string;
  decision?: string;
}

/**
 * Keeps the contrast axe could not decide, with its decision, and returns the nodes no decision
 * covers: those fail the test. The kept ones go to `e2e-output/axe-incomplete` for a look.
 */
function sortIncomplete(nodes: Finding[], where: string, kept: Undecided[]): Undecided[] {
  const undecided: Undecided[] = [];
  for (const node of nodes) {
    const decision = decideIncomplete(node);
    kept.push({ ...node, where, ...(decision === undefined ? {} : { decision }) });
    if (decision === undefined) undecided.push({ ...node, where });
  }
  return undecided;
}

function writeIncomplete(name: string, kept: Undecided[]): void {
  mkdirSync(INCOMPLETE, { recursive: true });
  writeFileSync(join(INCOMPLETE, `${name}.json`), `${JSON.stringify(kept, null, 2)}\n`);
}

for (const fixture of FIXTURES) {
  for (const theme of THEMES) {
    test(`${fixture.name} in ${theme.name}`, async ({ page }) => {
      const chat = await openChat(page, theme);
      const known = KNOWN_FINDINGS.filter(
        (finding) => finding.theme === theme.slug && finding.fixture === fixture.name,
      );
      const seen = new Set<KnownFinding>();
      const kept: Undecided[] = [];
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
            const { serious, incomplete } = await runAxe(page);
            const unknown: Finding[] = [];
            for (const finding of serious) {
              const match = known.find((entry) => isKnown(entry, finding));
              if (match) seen.add(match);
              else unknown.push(finding);
            }
            expect(unknown, 'axe: critical and serious findings').toEqual([]);
            expect(
              sortIncomplete(incomplete, step.label, kept),
              'axe: contrast it could not decide, without a decision in known-axe.ts',
            ).toEqual([]);
          }
        });
      }
      if (theme.realContrast) writeIncomplete(`${fixture.name}--${theme.slug}`, kept);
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

/** A state of the page with buttons: the steps of a fixture up to `until`, then `act`. */
interface Scene {
  label: string;
  fixture: string;
  until: string;
  /** Then the host sends this. */
  message?: HostMessage;
  act?: (page: Page) => Promise<void>;
}

/**
 * The buttons in every state they have (issue #99): permission cards (Allow, Allow all, Save, Deny,
 * the deny confirmation, inert while a reply is on its way), Send and the Stops (inert while a Stop
 * is under way), Retry and Compact and retry (disabled while a retry is on its way), the provider
 * buttons and Retry of the connection, Copy, the toggles of Thinking, tool calls and unknown parts,
 * Show all and Jump to latest.
 */
const SCENES: Scene[] = [
  {
    label: 'a finished turn, its calls expanded',
    fixture: 'turn',
    until: 'finished',
    act: (page) => expandTools(page, ['bash', 'edit']),
  },
  { label: 'a permission card and a question', fixture: 'pending', until: 'a permission card' },
  { label: 'the deny confirmation', fixture: 'pending', until: 'a deny that rejects' },
  {
    label: 'one card for three requests',
    fixture: 'many-pending',
    until: 'three requests of one step',
  },
  { label: 'a reply is on its way', fixture: 'pending', until: 'a reply is on its way' },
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

async function playScene(chat: Chat, scene: Scene): Promise<void> {
  const fixture = FIXTURES.find((each) => each.name === scene.fixture);
  const last = fixture?.steps.findIndex((step) => step.label.startsWith(scene.until)) ?? -1;
  if (!fixture || last < 0) throw new Error(`no step "${scene.until}" in ${scene.fixture}`);
  for (const step of fixture.steps.slice(0, last + 1)) {
    if (step.message) await chat.send(step.message);
    await step.act?.(chat.page);
    await settle(chat.page);
  }
  if (scene.message) await chat.send(scene.message);
  await scene.act?.(chat.page);
  await settle(chat.page);
}

/** The button for a message: its ID, its state, its text and whether it is inert. */
const describeButton = (button: Locator) =>
  button.evaluate((element) => {
    const state = element.getAttribute('data-oc-state');
    const inert =
      (element as HTMLButtonElement).disabled || element.getAttribute('aria-disabled') === 'true';
    const text = (element.getAttribute('aria-label') ?? element.textContent ?? '').trim();
    return `${element.getAttribute('data-oc-id') ?? ''}${state ? `[${state}]` : ''} "${text.slice(0, 40)}"${inert ? ' (inert)' : ''}`;
  });

/**
 * The colour check (loud palette) or axe's contrast check on the button (real themes) in its
 * current state. Soft: every state of every button is reported in one run.
 */
async function checkButton(
  chat: Chat,
  theme: Theme,
  button: Locator,
  what: string,
  kept: Undecided[],
): Promise<void> {
  if (theme === LOUD) {
    expect.soft(strayColours(await chat.colours(), PALETTE), what).toEqual([]);
    return;
  }
  // axe takes a selector: the button under test gets a mark of its own for the time of the check.
  await button.evaluate((element) => element.setAttribute('data-e2e-check', ''));
  const { serious, incomplete } = await runAxe(chat.page, '[data-e2e-check]');
  await button.evaluate((element) => element.removeAttribute('data-e2e-check'));
  expect.soft(serious, `axe: ${what}`).toEqual([]);
  expect
    .soft(sortIncomplete(incomplete, what, kept), `axe: undecided contrast, ${what}`)
    .toEqual([]);
}

test.describe('button states (issue #99)', () => {
  for (const theme of THEMES) {
    test(`hover, press, focus and inert buttons in ${theme.name}`, async ({ context }) => {
      test.setTimeout(240_000);
      const kept: Undecided[] = [];
      const checked: string[] = [];
      for (const scene of SCENES) {
        await test.step(scene.label, async () => {
          // A page of its own for each scene: the state of one scene never leaks into the next.
          const page = await context.newPage();
          const chat = await openChat(page, theme);
          const before = checked.length;
          await playScene(chat, scene);
          const buttons = page.locator('button[data-oc-id]');
          const count = await buttons.count();
          for (let index = 0; index < count; index++) {
            const button = buttons.nth(index);
            if (!(await button.isVisible())) continue;
            const name = `${scene.label}: ${await describeButton(button)}`;
            await button.scrollIntoViewIfNeeded();
            await button.hover();
            await checkButton(chat, theme, button, `${name}, hovered`, kept);
            // Pressed: released elsewhere, so it is no click and the state stays for the next one.
            await page.mouse.down();
            await checkButton(chat, theme, button, `${name}, pressed`, kept);
            await page.mouse.move(0, 0);
            await page.mouse.up();
            // Focused from the keyboard: the focus ring (SPEC-PLAT-02). A disabled button takes no
            // focus; an inert one (`aria-disabled`) keeps it.
            if (!(await button.evaluate((element) => (element as HTMLButtonElement).disabled))) {
              await page.keyboard.press('Shift');
              await button.focus();
              expect(await button.evaluate((element) => element.matches(':focus-visible'))).toBe(
                true,
              );
              await checkButton(chat, theme, button, `${name}, focused`, kept);
              await button.blur();
            }
            checked.push(name);
          }
          // Each scene shows buttons: none would check nothing.
          expect(checked.length, `buttons in ${scene.label}`).toBeGreaterThan(before);
          await expectClean(chat);
          await page.close();
        });
      }
      if (theme.realContrast) writeIncomplete(`buttons--${theme.slug}`, kept);
      // The buttons checked, for a look: which states of which buttons.
      mkdirSync(BUTTON_STATES, { recursive: true });
      writeFileSync(join(BUTTON_STATES, `${theme.slug}.txt`), `${checked.join('\n')}\n`);
    });
  }
});

/**
 * What is wrong with the layout of the pending area while the card `index` has the focus (#98):
 * the cards reach under the input box, the input box leaves the window, the count is not in view,
 * the card's top is not in view, or one of its buttons is not in view once it has the focus.
 */
function pendingLayoutProblems(index: number): string[] {
  const at = (id: string, root: ParentNode = document) =>
    root.querySelector<HTMLElement>(`[data-oc-id="${id}"]`);
  const problems: string[] = [];
  const cards = [...document.querySelectorAll<HTMLElement>('[data-oc-id="chat.permission-card"]')];
  const card = cards[index];
  const scroller = at('chat.pending-cards');
  const input = at('chat.input-row');
  if (!card || !scroller || !input) return ['no card, pending cards or input box'];
  if (document.activeElement !== card) problems.push('the card does not have the focus');
  const area = scroller.getBoundingClientRect();
  const box = input.getBoundingClientRect();
  if (area.bottom > box.top + 0.5) problems.push('the cards reach under the input box');
  if (box.bottom > window.innerHeight + 0.5) problems.push('the input box leaves the window');
  const count = at('chat.pending-count')?.getBoundingClientRect();
  if (count && (count.top < 0 || count.bottom > area.top + 0.5)) {
    problems.push('the count is not in view');
  }
  const top = card.getBoundingClientRect().top;
  if (top < area.top - 0.5 || top >= area.bottom) problems.push('the top of the card is hidden');
  for (const id of [
    'chat.permission-allow-once',
    'chat.permission-allow-all',
    'chat.permission-deny',
    'chat.permission-deny-all',
    'chat.permission-confirm-cancel',
  ]) {
    const button = at(id, card);
    if (!button) continue;
    button.focus();
    const rect = button.getBoundingClientRect();
    if (rect.top < area.top - 0.5 || rect.bottom > area.bottom + 0.5 || rect.bottom > box.top) {
      problems.push(`${id} is not in view with the focus`);
    }
  }
  return problems;
}

test.describe('pending area layout (#98)', () => {
  for (const viewport of [
    { width: 800, height: 1000 },
    { width: 800, height: 600 },
  ]) {
    test(`no card or button is ever under the input box at ${String(viewport.width)}×${String(viewport.height)}`, async ({
      page,
    }) => {
      // One card per state: walking 30 cards in each of a few states takes a while.
      test.setTimeout(120_000);
      await page.setViewportSize(viewport);
      const chat = await openChat(page, DARK_MODERN);
      for (const [index, state] of MANY_PENDING.entries()) {
        await test.step(state.label, async () => {
          await chat.send(pendingMessage(state.pending, index === 0));
          await settle(page);
          // From the input box, Focus Next starts at the first card.
          await page.locator('[data-oc-id="chat.input"]').focus();
          const cards = await page.locator('[data-oc-id="chat.permission-card"]').count();
          for (let card = 0; card < cards; card++) {
            await chat.send({ type: 'run', protocol: PROTOCOL, action: 'focusNext' });
            await settle(page);
            expect(
              await page.evaluate(pendingLayoutProblems, card),
              `${state.label}: card ${String(card + 1)}`,
            ).toEqual([]);
          }
          // The last card with the focus on its Deny, for a look by eye.
          mkdirSync(SCREENSHOTS, { recursive: true });
          const label = state.label.toLowerCase().replace(/[^a-z0-9]+/g, '-');
          await page.screenshot({
            path: join(
              SCREENSHOTS,
              `layout-${String(viewport.height)}-${String(index + 1)}-${label}.png`,
            ),
            animations: 'disabled',
          });
        });
      }
      // The deny confirmation of the first card of the mixed step: its buttons too.
      await page
        .locator('[data-oc-id="chat.permission-card"]')
        .first()
        .getByRole('button', { name: /^Deny/ })
        .click();
      // The confirmation takes the focus (an effect after the render); then the card gets it.
      await expect(page.locator('[data-oc-id="chat.permission-deny-all"]')).toBeFocused();
      await chat.send({ type: 'run', protocol: PROTOCOL, action: 'focusNext', first: true });
      await settle(page);
      expect(await page.evaluate(pendingLayoutProblems, 0), 'deny confirmation').toEqual([]);
      await expectClean(chat);
    });
  }
});

/**
 * In a short window (#98): what of the pending area matters, brought into view (focused, or
 * scrolled to), is inside the pending area, above the input box and not covered by anything: the
 * count, the Stop of a question, and every button and feedback field of every card. Also the area
 * itself: above the input box, not empty, and the input box inside the window.
 */
function squeezedProblems(): string[] {
  const problems: string[] = [];
  const area = document.querySelector<HTMLElement>('[data-oc-id="chat.pending-area"]');
  const input = document.querySelector<HTMLElement>('[data-oc-id="chat.input-row"]');
  if (!area || !input) return ['no pending area or input box'];
  const box = input.getBoundingClientRect();
  const bounds = area.getBoundingClientRect();
  if (box.bottom > window.innerHeight + 0.5) problems.push('the input box leaves the window');
  if (bounds.bottom > box.top + 0.5) problems.push('the pending area reaches under the input box');
  if (bounds.height < 1) problems.push('the pending area has no height');
  for (const [id, expected] of [
    ['chat.pending-count', 1],
    ['chat.pending-stop', 1],
    ['chat.permission-allow-once', 1],
    ['chat.permission-allow-all', 1],
    ['chat.permission-save', 1],
    ['chat.permission-feedback', 2],
    ['chat.permission-deny', 2],
  ] as const) {
    const all = [...area.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
    if (all.length !== expected) problems.push(`${String(all.length)} of ${id}`);
    for (const [index, element] of all.entries()) {
      const name = `${id} ${String(index + 1)}`;
      if (element.matches('button, textarea')) element.focus();
      else element.scrollIntoView({ block: 'nearest' });
      if (element.matches('button, textarea') && document.activeElement !== element) {
        problems.push(`${name} does not take the focus`);
      }
      const rect = element.getBoundingClientRect();
      if (rect.bottom > box.top + 0.5) problems.push(`${name} is under the input box`);
      if (rect.top < bounds.top - 0.5 || rect.bottom > bounds.bottom + 0.5) {
        problems.push(`${name} is not in view`);
      }
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!hit || !element.contains(hit)) problems.push(`${name} is covered or cut off`);
    }
  }
  return problems;
}

/** The card `index` has the focus and its top is in view, inside the area, above the input box. */
function focusedCardProblems(index: number): string[] {
  const card = [...document.querySelectorAll<HTMLElement>('[data-oc-id="chat.permission-card"]')][
    index
  ];
  const input = document.querySelector<HTMLElement>('[data-oc-id="chat.input-row"]');
  if (!card || !input) return ['no card or input box'];
  const problems: string[] = [];
  if (document.activeElement !== card) problems.push('the card does not have the focus');
  const rect = card.getBoundingClientRect();
  const top = rect.top + 2;
  if (top > input.getBoundingClientRect().top)
    problems.push('the top of the card is under the input box');
  const hit = document.elementFromPoint(rect.left + rect.width / 2, top);
  if (!hit || !card.contains(hit)) problems.push('the top of the card is covered or cut off');
  return problems;
}

test.describe('pending area in a short window (#98)', () => {
  for (const viewport of [
    { width: 800, height: 350 },
    { width: 800, height: 600 },
  ]) {
    test(`a draft of 10 lines, a question and cards: nothing of the pending area is under the input box at ${String(viewport.width)}×${String(viewport.height)}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const chat = await openChat(page, DARK_MODERN);
      await chat.send(pendingMessage(SQUEEZED, true));
      const draft = Array.from(
        { length: 10 },
        (_, index) => `Line ${String(index + 1)} of a long draft`,
      ).join('\n');
      await page.locator('[data-oc-id="chat.input"]').fill(draft);
      await settle(page);
      expect(await page.evaluate(squeezedProblems)).toEqual([]);
      // Focus Next from the input box: each card scrolls into view.
      await page.locator('[data-oc-id="chat.input"]').focus();
      const cards = await page.locator('[data-oc-id="chat.permission-card"]').count();
      expect(cards).toBe(2);
      for (let card = 0; card < cards; card++) {
        await chat.send({ type: 'run', protocol: PROTOCOL, action: 'focusNext' });
        await settle(page);
        expect(await page.evaluate(focusedCardProblems, card), `card ${String(card + 1)}`).toEqual(
          [],
        );
      }
      mkdirSync(SCREENSHOTS, { recursive: true });
      await page.screenshot({
        path: join(SCREENSHOTS, `layout-${String(viewport.height)}-short-window.png`),
        animations: 'disabled',
      });
      await expectClean(chat);
    });
  }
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
