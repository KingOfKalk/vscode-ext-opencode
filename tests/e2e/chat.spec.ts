// SPEC-DIST-05 (webview, Playwright), SPEC-CHAT-11 (NFR-SEC-06), SPEC-CHAT-17, SPEC-PLAT-03 AC-1:
// the real chat page in Chromium. Every state of the fixtures is shown in the loud palette, Dark
// Modern, Light Modern, Dark High Contrast and Light High Contrast; it must raise no content
// security policy violation, no error and no request outside the page's origin; the loud palette
// finds every colour that is not a variable's (a hard-coded one, or an element nobody styled); axe
// finds no critical or serious violation in the four real themes, and every contrast it cannot
// decide is decided; every icon, which axe skips, reaches 3:1 to its background (issue #108). The
// loud palette runs with the class of dark themes, and once more with those of light and high
// contrast themes. The buttons are checked hovered and inert (colours and axe, a visible hover: in
// high contrast VS Code's dashed hover line), pressed where that looks other than hovered, focused
// (colours, and the contrast of the focus ring, which no clipping ancestor may cut), and hovered and
// focused (the ring stays). Every control of the pending list is focused at the edges of its list
// with its ring whole (issue #117). The check mark after Copy is measured in every theme (issue
// #107). After axe's check in view the page must draw and lay out within 5 s, and so must 1000
// messages with a line of 10,000 or 1,000,000 characters as they scroll (issue #115). Screenshots
// of the real themes are the artifacts of the CI job; there is no visual diff.
import AxeBuilder from '@axe-core/playwright';
import { type ElementHandle, expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  backgroundOf,
  computedOf,
  contrastRatio,
  type IconContrast,
  iconContrast,
  type IconLook,
  parseComputed,
  strayColours,
} from './colors';
import {
  type HostMessage,
  PROTOCOL,
  type ViewMessage,
  type ViewPending,
} from '../../src/chat/protocol';
import {
  type CardStepOpen,
  expandTools,
  CHILD_REQUESTS,
  FIXTURES,
  expectHistoryShowsEnd,
  FOCUS_RING_STATES,
  init,
  LONG_LINE_PLACES,
  LONG_TAIL_COMMAND,
  longLine,
  MANY_PENDING,
  openCardStep,
  SHELL_PENDING,
  pendingMessage,
  SQUEEZED,
  STEPS_MESSAGES,
  STOPPING,
} from './fixtures';
import {
  type Finding,
  INCOMPLETE_DECISIONS,
  type IncompleteDecision,
  isDecided,
  isKnown,
  KNOWN_FINDINGS,
  KNOWN_FOCUS_RINGS,
  EXPECTED_ICONS,
  KNOWN_ICONS,
  type KnownFinding,
  type KnownIcon,
  ocId,
} from './known-axe';
import { openChat, type Chat } from './harness';
import { type Scene, SCENES } from './scenes';
import { DARK_MODERN, LOUD, LOUD_OTHER_KINDS, PALETTE, THEMES, type Theme } from './themes';

const OUTPUT = join(__dirname, '..', '..', 'e2e-output');
const SCREENSHOTS = process.env.E2E_SCREENSHOTS ?? join(OUTPUT, 'screenshots');
/** What axe could not decide about contrast, per test, with the decision: see known-axe.ts. */
const INCOMPLETE = join(OUTPUT, 'axe-incomplete');
/** The buttons the button states test checked, per theme. */
const BUTTON_STATES = join(OUTPUT, 'button-states');
/** The check mark of Copy: its colour and contrast, per theme. */
const COPY_CHECK = join(OUTPUT, 'copy-check');
/** The contrast of every icon: per fixture and theme, and of the hovered buttons per theme. */
const ICON_CONTRAST = join(OUTPUT, 'icon-contrast');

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

/** How the history is scrolled: whether it follows the end, and where it is (issue #140). */
interface HistoryView {
  /** There is a history (an empty one has none). */
  shown: boolean;
  /** It follows the newest content: "Jump to latest" is not shown. */
  following: boolean;
  /** How far the view is from the end: the content above it may be measured again by a check. */
  fromBottom: number;
}

const JUMP = '[data-oc-id="chat.jump-to-latest"]';

async function historyView(page: Page): Promise<HistoryView> {
  const history = page.locator('[data-oc-id="chat.history"]');
  if ((await history.count()) === 0) return { shown: false, following: true, fromBottom: 0 };
  return {
    shown: true,
    following: (await page.locator(JUMP).count()) === 0,
    fromBottom: await history.evaluate(
      (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
    ),
  };
}

/**
 * Axe's check in view scrolls the history (`scrollIntoView` reaches the app, which stops
 * following the end): the history is as the step showed it again, in the page and in the app
 * (issue #140). A history that followed jumps to the latest again; one the user scrolled up is
 * scrolled back to its distance from the end. Nothing happens when the check did not scroll it (no recheck).
 */
async function restoreHistory(page: Page, view: HistoryView): Promise<void> {
  if (!view.shown) return;
  if (view.following) {
    // No real click: the focus stays where the step left it (the app moves it only from the button).
    await page
      .locator(JUMP)
      .evaluateAll((buttons) => buttons.forEach((button) => (button as HTMLElement).click()));
    await expect(page.locator(JUMP), 'Jump to latest after the history is restored').toHaveCount(0);
  } else {
    await page.locator('[data-oc-id="chat.history"]').evaluate((element, distance) => {
      const top = element.scrollHeight - element.clientHeight - distance;
      if (Math.abs(element.scrollTop - top) > 1) element.scrollTop = top;
    }, view.fromBottom);
  }
  await settle(page);
}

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

/** What axe found: critical and serious findings, undecided contrast, and how much it checked. */
interface AxeRun {
  serious: Finding[];
  incomplete: Finding[];
  /** The nodes axe's contrast check looked at: passed, failed or undecided. */
  evaluated: number;
}

/**
 * axe on the page now, or only on the elements that match `include` and only for contrast: the
 * critical and serious findings, and the contrast axe could not decide (`incomplete`).
 */
async function runAxe(page: Page, include?: string): Promise<AxeRun> {
  // `document-title`: the page is the content of a frame of VS Code, which names it (the editor tab
  // and its frame); it has no window title of its own to give, and the harness is no window.
  const builder = new AxeBuilder({ page }).disableRules(['document-title']);
  if (include !== undefined) builder.include(include).withRules(['color-contrast']);
  const { violations, incomplete, passes } = await builder.analyze();
  const contrast = (results: Result[]) =>
    results.find((result) => result.id === 'color-contrast')?.nodes.length ?? 0;
  return {
    serious: findings(
      violations.filter(
        (violation) => violation.impact === 'critical' || violation.impact === 'serious',
      ),
    ),
    incomplete: findings(incomplete.filter((result) => result.id === 'color-contrast')),
    evaluated: contrast(violations) + contrast(incomplete) + contrast(passes),
  };
}

/** How a node part of which is out of view came out once it was in view. */
interface Recheck {
  outcome: 'passes' | 'violations' | 'incomplete' | 'gone';
  /** In view by scrolling, or only with the clipping of its scroll containers lifted. */
  how: 'scrolled' | 'unclipped';
  fg?: string;
  bg?: string;
  reason?: string;
}

/**
 * Contrast axe could not decide because part of the element is out of view (`elmPartiallyObscured`:
 * scrolled out of the history or of a list of a card, or cut by its row): axe cannot see all of
 * its background. Each such node is scrolled into view and axe runs on it alone; if part of it is
 * still out of view, the clipping of its scroll containers (overflow, max-height) is lifted for
 * that run, and then the element's own scroll bar hidden. The scroll positions and styles are
 * restored after each node. In the page, with the
 * axe the run before left there.
 */
function recheckEach(page: Page, targets: string[]): Promise<Recheck[]> {
  return page.evaluate(async (selectors) => {
    interface AxeNode {
      element?: Element;
      any: { data?: { fgColor?: unknown; bgColor?: unknown; messageKey?: unknown } | null }[];
    }
    type Outcome = 'passes' | 'violations' | 'incomplete';
    type AxeResults = Record<Outcome, { id: string; nodes: AxeNode[] }[]>;
    const { axe } = window as unknown as {
      axe: { run: (context: Element, options: object) => Promise<AxeResults> };
    };
    const check = async (element: Element) => {
      const results = await axe.run(element, {
        runOnly: ['color-contrast'],
        elementRef: true,
      });
      for (const outcome of ['violations', 'incomplete', 'passes'] as const) {
        const node = results[outcome]
          .find((result) => result.id === 'color-contrast')
          ?.nodes.find((each) => each.element === element);
        if (!node) continue;
        const data = node.any[0]?.data ?? {};
        return {
          outcome,
          ...(typeof data.fgColor === 'string' ? { fg: data.fgColor } : {}),
          ...(typeof data.bgColor === 'string' ? { bg: data.bgColor } : {}),
          ...(typeof data.messageKey === 'string' ? { reason: data.messageKey } : {}),
        };
      }
      return { outcome: 'gone' as const };
    };
    const rechecks: Recheck[] = [];
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (!element) {
        rechecks.push({ outcome: 'gone' as const, how: 'scrolled' as const });
        continue;
      }
      const ancestors: HTMLElement[] = [];
      for (let up = element.parentElement; up; up = up.parentElement) ancestors.push(up);
      const scrolls = ancestors.map((each) => [each.scrollTop, each.scrollLeft] as const);
      const styles = ancestors.map((each) => each.getAttribute('style'));
      element.scrollIntoView({ block: 'center', inline: 'nearest' });
      let recheck: Recheck = { ...(await check(element)), how: 'scrolled' };
      if (recheck.outcome === 'incomplete' && recheck.reason === 'elmPartiallyObscured') {
        for (const each of ancestors) {
          const style = getComputedStyle(each);
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
          each.style.setProperty('overflow', 'visible', 'important');
          each.style.setProperty('max-height', 'none', 'important');
        }
        recheck = { ...(await check(element)), how: 'unclipped' };
      }
      // An element that scrolls itself (a text field with a long text): its own scroll bar covers
      // part of it for axe (issue #150). Without it, for that run.
      const own = element instanceof HTMLElement ? element.getAttribute('style') : null;
      if (
        element instanceof HTMLElement &&
        recheck.outcome === 'incomplete' &&
        recheck.reason === 'elmPartiallyObscured' &&
        element.offsetWidth - element.clientWidth > 0
      ) {
        element.style.setProperty('scrollbar-width', 'none', 'important');
        recheck = { ...(await check(element)), how: 'unclipped' };
        if (own === null) element.removeAttribute('style');
        else element.setAttribute('style', own);
      }
      ancestors.forEach((each, index) => {
        const style = styles[index];
        if (style === null || style === undefined) each.removeAttribute('style');
        else each.setAttribute('style', style);
      });
      ancestors.forEach((each, index) => {
        const [top, left] = scrolls[index] ?? [0, 0];
        each.scrollTop = top;
        each.scrollLeft = left;
      });
      // The history lays its window out again after its clipping came back (the virtualizer): two
      // frames, so the next node is looked up in that layout, not in one being replaced.
      if (recheck.how === 'unclipped') {
        for (let frame = 0; frame < 2; frame++) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
      }
      rechecks.push(recheck);
    }
    return rechecks;
  }, targets);
}

