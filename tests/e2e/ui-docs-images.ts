// The images of docs/ui/ (issue #110): which state of the chat editor, which part of the page, how
// wide. Every ID of the webview in docs/ui-elements.md except `chat.code-token` is in at least one
// image; scripts/check-ui-docs.mjs fails in CI if one is in none.
import type { Step } from './fixtures';
import type { Bundle } from './harness';
import * as states from './ui-docs-fixtures';

export interface Shot {
  /** The file name without `.png`, and the key in manifest.json. */
  name: string;
  /** What the manifest says about the state of the image. */
  state: string;
  /** The steps that bring the page into that state, played in order. */
  steps: Step[];
  /** The `data-oc-id` of the element the picture shows (it is clipped to it). */
  scope: string;
  /** The window: 800 × 1000 by default. */
  width?: number;
  height?: number;
  /** The picture ends this many pixels below the top of its element: a list too long to show. */
  crop?: number;
  /** Label only these IDs (the overview names the parts of the page, not their contents). */
  only?: string[];
  /** The bundle the page loads: the one with fake completion sources for the popup (#164). */
  bundle?: Bundle;
  /** CSS added to the page before the picture, where the real one would be too tall. */
  css?: string;
}

export const IMAGES: Shot[] = [
  {
    name: 'overview',
    state: 'a permission request and a question wait for the user',
    steps: states.OVERVIEW,
    scope: 'chat.app',
    height: 560,
    only: [
      'chat.app',
      'chat.header',
      'chat.history-area',
      'chat.history',
      'chat.user-message',
      'chat.assistant-message',
      'chat.input-area',
      'chat.activity',
      'chat.pending-area',
      'chat.pending-cards',
      'chat.permission-card',
      'chat.form-card',
      'chat.input-row',
      'chat.input',
      'chat.input-toolbar',
      'chat.queue-button',
      'chat.stop',
    ],
  },
  {
    name: 'header',
    state: 'a session of a multi-root workspace, working, not connected',
    steps: states.HEADER,
    scope: 'chat.header',
  },
  {
    name: 'loading',
    state: 'the session is not known yet',
    steps: states.LOADING,
    scope: 'chat.app',
    height: 360,
  },
  {
    name: 'empty-history',
    state: 'a session without messages',
    steps: states.EMPTY,
    scope: 'chat.app',
    height: 360,
  },
  {
    name: 'messages',
    state: 'a turn that streams, older messages loading',
    steps: states.MESSAGES,
    scope: 'chat.history-area',
    height: 520,
  },
  {
    name: 'answer-text',
    state: 'a finished answer with every Markdown element',
    steps: states.ANSWER_TEXT,
    scope: 'chat.text-part',
    width: 560,
  },
  {
    name: 'answer-code',
    state: 'a code block, Copy clicked',
    steps: states.ANSWER_CODE,
    scope: 'chat.code-block',
    width: 560,
  },
  {
    name: 'reasoning',
    state: 'reasoning with text, open, and one without text',
    steps: states.REASONING,
    scope: 'chat.assistant-message',
  },
  {
    name: 'tools',
    state: 'tool calls closed: streaming, running, waiting, done, failed, interrupted',
    steps: states.TOOLS,
    scope: 'chat.assistant-message',
  },
  {
    name: 'metrics',
    state: 'two answers with their times and status rows, the last one stopped; its details open',
    steps: states.METRICS,
    scope: 'chat.history',
  },
  {
    name: 'changes',
    state: 'five changed files of every kind, the first open with its compact diff',
    steps: states.CHANGES,
    scope: 'chat.changes',
  },
  {
    name: 'changes-diff',
    state:
      '55 files and 3 more not listed, one diff whole and cut, one whose change went; rows 4 to 50 left out of the picture',
    steps: states.CHANGES_DIFF,
    scope: 'chat.assistant-message',
    height: 1400,
    css: states.FEW_CHANGES,
  },
  {
    name: 'tool-diffs',
    state:
      'an edit open on its diff and a write with its link; the other calls, the list of changed files and the input panels left out of the picture',
    steps: states.TOOL_DIFFS,
    scope: 'chat.assistant-message',
    height: 1200,
    css: states.TOOL_DIFFS_ONLY,
  },
  {
    name: 'tool-diffs-files',
    state:
      'a patch of three files open, its second row open on its diff; the other calls, the list of changed files and the input panels left out of the picture',
    steps: states.TOOL_DIFFS_FILES,
    scope: 'chat.assistant-message',
    height: 1200,
    css: states.TOOL_DIFFS_FILES_ONLY,
  },
  {
    name: 'tool-diffs-many',
    state:
      'a patch of 55 files open: the first 4 rows, Show all and the note of the 4 files not listed; rows 5 to 50 and the other calls left out of the picture',
    steps: states.TOOL_DIFFS_MANY,
    scope: 'chat.assistant-message',
    height: 800,
    css: states.TOOL_DIFFS_MANY_ONLY,
  },
  {
    name: 'changes-notes',
    state:
      'a block reading, one whose read failed, the note without snapshots, a block a staged revert took back',
    steps: states.CHANGES_NOTES,
    scope: 'chat.history',
    height: 900,
  },
  {
    name: 'tools-open',
    state: 'three tool calls open, the output cut to 7 lines in the picture',
    steps: states.TOOLS_OPEN,
    scope: 'chat.assistant-message',
    css: states.SHORT_OUTPUT,
  },
  {
    name: 'file-links',
    state: 'paths the host found are links in text and a tool row; a missing file is text',
    steps: states.FILE_LINKS,
    scope: 'chat.assistant-message',
  },
  {
    name: 'subagents',
    state: 'subagent rows: working, waiting, done, failed, cancelled, interrupted',
    steps: states.SUBAGENTS,
    scope: 'chat.assistant-message',
  },
  {
    name: 'tools-many',
    state: '30 tool calls in one answer',
    steps: states.TOOLS_MANY,
    scope: 'chat.assistant-message',
    height: 1600,
    crop: 330,
  },
  {
    name: 'permission-card',
    state: 'a permission card with every part, asked by a subagent',
    steps: states.PERMISSION_CARD,
    scope: 'chat.pending-area',
  },
  {
    name: 'permission-command',
    state: 'a shell command that runs more than OpenCode asks about',
    steps: states.PERMISSION_COMMAND,
    scope: 'chat.pending-area',
  },
  {
    name: 'permission-command-long',
    state: 'a long shell command that runs more after the first 4000 characters',
    steps: states.PERMISSION_COMMAND_LONG,
    scope: 'chat.pending-area',
  },
  {
    name: 'permission-commands',
    state: 'one card for three shell commands, one not available',
    steps: states.PERMISSION_COMMANDS,
    scope: 'chat.pending-area',
  },
  {
    name: 'permission-group',
    state: 'one card for 203 requests: Allow all, the targets cut after 200',
    steps: states.PERMISSION_GROUP,
    scope: 'chat.pending-area',
  },
  {
    name: 'permission-deny-step',
    state: 'the deny step, with feedback: another request of the step goes too',
    steps: states.PERMISSION_DENY_STEP,
    scope: 'chat.pending-area',
  },
  {
    name: 'permission-allow-confirm',
    state: 'Allow all of a shell card of 203 requests asks first: 3 commands are not shown',
    steps: states.PERMISSION_ALLOW_CONFIRM,
    scope: 'chat.pending-area',
  },
  {
    name: 'permission-save-confirm',
    state: 'Save of a card of 205 patterns asks first: 5 patterns and 5 requests are not shown',
    steps: states.PERMISSION_SAVE_CONFIRM,
    scope: 'chat.pending-area',
  },
  {
    name: 'permission-sending',
    state: 'a reply is on its way',
    steps: states.PERMISSION_SENDING,
    scope: 'chat.pending-area',
  },
  {
    name: 'permission-many',
    state: '30 requests wait: the count, the cards scroll',
    steps: states.PERMISSION_MANY,
    scope: 'chat.pending-area',
  },
  {
    name: 'form-questions',
    state: 'questions wait while OpenCode retries',
    steps: states.FORM_QUESTIONS,
    scope: 'chat.pending-area',
  },
  {
    name: 'form-card',
    state: 'a form of a subagent with every type of field, Submitted without its required field',
    steps: states.FORM_CARD,
    scope: 'chat.pending-area',
    css: states.TALL_PENDING,
  },
  {
    name: 'form-dismiss-step',
    state: 'the dismiss step of the questions, no reason typed',
    steps: states.FORM_DISMISS_STEP,
    scope: 'chat.pending-area',
  },
  {
    name: 'form-sending',
    state: 'the answers to questions are on their way',
    steps: states.FORM_SENDING,
    scope: 'chat.pending-area',
  },
  {
    name: 'form-answered',
    state: 'answered questions in the history, one unanswered',
    steps: states.FORM_ANSWERED,
    scope: 'chat.assistant-message',
  },
  {
    name: 'errors',
    state: 'three failed answers',
    steps: states.ERRORS,
    scope: 'chat.history-area',
    height: 700,
  },
  {
    name: 'notes',
    state: 'an interrupted answer, a stopped one, an unknown part open',
    steps: states.NOTES,
    scope: 'chat.history-area',
    height: 640,
  },
  {
    name: 'activity',
    state: 'only subagents work',
    steps: states.ACTIVITY,
    scope: 'chat.input-area',
  },
  {
    name: 'compacting',
    state: 'the session compacts',
    steps: states.COMPACTING,
    scope: 'chat.input-area',
  },
  {
    name: 'input-bar',
    // Wide enough for the approval mode, the review mode and the session grants to show their text
    // (they show their icon only in a narrower toolbar, SPEC-CHAT-02).
    width: 1100,
    state: 'an idle session with three session grants and a draft',
    steps: states.INPUT_BAR,
    scope: 'chat.input-area',
  },
  {
    name: 'context-chips',
    // Wide enough for the approval mode, the review mode and the session grants to show their text
    // (they show their icon only in a narrower toolbar, SPEC-CHAT-02).
    width: 1100,
    state: 'chips of every kind, two with a badge, and the text of Fix with OpenCode',
    steps: states.CONTEXT,
    scope: 'chat.input-area',
  },
  {
    name: 'usage',
    state: 'the usage of the session in the input toolbar',
    steps: states.USAGE,
    scope: 'chat.input-area',
  },
  {
    name: 'input-area',
    state: 'not connected, no provider, a failed send, a draft that is too long',
    steps: states.INPUT_AREA,
    scope: 'chat.input-area',
  },
  {
    name: 'interrupted',
    state: 'the session worked when OpenCode ended',
    steps: states.INTERRUPTED,
    scope: 'chat.input-area',
  },
  {
    name: 'revert',
    state: 'a staged revert: the reverted messages dimmed, the banner with Undo revert',
    steps: states.REVERT,
    scope: 'chat.app',
    height: 560,
    only: [
      'chat.app',
      'chat.history',
      'chat.user-message',
      'chat.user-text',
      'chat.assistant-message',
      'chat.revert',
      'chat.revert-icon',
      'chat.input-area',
      'chat.revert-notice',
      'chat.revert-text',
      'chat.undo-revert',
    ],
    // Revert shows while the pointer is over its message: shown on each for the picture.
    css: '[data-oc-id="chat.revert"] { opacity: 1; }',
  },
  {
    name: 'approval',
    // Wide enough for the approval mode, the review mode and the session grants to show their text
    // (they show their icon only in a narrower toolbar, SPEC-CHAT-02).
    width: 1100,
    state: 'a session run unattended, the list of approval modes open',
    steps: states.APPROVAL,
    scope: 'chat.app',
    height: 560,
    // The approval mode only: with the `...` of the header and the `+` of the chips (#168) all labels
    // made it larger than 150 KB; the rest is labelled in the other pictures.
    only: [
      'chat.app',
      'chat.header',
      'chat.unattended-badge',
      'chat.unattended-icon',
      'chat.history',
      'chat.permission-note',
      'chat.input-row',
      'chat.input-toolbar',
      'chat.approval',
      'chat.approval-picker',
      'chat.approval-icon',
      'chat.approval-text',
      'chat.approval-chevron-icon',
      'chat.approval-list',
      'chat.approval-option',
      'chat.approval-option-mark',
      'chat.approval-check-icon',
      'chat.approval-option-text',
      'chat.approval-option-label',
      'chat.approval-option-description',
    ],
  },
  {
    name: 'review',
    // Wide enough for the approval mode, the review mode and the session grants to show their text
    // (they show their icon only in a narrower toolbar, SPEC-CHAT-02).
    width: 1100,
    state: 'a session in the review mode Per task, the list of review modes open',
    steps: states.REVIEW,
    scope: 'chat.app',
    height: 520,
    // The review mode only, as for the approval mode: the rest is labelled in the other pictures.
    only: [
      'chat.app',
      'chat.input-row',
      'chat.input-toolbar',
      'chat.approval',
      'chat.review',
      'chat.review-picker',
      'chat.review-icon',
      'chat.review-text',
      'chat.review-chevron-icon',
      'chat.review-list',
      'chat.review-option',
      'chat.review-option-mark',
      'chat.review-check-icon',
      'chat.review-option-text',
      'chat.review-option-label',
      'chat.review-option-description',
      'chat.grants',
    ],
  },
  {
    name: 'pickers',
    state: 'the model and agent pickers, the list of agents open',
    steps: states.PICKERS,
    scope: 'chat.app',
    height: 560,
  },
  {
    name: 'model-list',
    state: 'the model list open: groups by provider, the current model checked, not set up last',
    steps: states.MODEL_LIST,
    scope: 'chat.app',
    height: 520,
    // The model list only: with all labels it was larger than 150 KB; the rest is labelled in the
    // other pictures.
    only: [
      'chat.app',
      'chat.input-row',
      'chat.input-toolbar',
      'chat.model-select',
      'chat.model-picker',
      'chat.model-picker-icon',
      'chat.model-picker-text',
      'chat.model-picker-chevron-icon',
      'chat.model-popup',
      'chat.model-filter',
      'chat.model-list',
      'chat.model-group',
      'chat.model-group-label',
      'chat.model-group-options',
      'chat.model-option',
      'chat.model-login-option',
      'chat.model-option-mark',
      'chat.model-check-icon',
      'chat.model-option-text',
      'chat.model-option-name',
      'chat.model-option-label',
      'chat.model-option-description',
      'chat.model-status',
    ],
  },
  {
    name: 'slash-commands',
    state: 'the slash commands: the list the `/` of the toolbar opened, Chat and OpenCode',
    steps: states.SLASH_COMMANDS,
    scope: 'chat.app',
    height: 560,
  },
  {
    name: 'completion',
    state: 'the completion popup of fake sources: ten commands, the popup full',
    steps: states.COMPLETION,
    bundle: 'completion',
    scope: 'chat.app',
    height: 560,
  },
  {
    name: 'completion-groups',
    state: 'the completion popup of fake sources: files and folders, and subagents',
    steps: states.COMPLETION_GROUPS,
    bundle: 'completion',
    scope: 'chat.app',
    height: 560,
  },
  {
    name: 'completion-status',
    state: 'the completion popup of fake sources: no matches',
    steps: states.COMPLETION_STATUS,
    bundle: 'completion',
    scope: 'chat.app',
    height: 360,
  },
  {
    name: 'deleted',
    state: 'the session was deleted',
    steps: states.DELETED,
    scope: 'chat.app',
    height: 360,
  },
  {
    name: 'history-scrolled',
    state:
      '300 messages, scrolled up, one rendered message has the focus, the session works: its right edge beside Jump to latest and Stop (where Send is)',
    steps: states.HISTORY_SCROLLED,
    scope: 'chat.app',
    height: 760,
  },
  {
    name: 'queue-held',
    state: 'three of five messages held after a Stop, one with attachments',
    steps: states.QUEUE_HELD,
    scope: 'chat.pending-area',
  },
  {
    name: 'queue-question',
    state: 'a send while messages are held: the question whether they go first',
    steps: states.QUEUE_QUESTION,
    scope: 'chat.pending-area',
  },
  {
    name: 'screen-reader',
    state: 'what only screen readers get, made visible',
    steps: states.SCREEN_READER,
    scope: 'chat.app',
    css: states.REVEAL,
    height: 780,
    // What screen readers get only, as for the approval mode (#168).
    only: [
      'chat.app',
      'chat.header',
      'chat.model-label',
      'chat.agent-label',
      'chat.history',
      'chat.history-spacer-before',
      'chat.history-spacer-after',
      'chat.message-heading',
      'chat.announcer',
      'chat.announcement',
      'chat.pending-area',
      'chat.pending-announcer',
      'chat.pending-announcement',
      'chat.permission-card',
      'chat.input',
      'chat.input-status',
    ],
  },
];
