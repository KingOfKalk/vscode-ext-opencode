// What the keyboard tests of the chat editor share (SPEC-PLAT-02, SPEC-PLAT-03, NFR-UX-01.1): where
// the focus is and whether it shows, the Tab walk, the focusable elements of a page, and the host
// that carries out a command of the page. Test code only.
import { expect, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import type { Chat } from './harness';

/** Where the focus is and how it looks. */
export interface Stop {
  /** The `data-oc-id` of the element, else its tag. */
  id: string;
  /** The focus is on the page itself (the body or the root element): it is lost. */
  lost: boolean;
  /** The element matches `:focus-visible`. */
  focusVisible: boolean;
  /** An outline is drawn: on the element, or on the box round a text field. */
  ring: boolean;
  /** The role and name of the accessible tree (`ariaSnapshot`). */
  role: string;
  name: string;
}

/** The focused element, read in the page. */
async function readFocus(page: Page) {
  return page.evaluate(() => {
    const element = document.activeElement;
    if (!element || element === document.body || element === document.documentElement) {
      return { lost: true as const };
    }
    const drawn = (target: Element) => {
      const style = getComputedStyle(target);
      return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
    };
    // A text field draws no outline of its own: the box it sits in does, while it has the focus.
    const field = element.matches('textarea, input[type="text"], input:not([type])');
    const ring = drawn(element) || (field && drawn(element.closest('.oc-input-box') ?? element));
    return {
      lost: false as const,
      id: element.getAttribute('data-oc-id') ?? element.tagName.toLowerCase(),
      focusVisible: element.matches(':focus-visible'),
      ring,
    };
  });
}

/**
 * The role and the accessible name of an element, as Playwright computes them. The aria snapshot
 * leaves a very long name out of its first line (the todo line with a 1,500-character item): then
 * the name is looked up on its own, and an element that has one gets "(long name)".
 */
async function describeElement(
  target: Locator,
): Promise<{ role: string; name: string; snapshot: string }> {
  const snapshot = await target.ariaSnapshot({ timeout: 5000 }).catch(() => '');
  const first = snapshot.split('\n')[0] ?? '';
  const parsed = parseSnapshot(snapshot);
  if (parsed.name !== '') return { ...parsed, snapshot: first };
  const named = await expect(target)
    .toHaveAccessibleName(/\S/, { timeout: 1500 })
    .then(
      () => true,
      () => false,
    );
  return { ...parsed, name: named ? '(long name)' : '', snapshot: first };
}

/** The role and the accessible name of the focused element. */
async function readName(page: Page): Promise<{ role: string; name: string }> {
  const { role, name } = await describeElement(page.locator(':focus').first());
  return { role, name };
}

/** Where the focus is now. */
export async function stopAt(page: Page): Promise<Stop> {
  const found = await readFocus(page);
  if (found.lost) {
    return { id: 'body', lost: true, focusVisible: false, ring: false, role: '', name: '' };
  }
  return { ...found, ...(await readName(page)) };
}

/** What is wrong with a stop of the focus: empty when it is as it should be. */
export function problems(stop: Stop): string[] {
  if (stop.lost) return ['the focus is on the page, not on a control'];
  const found: string[] = [];
  if (!stop.focusVisible) found.push(`${stop.id}: no :focus-visible`);
  if (!stop.ring) found.push(`${stop.id}: no outline drawn`);
  if (stop.name === '') found.push(`${stop.id}: no accessible name (role ${stop.role})`);
  return found;
}

/** The focus is on a control, which shows it: what every step of a keyboard walk ends with. */
export async function expectFocusShown(page: Page, what: string): Promise<Stop> {
  const stop = await stopAt(page);
  expect(problems(stop), `${what}: where the focus is`).toEqual([]);
  return stop;
}

/** The focus is on `target`, and shows it. */
export async function expectFocusOn(page: Page, target: Locator, what: string): Promise<void> {
  await expect(target, `${what}: the focus`).toBeFocused();
  await expectFocusShown(page, what);
}

/**
 * Presses Tab (Shift+Tab with `back`) until `target` has the focus; every stop on the way must
 * show the focus and have a name, and the walk may pass the end of the page once (the body has the
 * focus there, then the first control again). Returns the ids of the stops.
 */
export async function tabTo(
  page: Page,
  target: Locator,
  { back = false, limit = 150 }: { back?: boolean; limit?: number } = {},
): Promise<string[]> {
  const ids: string[] = [];
  let wraps = 0;
  for (let press = 0; press <= limit; press++) {
    const here = await stopAt(page);
    if (here.lost) {
      wraps++;
      expect(
        wraps,
        `Tab to ${String(target)}: passed the page's end twice (${ids.join(', ')})`,
      ).toBe(1);
    } else {
      expect(problems(here), `Tab stop ${String(press)} (${ids.join(', ')})`).toEqual([]);
      ids.push(here.id);
      if (
        await target.evaluate((element) => element === document.activeElement).catch(() => false)
      ) {
        return ids;
      }
    }
    await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
  }
  throw new Error(
    `Tab did not reach ${String(target)} in ${String(limit)} presses: ${ids.join(', ')}`,
  );
}

/** The package.json of the extension: its keybindings. */
const PACKAGE = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
  contributes: { keybindings: { command: string; key: string; mac?: string }[] };
};