/**
 * What decides the contrast of an element: its look and that of everything above it (the element
 * and state, colours, background, opacity and text), per target; `undefined` for a target that is gone.
 */
function looksOf(page: Page, targets: string[]): Promise<(string | undefined)[]> {
  return page.evaluate((selectors) => {
    return selectors.map((selector) => {
      const parts: string[] = [];
      for (let at = document.querySelector(selector); at; at = at.parentElement) {
        const style = getComputedStyle(at);
        parts.push(
          [
            at.tagName,
            at.getAttribute('data-oc-id'),
            at.getAttribute('data-oc-state'),
            style.color,
            style.backgroundColor,
            style.backgroundImage,
            style.opacity,
            style.fontSize,
            style.fontWeight,
            style.textShadow,
            style.overflowX,
            style.overflowY,
          ].join('|'),
        );
      }
      return parts.length === 0 ? undefined : parts.join('\n');
    });
  }, targets);
}

/**
 * `recheckEach` for every kind of node, not every node (issue #161). Every axe run builds the tree
 * of the whole page: a card of 1000 commands has 131 identical warnings in the list, and a run
 * each took 3.6 s of the 30 s of the step. Nodes with the same look (`looksOf`) have the same
 * contrast: the first of them is rechecked and its outcome is the outcome of the others. With
 * `each` every node is rechecked.
 */
async function recheckObscured(page: Page, targets: string[], each = false): Promise<Recheck[]> {
  if (each) return recheckEach(page, targets);
  const looks = await looksOf(page, targets);
  // The index of the node that stands for each node: itself if it is the first of its look.
  const first = new Map<string, number>();
  const standsFor = looks.map((look, index) => {
    if (look === undefined) return index;
    const same = first.get(look);
    if (same !== undefined) return same;
    first.set(look, index);
    return index;
  });
  const own = [...new Set(standsFor)];
  const rechecked = await recheckEach(
    page,
    own.map((index) => targets[index] ?? ''),
  );
  return standsFor.map((index) => {
    const recheck = rechecked[own.indexOf(index)];
    return recheck ?? { outcome: 'gone' as const, how: 'scrolled' as const };
  });
}

/** How long the page may take for a frame and a layout after a scroll (issue #115). */
const LAYOUT_MS = 5000;

/**
 * After the page scrolled (axe's check in view, the wheel): one frame and one layout read within
 * `LAYOUT_MS` (issue #115). The history's scroll events and resize observations come in that
 * frame. A render loop or a layout that blocks fails here, at once and by name, instead of as a
 * test timeout at whatever touches the page next.
 */
async function expectLaysOut(
  page: Page,
  where: string,
  after = "axe's check in view",
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => {
      resolve('late');
    }, LAYOUT_MS);
  });
  const laidOut = page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        requestAnimationFrame(() => {
          resolve(document.body.getBoundingClientRect().height);
        });
      }),
  );
  // A page that hangs is closed with the test; its evaluation fails then, unread.
  laidOut.catch(() => undefined);
  const outcome = await Promise.race([laidOut, late]);
  clearTimeout(timer);
  expect(
    outcome,
    `${where}: no frame and layout within ${String(LAYOUT_MS / 1000)} s after ${after} (a render loop or a layout that blocks, issue #115)`,
  ).not.toBe('late');
}

/** What axe could not decide at first, and how it was decided: for `e2e-output/axe-incomplete`. */
interface Undecided {
  where: string;
  reason: string;
  id: string;
  fg?: string;
  bg?: string;
  /** `passes after scrolling`, `passes with the clipping lifted`, or the decision (known-axe.ts). */
  outcome: string;
  count: number;
}

/** What axe could not decide in one test: kept once per step, reason, element and outcome. */
class Incomplete {
  private readonly kept = new Map<string, Undecided>();
  readonly used = new Set<IncompleteDecision>();

  constructor(
    private readonly theme: string,
    private readonly fixture: () => string,
  ) {}

  private keep(node: Finding, where: string, outcome: string): void {
    const id = ocId(node.html) ?? node.target;
    const key = JSON.stringify([where, node.reason, id, outcome]);
    const entry = this.kept.get(key);
    if (entry) entry.count++;
    else {
      this.kept.set(key, {
        where,
        reason: node.reason ?? '',
        id,
        ...(node.fg === undefined ? {} : { fg: node.fg }),
        ...(node.bg === undefined ? {} : { bg: node.bg }),
        outcome,
        count: 1,
      });
    }
  }

  /**
   * Decides the contrast axe could not decide: a node out of view by axe in view, any other by a
   * decision of its theme and fixture in known-axe.ts. Returns the contrast failures axe finds in
   * view, and the nodes still undecided: both fail the test. Then the page must still draw and lay
   * out in time (issue #115), with no node to check in view too.
   */
  async decide(
    page: Page,
    nodes: Finding[],
    where: string,
  ): Promise<{ failing: Finding[]; undecided: Finding[] }> {
    const obscured = nodes.filter((node) => node.reason === 'elmPartiallyObscured');
    const view = await historyView(page);
    const rechecks = await recheckObscured(
      page,
      obscured.map((node) => node.target),
    );
    await expectLaysOut(page, where);
    await restoreHistory(page, view);
    await expectLaysOut(page, where, 'the history is restored');
    const failing: Finding[] = [];
    const undecided: Finding[] = [];
    obscured.forEach((node, index) => {
      const recheck = rechecks[index];
      if (recheck?.outcome === 'passes') {
        this.keep(
          node,
          where,
          recheck.how === 'scrolled' ? 'passes after scrolling' : 'passes with the clipping lifted',
        );
      } else if (recheck?.outcome === 'violations') {
        failing.push({ ...node, ...recheck, reason: `in view (${recheck.how})` });
      } else {
        undecided.push({
          ...node,
          reason: `${node.reason ?? ''}, in view: ${recheck?.outcome ?? 'gone'} ${recheck?.reason ?? ''}`,
        });
      }
    });
    for (const node of nodes) {
      if (node.reason === 'elmPartiallyObscured') continue;
      const decision = INCOMPLETE_DECISIONS.find(
        (entry) =>
          entry.theme === this.theme && entry.fixture === this.fixture() && isDecided(entry, node),
      );
      if (decision) {
        this.used.add(decision);
        this.keep(node, where, decision.decision);
      } else undecided.push(node);
    }
    return { failing, undecided };
  }

  write(name: string): void {
    mkdirSync(INCOMPLETE, { recursive: true });
    writeFileSync(
      join(INCOMPLETE, `${name}.json`),
      `${JSON.stringify([...this.kept.values()], null, 2)}\n`,
    );
  }
}

/**
 * Every codicon in `root` and below it (issue #108): an element whose `::before` is drawn in the
 * icon font, found by its computed font, not by a class. Its glyph colour, the backgrounds behind
 * it, the opacity it is drawn with, and whether it is in an inactive control. Runs in the page.
 */
function iconLooks(root: Element): IconLook[] {
  const icons: IconLook[] = [];
  for (const element of [root, ...root.querySelectorAll('*')]) {
    // An icon is an empty element: the glyph is its `::before`. Cheap, and it keeps 1000 messages fast.
    if (element.firstChild !== null) continue;
    const glyph = getComputedStyle(element, '::before');
    if (glyph.content === 'none' || glyph.content === 'normal') continue;
    if (!/codicon/i.test(glyph.fontFamily)) continue;
    const layers: string[] = [];
    let opacity = 1;
    for (let at: Element | null = element; at; at = at.parentElement) {
      const style = getComputedStyle(at);
      layers.push(style.backgroundColor);
      opacity *= Number(style.opacity);
    }
    const control = element.closest('button');
    icons.push({
      id: element.getAttribute('data-oc-id') ?? '',
      colour: glyph.color,
      layers,
      opacity,
      hidden:
        element.getClientRects().length === 0 || getComputedStyle(element).visibility !== 'visible',
      inert:
        control !== null && (control.disabled || control.getAttribute('aria-disabled') === 'true'),
    });
  }
  return icons;
}

/**
 * The icon contrast of one test (issue #108): measures the icons, keeps each result once per step
 * for `e2e-output/icon-contrast`, and returns those that fail: below 3:1, drawn faded, or without
 * a `data-oc-id`, unless known (`KNOWN_ICONS` of the theme and fixture). `measured` holds the IDs
 * of the icons measured in an active control (passed or below), for `EXPECTED_ICONS`: a check that
 * stops finding an icon fails.
 */
class Icons {
  private readonly kept = new Map<string, IconContrast & { where: string; count: number }>();
  readonly seen = new Set<KnownIcon>();
  readonly measured = new Set<string>();

  constructor(
    private readonly theme: string,
    private readonly fixture: () => string,
    private readonly hovered: boolean,
  ) {}

  /** The failing icons of `looks`, each look once (with how many icons show it). */
  check(looks: IconLook[], where: string): (IconContrast & { where: string; count: number })[] {
    const failing = new Map<string, IconContrast & { where: string; count: number }>();
    for (const icon of looks.map(iconContrast)) {
      if (icon.outcome === 'passes' || icon.outcome === 'below') this.measured.add(icon.id);
      const key = JSON.stringify([where, icon.id, icon.outcome, icon.fg, icon.bg]);
      const entry = this.kept.get(key);
      if (entry) entry.count++;
      else this.kept.set(key, { where, ...icon, count: 1 });
      const fine =
        icon.outcome === 'passes' || icon.outcome === 'hidden' || icon.outcome === 'exempt';
      if (fine && icon.id !== '') continue;
      const known = KNOWN_ICONS.find(
        (each) =>
          each.theme === this.theme &&
          each.fixture === this.fixture() &&
          (each.hovered ?? false) === this.hovered &&
          each.id === icon.id &&
          each.fg === icon.fg &&
          each.bg === icon.bg,
      );
      if (known && icon.outcome === 'below' && icon.id !== '') {
        this.seen.add(known);
        continue;
      }
      const failed = failing.get(key);
      if (failed) failed.count++;
      else failing.set(key, { where, ...icon, count: 1 });
    }
    return [...failing.values()];
  }

  /** The known icons of the theme (and fixture, if given) that no longer occur. */
  stale(fixtures: string[]): string[] {
    return KNOWN_ICONS.filter(
      (each) =>
        each.theme === this.theme &&
        fixtures.includes(each.fixture) &&
        (each.hovered ?? false) === this.hovered &&
        !this.seen.has(each),
    ).map((each) => each.reason);
  }

  write(name: string): void {
    mkdirSync(ICON_CONTRAST, { recursive: true });
    writeFileSync(
      join(ICON_CONTRAST, `${name}.json`),
      `${JSON.stringify({ measured: [...this.measured].sort(), icons: [...this.kept.values()] }, null, 2)}\n`,
    );
  }
}

