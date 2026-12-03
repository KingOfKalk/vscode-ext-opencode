// Stable UI element IDs of the chat editor webview (docs/ui-elements.md). Every element the app
// renders carries `data-oc-id`: what the element is, never its state. Its current state, if it has
// one, is `data-oc-state`, one of the values listed here; no state means no attribute. Both are
// written only through `elementProps`. Renaming an ID or a state is a breaking change; a new element
// gets a new ID. tests/webview/ui-elements.test.tsx keeps this table, the catalog and the rendered
// DOM in sync.

/** Every element ID of the webview and the states it can have (empty: it has none). */
export const ELEMENT_STATES = {
  'chat.app': [],
  'chat.header': [],
  'chat.header-line': [],
  'chat.title': [],
  'chat.status': [
    'idle',
    'working',
    'waiting-permission',
    'waiting-answer',
    'waiting-review',
    'done',
    'cancelled',
    'interrupted',
    'error',
  ],
  'chat.status-icon': [],
  'chat.status-text': [],
  'chat.folder': [],
  'chat.connection': ['connecting', 'disconnected', 'error'],
  'chat.connection-text': [],
  'chat.retry': [],
  'chat.loading': [],
  'chat.history-area': [],
  'chat.history': [],
  'chat.history-older': [],
  'chat.history-empty': [],
  'chat.history-spacer-before': [],
  'chat.user-message': [],
  'chat.assistant-message': ['streaming', 'complete', 'incomplete'],
  'chat.message-heading': [],
  'chat.user-text': [],
  'chat.text-part': ['streaming', 'done', 'incomplete'],
  'chat.part-gap': [],
  'chat.md-paragraph': [],
  'chat.md-heading': [],
  'chat.md-bullet-list': [],
  'chat.md-ordered-list': [],
  'chat.md-list-item': [],
  'chat.md-task-checkbox': [],
  'chat.md-blockquote': [],
  'chat.md-table': [],
  'chat.md-table-head': [],
  'chat.md-table-body': [],
  'chat.md-table-row': [],
  'chat.md-table-header': [],
  'chat.md-table-cell': [],
  'chat.md-rule': [],
  'chat.md-strong': [],
  'chat.md-emphasis': [],
  'chat.md-strikethrough': [],
  'chat.md-link': [],
  'chat.md-inline-code': [],
  'chat.md-line-break': [],
  'chat.code-block': [],
  'chat.code-header': [],
  'chat.code-language': [],
  'chat.copy-code': [],
  'chat.code': [],
  'chat.code-text': [],
  'chat.code-token': [],
  'chat.reasoning-part': ['streaming', 'done', 'incomplete'],
  'chat.reasoning-label': [],
  'chat.reasoning-toggle': ['expanded'],
  'chat.disclosure-icon': [],
  'chat.reasoning-text': [],
  'chat.tool-part': ['streaming', 'running', 'completed', 'error', 'interrupted'],
  'chat.tool-toggle': ['expanded'],
  'chat.tool-icon': [],
  'chat.tool-name': [],
  'chat.tool-target': [],
  'chat.tool-status': [],
  'chat.tool-status-icon': [],
  'chat.tool-duration': [],
  'chat.tool-details': [],
  'chat.tool-input-label': [],
  'chat.tool-input': [],
  'chat.tool-output-label': [],
  'chat.tool-output': [],
  'chat.tool-show-all': [],
  'chat.tool-error-label': [],
  'chat.tool-error': [],
  'chat.unknown-part': [],
  'chat.unknown-toggle': ['expanded'],
  'chat.unknown-json': [],
  'chat.incomplete-note': [],
  'chat.history-spacer-between': [],
  'chat.history-spacer-after': [],
  'chat.jump-to-latest': [],
  'chat.jump-icon': [],
  'chat.input-area': [],
  'chat.input': [],
  'chat.deleted-notice': [],
  'chat.deleted-text': [],
  'chat.close': [],
  'chat.announcer': [],
  'chat.announcement': [],
} as const satisfies Record<string, readonly string[]>;

export type ElementId = keyof typeof ELEMENT_STATES;
export type ElementState<I extends ElementId> = (typeof ELEMENT_STATES)[I][number];

export interface ElementProps {
  'data-oc-id': ElementId;
  'data-oc-state'?: string;
}

/** The attributes of an element: its ID, and its state when it has one. */
export function elementProps<I extends ElementId>(id: I, state?: ElementState<I>): ElementProps {
  return state === undefined ? { 'data-oc-id': id } : { 'data-oc-id': id, 'data-oc-state': state };
}