/** The key of a default keybinding on Linux and Windows, as Playwright names it. */
export function keyOf(command: string): string {
  const binding = PACKAGE.contributes.keybindings.find((entry) => entry.command === command);
  if (!binding) throw new Error(`no keybinding of ${command}`);
  return binding.key
    .split('+')
    .map((part) =>
      part === 'ctrl'
        ? 'Control'
        : part.length === 1
          ? part
          : part[0]?.toUpperCase() + part.slice(1),
    )
    .join('+');
}

/** What VS Code sends back for a command of the page that the page carries out itself. */
const ECHOED = new Set([
  'toggleBlock',
  'toggleDiagramSource',
  'toggleWhole',
  'showChanges',
  'showAll',
  'toggleTodo',
  'jumpToLatest',
]);

/**
 * VS Code's side of the buttons: for each command the page posted since `from`, it runs the
 * command and, where the page carries the action out itself, answers with `run`. Returns how many
 * messages the page has posted by now.
 */
export async function hostRuns(chat: Chat, from: number): Promise<number> {
  const posted = await chat.posted();
  for (const message of posted.slice(from)) {
    const { type, command, block } = message as { type?: string; command?: string; block?: string };
    if (type !== 'command') continue;
    const action = Object.values(WEBVIEW_ACTIONS).find((entry) => entry.command === command);
    const run = action && 'run' in action ? action.run : undefined;
    if (run !== undefined && ECHOED.has(run)) {
      await chat.send({
        type: 'run',
        protocol: PROTOCOL,
        action: run,
        ...(block === undefined ? {} : { block }),
      });
    }
  }
  return posted.length;
}

/** The commands the page posted since `from`. */
export async function commandsSince(chat: Chat, from: number): Promise<Record<string, unknown>[]> {
  return (await chat.posted()).slice(from).filter((message): message is Record<string, unknown> => {
    return (message as { type?: unknown }).type === 'command';
  });
}

/** An element the keyboard can reach, as the sweep sees it. */
export interface Focusable {
  /** Marks the element for the time of the sweep. */
  index: number;
  id: string;
  tag: string;
  tabindex: number;
}

/** The marker of the sweep on an element. */
const MARK = 'data-e2e-sweep';

/**
 * The elements the Tab key can reach: focusable, not disabled, shown, not inert; each gets a mark.
 * A radio button counts only when it is the one the Tab key stops at in its group.
 */
