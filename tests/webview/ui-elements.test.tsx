// @vitest-environment jsdom
// docs/ui-elements.md: the catalog of UI element IDs, kept in sync with the webview (the IDs and
// states it renders, `ELEMENT_STATES`) and with what VS Code renders from package.json.
import { act } from '@testing-library/preact';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  DiffMessage,
  DiffQueryMessage,
  ChangesQueryMessage,
  HostMessage,
  InitMessage,
  ViewMessage,
  ViewPending,
  ViewSession,
  ViewChange,
  ViewChangesGroup,
  ViewTaskResult,
  ViewTool,
} from '../../src/chat/protocol';
import { MAX_PROMPT_LENGTH, PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { CONTEXT } from '../../src/ids';
import { WELCOME_STATES } from '../../src/ui/sessionsWelcome';
import { start } from '../../src/webview/app';
import { toggleDiagram } from '../../src/webview/diagram';
import { type DiagramResult, setDiagramRenderer } from '../../src/webview/mermaid';
import { fakeSources } from './fixtures/completion-sources';
import { ELEMENT_STATES, type ElementId } from '../../src/webview/elements';
import { layOut, scrollTo } from './layout';

const ROOT = join(import.meta.dirname, '..', '..');
const WEBVIEW = join(ROOT, 'src', 'webview');
/** Every file under src/webview, as a path relative to it. */
const FILES = readdirSync(WEBVIEW, { recursive: true, encoding: 'utf8' }).filter((name) =>
  statSync(join(WEBVIEW, name)).isFile(),
);
const catalogText = readFileSync(join(ROOT, 'docs', 'ui-elements.md'), 'utf8');

/** The catalog rows: ID and the states listed for it. */
const catalog = new Map<string, string[]>();
/** Rows that look like catalog rows (`| `id` ...`) but do not have its five cells. */
const unparsed: string[] = [];
for (const line of catalogText.split('\n').filter((row) => row.startsWith('| `'))) {
  const cells = line.split('|').map((cell) => cell.trim());
  const id = /^`([a-z][\w.-]*)`$/.exec(cells[1] ?? '')?.[1];
  if (!id || cells.length !== 7 || cells[0] !== '' || cells[6] !== '') {
    unparsed.push(line);
    continue;
  }
  expect(catalog.has(id), `${id} is listed twice`).toBe(false);
  catalog.set(
    id,
    [...(cells[5] ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? ''),
  );
}
const catalogIds = (prefix: string) =>
  [...catalog.keys()]
    .filter((id) => id.startsWith(prefix))
    .map((id) => id.slice(prefix.length))
    .sort();

const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  contributes: {
    commands: { command: string }[];
    configuration: { properties: Record<string, unknown> };
    views: Record<string, { id: string }[]>;
    viewsContainers: { activitybar: { id: string }[] };
    viewsWelcome: { when: string }[];
  };
};

// Fixtures that together show every element in every state.
const session = (extra: Partial<ViewSession> = {}): ViewSession => ({
  id: 'ses_a',
  title: 'Title',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  ...extra,
});
const assistant = (id: string, extra: Partial<ViewMessage>): ViewMessage => ({
  id,
  role: 'assistant',
  parts: [],
  ...extra,
});
const tool = (id: string, status: ViewTool['status'], extra: Partial<ViewTool> = {}): ViewTool => ({
  kind: 'tool',
  id,
  name: 'read',
  status,
  icon: 'file',
  input: '{}',
  ...extra,
});
/** Every Markdown element of markdown.tsx. */
const MARKDOWN = [
  '### Heading',
  '',
  '**bold** *italic* ~~gone~~ `code` [link](https://opencode.ai/) and  ',
  'a break, and a file link: src/a.ts:3',
  '',
  '- [x] done',
  '- item',
  '',
  '1. first',
  '',
  '> quote',
  '',
  '| a | b |',
  '| - | - |',
  '| 1 | 2 |',
  '',
  '---',
  '',
  '```ts',
  'const a = 1;',
  '```',
].join('\n');
/**
 * Mermaid diagrams (SPEC-CHAT-10): drawn, invalid, too large, waiting for its turn, and one still
 * being written (no closing fence, at the end).
 */
const DIAGRAMS = [
  '```mermaid',
  'graph TD; drawn',
  '```',
  '',
  '```mermaid',
  'broken',
  '```',
  '',
  '```mermaid',
  'huge',
  '```',
  '',
  '```mermaid',
  'graph TD; waiting',
  '```',
  '',
  '```mermaid',
  'graph TD; A-->',
].join('\n');
/** Releases the diagram that waits for its turn (the stand-in holds it until the test ends). */
let releaseDiagram: () => void = () => undefined;
const diagramStandIn = (source: string): Promise<DiagramResult> => {
  if (source === 'broken') return Promise.resolve({ kind: 'invalid', message: 'Parse error' });
  if (source === 'huge') return Promise.resolve({ kind: 'too-large' });
  const drawn: DiagramResult = {
    kind: 'svg',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" class="flowchart" width="10" height="10"><g class="node"><text>A</text></g></svg>',
    title: '',
    description: '',
  };
  if (source !== 'graph TD; waiting') return Promise.resolve(drawn);
  return new Promise((resolve) => {
    releaseDiagram = () => resolve(drawn);
  });
};
const LONG = Array.from({ length: 201 }, () => 'line').join('\n');
/** A form of a subagent with every type of field (SPEC-PERM-05), cut after its fields. */
const FORM: ViewPending = {
  id: 'frm_2',
  kind: 'question',
  text: 'Set up',
  subagent: 'explore',
  moreFields: 2,
  fields: [
    { type: 'string', key: 'name', title: 'Name', description: 'Yours', required: true },
    { type: 'number', key: 'count', title: 'Count' },
    { type: 'boolean', key: 'sure', title: 'Sure' },
    {
      type: 'string',
      key: 'pick',
      title: 'Pick',
      options: [{ value: 'a', label: 'A', description: 'The first' }],
      moreOptions: 3,
      custom: true,
    },
    { type: 'multiselect', key: 'many', title: 'Many', options: [{ value: 'x', label: 'X' }] },
    { type: 'external', key: 'web', title: 'Sign in', url: 'https://opencode.ai/' },
  ],
};
/** The questions of the `question` tool: one field each. */
const QUESTIONS: ViewPending = {
  id: 'frm_1',
  kind: 'question',
  text: 'Which one?',
  questions: true,
  fields: [{ type: 'string', key: 'q0', description: 'Which one?', options: [], custom: true }],
};
/** The blocks of `subagent` calls in every status and with every part (SPEC-SUB-02, issue 300). */
const BLOCK_USAGE = {
  tokens: { input: 1200, output: 300, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  cost: 0.02,
};
const SUBAGENT_BLOCKS: ViewMessage = assistant('msg_sub', {
  parts: [
    // Every status; only a child that exists has Open.
    ...(['starting', 'working', 'waiting', 'failed', 'cancelled', 'interrupted'] as const).map(
      (status) =>
        tool(`b_${status}`, 'completed', {
          name: 'subagent',
          icon: 'organization',
          input: '',
          ...(status === 'starting' ? {} : { subagent: status }),
          subagentBlock: {
            status,
            agent: 'explore',
            task: 'Find the entry point',
            ...(status === 'starting' ? {} : { open: true as const }),
            ...(status === 'working' || status === 'waiting' ? { since: Date.now() } : {}),
          },
        }),
    ),
    // Done: the prompt, usage, the latest result of more than ten lines, and two older ones.
    tool('b_done', 'completed', {
      name: 'subagent',
      icon: 'organization',
      input: '',
      subagent: 'done',
      duration: 3200,
      at: 1_700_000_000_000,
      subagentBlock: {
        status: 'done',
        agent: 'explore',
        task: 'Find the entry point',
        prompt: 'Look for it.',
        promptMore: 3,
        open: true,
        usage: BLOCK_USAGE,
        omitted: 2,
        results: [
          { id: 'msg_r0', state: 'completed', text: 'The first part.', more: 3000, trimmed: true },
          { id: 'msg_r1', state: 'error', text: 'It failed.' },
          { id: 'msg_r2', state: 'cancelled', text: '', empty: true },
          { id: 'msg_r3', state: 'completed', text: LONG, more: 5 },
        ],
      },
    }),
    // The session of the child was deleted; a call that failed without a child; an empty prompt.
    tool('b_deleted', 'completed', {
      name: 'subagent',
      icon: 'organization',
      input: '',
      subagent: 'done',
      subagentBlock: { status: 'done', agent: 'explore', deleted: true, prompt: '' },
    }),
    tool('b_error', 'error', {
      name: 'subagent',
      icon: 'organization',
      input: '',
      error: 'Unknown agent',
      subagentBlock: { status: 'failed', error: 'Unknown agent' },
    }),
  ],
});
/** Two queued messages, one with attachments, of five (SPEC-CHAT-05). */
const QUEUE: Partial<ViewSession> = {
  queue: [
    { id: 'msg_q1', text: 'Then run the tests', attachments: 2 },
    { id: 'msg_q2', text: 'And fix the lint' },
  ],
  moreQueued: 3,
};
const MESSAGES: ViewMessage[] = [
  { id: 'msg_u', role: 'user', text: 'Hi' },
  assistant('msg_s', {
    streaming: true,
    parts: [
      { kind: 'reasoning', text: 'r', state: 'streaming' },
      // Reasoning without text that streams (issue 476): its row has a name for screen readers.
      { kind: 'reasoning', text: '', state: 'streaming' },
      { kind: 'text', text: 't', state: 'streaming', gap: true },
      tool('c1', 'streaming'),
      tool('c2', 'running'),
      tool('c2w', 'waiting'),
    ],
  }),
  assistant('msg_c', {
    parts: [
      { kind: 'reasoning', text: 'r', state: 'done' },
      { kind: 'text', text: MARKDOWN, state: 'done' },
      tool('c3', 'completed', { target: 'a.ts', file: 'a.ts', output: LONG, duration: 12 }),
      tool('c4', 'error', { error: 'File not found' }),
      { kind: 'unknown', type: 'future', json: '{}' },
      // Reasoning without text (#44): a plain row.
      { kind: 'reasoning', text: '', state: 'done', duration: 4200 },
      // `subagent` rows with their child's status (SPEC-SUB-02).
      ...(['working', 'waiting', 'done', 'failed', 'cancelled', 'interrupted'] as const).map(
        (subagent) => tool(`s_${subagent}`, 'completed', { name: 'subagent', subagent }),
      ),
      // Tool calls whose request went without this window's answer (SPEC-PERM-08).
      ...(
        [
          'answered-elsewhere',
          'withdrawn',
          'saved-approval',
          'unattended',
          'session-grant',
          'review-waiting',
          'accepted',
          'rejected-by-rules',
        ] as const
      ).map((permissionNote) => tool(`p_${permissionNote}`, 'completed', { permissionNote })),
      // A held edit rejected with feedback (SPEC-CHG-09, issue 358): the note and the feedback.
      tool('p_rejected', 'error', {
        permissionNote: 'rejected',
        permissionFeedback: 'Use the helper instead.',
      }),
      // The questions of a `question` call with their answers (SPEC-PERM-05).
      tool('q1', 'completed', {
        name: 'question',
        icon: 'comment-discussion',
        questions: [
          { title: 'Pick', text: 'Which one?', answers: ['A'] },
          { text: 'And?', answers: [] },
        ],
        moreQuestions: 1,
      }),
    ],
  }),
  assistant('msg_i', {
    streaming: true,
    incomplete: true,
    parts: [
      { kind: 'reasoning', text: 'r', state: 'incomplete' },
      { kind: 'text', text: 't', state: 'incomplete' },
      tool('c5', 'interrupted'),
    ],
  }),
  // A failed step (SPEC-CHAT-16) with Retry and Compact and retry, and a stopped one.
  assistant('msg_e', {
    error: { cause: 'Context window exceeded', message: 'too long', type: 'x', overflow: true },
  }),
  // The provider stopped the answer partway: the note that it is incomplete.
  assistant('msg_p', {
    parts: [{ kind: 'text', text: 'Partial', state: 'done' }],
    error: {
      cause: 'The provider blocked the answer (content filter)',
      message: 'blocked',
      type: 'provider.content-filter',
      incomplete: true,
    },
  }),
  assistant('msg_x', {
    cancelled: true,
    parts: [{ kind: 'text', text: 't', state: 'done' }],
  }),
  // The client instructions changed (SPEC-CFG-04, issue 391): one quiet line.
  { id: 'msg_notice', role: 'notice', notice: 'instructions' },
];
const init = (extra: Partial<InitMessage>): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_a',
  language: 'en',
  strings: chatStrings((text) => text),
  theme: 'dark',
  session: session(),
  connection: { state: 'connected', text: '', retry: false },
  history: { older: true, loadingOlder: true },
  messages: MESSAGES,
  ...extra,
});
/** 09:41:03 UTC on 6 December 2026. */
const AT = Date.UTC(2026, 11, 6, 9, 41, 3);
/** The times, and the footer of an answer of two steps (SPEC-CHAT-15, FR-CHAT-23). */
const METRICS: ViewMessage[] = [
  { id: 'msg_m1', role: 'user', text: 'Why does the build fail?', at: AT },
  assistant('msg_m2', {
    parts: [
      { kind: 'reasoning', text: 'Look at the build.', state: 'done', at: AT + 500, duration: 900 },
      tool('call_m', 'completed', { at: AT + 1500, duration: 40 }),
      { kind: 'text', text: 'Found it.', state: 'done', at: AT + 2000, duration: 3000 },
    ],
    step: {
      model: 'model-x',
      created: AT + 100,
      firstToken: AT + 600,
      completed: AT + 5000,
      tokens: { input: 2100, output: 380, reasoning: 20, cacheRead: 5, cacheWrite: 1 },
      cost: 0.004,
    },
  }),
  assistant('msg_m3', {
    parts: [{ kind: 'text', text: 'Fixed.', state: 'done', at: AT + 6000, duration: 1000 }],
    step: {
      model: 'model-y',
      created: AT + 5500,
      firstToken: AT + 6000,
      completed: AT + 7000,
      tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0,
    },
  }),
];
/** A failed answer and an interrupted one: the status row says so (issue 203). */
const FAILED_TURN: ViewMessage[] = [
  { id: 'msg_m4', role: 'user', text: 'Again.', at: AT + 20_000 },
  assistant('msg_m5', {
    parts: [{ kind: 'text', text: 'Half.', state: 'done' }],
    error: { cause: 'Network failure or timeout', message: 'closed', type: 'provider.transport' },
    step: { model: 'model-x', created: AT + 20_500, completed: AT + 21_000 },
  }),
];
const STOPPED_TURN: ViewMessage[] = [
  { id: 'msg_m6', role: 'user', text: 'Stop.', at: AT + 40_000 },
  assistant('msg_m7', {
    parts: [{ kind: 'text', text: 'Stopped.', state: 'done' }],
    cancelled: true,
    step: { model: 'model-x', created: AT + 40_500, completed: AT + 41_000 },
  }),
];
/** An answer the server ended before it was saved: the status row says Interrupted (issue 203). */
const CUT_TURN: ViewMessage[] = [
  { id: 'msg_m8', role: 'user', text: 'Go on.', at: AT + 60_000 },
  assistant('msg_m9', {
    parts: [{ kind: 'text', text: 'Cut off.', state: 'incomplete' }],
    incomplete: true,
    step: { model: 'model-x', created: AT + 60_500, completed: AT + 61_000 },
  }),
];
const STATUSES = ELEMENT_STATES['chat.status'];
const expand = (block: string): HostMessage => ({
  type: 'run',
  protocol: PROTOCOL,
  action: 'toggleBlock',
  block,
});
/** Host messages, and what the user does in between. */
/** Types `text` into the input box: the completion popup of the fake sources opens (#164). */
const typeInInput = (text: string) => () => {
  const field = document.querySelector<HTMLTextAreaElement>('[data-oc-id="chat.input"]');
  if (!field) throw new Error('no input box');
  field.focus();
  field.value = text;
  field.setSelectionRange(text.length, text.length);
  field.dispatchEvent(new Event('input', { bubbles: true }));
};

