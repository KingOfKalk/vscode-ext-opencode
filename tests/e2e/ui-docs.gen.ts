// `npm run docs:ui` (issue #110): the labelled screenshots of docs/ui/, from the E2E harness.
//
// Every image shows one state of the chat editor page in Dark Modern (`IMAGES`, ui-docs-images.ts).
// The page is the real one; this script only plays host messages into it, takes a screenshot of one
// element of it and draws on a second page, never on the chat page, so nothing of the overlay can
// reach the product: a box round every element with a `data-oc-id` and a label with its ID, in a
// column next to the picture and joined to the box by a leader line. `chat.code-token` gets no
// box: there is one per word of code. docs/ui/manifest.json lists the IDs each image shows and
// the state it was taken in; CI regenerates it and compares (scripts/check-ui-docs.mjs, no
// pixels). Output goes to docs/ui/, or to `$UI_DOCS_OUT`.
import { expect, test, type Browser, type Page } from '@playwright/test';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openChat } from './harness';
import { DARK_MODERN } from './themes';
import { type Shot, IMAGES } from './ui-docs-images';
import {
  type Found,
  groupFound,
  LABEL_HEIGHT,
  placeLabels,
  type Rect,
  shortId,
} from './ui-docs-layout';

const OUT = process.env.UI_DOCS_OUT ?? join(__dirname, '..', '..', 'docs', 'ui');
/** The largest an image may be, in bytes (checked again by scripts/check-ui-docs.mjs). */
/** A comma-separated list of image names: draws only those, to try one (the manifest is then partial). */
const ONLY = process.env.UI_DOCS_ONLY?.split(',');
const MAX_BYTES = 150 * 1024;
/** No label and no box for these: one per word of code. */
const SKIPPED = new Set(['chat.code-token']);
/** The colour of a box and its line by depth: a parent and its children never share one. */
const COLOURS = ['#ff6b6b', '#ffb454', '#7ee787', '#56d4f5', '#c792ff', '#ff7eb6'];
const FONT = '12px ui-monospace, monospace';
/** Between the picture and the labels, and round the whole. */
const LEAD = 28;
const PAD = 14;

/**
 * Two frames: the app renders after a message, and the history lays out after that. Then no
 * "Allow for this session" is still settling (#86): the screenshots show it as it is clicked.
 */
const settle = async (page: Page) => {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
  );
  await page.waitForFunction(() => document.querySelector('[data-oc-state="settling"]') === null);
};

/** What the page says about the elements in `scope`. */
interface Seen {
  clip: Rect;
  found: Found[];
}