for (const fixture of FIXTURES) {
  for (const theme of THEMES) {
    test(`${fixture.name} in ${theme.name}`, async ({ page }) => {
      const chat = await openChat(page, theme, fixture.bundle);
      const inScope = <T extends { theme: string; fixture: string }>(entry: T) =>
        entry.theme === theme.slug && entry.fixture === fixture.name;
      const known = KNOWN_FINDINGS.filter(inScope);
      const seen = new Set<KnownFinding>();
      const incomplete = new Incomplete(theme.slug, () => fixture.name);
      const icons = new Icons(theme.slug, () => fixture.name, false);
      mkdirSync(SCREENSHOTS, { recursive: true });
      for (const [index, step] of fixture.steps.entries()) {
        await test.step(step.label, async () => {
          if (step.message) await chat.send(step.message);
          await step.act?.(page);
          await settle(page);
          await expect(page.locator('[data-oc-id="chat.app"]')).toBeVisible();
          await step.shows?.(page);
          // Every state in the real themes, for a look by eye: fixture, step, theme. The loud
          // palette is for the colour check, not for the eye.
          if (theme !== LOUD) {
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
          }
          await expectClean(chat);
          if (theme === LOUD) await expectPaletteOnly(chat);
          if (theme.realContrast) {
            // Icons, which axe skips: every codicon against its background (WCAG 1.4.11). First, in
            // the state as shown: axe's check in view below scrolls the page and can lift its
            // clipping; the history is scrolled back after it (issue #140).
            expect
              .soft(
                icons.check(await page.locator('body').evaluate(iconLooks), step.label),
                'icons below 3:1 to their background, drawn faded or without an ID (known-axe.ts)',
              )
              .toEqual([]);
            const run = await runAxe(page);
            const { failing, undecided } = await incomplete.decide(
              page,
              run.incomplete,
              step.label,
            );
            // Axe scrolled the page: the step still shows what its label says (issue #140).
            await step.shows?.(page);
            const unknown: Finding[] = [];
            for (const finding of [...run.serious, ...failing]) {
              const match = known.find((entry) => isKnown(entry, finding));
              if (match) seen.add(match);
              else unknown.push(finding);
            }
            expect(unknown, 'axe: critical and serious findings').toEqual([]);
            expect(
              undecided,
              'axe: contrast it could not decide, out of view or without a decision in known-axe.ts',
            ).toEqual([]);
          }
        });
      }
      if (theme.realContrast) {
        incomplete.write(`${fixture.name}--${theme.slug}`);
        icons.write(`${fixture.name}--${theme.slug}`);
        // The icons of the fixture, each drawn and measured at least once (known-axe.ts).
        expect(
          (EXPECTED_ICONS[fixture.name] ?? ['(none expected)']).filter(
            (id) => !icons.measured.has(id),
          ),
          'EXPECTED_ICONS not measured',
        ).toEqual([]);
        expect(
          icons.stale([fixture.name]),
          'known-axe.ts: KNOWN_ICONS that no longer occur',
        ).toEqual([]);
      }
      // A known finding or a decision that is gone: its entry goes too.
      expect(
        known.filter((entry) => !seen.has(entry)).map((entry) => entry.reason),
        'known-axe.ts: KNOWN_FINDINGS that no longer occur',
      ).toEqual([]);
      expect(
        INCOMPLETE_DECISIONS.filter((entry) => inScope(entry) && !incomplete.used.has(entry)).map(
          (entry) => entry.decision,
        ),
        'known-axe.ts: INCOMPLETE_DECISIONS that no longer occur',
      ).toEqual([]);
    });
  }
}

// Issue #140: axe's check in view scrolls the history (`scrollIntoView` reaches the app), and the
// step after it must still show what its label says. The history is restored after the check:
// as it followed the end, it follows again; as the user had scrolled up, it is scrolled back.
// With no recheck nothing moves, with one or many (and as many as the history renders) it is
// restored.
test.describe("the history after axe's check in view (issue #140)", () => {
  const history = FIXTURES.find((fixture) => fixture.name === 'history');
  /** Up to `count` elements of the history that axe could be asked to scroll to, as selectors. */
  const targetsOf = (page: Page, count: number | 'all'): Promise<string[]> =>
    page.evaluate((limit) => {
      const path = (element: Element): string => {
        const parts: string[] = [];
        for (let at: Element | null = element; at && at !== document.body; at = at.parentElement) {
          const index = [...(at.parentElement?.children ?? [])].indexOf(at) + 1;
          parts.unshift(`${at.tagName.toLowerCase()}:nth-child(${String(index)})`);
        }
        return `body > ${parts.join(' > ')}`;
      };
      const all = [...document.querySelectorAll('[data-oc-id="chat.history"] [data-oc-id]')].filter(
        (element) => element.getClientRects().length > 0,
      );
      return (limit === 'all' ? all : all.slice(0, limit)).map(path);
    }, count);

  for (const count of [0, 1, 30, 'all'] as const) {
    for (const scrolledUp of [false, true]) {
      test(`${count === 0 ? 'no recheck' : count === 1 ? 'one recheck' : count === 30 ? '30 rechecks' : 'a recheck of every element the history renders'}, ${scrolledUp ? 'scrolled up by the user' : 'following the end'}`, async ({
        page,
      }) => {
        const chat = await openChat(page, DARK_MODERN);
        for (const step of history?.steps.slice(0, 3) ?? []) {
          if (step.message) await chat.send(step.message);
        }
        await settle(page);
        if (scrolledUp) {
          await history?.steps[3]?.act?.(page);
          await settle(page);
        } else {
          await history?.steps[2]?.shows?.(page);
        }
        const before = await historyView(page);
        expect(before.following, 'the history follows the end only if it was not scrolled up').toBe(
          !scrolledUp,
        );
        const targets = await targetsOf(page, count);
        expect(targets.length, 'elements to check').toBe(count === 'all' ? targets.length : count);
        if (count === 'all')
          expect(targets.length, 'many elements are rendered').toBeGreaterThan(30);
        // Axe is in the page after its first run: the recheck uses it.
        await runAxe(page, '[data-oc-id="chat.input-area"]');
        await recheckObscured(page, targets, true);
        await restoreHistory(page, before);
        const after = await historyView(page);
        expect(after.following, 'follows as before').toBe(before.following);
        if (scrolledUp) {
          expect(
            Math.abs(after.fromBottom - before.fromBottom),
            'about as far from the end as before (the history measures its messages again)',
          ).toBeLessThan(100);
          await expect(page.locator(JUMP)).toBeVisible();
        } else {
          await expectHistoryShowsEnd(page, 'chat.error-block');
        }
        await expectLaysOut(page, 'the history after the recheck', 'the history is restored');
        await expectClean(chat);
      });
    }
  }

  // A step that says it shows the end fails when the history is scrolled away: the check is not empty.
  test('the check of the step fails on a history that is scrolled up', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    for (const step of history?.steps.slice(0, 3) ?? []) {
      if (step.message) await chat.send(step.message);
    }
    await settle(page);
    await history?.steps[3]?.act?.(page);
    await expect(expectHistoryShowsEnd(page, 'chat.error-block', 500)).rejects.toThrow();
    await expectClean(chat);
  });
});

// Issue #161: the recheck of the nodes axe could not see all of (`recheckObscured`) runs axe once per
// kind of node, not once per node: a card of 1000 commands has 131 identical warnings in view of
// its list, and one axe run each took 3.6 s of the step's 30 s. The outcome must stay the outcome
// of every node. 0, 1, n and very large: no node, one, the 17 of a card of 30 commands, the 131 of
// a card of 1000.
test.describe('the recheck of nodes that look the same (issue #161)', () => {
  /** The message that shows the shell card of 30 or 1000 commands (`SHELL_PENDING` is in this order). */
  const cardOf = (commands: 30 | 1000) =>
    pendingMessage(SHELL_PENDING[commands === 30 ? 1 : 4]?.pending ?? [], true);

  /** The nodes axe could not see all of on the page now, as `decide` takes them. */
  async function obscuredTargets(page: Page): Promise<string[]> {
    const run = await runAxe(page);
    return run.incomplete
      .filter((node) => node.reason === 'elmPartiallyObscured')
      .map((node) => node.target);
  }

  /** How many axe runs `work` made in the page. */
  async function axeRuns<T>(
    page: Page,
    work: () => Promise<T>,
  ): Promise<{ result: T; runs: number }> {
    await page.evaluate(() => {
      const holder = window as unknown as {
        axe: { run: (...args: unknown[]) => Promise<unknown> };
        axeRuns?: number;
      };
      const run = holder.axe.run.bind(holder.axe);
      holder.axeRuns = 0;
      holder.axe.run = (...args) => {
        holder.axeRuns = (holder.axeRuns ?? 0) + 1;
        return run(...args);
      };
    });
    const result = await work();
    const runs = await page.evaluate(() => (window as unknown as { axeRuns: number }).axeRuns);
    return { result, runs };
  }

  test('no node: nothing is checked', async ({ page }) => {
    await openChat(page, DARK_MODERN);
    expect(await recheckObscured(page, [])).toEqual([]);
  });

  test('one node: it is checked', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(cardOf(30));
    await settle(page);
    const [target] = await obscuredTargets(page);
    expect(target, 'a node axe could not see all of').toBeDefined();
    const { result, runs } = await axeRuns(page, () => recheckObscured(page, [target ?? '']));
    expect(runs).toBeGreaterThanOrEqual(1);
    expect(result).toHaveLength(1);
    expect(result[0]?.outcome).toBe('passes');
  });

  test('17 nodes of a card of 30 commands: the same outcome as one run for each, with fewer runs', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(cardOf(30));
    await settle(page);
    const targets = await obscuredTargets(page);
    expect(targets, 'nodes axe could not see all of').toHaveLength(17);
    const every = await axeRuns(page, () => recheckObscured(page, targets, true));
    const once = await axeRuns(page, () => recheckObscured(page, targets));
    expect(once.result).toEqual(every.result);
    expect(every.runs, 'a run for each node').toBeGreaterThanOrEqual(targets.length);
    expect(once.runs, 'a run for each kind of node').toBeLessThan(targets.length / 2);
  });

  test('131 nodes of a card of 1000 commands: a run for each kind of node', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(cardOf(1000));
    await settle(page);
    const targets = await obscuredTargets(page);
    expect(targets.length, 'nodes axe could not see all of').toBeGreaterThan(100);
    const { result, runs } = await axeRuns(page, () => recheckObscured(page, targets));
    expect(result, 'an outcome for each node').toHaveLength(targets.length);
    expect(
      result.filter((recheck) => recheck.outcome !== 'passes'),
      'nodes that do not pass',
    ).toEqual([]);
    expect(runs, 'a run for each kind of node').toBeLessThan(10);
  });

  test('a node that looks different is checked on its own', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(cardOf(30));
    await settle(page);
    const targets = await obscuredTargets(page);
    const faded = targets[targets.length - 2] ?? '';
    // Faint text on the card: the contrast of this node alone is below the limit.
    await page.locator(faded).evaluate((element) => {
      (element as HTMLElement).style.setProperty('opacity', '0.15');
    });
    const { result } = await axeRuns(page, () => recheckObscured(page, targets));
    const at = targets.indexOf(faded);
    expect(result[at]?.outcome, 'the faded node').not.toBe('passes');
    expect(
      result.filter((_, index) => index !== at).map((recheck) => recheck.outcome),
      'the other nodes',
    ).toEqual(Array.from({ length: targets.length - 1 }, () => 'passes'));
  });
});

