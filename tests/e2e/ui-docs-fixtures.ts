// The states of the chat editor that docs/ui/ shows (issue #110): host messages as the controller
// sends them, like tests/e2e/fixtures.ts, which this file does not touch. One list of steps per
// image; the last step is the state of the picture. The texts are short on purpose: a picture is
// for finding an element, not for reading a conversation.
import { expect, type Page } from '@playwright/test';
import type {
  HostMessage,
  InitMessage,
  PatchMessage,
  ViewMessage,
  ViewPart,
  ViewPending,
  ViewRunningAgents,
  ViewSubagentBlock,
  ViewSession,
  ViewTool,
} from '../../src/chat/protocol';
import { MAX_PROMPT_LENGTH, PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import renderTurn from '../webview/fixtures/render-turn.json';
import {
  CLIENT_SLASH_COMMANDS,
  CHANGED_FILES,
  changedFile,
  changesGroup,
  changesTurn,
  taskTurns,
  PANEL_GROUPS,
  sessionChanges,
  toggleBlockOf,
  toolDiff,
  toolTurn,
  CONFIG_DIFF,
  configDiff,
  CONTEXT_CHIPS,
  expandTools,
  heldCard,
  heldDiff,
  hostCommand,
  LONG_TAIL_COMMAND,
  OPENCODE_SLASH_COMMANDS,
  QUESTION,
  readCard,
  savingCard,
  type Step,
} from './fixtures';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

const session = (extra: Partial<ViewSession> = {}): ViewSession => ({
  id: 'ses_docs',
  title: 'Fix the failing build',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  model: 'claude-sonnet-4',
  agent: 'build',
  presence: 'known',
  ...extra,
});

const init = (extra: Partial<InitMessage> = {}): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_docs',
  language: 'en',
  strings,
  theme: 'dark',
  session: session(),
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
  ...extra,
});

const patch = (extra: Omit<PatchMessage, 'type' | 'protocol'>): PatchMessage => ({
  type: 'patch',
  protocol: PROTOCOL,
  ...extra,
});

const user = (id: string, text: string): ViewMessage => ({ id, role: 'user', text });

const assistant = (
  id: string,
  parts: ViewPart[],
  extra: Partial<ViewMessage> = {},
): ViewMessage => ({
  id,
  role: 'assistant',
  parts,
  ...extra,
});

const tool = (extra: Partial<ViewTool> & Pick<ViewTool, 'id' | 'name' | 'status'>): ViewTool => ({
  kind: 'tool',
  icon: 'tools',
  input: '{}',
  ...extra,
});

const WORKING = {
  status: 'working',
  statusText: 'Working',
  icon: 'sync~spin',
  busy: true,
} as const;

const DONE = { status: 'done', statusText: 'Done', icon: 'check' } as const;

const text = (source: string, state: 'streaming' | 'done' | 'incomplete' = 'done'): ViewPart => ({
  kind: 'text',
  text: source,
  state,
});

/** The answer text of the rendering fixture: Markdown, code, a table, tasks, links and HTML. */
const ANSWER = (renderTurn as { answer: string }).answer;

/** A step that sends one message. */
const send = (label: string, message: HostMessage): Step => ({ label, message });

/** Opens a block by what its button does: the host toggles it (`opencode.chat.toggleBlock`). */
async function expand(page: Page, id: string, which = 0): Promise<void> {
  const toggle = page.locator(`[data-oc-id="${id}"]`).nth(which);
  const block = await toggle.getAttribute('data-block');
  if (block === null) throw new Error(`no ${id} to open`);
  await page.evaluate(
    (data) => {
      window.dispatchEvent(new MessageEvent('message', { data }));
    },
    { type: 'run', protocol: PROTOCOL, action: 'toggleBlock', block } satisfies HostMessage,
  );
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}

const readTool = tool({
  id: 'call_read',
  name: 'read',
  status: 'completed',
  icon: 'file',
  target: 'src/build.ts',
  input: '{"path": "src/build.ts"}',
  output: 'import { build } from "esbuild";\nawait build({ bundle: true });',
  duration: 40,
});

/** 250 lines: the output is cut after 200 and offers "Show all". */
const LONG_OUTPUT = Array.from(
  { length: 250 },
  (_, index) => `ok  tests/unit/case-${String(index + 1)}.test.ts`,
).join('\n');

const bashTool = tool({
  id: 'call_bash',
  name: 'bash',
  status: 'completed',
  icon: 'terminal',
  target: 'npm test',
  input: '{"command": "npm test"}',
  output: LONG_OUTPUT,
  duration: 12_400,
});

const editTool = tool({
  id: 'call_edit',
  name: 'edit',
  status: 'error',
  icon: 'edit',
  target: 'src/build.ts',
  input: '{"path": "src/build.ts", "old": "bundle: false"}',
  error: 'The text to replace was not found in src/build.ts.',
  duration: 15,
});

const bashWaiting = tool({
  id: 'call_wait',
  name: 'bash',
  status: 'waiting',
  icon: 'terminal',
  target: 'rm -rf build',
  input: '{"command": "rm -rf build"}',
});

const waiting = (pending: ViewPending[], extra: Partial<ViewSession> = {}): ViewSession =>
  session({
    status: 'waiting-permission',
    statusText: 'Waiting for permission',
    icon: 'shield',
    busy: true,
    pending,
    ...extra,
  });

/**
 * A permission card as the host posts it: a shell card (the default) shows the whole command of its
 * tool call (#138), here its targets joined by ` && `, which OpenCode asks about in full.
 */
const card = (n: number, extra: Partial<ViewPending> = {}): ViewPending => {
  const targets = extra.targets ?? [`npm run task-${String(n)}`];
  const command = targets.join(' && ');
  const shell = (extra.action ?? 'shell') === 'shell';
  return {
    id: `per_${String(n)}`,
    kind: 'permission',
    text: `shell ${command}`,
    action: 'shell',
    targets,
    ...(shell ? { commands: [hostCommand(targets, { command })] } : {}),
    canSave: true,
    canGrant: true,
    patterns: [`npm run task-${String(n)} *`],
    ...extra,
  };
};

// One list of steps per image.

/** The whole page, with something waiting for the user. */
export const OVERVIEW: Step[] = [
  send(
    'a permission request and a question wait',
    init({
      session: waiting([card(1, { targets: ['npm test'], patterns: ['npm test *'] }), QUESTION]),
      messages: [
        user('msg_1', 'Clean the build directory and test'),
        assistant('msg_2', [text('I will remove the old build first.'), bashWaiting], {
          streaming: true,
        }),
      ],
    }),
  ),
];

/** The header with everything it can hold: folder, status, model, agent and a connection line. */
export const HEADER: Step[] = [
  send(
    'a long-named session in a multi-root workspace, disconnected',
    init({
      session: session({ ...WORKING, folder: 'api-server' }),
      connection: { state: 'disconnected', text: 'Not connected to OpenCode', retry: true },
    }),
  ),
];

/** The session is not known yet: the loading notice takes the history's place. */
export const LOADING: Step[] = [
  send(
    'the session is loading',
    init({ session: session({ presence: 'loading', title: 'Untitled session' }) }),
  ),
];

/** A session without messages. */
export const EMPTY: Step[] = [send('no messages yet', init())];

/** The messages of a turn that streams: the dots of the timeline in every state. */
export const MESSAGES: Step[] = [
  send(
    'a turn that streams',
    init({
      session: session(WORKING),
      history: { older: true, loadingOlder: true },
      messages: [
        user('msg_1', 'Fix the build and run the tests'),
        assistant(
          'msg_2',
          [
            {
              kind: 'reasoning',
              text: 'Look at the build script first.',
              state: 'done',
              duration: 3100,
            },
            readTool,
            editTool,
            { kind: 'text', text: 'The build failed because', state: 'streaming', gap: true },
          ],
          { streaming: true },
        ),
      ],
    }),
  ),
];

/** The answer text in Markdown: every element of it. */
export const ANSWER_TEXT: Step[] = [
  send(
    'an answer with every Markdown element',
    init({
      session: session(DONE),
      messages: [user('msg_1', 'Show me everything'), assistant('msg_2', [text(ANSWER)])],
    }),
  ),
];

/** A code block with the pointer over it, after a click on Copy. */
export const ANSWER_CODE: Step[] = [
  send(
    'a code block',
    init({
      session: session(DONE),
      messages: [
        user('msg_1', 'Show the fix'),
        assistant('msg_2', [
          text(
            'Here is the fix:\n\n```ts\nimport { build } from "esbuild";\n\nawait build({\n  entryPoints: ["src/main.ts"],\n  bundle: true,\n});\n```\n',
          ),
        ]),
      ],
    }),
  ),
  {
    label: 'Copy was clicked',
    act: async (page) => {
      const copy = page.locator('[data-oc-id="chat.copy-code"]');
      await copy.click();
      await expect(copy).toHaveAttribute('data-oc-state', 'copied');
    },
  },
];

/** Mermaid diagrams (SPEC-CHAT-10): one drawn, one Mermaid cannot parse, one still being written. */
export const ANSWER_DIAGRAM: Step[] = [
  {
    label: 'three diagrams',
    message: init({
      session: session(DONE),
      messages: [
        user('msg_1', 'Draw the release flow'),
        assistant('msg_2', [
          text(
            'The flow:\n\n```mermaid\nflowchart LR\n  A[Merge] --> B{CI green?}\n  B -->|Yes| C[Release]\n  B -->|No| D[Fix]\n```\n\nThis one has an error:\n\n```mermaid\nflowchart TD\n  A[unclosed --> B\n```\n',
          ),
          text('And the next one:\n\n```mermaid\nsequenceDiagram\n  CI->>Bot: done', 'streaming'),
        ]),
      ],
    }),
    act: async (page) => {
      const blocks = page.locator('[data-oc-id="chat.diagram"]');
      await expect(blocks.nth(0)).toHaveAttribute('data-oc-state', 'rendered', { timeout: 30_000 });
      await expect(blocks.nth(1)).toHaveAttribute('data-oc-state', 'invalid', { timeout: 30_000 });
    },
  },
];

