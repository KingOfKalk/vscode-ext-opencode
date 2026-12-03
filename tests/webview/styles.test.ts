// SPEC-CHAT-17: every colour of the chat editor comes from a --vscode-* variable, the fonts from
// --vscode-font-* and --vscode-editor-font-*; SPEC-PLAT-03: no animation with reduced motion.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = join(import.meta.dirname, '..', '..', 'src', 'webview');
/** Every file under src/webview, as a path relative to it. */
const FILES = readdirSync(DIR, { recursive: true, encoding: 'utf8' });
const sheets = FILES.filter((file) => file.endsWith('.css'));
const css = readFileSync(join(DIR, 'styles.css'), 'utf8');

/** The CSS named colours and the system colours (CSS Color 4), lower case. */
const NAMED_COLORS = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet
  brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue
  darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange
  darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise
  darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen
  fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred
  indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
  lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen
  lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta
  maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
  navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
  paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red
  rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue
  slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
  whitesmoke yellow yellowgreen accentcolor accentcolortext activetext buttonborder buttonface
  buttontext canvas canvastext field fieldtext graytext highlight highlighttext linktext mark
  marktext selecteditem selecteditemtext visitedtext activeborder activecaption appworkspace
  background buttonhighlight buttonshadow captiontext inactiveborder inactivecaption
  inactivecaptiontext infobackground infotext menu menutext scrollbar threeddarkshadow threedface
  threedhighlight threedlightshadow threedshadow window windowframe windowtext`.split(/\s+/),
);

/** The declarations of a style sheet, `property: value`, with or without a trailing `;`. */
function declarations(sheet: string): [property: string, value: string][] {
  const plain = sheet.replace(/\/\*[\s\S]*?\*\//g, '');
  const found: [string, string][] = [];
  // The innermost blocks hold the declarations; @media blocks only nest rules.
  for (const [, body = ''] of plain.matchAll(/\{([^{}]*)\}/g)) {
    for (const declaration of body.split(';')) {
      const colon = declaration.indexOf(':');
      if (colon < 0) continue;
      found.push([declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim()]);
    }
  }
  return found;
}

/**
 * The hard-coded colours of a style sheet, `property: value` for each, in any property: a hex
 * colour, a colour function, a named or system colour, or a var() that is not --vscode-*.
 */
export function hardCodedColors(sheet: string): string[] {
  const found: string[] = [];
  for (const [property, value] of declarations(sheet)) {
    // Property names (white-space, ...) are no colours: only the value counts.
    const words = value
      .replace(/var\(\s*--vscode-[\w-]+\s*,?/g, ' ')
      .split(/[\s(),/]+/)
      .map((word) => word.toLowerCase());
    if (
      /#[0-9a-f]{3,8}\b/i.test(value) ||
      /\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(/i.test(value) ||
      /var\(\s*--(?!vscode-)/.test(value) ||
      words.some((word) => NAMED_COLORS.has(word))
    ) {
      found.push(`${property}: ${value}`);
    }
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

  it('finds a colour in any property, also without a trailing semicolon', () => {
    for (const sheet of [
      'a { text-shadow: 0 0 2px red; }',
      'a { background-image: linear-gradient(red, blue); }',
      'a { border-block-end: 1px solid red; }',
      'a { -webkit-text-fill-color: white; }',
      'a { color: Canvas; }',
      'a { color: red }',
      '@media (x) { a { box-shadow: 0 0 0 1px hsl(0 0% 0%) } }',
      'a { mask: url(x) #fff; }',
    ]) {
      expect(hardCodedColors(sheet), sheet).toHaveLength(1);
    }
    expect(
      hardCodedColors('a { white-space: pre-wrap; font-weight: normal; outline: none }'),
    ).toEqual([]);
  });

  it('has no hard-coded colour: all come from --vscode-* variables', () => {
    expect(sheets).toContain('styles.css');
    for (const sheet of sheets) {
      expect(hardCodedColors(readFileSync(join(DIR, sheet), 'utf8')), sheet).toEqual([]);
    }
  });

  it('sets no colour or style in the components: the style sheet does', () => {
    // The one exception: the three spacers of the virtualizer get their height inline (layout, no
    // colour), in history.tsx.
    const spacer =
      /style=\{\{ height: `\$\{String\((drawn\.before|drawn\.after|item\.gap)\)\}px` \}\}/g;
    for (const file of FILES.filter((name) => /\.tsx?$/.test(name))) {
      const code = readFileSync(join(DIR, file), 'utf8');
      expect(code, file).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
      if (file === 'history.tsx') expect(code.match(spacer)).toHaveLength(3);
      expect(code.replace(file === 'history.tsx' ? spacer : /$^/, ''), file).not.toMatch(
        /\bstyle=|\.style\b/,
      );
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
