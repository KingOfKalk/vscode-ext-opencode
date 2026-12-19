// SPEC-CHAT-17, issue #132: the chat editor on one layout grid of half a line. The unit u is half a
// line of the UI font; the columns are the edge (two units in from the page), the text (one more)
// and the inside (one more), mirrored on the right; every box has one unit of padding, its border
// inside it; the gaps between blocks are multiples of u. Measured on the laid out page, at the font
// sizes 13 and 16, in narrow and wide windows, for the states of the fixtures: every edge of text
// and blocks named below falls on its column, counted from the sides of the window, also in the
// history with its scroll bar (issue #150), every vertical gap is a multiple of u (± 1 px), and
// the controls keep VS Code's native sizes. One evaluation per state: the check is fast.
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type HostMessage } from '../../src/chat/protocol';
import {
  type CardStepOpen,
  CHILD_REQUESTS,
  expandTools,
  type Fixture,
  FIXTURES,
  FOCUS_RING_STATES,
  longLine,
  MANY_PENDING,
  MIXED,
  openCardStep,
  pendingMessage,
  SCROLLED_OVER_BLOCKS,
} from './fixtures';
import { type Bundle, type Chat, openChat } from './harness';
import { DARK_MODERN } from './themes';

const SCREENSHOTS =
  process.env.E2E_SCREENSHOTS ?? join(__dirname, '..', '..', 'e2e-output', 'grid');

/** The font sizes of VS Code's UI font the grid is checked at; the editor font stays at 14px. */
const FONT_SIZES = [13, 16] as const;

/** The three columns, by how many units they are in from the page's side. */
type Column = 'edge' | 'text' | 'inside';

/**
 * Where an element's edges are: `box` is its border box, `content` its content box (inside its
 * border and padding), `grid` any line of the grid (a block nested in another, a list's items).
 */
interface Edges {
  box?: Column | 'grid';
  content?: Column | 'grid';
}

/** An element (by `data-oc-id`) and where its left and right edges are, or its centre (a dot). */
interface Place {
  id: string;
  /** Only where it is in this element: the nearest element with a `data-oc-id` around it. */
  parent?: string;
  left?: Edges;
  right?: Edges;
  /** Only where nothing with a `data-oc-id` follows it in its row: Send ends the toolbar unless Stop does (#219). */
  endsRow?: true;
  /** A dot of the timeline: its centre on the 1px line at the edge column. */
  dot?: true;
}

/**
 * The edges of the chat editor on the columns. The right side mirrors the left: the header's last
 * item and the boxes end on the right edge column, running text, Send, Stop and Jump to latest on
 * the right text column.
 */
