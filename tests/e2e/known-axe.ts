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
  /**
   * The `data-oc-id` of the element; with `target`, of the element it is in (the catalogue's
   * name for it, which the test of known-axe.ts checks).
   */
  id: string;
  /**
   * For an element without a `data-oc-id` of its own (a label Mermaid drew): axe's selector, which
   * must start with an ID only the element `id` holds (every ID in a diagram starts with the
   * diagram's `ocdiagram<n>-`, diagram.spec.ts; nothing else in the page has one). Matches only an
   * element without a `data-oc-id`.
   */
  target?: RegExp;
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
export const INCOMPLETE_DECISIONS: IncompleteDecision[] = (
  ['dark-modern', 'light-modern', 'hc-dark', 'hc-light'] as const
).flatMap((theme) => [
  {
    theme,
    fixture: 'approval',
    reason: 'emptyValue',
    id: 'chat.input',
    decision:
      'the empty input box under the open list of the approval mode picker: axe reads no text ' +
      'where the list covers it (an empty input box without the list over it is no finding)',
  },
  {
    theme,
    fixture: 'approval',
    reason: 'bgOverlap',
    id: 'chat.activity-text',
    decision:
      'the activity row under the open list of the approval mode picker: covered, not shown; ' +
      'the same row uncovered is checked in the step before',
  },
  {
    theme,
    fixture: 'pickers',
    reason: 'emptyValue',
    id: 'chat.input',
    decision:
      'the empty input box under the open list of the agent picker (200 agents, the list covers ' +
      'it): axe reads no text where the list covers it (an empty input box without the list over ' +
      'it is no finding)',
  },
  {
    theme,
    fixture: 'model-list',
    reason: 'emptyValue',
    id: 'chat.input',
    decision:
      'the empty input box under the open model list (#204; the list covers it): axe reads no ' +
      'text where the list covers it (an empty input box without the list over it is no finding)',
  },
  {
    theme,
    fixture: 'agents-pill',
    reason: 'emptyValue',
    id: 'chat.input',
    decision:
      'the empty input box under the open list of the running subagents (issue 301; the list ' +
      'covers it): axe reads no text where the list covers it (an empty input box without the ' +
      'list over it is no finding)',
  },
  {
    theme,
    fixture: 'changes',
    reason: 'nonBmp',
    id: 'chat.diff-glyph',
    decision:
      'the "−" (U+2212) of a removed line of a diff (issue 228), which axe takes for an icon and ' +
      'does not measure: hidden from screen readers, in the colour of the line number next to it ' +
      'on the same background, which axe measures and passes',
  },
  {
    theme,
    fixture: 'tool-diffs',
    reason: 'nonBmp',
    id: 'chat.diff-glyph',
    decision:
      'the "−" (U+2212) of a removed line of a diff in a tool row (issue 234), the same as in ' +
      'the changed files (fixture changes): hidden from screen readers, in the colour of the ' +
      'line number next to it on the same background, which axe measures and passes',
  },
  {
    theme,
    fixture: 'review-cards',
    reason: 'nonBmp',
    id: 'chat.diff-glyph',
    decision:
      'the "−" (U+2212) of a removed line of the diff of a held edit on its review card (issue ' +
      '358), the same diff box as in the changed files (fixture changes): hidden from screen ' +
      'readers, in the colour of the line number next to it on the same background, which axe ' +
      'measures and passes',
  },
  {
    theme,
    fixture: 'diagram',
    reason: 'imgNode',
    id: 'chat.diagram',
    target: /^#ocdiagram\d+-/,
    decision:
      'the labels of a drawn Mermaid diagram (SPEC-CHAT-10), HTML in the SVG, where axe finds no ' +
      'background: diagram.spec.ts measures each label against its node in every theme (at least ' +
      '4.5:1)',
  },
]);

/** The `data-oc-id` of the element, from its opening tag only. */
export const ocId = (html: string): string | undefined =>
  /^<[^>]*\sdata-oc-id="([^"]+)"/.exec(html)?.[1];