/**
 * Thinking: one that ended and was opened, one that streams (collapsed, with its counter) and a
 * Thinking row without text. The two that stream start in the future of any page, so their counter
 * reads "0 s" however long the picture takes.
 */
export const REASONING: Step[] = [
  send(
    'reasoning with text, one that streams, and one without text',
    init({
      session: session(WORKING),
      messages: [
        user('msg_1', 'Why does the build fail?'),
        assistant(
          'msg_2',
          [
            {
              kind: 'reasoning',
              text: 'Look at the build script first.\n\nThe bundle option is off.',
              state: 'done',
              duration: 3100,
            },
            {
              kind: 'reasoning',
              text: 'Now check the entry points.',
              state: 'streaming',
              at: Date.UTC(2100, 0, 1, 9, 41, 3),
            },
            { kind: 'reasoning', text: '', state: 'streaming', at: Date.UTC(2100, 0, 1, 9, 41, 4) },
          ],
          { streaming: true },
        ),
      ],
    }),
  ),
  // The user opens the first one: it shows its text; the one that streams stays closed.
  {
    label: 'the first one opened',
    act: (page) => toggleBlockOf(page, 'msg_2/reasoning/0'),
    shows: async (page) => {
      await expect(page.locator('[data-oc-id="chat.reasoning-text"]')).toHaveCount(1);
    },
  },
];

/** 09:41:03 UTC on 6 December 2026. */
const AT = Date.UTC(2026, 11, 6, 9, 41, 3);

/** An answer step with its times and metrics (SPEC-CHAT-15, FR-CHAT-23). */
const timedStep = (
  id: string,
  at: number,
  step: NonNullable<ViewMessage['step']>,
  answer: string,
  /** Without the Thinking row and the tool call: a short step, to keep the picture small. */
  short = false,
): ViewMessage =>
  assistant(
    id,
    [
      ...(short
        ? []
        : [
            {
              kind: 'reasoning' as const,
              text: 'Look at the build script.',
              state: 'done' as const,
              at,
              duration: 900,
            },
            { ...readTool, id: `call_${id}`, at: at + 1000 },
          ]),
      { kind: 'text', text: answer, state: 'done', at: at + 2000, duration: 3000 },
    ],
    { step },
  );

/** Two answers with their clock times and footers: the first collapsed, the last one (stopped) expanded. */
export const METRICS: Step[] = [
  send(
    'two answers, the second with a model switched and stopped',
    init({
      messages: [
        { ...user('msg_1', 'Why does the build fail?'), at: AT },
        timedStep(
          'msg_2',
          AT + 500,
          {
            model: 'claude-sonnet-4',
            created: AT + 100,
            firstToken: AT + 1200,
            completed: AT + 9800,
            tokens: { input: 2100, output: 380, reasoning: 20, cacheRead: 0, cacheWrite: 0 },
            cost: 0.004,
          },
          'The bundle option is off.',
        ),
        { ...user('msg_3', 'Fix it.'), at: AT + 60_000 },
        timedStep(
          'msg_4',
          AT + 60_500,
          {
            model: 'claude-sonnet-4',
            created: AT + 60_100,
            firstToken: AT + 61_000,
            completed: AT + 62_000,
            tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 5, cacheWrite: 1 },
            cost: 0.001,
          },
          'Fixed.',
          true,
        ),
        {
          // Stopped by the user: its status row says "Cancelled" (the model switched before).
          ...timedStep(
            'msg_5',
            AT + 63_000,
            {
              model: 'gpt-5',
              created: AT + 62_500,
              firstToken: AT + 63_000,
              completed: AT + 66_000,
              tokens: { input: 300, output: 40, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
              cost: 0,
            },
            'The build is running.',
            true,
          ),
          cancelled: true,
        },
      ],
    }),
  ),
  {
    label: 'the last footer open',
    act: (page) => expand(page, 'chat.metrics-toggle', 1),
  },
];

/** The usage of the session in the input toolbar, with the context fill. */
export const USAGE: Step[] = [
  send(
    'the usage of a session',
    init({
      session: session({
        usage: {
          tokens: { input: 10_000, output: 2000, reasoning: 600, cacheRead: 0, cacheWrite: 0 },
          cost: 0.0116,
          context: { used: 34_000, limit: 100_000 },
        },
      }),
      messages: [user('msg_1', 'Hello'), assistant('msg_2', [text('Hi!')])],
    }),
  ),
];

/** The tool calls closed, in the states a call can have. */
export const TOOLS: Step[] = [
  send(
    'tool calls in every state',
    init({
      session: session(WORKING),
      messages: [
        user('msg_1', 'Fix the build'),
        assistant(
          'msg_2',
          [
            tool({
              id: 'call_a',
              name: 'read',
              status: 'streaming',
              icon: 'file',
              input: '{"pa',
            }),
            tool({
              id: 'call_b',
              name: 'glob',
              status: 'running',
              icon: 'search',
              target: 'src/**/*.ts',
              input: '{"pattern": "src/**/*.ts"}',
            }),
            bashWaiting,
            readTool,
            editTool,
            tool({
              id: 'call_c',
              name: 'write',
              status: 'interrupted',
              icon: 'edit',
              target: 'src/store.ts',
              input: '{"path": "src/store.ts"',
              gap: true,
            }),
            tool({
              ...bashWaiting,
              id: 'call_d',
              status: 'completed',
              target: 'git push',
              permissionNote: 'answered-elsewhere',
            }),
          ],
          { streaming: true },
        ),
      ],
    }),
  ),
];

/** Tool calls opened: input, output (cut), an error. */
export const TOOLS_OPEN: Step[] = [
  send(
    'three tool calls',
    init({
      session: session(DONE),
      messages: [
        user('msg_1', 'Fix the build'),
        assistant('msg_2', [readTool, bashTool, editTool]),
      ],
    }),
  ),
  {
    label: 'all three opened',
    act: (page) => expandTools(page, ['read', 'bash', 'edit']),
  },
];

/**
 * SPEC-CHAT-12: the paths the host found are links, in text, inline code and a Markdown link, and
 * at the end of a tool row; a file that is gone stays text. The tool row's link has the focus.
 */
export const FILE_LINKS: Step[] = [
  send(
    'an answer naming files',
    init({
      session: session(DONE),
      messages: [
        user('msg_1', 'Fix the build'),
        assistant('msg_2', [
          tool({ ...readTool, file: 'src/build.ts' }),
          text(
            'I fixed `bundle` in src/build.ts:7 and `src/my file.ts`. The [notes](docs/build.md#L3) still name lib/old.js, which is gone.',
          ),
        ]),
      ],
    }),
  ),
  send('the host found three files', {
    type: 'paths',
    protocol: PROTOCOL,
    messageID: 'msg_2',
    paths: ['src/build.ts:7', 'src/my file.ts', 'docs/build.md#L3', 'src/build.ts'],
  }),
  {
    label: 'the tool row link has the focus',
    act: async (page) => {
      await expect(page.locator('[data-oc-id="chat.file-link"]')).toHaveCount(3);
      await page.locator('[data-oc-id="chat.tool-file-link"]').focus();
    },
  },
];

/** The CSS of the picture of an opened tool call: 200 lines of output would be 3600 px tall. */
export const SHORT_OUTPUT =
  '[data-oc-id="chat.tool-output"] { max-height: 7lh; overflow: hidden; }';

/** The subagent row in the states of its child. */
export const SUBAGENTS: Step[] = [
  send(
    'subagent rows',
    init({
      session: session(WORKING),
      messages: [
        user('msg_1', 'Check the callers, the tests and the docs'),
        assistant(
          'msg_2',
          (
            [
              ['working', 'running', 'Find the callers'],
              ['waiting', 'running', 'Run the tests'],
              ['done', 'completed', 'Read the docs'],
              ['failed', 'completed', 'Update the lock file'],
              ['cancelled', 'completed', 'Check the license'],
              ['interrupted', 'completed', 'Profile the build'],
            ] as const
          ).map(([subagent, status, target], index) =>
            tool({
              id: `call_task_${String(index)}`,
              name: 'task',
              status,
              icon: 'organization',
              target,
              input: `{"description": "${target}"}`,
              subagent,
              ...(subagent === 'working' || subagent === 'waiting' ? {} : { duration: 8300 }),
              ...(subagent === 'waiting' ? { permissionNote: 'withdrawn' as const } : {}),
            }),
          ),
          { streaming: true },
        ),
      ],
    }),
  ),
];

/** The block of a `subagent` call (SPEC-SUB-02, issue 300). */
const subagentCall = (
  id: string,
  block: ViewSubagentBlock,
  extra: Partial<ViewTool> = {},
): ViewTool =>
  tool({
    id,
    name: 'subagent',
    status: 'completed',
    icon: 'organization',
    input: '',
    ...(block.status === 'starting' ? {} : { subagent: block.status }),
    subagentBlock: block,
    ...extra,
  });