const PLACES: Place[] = [
  // The header: the title on the edge column, its last item on the right edge column.
  { id: 'chat.title', left: { content: 'edge' } },
  { id: 'chat.header-line', left: { box: 'edge' }, right: { box: 'edge' } },
  // The todo line (SPEC-CHAT-13, issue 392): a disclosure as a tool row's, its content between the
  // edge columns, its hover reaching out; open, the list below it between the same columns.
  { id: 'chat.todo-button', left: { content: 'edge' }, right: { content: 'edge' } },
  { id: 'chat.todo-list', left: { box: 'edge' }, right: { box: 'edge' } },
  // The history: its content between the edge columns of the window, its scroll bar inside the
  // page margin on the right (issue #150).
  { id: 'chat.history', left: { content: 'edge' }, right: { content: 'edge' } },
  // Running text where there is no message.
  { id: 'chat.history-empty', left: { content: 'text' } },
  { id: 'chat.history-older', left: { content: 'text' } },
  { id: 'chat.loading', left: { content: 'text' } },
  { id: 'chat.deleted-notice', left: { content: 'text' } },
  // The user's message: the box on the edge column, its text on the text column.
  {
    id: 'chat.user-text',
    left: { box: 'edge', content: 'text' },
    right: { box: 'edge', content: 'text' },
  },
  // The chips of a sent message (#195): the lower part of the same box, its text column the same.
  {
    id: 'chat.user-chips',
    left: { box: 'edge', content: 'text' },
    right: { box: 'edge', content: 'text' },
  },
  // An answer: the timeline and its dots on the edge column, the steps on the text column.
  {
    id: 'chat.assistant-message',
    left: { box: 'edge', content: 'text' },
    right: { content: 'text' },
  },
  // An update of the client instructions (SPEC-CFG-04, #391): one line on the timeline as an answer.
  {
    id: 'chat.instructions-notice',
    left: { box: 'edge', content: 'text' },
    right: { content: 'text' },
  },
  { id: 'chat.step-dot', dot: true },
  ...[
    'chat.text-part',
    'chat.reasoning-part',
    'chat.tool-part',
    'chat.unknown-part',
    'chat.incomplete-note',
    'chat.cancelled-note',
  ].map((id): Place => ({ id, left: { box: 'text' }, right: { box: 'text' } })),
  // The rows of Thinking, tool calls and unknown parts: their content on the text column.
  ...['chat.reasoning-toggle', 'chat.unknown-toggle'].map((id): Place => ({
    id,
    left: { content: 'text' },
    right: { content: 'text' },
  })),
  { id: 'chat.tool-toggle', left: { content: 'text' } },
  // A tool row (SPEC-CHAT-04, SPEC-CHAT-12, issue 275): the row on the text column, the end of it
  // (status · duration · time) at its end, on the right text column, with or without an icon (the
  // file link) before it, as the end of every row (issue 203).
  { id: 'chat.tool-row', left: { box: 'text' }, right: { box: 'text' } },
  { id: 'chat.row-meta', parent: 'chat.tool-row', right: { box: 'text' } },
  // Boxes in a step: on the text column, their content on the inside column.
  {
    id: 'chat.error-block',
    left: { box: 'text', content: 'inside' },
    right: { box: 'text', content: 'inside' },
  },
  { id: 'chat.tool-details', left: { box: 'text' }, right: { box: 'text' } },
  ...['chat.tool-input-label', 'chat.tool-output-label', 'chat.tool-error-label'].map(
    (id): Place => ({ id, left: { content: 'inside' } }),
  ),
  { id: 'chat.unknown-json', left: { box: 'text', content: 'inside' } },
  { id: 'chat.question-list', left: { box: 'text' } },
  { id: 'chat.tool-todo-changes', left: { box: 'text' } },
  // The status row of an answer (SPEC-CHAT-15): a row on the text column; the end of every row
  // (issue 203: status · duration · ⓘ · time) ends on the right text column, the time last.
  { id: 'chat.metrics', left: { box: 'text' }, right: { box: 'text' } },
  { id: 'chat.answer-status', left: { box: 'text' }, right: { box: 'text' } },
  // The time of a user message (issue 221): below its box, on the same right text column.
  { id: 'chat.time', parent: 'chat.user-message', right: { box: 'text' } },
  // Revert of a user message (SPEC-CHG-07): on the same line, at the left on the edge column.
  { id: 'chat.revert', parent: 'chat.user-message', left: { box: 'edge' } },
  { id: 'chat.row-meta', parent: 'chat.answer-status', right: { box: 'text' } },
  { id: 'chat.row-meta', parent: 'chat.reasoning-toggle', right: { box: 'text' } },
  { id: 'chat.row-meta', parent: 'chat.reasoning-row', right: { box: 'text' } },
  // The block of a subagent call (issue 300): a step like a tool call, its row's end on the right text column.
  { id: 'chat.subagent', left: { box: 'text' }, right: { box: 'text' } },
  { id: 'chat.subagent-row', left: { box: 'text' }, right: { box: 'text' } },
  { id: 'chat.row-meta', parent: 'chat.subagent-row', right: { box: 'text' } },
  { id: 'chat.metrics-details', left: { box: 'text' }, right: { box: 'text' } },
  // The changed files under an answer (#228): the block and its diffs boxes on the text column, a
  // row's content on it as a tool row's; Discard (issue 233), the last of the row's buttons, at
  // the end of the row, as a tool row's file link.
  ...['chat.changes', 'chat.diff'].map((id): Place => ({
    id,
    left: { box: 'text' },
    right: { box: 'text' },
  })),
  { id: 'chat.change-line', left: { box: 'text' }, right: { box: 'text' } },
  { id: 'chat.change-toggle', left: { content: 'text' } },
  { id: 'chat.change-discard', right: { box: 'text' } },
  // Open all, the last button of a bar, ends on the right text column (#281): on the heading's
  // line or, where the buttons wrapped, on the line below it.
  ...['chat.changes-open-all', 'chat.task-open-all', 'chat.changes-group-open-all'].map(
    (id): Place => ({ id, right: { box: 'text' } }),
  ),
  // The session's changes panel (#254): a region of its own as wide as the window; its heading,
  // groups and notes on the text column, the groups' rows as the rows under the answers.
  { id: 'chat.changes-panel-heading', left: { box: 'text' } },
  { id: 'chat.changes-panel-note', left: { content: 'text' } },
  { id: 'chat.changes-groups', left: { box: 'text' }, right: { box: 'text' } },
  { id: 'chat.changes-group-bar', left: { box: 'text' }, right: { box: 'text' } },
  { id: 'chat.changes-group-toggle', left: { content: 'text' } },
  // Markdown: its boxes on the grid, nested in quotes and lists too; their content one unit in.
  { id: 'chat.md-blockquote', left: { box: 'grid', content: 'grid' }, right: { box: 'grid' } },
  { id: 'chat.code-block', left: { box: 'grid' }, right: { box: 'grid' } },
  // In an answer's text: on the text column either side, where Send, Stop and Jump to latest end.
  ...['chat.md-blockquote', 'chat.code-block'].map((id): Place => ({
    id,
    parent: 'chat.text-part',
    left: { box: 'text' },
    right: { box: 'text' },
  })),
  { id: 'chat.code-header', left: { content: 'grid' }, right: { content: 'grid' } },
  { id: 'chat.code-gutter', left: { content: 'grid' } },
  { id: 'chat.copy-code', right: { box: 'grid' } },
  // A Mermaid diagram (SPEC-CHAT-10, issue 390): on the grid as a code block, its header too.
  { id: 'chat.diagram', left: { box: 'grid' }, right: { box: 'grid' } },
  { id: 'chat.diagram', parent: 'chat.text-part', left: { box: 'text' }, right: { box: 'text' } },
  { id: 'chat.diagram-header', left: { content: 'grid' }, right: { content: 'grid' } },
  { id: 'chat.md-list-item', left: { content: 'grid' } },
  { id: 'chat.md-table', left: { box: 'grid' } },
  // The input area: the boxes on the edge column, their text on the text column.
  { id: 'chat.activity-dot', dot: true },
  { id: 'chat.activity-text', left: { box: 'text' } },
  { id: 'chat.activity', right: { content: 'text' } },
  ...['chat.provider-hint', 'chat.send-blocked', 'chat.too-long', 'chat.action-error'].map(
    (id): Place => ({ id, left: { content: 'text' } }),
  ),
  { id: 'chat.interrupted-notice', left: { content: 'text' } },
  { id: 'chat.revert-notice', left: { content: 'text' } },
  { id: 'chat.pending-area', left: { box: 'edge' }, right: { box: 'edge' } },
  ...['chat.pending-count', 'chat.retrying'].map((id): Place => ({
    id,
    left: { content: 'text' },
    right: { content: 'text' },
  })),
  // A card: its text on the text column, its focus ring on the area's right edge.
  ...['chat.permission-card', 'chat.form-card', 'chat.review-card'].map((id): Place => ({
    id,
    left: { content: 'text' },
    right: { box: 'edge', content: 'text' },
  })),
  ...[
    'chat.permission-heading',
    'chat.form-heading',
    'chat.permission-actions',
    'chat.review-heading',
    'chat.review-actions',
  ].map((id): Place => ({ id, left: { box: 'text' } })),
  ...['chat.form-actions'].map((id): Place => ({
    id,
    left: { box: 'text' },
    right: { box: 'text' },
  })),
  // A card's code: a box on the text column, its text on the inside column.
  ...['chat.permission-target', 'chat.permission-pattern', 'chat.permission-command-text'].map(
    (id): Place => ({ id, left: { box: 'text', content: 'inside' } }),
  ),
  // In a step, one column further in.
  ...['chat.permission-step-item', 'chat.review-step-item'].map((id): Place => ({
    id,
    left: { box: 'inside', content: 'grid' },
  })),
  // A card's step: its bar on the text column, its content on the inside column.
  ...[
    'chat.permission-deny-step',
    'chat.permission-allow-confirm',
    'chat.permission-save-confirm',
    'chat.form-dismiss-step',
    'chat.review-reject-step',
    'chat.review-confirm',
  ].map((id): Place => ({
    id,
    left: { box: 'text', content: 'inside' },
    right: { box: 'text', content: 'inside' },
  })),
  // A text field: on the column of its card or step, its text one unit in.
  ...[
    'chat.form-text',
    'chat.form-number',
    'chat.form-own-text',
    'chat.form-reason',
    'chat.permission-feedback',
    'chat.review-feedback',
  ].map((id): Place => ({ id, left: { box: 'grid', content: 'grid' }, right: { box: 'grid' } })),
  // The input box: on the edge column, its text and toolbar on the text column; Send and Stop end
  // on the right text column, and so does Jump to latest above it.
  { id: 'chat.input-row', left: { box: 'edge' }, right: { box: 'edge' } },
  { id: 'chat.input', left: { content: 'text' }, right: { content: 'text' } },
  { id: 'chat.input-toolbar', left: { content: 'text' }, right: { content: 'text' } },
  // The first control of the toolbar, the `+` of the context chips (#168): its icon on the text column.
  { id: 'chat.context-add-icon', left: { box: 'text' } },
  { id: 'chat.approval-list', left: { box: 'edge' } },
  { id: 'chat.approval-option-mark', left: { box: 'text' } },
  { id: 'chat.review-list', left: { box: 'edge' } },
  { id: 'chat.review-option-mark', left: { box: 'text' } },
  // The model list (SPEC-CFG-07, #204): its border on the edge column as the other lists', its
  // check marks, group headings and status line on the text column.
  // The list of the running subagents (issue 301): its border on the edge column, as the other lists.
  { id: 'chat.agents-list', left: { box: 'edge' } },
  { id: 'chat.model-popup', left: { box: 'edge' } },
  { id: 'chat.model-option-mark', left: { box: 'text' } },
  { id: 'chat.model-status', left: { content: 'text' } },
  // The completion popup (#164): its border on the edge columns as the input box's, its icons,
  // group headings and status line on the text column.
  { id: 'chat.completion', left: { box: 'edge' }, right: { box: 'edge' } },
  { id: 'chat.completion-option-mark', left: { box: 'text' } },
  { id: 'chat.completion-group-label', left: { content: 'text' } },
  { id: 'chat.completion-status', left: { content: 'text' } },
  { id: 'chat.send', right: { box: 'text' }, endsRow: true },
  { id: 'chat.stop', right: { box: 'text' } },
  { id: 'chat.jump-to-latest', right: { box: 'text' } },
  // The queue (SPEC-CHAT-05, -07): a card of the pending area, its question a step as the cards'.
  { id: 'chat.queue', left: { content: 'text' }, right: { box: 'edge', content: 'text' } },
  ...['chat.queue-heading', 'chat.queue-actions'].map((id): Place => ({
    id,
    left: { box: 'text' },
  })),
  { id: 'chat.queue-list', left: { box: 'text' }, right: { box: 'text' } },
  {
    id: 'chat.queue-held-step',
    left: { box: 'text', content: 'inside' },
    right: { box: 'text', content: 'inside' },
  },
];

