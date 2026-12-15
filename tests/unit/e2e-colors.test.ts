// The colour check of the E2E tests (tests/e2e/colors.ts): the loud palette and what the check
// lets through. The browser part runs in CI (`E2E`); this is the part that needs no browser.
import { describe, expect, it } from 'vitest';
import {
  backgroundOf,
  colourVariables,
  computedOf,
  coloursIn,
  contrastRatio,
  filterColoursIn,
  hexOf,
  iconContrast,
  type IconLook,
  isAllowedColour,
  loudPalette,
  parseComputed,
  strayColours,
} from '../e2e/colors';
import darkModern from '../e2e/themes/dark-modern.json';
import hcDark from '../e2e/themes/hc-dark.json';
import hcLight from '../e2e/themes/hc-light.json';
import lightModern from '../e2e/themes/light-modern.json';

describe('loud palette (SPEC-CHAT-17)', () => {
  const variables = colourVariables();
  const palette = loudPalette(variables);

  it('has a colour for every colour variable of the style sheets, not the fonts', () => {
    expect(variables.length).toBeGreaterThan(30);
    expect(variables).toContain('--vscode-foreground');
    expect(variables.filter((name) => /font/.test(name))).toEqual([]);
    expect(Object.keys(palette)).toEqual(variables);
  });

  it('gives every variable its own opaque colour, so a colour names its variable', () => {
    const colours = Object.values(palette);
    for (const colour of colours) expect(colour).toMatch(/^#[0-9a-f]{6}$/);
    expect(new Set(colours).size).toBe(colours.length);
  });

  it('is loud: every colour has a saturated channel', () => {
    for (const colour of Object.values(palette)) {
      const { r, g, b } = computedOf(colour);
      expect(Math.max(r, g, b) - Math.min(r, g, b), colour).toBeGreaterThan(150);
    }
  });
});

describe('real themes', () => {
  const themes = { darkModern, lightModern, hcDark, hcLight };

  it.each(Object.entries(themes))(
    '%s sets every colour variable the style sheets use, or names it unset as VS Code leaves it',
    (_, theme) => {
      const variables = Object.keys(theme.variables);
      expect([...variables, ...theme.unset].sort()).toEqual(colourVariables());
      expect(variables.filter((name) => theme.unset.includes(name))).toEqual([]);
    },
  );

  it('leave the contrast border unset only outside high contrast, as VS Code does', () => {
    // VS Code sets no contrast border in a theme that is not high contrast: the sheets fall back.
    expect(darkModern.unset).toContain('--vscode-contrastBorder');
    expect(lightModern.unset).toContain('--vscode-contrastBorder');
    expect(hcDark.variables['--vscode-contrastBorder']).toBeDefined();
    expect(hcLight.variables['--vscode-contrastBorder']).toBeDefined();
  });

  it('set the colour of the hover line only in high contrast, where it is the focus colour', () => {
    // contrastActiveBorder: null outside high contrast, focusBorder in it (issue #108).
    expect(darkModern.unset).toContain('--vscode-contrastActiveBorder');
    expect(lightModern.unset).toContain('--vscode-contrastActiveBorder');
    for (const theme of [hcDark, hcLight]) {
      expect(theme.variables['--vscode-contrastActiveBorder']).toBe(
        theme.variables['--vscode-focusBorder'],
      );
    }
  });
});

describe('colour check', () => {
  const palette = { '--vscode-foreground': '#ff0000', '--vscode-focusBorder': '#00ff0080' };

  it('reads computed colours', () => {
    expect(parseComputed('rgb(1, 2, 3)')).toEqual({ r: 1, g: 2, b: 3, a: 1 });
    expect(parseComputed('rgba(0, 0, 0, 0)')).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(parseComputed('rgb(1 2 3 / 50%)')).toEqual({ r: 1, g: 2, b: 3, a: 0.5 });
    expect(parseComputed('red')).toBeUndefined();
    expect(coloursIn('rgb(1, 2, 3) 0px 0px 2px 0px, rgba(4, 5, 6, 0.5) 1px 1px')).toHaveLength(2);
  });

  it('allows a palette colour and transparent', () => {
    expect(isAllowedColour('rgb(255, 0, 0)', palette)).toBe(true);
    expect(isAllowedColour('rgba(0, 0, 0, 0)', palette)).toBe(true);
  });

  it('finds a hard-coded colour, one with another opacity and one nobody styled', () => {
    expect(isAllowedColour('rgb(255, 1, 0)', palette)).toBe(false);
    expect(isAllowedColour('rgba(255, 0, 0, 0.5)', palette)).toBe(false);
    // The browser's default text colour: black.
    expect(isAllowedColour('rgb(0, 0, 0)', palette)).toBe(false);
    expect(isAllowedColour('currentcolor', palette)).toBe(false);
  });

  it('lists the strays once, with where they are', () => {
    const found = [
      { element: 'chat.send', property: 'color', value: 'rgb(255, 0, 0)' },
      { element: 'chat.send', property: 'caret-color', value: 'auto' },
      { element: 'chat.input', property: 'background-color', value: 'rgb(255, 255, 255)' },
      { element: 'chat.input', property: 'background-color', value: 'rgb(255, 255, 255)' },
      { element: 'chat.dot', property: 'box-shadow', value: 'rgb(0, 0, 0) 0px 0px 2px 0px' },
      { element: 'chat.dot', property: 'text-shadow', value: 'none' },
    ];
    expect(strayColours(found, palette)).toEqual([
      'chat.dot box-shadow: rgb(0, 0, 0)',
      'chat.input background-color: rgb(255, 255, 255)',
    ]);
  });

  it('reads the colours of filter and backdrop-filter, and only those', () => {
    expect(filterColoursIn('none')).toEqual([]);
    expect(filterColoursIn('blur(2px) brightness(1.2)')).toEqual([]);
    expect(filterColoursIn('url("#shadow")')).toEqual([]);
    expect(filterColoursIn('drop-shadow(rgb(0, 0, 0) 0px 2px 4px) blur(1px)')).toEqual([
      'rgb(0, 0, 0)',
    ]);
    expect(
      filterColoursIn(
        'drop-shadow(rgb(1, 2, 3) 0px 0px 1px) drop-shadow(rgba(4, 5, 6, 0.5) 1px 1px)',
      ),
    ).toEqual(['rgb(1, 2, 3)', 'rgba(4, 5, 6, 0.5)']);
    // Forms the browser may keep when computing: still found, so the check fails on them.
    expect(filterColoursIn('drop-shadow(color(srgb 1 0 0) 0px 0px 1px)')).toEqual([
      'color(srgb 1 0 0)',
    ]);
    expect(filterColoursIn('drop-shadow(oklch(0.5 0.2 30) 0px 0px 1px)')).toEqual([
      'oklch(0.5 0.2 30)',
    ]);
  });

  it.each(['filter', 'backdrop-filter'])(
    'fails a coloured drop-shadow in %s, passes none, a palette colour and a colourless filter',
    (property) => {
      const at = (value: string) => [{ element: 'chat.diagram', property, value }];
      // A hard-coded grey, as the Mermaid drop shadow had it (#390).
      expect(strayColours(at('drop-shadow(rgba(0, 0, 0, 0.2) 0px 2px 4px)'), palette)).toEqual([
        `chat.diagram ${property}: rgba(0, 0, 0, 0.2)`,
      ]);
      expect(strayColours(at('drop-shadow(rgb(128, 128, 128) 0px 2px 4px)'), palette)).toEqual([
        `chat.diagram ${property}: rgb(128, 128, 128)`,
      ]);
      // A colour the browser kept in another form is no palette colour either.
      expect(strayColours(at('drop-shadow(color(srgb 1 0 0) 0px 0px 1px)'), palette)).toEqual([
        `chat.diagram ${property}: color(srgb 1 0 0)`,
      ]);
      // A palette colour next to a stray, twice: only the stray is listed, once.
      const mixed = at('drop-shadow(rgb(255, 0, 0) 0px 0px 1px) drop-shadow(rgb(9, 9, 9) 1px 1px)');
      expect(strayColours([...mixed, ...mixed], palette)).toEqual([
        `chat.diagram ${property}: rgb(9, 9, 9)`,
      ]);
      expect(strayColours(at('none'), palette)).toEqual([]);
      expect(strayColours(at('drop-shadow(rgb(255, 0, 0) 0px 2px 4px)'), palette)).toEqual([]);
      expect(strayColours(at('blur(2px) brightness(1.2)'), palette)).toEqual([]);
      expect(strayColours(at('url("#shadow")'), palette)).toEqual([]);
    },
  );

  it('finds a native control that nobody styled: accent-color auto on a control drawn by the browser', () => {
    const native = { element: 'chat.md-task-checkbox', property: 'accent-color', value: 'auto' };
    expect(strayColours([{ ...native, native: true }], palette)).toEqual([
      'chat.md-task-checkbox accent-color: auto (a native control nobody styled)',
    ]);
    // A control drawn by the style sheet (appearance none), or any other element: auto is no colour.
    expect(strayColours([native], palette)).toEqual([]);
    expect(strayColours([{ ...native, value: 'rgb(255, 0, 0)', native: true }], palette)).toEqual(
      [],
    );
  });
});

describe('contrast of an icon (issue #107)', () => {
  const rgb = (hex: string) => computedOf(hex);

  it('is 21 for black on white, 1 for a colour on itself, the same either way round', () => {
    expect(contrastRatio(rgb('#000000'), rgb('#ffffff'))).toBe(21);
    expect(contrastRatio(rgb('#ffffff'), rgb('#000000'))).toBe(21);
    expect(contrastRatio(rgb('#73c991'), rgb('#73c991'))).toBe(1);
  });

  it('measures the green check of passed tests against the code block of each theme', () => {
    // Dark Modern, High Contrast Dark, and Light Modern with the colour of passed tests (too light).
    expect(contrastRatio(rgb('#73c991'), rgb('#2B2B2B'))).toBe(7.07);
    expect(contrastRatio(rgb('#73c991'), rgb('#000000'))).toBe(10.49);
    expect(contrastRatio(rgb('#73c991'), rgb('#F8F8F8'))).toBeLessThan(3);
    // Light Modern with the git colour of untracked files, High Contrast Light with passed tests.
    expect(contrastRatio(rgb('#007100'), rgb('#F8F8F8'))).toBe(5.88);
    expect(contrastRatio(rgb('#007100'), rgb('#F2F2F2'))).toBe(5.58);
  });

  it('lays a colour with transparency over the background first', () => {
    expect(contrastRatio({ r: 0, g: 0, b: 0, a: 0 }, rgb('#ffffff'))).toBe(1);
    expect(contrastRatio({ r: 0, g: 0, b: 0, a: 1 }, rgb('#ffffff'))).toBe(21);
  });

  it('puts the layers of a background over each other, up to the first opaque one, over white', () => {
    const layers = ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0.5)', 'rgb(255, 0, 0)', 'rgb(0, 0, 255)'];
    // Half black over red; the blue is behind the opaque red and never drawn.
    expect(backgroundOf(layers)).toEqual({ r: 127.5, g: 0, b: 0, a: 1 });
    // No layer at all: the page's white.
    expect(backgroundOf([])).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(backgroundOf(['rgba(0, 0, 0, 0)'])).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    // A hover layer of a button over a code block: (#5a5d5e at 31 %) over #2B2B2B.
    const hovered = backgroundOf(['rgba(90, 93, 94, 0.31)', 'rgb(43, 43, 43)']);
    expect(hovered.r).toBeGreaterThan(43);
    expect(hovered.r).toBeLessThan(90);
  });
});

