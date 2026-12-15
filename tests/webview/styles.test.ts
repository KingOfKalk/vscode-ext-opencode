// SPEC-CHAT-17: every colour of the chat editor comes from a --vscode-* variable, the fonts from
// --vscode-font-* and --vscode-editor-font-* (through the --oc-font-* tokens); SPEC-PLAT-03: no
// animation with reduced motion. Stylelint (stylelint.config.mjs) checks sizes and order.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = join(import.meta.dirname, '..', '..', 'src', 'webview');
/** Every file under src/webview, as a path relative to it. */
const FILES = readdirSync(DIR, { recursive: true, encoding: 'utf8' });
const sheets = FILES.filter((file) => file.endsWith('.css'));
const INDEX = join('styles', 'index.css');
const TOKENS = join('styles', 'tokens.css');
/** All style sheets, one after the other. */
const css = sheets.map((sheet) => readFileSync(join(DIR, sheet), 'utf8')).join('\n');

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

/**
 * The declarations of a style sheet, `property: value`, with or without a trailing `;`, also
 * those of a rule that nests other rules: the text before a `{` is a selector or an at-rule, the
 * text before a `;` or `}` a declaration.
 */
export function declarations(sheet: string): [property: string, value: string][] {
  const plain = sheet.replace(/\/\*[\s\S]*?\*\//g, '');
  const found: [string, string][] = [];
  let text = '';
  for (const char of plain) {
    if (char === '{') {
      text = '';
    } else if (char === ';' || char === '}') {
      const colon = text.indexOf(':');
      // Outside a block (`@import ...;`) there is no declaration.
      if (colon >= 0 && !text.trim().startsWith('@')) {
        found.push([text.slice(0, colon).trim(), text.slice(colon + 1).trim()]);
      }
      text = '';
    } else {
      text += char;
    }
  }
  return found;
}

/** The tokens (tokens.css) and their values. */
const tokens = new Map(
  declarations(readFileSync(join(DIR, TOKENS), 'utf8')).filter(([name]) => name.startsWith('--')),
);

/**
 * The hard-coded colours of a style sheet, `property: value` for each, in any property: a hex
 * colour, a colour function, a named or system colour, or a var() that is neither --vscode-* nor
 * a token (--oc-*). A token is checked where it is defined, so it can only hold a --vscode-*
 * colour.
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
      /var\(\s*--(?!vscode-|oc-)/.test(value) ||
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
      // Nesting: the declarations of a rule before and after the rules it nests.
      'a { color: red; &:hover { margin: 0; } }',
      'a { &:hover { margin: 0; } color: red }',
      'a { margin: 0; & b { color: var(--other) } }',
    ]) {
      expect(hardCodedColors(sheet), sheet).toHaveLength(1);
    }
    expect(
      hardCodedColors('a { white-space: pre-wrap; font-weight: normal; outline: none }'),
    ).toEqual([]);
    expect(
      hardCodedColors('a { &:hover { padding: var(--oc-space-1) } } :root { --oc-x: 2px; }'),
    ).toEqual([]);
  });

  it('has no hard-coded colour: all come from --vscode-* variables', () => {
    expect(sheets).toContain(INDEX);
    expect(declarations(css).length).toBeGreaterThan(300);
    for (const sheet of sheets) {
      expect(hardCodedColors(readFileSync(join(DIR, sheet), 'utf8')), sheet).toEqual([]);
    }
  });

  it('bundles every sheet through the index, the tokens first', () => {
    const imports = [
      ...readFileSync(join(DIR, INDEX), 'utf8').matchAll(/@import url\('\.\/([\w-]+\.css)'\);/g),
    ].map((match) => join('styles', match[1] ?? ''));
    expect(imports[0]).toBe(TOKENS);
    expect([...imports].sort()).toEqual(sheets.filter((sheet) => sheet !== INDEX).sort());
  });

  it('uses only tokens that are defined, in tokens.css or in the rule that sets them', () => {
    const defined = new Set(
      declarations(css)
        .map(([property]) => property)
        .filter((property) => property.startsWith('--oc-')),
    );
    expect(tokens.size).toBeGreaterThan(10);
    const used = new Set([...css.matchAll(/var\(\s*(--oc-[\w-]+)/g)].map((match) => match[1]));
    for (const token of used) expect(defined, token).toContain(token);
  });

  it('sets no colour or style in the components: the style sheet does', () => {
    // The one exception: the three spacers of the virtualizer get their height inline (layout, no
    // colour), in history.tsx.
    // The other: the hidden copy of the input box's text that finds the caret's line
    // (input/recallField.ts, SPEC-CHAT-18) takes the font of the text area and its width from the
    // script, and nothing else: its position, wrapping and visibility are the style sheet's
    // (`.oc-measure`).
    const measure = 'input/recallField.ts';
    const measureStyles = [
      'mirror.style.setProperty(property, computed.getPropertyValue(property));',
      'mirror.style.width = `${String(field.clientWidth)}px`;',
    ];
    // And the drawn diagram's box (diagram.tsx, SPEC-CHAT-10): its height, the SVG's and a scroll
    // bar's rounded up to the grid unit, which only the script knows.
    const diagram = 'diagram.tsx';
    const diagramStyle =
      'element.style.height = `calc(round(up, ${total}, var(--oc-grid)) - ${String(bar)}px)`;';
    const spacer =
      /style=\{\{ height: `\$\{String\((drawn\.before|drawn\.after|item\.gap)\)\}px` \}\}/g;
    // The dev tools (SPEC-DIST-06) style their overlay from the script, in the dev build only;
    // dev-tools.test.tsx checks that they add no style sheet.
    for (const file of FILES.filter((name) => /\.tsx?$/.test(name) && !name.startsWith('dev/'))) {
      const code = readFileSync(join(DIR, file), 'utf8');
      expect(code, file).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
      if (file === 'history.tsx') expect(code.match(spacer)).toHaveLength(3);
      let rest = code.replace(file === 'history.tsx' ? spacer : /$^/, '');
      if (file === measure) {
        for (const statement of measureStyles) {
          expect(code, file).toContain(statement);
          rest = rest.replace(statement, '');
        }
      }
      if (file === diagram) {
        expect(code, file).toContain(diagramStyle);
        rest = rest.replace(diagramStyle, '');
      }
      expect(rest, file).not.toMatch(/\bstyle=|\.style\b/);
      // Text is never set as HTML (SPEC-CHAT-03 AC-3).
      expect(code, file).not.toMatch(
        /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML/,
      );
    }
  });

  it('takes the fonts from VS Code: UI font for text, editor font for code', () => {
    expect(tokens.get('--oc-font-family')).toBe('var(--vscode-font-family)');
    expect(tokens.get('--oc-font-size')).toBe('var(--vscode-font-size)');
    expect(tokens.get('--oc-font-mono')).toBe('var(--vscode-editor-font-family)');
    expect(tokens.get('--oc-font-size-mono')).toBe('var(--vscode-editor-font-size)');
    expect(css).toMatch(/font-family: var\(--oc-font-family\)/);
    expect(css).toMatch(/font-size: var\(--oc-font-size\)/);
    expect(css).toMatch(/font-family: var\(--oc-font-mono\)/);
    expect(css).toMatch(/font-size: var\(--oc-font-size-mono\)/);
    // Every font family is VS Code's, directly or through a token.
    const families = declarations(css)
      .filter(([property]) => property === 'font-family')
      .map(([, value]) =>
        value.replace(/^var\((--oc-font-[\w-]+)\)$/, (_, token: string) => tokens.get(token) ?? ''),
      );
    expect(families.length).toBeGreaterThan(3);
    for (const family of families) expect(family).toMatch(/^var\(--vscode-/);
    // Every font size is VS Code's, through a token, or inherited.
    for (const [property, value] of declarations(css)) {
      if (property === 'font-size')
        expect(value).toMatch(/^(var\(--oc-font-size[\w-]*\)|inherit)$/);
    }
  });

  it('uses the high contrast border and focus colours (SPEC-CHAT-17)', () => {
    expect(css).toMatch(/outline: 1px solid var\(--vscode-focusBorder\)/);
    expect(css).toContain('var(--vscode-contrastBorder');
  });

  it('outlines the history only on keyboard focus (#90, SPEC-PLAT-02)', () => {
    // jsdom draws no focus rings, so the rule is checked here; the browser's :focus-visible
    // heuristic (keyboard yes, mouse click no) is covered by the E2E tests later.
    const base = readFileSync(join(DIR, 'styles', 'base.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const outlined = [...base.matchAll(/([^{}]+)\{[^{}]*outline:\s*1px solid[^{}]*\}/g)].flatMap(
      (match) => (match[1] ?? '').split(',').map((selector) => selector.trim()),
    );
    expect(outlined).toContain(':focus-visible');
    // Plain :focus also matches a mouse click: no sheet may outline the history with it.
    expect(css).not.toMatch(/\.oc-history[^{,]*:focus(?![-\w])/);
    expect(outlined.filter((selector) => /:focus(?![-\w])/.test(selector))).toEqual([]);
  });

  it('grows the text area with its content up to ten lines, then scrolls', () => {
    // jsdom has no layout, so the growth itself is the browser's: this checks the rule.
    const input = readFileSync(join(DIR, 'styles', 'input.css'), 'utf8');
    const rule = /\n\.oc-input \{([\s\S]*?)\n\}/.exec(input)?.[1] ?? '';
    // The rule's own declarations, before its nested rules (`&:placeholder-shown`, ...).
    const props = new Map(declarations(rule.split(/\n {2}&/)[0] ?? ''));
    expect(props.get('field-sizing')).toBe('content');
    expect(props.get('max-height')).toContain('var(--oc-input-max-lines) * 1lh');
    expect(props.get('overflow-y')).toBe('auto');
    expect(tokens.get('--oc-input-max-lines')).toBe('10');
    // Empty, it is one line high whatever its hint, the hint on one line (#202): the hint follows
    // the state and must not move the layout (the browser check is in session-keys.spec.ts).
    const empty = new Map(
      declarations(/\n {2}&:placeholder-shown \{([\s\S]*?)\n {2}\}/.exec(rule)?.[1] ?? ''),
    );
    expect(empty.get('field-sizing')).toBe('fixed');
    expect(empty.get('height')).toBe(props.get('min-height'));
    const hint = new Map(
      declarations(/\n {2}&::placeholder \{([\s\S]*?)\n {2}\}/.exec(rule)?.[1] ?? ''),
    );
    expect(hint.get('white-space')).toBe('nowrap');
  });

  it('shows Copy of a code block on hover and keyboard focus, hidden by opacity only (#44)', () => {
    // jsdom has no :hover or layout, so the rule is checked here; the tab order in the rendering.
    const code = readFileSync(join(DIR, 'styles', 'code.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const rule = (selector: string) =>
      new Map(declarations(new RegExp(`\\n${selector} \\{([^}]*)\\}`).exec(code)?.[1] ?? ''));
    expect(rule('\\.oc-copy-button').get('opacity')).toBe('0');
    expect(
      rule(
        [
          '\\.oc-code-block:hover \\.oc-copy-button,',
          '\\.oc-code-block:focus-within \\.oc-copy-button,',
          "\\.oc-copy-button\\[data-oc-state='copied'\\]",
        ].join('\\n'),
      ).get('opacity'),
    ).toBe('1');
    // Nothing takes it out of the tab order or the accessibility tree.
    for (const [property, value] of declarations(code)) {
      expect(`${property}: ${value}`).not.toMatch(
        /^(display: none|visibility: hidden|pointer-events: none)$/,
      );
    }
  });

  it('draws the check of a copied code block green, in a colour a light theme sets dark enough (#107)', () => {
    // jsdom computes no custom property, so the rules are checked here; the contrast, in the E2E tests.
    const code = readFileSync(join(DIR, 'styles', 'code.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const colour = (selector: string) =>
      new RegExp(`\\n${selector} \\{\\s*color: ([^;]*);`).exec(code)?.[1]?.replace(/\s+/g, ' ');
    expect(colour("\\.oc-copy-button\\[data-oc-state='copied'\\]")).toBe(
      'var(--vscode-testing-iconPassed, var(--vscode-gitDecoration-untrackedResourceForeground))',
    );
    // Light Modern sets passed tests to #73c991, 1.9:1 on a code block: light themes take another.
    expect(colour("body\\.vscode-light \\.oc-copy-button\\[data-oc-state='copied'\\]")).toBe(
      'var( --vscode-gitDecoration-untrackedResourceForeground, var(--vscode-debugTokenExpression-number) )',
    );
    // "Copied" keeps its colour: no rule colours the status.
    expect(code).not.toMatch(/\.oc-copy-status[^{]*\{[^}]*color/);
  });

  it('draws the connector of a running subagent as decoration: a "╰" with an empty alternative text (#327)', () => {
    // jsdom draws no pseudo-element, so the rules are checked here; the drawn connector is in the E2E tests.
    const sheet = readFileSync(join(DIR, 'styles', 'agents.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const rule = (selector: string) =>
      new Map(declarations(new RegExp(`\\n${selector} \\{([^}]*)\\}`).exec(sheet)?.[1] ?? ''));
    const connector = rule('\\.oc-agents-row::before');
    expect(connector.get('content')).toBe("'╰' / ''");
    expect(connector.get('color')).toBe(
      'var(--vscode-tree-indentGuidesStroke, var(--vscode-descriptionForeground))',
    );
    // It keeps its width on the grid and does not shrink or wrap away from its row.
    expect(connector.get('flex')).toBe('none');
    expect(connector.get('width')).toBe('var(--oc-indent)');
    expect(connector.get('white-space')).toBe('nowrap');
    expect(rule("\\[data-oc-state='active'\\] > \\.oc-agents-row::before").get('color')).toBe(
      'inherit',
    );
  });

  it('defines no VS Code variable: the theme sets them', () => {
    for (const [property] of declarations(css)) expect(property).not.toMatch(/^--vscode-/);
  });

  it('keeps the dots in their colours in forced colours (high contrast in Windows)', () => {
    expect(css).toMatch(
      /@media \(forced-colors: active\) \{\s*\.oc-dot \{\s*forced-color-adjust: none;/,
    );
  });

  it('turns animations off with reduced motion, VS Code setting or system (SPEC-PLAT-03)', () => {
    expect(css).toMatch(/body\.vscode-reduce-motion \*[\s\S]*?animation: none !important/);
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?animation: none !important/,
    );
  });
});