/**
 * The blocks whose children are stacked: the gap above the first, between two and below the last
 * is a multiple of u. `ends: false` for a list that scrolls: its ends move with it.
 */
const STACKS: { id: string; ends?: false }[] = [
  { id: 'chat.header' },
  { id: 'chat.user-message' },
  { id: 'chat.assistant-message' },
  { id: 'chat.text-part' },
  { id: 'chat.reasoning-text' },
  { id: 'chat.md-blockquote' },
  { id: 'chat.code-block' },
  { id: 'chat.diagram' },
  { id: 'chat.tool-part' },
  { id: 'chat.subagent' },
  { id: 'chat.tool-details' },
  { id: 'chat.question-list' },
  { id: 'chat.tool-todo-changes' },
  { id: 'chat.todo-list', ends: false },
  { id: 'chat.error-block' },
  { id: 'chat.input-area' },
  { id: 'chat.input-row' },
  { id: 'chat.pending-area', ends: false },
  { id: 'chat.pending-cards', ends: false },
  { id: 'chat.permission-card' },
  { id: 'chat.permission-content' },
  { id: 'chat.form-card' },
  { id: 'chat.form-fields' },
  { id: 'chat.permission-deny-step' },
  { id: 'chat.permission-allow-confirm' },
  { id: 'chat.permission-save-confirm' },
  { id: 'chat.review-card' },
  { id: 'chat.review-reject-step' },
  { id: 'chat.review-confirm' },
  { id: 'chat.form-dismiss-step' },
  { id: 'chat.queue' },
  { id: 'chat.queue-held-step' },
];

/**
 * Boxes with one unit of padding, the border or bar inside it: the distance from the border box of
 * `outer` to the content box of `inner` (the element itself where it is the same) on each side.
 */