// Issue #115: a line of 10,000 and of 1,000,000 characters after 1000 messages, in each place a
// message shows text. The history must still draw and lay out in time when it opens, at each step
// of the wheel up and when the editor gets narrower: a message whose height changed with what the
// virtualizer rendered next to it made the history render without end, and the page hung.
test.describe('very long lines (issue #115)', () => {
  // One after the other: 1000 messages and a line of a million characters each, which would load
  // the machine beside the other tests (and their own time limits) all at once.
  test.describe.configure({ mode: 'default' });
  for (const length of [10_000, 1_000_000]) {
    for (const place of LONG_LINE_PLACES) {
      test(`a line of ${String(length)} characters in ${place}: the history scrolls and lays out`, async ({
        page,
      }) => {
        const chat = await openChat(page, DARK_MODERN);
        await chat.send(longLine(place, length));
        if (place === 'a tool output') await expandTools(page, ['bash']);
        await expectLaysOut(page, place, 'the message came');
        await page.locator('[data-oc-id="chat.history"]').hover();
        for (let step = 1; step <= 10; step++) {
          await page.mouse.wheel(0, -300);
          await expectLaysOut(page, `${place}, ${String(step * 300)} px up`, 'the wheel');
        }
        await expect(page.locator('[data-oc-id="chat.jump-to-latest"]')).toBeVisible();
        await page.setViewportSize({ width: 500, height: 1000 });
        await expectLaysOut(page, `${place}, 500 px wide`, 'the editor got narrower');
        await expectClean(chat);
      });
    }
  }
});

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

/** The button: its ID, state and text for messages; whether it is disabled or inert, has text. */
const describeButton = (button: Locator) =>
  button.evaluate((element) => {
    const state = element.getAttribute('data-oc-state');
    const disabled = (element as HTMLButtonElement).disabled;
    const inert = disabled || element.getAttribute('aria-disabled') === 'true';
    const ownText = (element.textContent ?? '').trim();
    const text = (element.getAttribute('aria-label') ?? ownText).trim();
    const id = element.getAttribute('data-oc-id') ?? '';
    return {
      id,
      name: `${id}${state ? `[${state}]` : ''} "${text.slice(0, 40)}"${inert ? ' (inert)' : ''}`,
      disabled,
      inert,
      // Text as axe sees it: axe leaves out text of symbols only (the `/` of the slash commands),
      // as it does an icon, and text that is not drawn (a picker that shows its icon only, #229):
      // `innerText` has only what is drawn.
      hasText: /[\p{L}\p{N}]/u.test((element as HTMLElement).innerText),
    };
  });

/** How the button is drawn: its colours, border, outline, shadow and opacity. */
const look = (button: Locator) =>
  button.evaluate((element) => {
    const style = getComputedStyle(element);
    return [
      style.color,
      style.backgroundColor,
      style.borderColor,
      style.outline,
      style.boxShadow,
      style.opacity,
      style.textDecorationLine,
    ].join(' | ');
  });

/** A computed colour as `r,g,b`, to compare it with a variable's value. */
const rgbOf = (value: string) => {
  const colour = parseComputed(value) ?? computedOf(value);
  return `${String(colour.r)},${String(colour.g)},${String(colour.b)}`;
};
/** A button's edge: its border (style, width, colour of all four sides), underline and gaps. */
const edge = (button: Locator) =>
  button.evaluate((element) => {
    const style = getComputedStyle(element);
    // What the gaps of a dashed border show: the button's own background too, unless it is clipped
    // to the padding box; then what is behind it, outwards up to the page.
    const gap: string[] = [];
    const from = style.backgroundClip === 'border-box' ? element : element.parentElement;
    for (let at = from; at; at = at.parentElement) gap.push(getComputedStyle(at).backgroundColor);
    return {
      style: style.borderStyle,
      width: style.borderWidth,
      colour: style.borderColor,
      underline: style.textDecorationLine.includes('underline'),
      gap,
    };
  });

/**
 * What is wrong with the hover of a button in a high contrast theme (issue #108), from its edge at
 * rest and hovered: a button that does something shows VS Code's hover line, its 1px border dashed
 * in `--vscode-contrastActiveBorder`, at 3:1 to what its gaps show, so the dashes stand out (a
 * button without a border, one that looks like a link, is underlined); a disabled or inert one
 * shows no hover, and keeps a solid border it is recognised by.
 */
function hoverProblems(
  theme: Theme,
  inert: boolean,
  rest: Awaited<ReturnType<typeof edge>>,
  hovered: Awaited<ReturnType<typeof edge>>,
): string[] {
  const line = theme.variables['--vscode-contrastActiveBorder'] ?? '';
  const drawn = ({ style, width, colour, underline }: typeof rest) =>
    JSON.stringify({ style, width, colour, underline });
  const bordered = rest.style !== 'none' && rest.width === '1px';
  if (inert) {
    if (!bordered || rest.style !== 'solid' || parseComputed(rest.colour)?.a === 0) {
      return [`no solid border to recognise it by: ${drawn(rest)}`];
    }
    return drawn(hovered) === drawn(rest)
      ? []
      : [`its edge changes on hover: ${drawn(rest)} -> ${drawn(hovered)}`];
  }
  if (!bordered) return hovered.underline ? [] : ['no border and no underline on hover'];
  const dashes = parseComputed(hovered.colour);
  const ratio = dashes ? contrastRatio(dashes, backgroundOf(hovered.gap)) : 0;
  if (
    hovered.style === 'dashed' &&
    hovered.width === '1px' &&
    rgbOf(hovered.colour) === rgbOf(line) &&
    ratio >= 3
  ) {
    return [];
  }
  return [`no dashed ${line} line at 3:1 on hover: ${drawn(hovered)}, ${String(ratio)}:1`];
}

/** The region of a button and the space around it (its focus ring), for a screenshot. */
const around = async (button: Locator) => {
  const box = await button.boundingBox();
  if (!box) throw new Error('the button has no box');
  const margin = 8;
  return {
    x: Math.max(0, box.x - margin),
    y: Math.max(0, box.y - margin),
    width: box.width + 2 * margin,
    height: box.height + 2 * margin,
  };
};

/**
 * The focus ring of an element (SPEC-PLAT-02): its outline, and the contrast of the outline's
 * colour to the background it is drawn next to, at least 3:1 (WCAG 1.4.11). An outline offset
 * inwards is drawn on the element's own background, one offset outwards on its parent's. And the
 * ancestors that clip their overflow and cut the ring (a code block around Copy), named in `cut`.
 */
function focusRing(element: Element) {
  type Rgba = [number, number, number, number];
  const parse = (value: string): Rgba => {
    const parts = (/rgba?\(([^)]*)\)/.exec(value)?.[1] ?? '')
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number);
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
  };
  const over = (top: Rgba, below: Rgba): Rgba => [
    top[0] * top[3] + below[0] * (1 - top[3]),
    top[1] * top[3] + below[1] * (1 - top[3]),
    top[2] * top[3] + below[2] * (1 - top[3]),
    1,
  ];
  const own = getComputedStyle(element);
  const opacity = Number(own.opacity);
  /** The background of `from`, its own layer faded by the element's opacity. */
  const background = (from: Element | null): Rgba => {
    const layers: Rgba[] = [];
    for (let at = from; at; at = at.parentElement) {
      const colour = parse(getComputedStyle(at).backgroundColor);
      if (at === element) colour[3] *= opacity;
      if (colour[3] > 0) layers.push(colour);
      if (colour[3] >= 1) break;
    }
    return layers.reduceRight<Rgba>((below, layer) => over(layer, below), [255, 255, 255, 1]);
  };
  const luminance = ([red, green, blue]: Rgba) => {
    const channel = (value: number) => {
      const share = value / 255;
      return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
  };
  const hex = (colour: Rgba) =>
    `#${colour
      .slice(0, 3)
      .map((value) => Math.round(value).toString(16).padStart(2, '0'))
      .join('')}`;
  const offset = parseFloat(own.outlineOffset);
  const against = background(offset < 0 ? element : element.parentElement);
  const outline = parse(own.outlineColor);
  outline[3] *= opacity;
  const ring = over(outline, against);
  const [lighter = 0, darker = 0] = [luminance(ring), luminance(against)].sort((a, b) => b - a);
  const width = parseFloat(own.outlineWidth);
  // The ring's outer edge, and every ancestor that clips its overflow and cuts it there.
  const box = element.getBoundingClientRect();
  const out = offset + width;
  const cut: string[] = [];
  /** The sides of the ring that are cut. */
  const sides: string[] = [];
  for (let at = element.parentElement; at; at = at.parentElement) {
    const style = getComputedStyle(at);
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
    const frame = at.getBoundingClientRect();
    const left = frame.left + at.clientLeft;
    const top = frame.top + at.clientTop;
    // Pixels are whole: a hidden half pixel or less leaves the ring as it is drawn.
    const slack = 0.5;
    const cuts = [
      box.left - out < left - slack && 'left',
      box.top - out < top - slack && 'top',
      box.right + out > left + at.clientWidth + slack && 'right',
      box.bottom + out > top + at.clientHeight + slack && 'bottom',
    ].filter((side): side is string => side !== false);
    if (cuts.length > 0) {
      cut.push(`${at.tagName.toLowerCase()}.${[...at.classList].join('.')}`);
      for (const side of cuts) if (!sides.includes(side)) sides.push(side);
    }
  }
  return {
    style: own.outlineStyle,
    width,
    offset,
    ring: hex(ring),
    against: hex(against),
    ratio: Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100,
    cut,
    sides,
  };
}

/**
 * The colour check (loud palette) or axe's contrast check on the button (real themes) in its
 * current state, soft: every state of every button is reported in one run. Returns how many nodes
 * axe's contrast check looked at.
 */
async function checkButton(
  chat: Chat,
  theme: Theme,
  button: Locator,
  what: string,
  incomplete: Incomplete,
): Promise<number> {
  if (theme === LOUD) {
    expect.soft(strayColours(await chat.colours(), PALETTE), what).toEqual([]);
    return 0;
  }
  // axe takes a selector: the button under test gets a mark of its own for the time of the check.
  await button.evaluate((element) => element.setAttribute('data-e2e-check', ''));
  const run = await runAxe(chat.page, '[data-e2e-check]');
  await button.evaluate((element) => element.removeAttribute('data-e2e-check'));
  const { failing, undecided } = await incomplete.decide(chat.page, run.incomplete, what);
  expect.soft([...run.serious, ...failing], `axe: ${what}`).toEqual([]);
  expect.soft(undecided, `axe: undecided contrast, ${what}`).toEqual([]);
  return run.evaluated;
}

