// The loud test palette and the colour check of the E2E tests (SPEC-CHAT-17, SPEC-DIST-05). Pure
// functions, no browser: tests/unit/e2e-colors.test.ts tests them. Test code only, never shipped.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { colourVariablesIn, hsl, loudPalette as paletteOf } from '../../src/dev/palette';

const STYLES = join(__dirname, '..', '..', 'src', 'webview', 'styles');

/**
 * The colour variables the style sheets of the chat editor use, sorted: every `--vscode-*`
 * variable but the fonts, which are no colours.
 */
export function colourVariables(): string[] {
  return colourVariablesIn(
    readdirSync(STYLES)
      .filter((name) => name.endsWith('.css'))
      .map((file) => readFileSync(join(STYLES, file), 'utf8')),
  );
}

export { hsl };

/**
 * The loud palette (src/dev/palette.ts, which the dev build's "Toggle Loud Palette" shares): every
 * colour variable of the style sheets gets its own colour.
 */
export function loudPalette(
  variables: readonly string[] = colourVariables(),
): Record<string, string> {
  return paletteOf(variables);
}

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** A colour as the browser computes it: `rgb(r, g, b)` or `rgba(r, g, b, a)`. */
export function parseComputed(value: string): Rgba | undefined {
  const match = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(value);
  if (!match) return undefined;
  const alpha = match[4];
  const a =
    alpha === undefined ? 1 : alpha.endsWith('%') ? parseFloat(alpha) / 100 : parseFloat(alpha);
  return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a };
}

/** `#rrggbb` or `#rrggbbaa` as the browser computes it. */
export function computedOf(hex: string): Rgba {
  const channel = (index: number) => parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16);
  return {
    r: channel(0),
    g: channel(1),
    b: channel(2),
    a: hex.length === 9 ? channel(3) / 255 : 1,
  };
}

const key = ({ r, g, b }: Rgba) => `${String(r)},${String(g)},${String(b)}`;

/**
 * Whether a computed colour is allowed: one of the palette (opaque) or fully transparent. Anything
 * else is a colour the style sheet or the browser's own style sheet put there: hard-coded, or an
 * element nobody styled.
 */
export function isAllowedColour(value: string, palette: Record<string, string>): boolean {
  const colour = parseComputed(value);
  if (!colour) return false;
  if (colour.a === 0) return true;
  if (colour.a !== 1) return false;
  return Object.values(palette).some((hex) => key(computedOf(hex)) === key(colour));
}

/** The colours inside a computed `box-shadow`, `text-shadow` or gradient (filters: `filterColoursIn`). */
export function coloursIn(value: string): string[] {
  return value.match(/rgba?\([^)]*\)/g) ?? [];
}

/**
 * The colours inside a computed `filter` or `backdrop-filter`: those of every `drop-shadow(...)`,
 * and any other colour function. The browser computes them to `rgb()`/`rgba()`; a form it keeps
 * (`color(srgb ...)`, `lab()`, `oklch()`, ...) is no palette colour either and is returned too, so
 * it fails the check instead of slipping through. `blur()`, `brightness()` and the like have none.
 */
export function filterColoursIn(value: string): string[] {
  return value.match(/\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\([^)]*\)/g) ?? [];
}

/** The properties that hold a filter list: a colour in it is a colour like any other. */
const FILTER_PROPERTIES: ReadonlySet<string> = new Set(['filter', 'backdrop-filter']);

/** One computed colour found in the page. */
export interface Found {
  /** `data-oc-id` of the element (or its tag), and the pseudo-element when it is one. */
  element: string;
  property: string;
  value: string;
  /**
   * The element is a form control the browser still draws itself (`appearance` is not `none`):
   * with `accent-color: auto` it is drawn in the browser's colours, which no variable sets.
   */
  native?: true;
}

/** The colours of `found` that are none of the palette, each once. */
export function strayColours(found: readonly Found[], palette: Record<string, string>): string[] {
  const stray = new Set<string>();
  for (const { element, property, value, native } of found) {
    if (native && property === 'accent-color' && value === 'auto') {
      stray.add(`${element} accent-color: auto (a native control nobody styled)`);
      continue;
    }
    // `auto` (caret, accent, scrollbar colour) takes the colour of the element: no colour of its own.
    if (value === 'auto' || value === 'none' || value === '') continue;
    const filter = FILTER_PROPERTIES.has(property);
    const colours = filter ? filterColoursIn(value) : coloursIn(value);
    for (const colour of colours) {
      if (!isAllowedColour(colour, palette)) stray.add(`${element} ${property}: ${colour}`);
    }
    // A filter without a colour (`blur(2px)`, `url(#f)`) is fine; any other value without one is not.
    if (colours.length === 0 && !filter) stray.add(`${element} ${property}: ${value}`);
  }
  return [...stray].sort();
}