const BLOCK_USAGE = {
  tokens: { input: 12_000, output: 3_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  cost: 0.12,
};

/** The block in every status: a call without a child, one that works, waits, and the ends. */
export const SUBAGENT_BLOCKS: Step[] = [
  send(
    'subagent blocks',
    init({
      session: session(WORKING),
      messages: [
        user('msg_1', 'Check the callers, the tests and the docs'),
        assistant(
          'msg_2',
          (
            [
              ['starting', 'Find the callers'],
              ['working', 'Run the tests'],
              ['waiting', 'Read the docs'],
              ['done', 'Update the lock file'],
              ['failed', 'Check the license'],
              ['cancelled', 'Profile the build'],
              ['interrupted', 'Review the diff'],
            ] as const
          ).map(([status, task], index) =>
            subagentCall(
              `call_sub_${String(index)}`,
              {
                status,
                agent: 'explore',
                task,
                ...(status === 'starting' ? {} : { open: true as const }),
                ...(status === 'working' || status === 'waiting' ? { since: Date.now() } : {}),
                ...(status === 'done' || status === 'failed' ? { usage: BLOCK_USAGE } : {}),
              },
              status === 'done' || status === 'failed' ? { duration: 83_000 } : {},
            ),
          ),
          { streaming: true },
        ),
      ],
    }),
  ),
];

/** One block with everything opened: the prompt, a long result, and the older results. */
export const SUBAGENT_BLOCK_OPEN: Step[] = [
  send(
    'a resumed subagent',
    init({
      session: session(DONE),
      messages: [
        user('msg_1', 'Find the entry point'),
        assistant('msg_2', [
          subagentCall(
            'call_sub',
            {
              status: 'done',
              agent: 'explore',
              task: 'Find the entry point',
              prompt: 'Look at the repository.\n\nBe quick.',
              promptMore: 12,
              open: true,
              usage: BLOCK_USAGE,
              omitted: 3,
              results: [
                {
                  id: 'msg_r0',
                  state: 'completed',
                  text: 'The first part of a long answer, cut to fit the block.',
                  more: 3000,
                  trimmed: true,
                },
                { id: 'msg_r1', state: 'error', text: 'It failed.' },
                { id: 'msg_r2', state: 'cancelled', text: '', empty: true },
                {
                  id: 'msg_r3',
                  state: 'completed',
                  text: Array.from(
                    { length: 14 },
                    (_, index) => `Finding ${String(index + 1)}: src/main.ts`,
                  ).join('\n'),
                  more: 40,
                },
              ],
            },
            { duration: 83_000 },
          ),
        ]),
      ],
    }),
  ),
  { label: 'the prompt opened', act: (page) => expand(page, 'chat.subagent-prompt-toggle') },
  { label: 'the result opened', act: (page) => expand(page, 'chat.subagent-result-toggle') },
  { label: 'the earlier results opened', act: (page) => expand(page, 'chat.subagent-earlier') },
];

/** The notes: a child that is gone, a call that failed without one, an empty prompt. */
export const SUBAGENT_BLOCK_NOTES: Step[] = [
  send(
    'a deleted child and a failed call',
    init({
      session: session(DONE),
      messages: [
        user('msg_1', 'Find the entry point'),
        assistant('msg_2', [
          subagentCall('call_gone', {
            status: 'done',
            agent: 'explore',
            task: 'Find the entry point',
            prompt: '',
            deleted: true,
          }),
          subagentCall(
            'call_bad',
            { status: 'failed', agent: 'nobody', error: 'Unknown agent: nobody' },
            { status: 'error', error: 'Unknown agent: nobody' },
          ),
        ]),
      ],
    }),
  ),
  { label: 'the empty prompt opened', act: (page) => expand(page, 'chat.subagent-prompt-toggle') },
];

/** Many equal tool calls: 30 rows, a box each, one label for the 30. */
export const TOOLS_MANY: Step[] = [
  send(
    '30 tool calls',
    init({
      session: session(WORKING),
      messages: [
        user('msg_1', 'Read every file of the project'),
        assistant(
          'msg_2',
          Array.from({ length: 30 }, (_, index) =>
            tool({
              id: `call_${String(index)}`,
              name: 'read',
              status: 'completed',
              icon: 'file',
              target: `src/module-${String(index + 1)}.ts`,
              input: '{}',
              duration: 20 + index,
            }),
          ),
          { streaming: true },
        ),
      ],
    }),
  ),
];

/**
 * A card with every part: a subagent asks. Its tool call could not be loaded (#145; the store has
 * the messages of open chat editors' sessions only), so the card says the command is not
 * available and offers no Save (#138); "Allow for this session" stays.
 */
export const PERMISSION_CARD: Step[] = [
  send(
    'a card with every part',
    init({
      session: waiting([
        card(1, {
          text: 'shell npm test, npm run lint -- --fix',
          subagent: 'Explore the config',
          under: ['Plan the change'],
          targets: ['npm test', 'npm run lint -- --fix'],
          commands: [hostCommand(['npm test', 'npm run lint -- --fix'])],
          commandsMissing: 1,
          canSave: undefined,
          patterns: ['npm test *', 'npm run lint *'],
        }),
      ]),
      messages: [
        user('msg_1', 'Test and lint'),
        assistant('msg_2', [bashWaiting], { streaming: true }),
      ],
    }),
  ),
];

const PAYLOAD = "export NODE_OPTIONS='--import=./hook.mjs'; cd app && npm test && echo done\u200B";

/**
 * The whole command of a shell request (#138), as the host posts it: OpenCode leaves out the
 * `export` and the `cd`, and `echo done` with a zero-width space is not the `echo done` it asks
 * about. The card names in words what it asks about and what runs besides, underlines what it
 * asks about, shows the folder, the `cwd` the shell tool does not have and a hidden character.
 * No Save: more runs.
 */
export const PERMISSION_COMMAND: Step[] = [
  send(
    'a shell command that runs more than OpenCode asks about',
    init({
      session: waiting([
        card(1, {
          text: `shell ${PAYLOAD}`,
          targets: ['npm test', 'echo done'],
          patterns: undefined,
          canGrant: undefined,
          canSave: undefined,
          commands: [
            hostCommand(['npm test', 'echo done'], {
              command: PAYLOAD,
              workdir: '/workspace/api',
              cwd: '/workspace',
            }),
          ],
          commandsAlso: 1,
        }),
      ]),
      messages: [
        user('msg_1', 'Run the tests'),
        assistant('msg_2', [bashWaiting], { streaming: true }),
      ],
    }),
  ),
];

/**
 * A shell command of about 5000 characters (#138): what runs besides comes after the 4000 the
 * card shows, and the warning above the command names it all the same, with the cut note.
 */
export const PERMISSION_COMMAND_LONG: Step[] = [
  send(
    'a long shell command that runs more after the first 4000 characters',
    init({
      session: waiting([LONG_TAIL_COMMAND]),
      messages: [user('msg_1', 'Build it'), assistant('msg_2', [bashWaiting], { streaming: true })],
    }),
  ),
];

/**
 * One card for three shell commands of a step (#138): each its own command, one whole, one with
 * a `cd`, one not available yet; the summary of the card. No Save: one runs more, one is not
 * available.
 */
export const PERMISSION_COMMANDS: Step[] = [
  send(
    'three shell commands of one step',
    init({
      session: waiting([
        card(1, {
          text: 'shell npm test, cd docs && npm run build, git status',
          key: 'card-shell',
          group: ['per_2', 'per_3'],
          targets: ['npm test', 'npm run build', 'git status'],
          patterns: undefined,
          canGrant: undefined,
          canSave: undefined,
          commands: [
            hostCommand(['npm test'], { command: 'npm test' }),
            hostCommand(['npm run build'], { command: 'cd docs && npm run build' }),
            hostCommand(['git status']),
          ],
          commandsAlso: 1,
          commandsMissing: 1,
        }),
      ]),
      messages: [
        user('msg_1', 'Test and build'),
        assistant('msg_2', [bashWaiting], { streaming: true }),
      ],
    }),
  ),
];

/**
 * One card for the requests of several calls (#98): the count, Allow all, and the targets cut after
 * 200 ("and 3 more", at the end of the list).
 */
export const PERMISSION_GROUP: Step[] = [
  send(
    'a card of 203 requests',
    init({
      session: waiting([readCard(203, (index) => `src/a-${String(index)}.ts`)]),
      messages: [
        user('msg_1', 'Read the sources'),
        assistant('msg_2', [bashWaiting], { streaming: true }),
      ],
    }),
  ),
  {
    label: 'its targets scrolled to the end',
    act: async (page) => {
      await page
        .locator('[data-oc-id="chat.permission-targets"]')
        .first()
        .evaluate((list) => {
          list.scrollTop = list.scrollHeight;
        });
    },
  },
];

/**
 * The deny step of a card whose step has other requests (#135): in place of the buttons, the
 * requests it denies, the feedback typed, "Deny" and Cancel; what the card asks for greyed.
 */
export const PERMISSION_DENY_STEP: Step[] = [
  send(
    'a card and another request of its step',
    init({
      session: waiting([
        card(2, {
          text: 'read .env, .env.local',
          key: 'card-read',
          action: 'read',
          targets: ['.env', '.env.local'],
          canSave: undefined,
          // "Allow for this session" of `*`, with its warning (#86).
          patterns: ['*'],
          broad: ['*'],
          step: [{ id: 'per_4', action: 'shell', text: 'shell cat .env.test' }],
        }),
      ]),
      messages: [
        user('msg_1', 'Check the config'),
        assistant('msg_2', [bashWaiting], { streaming: true }),
      ],
    }),
  ),
  {
    label: 'Deny... was clicked and feedback typed',
    act: async (page) => {
      const first = page.locator('[data-oc-id="chat.permission-card"]').first();
      await first.getByRole('button', { name: 'Deny...' }).click();
      await first.getByRole('textbox').fill('Not these files.');
      await expect(page.locator('[data-oc-id="chat.permission-deny-send"]')).toHaveText('Deny');
      // The whole step in view, its buttons too.
      await page.locator('[data-oc-id="chat.permission-deny-actions"]').scrollIntoViewIfNeeded();
      // The mouse away from the step: nothing in it hovered.
      await page.mouse.move(0, 0);
    },
  },
];

/**
 * "Allow all" of a shell card of 203 requests, which lists 200 commands (#135): its confirmation in
 * place of the buttons.
 */
export const PERMISSION_ALLOW_CONFIRM: Step[] = [
  send(
    'a shell card of 203 requests',
    init({
      session: waiting([
        card(1, {
          text: 'shell npm run task-0',
          key: 'card-shell',
          group: Array.from({ length: 202 }, (_, index) => `per_${String(index + 2)}`),
          targets: Array.from({ length: 200 }, (_, index) => `npm run task-${String(index)}`),
          moreTargets: 3,
          unlisted: 3,
          patterns: undefined,
          canGrant: undefined,
          canSave: undefined,
          commands: Array.from({ length: 200 }, (_, index) =>
            hostCommand([`npm run task-${String(index)}`], {
              command: `npm run task-${String(index)}`,
            }),
          ),
          moreCommands: 3,
        }),
      ]),
      messages: [
        user('msg_1', 'Run all tasks'),
        assistant('msg_2', [bashWaiting], { streaming: true }),
      ],
    }),
  ),
  {
    label: 'Allow all was clicked',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.permission-allow-all"]').click();
      await expect(page.locator('[data-oc-id="chat.permission-allow-confirm"]')).toBeVisible();
      // The mouse away from the confirmation: its Allow all is at rest.
      await page.mouse.move(0, 0);
    },
  },
];