type Side = 'left' | 'top' | 'right' | 'bottom';
const ALL_SIDES: Side[] = ['left', 'top', 'right', 'bottom'];
const PADDINGS: { outer: string; inner?: string; sides: Side[] }[] = [
  { outer: 'chat.user-text', sides: ALL_SIDES },
  // The chips below it close the box with one unit of padding on its other sides (#195).
  { outer: 'chat.user-chips', sides: ['left', 'right', 'bottom'] },
  { outer: 'chat.md-blockquote', sides: ALL_SIDES },
  { outer: 'chat.error-block', sides: ALL_SIDES },
  { outer: 'chat.unknown-json', sides: ALL_SIDES },
  { outer: 'chat.code-block', inner: 'chat.code-header', sides: ['left', 'top', 'right'] },
  { outer: 'chat.code-block', inner: 'chat.code-gutter', sides: ['left', 'bottom'] },
  { outer: 'chat.diagram', inner: 'chat.diagram-header', sides: ['left', 'top', 'right'] },
  // The context chips (#168) above the text, when there are any: the input box's top is theirs.
  // Not the right side: past four rows of chips the row scrolls, its scroll bar on the right.
  { outer: 'chat.input-row', inner: 'chat.context-chips', sides: ['left', 'top'] },
  { outer: 'chat.input-row', inner: 'chat.input', sides: ['left', 'right'] },
  { outer: 'chat.input-row', inner: 'chat.input-toolbar', sides: ['left', 'right', 'bottom'] },
  // A card's left padding is the unit less the area's bar, which is outside the card.
  { outer: 'chat.permission-card', sides: ['top', 'right', 'bottom'] },
  { outer: 'chat.form-card', sides: ['top', 'right', 'bottom'] },
  { outer: 'chat.review-card', sides: ['top', 'right', 'bottom'] },
  ...[
    'chat.permission-deny-step',
    'chat.permission-allow-confirm',
    'chat.permission-save-confirm',
    'chat.review-reject-step',
    'chat.review-confirm',
    'chat.form-dismiss-step',
  ].map((outer) => ({ outer, sides: ALL_SIDES })),
  { outer: 'chat.queue', sides: ['top', 'right', 'bottom'] },
  { outer: 'chat.queue-held-step', sides: ALL_SIDES },
];

/** Controls keep VS Code's sizes: rows and buttons a list row high or more, checkboxes 16 px. */
const ROW = 22;
const CHECKBOX = 16;

interface Report {
  u: number;
  checked: Record<string, number>;
  problems: string[];
}

