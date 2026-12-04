// The colour check of the E2E tests (tests/e2e/colors.ts): the loud palette and what the check
// lets through. The browser part runs in CI (`E2E`); this is the part that needs no browser.
import { describe, expect, it } from 'vitest';
import {
  colourVariables,
  computedOf,
  coloursIn,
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
    expect(darkModern.unset).toEqual(['--vscode-contrastBorder']);
    expect(lightModern.unset).toEqual(['--vscode-contrastBorder']);
    expect(hcDark.variables['--vscode-contrastBorder']).toBeDefined();
    expect(hcLight.variables['--vscode-contrastBorder']).toBeDefined();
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