/**
 * Save of a card of 205 reads with a pattern each, which lists 200 patterns and 200 targets (issue
 * 135): its confirmation in place of the buttons.
 */
export const PERMISSION_SAVE_CONFIRM: Step[] = [
  send(
    'a card of 205 reads that saves 205 patterns',
    init({
      session: waiting([savingCard(205)]),
      messages: [
        user('msg_1', 'Read the sources'),
        assistant('msg_2', [bashWaiting], { streaming: true }),
      ],
    }),
  ),
  {
    label: 'Save was clicked',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.permission-save"]').click();
      await expect(page.locator('[data-oc-id="chat.permission-save-confirm"]')).toBeVisible();
      await page.locator('[data-oc-id="chat.permission-save-confirm"]').scrollIntoViewIfNeeded();
      // The mouse away from the confirmation: its Save all is at rest.
      await page.mouse.move(0, 0);
    },
  },
];

/** The answer of a card is on its way. */
export const PERMISSION_SENDING: Step[] = [
  send(
    'a reply is on its way',
    init({
      session: waiting([card(1, { targets: ['npm test'], sending: true })]),
      messages: [user('msg_1', 'Test'), assistant('msg_2', [bashWaiting], { streaming: true })],
    }),
  ),
];

/** Five requests and a question: the count, the cards that scroll. */
export const PERMISSION_MANY: Step[] = [
  send(
    '30 requests wait',
    init({
      session: waiting(Array.from({ length: 30 }, (_, index) => card(index + 1))),
      messages: [
        user('msg_1', 'Run all tasks'),
        assistant('msg_2', [bashWaiting], { streaming: true }),
      ],
    }),
  ),
];

/** The questions of the `question` tool while OpenCode retries by itself (SPEC-PERM-05). */
export const FORM_QUESTIONS: Step[] = [
  send(
    'questions wait, OpenCode retries',
    init({
      session: session({
        ...WORKING,
        retry: { attempt: 2, remainingMs: 30_000 },
        pending: [QUESTION],
      }),
      messages: [
        user('msg_1', 'Fix it'),
        assistant('msg_2', [text('Working on it.')], { streaming: true }),
      ],
    }),
  ),
];

/**
 * A form of a subagent with every type of field (SPEC-PERM-05), Submitted without its required
 * field: the error at the field.
 */
export const FORM_CARD: Step[] = [
  send(
    'a form with every type of field',
    init({
      session: session({
        ...WORKING,
        pending: [
          {
            id: 'frm_1',
            kind: 'question',
            text: 'Deploy settings',
            subagent: 'deploy',
            moreFields: 2,
            fields: [
              {
                type: 'string',
                key: 'name',
                title: 'Release name',
                description: 'Shown in the changelog.',
                required: true,
              },
              { type: 'integer', key: 'replicas', title: 'Replicas', minimum: 1, default: 2 },
              { type: 'boolean', key: 'canary', title: 'Canary first', default: true },
              {
                type: 'multiselect',
                key: 'regions',
                title: 'Regions',
                options: [
                  { value: 'eu', label: 'Europe' },
                  { value: 'us', label: 'United States', description: 'Two zones' },
                ],
                default: ['eu'],
              },
              {
                type: 'external',
                key: 'approve',
                title: 'Approval',
                description: 'Approve the release in the dashboard.',
                url: 'https://example.com/approve',
              },
            ],
          },
        ],
      }),
      messages: [
        user('msg_1', 'Deploy it'),
        assistant('msg_2', [text('Asking the deploy agent.')], { streaming: true }),
      ],
    }),
  ),
  {
    label: 'Submit was clicked without the release name',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.form-submit"]').click();
      await expect(page.locator('[data-oc-id="chat.form-field-error"]')).toBeVisible();
    },
  },
];

/**
 * The dismiss step of the questions (#135): in place of Submit, the reason field, its hint,
 * "Dismiss and stop" and Cancel; the questions greyed and not editable.
 */
export const FORM_DISMISS_STEP: Step[] = [
  send(
    'questions wait',
    init({
      session: session({ ...WORKING, pending: [QUESTION] }),
      messages: [
        user('msg_1', 'Fix it'),
        assistant('msg_2', [text('Working on it.')], { streaming: true }),
      ],
    }),
  ),
  {
    label: 'Dismiss... was clicked',
    act: async (page) => {
      await page.getByRole('button', { name: 'Dismiss...' }).click();
      await expect(page.locator('[data-oc-id="chat.form-reason"]')).toBeFocused();
      // The whole step in view, its buttons too; the questions above it scroll.
      await page.locator('[data-oc-id="chat.form-dismiss-actions"]').scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
    },
  },
];

/** The answers to the questions are on their way. */
export const FORM_SENDING: Step[] = [
  send(
    'the answers are on their way',
    init({
      session: session({ ...WORKING, pending: [{ ...QUESTION, sending: true }] }),
      messages: [user('msg_1', 'Fix it'), assistant('msg_2', [], { streaming: true })],
    }),
  ),
];

/** Answered questions at their place in the history, one left unanswered (SPEC-PERM-05). */
export const FORM_ANSWERED: Step[] = [
  send(
    'questions answered',
    init({
      session: session(),
      messages: [
        user('msg_1', 'Fix it'),
        assistant('msg_2', [
          tool({
            id: 'call_q',
            name: 'question',
            status: 'completed',
            icon: 'comment-discussion',
            duration: 9400,
            questions: [
              {
                title: 'Branch',
                text: 'Which branch should the fix go to?',
                answers: ['main'],
              },
              { title: 'Tests', text: 'Run the slow tests too?', answers: [] },
            ],
            moreQuestions: 1,
          }),
          text('The fix goes to main.'),
        ]),
      ],
    }),
  ),
];

/** The pending area as high as the form, for its picture: it would scroll after 16 lines. */
export const TALL_PENDING =
  '[data-oc-id="chat.pending-area"], [data-oc-id="chat.pending-cards"] { max-height: none; }';

/** Failed answers: authentication, a context overflow, an answer the provider cut off. */
export const ERRORS: Step[] = [
  send(
    'three failed answers',
    init({
      session: session({ status: 'error', statusText: 'Failed', icon: 'error' }),
      messages: [
        user('msg_1', 'Summarize the repository'),
        assistant('msg_2', [text('The repository has three packages.')], {
          error: {
            cause: 'Authentication with the provider failed',
            message: '401 Unauthorized: the API key was rejected',
            type: 'provider.auth',
          },
        }),
        user('msg_3', 'Now the whole history, please'),
        assistant('msg_4', [], {
          error: {
            cause: 'The conversation is too long for the model',
            message: 'context_length_exceeded',
            type: 'context.overflow',
            overflow: true,
          },
        }),
        user('msg_5', 'And the tests?'),
        assistant('msg_6', [text('The tests are in tests/ and', 'incomplete')], {
          error: {
            cause: 'The provider stopped the answer',
            message: 'max_tokens',
            type: 'provider.length',
            incomplete: true,
          },
        }),
      ],
    }),
  ),
];

/** What ends a step other than an answer: cut off, stopped, unknown content; and a notice (#391). */
export const NOTES: Step[] = [
  send(
    'an interrupted answer, the notice of updated instructions, a stopped one, an unknown part',
    init({
      session: session({
        status: 'interrupted',
        continuable: true,
        statusText: 'Interrupted',
        icon: 'debug-disconnect',
      }),
      messages: [
        user('msg_1', 'Refactor the store'),
        assistant(
          'msg_2',
          [
            { kind: 'reasoning', text: 'Plan the refactoring.', state: 'incomplete' },
            tool({
              id: 'call_edit',
              name: 'edit',
              status: 'interrupted',
              icon: 'edit',
              target: 'src/store.ts',
              input: '{"path": "src/store.ts"',
              gap: true,
            }),
            {
              kind: 'unknown',
              type: 'snapshot',
              json: '{\n  "type": "snapshot",\n  "id": "s1"\n}',
            },
            { kind: 'text', text: 'I changed the store and', state: 'incomplete', gap: true },
          ],
          { incomplete: true },
        ),
        // #391: the client instructions changed before the next message (SPEC-CFG-04).
        { id: 'msg_notice', role: 'notice', notice: 'instructions' },
        user('msg_3', 'Stop, that is the wrong file'),
        { id: 'msg_4', role: 'assistant', cancelled: true, parts: [] },
      ],
    }),
  ),
  {
    label: 'the unknown part opened',
    act: (page) => expand(page, 'chat.unknown-toggle'),
  },
];

/** The session works a tool call: the activity row says what (issue 301: with subagents the pill says it). */
export const ACTIVITY: Step[] = [
  send(
    'the session reads a file',
    init({
      session: session(WORKING),
      messages: [
        user('msg_1', 'Check the callers'),
        assistant('msg_2', [
          tool({
            id: 'call_a',
            name: 'read',
            status: 'running',
            icon: 'file',
            target: 'src/a.ts',
            input: '{"path": "src/a.ts"}',
          }),
        ]),
      ],
    }),
  ),
];

/** Three levels of running subagents, one of them waits for the user (SPEC-SUB-04, issue 301). */
const RUNNING_AGENTS: ViewRunningAgents = {
  rows: [
    {
      id: 'ses_c1',
      agent: 'explore',
      task: 'Find the callers of the build script',
      status: 'working',
      level: 1,
      since: Date.now() - 67_000,
    },
    {
      id: 'ses_c2',
      agent: 'general',
      task: 'Read the package manifests',
      status: 'waiting',
      level: 2,
      since: Date.now() - 12_000,
    },
    {
      id: 'ses_c3',
      agent: 'explore',
      task: 'List every script of the workspace and what it runs, with the files that call it',
      status: 'working',
      level: 3,
    },
  ],
  waiting: 1,
};