/** A colour `top` with transparency drawn over the opaque colour `below`. */
export function compositeOver(top: Rgba, below: Rgba): Rgba {
  const mix = (above: number, under: number) => above * top.a + under * (1 - top.a);
  return { r: mix(top.r, below.r), g: mix(top.g, below.g), b: mix(top.b, below.b), a: 1 };
}

/**
 * The layers a background is made of, from the element outwards (`computed` colours), laid over
 * white: what the browser draws when none of them is opaque. Layers up to the first opaque one.
 */
export function backgroundOf(layers: readonly string[]): Rgba {
  const used: Rgba[] = [];
  for (const layer of layers) {
    const colour = parseComputed(layer);
    if (!colour || colour.a === 0) continue;
    used.push(colour);
    if (colour.a >= 1) break;
  }
  return used.reduceRight<Rgba>((below, layer) => compositeOver(layer, below), {
    r: 255,
    g: 255,
    b: 255,
    a: 1,
  });
}

/** The relative luminance of an opaque colour (WCAG 2.x). */
export function luminance({ r, g, b }: Rgba): number {
  const channel = (value: number) => {
    const share = value / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/**
 * The contrast ratio of a colour to the background it is drawn on (WCAG 1.4.11 for an icon: at
 * least 3). A colour with transparency is laid over the background first. Rounded to 2 places.
 */
export function contrastRatio(colour: Rgba, background: Rgba): number {
  const [lighter = 0, darker = 0] = [
    luminance(compositeOver(colour, background)),
    luminance(background),
  ].sort((a, b) => b - a);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

/** An opaque colour as `#rrggbb`, as axe reports colours. */
export function hexOf({ r, g, b }: Rgba): string {
  return `#${[r, g, b].map((value) => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * A codicon as the page draws it (chat.spec.ts reads it): an element whose `::before` is drawn in
 * the icon font.
 */
export interface IconLook {
  /** `data-oc-id` of the icon; empty when it has none. */
  id: string;
  /** The computed colour of its glyph. */
  colour: string;
  /** The computed background colours from the icon outwards, up to the page. */
  layers: string[];
  /** The opacity it is drawn with: its own times that of each ancestor. */
  opacity: number;
  /** Not drawn: no box, or `visibility: hidden`. */
  hidden: boolean;
  /** In a disabled or inert (`aria-disabled`) control. */
  inert: boolean;
}

/** How an icon came out of the contrast check. */
export interface IconContrast {
  id: string;
  /**
   * `passes`, `below` 3:1; not measured: `hidden` (not drawn, or fully transparent), `exempt` (in
   * an inactive control, which WCAG 1.4.11 exempts), `faded` (drawn with partial opacity outside an
   * inactive control: the check cannot tell its colour, so it fails).
   */
  outcome: 'passes' | 'below' | 'hidden' | 'exempt' | 'faded';
  /** The glyph laid over its background, and the background, `#rrggbb`. */
  fg?: string;
  bg?: string;
  ratio?: number;
  /**
   * For an icon drawn with partial opacity (`exempt`, `faded`): the ratio at full opacity, not what
   * is drawn, and the opacity it is drawn with. It has no `ratio`.
   */
  unfaded?: number;
  opacity?: number;
}

/**
 * The non-text contrast of an icon (WCAG 1.4.11, issue #108): its glyph colour against the
 * background it is drawn on, at least 3. axe checks text only, never the glyph of an icon font.
 */
export function iconContrast(icon: IconLook): IconContrast {
  const { id } = icon;
  if (icon.hidden || icon.opacity === 0) return { id, outcome: 'hidden' };
  const colour = parseComputed(icon.colour);
  if (!colour) throw new Error(`${id}: no colour: ${icon.colour}`);
  const background = backgroundOf(icon.layers);
  const measured = {
    fg: hexOf(compositeOver(colour, background)),
    bg: hexOf(background),
    ratio: contrastRatio(colour, background),
  };
  if (icon.inert || icon.opacity < 1) {
    const { fg, bg, ratio } = measured;
    const outcome = icon.inert ? 'exempt' : 'faded';
    return icon.opacity < 1
      ? { id, outcome, fg, bg, unfaded: ratio, opacity: icon.opacity }
      : { id, outcome, ...measured };
  }
  return { id, outcome: measured.ratio >= 3 ? 'passes' : 'below', ...measured };
}