/** Types `text` into the filter of the open model list (issue 204). */
const typeInModelFilter = (text: string) => () => {
  const field = document.querySelector<HTMLInputElement>('[data-oc-id="chat.model-filter"]');
  if (!field) throw new Error('no model filter');
  field.value = text;
  field.dispatchEvent(new Event('input', { bubbles: true }));
};

/** The changed files under the answers (SPEC-CHG-02, -03, #228): every kind, state and note. */
const change = (path: string, extra: Partial<ViewChange> = {}): ViewChange => ({
  path,
  kind: 'modified',
  added: 2,
  removed: 1,
  state: 'unreviewed',
  ...extra,
});
const CHANGES_TURN: ViewMessage[] = [
  { id: 'msg_ch1', role: 'user', text: 'Change it.' },
  assistant('msg_ch2', {
    parts: [{ kind: 'text', text: 'Changed.', state: 'done' }],
    changes: {
      turn: 'msg_ch1',
      state: 'ready',
      files: [
        change('src/a.ts'),
        change('src/b.ts', { kind: 'added', state: 'accepted' }),
        change('img/logo.png', {
          kind: 'added',
          added: 0,
          removed: 0,
          binary: true,
          size: 2_097_152,
          state: 'discarded',
        }),
        change('old.ts', { kind: 'deleted', added: 0, removed: 40, size: 1229 }),
        change('big.json', { size: 900_000, tooLarge: true }),
        // No content before the change for the native diff editor: Open diff off (issue 232).
        change('latin1.txt', { noBefore: true }),
        ...Array.from({ length: 50 }, (_, index) => change(`f${String(index)}.ts`)),
      ],
      moreChanges: 3,
    },
  }),
];
/** A turn of one answer: the history renders its end, so each block state gets an init of its own. */
const CHANGES_NOTES: ViewMessage[][] = [
  [
    { id: 'msg_ch3', role: 'user', text: 'Again.' },
    assistant('msg_ch4', { changes: { turn: 'msg_ch3', state: 'loading', files: [] } }),
  ],
  [
    { id: 'msg_ch5', role: 'user', text: 'Again.' },
    assistant('msg_ch6', {
      changes: { turn: 'msg_ch5', state: 'failed', files: [change('c.ts')] },
    }),
  ],
  [
    { id: 'msg_ch7', role: 'user', text: 'Again.' },
    assistant('msg_ch8', { changes: { turn: 'msg_ch7', state: 'snapshotsOff', files: [] } }),
  ],
  // A staged revert took the turn back (SPEC-CHG-07).
  [
    { id: 'msg_ch9', role: 'user', text: 'Again.' },
    assistant('msg_ch10', {
      changes: { turn: 'msg_ch9', state: 'ready', files: [change('d.ts')], reverted: true },
    }),
  ],
];
/** The task results (SPEC-CHG-10, #235): every state, note and button state, each in an init. */
const taskTurn = (n: number, task: Partial<ViewTaskResult>): ViewMessage[] => [
  { id: `msg_tr${String(n)}a`, role: 'user', text: 'Do the task.' },
  { id: `msg_tr${String(n)}b`, role: 'user', text: 'And more.' },
  assistant(`msg_tr${String(n)}c`, {
    parts: [{ kind: 'text', text: 'Done.', state: 'done' }],
    taskResult: {
      from: `msg_tr${String(n)}a`,
      to: `msg_tr${String(n)}b`,
      state: 'ready',
      files: [],
      unresolved: 0,
      ...task,
    },
  }),
];
const TASK_RESULTS: ViewMessage[][] = [
  // Rows, rows no diff lists, files past the rows: every note of a full result.
  taskTurn(1, {
    files: [
      // The marks of review mode "per change" (#359).
      change('src/a.ts', { marks: ['withoutReview', 'formatter', 'afterAccept'] }),
      change('src/b.ts', { state: 'accepted' }),
    ],
    unlisted: [
      { path: 'gen/out.ts', state: 'unreviewed' },
      { path: 'gen/done.ts', state: 'accepted' },
    ],
    moreChanges: 2,
    unresolved: 4,
  }),
  taskTurn(2, { state: 'loading' }),
  taskTurn(3, { state: 'failed', files: [change('c.ts')], unresolved: 1 }),
  taskTurn(4, { files: [change('d.ts')], unresolved: 1, reverted: true }),
  // A task that changed no file.
  taskTurn(5, {}),
  taskTurn(6, { state: 'snapshotsOff' }),
  // Everything reviewed: Accept all off.
  taskTurn(7, { files: [change('e.ts', { state: 'accepted' })] }),
  // A row that changed again after the task (#286): its mark, its Discard, the note.
  taskTurn(8, { files: [change('f.ts', { changedAgain: true })], unresolved: 1, changedAgain: 1 }),
];
/** The diffs in the rows of edit, patch and write calls (SPEC-CHAT-04, decision 8 of #16, #234). */
const TOOL_DIFFS: ViewMessage[] = [
  { id: 'msg_td1', role: 'user', text: 'Edit it.' },
  assistant('msg_td2', {
    parts: [
      {
        kind: 'tool',
        id: 'td1',
        name: 'patch',
        status: 'completed',
        icon: 'diff',
        input: '{}',
        target: 'src/a.ts and 54 more',
        files: [
          { path: 'src/a.ts', kind: 'modified', added: 2, removed: 1 },
          { path: 'src/new.ts', kind: 'added', added: 9, removed: 0 },
          { path: 'src/old.ts', kind: 'deleted', added: 0, removed: 3 },
          ...Array.from({ length: 52 }, (_, index) => ({
            path: `f${String(index)}.ts`,
            kind: 'modified' as const,
            added: 1,
            removed: 1,
          })),
        ],
        moreFiles: 4,
        changed: { added: 63, removed: 56 },
      },
      {
        kind: 'tool',
        id: 'td2',
        name: 'write',
        status: 'completed',
        icon: 'new-file',
        input: '{}',
        target: 'src/new.ts',
        reveal: true,
      },
    ],
  }),
];
/** What the webview posted to the host: the diff queries are answered from it. */
const uiPosted: unknown[] = [];
/** The host answers the newest diff query (SPEC-CHG-03). */
const answerDiff = (extra: Partial<DiffMessage>) => () => {
  const query = uiPosted.findLast(
    (message): message is DiffQueryMessage => (message as { type?: string }).type === 'diffQuery',
  );
  if (!query) throw new Error('no diffQuery');
  window.dispatchEvent(
    new MessageEvent('message', {
      data: {
        type: 'diff',
        protocol: PROTOCOL,
        seq: query.seq,
        turn: query.turn,
        path: query.path,
        view: query.view,
        ...extra,
      },
    }),
  );
};
/** The host answers the newest query of the changes panel (SPEC-CHG-02 per session, issue 254). */
const answerChanges = (groups: ViewChangesGroup[], loadingOlder: boolean) => () => {
  const query = uiPosted.findLast(
    (message): message is ChangesQueryMessage =>
      (message as { type?: string }).type === 'changesQuery',
  );
  if (!query) throw new Error('no changesQuery');
  window.dispatchEvent(
    new MessageEvent('message', {
      data: {
        type: 'sessionChanges',
        protocol: PROTOCOL,
        seq: query.seq,
        groups,
        history: { older: true, loadingOlder },
      },
    }),
  );
};
/** The groups of the panel: a turn of 2,001 files on its second page, one whose rows are on their
 * way, a reverted one and a running one. */