/** Measures the page against the grid; runs in the page. */
function measureGrid(spec: {
  places: Place[];
  stacks: { id: string; ends?: false }[];
  paddings: { outer: string; inner?: string; sides: string[] }[];
  row: number;
  checkbox: number;
}): Report {
  const TOLERANCE = 1;
  const u = parseFloat(getComputedStyle(document.body).lineHeight) / 2;
  const problems: string[] = [];
  const checked: Record<string, number> = {};
  const count = (id: string) => {
    checked[id] = (checked[id] ?? 0) + 1;
  };
  const shown = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const box = element.getBoundingClientRect();
    return box.width > 1 && box.height > 1 && getComputedStyle(element).visibility !== 'hidden';
  };
  const all = (id: string, parent?: string): HTMLElement[] =>
    [...document.querySelectorAll(`[data-oc-id="${id}"]`)]
      .filter(shown)
      .filter(
        (element) =>
          parent === undefined ||
          element.parentElement?.closest('[data-oc-id]')?.getAttribute('data-oc-id') === parent,
      );
  const name = (element: HTMLElement, index: number) =>
    `${element.getAttribute('data-oc-id') ?? element.tagName} #${String(index + 1)}`;
  const round = (value: number) => Math.round(value * 100) / 100;
  /** The content box: inside the border, the padding and a scroll bar. */
  const content = (element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const left = box.left + element.clientLeft + parseFloat(style.paddingLeft);
    const top = box.top + element.clientTop + parseFloat(style.paddingTop);
    return {
      left,
      top,
      right: box.left + element.clientLeft + element.clientWidth - parseFloat(style.paddingRight),
      bottom: box.top + element.clientTop + element.clientHeight - parseFloat(style.paddingBottom),
    };
  };
  /**
   * The region an element is laid out in (header, history area, input area, the page), each as
   * wide as the window, without the scroll bars of the lists that scroll between. The history is
   * none: its columns are the window's, its scroll bar is inside the page margin (issue #150).
   */
  const FRAMES = [
    'chat.header',
    'chat.changes-panel',
    'chat.input-area',
    'chat.history-area',
    'chat.app',
  ];
  const frameOf = (element: HTMLElement) => {
    let bars = 0;
    for (let at = element.parentElement; at; at = at.parentElement) {
      const id = at.getAttribute('data-oc-id') ?? '';
      if (id === 'chat.history') continue;
      if (FRAMES.includes(id)) {
        const box = at.getBoundingClientRect();
        const left = box.left + at.clientLeft;
        return { left, right: left + at.clientWidth - bars };
      }
      const style = getComputedStyle(at);
      if (style.overflowY !== 'visible') {
        bars +=
          at.offsetWidth -
          at.clientWidth -
          parseFloat(style.borderLeftWidth) -
          parseFloat(style.borderRightWidth);
      }
    }
    return { left: 0, right: document.documentElement.clientWidth };
  };
  const UNITS: Record<Column, number> = { edge: 2, text: 3, inside: 4 };
  /** Whether `x` is on `column` (or on any line of the grid) counted from `side` of the frame. */
  const place = (
    x: number,
    column: Column | 'grid',
    side: 'left' | 'right',
    frame: { left: number; right: number },
  ): string | undefined => {
    const from = side === 'left' ? x - frame.left : frame.right - x;
    const units = column === 'grid' ? Math.round(from / u) : UNITS[column];
    const off = from - units * u;
    if (column === 'grid' && units >= 2 && Math.abs(off) <= TOLERANCE) return undefined;
    if (column !== 'grid' && Math.abs(off) <= TOLERANCE) return undefined;
    return `${side} ${round(from)}px from the side, ${column === 'grid' ? 'not on the grid' : `not on the ${column} column (${round(units * u)}px)`}`;
  };

  for (const rule of spec.places) {
    all(rule.id, rule.parent).forEach((element, index) => {
      if (rule.endsRow && element.nextElementSibling?.hasAttribute('data-oc-id')) return;
      const frame = frameOf(element);
      const box = element.getBoundingClientRect();
      const inner = content(element);
      const found: string[] = [];
      if (rule.dot) {
        const centre = (box.left + box.right) / 2;
        // The line is 1px wide: its centre is half a pixel right of the edge column.
        const problem = place(centre - 0.5, 'edge', 'left', frame);
        if (problem) found.push(`centre ${problem}`);
      }
      for (const side of ['left', 'right'] as const) {
        const edges = rule[side];
        if (!edges) continue;
        if (edges.box) {
          const problem = place(box[side], edges.box, side, frame);
          if (problem) found.push(`border box ${problem}`);
        }
        if (edges.content) {
          const problem = place(inner[side], edges.content, side, frame);
          if (problem) found.push(`content ${problem}`);
        }
      }
      count(rule.parent === undefined ? rule.id : `${rule.id} in ${rule.parent}`);
      for (const problem of found) problems.push(`${name(element, index)}: ${problem}`);
    });
  }

  // The rows of the changed files (#281): everything a row shows is inside the row, in the text
  // column, whatever the width: the pieces inside the row's button or text, the button and the
  // text before Open diff, Accept and Discard, and all of it before the row's right edge. Where the
  // meta is under the path (it wrapped), it starts where the path starts.
  for (const line of all('chat.change-line')) {
    const index = checked['chat.change-line (inside)'] ?? 0;
    count('chat.change-line (inside)');
    const frame = line.getBoundingClientRect();
    const row = line.querySelector<HTMLElement>(
      '[data-oc-id="chat.change-toggle"], [data-oc-id="chat.change-row"]',
    );
    const buttons = [...line.children].filter(
      (child): child is HTMLElement => child !== row && shown(child),
    );
    for (const el of line.querySelectorAll<HTMLElement>('[data-oc-id]')) {
      if (el === row || !shown(el)) continue;
      const box = el.getBoundingClientRect();
      const inRow = row?.contains(el) === true;
      const edge = inRow && el !== row ? row.getBoundingClientRect().right : frame.right;
      if (box.right > edge + TOLERANCE || box.left < frame.left - TOLERANCE) {
        problems.push(
          `${name(line, index)}: ${el.getAttribute('data-oc-id') ?? el.tagName} is ${round(box.left)} to ${round(box.right)}px, the ${inRow ? 'row' : 'line'} ${round(frame.left)} to ${round(edge)}px`,
        );
      }
    }
    for (const button of buttons) {
      const box = button.getBoundingClientRect();
      const id = button.getAttribute('data-oc-id') ?? 'a button';
      if (box.right > frame.right + TOLERANCE) {
        problems.push(
          `${name(line, index)}: ${id} ends at ${round(box.right)}px, past the line (${round(frame.right)}px)`,
        );
      }
      if (row && box.left < row.getBoundingClientRect().right - TOLERANCE) {
        problems.push(`${name(line, index)}: ${id} lies over the row`);
      }
    }
    const path = line.querySelector<HTMLElement>('[data-oc-id="chat.change-path"]');
    const meta = line.querySelector<HTMLElement>('[data-oc-id="chat.change-meta"]');
    if (path && meta && shown(path) && shown(meta)) {
      const a = path.getBoundingClientRect();
      const b = meta.getBoundingClientRect();
      if (b.top >= a.bottom - TOLERANCE && Math.abs(b.left - a.left) > TOLERANCE) {
        problems.push(
          `${name(line, index)}: the meta wrapped, but starts at ${round(b.left)}px, the path at ${round(a.left)}px`,
        );
      }
    }
  }

  // The bars of the changed files (#281): the heading of an answer's block or a task result with
  // its buttons (Accept all, Discard all, Open all), and a group of the changes panel with its
  // button and Open all. Everything a bar shows is inside it and nothing lies over another; where
  // the buttons wrap below the heading they end on the right text column. No sideways scroll of
  // the history or the panel where a bar is.
  const bars = ['chat.changes-bar', 'chat.task-bar', 'chat.changes-group-bar'].flatMap((id) =>
    all(id),
  );
  bars.forEach((bar, index) => {
    count('chat.changes-bar (inside)');
    const frame = bar.getBoundingClientRect();
    const at = `${bar.getAttribute('data-oc-id') ?? 'bar'} #${String(index + 1)}`;
    for (const el of bar.querySelectorAll<HTMLElement>('[data-oc-id]')) {
      if (!shown(el)) continue;
      const box = el.getBoundingClientRect();
      // The group's button reaches out a little on the left, as every row's.
      if (box.right > frame.right + TOLERANCE || box.left < frame.left - 4 - TOLERANCE) {
        problems.push(
          `${at}: ${el.getAttribute('data-oc-id') ?? '?'} is ${round(box.left)} to ${round(box.right)}px, the bar ${round(frame.left)} to ${round(frame.right)}px`,
        );
      }
    }
    const items = [...bar.children].filter(shown).map((child) => ({
      id: child.getAttribute('data-oc-id') ?? child.tagName,
      box: child.getBoundingClientRect(),
    }));
    items.forEach((a, i) => {
      for (const b of items.slice(i + 1)) {
        const across = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
        const down = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
        if (across > TOLERANCE && down > TOLERANCE)
          problems.push(`${at}: ${a.id} lies over ${b.id}`);
      }
    });
  });
  if (bars.length > 0) {
    for (const id of ['chat.history', 'chat.changes-panel']) {
      const scroller = all(id)[0];
      if (scroller && scroller.scrollWidth > scroller.clientWidth + TOLERANCE) {
        problems.push(
          `${id} scrolls sideways (${String(scroller.scrollWidth)} of ${String(scroller.clientWidth)}px)`,
        );
      }
    }
  }

  const multiple = (gap: number) => Math.abs(gap - Math.round(gap / u) * u) <= TOLERANCE;
  for (const { id, ends } of spec.stacks) {
    all(id).forEach((element, index) => {
      const outer = element.getBoundingClientRect();
      const children = [...element.children]
        .filter(shown)
        .filter((child) => !['absolute', 'fixed'].includes(getComputedStyle(child).position))
        .map((child) => ({ child, box: child.getBoundingClientRect() }))
        .sort((a, b) => a.box.top - b.box.top);
      if (children.length === 0) return;
      count(`${id} (stack)`);
      const gaps: [string, number][] = [];
      const first = children[0];
      if (first && ends !== false) gaps.push(['above the first', first.box.top - outer.top]);
      let bottom = first?.box.bottom ?? outer.top;
      for (const { child, box } of children.slice(1)) {
        // Side by side (a row of a grid): no gap between them.
        if (box.top < bottom - TOLERANCE) {
          bottom = Math.max(bottom, box.bottom);
          continue;
        }
        gaps.push([`above ${child.getAttribute('data-oc-id') ?? child.tagName}`, box.top - bottom]);
        bottom = box.bottom;
      }
      if (ends !== false) gaps.push(['below the last', outer.bottom - bottom]);
      for (const [where, gap] of gaps) {
        if (!multiple(gap)) {
          problems.push(
            `${name(element, index)}: gap ${where} ${round(gap)}px, not a multiple of ${round(u)}px`,
          );
        }
      }
    });
  }

  for (const { outer: outerId, inner: innerId, sides } of spec.paddings) {
    all(outerId).forEach((element, index) => {
      const box = element.getBoundingClientRect();
      const target =
        innerId === undefined
          ? element
          : element.querySelector<HTMLElement>(`[data-oc-id="${innerId}"]`);
      if (!target || !shown(target)) return;
      const inner = content(target);
      count(`${outerId} > ${innerId ?? 'itself'} (padding)`);
      for (const side of sides as ('left' | 'top' | 'right' | 'bottom')[]) {
        const distance =
          side === 'left' || side === 'top' ? inner[side] - box[side] : box[side] - inner[side];
        if (Math.abs(distance - u) > TOLERANCE) {
          problems.push(
            `${name(element, index)}${innerId ? ` > ${innerId}` : ''}: ${side} padding ${round(distance)}px, not ${round(u)}px`,
          );
        }
      }
    });
  }

  // Native sizes: every button and text field at least a row high (but the link buttons, Show
  // all and Manage saved approvals, which are text), every checkbox 16 px.
  const textButtons = new Set([
    'chat.tool-show-all',
    'chat.changes-show-all',
    // The links of the changes panel (#254): Show in Changes, the pages, Show all of a group,
    // Load earlier messages.
    'chat.changes-panel-link',
    'chat.changes-group-page',
    'chat.changes-group-show-all',
    'chat.changes-load-earlier',
    'chat.permission-manage-saved',
    'chat.permission-save-confirm-manage',
    // "from subagent <name>" of a card (#304): a link in the heading, as text.
    'chat.permission-subagent-link',
    'chat.form-subagent-link',
    'chat.review-subagent-link',
    // The block of a subagent call (issue 300): Open, the agent's name and "Show the whole result".
    'chat.subagent-open',
    'chat.subagent-agent',
    'chat.subagent-result-toggle',
    // The model and the agent of the header: buttons that look like text, as the others.
    'chat.model',
    'chat.agent',
  ]);
  document
    .querySelectorAll('button, input:not([type="checkbox"], [type="radio"]), textarea')
    .forEach((element, index) => {
      if (!shown(element) || textButtons.has(element.getAttribute('data-oc-id') ?? '')) return;
      if (element.getAttribute('data-oc-id') === 'chat.input') return;
      count('native size');
      const height = element.getBoundingClientRect().height;
      if (height < spec.row - 0.5) {
        problems.push(
          `${name(element, index)}: ${round(height)}px high, lower than a row (${String(spec.row)}px)`,
        );
      }
    });
  document
    .querySelectorAll('input[type="checkbox"], input[type="radio"]')
    .forEach((element, index) => {
      if (!shown(element)) return;
      count('checkbox size');
      const box = element.getBoundingClientRect();
      if (Math.abs(box.width - spec.checkbox) > 0.5 || Math.abs(box.height - spec.checkbox) > 0.5) {
        problems.push(
          `${name(element, index)}: ${round(box.width)}×${round(box.height)}px, not ${String(spec.checkbox)}px`,
        );
      }
    });
  return { u, checked, problems };
}

