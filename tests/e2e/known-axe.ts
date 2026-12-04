// Serious axe findings that are known and left for a decision, and the contrast axe could not
// decide (`incomplete`) with what was decided about it (issue #99). Nothing else is allowed: a new
// critical or serious finding fails the test, so does undecided contrast without a decision, and so
// does an entry of either list that no longer occurs in its theme and fixture (remove it with the
// fix). An entry names the exact node: the element, the theme, the fixture and the colour pair axe
// measured, so a contrast drop of another element, state or theme colour is a new finding. The
// axe lists are empty: every contrast of text in the fixtures is decided and passes; focus rings
// below 3:1 left for a decision are at the end. Test code only.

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

/** Where an entry applies: `slug` of the theme (tests/e2e/themes.ts), the fixture (fixtures.ts). */
interface Scope {
  theme: string;
  fixture: string;
}

export interface KnownFinding extends Scope {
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

export const KNOWN_FINDINGS: KnownFinding[] = [];

/** A decision on contrast axe could not decide (`incomplete`) in one theme and fixture. */
export interface IncompleteDecision extends Scope {
  /** axe's message key. */
  reason: string;
  /** The `data-oc-id` of the element. */
  id: string;
  /** The colours axe measured, if it got that far. */
  fg?: string;
  bg?: string;
  decision: string;
}

/**
 * Contrast axe could not decide, decided by hand. Part of an element out of view
 * (`elmPartiallyObscured`) needs no entry: the test scrolls it into view and lets axe decide it
 * there (chat.spec.ts).
 */
export const INCOMPLETE_DECISIONS: IncompleteDecision[] = [];

/** The `data-oc-id` of the element, from its opening tag only. */
export const ocId = (html: string): string | undefined =>
  /^<[^>]*\sdata-oc-id="([^"]+)"/.exec(html)?.[1];

export function isDecided(entry: IncompleteDecision, node: Finding): boolean {
  return (
    entry.reason === node.reason &&
    entry.id === ocId(node.html) &&
    entry.fg === node.fg &&
    entry.bg === node.bg
  );
}

/**
 * A focus ring of a button below 3:1 to the background next to it (chat.spec.ts, button states),
 * known and left for a decision. Scoped like the findings: theme, buttons, the ring's colour and
 * the background's, so a ring on another background is a new failure; an entry none of whose
 * buttons shows it any more fails too.
 */
export interface KnownFocusRing {
  theme: string;
  /** The `data-oc-id`s of the buttons. */
  ids: string[];
  ring: string;
  against: string;
  /** What it is, and the ratio. */
  reason: string;
}

/**
 * Dark Modern's focus border colour (#0078d4) is below 3:1 on its input background (#313131) and
 * on its error background (#5a1d1d): VS Code's own input box has the same ring on the same
 * background when it has the focus. Another colour would part from VS Code's focus colour: the
 * owner's decision (issue #99). So is the ring of Copy hovered and focused at once (issue #108): it
 * lies on the button's toolbar hover background (#3a3b3b), as on VS Code's own toolbar buttons. The
 * other three themes reach 3:1 everywhere.
 */
export const KNOWN_FOCUS_RINGS: KnownFocusRing[] = [
  {
    theme: 'dark-modern',
    ids: ['chat.send', 'chat.stop'],
    ring: '#0078d4',
    against: '#313131',
    reason: 'focusBorder next to input.background (the input box), 2.87:1 (owner decision)',
  },
  {
    theme: 'dark-modern',
    ids: [
      'chat.retry-message',
      'chat.compact-and-retry',
      'chat.permission-deny-all',
      'chat.permission-confirm-cancel',
    ],
    ring: '#0078d4',
    against: '#5a1d1d',
    reason:
      'focusBorder next to inputValidation.errorBackground (an error block, the deny ' +
      'confirmation), 2.85:1 (owner decision)',
  },
  {
    theme: 'dark-modern',
    ids: ['chat.copy-code'],
    ring: '#0078d4',
    against: '#3a3b3b',
    reason:
      'focusBorder on toolbar.hoverBackground over a code block (Copy hovered and focused), ' +
      "2.49:1, as on VS Code's toolbar buttons (left for the owner)",
  },
];

/**
 * An icon below 3:1 to its background (WCAG 1.4.11; chat.spec.ts measures every codicon, axe does
 * not), known and left for a decision: where VS Code's own colour for the same icon is below 3:1
 * too, another colour would part from it (issue #108). Scoped like the findings: theme, fixture,
 * the icon and both colours as measured (`#rrggbb`), and `hovered` for an icon in a hovered button
 * (the button states test), so another icon, colour or background is a new failure; an entry that
 * no longer occurs fails too.
 */
export interface KnownIcon extends Scope {
  /** The `data-oc-id` of the icon. */
  id: string;
  fg: string;
  bg: string;
  hovered?: true;
  /** What it is, and the ratio. */
  reason: string;
}

export const KNOWN_ICONS: KnownIcon[] = [];

/**
 * Buttons whose dashed hover line (high contrast, issue #108) lies under the focus ring when they
 * are hovered and focused at once: the ring is drawn on their edge (1px, offset -1px, base.css), in
 * the colour of the line (`contrastActiveBorder` is `focusBorder` in both high contrast themes), so
 * only the ring shows; the ring wins, as in VS Code's lists. Moving the ring off the edge is left
 * for the owner. A button not listed whose line is hidden fails, and so does an entry none of whose
 * buttons hides it any more (chat.spec.ts, button states).
 */
export interface HoverUnderRing {
  theme: string;
  /** The `data-oc-id`s of the buttons. */
  ids: string[];
  reason: string;
}

const ON_THE_EDGE = [
  'chat.copy-code',
  'chat.reasoning-toggle',
  'chat.tool-toggle',
  'chat.unknown-toggle',
];

export const HOVER_UNDER_RING: HoverUnderRing[] = ['hc-dark', 'hc-light'].map((theme) => ({
  theme,
  ids: ON_THE_EDGE,
  reason: 'Copy and the toggles: the focus ring on the edge covers the hover line (owner decision)',
}));

/**
 * The icons each fixture must show drawn and measured (not hidden, not only in an inactive
 * control) in every real theme, and those of the hovered buttons (`buttons`, the button states
 * test): together every `chat.*-icon` of docs/ui-elements.md (tests/unit/e2e-colors.test.ts). An
 * icon the check stops finding (an icon element that gets a child, a renamed icon font) fails.
 */
export const EXPECTED_ICONS: Record<string, string[]> = {
  turn: [
    'chat.disclosure-icon',
    'chat.status-icon',
    'chat.stop-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  pending: [
    'chat.disclosure-icon',
    'chat.permission-icon',
    'chat.status-icon',
    'chat.stop-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  'many-pending': ['chat.permission-icon', 'chat.status-icon', 'chat.stop-icon'],
  error: ['chat.error-icon', 'chat.status-icon', 'chat.stop-icon'],
  interrupted: [
    'chat.disclosure-icon',
    'chat.status-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  connection: ['chat.status-icon'],
  history: ['chat.jump-icon', 'chat.status-icon'],
  quotes: ['chat.status-icon'],
  colours: [
    'chat.copy-icon',
    'chat.disclosure-icon',
    'chat.status-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  buttons: [
    'chat.copy-icon',
    'chat.disclosure-icon',
    'chat.jump-icon',
    'chat.stop-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
};
