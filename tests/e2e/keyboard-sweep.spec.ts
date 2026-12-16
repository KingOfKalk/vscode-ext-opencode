// SPEC-PLAT-02, SPEC-PLAT-03, NFR-UX-01.1 and .2, issue #429: the keyboard sweep over every state
// of every E2E fixture (tests/e2e/fixtures.ts) in the real chat page. In each state: every control
// the Tab key reaches has an accessible name (role and name of the accessible tree), no element has
// a `tabindex` above 0, and the Tab key walks through all of them and leaves the last one: the
// page holds the focus nowhere (no focus trap) and skips no control.
import { expect, test, type Page } from '@playwright/test';
import { FIXTURES } from './fixtures';
import { openChat } from './harness';
import { DARK_MODERN } from './themes';
import { focusables, keepHistory, nameOfMarked, walk } from './keyboard';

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

/** How many elements of one kind (`data-oc-id` and tag) get their name looked at: 1,000 rows are alike. */
const NAMES_PER_KIND = 3;

/** A list that is open: a picker's, the completion popup, a menu or a dialog. */
const OPEN_LIST = '[role="listbox"], [role="menu"], [role="dialog"]';

/** The elements with a `tabindex` above 0, which put the Tab order out of the visual order. */
async function positiveTabindex(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('[tabindex]')]
      .filter((element) => Number(element.getAttribute('tabindex')) > 0)
      .map((element) => element.getAttribute('data-oc-id') ?? element.tagName.toLowerCase()),
  );
}

for (const fixture of FIXTURES) {
  test(`keyboard sweep: ${fixture.name}`, async ({ page }) => {
    test.setTimeout(180_000);
    const chat = await openChat(page, DARK_MODERN, fixture.bundle);
    for (const step of fixture.steps) {
      await test.step(step.label, async () => {
        if (step.message) await chat.send(step.message);
        await step.act?.(page);
        await settle(page);
        await step.shows?.(page);
        expect(await positiveTabindex(page), 'elements with a tabindex above 0').toEqual([]);
        // A button waits 0.75 s after its card changed (#135) and is drawn again then: look at the
        // controls when they stand still.
        await page.waitForFunction(
          () => document.querySelector('[data-oc-state="settling"]') === null,
          undefined,
          { timeout: 5000 },
        );
        const stops = await focusables(page);
        // Every kind of control has a name: the first few of a kind are looked at.
        const unnamed: string[] = [];
        const counts = new Map<string, number>();
        for (const stop of stops) {
          const kind = `${stop.id}/${stop.tag}`;
          const count = counts.get(kind) ?? 0;
          counts.set(kind, count + 1);
          if (count >= NAMES_PER_KIND) continue;
          const { role, name, snapshot } = await nameOfMarked(page, stop.index);
          if (name === '') {
            unnamed.push(`${stop.id} (${stop.tag}, role ${role || 'none'}, snapshot ${snapshot})`);
          }
        }
        expect(unnamed, 'Tab stops without an accessible name').toEqual([]);
        // The walk moves the focus and scrolls the history: it runs in the last state only, so that
        // the steps after it find the state they were written for.
        // An open list closes when Tab leaves it (the picker's own keys, tested in the walkthrough):
        // the walk would end the state the step shows, so it skips a state with a list open.
        if (step !== fixture.steps[fixture.steps.length - 1]) return;
        if (await page.locator(OPEN_LIST).count()) return;
        // The Tab key walks through every control and leaves the last one.
        const walked = await keepHistory(page, () => walk(page, stops));
        const went = walked.trail.join(', ');
        expect(
          walked.missed.map((index) => `${stops[index]?.id ?? ''} #${String(index)}`),
          `Tab stops the Tab key never reached (a focus trap, or a control out of the order); it went through: ${went}`,
        ).toEqual([]);
        expect(walked.closed, `the Tab key leaves the last control; it went through: ${went}`).toBe(
          true,
        );
      });
    }
    expect(chat.errors, 'console errors').toEqual([]);
  });
}