/** Two frames: the app renders after the message, and the history lays out after that. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
  );

/** Measures the current state; `label` names it in the problems. */
type Measure = (label: string) => Promise<void>;

/**
 * A state of the chat editor, or several in a row: how to get there, measured after each; the
 * elements it must have checked; and the height of the window (a tall one renders more messages).
 */
interface Case {
  name: string;
  show: (chat: Chat, measure: Measure) => Promise<void>;
  checks: string[];
  height?: number;
  /** The bundle the page loads (#164). */
  bundle?: Bundle;
}

/** Every state of `found`, one after the other, each measured. */
const play = async (found: Fixture, chat: Chat, measure: Measure): Promise<void> => {
  for (const step of found.steps) {
    if (step.message) await chat.send(step.message);
    if (step.act) await step.act(chat.page);
    await settle(chat.page);
    await measure(step.label);
  }
};

/** Every state of a fixture of FIXTURES. */
const fixture = (name: string, checks: string[], height?: number): Case => ({
  name: `the ${name} fixture`,
  checks,
  ...(height === undefined ? {} : { height }),
  bundle: FIXTURES.find((each) => each.name === name)?.bundle,
  show: async (chat, measure) => {
    const found = FIXTURES.find((each) => each.name === name);
    if (!found) throw new Error(`no fixture ${name}`);
    await play(found, chat, measure);
  },
});

type PendingState = { pending: Parameters<typeof pendingMessage>[0]; step?: CardStepOpen };

const pending = (name: string, state: PendingState, checks: string[]): Case => ({
  name,
  checks,
  show: async (chat, measure) => {
    await chat.send(pendingMessage(state.pending, true));
    await settle(chat.page);
    if (state.step) await openCardStep(chat.page, state.step);
    await measure(name);
  },
});

const message = (name: string, sent: HostMessage, checks: string[], open: string[] = []): Case => ({
  name,
  checks,
  show: async (chat, measure) => {
    await chat.send(sent);
    await settle(chat.page);
    if (open.length > 0) await expandTools(chat.page, open);
    await measure(name);
  },
});

const stateOf = (list: (PendingState & { label: string })[], label: string): PendingState => {
  const found = list.find((each) => each.label === label);
  if (!found) throw new Error(`no state ${label}`);
  return found;
};

const INIT = pendingMessage([], true);
const EMPTY: HostMessage = INIT.type === 'init' ? { ...INIT, messages: [] } : INIT;
/** The session in another presence: still loading, or deleted. */
const presence = (value: 'loading' | 'deleted'): HostMessage =>
  INIT.type === 'init'
    ? { ...INIT, messages: [], session: { ...INIT.session, presence: value } }
    : INIT;