export async function focusables(page: Page): Promise<Focusable[]> {
  return page.evaluate((mark) => {
    const SELECTOR =
      'a[href], area[href], button, input:not([type="hidden"]), select, textarea, summary, [contenteditable]:not([contenteditable="false"]), [tabindex]';
    // A mark left on an element the page reused for another one would match twice.
    for (const old of document.querySelectorAll(`[${mark}]`)) old.removeAttribute(mark);
    const found: { index: number; id: string; tag: string; tabindex: number }[] = [];
    for (const element of document.querySelectorAll<HTMLElement>(SELECTOR)) {
      element.removeAttribute(mark);
      if (element.matches(':disabled')) continue;
      if (element.tabIndex < 0) continue;
      if (element.closest('[inert]')) continue;
      if (!element.checkVisibility({ visibilityProperty: true })) continue;
      if (element instanceof HTMLInputElement && element.type === 'radio') {
        const group = [
          ...document.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
        ].filter((radio) => radio.name === element.name && radio.form === element.form);
        const stop = group.find((radio) => radio.checked) ?? group[0];
        if (stop !== element) continue;
      }
      const index = found.length;
      element.setAttribute(mark, String(index));
      found.push({
        index,
        id: element.getAttribute('data-oc-id') ?? element.tagName.toLowerCase(),
        tag: element.tagName.toLowerCase(),
        tabindex: Number(element.getAttribute('tabindex') ?? 0),
      });
    }
    return found;
  }, MARK);
}

/**
 * Takes the focus off every element and sets the starting point of the next Tab press to the top
 * of the page: a marker that nothing else focuses, first in the body, has the focus. `endWalk`
 * removes it.
 */
export async function resetFocus(page: Page, marker = false): Promise<void> {
  await page.evaluate((withMarker) => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.getSelection()?.removeAllRanges();
    window.scrollTo(0, 0);
    if (withMarker) {
      const start = document.createElement('span');
      start.id = 'e2e-walk-start';
      start.tabIndex = -1;
      document.body.prepend(start);
      start.focus();
    }
  }, marker);
}

/** Removes the marker of `resetFocus`. */
async function endWalk(page: Page): Promise<void> {
  await page.evaluate(() => {
    if (document.activeElement?.id === 'e2e-walk-start')
      (document.activeElement as HTMLElement).blur();
    document.getElementById('e2e-walk-start')?.remove();
  });
}

/** What a walk over the page's Tab stops found. */
export interface Walk {
  /** The Tab stops it passed, in order. */
  visited: number[];
  /** Elements that took the focus but are none of the stops (their ids). */
  strangers: string[];
  /** Every place the focus came to, in order: `BODY` where the page had it. */
  trail: string[];
  /** The Tab stops the page has but the walk never reached. */
  missed: number[];
  /** The walk left the last control: the body took the focus, or the first control again. */
  closed: boolean;
}

/**
 * Presses Tab from the top of the page until the focus leaves the last control (the body has it,
 * or the first control again), but at most `stops + 5` times: a page that traps the focus never
 * closes, and a control the walk skips is `missed`.
 */
export async function walk(page: Page, stops: Focusable[]): Promise<Walk> {
  await resetFocus(page, true);
  const visited: number[] = [];
  const strangers: string[] = [];
  const trail: string[] = [];
  let closed = false;
  // A virtualized history draws more controls as the walk scrolls it: room for as many again.
  for (let press = 0; press < 2 * stops.length + 20; press++) {
    // The page re-renders after a scroll (the history follows, "Jump to latest" goes away) before the
    // next key: a person is slower than a frame.
    await settlePage(page);
    await page.keyboard.press('Tab');
    const here = await page.evaluate((mark) => {
      const element = document.activeElement;
      if (!element || element === document.body || element === document.documentElement) {
        return { lost: true as const };
      }
      const marked = element.getAttribute(mark);
      return {
        lost: false as const,
        index: marked === null ? -1 : Number(marked),
        id: element.getAttribute('data-oc-id') ?? element.tagName.toLowerCase(),
      };
    }, MARK);
    // Past the last control: the body has the focus (not before the first Tab stop), or the first
    // control again.
    trail.push(here.lost ? 'BODY' : here.id);
    if (visited.length > 0 && (here.lost || here.index === visited[0])) {
      closed = true;
      break;
    }
    if (here.lost) continue;
    if (here.index < 0) strangers.push(here.id);
    else visited.push(here.index);
  }
  await endWalk(page);
  // A control the walk itself took away (an open list closes when Tab leaves it, as it should) is
  // no stop the walk missed.
  const present = await page.evaluate((mark) => {
    return [...document.querySelectorAll<HTMLElement>(`[${mark}]`)]
      .filter((element) => element.checkVisibility({ visibilityProperty: true }))
      .map((element) => Number(element.getAttribute(mark)));
  }, MARK);
  const here = new Set(present);
  const seen = new Set(visited);
  return {
    visited,
    strangers,
    trail,
    missed: stops.map((stop) => stop.index).filter((index) => !seen.has(index) && here.has(index)),
    closed,
  };
}

