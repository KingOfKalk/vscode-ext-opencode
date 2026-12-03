// The loud test palette and the colour check of the E2E tests (SPEC-CHAT-17, SPEC-DIST-05). Pure
// functions, no browser: tests/unit/e2e-colors.test.ts tests them. Test code only, never shipped.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const STYLES = join(__dirname, '..', '..', 'src', 'webview', 'styles');

/**
 * The colour variables the style sheets of the chat editor use, sorted: every `--vscode-*`
 * variable but the fonts, which are no colours.
 */
export function colourVariables(): string[] {
  const names = new Set<string>();
  for (const file of readdirSync(STYLES).filter((name) => name.endsWith('.css'))) {
    const css = readFileSync(join(STYLES, file), 'utf8');
    for (const match of css.matchAll(/--vscode-[A-Za-z0-9-]+/g)) names.add(match[0]);
  }
  return [...names].filter((name) => !/^--vscode-(editor-)?font-/.test(name)).sort();
}

/** An HSL colour with full saturation as `#rrggbb`. */
export function hsl(hue: number, lightness: number): string {
  const l = lightness / 100;
  const a = Math.min(l, 1 - l);
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    const value = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

/**
 * The loud palette: every colour variable gets its own colour, fully saturated and far from the
 * ones next to it (the golden angle around the hue circle, three lightness steps). A colour that
 * does not come from a variable then stands out, in a screenshot and in the colour check, and the
 * colour of an element names the variable it takes.
 */
export function loudPalette(
  variables: readonly string[] = colourVariables(),
): Record<string, string> {
  const lightness = [50, 62, 38];
  return Object.fromEntries(
    variables.map((name, index) => [
      name,
      hsl((index * 137.508) % 360, lightness[index % lightness.length] ?? 50),
    ]),
  );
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

/** The colours inside a computed `box-shadow`, `text-shadow` or gradient. */
export function coloursIn(value: string): string[] {
  return value.match(/rgba?\([^)]*\)/g) ?? [];
}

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
    const colours = coloursIn(value);
    for (const colour of colours) {
      if (!isAllowedColour(colour, palette)) stray.add(`${element} ${property}: ${colour}`);
    }
    if (colours.length === 0) stray.add(`${element} ${property}: ${value}`);
  }
  return [...stray].sort();
}
