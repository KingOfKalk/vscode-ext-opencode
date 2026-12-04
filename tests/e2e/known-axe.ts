// Serious axe findings that are known and left for a decision: colours the style sheets take from
// VS Code variables that, in one of the real themes, do not reach 4.5:1 on the background they are
// drawn on, where another colour would part from how VS Code colours the same thing (issue #99).
// Nothing else is allowed: a new critical or serious finding fails the test, and so does an entry
// of this list that no longer occurs (remove it with the fix). An entry names the exact node: the
// element, the state it shows and the colour pair axe measured, so a contrast drop of another
// status, state or theme colour is a new finding. Test code only.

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
  /** For contrast axe could not decide: why, its message key (`bgOverlap`, `pseudoContent`). */
  reason?: string;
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

/**
 * The line numbers of a code block take VS Code's own colour of line numbers. On the code block it
 * is below 4.5:1 in Dark Modern and Light Modern; in VS Code's editor it is too in Dark Modern
 * (3.59:1 on the editor background) and only just above in Light Modern (4.59:1). Another colour
 * would no longer look like VS Code's line numbers: that is the owner's decision (issue #99), and
 * until then they are listed here. The high contrast themes reach 21:1 and 13:1.
 */
const LINE_NUMBERS = (fixture: string): KnownFinding[] => [
  {
    theme: 'dark-modern',
    fixture,
    rule: 'color-contrast',
    target: /(^|> )\.oc-code-gutter(\[|$)/,
    fg: '#6e7681',
    bg: '#2b2b2b',
    reason: 'line numbers: editorLineNumber.foreground on the code block, 3.08:1 (owner decision)',
  },
  {
    theme: 'light-modern',
    fixture,
    rule: 'color-contrast',
    target: /(^|> )\.oc-code-gutter(\[|$)/,
    fg: '#6e7681',
    bg: '#f8f8f8',
    reason: 'line numbers: editorLineNumber.foreground on the code block, 4.32:1 (owner decision)',
  },
];

export const KNOWN_FINDINGS: KnownFinding[] = [...LINE_NUMBERS('turn'), ...LINE_NUMBERS('colours')];

/** A decision on contrast axe could not decide (`incomplete`): why, for which elements. */
export interface IncompleteDecision {
  /** axe's message key. */
  reason: string;
  /** The `data-oc-id`s of the elements it covers. */
  ids: string[];
  decision: string;
}

/**
 * The contrast axe could not decide in the fixtures, each decided (issue #99). Anything else fails
 * the test: a new element, or a new reason (an overlap, a background image, a pseudo-element).
 */
export const INCOMPLETE_DECISIONS: IncompleteDecision[] = [
  {
    reason: 'elmPartiallyObscured',
    ids: [
      'chat.md-paragraph',
      'chat.md-strong',
      'chat.permission-action',
      'chat.permission-count',
      'chat.permission-deny-hint',
      'chat.permission-more',
      'chat.permission-patterns-label',
      'chat.permission-subagent',
      'chat.permission-targets-label',
      'chat.tool-name',
      'chat.tool-status',
      'chat.tool-target',
    ],
    decision:
      'part of it is scrolled out of its scroll container (the history, the pending cards) or cut ' +
      'by its row (a long tool target): axe cannot see all of its background. The same element in ' +
      'the same colours is in full view in another state (turn, pending, colours), where axe decides ' +
      'it. "and N more" (chat.permission-more) always ends a list that scrolls; it is a card label ' +
      '(oc-card-label) as the labels of targets and patterns, which axe decides in full view',
  },
  {
    reason: 'shortTextContent',
    ids: ['chat.code-gutter'],
    decision:
      'the line number of a code block of one line: one character, which axe does not decide. Its ' +
      'colours are those of the line numbers above (owner decision)',
  },
];

/** The decision on an undecided contrast node, if there is one. */
export function decideIncomplete(node: Finding): string | undefined {
  const id = /data-oc-id="([^"]+)"/.exec(node.html)?.[1];
  return INCOMPLETE_DECISIONS.find(
    (entry) => entry.reason === node.reason && id !== undefined && entry.ids.includes(id),
  )?.decision;
}