const PANEL_GROUPS: ViewChangesGroup[] = [
  {
    turn: 'msg_ch1',
    messageID: 'msg_ch1',
    title: 'Change it.',
    at: AT,
    files: 2001,
    reviewed: 1,
    rows: {
      page: 1,
      changes: {
        turn: 'msg_ch1',
        state: 'ready',
        files: [change('src/p1000.ts'), change('src/p1001.ts', { state: 'accepted' })],
        moreChanges: 999,
      },
    },
  },
  { turn: 'msg_ch3', messageID: 'msg_ch3', title: 'Again.', at: AT, files: 3, reviewed: 0 },
  {
    turn: 'msg_ch9',
    messageID: 'msg_ch9',
    title: 'Again.',
    files: 1,
    reviewed: 0,
    reverted: true,
    rows: {
      page: 0,
      changes: { turn: 'msg_ch9', state: 'ready', files: [change('d.ts')] },
      cut: 50,
    },
  },
  {
    turn: 'msg_ch11',
    messageID: 'msg_ch11',
    title: 'Again.',
    files: 1,
    reviewed: 0,
    running: true,
  },
  // Review 1: open groups the host did not load.
  {
    turn: 'msg_ch13',
    messageID: 'msg_ch13',
    title: '',
    files: 1,
    reviewed: 0,
    unloaded: 'evicted',
  },
  {
    turn: 'msg_ch15',
    messageID: 'msg_ch15',
    title: 'Again.',
    files: 1,
    reviewed: 0,
    unloaded: 'tooMany',
  },
];
const DIFF_PATCH = [
  'Index: src/a.ts',
  '===================================================================',
  '--- src/a.ts\t',
  '+++ src/a.ts\t',
  '@@ -1,3 +1,3 @@',
  ' one',
  '-two',
  '+2',
  ' three',
  '\\ No newline at end of file',
  '',
].join('\n');
const CHANGE = (path: string) => `msg_ch2/change/${path}`;

