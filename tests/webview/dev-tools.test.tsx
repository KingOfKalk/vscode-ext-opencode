// @vitest-environment jsdom
// SPEC-DIST-06: the dev tools of the chat editor in jsdom: the labels of "Show Element IDs" and
// the loud palette of "Toggle Loud Palette". jsdom has no layout, so the boxes are given.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loudPalette } from '../../src/dev/palette';
import {
  drawLabels,
  createElementIds,
  ELEMENT_IDS_MARKER,
  MAX_LABELS,
  REDRAW_MS,
} from '../../src/webview/dev/elementIds';
import { installDevTools } from '../../src/webview/dev';
import { createLoudPalette, PALETTE_MARKER } from '../../src/webview/dev/loudPalette';

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** An element with an ID and the box the page would give it. */
function element(id: string, box: Box, parent: Element = document.body): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('data-oc-id', id);
  el.textContent = 'user text that is no label';
  el.getBoundingClientRect = () => ({
    ...box,
    right: box.left + box.width,
    bottom: box.top + box.height,
    x: box.left,
    y: box.top,
    toJSON: () => ({}),
  });
  parent.append(el);
  return el;
}

const overlay = () => document.getElementById(ELEMENT_IDS_MARKER);
const labels = () => [...(overlay()?.children ?? [])].slice(0, -1) as HTMLElement[];
const badge = () => overlay()?.lastElementChild?.textContent;
const spot = (label: HTMLElement) => `${label.style.left},${label.style.top}`;

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
});

afterEach(() => {
  document.body.replaceChildren();
  document.documentElement.removeAttribute('style');
  document.documentElement.removeAttribute(PALETTE_MARKER);
});