/** Every element with an ID in the scope: its visible box, its ancestors, whether it has a box. */
function collect(
  page: Page,
  args: { scope: string; only: string[] | undefined; skipped: string[] },
): Promise<Seen> {
  return page.evaluate(({ scope, only, skipped }) => {
    const root = document.querySelector(`[data-oc-id="${scope}"]`);
    if (!root) throw new Error(`no element ${scope} in the page`);
    const rootBox = root.getBoundingClientRect();
    const clip = {
      x: Math.floor(rootBox.left),
      y: Math.floor(rootBox.top),
      w: Math.ceil(rootBox.right) - Math.floor(rootBox.left),
      h: Math.ceil(rootBox.bottom) - Math.floor(rootBox.top),
    };
    const wanted = (el: Element) => {
      const id = el.getAttribute('data-oc-id');
      return id !== null && !skipped.includes(id) && (only === undefined || only.includes(id));
    };
    const elements = [root, ...root.querySelectorAll('[data-oc-id]')].filter(wanted);
    /** The part of the element's box that shows: every ancestor that clips cuts it. */
    const visible = (el: Element) => {
      const own = el.getBoundingClientRect();
      let [x0, y0, x1, y1] = [own.left, own.top, own.right, own.bottom];
      x0 = Math.max(x0, clip.x);
      y0 = Math.max(y0, clip.y);
      x1 = Math.min(x1, clip.x + clip.w);
      y1 = Math.min(y1, clip.y + clip.h);
      for (let up = el.parentElement; up && up !== root.parentElement; up = up.parentElement) {
        const style = getComputedStyle(up);
        const box = up.getBoundingClientRect();
        if (style.overflowX !== 'visible') {
          x0 = Math.max(x0, box.left);
          x1 = Math.min(x1, box.right);
        }
        if (style.overflowY !== 'visible') {
          y0 = Math.max(y0, box.top);
          y1 = Math.min(y1, box.bottom);
        }
      }
      return { x: x0 - clip.x, y: y0 - clip.y, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
    };
    const boxes = new Map<Element, { x: number; y: number; w: number; h: number }>();
    for (const el of elements) boxes.set(el, visible(el));
    return {
      clip,
      found: elements.map((el) => {
        const rect = boxes.get(el) ?? { x: 0, y: 0, w: 0, h: 0 };
        const ancestors: string[] = [];
        let twins = 0;
        for (let up = el.parentElement; up && up !== root.parentElement; up = up.parentElement) {
          if (!wanted(up)) continue;
          ancestors.unshift(up.getAttribute('data-oc-id') ?? '');
          const box = boxes.get(up);
          if (
            box &&
            Math.abs(box.x - rect.x) < 1.5 &&
            Math.abs(box.y - rect.y) < 1.5 &&
            Math.abs(box.w - rect.w) < 1.5 &&
            Math.abs(box.h - rect.h) < 1.5
          ) {
            twins++;
          }
        }
        const state = el.getAttribute('data-oc-state');
        return {
          id: el.getAttribute('data-oc-id') ?? '',
          ...(state === null ? {} : { state }),
          rect,
          // A box under 3 px both ways is no box: text for screen readers (1 × 1 px), or nothing.
          hidden: rect.w <= 0 || rect.h <= 0 || (rect.w < 3 && rect.h < 3),
          ancestors,
          twins,
        };
      }),
    };
  }, args);
}

/** The width of each text in the font of the labels. */
function measure(page: Page, texts: string[]): Promise<number[]> {
  return page.evaluate(
    ({ texts: list, font }) => {
      const context = document.createElement('canvas').getContext('2d');
      if (!context) throw new Error('no canvas');
      context.font = font;
      return list.map((text) => Math.ceil(context.measureText(text).width));
    },
    { texts, font: FONT },
  );
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The labelled picture, as the HTML of the page it is drawn on. */
async function compose(drawing: Page, shot: Buffer, seen: Seen): Promise<string> {
  const { clip, found } = seen;
  const { groups, hidden } = groupFound(found);
  const widths = (
    await measure(
      drawing,
      groups.map((group) => group.text),
    )
  ).map((width) => width + 12);
  const placed = placeLabels(groups, widths, clip.w);
  const side = (name: 'left' | 'right') =>
    Math.max(0, ...placed.filter((entry) => entry.side === name).map((entry) => entry.width));
  const left = PAD + (side('left') > 0 ? side('left') + LEAD : 0);
  const right = PAD + (side('right') > 0 ? side('right') + LEAD : 0);
  const labelsEnd = Math.max(0, ...placed.map((entry) => entry.y + LABEL_HEIGHT / 2));
  const stageHeight = Math.max(clip.h, labelsEnd) + 2 * PAD;
  const width = left + clip.w + right;
  const colour = (depth: number) => COLOURS[depth % COLOURS.length] ?? '#fff';

  const shapes: string[] = [];
  const labels: string[] = [];
  for (const group of groups) {
    if (group.first.rect.y >= clip.h) {
      throw new Error(`${group.text} starts below the end of the picture`);
    }
    for (const member of group.members) {
      if (member.rect.y >= clip.h) continue;
      // A box with the same outline as its parent is drawn inside it, so that both can be seen.
      const inset = member.twins * 2;
      const grow = (size: number) => Math.max(size, 3);
      const w = grow(member.rect.w) - 2 * inset;
      const h = Math.min(grow(member.rect.h), clip.h - member.rect.y) - 2 * inset;
      shapes.push(
        `<rect x="${String(left + member.rect.x + inset + 0.75)}" y="${String(PAD + member.rect.y + inset + 0.75)}" width="${String(Math.max(1, w - 1.5))}" height="${String(Math.max(1, h - 1.5))}" rx="2" fill="none" stroke="${colour(group.depth)}" stroke-width="1.5"/>`,
      );
    }
  }
  for (const entry of placed) {
    const { rect } = entry.group.first;
    const y = PAD + entry.y;
    const top = PAD + rect.y;
    const endY = Math.min(Math.max(y, top + 1), top + Math.max(rect.h, 3) - 1);
    const edge = entry.side === 'left' ? left : left + clip.w;
    const stub = entry.side === 'left' ? left - LEAD + 4 : left + clip.w + LEAD - 4;
    const endX = left + (entry.side === 'left' ? rect.x : rect.x + rect.w);
    const colourOfGroup = colour(entry.group.depth);
    shapes.push(
      `<polyline points="${String(stub)},${String(y)} ${String(edge)},${String(y)} ${String(endX)},${String(endY)}" fill="none" stroke="${colourOfGroup}" stroke-width="1"/>`,
      `<circle cx="${String(endX)}" cy="${String(endY)}" r="2.5" fill="${colourOfGroup}"/>`,
    );
    const x = entry.side === 'left' ? stub - entry.width : stub;
    labels.push(
      `<div class="label" style="left:${String(x)}px;top:${String(y - LABEL_HEIGHT / 2)}px;width:${String(entry.width)}px;border-color:${colourOfGroup}">${escapeHtml(entry.group.text)}</div>`,
    );
  }
  const legend =
    hidden.length > 0
      ? `<div class="legend"><span>No box in this picture (visually hidden, empty or off screen):</span>${hidden
          .map((id) => `<span class="label plain">${escapeHtml(shortId(id))}</span>`)
          .join('')}</div>`
      : '';
  return `<!doctype html><meta charset="utf-8"><style>
    body { margin: 0; background: #2b2b2b; width: ${String(width)}px; font: ${FONT}; color: #d4d4d4; }
    .stage { position: relative; width: ${String(width)}px; height: ${String(stageHeight)}px; }
    .stage img { position: absolute; left: ${String(left)}px; top: ${String(PAD)}px; outline: 1px solid #666; }
    .stage svg { position: absolute; left: 0; top: 0; }
    .label { position: absolute; box-sizing: border-box; height: ${String(LABEL_HEIGHT)}px; padding: 0 5px;
      line-height: ${String(LABEL_HEIGHT - 2)}px; background: #161616; color: #f2f2f2; border: 1px solid;
      border-radius: 3px; white-space: nowrap; text-align: left; }
    .legend { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; padding: 0 ${String(PAD)}px ${String(PAD)}px; }
    .legend .label { position: static; border-color: #777; }
  </style>
  <div id="frame"><div class="stage">
    <img src="data:image/png;base64,${shot.toString('base64')}" width="${String(clip.w)}" height="${String(clip.h)}" alt="">
    <svg width="${String(width)}" height="${String(stageHeight)}" xmlns="http://www.w3.org/2000/svg">${shapes.join('')}</svg>
    ${labels.join('')}
  </div>${legend}</div>`;
}

/** Plays the steps of a shot into a fresh chat page. */
async function playShot(browser: Browser, shot: Shot): Promise<Page> {
  const page = await browser.newPage({
    viewport: { width: shot.width ?? 800, height: shot.height ?? 1000 },
    locale: 'en',
    deviceScaleFactor: 1,
  });
  const chat = await openChat(page, DARK_MODERN, shot.bundle);
  for (const step of shot.steps) {
    if (step.message) await chat.send(step.message);
    await step.act?.(page);
    await settle(page);
  }
  if (shot.css) await page.addStyleTag({ content: shot.css });
  await expect(page.locator(`[data-oc-id="${shot.scope}"]`)).toBeVisible();
  // No animation in a picture: the running dot and the spinners stand still.
  await page.addStyleTag({
    content: '*, *::before, *::after { animation: none !important; transition: none !important; }',
  });
  await settle(page);
  // A picture must show the page as it is: no error, no policy violation.
  expect(await chat.violations(), 'content security policy violations').toEqual([]);
  expect(chat.errors, 'console errors').toEqual([]);
  return page;
}

test('the labelled screenshots of docs/ui', async ({ browser }) => {
  test.setTimeout(240_000);
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const manifest: Record<string, { state: string; ids: string[] }> = {};
  const drawing = await browser.newPage({ deviceScaleFactor: 1 });
  const tooBig: string[] = [];
  for (const shot of IMAGES.filter((shot) => ONLY === undefined || ONLY.includes(shot.name))) {
    const page = await playShot(browser, shot);
    const seen = await collect(page, {
      scope: shot.scope,
      only: shot.only,
      skipped: [...SKIPPED, ...(shot.skip ?? [])],
    });
    // The picture ends here; the boxes below it are counted in the labels, not drawn.
    if (shot.crop !== undefined) seen.clip.h = Math.min(seen.clip.h, shot.crop);
    const png = await page.screenshot({
      clip: { x: seen.clip.x, y: seen.clip.y, width: seen.clip.w, height: seen.clip.h },
    });
    await page.close();
    await drawing.setViewportSize({ width: 3000, height: 1000 });
    await drawing.setContent(await compose(drawing, png, seen));
    const file = join(OUT, `${shot.name}.png`);
    await drawing.locator('#frame').screenshot({ path: file });
    const size = statSync(file).size;
    if (size > MAX_BYTES) {
      tooBig.push(`${shot.name}.png is ${String(Math.round(size / 1024))} KB`);
    }
    manifest[`${shot.name}.png`] = {
      state: shot.state,
      ids: [...new Set(seen.found.map((item) => item.id))].sort(),
    };
  }
  await drawing.close();
  writeFileSync(
    join(OUT, 'manifest.json'),
    `${JSON.stringify({ theme: DARK_MODERN.name, images: manifest }, null, 2)}\n`,
  );
  // Only the committed images must stay small: another machine (CI) may draw bigger ones with its
  // own fonts, which says nothing about them (scripts/check-ui-docs.mjs checks the committed ones).
  if (process.env.UI_DOCS_OUT === undefined) {
    expect(tooBig, `images above ${String(MAX_BYTES / 1024)} KB: crop or split them`).toEqual([]);
  } else if (tooBig.length > 0) {
    console.warn(`above ${String(MAX_BYTES / 1024)} KB here: ${tooBig.join(', ')}`);
  }
});
