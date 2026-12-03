// Serious axe findings that exist today and are not fixed by the pull request that added the E2E
// job (#82): colours the style sheets take from VS Code variables that, in Dark Modern or Light
// Modern, do not reach 4.5:1 on the background they are drawn on. Fixing each is a design choice
// (another variable, or the colour for the icon only), so they are listed here and nothing else
// is allowed: a new critical or serious finding fails the test, and so does an entry of this list
// that no longer occurs (remove it with the fix). An entry names the exact node: the element, the
// state it shows and the colour pair axe measured, so a contrast drop of another status, state or
// theme colour is a new finding. Test code only.

/** One node of an axe finding. */
export interface Finding {
  rule: string;
  impact: string;
  help: string;
  /** The selector axe reports. */
  target: string;
  /** The element's markup (its opening tag, with `data-oc-id` and `data-oc-state`). */
  html: string;
  /** For `color-contrast`: the colours axe measured, `#rrggbb`. */
  fg?: string;
  bg?: string;
}

export interface KnownFinding {
  /** `slug` of the theme (tests/e2e/themes.ts), the fixture (tests/e2e/fixtures.ts). */
  theme: string;
  fixture: string;
  rule: string;
  /** Matches the target selector axe reports. */
  target: RegExp;
  /** Matches the markup of the element, where the target does not say what state it shows. */
  html?: RegExp;
  /** `color-contrast` only. */
  fg?: string;
  bg?: string;
  /** What it is, and the ratio. */
  reason: string;
}

export function isKnown(entry: KnownFinding, finding: Finding): boolean {
  return (
    entry.rule === finding.rule &&
    entry.target.test(finding.target) &&
    (entry.html?.test(finding.html) ?? true) &&
    entry.fg === finding.fg &&
    entry.bg === finding.bg
  );
}

/** The status span of a tool call says "Failed" (it carries no state attribute of its own). */
const FAILED = /Failed<\/span>$/;
const CAUSE = { target: /^#oc-cause-/, html: /data-oc-id="chat\.error-cause"/ };

export const KNOWN_FINDINGS: KnownFinding[] = [
  ...['dark-modern', 'light-modern'].map((theme): KnownFinding => ({
    theme,
    fixture: 'pending',
    rule: 'scrollable-region-focusable',
    target: /^li\[data-oc-id="chat\.permission-target"\]:nth-child\(1\)$/,
    reason:
      'a permission target longer than the lines a card shows scrolls inside its card and cannot be reached by keyboard',
  })),
  {
    theme: 'dark-modern',
    fixture: 'turn',
    rule: 'color-contrast',
    target: /^\.oc-code-gutter$/,
    fg: '#6e7681',
    bg: '#2b2b2b',
    reason: 'line numbers: editorLineNumber.foreground on the code block, 3.08:1',
  },
  {
    theme: 'light-modern',
    fixture: 'turn',
    rule: 'color-contrast',
    target: /^\.oc-code-gutter$/,
    fg: '#6e7681',
    bg: '#f8f8f8',
    reason: 'line numbers: editorLineNumber.foreground on the code block, 4.32:1',
  },
  {
    theme: 'light-modern',
    fixture: 'turn',
    rule: 'color-contrast',
    target: /> \.oc-tool-status/,
    html: FAILED,
    fg: '#f85149',
    bg: '#ffffff',
    reason: 'status "Failed" of a tool call: errorForeground on the page, 3.35:1',
  },
  {
    theme: 'light-modern',
    fixture: 'pending',
    rule: 'color-contrast',
    target: /> \.oc-tool-status/,
    html: FAILED,
    fg: '#f85149',
    bg: '#ffffff',
    reason: 'status "Failed" of a tool call: errorForeground on the page, 3.35:1',
  },
  {
    theme: 'light-modern',
    fixture: 'turn',
    rule: 'color-contrast',
    target: /^\.hljs-built_in$/,
    fg: '#d67e00',
    bg: '#f8f8f8',
    reason: 'code token: symbolIcon.classForeground on the code block, 2.88:1',
  },
  {
    theme: 'light-modern',
    fixture: 'turn',
    rule: 'color-contrast',
    target: /^\.hljs-number$/,
    fg: '#098658',
    bg: '#f8f8f8',
    reason: 'code token: debugTokenExpression.number on the code block, 4.33:1',
  },
  {
    theme: 'light-modern',
    fixture: 'turn',
    rule: 'color-contrast',
    target: /^\.hljs-variable$/,
    fg: '#007acc',
    bg: '#f8f8f8',
    reason: 'code token: symbolIcon.variableForeground on the code block, 4.24:1',
  },
  ...['error', 'history'].flatMap((fixture): KnownFinding[] => [
    {
      ...CAUSE,
      theme: 'dark-modern',
      fixture,
      rule: 'color-contrast',
      fg: '#f85149',
      bg: '#5a1d1d',
      reason: 'error cause: errorForeground on inputValidation.errorBackground, 3.84:1',
    },
    {
      ...CAUSE,
      theme: 'light-modern',
      fixture,
      rule: 'color-contrast',
      fg: '#f85149',
      bg: '#f2dede',
      reason: 'error cause: errorForeground on inputValidation.errorBackground, 2.59:1',
    },
  ]),
  {
    theme: 'light-modern',
    fixture: 'connection',
    rule: 'color-contrast',
    target: /chat\.connection-text/,
    fg: '#bf8803',
    bg: '#ffffff',
    reason: 'connection text, disconnected: editorWarning.foreground on the page, 3.11:1',
  },
  {
    theme: 'light-modern',
    fixture: 'connection',
    rule: 'color-contrast',
    target: /chat\.connection-text/,
    fg: '#f85149',
    bg: '#ffffff',
    reason: 'connection text, error: errorForeground on the page, 3.35:1',
  },
];