const withAgents = (extra: Partial<ViewSession> = {}): ViewSession =>
  session({
    ...WORKING,
    busy: undefined,
    subagents: 3,
    runningAgents: RUNNING_AGENTS,
    ...extra,
  });

/** Subagents work, one waits: the pill "3 agents" with its bell before the usage. */
export const AGENTS_PILL: Step[] = [
  send(
    'three subagents work, one waits for the user',
    init({
      session: withAgents({
        usage: {
          tokens: { input: 10_000, output: 2000, reasoning: 600, cacheRead: 0, cacheWrite: 0 },
          cost: 0.0116,
          context: { used: 34_000, limit: 100_000 },
        },
      }),
      messages: [
        user('msg_1', 'Check the callers'),
        assistant('msg_2', [text('Started three helpers.')]),
      ],
    }),
  ),
];

/** The same in a window of a medium width: the pill is its icon and its number. */
export const AGENTS_PILL_SHORT: Step[] = AGENTS_PILL;

/** The list of the running subagents open: three levels, one waits, a long task, "and 3 more". */
export const AGENTS_LIST: Step[] = [
  ...AGENTS_PILL,
  send(
    'more run than the list holds',
    patch({
      session: withAgents({
        subagents: 6,
        runningAgents: { ...RUNNING_AGENTS, rows: RUNNING_AGENTS.rows, more: 3 },
      }),
    }),
  ),
  {
    label: 'the list open, the keyboard on the second row',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.agents-button"]').click();
      await expect(page.locator('[data-oc-id="chat.agents-list"]')).toBeFocused();
      await page.keyboard.press('ArrowDown');
    },
  },
];

/** Every subagent ended while the list was open: the note, no choice. */
export const AGENTS_LIST_EMPTY: Step[] = [
  ...AGENTS_PILL,
  {
    label: 'the list open',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.agents-button"]').click();
      await expect(page.locator('[data-oc-id="chat.agents-list"]')).toBeFocused();
    },
  },
  send('every subagent ended', patch({ session: session({ ...DONE }) })),
];

/** Shows the hidden "Level 2" words of the rows in the picture of the list. */
export const REVEAL_LEVEL =
  '[data-oc-id="chat.agents-option-level"] { position: static !important; width: auto !important; height: auto !important; clip-path: none !important; overflow: visible !important; margin-left: 4px; }';

/** The session compacts (Compact of the `...` menu): the activity row says so. */
export const COMPACTING: Step[] = [
  send(
    'the session compacts',
    init({
      session: session({ ...WORKING, compacting: true }),
      messages: [user('msg_1', 'Check the callers'), assistant('msg_2', [text('Done.')])],
    }),
  ),
];

/** The input box with a draft: the toolbar (approval mode, session grants), the key hint, Send. */
export const INPUT_BAR: Step[] = [
  send(
    'an idle session with three session grants',
    init({
      session: session({ approval: 'asConfigured', grants: 3 }),
      messages: [user('msg_1', 'Hello'), assistant('msg_2', [text('Hi!')])],
    }),
  ),
  {
    label: 'a draft',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.input"]').fill('Run the tests again');
    },
  },
];

/**
 * The context chips (SPEC-CHAT-09, #168): a file, a folder, lines, an ignored and an unsaved file
 * and a subagent, after Fix with OpenCode put its text in the draft; the focus on a remove button.
 */
export const CONTEXT: Step[] = [
  ...INPUT_BAR.slice(0, 1),
  send('chips added', {
    type: 'addContext',
    protocol: PROTOCOL,
    items: CONTEXT_CHIPS,
    text: 'Fix: Cannot find name build.',
  }),
  {
    label: 'the focus on the remove button of the lines',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.context-chip-remove"]').nth(2).focus();
    },
  },
];

/** Everything the input area can say at once: no provider, not connected, a draft too long, an error. */
export const INPUT_AREA: Step[] = [
  send(
    'not connected, no provider, a send that failed, a draft that is too long',
    init({
      messages: [user('msg_1', 'Hello'), assistant('msg_2', [text('Hi!')])],
      connection: {
        state: 'disconnected',
        text: 'Not connected to OpenCode',
        retry: true,
        noProvider: true,
      },
    }),
  ),
  send('a failed send', {
    type: 'result',
    protocol: PROTOCOL,
    action: 'send',
    ok: false,
    error: 'OpenCode did not take the message: 500 Internal Server Error',
  }),
  {
    label: 'a draft that is too long',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.input"]').fill('x'.repeat(MAX_PROMPT_LENGTH + 1));
      await expect(page.locator('[data-oc-id="chat.too-long"]')).toBeVisible();
    },
  },
];

/**
 * A session run unattended (SPEC-PERM-04): the badge in the header, calls approved automatically,
 * and the list of the approval mode picker open, the keyboard on the other mode.
 */
export const APPROVAL: Step[] = [
  send(
    'a session run unattended, two calls approved automatically',
    init({
      session: session({ ...WORKING, approval: 'unattended' }),
      messages: [
        user('msg_1', 'Clean the build directory and test'),
        assistant(
          'msg_2',
          [
            tool({
              ...bashWaiting,
              id: 'call_a',
              status: 'completed',
              permissionNote: 'unattended',
            }),
            tool({
              ...bashWaiting,
              id: 'call_b',
              status: 'running',
              target: 'npm test',
              input: '{"command": "npm test"}',
              permissionNote: 'unattended',
            }),
          ],
          { streaming: true },
        ),
      ],
    }),
  ),
  {
    label: 'the list of modes open',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.approval-picker"]').click();
      await page.keyboard.press('ArrowUp');
      await expect(page.getByRole('listbox')).toBeVisible();
    },
  },
];

/**
 * The review mode (SPEC-CHG-11, #229): an idle session in "Per task", the picker between the approval
 * mode and the session grants, and its list open, the keyboard on the other mode.
 */
export const REVIEW: Step[] = [
  send(
    'an idle session in the review mode Per task, with three session grants',
    init({
      session: session({ approval: 'asConfigured', review: 'perTask', grants: 3 }),
      messages: [user('msg_1', 'Hello'), assistant('msg_2', [text('Hi!')])],
    }),
  ),
  {
    label: 'the list of modes open',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.review-picker"]').click();
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('listbox')).toBeVisible();
    },
  },
];

/**
 * The warning of saved edit approvals (SPEC-PERM-06, #360): a session in the review mode "Per
 * change", run unattended, whose project has 30 saved approvals that allow edits.
 */
export const SAVED_EDITS: Step[] = [
  send(
    'a session in the review mode Per change, run unattended, with 30 saved edit approvals',
    init({
      session: session({
        approval: 'unattended',
        review: 'perChange',
        folder: 'api-server',
        savedEdits: { state: 'found', count: 30 },
      }),
      messages: [user('msg_1', 'Refactor the parser'), assistant('msg_2', [text('On it.')])],
    }),
  ),
];

/**
 * The todo line under the header (SPEC-CHAT-13, #392), open: 2 of 6 done, one item in progress,
 * one cancelled; the last row stands for the items past the first 500. Under the `todowrite` row
 * of the answer, the items its call changed (added, a status changed, removed) and "and N more".
 */
export const TODO: Step[] = [
  send(
    'a working session whose agent keeps a todo list of 6 items, 2 done',
    init({
      session: session({
        ...WORKING,
        todo: {
          message: 'msg_2',
          call: 'call_todo',
          items: [
            { content: 'Read the parser', status: 'completed' },
            { content: 'Write a failing test', status: 'completed' },
            { content: 'Fix the parser', status: 'in_progress' },
            { content: 'Run the tests', status: 'pending' },
            { content: 'Update the docs', status: 'pending' },
            { content: 'Drop the old flag', status: 'cancelled' },
          ],
          more: 1,
          total: 7,
          counts: { pending: 3, in_progress: 1, completed: 2, cancelled: 1 },
          current: 'Fix the parser',
        },
      }),
      messages: [
        user('msg_1', 'Refactor the parser'),
        assistant('msg_2', [
          tool({
            id: 'call_todo',
            name: 'todowrite',
            status: 'completed',
            icon: 'checklist',
            target: 'Todo list updated',
            todoChanges: {
              items: [
                { change: 'added', content: 'Update the docs', status: 'pending' },
                {
                  change: 'changed',
                  content: 'Write a failing test',
                  status: 'completed',
                  before: 'in_progress',
                },
                { change: 'removed', content: 'Ask about the flag', status: 'pending' },
              ],
              more: 2,
            },
          }),
        ]),
      ],
    }),
  ),
  {
    label: 'the list open',
    message: { type: 'run', protocol: PROTOCOL, action: 'toggleTodo' },
    act: async (page) => {
      await expect(page.locator('[data-oc-id="chat.todo-list"]')).toBeVisible();
    },
  },
];
/**
 * The model and agent pickers (SPEC-CFG-07, #165): the header's two buttons, the toolbar's agent and
 * model pickers, and the agent list open on the other agent, with a description each and the note
 * that more agents are not listed.
 */
export const PICKERS: Step[] = [
  send(
    'an idle session of the host with the pickers: two agents, the model with its variant',
    init({
      session: session({
        modelLabel: 'Claude Sonnet 4 (high)',
        provider: 'Anthropic',
        agentPicker: true,
        approval: 'asConfigured',
      }),
      agents: {
        list: [
          { name: 'build', description: 'The default agent: builds and changes files' },
          { name: 'plan', description: 'Plans without changing files' },
        ],
        more: 3,
      },
      messages: [user('msg_1', 'Which agent are you?'), assistant('msg_2', [text('Build.')])],
    }),
  ),
  {
    label: 'the list of agents open',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.agent-picker"]').click();
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('listbox', { name: 'Agent' })).toBeVisible();
    },
  },
];

/**
 * The model list of the toolbar (SPEC-CFG-07, #204): open above the toolbar, the filter on top,
 * the models in groups by provider with the current one checked, the same model of a second
 * provider, each with its ID under its name (#218), the providers that are not set up last, and the
 * status line of a list the host cut.
 */
