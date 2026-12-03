// Serious axe findings that exist today and are not fixed by the pull request that added the E2E
// job (#82): colours the style sheets take from VS Code variables that, in Dark Modern or Light
// Modern, do not reach 4.5:1 on the background they are drawn on. Fixing each is a design choice
// (another variable, or the colour for the icon only), so they are listed here and nothing else
// is allowed: a new critical or serious finding fails the test, and so does an entry of this list
// that no longer occurs (remove it with the fix). Test code only.

export interface KnownFinding {
  /** `slug` of the theme (tests/e2e/themes.ts), the fixture (tests/e2e/fixtures.ts). */
  theme: string;
  fixture: string;
  rule: string;
  /** Matches the target selector axe reports. */
  target: RegExp;
  /** The colours and ratios the finding was made with. */
  reason: string;
}

export const KNOWN_FINDINGS: KnownFinding[] = [
  {
    theme: 'dark-modern',
    fixture: 'turn',
    rule: 'color-contrast',
    target: /^\.oc-code-gutter$/,
    reason: 'line numbers: editorLineNumber.foreground #6e7681 on #2b2b2b, 3.08:1',
  },
  {
    theme: 'light-modern',
    fixture: 'turn',
    rule: 'color-contrast',
    target: /^\.oc-code-gutter$/,
    reason: 'line numbers: editorLineNumber.foreground #6e7681 on #f8f8f8, 4.32:1',
  },
  {
    theme: 'light-modern',
    fixture: 'turn',
    rule: 'color-contrast',
    target: /> \.oc-tool-status/,
    reason: 'status "Failed" of a tool call: errorForeground #f85149 on #ffffff, 3.35:1',
  },
  {
    theme: 'light-modern',
    fixture: 'pending',
    rule: 'color-contrast',
    target: /> \.oc-tool-status/,
    reason: 'status "Failed" of a tool call: errorForeground #f85149 on #ffffff, 3.35:1',
  },
  {
    theme: 'light-modern',
    fixture: 'turn',
    rule: 'color-contrast',
    target: /^\.hljs-(built_in|number|variable)$/,
    reason:
      'code tokens: symbolIcon.classForeground #d67e00 2.88:1, debugTokenExpression.number #098658 4.33:1, symbolIcon.variableForeground #007acc 4.24:1, all on #f8f8f8',
  },
  {
    theme: 'dark-modern',
    fixture: 'error',
    rule: 'color-contrast',
    target: /^#oc-cause-/,
    reason:
      'error cause: errorForeground #f85149 on inputValidation.errorBackground #5a1d1d, 3.84:1',
  },
  {
    theme: 'light-modern',
    fixture: 'error',
    rule: 'color-contrast',
    target: /^#oc-cause-/,
    reason:
      'error cause: errorForeground #f85149 on inputValidation.errorBackground #f2dede, 2.59:1',
  },
  {
    theme: 'light-modern',
    fixture: 'connection',
    rule: 'color-contrast',
    target: /chat\.connection-text/,
    reason:
      'connection text: editorWarning.foreground #bf8803 3.11:1 and errorForeground #f85149 3.35:1 on #ffffff',
  },
];