const CASES: Case[] = [
  message('0: an empty history', EMPTY, ['chat.history-empty', 'chat.input-row', 'chat.title']),
  message('1: one message', INIT, ['chat.user-text', 'chat.user-message (stack)']),
  message('the session loads', presence('loading'), ['chat.loading']),
  message('the session was deleted', presence('deleted'), ['chat.deleted-notice']),
  fixture('turn', [
    'chat.assistant-message',
    'chat.step-dot',
    'chat.tool-toggle',
    'chat.code-block',
    'chat.activity-dot',
    'chat.stop',
  ]),
  fixture('file-links', [
    'chat.tool-row',
    'chat.tool-toggle',
    'chat.row-meta in chat.tool-row',
    'chat.text-part',
  ]),
  fixture('quotes', [
    'chat.md-blockquote',
    'chat.code-block',
    'chat.md-blockquote > itself (padding)',
    'chat.md-list-item',
  ]),
  fixture('diagram', [
    'chat.diagram',
    'chat.diagram (stack)',
    'chat.diagram > chat.diagram-header (padding)',
    'chat.diagram-header',
  ]),
  fixture('steps', ['chat.assistant-message (stack)', 'chat.tool-part', 'chat.error-block'], 9000),
  fixture('history', ['chat.assistant-message', 'chat.error-block']),
  fixture('subagent-block', [
    'chat.subagent',
    'chat.subagent-row',
    'chat.row-meta in chat.subagent-row',
    'chat.subagent (stack)',
  ]),
  fixture('changes', [
    'chat.changes',
    'chat.change-line (inside)',
    'chat.change-line',
    'chat.change-toggle',
    'chat.change-discard',
    'chat.diff',
  ]),
  // The task result under the last answer of a task (#235): its rows are those of the changes.
  fixture('task-result', [
    'chat.change-line (inside)',
    'chat.change-toggle',
    'chat.changes-bar (inside)',
    'chat.task-open-all',
  ]),
  fixture('changes-panel', [
    'chat.changes-panel-heading',
    'chat.changes-groups',
    'chat.changes-group-toggle',
    'chat.change-line (inside)',
    'chat.changes-bar (inside)',
    'chat.changes-group-open-all',
    'chat.change-line',
    'chat.changes-panel-note',
  ]),
  {
    name: 'n: 1000 messages, scrolled up: Jump to latest',
    checks: ['chat.jump-to-latest'],
    show: async (chat, measure) => {
      const many = FIXTURES.find((each) => each.name === 'history')?.steps[1]?.message;
      if (!many) throw new Error('no history fixture');
      await chat.send(many);
      await settle(chat.page);
      await chat.page.locator('[data-oc-id="chat.history"]').evaluate((history) => {
        history.scrollTop = 0;
        history.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
      });
      await expect(chat.page.locator('[data-oc-id="chat.jump-to-latest"]')).toBeVisible();
      await measure('scrolled up');
    },
  },
  {
    // Issue #150: the boxes of an answer end where Send, Stop and Jump to latest end, without a
    // scroll bar and with VS Code's, which Chromium draws here as in VS Code.
    name: 'the history scrolled up over a quote, a code block and a tool panel',
    checks: [
      'chat.history',
      'chat.md-blockquote in chat.text-part',
      'chat.code-block in chat.text-part',
      'chat.tool-details',
      'chat.user-text',
      'chat.jump-to-latest',
      'chat.stop',
    ],
    show: async (chat, measure) => {
      await play(SCROLLED_OVER_BLOCKS, chat, measure);
      const bar = await chat.page
        .locator('[data-oc-id="chat.history"]')
        .evaluate((history: HTMLElement) => history.offsetWidth - history.clientWidth);
      expect(bar, 'the scroll bar of the history shows').toBeGreaterThan(0);
    },
  },
  fixture('pending', ['chat.permission-card', 'chat.permission-deny-step']),
  fixture('review-cards', ['chat.review-card', 'chat.review-reject-step', 'chat.review-confirm']),
  fixture('error', ['chat.error-block', 'chat.error-block (stack)']),
  fixture('interrupted', [
    'chat.assistant-message',
    'chat.interrupted-notice',
    'chat.instructions-notice',
  ]),
  fixture('revert', [
    'chat.assistant-message',
    'chat.revert-notice',
    'chat.revert in chat.user-message',
  ]),
  fixture('connection', ['chat.header (stack)']),
  // The warning of saved edit approvals (#360): beside the unattended badge and a long title.
  fixture('saved-edits', ['chat.header (stack)']),
  // The todo line (#392): collapsed, open, 501 items beside the saved-edit warning and a long title.
  fixture('todo', [
    'chat.header (stack)',
    'chat.todo-button',
    'chat.todo-list',
    'chat.todo-list (stack)',
    'chat.tool-todo-changes',
  ]),
  fixture('forms', ['chat.form-card', 'chat.form-fields (stack)', 'chat.question-list']),
  fixture('many-pending', ['chat.permission-card', 'chat.pending-count', 'chat.permission-target']),
  fixture('shell-pending', ['chat.permission-command-text']),
  fixture('shell-pending-1000', ['chat.permission-command-text']),
  fixture('approval', [
    'chat.approval-list',
    'chat.approval-option-mark',
    'chat.review-list',
    'chat.review-option-mark',
    'chat.context-add-icon',
  ]),
  fixture('queue', [
    'chat.queue',
    'chat.queue-heading',
    'chat.queue-list',
    'chat.queue-held-step',
    'chat.queue (stack)',
  ]),
  // The chips of a sent message (#195): 0, 1, n, 100 and a reverted message.
  fixture('sent-chips', [
    'chat.user-text',
    'chat.user-chips',
    'chat.user-message (stack)',
    'chat.user-chips > itself (padding)',
  ]),
  fixture('context-chips', [
    'chat.input-row > chat.context-chips (padding)',
    'native size',
    'chat.input-row (stack)',
    'chat.context-add-icon',
  ]),
  // The compact toolbar (issue 202): Stop, or Send while nothing works, ends on the right text
  // column (#219), one line at 320 px with a model and a provider of 200 characters.
  fixture('toolbar', ['chat.input-toolbar', 'chat.input-row (stack)', 'chat.send', 'chat.stop']),
  // The narrow layout of the toolbar (#216): held and stopping in German, every control shown.
  fixture('toolbar-de', ['chat.input-toolbar', 'chat.input-row (stack)', 'chat.stop']),
  // The model list (#204): loading, groups, filtered, none, and 1,000 models.
  fixture('model-list', ['chat.model-popup', 'chat.model-option-mark', 'chat.model-status']),
  // The pill and the list of the running subagents (issue 301): 1, 3, 1,000 running, German.
  fixture('agents-pill', [
    'chat.input-toolbar',
    'chat.input-row (stack)',
    'chat.stop',
    'chat.agents-list',
  ]),
  fixture('metrics', [
    'chat.metrics',
    'chat.answer-status',
    'chat.metrics-details',
    'chat.time in chat.user-message',
  ]),
  fixture('completion', [
    'chat.completion',
    'chat.completion-option-mark',
    'chat.completion-status',
    'chat.completion-group-label',
  ]),
  fixture('slash-commands', [
    'chat.completion',
    'chat.completion-option-mark',
    'chat.completion-status',
    'chat.completion-group-label',
    'chat.context-add-icon',
  ]),
  message('n: a line of 10,000 characters in a code block', longLine('a code block', 10_000), [
    'chat.code-block',
  ]),
  message(
    'n: a line of 10,000 characters in a tool output',
    longLine('a tool output', 10_000),
    ['chat.tool-details', 'chat.tool-output-label'],
    ['bash'],
  ),
  pending('1: one card', stateOf(MANY_PENDING, 'one request'), ['chat.permission-card']),
  pending('very large: 1000 reads on one card', stateOf(MANY_PENDING, '1000 reads of one step'), [
    'chat.permission-card',
    'chat.permission-target',
  ]),
  pending('n: 30 cards', stateOf(MANY_PENDING, '30 requests of different steps'), [
    'chat.pending-count',
    'chat.pending-cards (stack)',
  ]),
  pending('steps, tools and a subagent mixed', { pending: MIXED }, ['chat.permission-card']),
  // A subagent of a subagent, names of 200 characters (#304): the label wraps inside the card.
  pending(
    "a subagent's card with names of 200 characters",
    stateOf(CHILD_REQUESTS, 'names of 200 characters, in the subagent and in the chain'),
    ['chat.permission-card'],
  ),
  pending('n: 30 cards from 5 subagents', stateOf(CHILD_REQUESTS, '30 cards from 5 subagents'), [
    'chat.pending-count',
    'chat.pending-cards (stack)',
  ]),
  pending(
    'very large: a form of 60 fields',
    stateOf(FOCUS_RING_STATES, 'a form card of 60 fields'),
    ['chat.form-fields (stack)', 'chat.form-text'],
  ),
  ...FOCUS_RING_STATES.filter((state) => state.step !== undefined).map((state) =>
    pending(`a step open: ${state.label}`, state, []),
  ),
];