export function isDecided(entry: IncompleteDecision, node: Finding): boolean {
  return (
    entry.reason === node.reason &&
    (entry.target === undefined
      ? entry.id === ocId(node.html)
      : ocId(node.html) === undefined && entry.target.test(node.target)) &&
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
 * lies on the button's toolbar hover background (#3a3b3b), as on VS Code's own toolbar buttons. So
 * is Revert of a user message hovered and focused (#230, owner sign-off 2026-12-07), on the toolbar
 * hover background over the history (#323233), as the "..." of the session actions over the
 * header. The approval mode picker of the input toolbar (#81) and the `+` of the context chips next
 * to it (issue 168), and the `/` of the slash commands (issue 170), take the first decision over:
 * their ring lies outside the button, also on its toolbar hover background while it is hovered or
 * focused, next to Send on the input background (owner decision, issue 202); so does Queue (issue
 * 193). The other three themes reach 3:1 everywhere.
 */
export const KNOWN_FOCUS_RINGS: KnownFocusRing[] = [
  {
    theme: 'dark-modern',
    ids: [
      'chat.send',
      'chat.queue-button',
      'chat.stop',
      'chat.approval-picker',
      'chat.review-picker',
      'chat.context-add',
      'chat.commands-button',
      'chat.agents-button',
    ],
    ring: '#0078d4',
    against: '#313131',
    reason: 'focusBorder next to input.background (the input box), 2.87:1 (owner decision)',
  },
  {
    theme: 'dark-modern',
    ids: ['chat.retry-message', 'chat.compact-and-retry'],
    ring: '#0078d4',
    against: '#5a1d1d',
    reason:
      'focusBorder next to inputValidation.errorBackground (an error block), 2.85:1 (owner ' +
      'decision)',
  },
  {
    theme: 'dark-modern',
    ids: ['chat.copy-code'],
    ring: '#0078d4',
    against: '#3a3b3b',
    reason:
      'focusBorder on toolbar.hoverBackground over a code block (Copy hovered and focused), ' +
      "2.49:1, as on VS Code's toolbar buttons (owner decision)",
  },
  {
    theme: 'dark-modern',
    ids: ['chat.session-actions'],
    ring: '#0078d4',
    against: '#323233',
    reason:
      'focusBorder on toolbar.hoverBackground over the header (the "..." button of the session ' +
      "actions hovered and focused), 2.82:1, as on VS Code's toolbar buttons (as Copy and the " +
      'approval mode picker)',
  },
  {
    theme: 'dark-modern',
    ids: ['chat.revert'],
    ring: '#0078d4',
    against: '#323233',
    reason:
      'focusBorder on toolbar.hoverBackground over the history (Revert of a user message hovered ' +
      "and focused), 2.82:1, as on VS Code's toolbar buttons (as Copy and the session actions; " +
      'owner sign-off 2026-12-07)',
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
 * The icons each fixture must show drawn and measured (not hidden, not only in an inactive
 * control) in every real theme, and those of the hovered buttons (`buttons`, the button states
 * test): together every `chat.*-icon` of docs/ui-elements.md (tests/webview/e2e-known.test.ts). An
 * icon the check stops finding (an icon element that gets a child, a renamed icon font) fails.
 */
export const EXPECTED_ICONS: Record<string, string[]> = {
  // Review cards (SPEC-CHG-09, issue 358): the card, Open diff, the warnings of a changed file, a
  // change that cannot be shown, a file not to be checked, a file that is not UTF-8 and the
  // overwrite; the calls with their review notes.
  'review-cards': [
    'chat.disclosure-icon',
    'chat.review-card-icon',
    'chat.review-changed-icon',
    'chat.review-lossy-icon',
    'chat.review-missing-icon',
    'chat.review-open-diff-icon',
    'chat.review-overwrite-icon',
    'chat.review-unknown-file-icon',
    'chat.review-unknown-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.stop-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  // The context chips (SPEC-CHAT-09, #168): the `+`, the icon of each kind and the remove buttons.
  'context-chips': [
    'chat.context-add-icon',
    'chat.context-chip-icon',
    'chat.context-chip-remove-icon',
    'chat.status-icon',
  ],
  // The chips of a sent message (SPEC-CHAT-09, issue 195): the icon of each kind.
  'sent-chips': ['chat.user-chip-icon'],
  'file-links': [
    'chat.disclosure-icon',
    'chat.status-icon',
    'chat.tool-file-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  turn: [
    'chat.disclosure-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.stop-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  pending: [
    'chat.disclosure-icon',
    'chat.form-icon',
    'chat.permission-broad-icon',
    'chat.permission-command-icon',
    'chat.permission-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.stop-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  forms: [
    'chat.disclosure-icon',
    'chat.form-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.stop-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  'many-pending': [
    'chat.permission-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.stop-icon',
  ],
  // The cards of subagents (#304): a permission card and a question, as `many-pending` has them.
  'child-requests': [
    'chat.form-icon',
    'chat.permission-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.stop-icon',
  ],
  'shell-pending': [
    'chat.permission-command-icon',
    'chat.permission-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.stop-icon',
  ],
  'shell-pending-1000': [
    'chat.permission-command-icon',
    'chat.permission-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.stop-icon',
  ],
  error: ['chat.error-icon', 'chat.session-actions-icon', 'chat.status-icon', 'chat.stop-icon'],
  interrupted: [
    'chat.disclosure-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  connection: ['chat.session-actions-icon', 'chat.status-icon'],
  // The warning of saved edit approvals in the header (SPEC-PERM-06, issue 360), beside the badge.
  'saved-edits': [
    'chat.review-icon',
    'chat.saved-edit-icon',
    'chat.status-icon',
    'chat.unattended-icon',
  ],
  // The todo line under the header (SPEC-CHAT-13, issue 392): its icon, the status icons of the
  // items and of the changed items under the todowrite rows.
  todo: ['chat.status-icon', 'chat.todo-icon', 'chat.todo-item-icon', 'chat.tool-icon'],
  // A staged revert (SPEC-CHG-07): the reverted messages dimmed, the banner.
  revert: ['chat.session-actions-icon', 'chat.status-icon', 'chat.tool-icon'],
  history: ['chat.jump-icon', 'chat.session-actions-icon', 'chat.status-icon'],
  quotes: ['chat.session-actions-icon', 'chat.status-icon'],
  // Mermaid diagrams (SPEC-CHAT-10, issue 390): Copy source and Show source of a drawn diagram.
  diagram: [
    'chat.copy-icon',
    'chat.diagram-toggle-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
  ],
  // The changed files under an answer (#228): the chevrons of the rows, the icon of Whole file (issue 264),
  // of Open diff beside a row and in the bar, and of Open all (issue 232), of Accept and Discard (issue 233).
  changes: [
    'chat.change-accept-icon',
    'chat.change-discard-icon',
    'chat.change-open-diff-icon',
    'chat.changes-open-all-icon',
    'chat.diff-open-diff-icon',
    'chat.diff-toggle-icon',
    'chat.disclosure-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
  ],
  // The session's changes panel (issue 254): the header's Changes, the chevrons of the groups and of
  // the rows, Open all of a group and the icons of the rows.
  'changes-panel': [
    'chat.change-accept-icon',
    'chat.change-discard-icon',
    'chat.change-open-diff-icon',
    'chat.changes-button-icon',
    'chat.changes-open-all-icon',
    'chat.disclosure-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
  ],
  // The task result (issue 235): Accept all, Discard all and Open all of its bar, the icons of its
  // rows, and Open file of a file no diff lists.
  'task-result': [
    'chat.change-accept-icon',
    'chat.change-discard-icon',
    'chat.change-open-diff-icon',
    'chat.disclosure-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.task-accept-all-icon',
    'chat.task-discard-all-icon',
    'chat.task-open-all-icon',
    'chat.task-open-file-icon',
  ],
  // The diffs in the rows of edit and patch calls and the link of a write (#234).
  'tool-diffs': [
    'chat.disclosure-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.tool-icon',
    'chat.tool-reveal-icon',
    'chat.tool-status-icon',
  ],
  colours: [
    'chat.copy-icon',
    'chat.disclosure-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  // The step spacing (#109) shows the end of its history, a long text: its steps are scrolled away.
  steps: ['chat.session-actions-icon', 'chat.status-icon'],
  // The approval mode (SPEC-PERM-04): the picker's icons, the check mark of its list, the badge.
  approval: [
    'chat.approval-check-icon',
    'chat.approval-chevron-icon',
    'chat.approval-icon',
    'chat.disclosure-icon',
    'chat.grants-icon',
    'chat.review-check-icon',
    'chat.review-chevron-icon',
    'chat.review-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.stop-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
    'chat.unattended-icon',
  ],
  // A subagent's chat editor (SPEC-SUB-06, issue 299): the toolbar's controls, Stop while it works,
  // a request to answer; the `+` is inert while it works and active while it is idle.
  'subagent-chat': [
    'chat.approval-icon',
    'chat.context-add-icon',
    'chat.grants-icon',
    'chat.permission-icon',
    'chat.review-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.stop-icon',
  ],
  // The block of a subagent call (SPEC-SUB-02, issue 300): its icon and status icon, the buttons.
  'subagent-block': [
    'chat.disclosure-icon',
    'chat.session-actions-icon',
    'chat.status-icon',
    'chat.subagent-icon',
    'chat.subagent-status-icon',
  ],
  // The input bar foundation (#164): the toolbar's approval mode, the icons of the popup's entries.
  completion: [
    'chat.approval-chevron-icon',
    'chat.approval-icon',
    'chat.completion-option-icon',
    'chat.status-icon',
  ],
  // The queue (SPEC-CHAT-05, -07): the card's heading, each message's Edit and Remove.
  queue: ['chat.queue-edit-icon', 'chat.queue-icon', 'chat.queue-remove-icon', 'chat.status-icon'],
  // The model and agent pickers (#165): both buttons' icons, the check mark of the agent list.
  pickers: [
    'chat.agent-check-icon',
    'chat.agent-picker-chevron-icon',
    'chat.agent-picker-icon',
    'chat.model-picker-chevron-icon',
    'chat.model-picker-icon',
    'chat.status-icon',
  ],
  // The compact toolbar (issues 202, 193, #219): the icons of the three pickers, Send, Queue and Stop.
  toolbar: [
    'chat.agent-picker-icon',
    'chat.approval-icon',
    'chat.model-picker-icon',
    'chat.queue-button-icon',
    'chat.review-icon',
    'chat.send-icon',
    'chat.status-icon',
    'chat.stop-icon',
  ],
  // The narrow toolbar in German (#216): Queue as an icon beside the pickers (Stop is inert while
  // it stops, so its icon is not measured).
  'toolbar-de': [
    'chat.approval-icon',
    'chat.queue-button-icon',
    'chat.review-icon',
    'chat.status-icon',
  ],
  // The pill and the list of the running subagents (issue 301): the pill's icon, the bell while one
  // waits, the icon of a row.
  'agents-pill': [
    'chat.agents-bell-icon',
    'chat.agents-icon',
    'chat.agents-option-icon',
    'chat.status-icon',
  ],
  // The model list (#204): the check mark of the current model.
  'model-list': ['chat.model-check-icon', 'chat.model-picker-icon', 'chat.status-icon'],
  metrics: [
    'chat.answer-status-icon',
    'chat.disclosure-icon',
    'chat.error-icon',
    'chat.metrics-icon',
    'chat.status-icon',
    'chat.stop-icon',
    'chat.tool-icon',
    'chat.tool-status-icon',
  ],
  // The slash commands (SPEC-CHAT-08, #170): the `+` before the `/`, the icons of the list's entries.
  'slash-commands': [
    'chat.approval-chevron-icon',
    'chat.approval-icon',
    'chat.completion-option-icon',
    'chat.context-add-icon',
    'chat.status-icon',
  ],
  buttons: [
    'chat.approval-chevron-icon',
    'chat.approval-icon',
    'chat.copy-icon',
    'chat.disclosure-icon',
    'chat.jump-icon',
    'chat.revert-icon',
    'chat.session-actions-icon',
    'chat.stop-icon',
    'chat.tool-icon',
  ],
};