describe('Show Element IDs (SPEC-DIST-06)', () => {
  it('0: no element with an ID: the badge only, and it says so', () => {
    const ids = createElementIds(document, window);
    expect(ids.toggle()).toBe(true);
    expect(labels()).toEqual([]);
    expect(badge()).toBe('0 element IDs, 0 in view');
  });

  it('1: one label with the ID, nothing of the content', () => {
    element('chat.input', { left: 10, top: 20, width: 100, height: 30 });
    const ids = createElementIds(document, window);
    ids.toggle();
    expect(labels().map((label) => label.textContent)).toEqual(['chat.input']);
    expect(labels()[0]?.style.left).toBe('10px');
    expect(labels()[0]?.style.top).toBe('20px');
    expect(overlay()?.textContent).not.toContain('user text');
    expect(badge()).toBe('1 element IDs, 1 in view');
  });

  it('shows and hides: the toggle returns whether the labels show, and leaves nothing behind', () => {
    element('chat.input', { left: 0, top: 0, width: 10, height: 10 });
    const ids = createElementIds(document, window);
    expect(ids.toggle()).toBe(true);
    expect(overlay()).not.toBeNull();
    expect(ids.toggle()).toBe(false);
    expect(overlay()).toBeNull();
    expect(ids.toggle()).toBe(true);
    expect(document.querySelectorAll(`#${ELEMENT_IDS_MARKER}`)).toHaveLength(1);
  });

  it('is an overlay that takes no pointer events, is hidden from assistive technology and is none of the IDs', () => {
    const ids = createElementIds(document, window);
    ids.toggle();
    expect(overlay()?.style.pointerEvents).toBe('none');
    expect(overlay()?.getAttribute('aria-hidden')).toBe('true');
    expect(overlay()?.style.position).toBe('fixed');
    expect(overlay()?.querySelector('[data-oc-id]')).toBeNull();
    expect(overlay()?.hasAttribute('data-oc-id')).toBe(false);
  });

  it('n: 30 tool rows, each with its label, no two on the same spot', () => {
    for (let index = 0; index < 30; index++) {
      element(`chat.tool.${String(index)}`, { left: 8, top: index * 18, width: 300, height: 18 });
    }
    createElementIds(document, window).toggle();
    expect(labels()).toHaveLength(30);
    expect(new Set(labels().map(spot)).size).toBe(30);
    expect(badge()).toBe('30 element IDs, 30 in view');
  });

  it('labels one box that several elements share, none hiding another completely', () => {
    const box = { left: 5, top: 5, width: 200, height: 40 };
    const outer = element('chat.history', box);
    const middle = element('chat.message', box, outer);
    element('chat.part', box, middle);
    for (let index = 0; index < 5; index++) element(`chat.twin.${String(index)}`, box);
    createElementIds(document, window).toggle();
    expect(labels()).toHaveLength(8);
    expect(new Set(labels().map(spot)).size).toBe(8);
    // A child sits below its parent.
    const top = (id: string) =>
      parseInt(labels().find((label) => label.textContent === id)?.style.top ?? '', 10);
    expect(top('chat.message')).toBeGreaterThan(top('chat.history'));
    expect(top('chat.part')).toBeGreaterThan(top('chat.message'));
  });

  it('very large: 500 elements, 400 labels at most, and the badge counts them all', () => {
    for (let index = 0; index < 500; index++) {
      element(`chat.row.${String(index)}`, { left: 0, top: index, width: 10, height: 1 });
    }
    // The first 600 px only are in view: 500 rows at 1 px each fit.
    createElementIds(document, window).toggle();
    expect(labels()).toHaveLength(MAX_LABELS);
    expect(badge()).toBe(`500 element IDs, 500 in view, ${String(MAX_LABELS)} labelled`);
  });

  it('skips what is not drawn or not in view, and counts it among the IDs only', () => {
    element('a.hidden', { left: 0, top: 0, width: 0, height: 0 });
    element('a.below', { left: 0, top: 5000, width: 10, height: 10 });
    element('a.right', { left: 5000, top: 0, width: 10, height: 10 });
    element('a.above', { left: 0, top: -500, width: 10, height: 10 });
    element('a.visible', { left: 0, top: 0, width: 10, height: 10 });
    createElementIds(document, window).toggle();
    expect(labels().map((label) => label.textContent)).toEqual(['a.visible']);
    expect(badge()).toBe('5 element IDs, 1 in view');
  });

  it('writes an ID as text, never as markup', () => {
    element('<img src=x onerror=alert(1)>', { left: 0, top: 0, width: 10, height: 10 });
    createElementIds(document, window).toggle();
    expect(overlay()?.querySelector('img')).toBeNull();
    expect(labels()[0]?.textContent).toBe('<img src=x onerror=alert(1)>');
  });

  it('draws again when the page changes, and stops when hidden', async () => {
    const ids = createElementIds(document, window);
    ids.toggle();
    expect(labels()).toHaveLength(0);
    element('late.one', { left: 0, top: 0, width: 10, height: 10 });
    await vi.waitFor(() => {
      expect(labels().map((label) => label.textContent)).toEqual(['late.one']);
    });
    window.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => {
      expect(labels()).toHaveLength(1);
    });
    ids.toggle();
    element('late.two', { left: 0, top: 0, width: 10, height: 10 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(overlay()).toBeNull();
  });

  it('draws into any overlay: drawLabels replaces what it had', () => {
    element('chat.input', { left: 0, top: 0, width: 10, height: 10 });
    const target = document.createElement('div');
    document.body.append(target);
    drawLabels(document, window, target);
    drawLabels(document, window, target);
    expect(target.children).toHaveLength(2);
  });
});

describe('Show Element IDs does not thrash the layout (SPEC-DIST-06)', () => {
  it('reads every box first, then writes once, with one fragment', () => {
    const events: string[] = [];
    const written: unknown[] = [];
    for (let index = 0; index < 20; index++) {
      const el = element(`chat.row.${String(index)}`, {
        left: 0,
        top: index * 20,
        width: 50,
        height: 20,
      });
      const box = el.getBoundingClientRect.bind(el);
      el.getBoundingClientRect = () => {
        events.push('read');
        return box();
      };
    }
    const target = document.createElement('div');
    document.body.append(target);
    const replace = target.replaceChildren.bind(target);
    target.replaceChildren = (...nodes) => {
      events.push('write');
      written.push(...nodes);
      replace(...nodes);
    };
    target.append = () => {
      events.push('append');
    };
    drawLabels(document, window, target);
    expect(events).toEqual([...Array<string>(20).fill('read'), 'write']);
    expect(written).toHaveLength(1);
    expect(written[0]).toBeInstanceOf(DocumentFragment);
    expect(target.children).toHaveLength(21);
  });

  describe('redraws', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(100_000);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const draws = () => {
      const target = overlay();
      if (!target) throw new Error('no overlay');
      const spy = vi.spyOn(target, 'replaceChildren');
      return () => spy.mock.calls.length;
    };

    it('about four a second at most, however often the page changes, and ends up current', async () => {
      createElementIds(document, window).toggle();
      const count = draws();
      for (let index = 0; index < 100; index++) {
        element(`chat.part.${String(index)}`, { left: 0, top: index, width: 10, height: 1 });
        await vi.advanceTimersByTimeAsync(10);
      }
      // 100 changes in one second.
      expect(count()).toBeGreaterThanOrEqual(3);
      expect(count()).toBeLessThanOrEqual(5);
      await vi.advanceTimersByTimeAsync(2 * REDRAW_MS);
      expect(labels()).toHaveLength(100);
    });

    it('0, 1: one change draws once, no change draws nothing', async () => {
      createElementIds(document, window).toggle();
      const count = draws();
      await vi.advanceTimersByTimeAsync(5000);
      expect(count()).toBe(0);
      element('chat.one', { left: 0, top: 0, width: 10, height: 10 });
      await vi.advanceTimersByTimeAsync(2 * REDRAW_MS);
      expect(count()).toBe(1);
      expect(labels().map((label) => label.textContent)).toEqual(['chat.one']);
    });

    it('ignores what the overlay does to itself: no redraw without a change of the page', async () => {
      element('chat.input', { left: 0, top: 0, width: 10, height: 10 });
      createElementIds(document, window).toggle();
      const count = draws();
      await vi.advanceTimersByTimeAsync(3000);
      expect(count()).toBe(0);
      // A change inside the overlay (a label restyled) is no change of the page either.
      labels()[0]?.setAttribute('class', 'x');
      overlay()?.append(document.createElement('span'));
      await vi.advanceTimersByTimeAsync(3000);
      expect(count()).toBe(0);
    });

    it('draws on a change of an attribute that moves things, not on any other attribute', async () => {
      const el = element('chat.input', { left: 0, top: 0, width: 10, height: 10 });
      createElementIds(document, window).toggle();
      const count = draws();
      el.setAttribute('title', 'a tooltip');
      el.setAttribute('aria-label', 'a name');
      await vi.advanceTimersByTimeAsync(2 * REDRAW_MS);
      expect(count()).toBe(0);
      el.setAttribute('class', 'wide');
      await vi.advanceTimersByTimeAsync(2 * REDRAW_MS);
      expect(count()).toBe(1);
    });

    it('stops its timers when hidden: no redraw after', async () => {
      const ids = createElementIds(document, window);
      ids.toggle();
      element('late.one', { left: 0, top: 0, width: 10, height: 10 });
      await Promise.resolve();
      ids.toggle();
      await vi.advanceTimersByTimeAsync(5000);
      expect(overlay()).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('Toggle Loud Palette (SPEC-DIST-06)', () => {
  const VARIABLES = [
    '--vscode-editor-background',
    '--vscode-editor-foreground',
    '--vscode-focusBorder',
  ];
  const style = () => document.documentElement.style;

  it('sets the loud colour of every variable, as the E2E tests do, and takes it off again', () => {
    const palette = createLoudPalette(document, VARIABLES);
    expect(palette.toggle()).toBe(true);
    for (const [name, colour] of Object.entries(loudPalette(VARIABLES))) {
      expect(style().getPropertyValue(name)).toBe(colour);
    }
    expect(document.documentElement.hasAttribute(PALETTE_MARKER)).toBe(true);
    expect(palette.toggle()).toBe(false);
    for (const name of VARIABLES) expect(style().getPropertyValue(name)).toBe('');
    expect(document.documentElement.hasAttribute(PALETTE_MARKER)).toBe(false);
  });

  it('puts back the colours the theme had', () => {
    style().setProperty('--vscode-editor-background', '#1e1e1e');
    style().setProperty('--vscode-other', 'red');
    const palette = createLoudPalette(document, VARIABLES);
    palette.toggle();
    expect(style().getPropertyValue('--vscode-editor-background')).not.toBe('#1e1e1e');
    palette.toggle();
    expect(style().getPropertyValue('--vscode-editor-background')).toBe('#1e1e1e');
    expect(style().getPropertyValue('--vscode-other')).toBe('red');
  });

  it('keeps what VS Code set anew meanwhile (a theme change)', () => {
    const palette = createLoudPalette(document, VARIABLES);
    palette.toggle();
    style().setProperty('--vscode-editor-background', '#ffffff');
    palette.toggle();
    expect(style().getPropertyValue('--vscode-editor-background')).toBe('#ffffff');
    expect(style().getPropertyValue('--vscode-focusBorder')).toBe('');
  });

  it('0: no variables, nothing to set, and it still toggles', () => {
    const palette = createLoudPalette(document, []);
    expect(palette.toggle()).toBe(true);
    expect(style().length).toBe(0);
    expect(palette.toggle()).toBe(false);
  });

  it('very large: 1000 variables, each its own colour', () => {
    const variables = Array.from({ length: 1000 }, (_, index) => `--vscode-v${String(index)}`);
    const palette = createLoudPalette(document, variables);
    palette.toggle();
    expect(style().length).toBe(1000);
    palette.toggle();
    expect(style().length).toBe(0);
  });
});

describe('installDevTools', () => {
  let stop: () => void;
  const post = (data: unknown) => {
    window.dispatchEvent(new MessageEvent('message', { data }));
  };

  beforeEach(() => {
    stop = installDevTools(window, ['--vscode-editor-background']);
  });
  afterEach(() => {
    stop();
  });

  it('shows the element IDs and sets the palette on the dev messages of the host', () => {
    post({ type: 'oc-dev-message', action: 'showElementIds' });
    expect(overlay()).not.toBeNull();
    post({ type: 'oc-dev-message', action: 'showElementIds' });
    expect(overlay()).toBeNull();
    post({ type: 'oc-dev-message', action: 'toggleLoudPalette' });
    expect(document.documentElement.hasAttribute(PALETTE_MARKER)).toBe(true);
    post({ type: 'oc-dev-message', action: 'toggleLoudPalette' });
    expect(document.documentElement.hasAttribute(PALETTE_MARKER)).toBe(false);
  });

  it.each([
    { type: 'oc-dev-message' },
    { type: 'oc-dev-message', action: 'other' },
    { type: 'dev', action: 'showElementIds' },
    { type: 'init', protocol: 3 },
    { action: 'showElementIds' },
    'dev',
    null,
    undefined,
  ])('ignores %j', (data) => {
    post(data);
    expect(overlay()).toBeNull();
    expect(document.documentElement.hasAttribute(PALETTE_MARKER)).toBe(false);
  });

  it('stops listening', () => {
    stop();
    post({ type: 'oc-dev-message', action: 'showElementIds' });
    expect(overlay()).toBeNull();
  });
});

describe('what the dev tools may do in the webview source (SPEC-DIST-06)', () => {
  const DIR = join(import.meta.dirname, '..', '..', 'src', 'webview', 'dev');
  const files = readdirSync(DIR);

  it('has no style sheet: the dev build adds nothing to main.css', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((name) => !name.endsWith('.ts'))).toEqual([]);
  });

  it('reads the element IDs and never writes one', () => {
    for (const name of files) {
      const text = readFileSync(join(DIR, name), 'utf8');
      expect(text, name).not.toMatch(/setAttribute\(\s*['"`]data-oc-/);
      expect(text, name).not.toMatch(/dataset\.oc/);
    }
  });

  it('uses theme variables for every colour of the overlay', () => {
    const text = readFileSync(join(DIR, 'elementIds.ts'), 'utf8');
    expect(text).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  });
});