/** How the history is scrolled: where it is and whether it follows the end (issue #140). */
interface HistoryView {
  shown: boolean;
  following: boolean;
  fromBottom: number;
}

const JUMP = '[data-oc-id="chat.jump-to-latest"]';

/**
 * Runs `act`, which moves the focus and so scrolls the page (Tab brings a control into view), and
 * puts the history back as it was: as it followed the end, it follows again; as it was scrolled up,
 * it is scrolled back to its distance from the end. The focus is taken off the page again.
 */
export async function keepHistory<T>(page: Page, act: () => Promise<T>): Promise<T> {
  const history = page.locator('[data-oc-id="chat.history"]');
  const view: HistoryView =
    (await history.count()) === 0
      ? { shown: false, following: true, fromBottom: 0 }
      : {
          shown: true,
          following: (await page.locator(JUMP).count()) === 0,
          fromBottom: await history.evaluate(
            (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
          ),
        };
  const result = await act();
  await resetFocus(page);
  if (view.shown) {
    if (view.following) {
      // The scroll the walk made is read by the page a frame later: settle, scroll to the end, and
      // let Jump to latest, if it shows up, bring the page back.
      await settlePage(page);
      await history.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await settlePage(page);
      await page
        .locator(JUMP)
        .evaluateAll((buttons) => buttons.forEach((button) => (button as HTMLElement).click()));
      await expect(page.locator(JUMP), 'Jump to latest after the history is restored').toHaveCount(
        0,
      );
    } else {
      await history.evaluate((element, distance) => {
        const top = element.scrollHeight - element.clientHeight - distance;
        if (Math.abs(element.scrollTop - top) > 1) element.scrollTop = top;
      }, view.fromBottom);
    }
  }
  return result;
}

/**
 * The role and the name of the first node of an aria snapshot: `- button "Send"`, and
 * `- 'textbox "Enter to send: ..."'` where YAML quotes the line (its `''` is one `'`).
 */
export function parseSnapshot(snapshot: string): { role: string; name: string } {
  const first = snapshot.split('\n')[0] ?? '';
  const quoted = /^- '(.*)'(?::.*)?$/.exec(first);
  const line = quoted ? (quoted[1] ?? '').replace(/''/g, "'") : first.replace(/^- /, '');
  const match = /^(\S+?)(?: "((?:[^"\\]|\\.)*)")?(?:[ :[]|$)/.exec(line);
  return { role: match?.[1] ?? '', name: (match?.[2] ?? '').replace(/\\"/g, '"') };
}

/** Two frames: the app renders after a scroll or a message, and the history lays out after that. */
export const settlePage = (page: Page): Promise<void> =>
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

/**
 * The newest message of `type` the page posted (`diffQuery`, `changesQuery`): the host answers a
 * query by the number it came with. Waits until there is one.
 */
export async function latestQuery(chat: Chat, type: string): Promise<{ seq: number }> {
  await expect
    .poll(async () =>
      (await chat.posted()).some((message) => (message as { type?: string }).type === type),
    )
    .toBe(true);
  const found = (await chat.posted()).filter(
    (message) => (message as { type?: string }).type === type,
  );
  return found.at(-1) as { seq: number };
}

/** The role and accessible name of a marked element (`focusables`). */
export const nameOfMarked = (page: Page, index: number) =>
  describeElement(page.locator(`[${MARK}="${String(index)}"]`));