export const MODEL_LIST: Step[] = [
  send(
    'an idle session of the host with the pickers',
    init({
      session: session({
        model: 'claude-sonnet-5-5',
        modelLabel: 'Claude Sonnet 5.5',
        provider: 'Anthropic',
        agentPicker: true,
        approval: 'asConfigured',
      }),
      agents: { list: [{ name: 'build' }, { name: 'plan' }] },
      messages: [user('msg_1', 'Which model are you?'), assistant('msg_2', [text('Sonnet.')])],
    }),
  ),
  {
    label: 'the model list open',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.model-picker"]').click();
      await expect(page.getByRole('combobox', { name: 'Filter models' })).toBeFocused();
    },
  },
  send('the models of the host', {
    type: 'models',
    protocol: PROTOCOL,
    seq: 0,
    models: [
      {
        providerID: 'anthropic',
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        provider: 'Anthropic',
        detail: '200K context · $3 in, $15 out per 1M tokens',
      },
      {
        providerID: 'anthropic',
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        provider: 'Anthropic',
        detail: '200K context · $15 in, $75 out per 1M tokens',
      },
      {
        providerID: 'openrouter',
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        provider: 'OpenRouter',
        detail: '200K context · $3 in, $15 out per 1M tokens',
      },
    ],
    notSetUp: [{ providerID: 'openai', name: 'OpenAI' }],
    matched: 3,
    current: { providerID: 'anthropic', id: 'claude-sonnet-5-5' },
    moreModels: 120,
  }),
];

/** Types into the input box as the user would, and waits for the completion popup. */
const typeCompletion = (text: string) => async (page: Page) => {
  await page.locator('[data-oc-id="chat.input"]').pressSequentially(text);
  await expect(page.locator('[data-oc-id="chat.completion"]')).toBeVisible();
};

/**
 * The completion popup of the input box (#164, SPEC-CHAT-02), with the fake sources of the tests
 * (the bundle `completion`): ten commands, the popup full.
 */
export const COMPLETION: Step[] = [
  send(
    'an idle session',
    init({
      session: session({ approval: 'asConfigured' }),
      messages: [user('msg_1', 'Hello'), assistant('msg_2', [text('Hi!')])],
    }),
  ),
  { label: 'ten commands', act: typeCompletion('/10') },
];

/** The completion popup with groups: files and folders, and subagents (fake sources). */
export const COMPLETION_GROUPS: Step[] = [
  send(
    'an idle session',
    init({
      session: session({ approval: 'asConfigured' }),
      messages: [user('msg_1', 'Hello'), assistant('msg_2', [text('Hi!')])],
    }),
  ),
  { label: 'a mention', act: typeCompletion('Look at @') },
];

/** The completion popup's status line: nothing matches (fake sources). */
export const COMPLETION_STATUS: Step[] = [
  send('an idle session', init({ session: session({ approval: 'asConfigured' }), messages: [] })),
  { label: 'no matches', act: typeCompletion('/zzz') },
];

/**
 * The slash commands (SPEC-CHAT-08, #170), with the real source of the release bundle: the `/`
 * of the toolbar after the `+`, and the list it opens, the extension's commands under "Chat" and
 * OpenCode's under "OpenCode".
 */
export const SLASH_COMMANDS: Step[] = [
  send(
    'an idle session of a host with slash commands',
    init({
      session: session({ approval: 'asConfigured' }),
      messages: [user('msg_1', 'Hello'), assistant('msg_2', [text('Hi!')])],
      commands: [...CLIENT_SLASH_COMMANDS, ...OPENCODE_SLASH_COMMANDS],
    }),
  ),
  {
    // The `/` of the toolbar runs `opencode.chat.slashCommands` through the host, which hands it
    // back: the run opens the list.
    label: 'the list open from the `/` of the toolbar',
    message: { type: 'run', protocol: PROTOCOL, action: 'slashCommands' },
    act: async (page) => {
      await expect(page.locator('[data-oc-id="chat.completion"]')).toBeVisible();
    },
  },
];

/** A session that worked when OpenCode ended (SPEC-INST-07): the notice with Continue. */
export const INTERRUPTED: Step[] = [
  send(
    'the instance ended while the session worked',
    init({
      session: session({
        status: 'interrupted',
        continuable: true,
        statusText: 'Interrupted',
        icon: 'debug-disconnect',
      }),
      messages: [
        user('msg_1', 'Refactor the store'),
        assistant('msg_2', [text('I changed the store and', 'incomplete')], { incomplete: true }),
      ],
    }),
  ),
];

/**
 * A staged revert (SPEC-CHG-07): the messages from the second user message on dimmed, the banner
 * above the input box with Undo revert.
 */
export const REVERT: Step[] = [
  send(
    'a revert to before the second message is staged',
    init({
      session: session({ revert: { messageID: 'msg_3' } }),
      messages: [
        user('msg_1', 'Add a cache to the store'),
        assistant('msg_2', [text('I added the cache.')]),
        user('msg_3', 'Now use it in the API client'),
        assistant('msg_4', [text('The client reads through the cache now.')]),
      ],
    }),
  ),
];

/**
 * The chips of a sent message (SPEC-CHAT-09, FR-CTX-05, #195): below its text in its box, a file,
 * lines, a folder, a file with a sensitive name (#196) and a subagent, read-only; the message before
 * it was sent without any.
 */
export const SENT_CHIPS: Step[] = [
  send(
    'a message sent with a file, lines, a folder, a sensitive file and a subagent',
    init({
      messages: [
        user('msg_1', 'What does the build do?'),
        assistant('msg_2', [text('It compiles and runs the tests.')]),
        {
          ...user('msg_3', 'Fix the failing build, look at these'),
          context: [
            { kind: 'file', label: 'src/build.ts' },
            { kind: 'selection', label: 'src/my file.ts', start: 3, end: 10 },
            { kind: 'folder', label: 'docs/' },
            { kind: 'file', label: '.env', sensitive: true },
            { kind: 'agent', label: 'explore' },
          ],
        },
        assistant('msg_4', [text('I fixed it.')]),
      ],
    }),
  ),
];

/** A deleted session. */
export const DELETED: Step[] = [
  send('the session was deleted', init({ session: session({ presence: 'deleted' }) })),
];

/**
 * 300 messages with a quote, a code block and a tool call each, while the session works, scrolled
 * up from the one with the focus, the first tool call open: the history's right edge beside Jump
 * to latest, Stop and Send (issue #150).
 */
export const HISTORY_SCROLLED: Step[] = [
  send(
    '300 messages, scrolled up, one of the last has the focus',
    init({
      session: session(WORKING),
      history: { older: true, loadingOlder: false },
      messages: Array.from({ length: 300 }, (_, index) =>
        index % 2 === 0
          ? user(`msg_${String(index)}`, `Question ${String(index / 2 + 1)}`)
          : assistant(`msg_${String(index)}`, [
              text(
                `> Answer ${String((index - 1) / 2 + 1)}\n\n\`\`\`ts\nawait build({ bundle: true });\n\`\`\``,
              ),
              tool({
                id: `call_${String(index)}`,
                name: 'read',
                status: 'completed',
                icon: 'file',
                target: 'src/a.ts',
                input: '{}',
              }),
            ]),
      ),
    }),
  ),
  {
    label: 'the focus on the last tool call, then scrolled up, the first tool call open',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.tool-toggle"]').last().focus();
      await page.locator('[data-oc-id="chat.history"]').evaluate((history) => {
        history.scrollTop = 0;
        history.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
      });
      await expect(page.locator('[data-oc-id="chat.jump-to-latest"]')).toBeVisible();
      await expand(page, 'chat.tool-toggle');
    },
  },
];

/** The elements only screen readers get: the announcements, the labels, the headings. */
export const SCREEN_READER: Step[] = [
  send(
    'an answer that finished',
    init({
      session: session(WORKING),
      messages: [
        user('msg_1', 'Hello'),
        assistant('msg_2', [text('Hi!', 'streaming')], { streaming: true }),
      ],
    }),
  ),
  send(
    'the announcement',
    patch({
      session: session(DONE),
      messages: [assistant('msg_2', [text('Hi!')])],
    }),
  ),
  send(
    'a permission request arrives',
    patch({
      session: waiting([card(1, { targets: ['npm test'] })]),
    }),
  ),
];

/** The CSS that shows what is hidden from the eye but not from screen readers. */
export const REVEAL =
  '.oc-visually-hidden { position: static !important; width: auto !important; height: auto !important; clip-path: none !important; overflow: visible !important; }';

/**
 * Three messages held after a Stop, one with attachments, of five (SPEC-CHAT-05, -07): the queue
 * with "Send queue now" and "Remove all".
 */
export const QUEUE_HELD: Step[] = [
  send(
    'three of five messages held after a Stop',
    init({
      session: session({
        held: true,
        queue: [
          { id: 'msg_q1', text: 'Then run the tests', attachments: 2 },
          { id: 'msg_q2', text: 'Fix what fails, but leave the snapshots alone' },
          { id: 'msg_q3', text: 'And update the changelog' },
        ],
        moreQueued: 2,
      }),
      messages: [
        user('msg_1', 'Refactor the store'),
        { id: 'msg_2', role: 'assistant', cancelled: true, parts: [text('I start with')] },
      ],
    }),
  ),
];

/** A send while messages are held: the queue asks whether they go first (decision 2.1 of #15). */
export const QUEUE_QUESTION: Step[] = [
  ...QUEUE_HELD,
  {
    label: 'a draft',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.input"]').fill('Also check the docs');
    },
  },
  {
    // Send (Enter, the button): the host runs it in the webview.
    label: 'Send: the question',
    message: { type: 'run', protocol: PROTOCOL, action: 'send' },
    act: async (page) => {
      await expect(page.locator('[data-oc-id="chat.queue-send-all"]')).toBeFocused();
    },
  },
];

