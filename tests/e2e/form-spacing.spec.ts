// SPEC-CHAT-17, SPEC-PERM-05, issue #130: a form card keeps one empty line between its questions
// and before its action row, whatever the number of questions (1, 3, 30, 60) and the length of a
// description; the answered questions of a `question` call in the history keep one line between
// them. The options inside one question stay tight. Measured on the laid out page: the gap between
// two boxes is at least one line of the card's text.
import { expect, test, type Page } from '@playwright/test';
import { type ViewFormField, type ViewPending } from '../../src/chat/protocol';
import { FIXTURES, FORM, pendingMessage } from './fixtures';
import { openChat } from './harness';
import { DARK_MODERN } from './themes';

/** A field of every kind in turn, so each type sits next to each other type. */
const fieldOf = (index: number, description?: string): ViewFormField => {
  const key = `f${String(index)}`;
  const title = `Field ${String(index + 1)}`;
  switch (index % 6) {
    case 0:
      return { type: 'string', key, title, description, placeholder: 'text' };
    case 1:
      return { type: 'integer', key, title, description };
    case 2:
      return { type: 'boolean', key, title, description: description ?? 'Yes or no' };
    case 3:
      return {
        type: 'string',
        key,
        title,
        description,
        options: [
          { value: 'a', label: 'Option A', description: 'The first' },
          { value: 'b', label: 'Option B' },
        ],
        custom: true,
      };
    case 4:
      return {
        type: 'multiselect',
        key,
        title,
        description,
        options: [
          { value: 'a', label: 'Choice A' },
          { value: 'b', label: 'Choice B' },
        ],
      };
    default:
      return {
        type: 'external',
        key,
        title,
        description: description ?? 'Done elsewhere.',
        url: 'https://example.com/done',
      };
  }
};

const formOf = (n: number, description?: string): ViewPending => ({
  id: 'frm_spacing',
  kind: 'question',
  text: 'Spacing',
  fields: Array.from({ length: n }, (_, index) => fieldOf(index, description)),
});

/** The gaps in px (the layout is fractional: 1px less is allowed) and the card's line height. */
interface Gaps {
  line: number;
  fields: number;
  betweenFields: number[];
  beforeActions: number;
}

async function formGaps(page: Page): Promise<Gaps> {
  return page.evaluate((): Gaps => {
    const card = document.querySelector<HTMLElement>('[data-oc-id="chat.form-card"]');
    const fields = card?.querySelector<HTMLElement>('[data-oc-id="chat.form-fields"]');
    const actions = card?.querySelector<HTMLElement>('[data-oc-id="chat.form-actions"]');
    if (!card || !fields || !actions) throw new Error('no form card');
    const boxes = [...fields.children].map((child) => child.getBoundingClientRect());
    const style = getComputedStyle(fields);
    const line =
      style.lineHeight === 'normal'
        ? 1.5 * parseFloat(style.fontSize)
        : parseFloat(style.lineHeight);
    return {
      line,
      fields: boxes.length,
      betweenFields: boxes.slice(1).map((box, index) => box.top - (boxes[index]?.bottom ?? 0)),
      beforeActions: actions.getBoundingClientRect().top - (boxes.at(-1)?.bottom ?? 0),
    };
  });
}

test.describe('the spacing of a form card (#130)', () => {
  for (const { label, form } of [
    { label: '1 field', form: formOf(1) },
    { label: '3 fields', form: formOf(3) },
    { label: '30 fields', form: formOf(30) },
    { label: '60 fields', form: formOf(60) },
    { label: 'a very long description', form: formOf(3, 'A very long description. '.repeat(120)) },
    { label: 'the form of every type with long texts', form: FORM },
  ]) {
    test(`${label}: one empty line between the questions and before the actions`, async ({
      page,
    }) => {
      const chat = await openChat(page, DARK_MODERN);
      await chat.send(pendingMessage([form], true));
      await page.locator('[data-oc-id="chat.form-card"]').waitFor();
      const gaps = await formGaps(page);
      expect(gaps.fields).toBeGreaterThanOrEqual(1);
      for (const gap of gaps.betweenFields) expect(gap).toBeGreaterThanOrEqual(gaps.line - 1);
      expect(gaps.beforeActions).toBeGreaterThanOrEqual(gaps.line - 1);
    });
  }

  test('the options of one question stay tight', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(pendingMessage([formOf(6)], true));
    const gap = await page.evaluate(() => {
      const options = [
        ...document.querySelectorAll<HTMLElement>(
          '[data-oc-id="chat.form-choices"] [data-oc-id="chat.form-option"]',
        ),
      ];
      const first = options[0]?.getBoundingClientRect();
      const second = options[1]?.getBoundingClientRect();
      const line = parseFloat(getComputedStyle(options[0] as HTMLElement).lineHeight);
      return first && second ? { gap: second.top - first.bottom, line } : undefined;
    });
    expect(gap).toBeDefined();
    expect(gap?.gap ?? 0).toBeLessThan(gap?.line ?? 0);
  });

  test('the answered questions of a question call: one empty line between them', async ({
    page,
  }) => {
    const first = FIXTURES.find((fixture) => fixture.name === 'forms')?.steps[0]?.message;
    if (!first) throw new Error('no forms fixture');
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(first);
    const list = page.locator('[data-oc-id="chat.question-list"]');
    await list.waitFor();
    const gap = await list.evaluate((element) => {
      const boxes = [...element.children].map((child) => child.getBoundingClientRect());
      const style = getComputedStyle(element);
      return {
        count: boxes.length,
        line: parseFloat(style.lineHeight),
        gaps: boxes.slice(1).map((box, index) => box.top - (boxes[index]?.bottom ?? 0)),
      };
    });
    expect(gap.count).toBeGreaterThanOrEqual(2);
    for (const between of gap.gaps) expect(between).toBeGreaterThanOrEqual(gap.line - 1);
  });
});