const FIXTURES: (HostMessage | (() => unknown))[] = [
  // The chips of a sent message (issue 195): every kind, read-only.
  init({
    messages: [
      {
        id: 'msg_chips',
        role: 'user',
        text: 'Look at these',
        context: [
          { kind: 'file', label: 'a.ts' },
          { kind: 'file', label: '.env', sensitive: true },
          { kind: 'selection', label: 'b.ts', start: 3, end: 10 },
          { kind: 'folder', label: 'src/' },
          { kind: 'agent', label: 'reviewer' },
        ],
      },
    ],
  }),
  // A staged revert (SPEC-CHG-07): every message reverted, the banner with Undo revert.
  // The boundary sorts before both messages' IDs: both are reverted.
  init({ messages: MESSAGES.slice(0, 2), session: session({ revert: { messageID: 'msg_a' } }) }),
  init({ session: session({ folder: 'api', model: 'model-x', agent: 'build' }) }),
  // The block of a subagent call in its parent's stream (SPEC-SUB-02, issue 300): every status, the
  // prompt, the results, the earlier ones, each expanded.
  init({ messages: [SUBAGENT_BLOCKS] }),
  expand('msg_sub/prompt/b_done'),
  expand('msg_sub/prompt/b_deleted'),
  expand('msg_sub/result/b_done/msg_r3'),
  expand('msg_sub/earlier/b_done'),
  // A subagent's chat editor (SPEC-SUB-06, #299): its line with the chain and the link, a working
  // subagent's read-only box, then a deleted parent.
  init({
    session: session({
      busy: true,
      parent: { agent: 'explore', chain: ['Main', 'Middle', 'Deeper'], more: true },
    }),
  }),
  init({ session: session({ parent: { agent: 'explore', chain: [], deleted: true } }) }),
  // The host named the files of the answer (SPEC-CHAT-12): a file link and a tool row's link.
  { type: 'paths', protocol: PROTOCOL, messageID: 'msg_c', paths: ['a.ts', 'src/a.ts:3'] },
  expand('msg_c/reasoning/0'),
  expand('msg_c/tool/c3'),
  expand('msg_c/tool/c4'),
  expand('msg_c/unknown/4'),
  // Copy of a code block, clicked: its copied state.
  () => document.querySelector<HTMLElement>('button[aria-label="Copy code"]')?.click(),
  () => {
    // Scrolled up: Jump to latest shows.
    const log = document.querySelector<HTMLElement>('[role="log"]');
    if (log)
      scrollTo(layOut(log, { scrollHeight: 3000, clientHeight: 500, scrollTop: 0 }) && log, 100);
  },
  // Mermaid diagrams in every state (SPEC-CHAT-10, issue 390), drawn by a stand-in; then Show
  // source of the drawn one (the command the host runs back) and its Copy source.
  init({
    messages: [assistant('msg_d', { parts: [{ kind: 'text', text: DIAGRAMS, state: 'done' }] })],
  }),
  // The stand-in's results arrive one after the other (one diagram at a time): a task each.
  ...Array.from({ length: 6 }, () => () => new Promise<void>((resolve) => setTimeout(resolve, 0))),
  () => document.querySelector<HTMLElement>('button[aria-label="Copy source"]')?.click(),
  () => toggleDiagram(document.querySelector<HTMLElement>('[data-diagram]')?.dataset.diagram),
  // A long history with the focus in its first message, scrolled to the end: the focused message
  // stays rendered, a spacer between.
  init({
    messages: [
      assistant('msg_f', { parts: [tool('c9', 'completed')] }),
      ...Array.from({ length: 60 }, (_, index): ViewMessage => ({
        id: `msg_x${String(index)}`,
        role: 'user',
        text: 'x',
      })),
    ],
  }),
  () => {
    const log = document.querySelector<HTMLElement>('[role="log"]');
    log?.querySelector<HTMLElement>('button[data-block]')?.focus();
    if (log)
      scrollTo(layOut(log, { scrollHeight: 8000, clientHeight: 500, scrollTop: 0 }) && log, 7000);
  },
  init({ messages: MESSAGES }),
  ...STATUSES.map((status): HostMessage => ({
    type: 'patch',
    protocol: PROTOCOL,
    session: session({
      status,
      statusText: status,
      ...(status === 'interrupted' && { continuable: true as const }),
    }),
  })),
  ...(['connecting', 'disconnected', 'error', 'restricted'] as const).map((state): HostMessage => ({
    type: 'patch',
    protocol: PROTOCOL,
    connection: { state, text: state, retry: state !== 'connecting' },
  })),
  // Working, retrying, waiting for a permission and an answer (announced), without a connection
  // or a provider, with a draft too long and a send that failed.
  init({
    messages: [],
    session: session({ busy: true, retry: { attempt: 2, remainingMs: 5000 } }),
    connection: { state: 'disconnected', text: 'x', retry: false, noProvider: true },
  }),
  {
    type: 'patch',
    protocol: PROTOCOL,
    session: session({
      busy: true,
      pending: [{ id: 'per_1', kind: 'permission', text: 'read .env' }, QUESTIONS],
    }),
  },
  // Connected, four requests (the count): a card with everything, its deny step open with the
  // other request of its step (denying), the confirmations of "Allow all" of a shell card that
  // lists fewer commands than it allows and of Save of a card that lists fewer patterns
  // (confirming), the dismiss step of the questions
  // (dismissing), then the answers on their way (sending).
  {
    type: 'patch',
    protocol: PROTOCOL,
    connection: { state: 'connected', text: '', retry: false },
    session: session({
      busy: true,
      pending: [
        {
          id: 'per_1',
          kind: 'permission',
          text: 'npm test',
          action: 'shell',
          targets: ['npm test'],
          canSave: true,
          canGrant: true,
          patterns: ['npm test *'],
          subagent: 'explore',
          step: [{ id: 'per_2', action: 'shell', text: 'npm run lint' }],
        },
        {
          id: 'per_2',
          kind: 'permission',
          text: 'npm run lint',
          step: [{ id: 'per_1', action: 'shell', text: 'npm test' }],
        },
        // "Allow for this session" of `*`: the warning (#86).
        {
          id: 'per_3',
          kind: 'permission',
          text: 'read .env',
          action: 'read',
          targets: ['.env'],
          canGrant: true,
          patterns: ['*'],
          broad: ['*'],
        },
        // A card of several requests (#98): its count, "Allow all" and a cut list of targets.
        {
          id: 'per_4',
          kind: 'permission',
          text: 'read a.ts, b.ts',
          action: 'read',
          key: 'group-4',
          group: ['per_5'],
          targets: ['a.ts', 'b.ts'],
          moreTargets: 3,
          unlisted: 3,
          canSave: true,
          patterns: ['src/*'],
          morePatterns: 2,
        },
        // A shell card of several (#138): a whole command that runs more than OpenCode asks
        // about, in a folder, cut, with a hidden character, an input key the shell tool
        // does not have; one not available; the summary.
        {
          id: 'per_6',
          kind: 'permission',
          text: 'shell export X=1; npm test',
          action: 'shell',
          key: 'group-6',
          group: ['per_7'],
          targets: ['npm test', 'ls'],
          commands: [
            {
              parts: [
                { text: 'export X=1\u202E', kind: 'also' },
                { text: '; ' },
                { text: 'npm test', kind: 'asked' },
              ],
              more: 10,
              workdir: '/tmp',
              also: ['export X=1\u202E'],
              asked: ['npm test'],
              other: ['cwd=/var'],
            },
            { resources: ['ls'], moreResources: 2 },
          ],
          commandsAlso: 1,
          commandsMissing: 1,
          moreCommands: 1,
          unlisted: 1,
        },
        QUESTIONS,
        FORM,
      ],
    }),
  },
  () => document.querySelector<HTMLElement>('[data-oc-id="chat.permission-deny"]')?.click(),
  () =>
    document
      .querySelector<HTMLElement>('[data-request="per_6"] [data-oc-id="chat.permission-allow-all"]')
      ?.click(),
  () =>
    document
      .querySelector<HTMLElement>('[data-request="per_4"] [data-oc-id="chat.permission-save"]')
      ?.click(),
  () =>
    document
      .querySelector<HTMLElement>('[data-request="frm_1"] [data-oc-id="chat.form-dismiss"]')
      ?.click(),
  // Submit without the required name: the field shows its error (invalid).
  () =>
    document
      .querySelector<HTMLElement>('[data-request="frm_2"] [data-oc-id="chat.form-submit"]')
      ?.click(),
  {
    type: 'patch',
    protocol: PROTOCOL,
    session: session({
      busy: true,
      pending: [
        { id: 'per_1', kind: 'permission', text: 'npm test', sending: true },
        { ...FORM, sending: true },
      ],
    }),
  },
  // Review cards (SPEC-CHG-09, issue 358): a subagent's held edit of three files (the rows open,
  // one with unsaved changes, one changed since it was proposed, one whose diff is cut; two more
  // files), a change that cannot be shown with its input while its rule check runs (checking),
  // one without input, and one shown in full (Accept settling). Then its reject step with the
  // other request of its step (rejecting), the confirmation of Accept (confirming), and an answer
  // on its way (sending).
  {
    type: 'patch',
    protocol: PROTOCOL,
    session: session({
      busy: true,
      pending: [
        {
          id: 'per_r1',
          kind: 'review',
          text: 'edit src/a.ts',
          action: 'edit',
          subagent: 'explore',
          step: [{ id: 'per_r9', action: 'read', text: 'read c.ts' }],
          review: {
            tool: 'apply_patch',
            files: [
              { path: 'src/a.ts', kind: 'modified', added: 2, removed: 1, unsaved: true },
              { path: 'b.ts', kind: 'added', added: 3, removed: 0, changed: true },
              { path: 'c.ts', kind: 'deleted', added: 0, removed: 9, cut: true },
              { path: 'm.ts', from: 'old.ts', kind: 'modified', added: 1, removed: 1 },
              { path: 'l.txt', kind: 'modified', added: 1, removed: 1, lossy: true, unknown: true },
            ],
            moreFiles: 2,
            unshown: 4,
            changed: 1,
            unknown: 1,
            overwrite: [1, 4],
          },
        },
        {
          id: 'per_r2',
          kind: 'review',
          text: 'edit d.ts',
          action: 'edit',
          review: {
            tool: 'edit',
            files: [],
            missing: true,
            input: [{ key: 'filePath', value: 'd.ts' }],
            checking: true,
          },
        },
        {
          id: 'per_r3',
          kind: 'review',
          text: 'edit e.ts',
          action: 'edit',
          review: { tool: 'edit', files: [], missing: true },
        },
        {
          id: 'per_r4',
          kind: 'review',
          text: 'edit f.ts',
          action: 'edit',
          review: {
            tool: 'edit',
            files: [{ path: 'f.ts', kind: 'modified', added: 1, removed: 1 }],
          },
        },
      ],
    }),
  },
  () =>
    document
      .querySelector<HTMLElement>('[data-request="per_r1"] [data-oc-id="chat.review-reject"]')
      ?.click(),
  () =>
    document
      .querySelector<HTMLElement>('[data-request="per_r3"] [data-oc-id="chat.review-accept"]')
      ?.click(),
  {
    type: 'patch',
    protocol: PROTOCOL,
    session: session({
      busy: true,
      pending: [
        {
          id: 'per_r1',
          kind: 'review',
          text: 'edit src/a.ts',
          action: 'edit',
          sending: true,
          review: {
            tool: 'edit',
            files: [{ path: 'src/a.ts', kind: 'modified', added: 2, removed: 1 }],
          },
        },
      ],
    }),
  },
  // Only subagents work: Stop and Send in the toolbar. Then a Stop under way, in all places.
  { type: 'patch', protocol: PROTOCOL, session: session({ subagents: 2 }) },
  {
    type: 'patch',
    protocol: PROTOCOL,
    session: session({
      subagents: 1,
      stopping: true,
      pending: [QUESTIONS],
    }),
  },
  { type: 'patch', protocol: PROTOCOL, session: session({ busy: true, stopping: true }) },
  // The queue (SPEC-CHAT-05, -07): queued while the session works, a Remove on its way
  // (removing), then held after a Stop (held), and a send that asks about them first.
  { type: 'patch', protocol: PROTOCOL, session: session({ busy: true, ...QUEUE }) },
  () => document.querySelector<HTMLElement>('[data-oc-id="chat.queue-remove"]')?.click(),
  { type: 'patch', protocol: PROTOCOL, session: session({ held: true, ...QUEUE }) },
  { type: 'addDraft', protocol: PROTOCOL, text: 'After the held ones' },
  { type: 'run', protocol: PROTOCOL, action: 'send' },
  { type: 'addDraft', protocol: PROTOCOL, text: 'x'.repeat(MAX_PROMPT_LENGTH + 1) },
  { type: 'result', protocol: PROTOCOL, action: 'send', ok: false, error: 'Not sent.' },
  // The model and agent pickers (SPEC-CFG-07, #165): the header's buttons, the toolbar's two
  // pickers, and the agent list open with its description and its "more" note.
  init({
    messages: [],
    agents: {
      list: [{ name: 'build', description: 'Builds the project' }, { name: 'plan' }],
      more: 3,
    },
    session: session({
      model: 'model-x',
      modelLabel: 'Model X (high)',
      provider: 'Provider X',
      agent: 'build',
      agentPicker: true,
    }),
  }),
  () => document.querySelector<HTMLElement>('[data-oc-id="chat.agent-picker"]')?.click(),
  // The model list (SPEC-CFG-07, issue 204): open (expanded) while it loads, the answer of no model,
  // then open again on 501 models of two providers and one that is not set up: the groups, the
  // current model checked and active, the "more" status; a filter that matches nothing, one that
  // leaves only the login (active), and Escape.
  () => document.querySelector<HTMLElement>('[data-oc-id="chat.model-picker"]')?.click(),
  { type: 'models', protocol: PROTOCOL, seq: 0, models: [], notSetUp: [], moreModels: 0 },
  () => document.querySelector<HTMLElement>('[data-oc-id="chat.model-picker"]')?.click(),
  () => document.querySelector<HTMLElement>('[data-oc-id="chat.model-picker"]')?.click(),
  {
    type: 'models',
    protocol: PROTOCOL,
    seq: 1,
    models: Array.from({ length: 501 }, (_, index) => ({
      providerID: index < 2 ? 'provider-x' : 'provider-y',
      id: index === 0 ? 'model-x' : `model-${String(index)}`,
      name: index === 0 ? 'Model X' : `Model ${String(index)}`,
      provider: index < 2 ? 'Provider X' : 'Provider Y',
      ...(index === 0 ? { detail: '200K context' } : {}),
    })),
    notSetUp: [{ providerID: 'later', name: 'Later' }],
    current: { providerID: 'provider-x', id: 'model-x' },
    moreModels: 0,
  },
  typeInModelFilter('zzz'),
  typeInModelFilter('later'),
  () =>
    document
      .querySelector<HTMLElement>('[data-oc-id="chat.model-filter"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  // A session run unattended (SPEC-PERM-04): the badge, the picker, its list open on a mode; with
  // three session grants (issue 177): their button; the `/` of the slash commands (SPEC-CHAT-08).
  init({
    messages: [],
    session: session({ approval: 'unattended', review: 'perTask', grants: 3 }),
    commands: [{ name: 'new', source: 'client' }],
  }),
  () => document.querySelector<HTMLElement>('[data-oc-id="chat.approval-picker"]')?.click(),
  // The review mode (SPEC-CHG-11): its list open on a mode.
  () => document.querySelector<HTMLElement>('[data-oc-id="chat.review-picker"]')?.click(),
  // Review mode "per change" with saved edit approvals (SPEC-PERM-06, #360): the header's warning
  // with Show and Remove, then a failed read.
  init({
    messages: [],
    session: session({
      approval: 'unattended',
      review: 'perChange',
      savedEdits: { state: 'found', count: 3 },
    }),
  }),
  init({
    messages: [],
    session: session({ review: 'perChange', savedEdits: { state: 'failed' } }),
  }),
  // The todo line (SPEC-CHAT-13, issue 392): every status, the item in progress and "1 more item",
  // opened by the host's run; a `todowrite` row with an item added, removed and changed, "and 2
  // more", and one that changed nothing.
  init({
    messages: [
      {
        id: 'msg_todo',
        role: 'assistant',
        parts: [
          {
            kind: 'tool',
            id: 'call_todo1',
            name: 'todowrite',
            status: 'completed',
            icon: 'checklist',
            target: 'Todo list updated',
            input: '{}',
            todoChanges: {
              items: [
                { change: 'added', content: 'New', status: 'pending' },
                { change: 'removed', content: 'Old', status: 'pending' },
                { change: 'changed', content: 'Fix', status: 'completed', before: 'in_progress' },
              ],
              more: 2,
            },
          },
          {
            kind: 'tool',
            id: 'call_todo2',
            name: 'todowrite',
            status: 'completed',
            icon: 'checklist',
            target: 'Todo list updated',
            input: '{}',
            todoChanges: { items: [] },
          },
        ],
      },
    ],
    session: session({
      todo: {
        message: 'msg_todo',
        call: 'call_todo1',
        items: [
          { content: 'Read', status: 'completed' },
          { content: 'Fix', status: 'in_progress' },
          { content: 'Test', status: 'pending' },
          { content: 'Old', status: 'cancelled' },
        ],
        more: 1,
        total: 5,
        counts: { pending: 2, in_progress: 1, completed: 1, cancelled: 1 },
        current: 'Fix',
      },
    }),
  }),
  { type: 'run', protocol: PROTOCOL, action: 'toggleTodo' },
  // The "N agents" pill and its list (SPEC-SUB-04, issue 301): a bell while one waits; the list open
  // on three running subagents at three levels (one without an agent, a task or a time) and "and 3
  // more", the last entry active, then none left (the note), then closed.
  init({
    messages: [],
    session: session({
      subagents: 6,
      runningAgents: {
        rows: [
          {
            id: 'ses_c1',
            agent: 'explore',
            task: 'Find the entry point',
            status: 'working',
            level: 1,
            since: Date.now(),
          },
          {
            id: 'ses_c2',
            agent: 'general',
            task: 'Read the docs',
            status: 'waiting',
            level: 2,
            since: Date.now(),
          },
          { id: 'ses_c3', status: 'working', level: 3 },
        ],
        more: 3,
        waiting: 1,
      },
    }),
  }),
  () => document.querySelector<HTMLElement>('[data-oc-id="chat.agents-button"]')?.click(),
  () =>
    document
      .querySelector<HTMLElement>('[data-oc-id="chat.agents-list"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })),
  { type: 'patch', protocol: PROTOCOL, session: session() },
  () =>
    document
      .querySelector<HTMLElement>('[data-oc-id="chat.agents-list"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  // The times, the footer of an answer expanded, and the usage of the session (SPEC-CHAT-14, -15).
  init({
    messages: METRICS,
    session: session({
      usage: {
        tokens: { input: 2200, output: 390, reasoning: 20, cacheRead: 5, cacheWrite: 1 },
        cost: 0.004,
        context: { used: 2526, limit: 100_000 },
      },
    }),
  }),
  expand('msg_m3/metrics/0'),
  init({ messages: FAILED_TURN }),
  init({ messages: STOPPED_TURN }),
  init({ messages: CUT_TURN }),
  // The changed files under the answers and their diffs (SPEC-CHG-02, -03, #228).
  init({ messages: CHANGES_TURN }),
  { type: 'run', protocol: PROTOCOL, action: 'showAll', block: 'msg_ch2/changes/0' },
  expand(CHANGE('src/a.ts')),
  answerDiff({ patch: DIFF_PATCH, moreLines: 12, cutLine: true }),
  { type: 'run', protocol: PROTOCOL, action: 'toggleWhole', block: CHANGE('src/a.ts') },
  answerDiff({ patch: DIFF_PATCH }),
  expand(CHANGE('src/b.ts')),
  answerDiff({ reason: 'binary' }),
  expand(CHANGE('f0.ts')),
  answerDiff({ reason: 'tooLarge' }),
  expand(CHANGE('f1.ts')),
  answerDiff({ reason: 'truncated', patch: DIFF_PATCH }),
  expand(CHANGE('f2.ts')),
  answerDiff({ reason: 'gone' }),
  expand(CHANGE('f3.ts')),
  answerDiff({ reason: 'failed' }),
  // Open diff off in the bar of a diff without content before the change (issue 232).
  expand(CHANGE('latin1.txt')),
  answerDiff({ patch: DIFF_PATCH }),
  // One still on its way.
  expand(CHANGE('f4.ts')),
  ...CHANGES_NOTES.map((messages) => init({ messages })),
  ...TASK_RESULTS.map((messages) => init({ messages })),
  // A task whose subagents changed files (#303): the subagents' lines (one deleted), who changed
  // each row, and an open row with each source's diff.
  init({
    messages: taskTurn(9, {
      files: [change('src/s.ts', { sources: [{}, { child: 'ses_sub1', name: 'explore' }] })],
      unlisted: [
        {
          path: 'gen/g.ts',
          state: 'unreviewed',
          sources: [{ child: 'ses_sub2', name: 'general', deleted: true }],
        },
      ],
      subagents: [
        { id: 'ses_sub1', name: 'explore', files: 1 },
        { id: 'ses_sub2', name: 'general', files: 1, deleted: true },
      ],
      bySubagents: 2,
      unresolved: 2,
    }),
  }),
  expand('msg_tr9c/change/src/s.ts'),
  // Discard all off while the agent works (#235).
  init({
    messages: taskTurn(8, { files: [change('f.ts')], unresolved: 1 }),
    session: session({ busy: true }),
  }),
  // Discard off while the agent works (SPEC-CHG-05, #233).
  init({
    messages: [
      { id: 'msg_ch11', role: 'user', text: 'Again.' },
      assistant('msg_ch12', {
        changes: { turn: 'msg_ch11', state: 'ready', files: [change('e.ts')] },
      }),
    ],
    session: session({ busy: true }),
  }),
  // The session's changes panel (SPEC-CHG-02 per session, issue 254): "Changes (n)" opens it, it
  // reads; then its groups, paging, Load earlier; then none and the older page on its way.
  init({
    messages: CHANGES_TURN,
    session: session({ changes: 2001 }),
    history: { older: true, loadingOlder: false },
  }),
  { type: 'run', protocol: PROTOCOL, action: 'showChanges' },
  answerChanges(PANEL_GROUPS, false),
  { type: 'run', protocol: PROTOCOL, action: 'toggleBlock', block: 'changes-panel/group/msg_ch3' },
  answerChanges([], true),
  // The diffs in the rows of tool calls (#234): an expanded patch call lists its files, one of them
  // open on its diff; a write row links to the answer's list.
  init({ messages: TOOL_DIFFS }),
  expand('msg_td2/tool/td1'),
  expand('msg_td2/toolfile/td1/0'),
  answerDiff({ patch: DIFF_PATCH }),
  { type: 'run', protocol: PROTOCOL, action: 'showAll', block: 'msg_td2/toolfiles/td1' },
  // The same without the limit of the model: "context n/a".
  {
    type: 'patch',
    protocol: PROTOCOL,
    session: session({
      usage: {
        tokens: { input: 2200, output: 390, reasoning: 20, cacheRead: 5, cacheWrite: 1 },
        cost: 0.004,
        context: { used: 2526 },
      },
    }),
  },
  // The completion popup with the fake sources (#164): many entries, groups, none, loading.
  typeInInput('/500'),
  typeInInput('Look at @'),
  typeInInput('/zzz'),
  typeInInput('/loading'),
  // Context chips of every kind, with every badge (SPEC-CHAT-09, #168, #196).
  {
    type: 'addContext',
    protocol: PROTOCOL,
    items: [
      { kind: 'file', uri: 'file:///w/a.ts', label: 'a.ts', ignored: true },
      { kind: 'file', uri: 'file:///w/.env', label: '.env', sensitive: true },
      { kind: 'folder', uri: 'file:///w/src', label: 'src/' },
      { kind: 'selection', uri: 'file:///w/b.ts', label: 'b.ts', start: 3, end: 10, unsaved: true },
      { kind: 'agent', name: 'explore', label: 'explore' },
    ],
  },
  init({ messages: [] }),
  init({ messages: [], session: session({ presence: 'loading' }) }),
  init({ session: session({ presence: 'deleted' }) }),
];

describe('UI element IDs (docs/ui-elements.md)', () => {
  let root: HTMLElement;
  let stop: () => void;
  /** Every ID rendered by the fixtures, with the states it had. */
  const rendered = new Map<string, Set<string>>();
  const unnamed: string[] = [];
  /** Every class of the rendered elements but the highlight.js token classes. */
  const classes = new Set<string>();
  /** The highlight.js token classes, with the ID of their element. */
  const tokenClasses = new Set<string>();

  beforeEach(async () => {
    setDiagramRenderer(diagramStandIn);
    root = document.createElement('div');
    document.body.append(root);
    stop = start(
      {
        postMessage: (message: unknown) => uiPosted.push(message),
        getState: () => undefined,
        setState: () => undefined,
      },
      root,
      // The release has no completion source: the fake ones show the popup (#164).
      { sources: () => fakeSources() },
    );
    rendered.clear();
    uiPosted.length = 0;
    unnamed.length = 0;
    classes.clear();
    tokenClasses.clear();
    for (const step of FIXTURES) {
      await act(async () => {
        if (typeof step === 'function') await step();
        else window.dispatchEvent(new MessageEvent('message', { data: step }));
      });
      for (const element of root.querySelectorAll('*')) {
        // Mermaid's SVG is foreign markup (SPEC-CHAT-10): its elements have classes of its own and
        // no ID; the drawn diagram (`chat.diagram-svg`) around it is the element.
        if (element.parentElement?.closest('[data-oc-id="chat.diagram-svg"]')) continue;
        for (const name of element.classList) {
          // The token classes of highlight.js, on code tokens only (docs/ui-elements.md).
          if (name.startsWith('hljs-')) {
            tokenClasses.add(`${element.getAttribute('data-oc-id') ?? ''} ${name}`);
          } else {
            classes.add(name);
          }
        }
        const id = element.getAttribute('data-oc-id');
        if (id === null) {
          unnamed.push(element.outerHTML.slice(0, 80));
          continue;
        }
        const states = rendered.get(id) ?? new Set<string>();
        const state = element.getAttribute('data-oc-state');
        if (state !== null) states.add(state);
        rendered.set(id, states);
      }
    }
  });

  afterEach(() => {
    stop();
    root.remove();
    releaseDiagram();
    setDiagramRenderer(undefined);
  });

  it('parses every row of the catalog: ID and five cells', () => {
    expect(unparsed).toEqual([]);
    expect(catalog.size).toBeGreaterThan(50);
  });

  it('gives every element the webview renders an ID', () => {
    expect(unnamed).toEqual([]);
  });

  it('renders every ID of ELEMENT_STATES, in every state listed there, and no other', () => {
    expect([...rendered.keys()].sort()).toEqual(Object.keys(ELEMENT_STATES).sort());
    for (const [id, states] of rendered) {
      expect([...states].sort(), id).toEqual(
        [...(ELEMENT_STATES[id as ElementId] as readonly string[])].sort(),
      );
    }
  });

  it('lists every webview ID in the catalog with the same states, and no other', () => {
    expect(catalogIds('chat.').map((id) => `chat.${id}`)).toEqual(
      Object.keys(ELEMENT_STATES).sort(),
    );
    for (const [id, states] of Object.entries(ELEMENT_STATES)) {
      expect(catalog.get(id), id).toEqual([...states]);
    }
  });

  it('lists every contributed command, setting, view and welcome key, and no other', () => {
    const { contributes } = manifest;
    expect(catalogIds('command.')).toEqual(contributes.commands.map((c) => c.command).sort());
    expect(catalogIds('setting.')).toEqual(
      Object.keys(contributes.configuration.properties).sort(),
    );
    expect(catalogIds('view.')).toEqual(
      Object.values(contributes.views)
        .flat()
        .map((view) => view.id)
        .sort(),
    );
    expect(catalogIds('view-container.')).toEqual(
      contributes.viewsContainers.activitybar.map((container) => container.id).sort(),
    );
    const welcome = contributes.viewsWelcome.map((entry) => /'(\w+)'$/.exec(entry.when)?.[1]);
    expect(catalogIds('welcome.')).toEqual([...welcome].sort());
    expect(catalogIds('context.')).toEqual(Object.values(CONTEXT).sort());
    expect(catalog.get(`context.${CONTEXT.sessionsWelcome}`)).toEqual([...WELCOME_STATES]);
  });

  it('writes data-oc-id and data-oc-state in one place only, and styles no ID', () => {
    // The dev tools (SPEC-DIST-06) only read the IDs, to label them; dev-tools.test.tsx checks that.
    for (const file of FILES.filter((name) => name !== 'elements.ts' && !name.startsWith('dev/'))) {
      const text = readFileSync(join(WEBVIEW, file), 'utf8');
      if (file.endsWith('.css')) {
        expect(text, file).not.toContain('data-oc-id');
      } else {
        expect(text, file).not.toMatch(/data-oc-(id|state)/);
      }
    }
  });

  it('uses classes for styling only: `oc-` prefixed (codicons excepted), never naming a state', () => {
    // The classes the rendered DOM has, however the code set them, and those the style sheets
    // select. VS Code's own classes on body (vscode-reduce-motion, ...) are not ours.
    const names = new Set(classes);
    for (const file of FILES.filter((name) => name.endsWith('.css'))) {
      const selectors = readFileSync(join(WEBVIEW, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        // The file names of the index's @import rules are no classes.
        .replace(/@import [^;]*;/g, '')
        .replace(/\{[^{}]*\}/g, '{}');
      for (const match of selectors.matchAll(/(?<!body)\.([a-zA-Z_][\w-]*)/g)) {
        names.add(match[1] ?? '');
      }
    }
    const own = [...names].filter(
      (name) => name !== 'codicon' && !name.startsWith('codicon-') && !name.startsWith('hljs-'),
    );
    expect(own.length).toBeGreaterThan(10);
    for (const name of own) expect(classState(name), name).toBeUndefined();
    // highlight.js: its token classes, on code tokens only, and no style sheet selects another.
    expect(tokenClasses.size).toBeGreaterThan(0);
    for (const entry of tokenClasses)
      expect(entry).toMatch(/^chat\.code-token hljs-[a-z_]+(-[a-z_]+)*$/);
    for (const name of names) {
      if (name.startsWith('hljs-')) expect(name).toMatch(/^hljs-[a-z_]+(-[a-z_]+)*$/);
    }
  });

  it('finds a class that is not ours or names a state (the check itself)', () => {
    for (const name of ['message', 'oc-streaming', 'is-active', 'oc-tab--active', 'oc-has-error']) {
      expect(classState(name), name).toBeDefined();
    }
    expect(classState('oc-message-user')).toBeUndefined();
  });
});

/** Why a class breaks the convention, or undefined if it does not. */
function classState(name: string): string | undefined {
  if (!/^oc-[a-z0-9-]*$/.test(name)) return 'not oc- prefixed';
  if (/(^|-)(is|has)-|--/.test(name)) return 'a state modifier';
  const states = new Set(Object.values(ELEMENT_STATES).flat() as string[]);
  // `waiting-permission` and co. are states of two words.
  const words = name.slice(3);
  for (const state of states) {
    if (new RegExp(`(^|-)${state}(-|$)`).test(words)) return `names the state ${state}`;
  }
  return undefined;
}