describe('contrast of every icon (issue #108)', () => {
  /** An icon drawn in `colour` on `layers`, fully opaque, in an active control. */
  const icon = (colour: string, layers: string[], more: Partial<IconLook> = {}): IconLook => ({
    id: 'chat.tool-icon',
    colour,
    layers,
    opacity: 1,
    hidden: false,
    inert: false,
    ...more,
  });

  it('writes a colour as axe does, #rrggbb in lower case', () => {
    expect(hexOf({ r: 191, g: 136, b: 3, a: 1 })).toBe('#bf8803');
    expect(hexOf({ r: 127.5, g: 0, b: 255, a: 1 })).toBe('#8000ff');
  });

  it('passes an icon at 3:1 or more, and fails one below', () => {
    // Light Modern: the shield in the editor warning colour on the pending area, then in the list
    // warning colour (permission.css).
    expect(iconContrast(icon('rgb(191, 136, 3)', ['rgb(248, 248, 248)']))).toEqual({
      id: 'chat.tool-icon',
      outcome: 'below',
      fg: '#bf8803',
      bg: '#f8f8f8',
      ratio: 2.93,
    });
    expect(iconContrast(icon('rgb(133, 95, 0)', ['rgb(248, 248, 248)'])).outcome).toBe('passes');
  });

  it('lays the glyph and the backgrounds over each other as the browser draws them', () => {
    // High Contrast Dark: the description colour (white at 70 %) on transparent layers over black.
    const result = iconContrast(
      icon('rgba(255, 255, 255, 0.7)', ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)', 'rgb(0, 0, 0)']),
    );
    expect(result).toMatchObject({ outcome: 'passes', fg: '#b3b3b3', bg: '#000000' });
    // No opaque layer: the page's white below.
    expect(iconContrast(icon('rgb(0, 0, 0)', []))).toMatchObject({ bg: '#ffffff', ratio: 21 });
  });

  it('does not measure an icon that is not drawn, and exempts one in an inactive control', () => {
    expect(iconContrast(icon('rgb(0, 0, 0)', [], { hidden: true })).outcome).toBe('hidden');
    // Copy before the pointer is over its code block: opacity 0.
    expect(iconContrast(icon('rgb(0, 0, 0)', [], { opacity: 0 })).outcome).toBe('hidden');
    // Stop while a Stop is under way: half opacity, inert. Measured for the report at full opacity,
    // and named so: `unfaded`, never `ratio`, which would overstate what is drawn.
    expect(
      iconContrast(icon('rgb(0, 0, 0)', ['rgb(255, 255, 255)'], { opacity: 0.5, inert: true })),
    ).toEqual({
      id: 'chat.tool-icon',
      outcome: 'exempt',
      fg: '#000000',
      bg: '#ffffff',
      unfaded: 21,
      opacity: 0.5,
    });
    // Inert at full opacity: what is drawn, as `ratio`.
    expect(iconContrast(icon('rgb(0, 0, 0)', [], { inert: true }))).toMatchObject({
      outcome: 'exempt',
      ratio: 21,
    });
  });

  it('fails an icon drawn faded outside an inactive control: its colour cannot be told', () => {
    const faded = iconContrast(icon('rgb(0, 0, 0)', [], { opacity: 0.5 }));
    expect(faded).toMatchObject({ outcome: 'faded', unfaded: 21, opacity: 0.5 });
    expect(faded.ratio).toBeUndefined();
  });

  it('fails loudly on a colour it cannot read', () => {
    expect(() => iconContrast(icon('currentcolor', []))).toThrow('chat.tool-icon');
  });
});