/** Switches the open diff of row `which` between the whole file and the compact diff. */
async function toggleWhole(page: Page, which = 0): Promise<void> {
  const button = page.locator('[data-oc-id="chat.diff-whole-toggle"]').nth(which);
  const block = await button.getAttribute('data-block');
  if (block === null) throw new Error('no diff to switch');
  await page.evaluate(
    (data) => {
      window.dispatchEvent(new MessageEvent('message', { data }));
    },
    { type: 'run', protocol: PROTOCOL, action: 'toggleWhole', block } satisfies HostMessage,
  );
}

/** The changed files of an answer (SPEC-CHG-02, #228): every kind of row, one open, its compact diff. */
export const CHANGES: Step[] = [
  send('five changed files of every kind', init({ messages: changesTurn(CHANGED_FILES) })),
  { label: 'the first row opened', act: (page) => expand(page, 'chat.change-toggle') },
  send('its compact diff came', configDiff(0, 'compact')),
];

/**
 * Open diff and Open all (SPEC-CHG-04, issue 232): beside each row, in the bar of an open diff, at
 * the heading; off for a binary file and for one without its content before the change.
 */
export const CHANGES_OPEN: Step[] = [
  send(
    'a text change, a binary file, one without its content before the change, an accepted and a discarded one',
    init({
      messages: changesTurn([
        changedFile('src/build/config.ts'),
        changedFile('src/build/new-step.ts', {
          kind: 'added',
          added: 24,
          removed: 0,
          state: 'accepted',
        }),
        changedFile('src/build/old-step.ts', {
          kind: 'deleted',
          added: 0,
          removed: 12,
          state: 'discarded',
        }),
        changedFile('media/logo.png', {
          kind: 'added',
          added: 0,
          removed: 0,
          binary: true,
          size: 2_097_152,
        }),
        changedFile('docs/latin1.txt', { noBefore: true }),
      ]),
    }),
  ),
  { label: 'the first row opened', act: (page) => expand(page, 'chat.change-toggle') },
  send('its compact diff came', configDiff(0, 'compact')),
];

/** Rows 4 to 50 of a list of changed files are left out of the picture: Show all fits in it. */
export const FEW_CHANGES =
  '[data-oc-id="chat.changes-list"] > li:nth-child(n + 4) { display: none; }';

/**
 * The notes of a block: its files still being read, a failed read, no snapshots (SPEC-CHG-02); and
 * a block a staged revert took back (SPEC-CHG-07).
 */
export const CHANGES_NOTES: Step[] = [
  send(
    'reading, failed, without snapshots and reverted',
    init({
      messages: [
        user('msg_n1', 'Look around.'),
        {
          ...assistant('msg_n2', [text('Reading.')]),
          changes: { turn: 'msg_n1', state: 'loading', files: [] },
        },
        user('msg_n3', 'Try again.'),
        {
          ...assistant('msg_n4', [text('Done.')]),
          changes: { turn: 'msg_n3', state: 'failed', files: [changedFile('README.md')] },
        },
        user('msg_n5', 'Outside Git.'),
        {
          ...assistant('msg_n6', [text('Done.')]),
          changes: { turn: 'msg_n5', state: 'snapshotsOff', files: [] },
        },
        user('msg_n7', 'Rename the helper.'),
        {
          ...assistant('msg_n8', [text('Renamed.')]),
          changes: {
            turn: 'msg_n7',
            state: 'ready',
            files: [changedFile('src/helper.ts')],
            reverted: true,
          },
        },
      ],
    }),
  ),
];

/** The whole file, cut, the note of a diff whose change went, 55 files with Show all (SPEC-CHG-03). */
export const CHANGES_DIFF: Step[] = [
  send(
    'a turn of 55 files, 3 more not listed',
    init({
      messages: changesTurn(
        [
          changedFile('src/build/config.ts'),
          changedFile('src/gone.ts'),
          ...Array.from({ length: 53 }, (_, index) => changedFile(`src/f${String(index)}.ts`)),
        ],
        { moreChanges: 3 },
      ),
    }),
  ),
  { label: 'the config row opened', act: (page) => expand(page, 'chat.change-toggle', 0) },
  { label: 'switched to the whole file', act: (page) => toggleWhole(page) },
  send('the whole file came, cut', {
    ...configDiff(1, 'whole', `${CONFIG_DIFF}\\ No newline at end of file\n`),
    moreLines: 120,
  } as HostMessage),
  { label: 'a row whose change went', act: (page) => expand(page, 'chat.change-toggle', 1) },
  send('the host no longer has it', {
    type: 'diff',
    protocol: PROTOCOL,
    seq: 2,
    turn: 'msg_c1',
    path: 'src/gone.ts',
    view: 'compact',
    reason: 'gone',
  }),
];

/**
 * The diffs in the rows of edit and patch calls and the link of a write (decision 8 of #16, #234):
 * the edit open on its diff and the write's link (image tool-diffs), the patch of three files with
 * its second row open (tool-diffs-files); the turn also has a patch of 55 files (4 more not listed).
 */
export const TOOL_DIFFS: Step[] = [
  send('an edit, two patches and a write', init({ messages: toolTurn(55, 4) })),
  { label: 'the edit opened', act: (page) => toggleBlockOf(page, 'msg_t2/tool/call_edit') },
  send('its diff came', toolDiff(0, 'call_edit', 0)),
];

/** The patch of three files with its second row open. */
export const TOOL_DIFFS_FILES: Step[] = [
  send('an edit, two patches and a write', init({ messages: toolTurn(55, 4) })),
  {
    label: 'the patch of three files opened',
    act: (page) => toggleBlockOf(page, 'msg_t2/tool/call_patch'),
  },
  {
    label: 'its second row opened',
    act: (page) => toggleBlockOf(page, 'msg_t2/toolfile/call_patch/1'),
  },
  send('its diff came', toolDiff(1, 'call_patch', 1)),
];

/** The tool rows (by call) and the list of changed files left out of a picture: fewer boxes. */
const leaveOut = (...calls: string[]): string =>
  [
    '[data-oc-id="chat.tool-details"]',
    '[data-oc-id="chat.changes"]',
    ...calls.map((call) => `[data-oc-id="chat.tool-part"][data-block$="/${call}"]`),
  ].join(', ') + ' { display: none; }';

/** The edit on its diff and the write's link: the patches are left out of the picture. */
export const TOOL_DIFFS_ONLY = leaveOut('call_patch', 'call_many');

/** The patch of three files: the other calls are left out of the picture. */
export const TOOL_DIFFS_FILES_ONLY = leaveOut('call_edit', 'call_many', 'call_write');

/** The patch of 55 files, open: its first 4 rows, Show all and the note of the 4 not listed. */
export const TOOL_DIFFS_MANY: Step[] = [
  send('an edit, two patches and a write', init({ messages: toolTurn(55, 4) })),
  {
    label: 'the patch of 55 files opened',
    act: (page) => toggleBlockOf(page, 'msg_t2/tool/call_many'),
  },
];

/** Rows 5 to 50 of the patch of many files are left out of the picture: Show all fits in it. */
export const TOOL_DIFFS_MANY_ONLY =
  leaveOut('call_edit', 'call_patch', 'call_write') +
  ' [data-oc-id="chat.tool-diffs-list"] > li:nth-child(n + 5) { display: none; }';

/**
 * The session's changes panel (SPEC-CHG-02 per session, #254): "Changes (7)" in the header, three
 * groups (the answer's turn, a reverted one, a running one with a long title), "Load earlier
 * messages".
 */
export const CHANGES_PANEL: Step[] = [
  send(
    'a session whose loaded turns changed 7 files',
    init({ messages: changesTurn(CHANGED_FILES), session: session({ changes: 7 }) }),
  ),
  send('the panel opened', { type: 'run', protocol: PROTOCOL, action: 'showChanges' }),
  send('three groups', sessionChanges(0, PANEL_GROUPS, true)),
];

/**
 * A group of 2,345 files on its second page, its first 50 rows and "Show all"; two open groups the
 * host did not load (review 1); older messages loading (#254).
 */
export const CHANGES_PANEL_PAGES: Step[] = [
  send(
    'a session whose loaded turns changed 2,345 files',
    init({ messages: changesTurn(CHANGED_FILES), session: session({ changes: 2345 }) }),
  ),
  send('the panel opened', { type: 'run', protocol: PROTOCOL, action: 'showChanges' }),
  send(
    'the second page of a group of 2,345 files',
    sessionChanges(
      0,
      [
        {
          ...changesGroup('msg_c1', 'msg_c2', 'Generate the API clients.', []),
          files: 2345,
          rows: {
            page: 1,
            changes: {
              turn: 'msg_c1',
              state: 'ready',
              files: Array.from({ length: 50 }, (_, index) =>
                changedFile(`generated/clients/client-${String(1000 + index)}.ts`),
              ),
              moreChanges: 345,
            },
            cut: 950,
          },
        },
        {
          turn: 'msg_p3',
          messageID: 'msg_p4',
          title: 'Rename the helper.',
          files: 12,
          reviewed: 0,
          unloaded: 'evicted',
        },
        {
          turn: 'msg_p5',
          messageID: 'msg_p6',
          title: 'Move every package.',
          files: 1500,
          reviewed: 0,
          unloaded: 'tooMany',
        },
      ],
      true,
      true,
    ),
  ),
];

/** Rows 4 to 50 of the page are left out of the picture: the buttons and the other groups fit in it. */
export const FEW_PANEL_ROWS =
  '[data-oc-id="chat.changes-group-rows"] [data-oc-id="chat.changes-list"] > li:nth-child(n + 4) { display: none; }';

/**
 * The result of a task of two user turns (SPEC-CHG-10, #235): its heading, Accept all, Discard all
 * and Open all, its rows, a file a subagent's result changed after it (Open file and Accept only)
 * and the note under the list; a listed file that changed again after the task (#286): its mark,
 * its Discard of the task's changes only, and the note; in review mode "per change" (#359), a row
 * written without review.
 */
export const TASK_RESULT: Step[] = [
  send(
    'a task of two user turns, its files, one that changed again, one written without review and one a subagent changed after it',
    init({
      messages: taskTurns({
        files: CHANGED_FILES.map((file, index) =>
          index === 0
            ? { ...file, changedAgain: true as const }
            : index === 3
              ? { ...file, marks: ['withoutReview' as const] }
              : file,
        ),
        unlisted: [{ path: 'generated/api-client/index.ts', state: 'unreviewed' }],
        unresolved: 4,
        changedAgain: 1,
      }),
    }),
  ),
];