/** The cases that run in a narrow (about 320 px) and a wide window too. */
const WIDE = [
  'the history scrolled up over a quote, a code block and a tool panel',
  'the turn fixture',
  'the quotes fixture',
  // A diagram scrolls sideways in its box, and its box lies on the grid at 320 and 1600 px (issue 390).
  'the diagram fixture',
  'steps, tools and a subagent mixed',
  'the forms fixture',
  'the completion fixture',
  'the queue fixture',
  'the context-chips fixture',
  'the slash-commands fixture',
  'the toolbar fixture',
  'the toolbar-de fixture',
  'the model-list fixture',
  'the agents-pill fixture',
  // The lists of the pickers lie in a window of 320 px at every font size (#204).
  'the approval fixture',
  // The changes panel and its header button, icon only at 320 px (#254).
  'the changes-panel fixture',
  // The changed-file rows: the meta wraps under the path in a narrow window (#281).
  'the changes fixture',
  'the task-result fixture',
  // A review card: Accept and Reject reachable in a window of 320 px (issue 358).
  'the review-cards fixture',
  // The warning of saved edit approvals: its buttons wrap below the text at 320 px (#360).
  'the saved-edits fixture',
  // The todo line: the item in progress cut on the line at 320 px, the list at most 40 % high (#392).
  'the todo fixture',
];
const WIDTHS = [320, 1600];

async function check(page: Page, item: Case, size: number, width: number): Promise<void> {
  await page.setViewportSize({ width, height: item.height ?? 1000 });
  const chat = await openChat(page, DARK_MODERN, item.bundle);
  await page.evaluate((px) => {
    document.documentElement.style.setProperty('--vscode-font-size', `${String(px)}px`);
  }, size);
  const problems: string[] = [];
  const checked: Record<string, number> = {};
  let states = 0;
  await item.show(chat, async (label) => {
    await settle(page);
    const report = await page.evaluate(measureGrid, {
      places: PLACES,
      stacks: STACKS,
      paddings: PADDINGS,
      row: ROW,
      checkbox: CHECKBOX,
    });
    expect(report.u, 'the unit is half a line').toBeCloseTo((size * 1.5) / 2, 1);
    for (const problem of report.problems) problems.push(`${label}: ${problem}`);
    for (const [id, n] of Object.entries(report.checked)) checked[id] = (checked[id] ?? 0) + n;
    states++;
  });
  mkdirSync(SCREENSHOTS, { recursive: true });
  await page.screenshot({
    path: join(
      SCREENSHOTS,
      `${item.name.replace(/\W+/g, '-')}--${String(size)}px--${String(width)}.png`,
    ),
    animations: 'disabled',
  });
  expect(states, 'states measured').toBeGreaterThan(0);
  for (const id of item.checks) expect(checked[id] ?? 0, `${id} checked`).toBeGreaterThan(0);
  expect(Object.keys(checked).length, 'kinds of elements checked').toBeGreaterThan(3);
  expect(problems).toEqual([]);
  expect(chat.errors, 'console errors').toEqual([]);
}

test.describe('the layout grid of half a line (#132)', () => {
  for (const size of FONT_SIZES) {
    for (const item of CASES) {
      // SPEC-CHAT-17 AC-2
      test(`${item.name}, font size ${String(size)}`, async ({ page }) => {
        await check(page, item, size, 800);
      });
    }
    for (const width of WIDTHS) {
      for (const name of WIDE) {
        const item = CASES.find((each) => each.name === name);
        if (!item) throw new Error(`no case ${name}`);
        test(`${item.name}, font size ${String(size)}, ${String(width)} px wide`, async ({
          page,
        }) => {
          await check(page, item, size, width);
        });
      }
    }
  }
});