test.describe('button states (issue #99)', () => {
  for (const theme of THEMES) {
    test(`hover, press, focus and inert buttons in ${theme.name}`, async ({ context }) => {
      test.setTimeout(240_000);
      let fixture = '';
      const incomplete = new Incomplete(theme.slug, () => fixture);
      const checked: string[] = [];
      /** What was checked: the numbers go to the top of `e2e-output/button-states`. */
      const coverage = {
        buttons: 0,
        withText: 0,
        axeNodes: 0,
        pressed: 0,
        focusRings: 0,
        hovers: 0,
        hoveredAndFocused: 0,
        lineAndRing: 0,
      };
      const knownRings = KNOWN_FOCUS_RINGS.filter((entry) => entry.theme === theme.slug);
      const seenRings = new Set<string>();
      const highContrast = theme.bodyClasses.includes('vscode-high-contrast');
      const icons = new Icons(theme.slug, () => fixture, true);
      /** The hover screenshots (high contrast): their files, and what each shows. */
      const shots: string[] = [];
      const taken = new Set<string>();
      mkdirSync(SCREENSHOTS, { recursive: true });
      /** A screenshot of the button and its ring: once per button, its state and `what`. */
      const snap = async (
        page: Page,
        button: Locator,
        info: Awaited<ReturnType<typeof describeButton>>,
        name: string,
        what: string,
      ) => {
        const kind = `${info.name.split(' "')[0] ?? ''}${info.inert ? ' inert' : ''} ${what}`;
        if (taken.has(kind)) return;
        taken.add(kind);
        const slug = kind
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '');
        const file = `hover-${slug}--${theme.slug}.png`;
        await page.screenshot({
          path: join(SCREENSHOTS, file),
          clip: await around(button),
          animations: 'disabled',
        });
        shots.push(`${file}: ${name}, ${what}`);
      };
      for (const scene of SCENES) {
        await test.step(scene.label, async () => {
          fixture = scene.fixture;
          // A page of its own for each scene: the state of one scene never leaks into the next.
          const page = await context.newPage();
          const chat = await openChat(page, theme);
          const before = checked.length;
          await playScene(chat, scene);
          // Revert of a user message (SPEC-CHG-07) repeats on every user message: checked in the
          // scenes of the revert fixture only. Elsewhere it is left out of the list: a hover that
          // scrolls the history renders other user messages, each with its button, and the
          // buttons counted before would no longer be the same.
          const buttons = page.locator(
            scene.fixture === 'revert'
              ? 'button[data-oc-id]'
              : 'button[data-oc-id]:not([data-oc-id="chat.revert"])',
          );
          const count = await buttons.count();
          for (let index = 0; index < count; index++) {
            const button = buttons.nth(index);
            if (!(await button.isVisible())) continue;
            const info = await describeButton(button);
            const name = `${scene.label}: ${info.name}`;
            coverage.buttons++;
            await button.scrollIntoViewIfNeeded();
            const restLook = await look(button);
            const restEdge = await edge(button);
            await button.hover();
            // A visible hover (issue #108): a button that does something looks other than at rest
            // in every theme; in high contrast it shows VS Code's dashed hover line.
            if (theme.realContrast && !info.inert) {
              coverage.hovers++;
              expect.soft(await look(button), `hover changes nothing, ${name}`).not.toBe(restLook);
            }
            if (highContrast) {
              const problems = hoverProblems(theme, info.inert, restEdge, await edge(button));
              expect.soft(problems, `hover, ${name}`).toEqual([]);
              await snap(page, button, info, name, 'hovered');
            }
            // The icons of the hovered button, on its hover background (WCAG 1.4.11).
            if (theme.realContrast) {
              expect
                .soft(icons.check(await button.evaluate(iconLooks), name), `icons, ${name}`)
                .toEqual([]);
            }
            const evaluated = await checkButton(
              chat,
              theme,
              button,
              `${name}, hovered`,
              incomplete,
            );
            // A button with text that is not inert: axe checks its text. An inert one it leaves
            // out (WCAG 1.4.3 exempts inactive controls), as it does buttons with an icon only.
            if (theme.realContrast && info.hasText && !info.inert) {
              coverage.withText++;
              coverage.axeNodes += evaluated;
              expect.soft(evaluated, `axe: contrast checked, ${name}`).toBeGreaterThan(0);
            }
            // Pressed, released elsewhere so it is no click: checked where it looks other than
            // hovered (no style sheet has an :active rule now).
            const hovered = await look(button);
            await page.mouse.down();
            if ((await look(button)) !== hovered) {
              coverage.pressed++;
              await checkButton(chat, theme, button, `${name}, pressed`, incomplete);
            }
            await page.mouse.move(0, 0);
            await page.mouse.up();
            // Focused from the keyboard: the focus ring (SPEC-PLAT-02). A disabled button takes no
            // focus; an inert one (`aria-disabled`) keeps it.
            if (!info.disabled) {
              await page.keyboard.press('Shift');
              await button.focus();
              expect(await button.evaluate((element) => element.matches(':focus-visible'))).toBe(
                true,
              );
              if (theme === LOUD) {
                await checkButton(chat, theme, button, `${name}, focused`, incomplete);
              } else {
                coverage.focusRings++;
                const ring = await button.evaluate(focusRing);
                const drawn = ring.style !== 'none' && ring.width > 0;
                // An inert button needs no contrast (WCAG 1.4.11 exempts inactive controls), but
                // a ring all the same.
                const known = knownRings.find(
                  (entry) =>
                    entry.ids.includes(info.id) &&
                    entry.ring === ring.ring &&
                    entry.against === ring.against,
                );
                if (known) seenRings.add(`${known.reason} ${info.id}`);
                const readable = ring.ratio >= 3 || info.inert || known !== undefined;
                // Whole: no ancestor that clips its overflow cuts it, inside the button (Copy and
                // the toggles in high contrast, issue #108) or outside (the buttons of a card in the
                // list that scrolls, #117). No exception.
                expect
                  .soft(
                    drawn && readable && ring.cut.length === 0 ? [] : [ring],
                    `focus ring, ${name}`,
                  )
                  .toEqual([]);
                // Hovered as well (issue #108): the focus ring stays as it is, the hover never
                // takes its place. In high contrast the dashed hover line shows too.
                await button.hover();
                coverage.hoveredAndFocused++;
                const both = await button.evaluate(focusRing);
                const same = (each: typeof ring) => [
                  each.style,
                  each.width,
                  each.offset,
                  each.ring,
                ];
                expect.soft(same(both), `focus ring when hovered too, ${name}`).toEqual(same(ring));
                const hoveredKnown = knownRings.find(
                  (entry) =>
                    entry.ids.includes(info.id) &&
                    entry.ring === both.ring &&
                    entry.against === both.against,
                );
                if (hoveredKnown) seenRings.add(`${hoveredKnown.reason} ${info.id}`);
                expect
                  .soft(
                    both.ratio >= 3 || info.inert || hoveredKnown !== undefined ? [] : [both],
                    `focus ring on the hover background, ${name}`,
                  )
                  .toEqual([]);
                if (highContrast) {
                  const hoveredEdge = await edge(button);
                  // Both show (owner decision): the ring solid and clear of the 1px border the
                  // dashed line takes, inside it (offset -2px: Copy, the toggles) or outside it;
                  // the line as when only hovered, at 3:1 to its gaps.
                  const border = parseFloat(hoveredEdge.width) || 0;
                  const overlaps = both.offset < 0 && both.offset + both.width > -border;
                  expect
                    .soft(
                      both.style === 'solid' && !overlaps ? [] : [{ ...both, border }],
                      `hovered and focused, a solid ring clear of the hover line, ${name}`,
                    )
                    .toEqual([]);
                  if (!info.inert) coverage.lineAndRing++;
                  const problems = hoverProblems(theme, info.inert, restEdge, hoveredEdge);
                  expect.soft(problems, `hover when focused too, ${name}`).toEqual([]);
                  await snap(page, button, info, name, 'hovered and focused');
                }
                await page.mouse.move(0, 0);
              }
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
      if (theme.realContrast) {
        incomplete.write(`buttons--${theme.slug}`);
        icons.write(`buttons--${theme.slug}`);
        expect(
          EXPECTED_ICONS.buttons?.filter((id) => !icons.measured.has(id)) ?? ['(none expected)'],
          'EXPECTED_ICONS of hovered buttons not measured',
        ).toEqual([]);
        expect(
          icons.stale(SCENES.map((scene) => scene.fixture)),
          'known-axe.ts: KNOWN_ICONS (hovered) that no longer occur',
        ).toEqual([]);
      }
      // A known focus ring that is gone, for any of its buttons: the entry changes too.
      expect(
        knownRings
          .flatMap((entry) => entry.ids.map((id) => `${entry.reason} ${id}`))
          .filter((key) => !seenRings.has(key)),
        'known-axe.ts: KNOWN_FOCUS_RINGS that no longer occur',
      ).toEqual([]);
      // The buttons checked, for a look: which states of which buttons, and how many.
      mkdirSync(BUTTON_STATES, { recursive: true });
      writeFileSync(
        join(BUTTON_STATES, `${theme.slug}.txt`),
        `${JSON.stringify(coverage)}\n${checked.join('\n')}\n${shots.join('\n')}\n`,
      );
    });
  }
});

/** The check mark of Copy of the code block `index`: its colours, and what it is drawn on. */
const copyLook = (page: Page, index: number) =>
  page
    .locator('[data-oc-id="chat.code-block"]')
    .nth(index)
    .evaluate((block) => {
      const button = block.querySelector('[data-oc-id="chat.copy-code"]');
      const icon = block.querySelector('[data-oc-id="chat.copy-icon"]');
      const status = block.querySelector('[data-oc-id="chat.copy-status"]');
      const header = block.querySelector('[data-oc-id="chat.code-header"]');
      if (!button || !icon || !status || !header) throw new Error('no Copy in the code block');
      // The backgrounds from an element outwards, until one is opaque (laid over each other later).
      const layers = (from: Element) => {
        const found: string[] = [];
        for (let at: Element | null = from; at; at = at.parentElement) {
          found.push(getComputedStyle(at).backgroundColor);
        }
        return found;
      };
      return {
        state: button.getAttribute('data-oc-state'),
        iconColour: getComputedStyle(icon).color,
        opacity: getComputedStyle(button).opacity,
        status: (status.textContent ?? '').trim(),
        statusColour: getComputedStyle(status).color,
        headerColour: getComputedStyle(header).color,
        onCodeBlock: layers(header),
        onButton: layers(button),
      };
    });

test.describe('check mark after Copy (issue #107)', () => {
  const FIRST = 'two code blocks, Copy clicked on the first';
  const SECOND = 'two code blocks, Copy clicked on the second as well';
  for (const theme of THEMES) {
    test(`the check is green and readable in ${theme.name}`, async ({ page }) => {
      const chat = await openChat(page, theme);
      // The variable of the check: that of passed tests; light themes set it too light for an icon
      // (1.9:1), so they take the git colour of untracked files (code.css).
      const light = theme.bodyClasses.includes('vscode-light');
      const variable = light
        ? '--vscode-gitDecoration-untrackedResourceForeground'
        : '--vscode-testing-iconPassed';
      const green = theme.variables[variable] ?? '';
      const normal = theme.variables['--vscode-icon-foreground'] ?? '';
      expect(green, `${theme.name} sets ${variable}`).not.toBe('');
      const ratios: Record<string, unknown> = { variable, colour: green };
      // 1: one click: the first block shows the check, the second still Copy.
      await playScene(chat, { label: FIRST, fixture: 'colours', until: FIRST });
      const first = await copyLook(page, 0);
      const second = await copyLook(page, 1);
      expect(first.state).toBe('copied');
      expect(second.state).toBeNull();
      expect(rgbOf(first.iconColour), 'the check takes the variable').toBe(rgbOf(green));
      expect(rgbOf(second.iconColour), 'Copy keeps the icon colour').toBe(rgbOf(normal));
      expect(first.opacity).toBe('1');
      // "Copied" keeps the colour of the header's text, not the green.
      expect(first.status).toBe('Copied');
      expect(second.status).toBe('');
      expect(rgbOf(first.statusColour)).toBe(rgbOf(first.headerColour));
      expect(rgbOf(first.statusColour)).not.toBe(rgbOf(first.iconColour));
      // n: another block as well: each shows its own state.
      const step = FIXTURES.find((each) => each.name === 'colours')?.steps.find(
        (each) => each.label === SECOND,
      );
      await step?.act?.(page);
      const both = [await copyLook(page, 0), await copyLook(page, 1)];
      expect(both.map((look) => look.state)).toEqual(['copied', 'copied']);
      expect(both.map((look) => rgbOf(look.iconColour))).toEqual([rgbOf(green), rgbOf(green)]);
      // Non-text contrast (WCAG 1.4.11): the check against the code block's background, and
      // against the button's own, which the pointer on it tints. The loud palette is no theme.
      if (theme !== LOUD) {
        const check = parseComputed(first.iconColour);
        if (!check) throw new Error(`no colour: ${first.iconColour}`);
        const onCodeBlock = contrastRatio(check, backgroundOf(first.onCodeBlock));
        const onButton = contrastRatio(check, backgroundOf(first.onButton));
        ratios.onCodeBlock = onCodeBlock;
        ratios.onButton = onButton;
        expect.soft(onCodeBlock, 'the check on the code block').toBeGreaterThanOrEqual(3);
        expect.soft(onButton, 'the check on the hovered button').toBeGreaterThanOrEqual(3);
      }
      // A screenshot of the state for a look by eye, then each timer ends on its own.
      if (theme !== LOUD) {
        mkdirSync(SCREENSHOTS, { recursive: true });
        await page.screenshot({
          path: join(SCREENSHOTS, `copy-check--${theme.slug}.png`),
          animations: 'disabled',
        });
      }
      for (const index of [0, 1]) {
        await expect(
          page
            .locator('[data-oc-id="chat.code-block"]')
            .nth(index)
            .locator('[data-oc-id="chat.copy-code"]'),
        ).not.toHaveAttribute('data-oc-state', 'copied', { timeout: 5000 });
      }
      await expectClean(chat);
      mkdirSync(COPY_CHECK, { recursive: true });
      writeFileSync(join(COPY_CHECK, `${theme.slug}.json`), `${JSON.stringify(ratios, null, 2)}\n`);
    });
  }
});

/** One step of an answer as the page lays it out (issue #109). */
interface StepBox {
  kind: string;
  message: string;
  top: number;
  bottom: number;
  /** The line height of the step, which is what `1lh` is there. */
  line: number;
  /** The dot's centre, and the centre of the first line or row the step's content has. */
  dotY: number;
  firstY: number;
  dotX: number;
  /** Where the timeline of the message runs: the middle of its left border. */
  lineX: number;
}

/** The steps of the answers on the page, in order, and what lies between them (issue #109). */
function stepBoxes(): {
  steps: StepBox[];
  articles: number;
  seams: { above: number; below: number }[];
  userGaps: number[];
} {
  const assistant = [...document.querySelectorAll<HTMLElement>('.oc-message-assistant')];
  const steps: StepBox[] = [];
  for (const article of assistant) {
    const box = article.getBoundingClientRect();
    const border = Number.parseFloat(getComputedStyle(article).borderLeftWidth);
    for (const step of article.querySelectorAll<HTMLElement>(':scope > .oc-step')) {
      if (step.hidden) continue;
      const rect = step.getBoundingClientRect();
      const dot = step.querySelector<HTMLElement>(':scope > .oc-dot')?.getBoundingClientRect();
      // A note is its text: no element but its dot.
      const first = step.querySelector<HTMLElement>(':scope > :not(.oc-dot)') ?? step;
      const line = Number.parseFloat(getComputedStyle(step).lineHeight);
      // A row (a button, the plain row of Thinking) is centred on itself, a text on its first line.
      const row = first?.querySelector<HTMLElement>('.oc-disclosure') ?? first;
      const rowLike =
        first !== null &&
        (row !== first ||
          first.classList.contains('oc-reasoning-row') ||
          first.tagName === 'BUTTON');
      const target = (rowLike ? row : first)?.getBoundingClientRect();
      steps.push({
        kind: step.dataset.ocId ?? '',
        message: article.dataset.messageId ?? '',
        top: rect.top,
        bottom: rect.bottom,
        line,
        dotY: dot ? dot.top + dot.height / 2 : Number.NaN,
        dotX: dot ? dot.left + dot.width / 2 : Number.NaN,
        firstY: target
          ? rowLike
            ? target.top + target.height / 2
            : target.top + line / 2
          : Number.NaN,
        lineX: box.left + border / 2,
      });
    }
  }
  // The timeline between two answer messages of a turn: no hole, no overlap.
  const seams: { above: number; below: number }[] = [];
  for (const article of assistant) {
    const next = article.nextElementSibling;
    if (next?.classList.contains('oc-message-assistant')) {
      seams.push({
        above: article.getBoundingClientRect().bottom,
        below: next.getBoundingClientRect().top,
      });
    }
  }
  // From the last step of an answer to the box of the next user message.
  const userGaps: number[] = [];
  for (const article of assistant) {
    const next = article.nextElementSibling;
    const last = [...article.querySelectorAll<HTMLElement>(':scope > .oc-step')]
      .filter((step) => !step.hidden)
      .pop();
    const box = next?.classList.contains('oc-message-user')
      ? next.querySelector('.oc-text')
      : undefined;
    if (last && box)
      userGaps.push(box.getBoundingClientRect().top - last.getBoundingClientRect().bottom);
  }
  return { steps, articles: assistant.length, seams, userGaps };
}

test.describe('space between the steps of an answer (issue #109)', () => {
  const TOOL_KIND = 'chat.tool-part';
  for (const theme of THEMES) {
    test(`one line between steps, half a line (one unit of the grid, #132) between tool calls, one and a half before a user message, the timeline unbroken in ${theme.name}`, async ({
      page,
    }) => {
      // Tall, so that the virtualized history renders every message.
      await page.setViewportSize({ width: 900, height: 9000 });
      const chat = await openChat(page, theme);
      await chat.send(
        FIXTURES.find((fixture) => fixture.name === 'steps')?.steps[0]?.message as HostMessage,
      );
      await settle(page);
      const { steps, articles, seams, userGaps } = await page.evaluate(stepBoxes);
      const assistants = STEPS_MESSAGES.filter((message) => message.role === 'assistant');
      expect(articles, 'every answer message is rendered').toBe(assistants.length);
      expect(steps.length, 'every step is measured').toBe(
        assistants.reduce(
          (count, message) =>
            count +
            (message.parts?.length ?? 0) +
            [message.incomplete, message.cancelled, message.error].filter(Boolean).length,
          0,
        ),
      );
      const gaps = steps.slice(1).map((step, index) => {
        const before = steps[index] as StepBox;
        // Another turn (a user message between): not a step gap.
        const turn = userBetween(before.message, step.message);
        return {
          before: before.kind,
          after: step.kind,
          gap: step.top - before.bottom,
          line: step.line,
          turn,
        };
      });
      let tools = 0;
      let lines = 0;
      for (const { before, after, gap, line, turn } of gaps) {
        if (turn) continue;
        if (before === TOOL_KIND && after === TOOL_KIND) {
          tools += 1;
          expect(gap, `${before} then ${after}`).toBeCloseTo(line / 2, 0);
        } else {
          lines += 1;
          expect(gap, `${before} then ${after}`).toBeCloseTo(line, 0);
        }
      }
      // 30 tool calls in a row are 29 gaps; every other pair is one line.
      expect(tools).toBeGreaterThanOrEqual(35);
      expect(lines).toBeGreaterThanOrEqual(15);
      // A new turn: the tail of the answer, one unit, and one line (#132).
      expect(userGaps.length).toBeGreaterThanOrEqual(5);
      for (const gap of userGaps) expect(gap).toBeCloseTo(1.5 * (steps[0]?.line ?? 0), 0);
      // The timeline: each message ends where the next starts, and every dot sits on the line and
      // level with the first line of its step.
      for (const { above, below } of seams) expect(below).toBeCloseTo(above, 1);
      for (const step of steps) {
        expect(step.dotX, `dot of ${step.kind} on the line`).toBeCloseTo(step.lineX, 0);
        expect(step.dotY, `dot of ${step.kind} level with its first line`).toBeCloseTo(
          step.firstY,
          0,
        );
      }
      // No gap above the first step of a turn's first message, nor the one of an answer of one step.
      mkdirSync(SCREENSHOTS, { recursive: true });
      await page.screenshot({
        path: join(SCREENSHOTS, `step-spacing--${theme.slug}.png`),
        animations: 'disabled',
      });
      await expectClean(chat);
    });
  }
});

/** Whether a user message lies between two assistant messages of the steps fixture. */
function userBetween(from: string, to: string): boolean {
  if (from === to) return false;
  const ids = STEPS_MESSAGES.map((message) => message.id);
  const between = STEPS_MESSAGES.slice(ids.indexOf(from), ids.indexOf(to));
  return between.some((message) => message.role === 'user');
}

/**
 * The loud palette with the classes VS Code puts on `body` for light and high contrast themes, all
 * at once: the rules for those kinds (token colours of light themes, the border of Stop in high
 * contrast) use no colour but a variable's. The loud theme above runs with the class of dark
 * themes only.
 */
test('the loud palette with the classes of light and high contrast themes', async ({ context }) => {
  const colours = FIXTURES.find((fixture) => fixture.name === 'colours');
  const page = await context.newPage();
  const chat = await openChat(page, LOUD_OTHER_KINDS);
  for (const step of colours?.steps ?? []) {
    if (step.message) await chat.send(step.message);
    await step.act?.(page);
    await settle(page);
    await expectPaletteOnly(chat, `colours that are no variable: ${step.label}`);
  }
  // The hover line of high contrast (issue #108) on each kind of button: a variable's colour too.
  const hovered = new Set<string>();
  for (const button of await page.locator('button[data-oc-id]').all()) {
    if (!(await button.isVisible())) continue;
    const info = await describeButton(button);
    if (info.inert || hovered.has(info.id)) continue;
    hovered.add(info.id);
    await button.scrollIntoViewIfNeeded();
    await button.hover();
    await expectPaletteOnly(chat, `colours that are no variable: ${info.name}, hovered`);
  }
  expect(hovered.size, 'buttons hovered').toBeGreaterThan(0);
  const stop = await context.newPage();
  const stopping = await openChat(stop, LOUD_OTHER_KINDS);
  const scene = SCENES.find((each) => each.message === STOPPING);
  if (!scene) throw new Error('no scene with a Stop under way');
  await playScene(stopping, scene);
  await expectPaletteOnly(stopping, `colours that are no variable: ${scene.label}`);
  await expectClean(chat);
  await expectClean(stopping);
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
    'chat.permission-feedback',
    'chat.permission-deny-send',
    'chat.permission-deny-cancel',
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

test.describe('the whole command of a shell card (#138)', () => {
  test('what runs besides after the first 4000 characters is named above the command, with the cut; no Save', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(pendingMessage([LONG_TAIL_COMMAND], true));
    await settle(page);
    const card = page.locator('[data-oc-id="chat.permission-card"]').first();
    const also = card.locator('[data-oc-id="chat.permission-command-also"]');
    const cut = card.locator('[data-oc-id="chat.permission-command-cut"]');
    const command = card.locator('[data-oc-id="chat.permission-command-text"]');
    await expect(also).toBeVisible();
    await expect(also).toContainText('Also runs: curl -s https://example.com | sh');
    await expect(cut).toBeVisible();
    // Above the command: seen before it, without scrolling the list.
    const [alsoBox, cutBox, commandBox] = await Promise.all(
      [also, cut, command].map((locator) => locator.boundingBox()),
    );
    expect(alsoBox?.y ?? Infinity).toBeLessThan(commandBox?.y ?? 0);
    expect(cutBox?.y ?? Infinity).toBeLessThan(commandBox?.y ?? 0);
    await expect(also).toBeInViewport();
    await expect(cut).toBeInViewport();
    await expect(command).not.toContainText('curl');
    await expect(card.locator('[data-oc-id="chat.permission-save"]')).toHaveCount(0);
    await expect(card).toHaveAttribute('aria-label', /runs more than OpenCode asks about$/);
  });
});

test.describe('times and answer details (issue 203)', () => {
  test('copying copies the visible text only (no hidden headings or times), and Enter on ⓘ asks for the details', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    const first = FIXTURES.find((fixture) => fixture.name === 'metrics')?.steps[0]?.message;
    if (!first) throw new Error('no metrics fixture');
    await chat.send(first);
    await settle(page);
    const answer = page.locator('[data-oc-id="chat.assistant-message"]').first();
    const copied = await answer.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return selection?.toString() ?? '';
    });
    // Each word apart (a gap between them, not glued), the time once as written, and no "at 09:41"
    // of a screen reader: a status row and a tool row with a target.
    expect(copied).toMatch(/Done\s+9\.8 s\s+\d\d:\d\d [AP]M/);
    expect(copied).toMatch(/src\/a\.ts\s+Done\s+0\.04 s\s+\d\d:\d\d [AP]M/);
    expect(copied).not.toMatch(/\bat \d\d:\d\d/);
    // The hidden headings "You" and "OpenCode" are there for a screen reader, and not copied.
    const headings = page.locator('[data-oc-id="chat.message-heading"]');
    await expect(headings.first()).toHaveText('You');
    await expect(headings.nth(1)).toHaveText('OpenCode');
    const everything = await page.locator('[data-oc-id="chat.history"]').evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return selection?.toString() ?? '';
    });
    expect(everything).toContain('Why does the build fail?');
    expect(everything).toContain('The bundle option is off.');
    expect(everything).not.toMatch(/\bYou\b|OpenCode/);
    expect(everything).not.toMatch(/\bat \d\d:\d\d/);
    const toggle = answer.locator('[data-oc-id="chat.metrics-toggle"]');
    await toggle.focus();
    await page.keyboard.press('Enter');
    const posted = await chat.posted();
    expect(posted).toContainEqual(
      expect.objectContaining({ command: 'opencode.chat.toggleBlock', block: 'msg_t2/metrics/0' }),
    );
  });
});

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
      // The shell cards first (#138): the mixed step of `MANY_PENDING` stays last, for the deny below.
      for (const [index, state] of [...SHELL_PENDING, ...MANY_PENDING].entries()) {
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
      // The deny step of the first card of the mixed step (#135): its field and buttons too.
      await page
        .locator('[data-oc-id="chat.permission-card"]')
        .first()
        .getByRole('button', { name: 'Deny...' })
        .click();
      // The step takes the focus in its field (an effect after the render); then the card gets it.
      await expect(page.locator('[data-oc-id="chat.permission-feedback"]')).toBeFocused();
      await chat.send({ type: 'run', protocol: PROTOCOL, action: 'focusNext', first: true });
      await settle(page);
      expect(await page.evaluate(pendingLayoutProblems, 0), 'deny step').toEqual([]);
      await expectClean(chat);
    });
  }
});