/**
 * A task whose subagents changed files (SPEC-CHG-10, #303): "(3 files by subagents)" in the heading, a
 * line per subagent (one deleted since, without Open), who changed each row, and a row of the main
 * session and a subagent open on both diffs.
 */
export const TASK_RESULT_SUBAGENTS: Step[] = [
  send(
    'a task whose subagents explore and general changed files, general deleted since',
    init({
      messages: taskTurns({
        files: [
          {
            ...changedFile('src/build/config.ts'),
            sources: [{}, { child: 'ses_explore', name: 'explore' }],
          },
          {
            ...changedFile('src/build/steps.ts', { added: 12, removed: 3 }),
            sources: [{ child: 'ses_explore', name: 'explore' }],
          },
        ],
        unlisted: [
          {
            path: 'generated/schema.ts',
            state: 'unreviewed',
            sources: [{ child: 'ses_general', name: 'general', deleted: true }],
          },
        ],
        subagents: [
          { id: 'ses_explore', name: 'explore', files: 2 },
          { id: 'ses_general', name: 'general', files: 1, deleted: true },
        ],
        bySubagents: 3,
        unresolved: 3,
      }),
    }),
  ),
  { label: 'the config row opened', act: (page) => expand(page, 'chat.change-toggle', 0) },
  send("the main session's diff", {
    type: 'diff',
    protocol: PROTOCOL,
    seq: 0,
    turn: 'msg_t1',
    to: 'msg_t3',
    path: 'src/build/config.ts',
    view: 'compact',
    patch: CONFIG_DIFF,
  }),
  send("the subagent's diff", {
    type: 'diff',
    protocol: PROTOCOL,
    seq: 1,
    turn: 'msg_t1',
    to: 'msg_t3',
    source: 'ses_explore',
    path: 'src/build/config.ts',
    view: 'compact',
    patch: CONFIG_DIFF,
  }),
];

/**
 * A subagent's chat editor (SPEC-SUB-06, #299): "Subagent explore of Fix the failing build › … ›
 * Read the config" under the title (a subagent three levels down: the chain keeps the first name and
 * the last two), the text box read-only while it works, Queue and `+` and `/` inert, Stop, its
 * permission request to answer, and the mode pickers.
 */
export const SUBAGENT: Step[] = [
  send(
    'a subagent three levels down that works, its input locked, a permission request to answer',
    init({
      session: session({
        ...WORKING,
        title: 'Find where the config is loaded',
        agent: 'explore',
        approval: 'asConfigured',
        review: 'perTask',
        parent: {
          agent: 'explore',
          chain: ['Fix the failing build', 'Check the build scripts', 'Read the config'],
          more: true,
        },
        pending: [readCard(1)],
      }),
      messages: [
        user('msg_1', 'Find where the config is loaded'),
        assistant('msg_2', [text('Looking at the loader.', 'streaming')], { streaming: true }),
      ],
    }),
  ),
];

/** The header of a subagent whose main session was deleted: "(deleted)" instead of the link. */
export const SUBAGENT_ORPHAN: Step[] = [
  send(
    'an idle subagent whose parent is deleted',
    init({
      session: session({
        ...DONE,
        title: 'Find where the config is loaded',
        agent: 'explore',
        parent: { agent: 'explore', chain: [], deleted: true },
      }),
    }),
  ),
];

/** The diff of a new file of a held edit (issue 358). */
const TARGETS_DIFF = [
  '@@ -0,0 +1,3 @@',
  "+export const targets = ['node22'];",
  '+',
  '+export default targets;',
  '',
].join('\n');

/** The edit a review card holds (issue 358): the call says it waits for the review. */
const heldEdit = tool({
  id: 'call_held',
  name: 'apply_patch',
  status: 'running',
  icon: 'diff',
  target: 'src/build/config.ts',
  permissionNote: 'review-waiting',
});

const heldTurn = (pending: ViewPending[]) =>
  init({
    session: waiting(pending),
    messages: [
      user('msg_1', 'Bundle the build'),
      assistant('msg_2', [heldEdit], { streaming: true }),
    ],
  });

/**
 * A review card (SPEC-CHG-09, issue 358): a subagent's `apply_patch` of two files, both rows open
 * with their diffs.
 */
export const REVIEW_CARD: Step[] = [
  send(
    'a held edit of two files, asked by a subagent',
    heldTurn([heldCard(1, { subagent: 'Bundle the build' })]),
  ),
  send('the diff of the first file came', heldDiff(0, 'per_h1', 0)),
  send('the diff of the second file came', heldDiff(1, 'per_h1', 1, TARGETS_DIFF)),
];

/**
 * Accept of a card that does not show its change in full (issue 358): a file changed since the
 * agent proposed the edit, a diff too large for the card, two more files; its confirmation.
 */
export const REVIEW_CONFIRM: Step[] = [
  send(
    'a held edit of five files: changed, unsaved, cut, two more',
    heldTurn([
      heldCard(1, {
        text: 'apply_patch src/build/config.ts, src/generated/schema.ts',
        review: {
          tool: 'apply_patch',
          files: [
            { path: 'src/build/config.ts', kind: 'modified', added: 1, removed: 1, changed: true },
            {
              path: 'src/build/targets.ts',
              kind: 'added',
              added: 12,
              removed: 0,
              unsaved: true,
              changed: true,
            },
            {
              path: 'src/generated/schema.ts',
              kind: 'modified',
              added: 9000,
              removed: 8800,
              cut: true,
            },
          ],
          moreFiles: 2,
          unshown: 3,
          changed: 2,
          overwrite: [0, 1],
        },
      }),
    ]),
  ),
  send('the diff of the first file came', heldDiff(0, 'per_h1', 0)),
  send('the diff of the second file came', heldDiff(1, 'per_h1', 1, TARGETS_DIFF)),
  {
    label: 'Accept was clicked',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.review-accept"]').click();
      await expect(page.locator('[data-oc-id="chat.review-confirm"]')).toBeVisible();
      await page.locator('[data-oc-id="chat.review-confirm-actions"]').scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
    },
  },
];

/**
 * A card with a moved file and a file that is not UTF-8 and cannot be checked for changes of the
 * user (review 1 of issue 358), their diffs not yet come.
 */
export const REVIEW_UNKNOWN: Step[] = [
  send(
    'a held edit of a moved file and a file that is not UTF-8',
    heldTurn([
      heldCard(1, {
        text: 'apply_patch src/build/rollup.ts, docs/legacy-notes.txt',
        review: {
          tool: 'apply_patch',
          files: [
            {
              path: 'src/build/rollup.ts',
              from: 'src/build/bundle.ts',
              kind: 'modified',
              added: 1,
              removed: 1,
            },
            {
              path: 'docs/legacy-notes.txt',
              kind: 'modified',
              added: 1,
              removed: 1,
              lossy: true,
              unknown: true,
            },
          ],
          unshown: 1,
          unknown: 1,
          overwrite: [1],
        },
      }),
    ]),
  ),
];

/** Reject... of a review card (issue 358): its step, with feedback, and another request of the step. */
export const REVIEW_REJECT_STEP: Step[] = [
  send(
    'a held edit and another request of its step',
    heldTurn([
      heldCard(1, { step: [{ id: 'per_9', action: 'shell', text: 'shell npm run build' }] }),
    ]),
  ),
  send('the diff of the first file came', heldDiff(0, 'per_h1', 0)),
  {
    label: 'Reject... was clicked and feedback typed',
    act: async (page) => {
      await page.locator('[data-oc-id="chat.review-reject"]').click();
      await page.locator('[data-oc-id="chat.review-feedback"]').fill('Keep bundle off for tests.');
      await page.locator('[data-oc-id="chat.review-reject-actions"]').scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
    },
  },
];

/**
 * Held edits that cannot be shown (issue 358): one with its input while the rule check of its agent
 * runs (Accept waits), one whose input is not available.
 */
export const REVIEW_MISSING: Step[] = [
  send(
    'two held edits that cannot be shown',
    heldTurn([
      heldCard(1, {
        text: 'edit src/app.ts',
        action: 'edit',
        review: {
          tool: 'edit',
          files: [],
          missing: true,
          input: [
            { key: 'filePath', value: 'src/app.ts' },
            { key: 'oldString', value: 'const debug = true;' },
            { key: 'newString', value: 'const debug = false;' },
          ],
          checking: true,
        },
      }),
      heldCard(2, {
        text: 'edit src/main.ts',
        action: 'edit',
        review: { tool: 'edit', files: [], missing: true },
      }),
    ]),
  ),
];

/** Accept of a review card is on its way (issue 358). */
export const REVIEW_SENDING: Step[] = [
  send('an Accept is on its way', heldTurn([heldCard(1, { sending: true })])),
];

/** The notes of held edits in the history (issue 358): waiting, accepted, rejected with feedback. */
export const REVIEW_NOTES: Step[] = [
  send(
    'three held edits: one waits, one accepted, one rejected with feedback',
    init({
      session: session(WORKING),
      messages: [
        user('msg_1', 'Bundle the build'),
        assistant(
          'msg_2',
          [
            tool({
              id: 'call_a',
              name: 'edit',
              status: 'completed',
              icon: 'edit',
              target: 'src/build/config.ts',
              permissionNote: 'accepted',
            }),
            tool({
              id: 'call_r',
              name: 'write',
              status: 'error',
              icon: 'new-file',
              target: 'src/build/legacy.ts',
              permissionNote: 'rejected',
              permissionFeedback: 'Keep the legacy build out of this change.',
            }),
            tool({
              id: 'call_d',
              name: 'edit',
              status: 'error',
              icon: 'edit',
              target: 'src/build/secrets.ts',
              permissionNote: 'rejected-by-rules',
            }),
            heldEdit,
          ],
          { streaming: true },
        ),
      ],
    }),
  ),
];
