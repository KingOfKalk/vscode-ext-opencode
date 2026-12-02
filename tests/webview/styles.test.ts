// SPEC-CHAT-17: every colour of the chat editor comes from a --vscode-* variable, the fonts from
// --vscode-font-* and --vscode-editor-font-*; SPEC-PLAT-03: no animation with reduced motion.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = join(import.meta.dirname, '..', '..', 'src', 'webview');
const css = readFileSync(join(DIR, 'styles.css'), 'utf8');

/** Properties that take a colour, alone or in a shorthand. */
const COLOR_PROPERTY =
  /^(color|background(-color)?|border(-(top|right|bottom|left))?(-color)?|outline(-color)?|fill|stroke|caret-color|box-shadow|text-decoration(-color)?|column-rule(-color)?|accent-color|scrollbar-color)$/;
/** Words a colour value may have besides var(--vscode-*): keywords, sizes and line styles. */
const ALLOWED_WORD =
  /^(transparent|inherit|initial|unset|currentColor|none|solid|dashed|dotted|double|inset|-?[\d.]+(px|em|rem|%)?)$/;

/** The hard-coded colours of a style sheet: `property: value` for each. */
export function hardCodedColors(sheet: string): string[] {
  const found: string[] = [];
  const plain = sheet.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, property = '', value = ''] of plain.matchAll(/([a-z-]+)\s*:\s*([^;{}]+);/g)) {
    if (/#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i.test(value)) {
      found.push(`${property}: ${value}`);
      continue;
    }
    if (!COLOR_PROPERTY.test(property)) continue;
    // Every var() must be a --vscode-* one; its fallback is checked like the rest.
    if (/var\(\s*--(?!vscode-)/.test(value)) {
      found.push(`${property}: ${value}`);
      continue;
    }
    const words = value
      .replace(/var\(\s*--vscode-[\w-]+\s*,?/g, ' ')
      .replace(/[(),]/g, ' ')
      .replace(/!important/g, ' ')
      .split(/\s+/)
      .filter((word) => word !== '');
    if (words.some((word) => !ALLOWED_WORD.test(word))) found.push(`${property}: ${value}`);
  }
  return found;
}

describe('chat editor styles (SPEC-CHAT-17)', () => {
  it('finds hard-coded colours (the check itself)', () => {
    expect(hardCodedColors('a { color: red; }')).toEqual(['color: red']);
    expect(hardCodedColors('a { background: #1e1e1e; }')).toHaveLength(1);
    expect(hardCodedColors('a { border: 1px solid rgb(0, 0, 0); }')).toHaveLength(1);
    expect(hardCodedColors('a { color: var(--my-color); }')).toHaveLength(1);
    expect(hardCodedColors('a { color: var(--vscode-foreground, white); }')).toHaveLength(1);
    expect(
      hardCodedColors(
        'a { border: 1px solid var(--vscode-contrastBorder, transparent); color: var(--vscode-foreground); }',
      ),
    ).toEqual([]);
  });

  it('has no hard-coded colour: all come from --vscode-* variables', () => {
    expect(hardCodedColors(css)).toEqual([]);
  });

  it('sets no colour or style in the components: the style sheet does', () => {
    for (const file of readdirSync(DIR).filter((name) => /\.tsx?$/.test(name))) {
      const code = readFileSync(join(DIR, file), 'utf8');
      expect(code, file).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
      expect(code, file).not.toMatch(/\bstyle=/);
      // Text is never set as HTML (SPEC-CHAT-03 AC-3).
      expect(code, file).not.toMatch(
        /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML/,
      );
    }
  });

  it('takes the fonts from VS Code: UI font for text, editor font for code', () => {
    expect(css).toMatch(/font-family: var\(--vscode-font-family\)/);
    expect(css).toMatch(/font-size: var\(--vscode-font-size\)/);
    expect(css).toMatch(/font-family: var\(--vscode-editor-font-family\)/);
    expect(css).toMatch(/font-size: var\(--vscode-editor-font-size\)/);
    const families = [...css.matchAll(/font-family:\s*([^;]+);/g)].map((match) => match[1]);
    for (const family of families) expect(family).toMatch(/^var\(--vscode-/);
  });

  it('uses the high contrast border and focus colours (SPEC-CHAT-17)', () => {
    expect(css).toMatch(/outline: 1px solid var\(--vscode-focusBorder\)/);
    expect(css).toContain('var(--vscode-contrastBorder');
  });

  it('turns animations off with reduced motion, VS Code setting or system (SPEC-PLAT-03)', () => {
    expect(css).toMatch(/body\.vscode-reduce-motion \*[\s\S]*?animation: none !important/);
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?animation: none !important/,
    );
  });
});