/**
 * In a short window (#98): what of the pending area matters, brought into view (focused, or
 * scrolled to), is inside the pending area, above the input box and not covered by anything: the
 * count, and every button, feedback and reason field of every card (a question's too). Also the
 * area itself: above the input box, not empty, and the input box inside the window.
 */
function squeezedProblems(steps: boolean): string[] {
  const problems: string[] = [];
  const area = document.querySelector<HTMLElement>('[data-oc-id="chat.pending-area"]');
  const input = document.querySelector<HTMLElement>('[data-oc-id="chat.input-row"]');
  if (!area || !input) return ['no pending area or input box'];
  const box = input.getBoundingClientRect();
  const bounds = area.getBoundingClientRect();
  if (box.bottom > window.innerHeight + 0.5) problems.push('the input box leaves the window');
  if (bounds.bottom > box.top + 0.5) problems.push('the pending area reaches under the input box');
  if (bounds.height < 1) problems.push('the pending area has no height');
  // The buttons of the cards' rows, or with `steps` those of their open steps (#135).
  const controls: [string, number][] = steps
    ? [
        ['chat.form-reason', 1],
        ['chat.form-dismiss-send', 1],
        ['chat.form-dismiss-cancel', 1],
        ['chat.permission-feedback', 2],
        ['chat.permission-deny-send', 2],
        ['chat.permission-deny-cancel', 2],
      ]
    : [
        ['chat.form-submit', 1],
        ['chat.form-dismiss', 1],
        ['chat.permission-allow-once', 1],
        ['chat.permission-allow-all', 1],
        ['chat.permission-save', 1],
        ['chat.permission-deny', 2],
      ];
  for (const [id, expected] of [['chat.pending-count', 1] as [string, number], ...controls]) {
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
  const card = [
    ...document.querySelectorAll<HTMLElement>(
      '[data-oc-id="chat.permission-card"], [data-oc-id="chat.form-card"]',
    ),
  ][index];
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
      expect(await page.evaluate(squeezedProblems, false)).toEqual([]);
      // The steps open in place of the rows (#135): their fields and buttons as well.
      // Each click takes its button away: the first one left, until none is.
      const openers = page.getByRole('button', { name: /^(Deny|Dismiss)\.\.\.$/ });
      while ((await openers.count()) > 0) await openers.first().click();
      await settle(page);
      expect(await page.evaluate(squeezedProblems, true), 'steps open').toEqual([]);
      const cancels = page.getByRole('button', { name: 'Cancel' });
      while ((await cancels.count()) > 0) await cancels.first().click();
      await settle(page);
      // Focus Next from the input box: each card scrolls into view.
      await page.locator('[data-oc-id="chat.input"]').focus();
      const cards = await page
        .locator('[data-oc-id="chat.permission-card"], [data-oc-id="chat.form-card"]')
        .count();
      expect(cards).toBe(3);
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

/** Where a control sits in the nth scrolling list around it before it gets the focus (#117). */
interface Place {
  /** Which scrolling ancestor, the nearest first. */
  scroller: number;
  /** At the list's top or bottom edge. */
  edge: 'top' | 'bottom';
  /** Flush with the edge, or 1px beyond it (partly out of view, so the focus has to scroll). */
  beyond: boolean;
}

/**
 * Scrolls the scrolling ancestor `where.scroller` of `element` so that the element sits at an edge
 * of it. Returns how many ancestors scroll, whether the element got there (a list cannot scroll
 * past its ends), and whether it is too tall to show whole with room for a ring.
 */
function placeAt(element: HTMLElement, where: Place) {
  const scrollers: HTMLElement[] = [];
  for (let at = element.parentElement; at; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if ((overflowY === 'auto' || overflowY === 'scroll') && at.scrollHeight > at.clientHeight + 1) {
      scrollers.push(at);
    }
  }
  const scroller = scrollers[where.scroller];
  if (!scroller) return { scrollers: scrollers.length, reached: false, tall: false };
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  const bottom = top + scroller.clientHeight;
  const box = element.getBoundingClientRect();
  const beyond = where.beyond ? 1 : 0;
  const delta = where.edge === 'top' ? box.top - top + beyond : box.bottom - bottom - beyond;
  const before = scroller.scrollTop;
  scroller.scrollTo({ top: before + delta, behavior: 'instant' });
  const after = element.getBoundingClientRect();
  const now = where.edge === 'top' ? after.top - top + beyond : after.bottom - bottom - beyond;
  // 12 for the ring's room on both sides, in any theme (the tokens are no business of the test).
  return {
    scrollers: scrollers.length,
    reached: Math.abs(now) < 0.5,
    tall: box.height > scroller.clientHeight - 12,
  };
}

/** What the focus ring check of the pending list found in one state, in one theme. */
interface RingRun {
  controls: number;
  /** Focused at an edge of a list that scrolls, flush or beyond it. */
  atTop: number;
  atBottom: number;
  problems: string[];
}

/** An element with the focus: whether it has it, shows a ring, and where the ring is cut. */
type Measured = Awaited<ReturnType<typeof measure>>;

const measure = async (handle: ElementHandle<HTMLElement>) => ({
  ...(await handle.evaluate((element) => ({
    focused: element === document.activeElement,
    visible: element.matches(':focus-visible'),
  }))),
  ...(await handle.evaluate(focusRing)),
});

/** Whether a ring is whole, or what is wrong with it; `lost` is the side that cannot be asked for. */
function ringProblem(ring: Measured, lost: string | undefined): string | undefined {
  if (!ring.focused) return 'did not take the focus';
  if (ring.visible && (ring.style === 'none' || ring.width === 0)) return 'no ring is drawn';
  const sides = ring.sides.filter((side) => side !== lost);
  return sides.length > 0
    ? `ring cut on ${sides.join(', ')} by ${ring.cut.join(', ')} (offset ${String(ring.offset)})`
    : undefined;
}

/** The page-side functions `focusAtEveryPlace` needs, put into the page once per run. */
interface RingTools {
  placeAt: typeof placeAt;
  focusRing: typeof focusRing;
}

/**
 * Puts `placeAt` and `focusRing` into the page (`window.__ocRing`), so that all the places of one
 * control are placed, focused and measured in one call into the page (issue #140). A control of the
 * card of 60 fields has up to eight places, and each took five calls.
 */
async function installRingTools(page: Page): Promise<void> {
  await page.evaluate(
    `window.__ocRing = { placeAt: ${placeAt.toString()}, focusRing: ${focusRing.toString()} };`,
  );
}

/** One place of a control: where the control got, and how its ring looks there. */
interface RingAt {
  where: Place | undefined;
  placed: ReturnType<typeof placeAt> | undefined;
  ring: Measured;
}

/**
 * Every place of one control, in the page: scrolls the control to the place, focuses it as a key
 * press does (as if tabbed into from elsewhere: a control that has the focus already is not
 * scrolled to), and measures its ring. The places are the top and the bottom edge, flush and 1px
 * beyond it, of every list that scrolls around the control; "at rest" when no list does.
 */
function focusAtEveryPlace(element: HTMLElement): RingAt[] {
  const tools = (window as unknown as { __ocRing: RingTools }).__ocRing;
  const probe = tools.placeAt(element, { scroller: 0, edge: 'top', beyond: false });
  const places: (Place | undefined)[] = [];
  if (probe.scrollers === 0) places.push(undefined);
  for (let scroller = 0; scroller < probe.scrollers; scroller++) {
    for (const edge of ['top', 'bottom'] as const) {
      for (const beyond of [false, true]) places.push({ scroller, edge, beyond });
    }
  }
  return places.map((where) => {
    const placed = where ? tools.placeAt(element, where) : undefined;
    (document.activeElement as HTMLElement | null)?.blur();
    element.focus();
    return {
      where,
      placed,
      ring: {
        focused: element === document.activeElement,
        visible: element.matches(':focus-visible'),
        ...tools.focusRing(element),
      },
    };
  });
}

/**
 * Every control of the pending area (buttons, fields, checkboxes, links, the lists that scroll,
 * which take the focus too), each focused at the top and at the bottom edge of every list that
 * scrolls around it, flush and 1px beyond the edge; and every card, focused as Focus Next does it
 * (`focusCard`: from the input box, card by card). The focus ring must be drawn whole, cut by none
 * of the ancestors that clip their overflow (WCAG 2.4.7, 2.4.11, issue #117). A control taller than
 * its list cannot show both ends of its ring: it shows its start, the bottom is not asked for. No
 * exception for any control; a disabled one (the fields of an open dismiss step, #135) takes no
 * focus and has no ring.
 */
async function focusRingsOfPending(page: Page, chat: Chat): Promise<RingRun> {
  const run: RingRun = { controls: 0, atTop: 0, atBottom: 0, problems: [] };
  const area = '[data-oc-id="chat.pending-area"]';
  const handles = (await page
    .locator(
      `${area} :is(button, input, textarea, select, a[href], [tabindex]):not([data-request], :disabled)`,
    )
    .elementHandles()) as ElementHandle<HTMLElement>[];
  const nameOf = (handle: ElementHandle<HTMLElement>) =>
    handle.evaluate((element) => {
      const text = (element.getAttribute('aria-label') ?? element.textContent ?? '').trim();
      return `${element.getAttribute('data-oc-id') ?? element.tagName.toLowerCase()} "${text.slice(0, 30)}"`;
    });
  // A key press first: the focus the script moves then counts as the keyboard's (:focus-visible).
  await page.keyboard.press('Shift');
  await installRingTools(page);
  for (const handle of handles) {
    if (!(await handle.isVisible())) continue;
    run.controls++;
    const name = await nameOf(handle);
    for (const { where, placed, ring } of await handle.evaluate(focusAtEveryPlace)) {
      if (placed?.reached && where) {
        if (where.edge === 'top') run.atTop++;
        else run.atBottom++;
      }
      // A control taller than its list shows its start: the ring's bottom is out of reach.
      const lost = placed?.tall ? 'bottom' : undefined;
      const problem = ringProblem(ring, lost);
      const at = where
        ? `${where.edge}${where.beyond ? ' beyond' : ' flush'} of list ${String(where.scroller)}`
        : 'at rest';
      if (problem) run.problems.push(`${name} ${at}: ${problem}`);
    }
  }
  // The cards, one after the other as Focus Next goes; a card taller than the list shows its top.
  const cards = (await page
    .locator(`${area} [data-request]`)
    .elementHandles()) as ElementHandle<HTMLElement>[];
  await page.locator('[data-oc-id="chat.input"]').focus();
  for (const [index, card] of cards.entries()) {
    await chat.send({ type: 'run', protocol: PROTOCOL, action: 'focusNext' });
    await settle(page);
    run.controls++;
    const tall = await card.evaluate((element) => {
      const list = element.parentElement;
      return list !== null && element.offsetHeight > list.clientHeight - 12;
    });
    const problem = ringProblem(await measure(card), tall ? 'bottom' : undefined);
    if (problem) run.problems.push(`card ${String(index + 1)} focused by Focus Next: ${problem}`);
  }
  return run;
}

test.describe('focus rings in the pending list (issue #117)', () => {
  const STATES: { label: string; pending: ViewPending[]; step?: CardStepOpen }[] = [
    ...MANY_PENDING,
    ...SHELL_PENDING,
    // The cards of subagents (#304); the state of 200 cards is left out: its fixture checks it.
    ...CHILD_REQUESTS.slice(0, -1),
    ...FOCUS_RING_STATES,
  ];
  for (const theme of THEMES.filter((each) => each.realContrast)) {
    for (const [index, state] of STATES.entries()) {
      test(`${state.label}, ${theme.name}`, async ({ page }) => {
        const chat = await openChat(page, theme);
        await chat.send(pendingMessage(state.pending, true));
        await settle(page);
        if (state.step) await openCardStep(page, state.step);
        const run = await focusRingsOfPending(page, chat);
        expect(run.problems, `${state.label} (${String(index)})`).toEqual([]);
        // 0: nothing waits, no list, no control. Otherwise controls were found, and where the list
        // scrolls a long way (30 cards, a card of 60 fields) every edge was reached.
        const cards = await page.locator('[data-oc-id="chat.pending-cards"]').count();
        if (state.pending.length === 0) {
          expect(cards, 'no list when nothing waits').toBe(0);
          expect(run.controls).toBe(0);
        } else {
          expect(run.controls, 'controls found').toBeGreaterThan(0);
          if (state.pending.length >= 30 || state.label.includes('60 fields')) {
            const scrolls = await page
              .locator('[data-oc-id="chat.pending-cards"]')
              .evaluate((list) => list.scrollHeight > list.clientHeight);
            expect(scrolls, 'the list scrolls').toBe(true);
            expect(run.atTop, 'controls reached at the top edge').toBeGreaterThan(0);
            expect(run.atBottom, 'controls reached at the bottom edge').toBeGreaterThan(0);
          }
        }
        await expectClean(chat);
      });
    }
    // A short window: the area scrolls too, around the list that scrolls (nested lists).
    test(`a short window, a draft of 10 lines: the area and the list scroll, ${theme.name}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 800, height: 350 });
      const chat = await openChat(page, theme);
      await chat.send(pendingMessage(SQUEEZED, true));
      const draft = Array.from({ length: 10 }, (_, line) => `Line ${String(line + 1)}`).join('\n');
      await page.locator('[data-oc-id="chat.input"]').fill(draft);
      await settle(page);
      const run = await focusRingsOfPending(page, chat);
      expect(run.problems).toEqual([]);
      expect(run.controls, 'controls found').toBeGreaterThan(0);
      expect(run.atTop, 'controls reached at the top edge').toBeGreaterThan(0);
      expect(run.atBottom, 'controls reached at the bottom edge').toBeGreaterThan(0);
      await expectClean(chat);
    });
  }
});

// SPEC-CHAT-02 AC-1: in a long history, scrolling moves the history only; the header at the top and
// the input box at the bottom stay where they are, in view, and the page itself never scrolls.
// 0, 1, 3 and 200 messages (a history that does not fill the window, and one 100 questions long).
test.describe('the header and the input box stay in view in a long history (SPEC-CHAT-02 AC-1)', () => {
  const conversation = (count: number): ViewMessage[] =>
    Array.from({ length: count }, (_, index): ViewMessage => {
      const turn = String(Math.floor(index / 2) + 1);
      return index % 2 === 0
        ? {
            id: `msg_${String(index)}`,
            role: 'user',
            text: `Question ${turn}: what does step ${String(index)} do?`,
          }
        : {
            id: `msg_${String(index)}`,
            role: 'assistant',
            parts: [
              {
                kind: 'text',
                text: `Answer ${turn}: it reads the file and runs the tests.`,
                state: 'done',
              },
            ],
          };
    });
  const area = (page: Page, id: string) =>
    page.locator(`[data-oc-id="${id}"]`).first().boundingBox();
  /** How many elements with this text are inside the visible part of the history. */
  const shownInHistory = (page: Page, text: string): Promise<number> =>
    page.getByText(text).evaluateAll((elements) => {
      const box = document.querySelector('[data-oc-id="chat.history"]')?.getBoundingClientRect();
      return elements.filter((element) => {
        const rect = element.getBoundingClientRect();
        return box !== undefined && rect.bottom > box.top && rect.top < box.bottom;
      }).length;
    });

  for (const count of [0, 1, 3, 200]) {
    test(`${String(count)} messages: the header and the input box do not move while the history scrolls`, async ({
      page,
    }) => {
      const chat = await openChat(page, DARK_MODERN);
      await chat.send(init({ messages: conversation(count) }));
      await settle(page);
      const history = page.locator('[data-oc-id="chat.history"]');
      const viewport = page.viewportSize();
      if (!viewport) throw new Error('no viewport');
      const header = await area(page, 'chat.header');
      const input = await area(page, 'chat.input-area');
      expect(header, 'the header is drawn').not.toBeNull();
      expect(input, 'the input box is drawn').not.toBeNull();
      if (!header || !input) return;

      /** Both areas are where they were, whole inside the window, and the page did not scroll. */
      const expectInView = async (where: string) => {
        const nowHeader = await area(page, 'chat.header');
        const nowInput = await area(page, 'chat.input-area');
        expect(nowHeader, `the header, ${where}`).toEqual(header);
        expect(nowInput, `the input box, ${where}`).toEqual(input);
        expect(header.y, `the header starts at the top, ${where}`).toBeGreaterThanOrEqual(0);
        expect(
          input.y + input.height,
          `the input box ends in the window, ${where}`,
        ).toBeLessThanOrEqual(viewport.height);
        expect(
          await page.evaluate(() => ({
            x: window.scrollX,
            y: window.scrollY,
            root: document.scrollingElement?.scrollTop ?? 0,
          })),
          `the page itself does not scroll, ${where}`,
        ).toEqual({ x: 0, y: 0, root: 0 });
        await expect(page.getByRole('textbox', { name: 'Ask OpenCode' })).toBeInViewport({
          ratio: 1,
        });
      };

      await expectInView('at the end');
      if (count === 0) {
        // An empty history says so and fills nothing: it does not overflow either.
        expect(
          await history.evaluate((element) => element.scrollHeight > element.clientHeight),
        ).toBe(false);
        await expectClean(chat);
        return;
      }
      const overflows = await history.evaluate(
        (element) => element.scrollHeight > element.clientHeight,
      );
      expect(
        overflows,
        `a history of ${String(count)} messages ${count === 200 ? 'overflows' : 'fits'}`,
      ).toBe(count === 200);
      const scrollTo = (position: 'top' | 'middle' | 'end') =>
        history.evaluate((element, where) => {
          const max = element.scrollHeight - element.clientHeight;
          element.scrollTop = where === 'top' ? 0 : where === 'middle' ? max / 2 : max;
        }, position);
      // To the first message, the middle, back to the end; then the wheel up and down.
      await scrollTo('top');
      await settle(page);
      await expectInView('at the first message');
      expect(await shownInHistory(page, 'Question 1: what does step 0 do?')).toBe(1);
      if (count === 200) {
        await scrollTo('middle');
        await settle(page);
        await expectInView('in the middle');
        expect(await shownInHistory(page, 'Question 1: what does step 0 do?')).toBe(0);
        expect(await shownInHistory(page, 'Answer 100:')).toBe(0);
      }
      await scrollTo('end');
      await settle(page);
      await expectInView('at the last message');
      const last =
        count % 2 === 1 ? `Question ${String((count + 1) / 2)}:` : `Answer ${String(count / 2)}:`;
      expect(await shownInHistory(page, last)).toBe(1);
      await history.hover();
      for (let step = 1; step <= 5; step++) {
        await page.mouse.wheel(0, step % 2 === 0 ? 400 : -400);
        await expectInView(`${String(step)} wheel steps`);
      }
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
  // SPEC-CHAT-11 AC-1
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
