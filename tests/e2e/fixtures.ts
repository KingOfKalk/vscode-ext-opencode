// The states of the chat editor the E2E tests show: host messages (`init`, then `patch`) as the
// controller sends them, over what exists on `main`. Later sub-issues add their states here.
import { expect, type Page } from '@playwright/test';
import type {
  HostMessage,
  InitMessage,
  PatchMessage,
  ViewMessage,
  ViewPending,
  ViewSession,
  ViewTool,
} from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import renderTurn from '../webview/fixtures/render-turn.json';

/** The texts as the host sends them: English, `{0}` filled in by the webview. */
const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

export interface Step {
  /** What this state is, for the test report. */
  label: string;
  /** The host sends it. */
  message?: HostMessage;
  /** Or the user does something with the page. */
  act?: (page: Page) => Promise<void>;
}

export interface Fixture {
  name: string;
  /** The first step is an `init`, the others `patch`es or other host messages. */
  steps: Step[];
}

const session = (extra: Partial<ViewSession> = {}): ViewSession => ({
  id: 'ses_e2e',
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
  sessionID: 'ses_e2e',
  language: 'en',
  strings,
  // The harness sends the kind of the theme under test (HostMessage `init`, see harness.ts).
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

/** 250 lines of output: the block cuts it after 200 lines and offers "Show all". */
const LONG_OUTPUT = Array.from(
  { length: 250 },
  (_, index) => `ok  tests/unit/case-${String(index + 1)}.test.ts`,
).join('\n');

/** The answer text of the rendering fixture: Markdown, code, a table, tasks, links and HTML. */
const ANSWER = (renderTurn as { answer: string }).answer;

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
const codeText =
  'The build failed because `bundle` was off. Here is the fix:\n\n```ts\nimport { build } from "esbuild";\n\nawait build({\n  entryPoints: ["src/main.ts"],\n  bundle: true,\n});\n```\n';

const turn: Fixture = {
  name: 'turn',
  steps: [
    {
      label: 'streaming',
      message: init({
        session: session(WORKING),
        history: { older: true, loadingOlder: true },
        messages: [
          user('msg_1', 'Fix the build and run the tests'),
          {
            id: 'msg_2',
            role: 'assistant',
            streaming: true,
            parts: [
              { kind: 'reasoning', text: 'Look at the build script first.', state: 'streaming' },
              tool({
                id: 'call_read',
                name: 'read',
                status: 'streaming',
                icon: 'file',
                input: '{"pa',
              }),
            ],
          },
        ],
      }),
    },
    {
      label: 'tools, subagent and text',
      message: patch({
        session: session(WORKING),
        history: { older: true, loadingOlder: false },
        messages: [
          {
            id: 'msg_2',
            role: 'assistant',
            streaming: true,
            parts: [
              {
                kind: 'reasoning',
                text: 'Look at the build script first.\n\nThe bundle option is off.',
                state: 'done',
                duration: 4200,
              },
              readTool,
              bashTool,
              editTool,
              tool({
                id: 'call_task',
                name: 'task',
                status: 'running',
                icon: 'organization',
                target: 'Find the other callers',
                input: '{"description": "Find the other callers"}',
                subagent: 'working',
              }),
              { kind: 'text', text: codeText, state: 'streaming' },
              {
                kind: 'unknown',
                type: 'snapshot',
                json: '{\n  "type": "snapshot",\n  "id": "s1"\n}',
              },
            ],
          },
        ],
      }),
    },
    {
      label: 'finished',
      message: patch({
        session: session({ status: 'done', statusText: 'Done', icon: 'check' }),
        messages: [
          {
            id: 'msg_2',
            role: 'assistant',
            files: ['src/build.ts'],
            parts: [
              {
                kind: 'reasoning',
                text: 'Look at the build script first.\n\nThe bundle option is off.',
                state: 'done',
                duration: 4200,
              },
              readTool,
              bashTool,
              editTool,
              tool({
                id: 'call_task',
                name: 'task',
                status: 'completed',
                icon: 'organization',
                target: 'Find the other callers',
                input: '{"description": "Find the other callers"}',
                subagent: 'done',
                duration: 8300,
              }),
              { kind: 'text', text: ANSWER, state: 'done' },
              {
                kind: 'unknown',
                type: 'snapshot',
                json: '{\n  "type": "snapshot",\n  "id": "s1"\n}',
              },
            ],
          },
        ],
      }),
    },
  ],
};

/** The call whose request the cards show: "Waiting for you" (#94). */
const bashWaiting = tool({
  id: 'call_bash',
  name: 'bash',
  status: 'waiting',
  icon: 'terminal',
  target: 'rm -rf build',
  input: '{"command": "rm -rf build"}',
});

/** One unbroken word, 600 characters: a path or a URL that never wraps at a space. */
const LONG_WORD = `/home/user/${'very-long-directory-name/'.repeat(24)}file.ts`;

/** 3000 characters: more lines than a target shows, in any font (it scrolls inside its card). */
const HUGE_WORD = LONG_WORD.repeat(5);

const waiting = (pending: ViewPending[]): ViewSession =>
  session({
    status: 'waiting-permission',
    statusText: 'Waiting for permission',
    icon: 'shield',
    busy: true,
    pending,
  });

/** The n-th permission request of a list: its own tool, target and patterns. */
const card = (n: number): ViewPending => ({
  id: `per_${String(n)}`,
  kind: 'permission',
  text: `shell: npm run task-${String(n)}`,
  action: 'shell',
  targets: [`npm run task-${String(n)}`],
  canSave: true,
  patterns: [`npm run task-${String(n)} *`],
});

/** A request of the step of a card: its action and resources. */
const stepRequest = (id: string, text: string) => ({ id, text });

const pending: Fixture = {
  name: 'pending',
  steps: [
    {
      label: 'a permission card and a question',
      message: init({
        session: session({
          status: 'waiting-permission',
          statusText: 'Waiting for permission',
          icon: 'shield',
          busy: true,
          pending: [
            {
              id: 'per_1',
              kind: 'permission',
              text: 'shell: npm test',
              action: 'shell',
              targets: ['npm test', 'npm run lint -- --fix'],
              canSave: true,
              patterns: ['npm test *', 'npm run lint *'],
            },
            { id: 'que_1', kind: 'question', text: 'Which branch should the fix go to?' },
          ],
        }),
        messages: [
          user('msg_1', 'Clean the build directory and test'),
          {
            id: 'msg_2',
            role: 'assistant',
            streaming: true,
            parts: [
              { kind: 'text', text: 'I will remove the old build first.', state: 'done' },
              bashWaiting,
            ],
          },
        ],
      }),
    },
    {
      label: 'a subagent asks, with other requests in the step',
      message: patch({
        session: session({
          status: 'waiting-permission',
          statusText: 'Waiting for permission',
          icon: 'shield',
          busy: true,
          // Two reads of the step are one card (#98); its shell command is another.
          pending: [
            {
              id: 'per_2',
              kind: 'permission',
              text: 'read .env, .env.local, .env.production',
              key: 'card-read',
              group: ['per_3'],
              action: 'read',
              targets: ['.env', '.env.local', '.env.production'],
              subagent: 'Explore the config',
              step: [stepRequest('per_4', 'shell cat .env.test')],
            },
            {
              id: 'per_4',
              kind: 'permission',
              text: 'shell cat .env.test',
              action: 'shell',
              targets: ['cat .env.test'],
              subagent: 'Explore the config',
              step: [
                stepRequest('per_2', 'read .env, .env.local'),
                stepRequest('per_3', 'read .env.production'),
              ],
            },
          ],
        }),
      }),
    },
    {
      label: 'a deny that rejects the whole step asks first',
      act: async (page) => {
        const card = page.locator('[data-oc-id="chat.permission-card"]').first();
        await card.getByRole('textbox').fill('Not these files.');
        await card.getByRole('button', { name: /^Deny/ }).click();
        await expect(page.locator('[data-oc-id="chat.permission-confirm"]')).toBeVisible();
      },
    },
    {
      label: 'a reply is on its way',
      message: patch({
        session: session({
          status: 'waiting-permission',
          statusText: 'Waiting for permission',
          icon: 'shield',
          busy: true,
          pending: [
            {
              id: 'per_1',
              kind: 'permission',
              text: 'shell: npm test',
              action: 'shell',
              targets: ['npm test'],
              sending: true,
            },
          ],
        }),
      }),
    },
    {
      label: 'more than three requests wait',
      message: patch({
        session: session({
          status: 'waiting-permission',
          statusText: 'Waiting for permission',
          icon: 'shield',
          busy: true,
          pending: ['edit', 'write', 'shell', 'webfetch', 'read'].map((action, index) => ({
            id: `per_${String(index + 10)}`,
            kind: 'permission' as const,
            text: `${action}: target-${String(index + 1)}`,
            action,
            targets: [`target-${String(index + 1)}`],
            ...(action === 'edit'
              ? {}
              : { canSave: true as const, patterns: [`target-${String(index + 1)}*`] }),
          })),
        }),
      }),
    },
    {
      label: 'a request without targets',
      message: patch({
        session: waiting([
          { ...card(1), targets: undefined, patterns: undefined, canSave: undefined },
        ]),
      }),
    },
    {
      label: 'one request with a very long command, 60 targets and 40 patterns',
      message: patch({
        session: waiting([
          {
            ...card(1),
            text: `shell: ${HUGE_WORD}`,
            targets: [
              HUGE_WORD,
              ...Array.from({ length: 59 }, (_, index) => `npm run task-${String(index)}`),
            ],
            canSave: true,
            patterns: Array.from({ length: 40 }, (_, index) => `npm run task-${String(index)} *`),
          },
        ]),
      }),
    },
    {
      label: 'three requests wait',
      message: patch({
        session: waiting(Array.from({ length: 3 }, (_, index) => card(index + 1))),
      }),
    },
    {
      label: '30 requests wait',
      message: patch({
        session: waiting(Array.from({ length: 30 }, (_, index) => card(index + 1))),
      }),
    },
    {
      label: 'subagents work',
      message: patch({
        session: session({
          ...WORKING,
          busy: undefined,
          subagents: 2,
        }),
      }),
    },
    {
      label: 'the requests went without an answer here',
      message: patch({
        session: session(WORKING),
        messages: [
          {
            id: 'msg_2',
            role: 'assistant',
            streaming: true,
            parts: [
              tool({
                ...bashWaiting,
                id: 'call_a',
                status: 'completed',
                permissionNote: 'answered-elsewhere',
              }),
              tool({
                ...bashWaiting,
                id: 'call_b',
                status: 'error',
                error: 'The request was withdrawn.',
                permissionNote: 'withdrawn',
              }),
              tool({
                ...bashWaiting,
                id: 'call_c',
                status: 'completed',
                permissionNote: 'saved-approval',
              }),
            ],
          },
        ],
      }),
    },
  ],
};

/**
 * A card of `n` reads of one step (#98): `per_r1` first, the others in `group`; the targets as
 * `path(i)` gives them.
 */
export const readCard = (
  n: number,
  path: (index: number) => string = (index) => `src/file-${String(index)}.ts`,
  extra: Partial<ViewPending> = {},
): ViewPending => {
  const targets = Array.from({ length: n }, (_, index) => path(index + 1));
  return {
    id: 'per_r1',
    kind: 'permission',
    text: `read ${targets.join(', ')}`.slice(0, 200),
    key: 'card-read',
    action: 'read',
    targets,
    ...(n > 1
      ? { group: Array.from({ length: n - 1 }, (_, index) => `per_r${String(index + 2)}`) }
      : {}),
    ...extra,
  };
};

/** The n-th request of a list, each of its own step (another `id` than `card`). */
const stepCard = (n: number): ViewPending => ({ ...card(n), id: `per_s${String(n)}` });

/** A path of about 120 characters that wraps in the list. */
const deepPath = (index: number) =>
  `packages/${'nested-directory/'.repeat(6)}component-${String(index)}/index.test.ts`;

/** The host runs a command of the webview: what a keybinding does (`run`). */
export const runAction = (page: Page, action: 'focusNext' | 'allowOnce' | 'deny') =>
  page.evaluate(
    (data) => {
      window.dispatchEvent(new MessageEvent('message', { data }));
    },
    { type: 'run', protocol: PROTOCOL, action } satisfies HostMessage,
  );

/** Several steps, tools and a subagent at once (#98): a card each, in the order of their first. */
export const MIXED: ViewPending[] = [
  readCard(3, (index) => `src/a-${String(index)}.ts`, {
    step: [stepRequest('per_sh', 'shell npm run lint')],
  }),
  {
    ...card(9),
    id: 'per_sh',
    text: 'shell npm run lint',
    targets: ['npm run lint'],
    patterns: ['npm run lint *'],
    step: ['per_r1', 'per_r2', 'per_r3'].map((id) => stepRequest(id, `read ${id}`)),
  },
  readCard(2, (index) => `docs/guide-${String(index)}.md`, {
    id: 'per_c1',
    key: 'card-child',
    group: ['per_c2'],
    subagent: 'Explore the docs',
  }),
  { ...stepCard(1), text: 'shell git status', targets: ['git status'] },
];

/**
 * The states of the pending area with many requests (#98), for the screenshots and for the layout
 * test, which checks them at 800×1000 and 800×600 (chat.spec.ts).
 */
export const MANY_PENDING: { label: string; pending: ViewPending[] }[] = [
  { label: 'nothing waits', pending: [] },
  { label: 'one request', pending: [card(1)] },
  {
    label: 'three requests of one step and tool are one card',
    pending: [readCard(3, undefined, { canSave: true, patterns: ['src/file-*.ts'] })],
  },
  {
    label: 'four requests: the count',
    pending: [
      readCard(3, undefined, { step: [stepRequest('per_sh', 'shell npm test')] }),
      {
        ...card(9),
        id: 'per_sh',
        step: ['per_r1', 'per_r2', 'per_r3'].map((id) => stepRequest(id, `read ${id}`)),
      },
    ],
  },
  { label: '30 reads of one step', pending: [readCard(30)] },
  {
    label: '30 requests of different steps',
    pending: Array.from({ length: 30 }, (_, i) => stepCard(i + 1)),
  },
  {
    label: 'a card of 500 reads with long paths',
    pending: [readCard(500, deepPath)],
  },
  {
    label: 'one request with a very long command, 60 targets and 40 patterns',
    pending: [
      {
        ...card(1),
        text: `shell ${HUGE_WORD.slice(0, 190)}`,
        targets: [
          HUGE_WORD,
          ...Array.from({ length: 59 }, (_, index) => `npm run task-${String(index)}`),
        ],
        patterns: Array.from({ length: 40 }, (_, index) => `npm run task-${String(index)} *`),
      },
    ],
  },
  { label: '1000 reads of one step', pending: [readCard(1000)] },
  { label: 'steps, tools and a subagent mixed', pending: MIXED },
];

/** The host message of a state of `MANY_PENDING`: the `init` first, then `patch`es. */
export const pendingMessage = (pending: ViewPending[], first: boolean): HostMessage =>
  first
    ? init({ session: waiting(pending), messages: [user('msg_1', 'Check the files')] })
    : patch({ session: waiting(pending) });

const manyPending: Fixture = {
  name: 'many-pending',
  steps: [
    ...MANY_PENDING.map(({ label, pending }, index): Step => ({
      label,
      message: pendingMessage(pending, index === 0),
    })),
    {
      label: 'a deny of a card whose step has another tool asks first',
      act: async (page) => {
        const first = page.locator('[data-oc-id="chat.permission-card"]').first();
        await first.getByRole('button', { name: /^Deny/ }).click();
        await expect(page.locator('[data-oc-id="chat.permission-confirm"]')).toBeVisible();
      },
    },
    {
      label: 'the last of 30 cards has the focus',
      message: patch({
        session: waiting(Array.from({ length: 30 }, (_, i) => stepCard(i + 1))),
      }),
      act: async (page) => {
        // From the input box, Focus Next starts at the first card.
        await page.locator('[data-oc-id="chat.input"]').focus();
        for (let index = 0; index < 30; index++) await runAction(page, 'focusNext');
        await expect(page.locator('[data-oc-id="chat.permission-card"]').last()).toBeFocused();
      },
    },
  ],
};

const failedMessages = (): ViewMessage[] => [
  user('msg_1', 'Summarize the repository'),
  {
    id: 'msg_2',
    role: 'assistant',
    parts: [{ kind: 'text', text: 'The repository has three packages.', state: 'done' }],
    error: {
      cause: 'Authentication with the provider failed',
      message: '401 Unauthorized: the API key was rejected',
      type: 'provider.auth',
    },
  },
  user('msg_3', 'Now the whole history, please'),
  {
    id: 'msg_4',
    role: 'assistant',
    parts: [],
    error: {
      cause: 'The conversation is too long for the model',
      message: 'context_length_exceeded',
      type: 'context.overflow',
      overflow: true,
    },
  },
  user('msg_5', 'And the tests?'),
  {
    id: 'msg_6',
    role: 'assistant',
    parts: [{ kind: 'text', text: 'The tests are in tests/ and', state: 'incomplete' }],
    error: {
      cause: 'The provider stopped the answer',
      message: 'max_tokens',
      type: 'provider.length',
      incomplete: true,
    },
  },
];

const error: Fixture = {
  name: 'error',
  steps: [
    {
      label: 'failed answers',
      message: init({
        session: session({ status: 'error', statusText: 'Failed', icon: 'error' }),
        messages: failedMessages(),
      }),
    },
    {
      label: 'OpenCode retries',
      message: patch({
        session: session({
          ...WORKING,
          retry: { attempt: 2, remainingMs: 30_000 },
        }),
      }),
    },
  ],
};

const interrupted: Fixture = {
  name: 'interrupted',
  steps: [
    {
      label: 'the instance ended first',
      message: init({
        session: session({
          status: 'interrupted',
          statusText: 'Interrupted',
          icon: 'debug-disconnect',
        }),
        messages: [
          user('msg_1', 'Refactor the store'),
          {
            id: 'msg_2',
            role: 'assistant',
            incomplete: true,
            parts: [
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
              tool({
                id: 'call_task',
                name: 'task',
                status: 'completed',
                icon: 'organization',
                target: 'Check the callers',
                input: '{}',
                subagent: 'interrupted',
              }),
              { kind: 'text', text: 'I changed the store and', state: 'incomplete', gap: true },
            ],
          },
          user('msg_3', 'Stop, that is the wrong file'),
          { id: 'msg_4', role: 'assistant', cancelled: true, parts: [] },
        ],
      }),
    },
  ],
};

const connection: Fixture = {
  name: 'connection',
  steps: [
    {
      label: 'disconnected, no provider',
      message: init({
        session: session({ presence: 'loading', title: 'Untitled session' }),
        connection: {
          state: 'disconnected',
          text: 'Not connected to OpenCode',
          retry: true,
          noProvider: true,
        },
      }),
    },
    {
      label: 'error, empty history',
      message: patch({
        session: session(),
        connection: { state: 'error', text: 'OpenCode stopped unexpectedly', retry: true },
      }),
    },
    {
      label: 'restricted mode',
      message: patch({
        connection: {
          state: 'restricted',
          text: 'Restricted mode: trust the workspace',
          retry: false,
        },
      }),
    },
    {
      label: 'deleted session',
      message: patch({
        session: session({ presence: 'deleted' }),
        connection: { state: 'connected', text: '', retry: false },
      }),
    },
  ],
};

/** 1000 messages: user and assistant by turns, the virtualizer draws a window of them. */
const manyMessages = (count: number): ViewMessage[] =>
  Array.from({ length: count }, (_, index) =>
    index % 2 === 0
      ? user(
          `msg_${String(index)}`,
          `Question ${String(index / 2 + 1)}: what does step ${String(index)} do?`,
        )
      : {
          id: `msg_${String(index)}`,
          role: 'assistant' as const,
          parts: [
            {
              kind: 'text' as const,
              text: `Answer ${String((index - 1) / 2 + 1)}: it **reads** the file and \`runs\` the tests.`,
              state: 'done' as const,
            },
          ],
        },
  );

const history: Fixture = {
  name: 'history',
  steps: [
    {
      label: 'one message',
      message: init({ messages: [user('msg_1', 'Hello')] }),
    },
    {
      label: '1000 messages, older ones to load',
      message: init({
        history: { older: true, loadingOlder: false },
        messages: manyMessages(1000),
      }),
    },
    {
      label: 'very long lines in a message, a tool target, an output and an error',
      message: patch({
        session: session({ status: 'error', statusText: 'Failed', icon: 'error' }),
        messages: [
          ...manyMessages(1000).slice(0, 996),
          user('msg_long_user', LONG_WORD.repeat(40)),
          {
            id: 'msg_long',
            role: 'assistant',
            parts: [
              { kind: 'text', text: LONG_WORD.repeat(40), state: 'done' },
              tool({
                id: 'call_long',
                name: 'read',
                status: 'completed',
                icon: 'file',
                target: LONG_WORD,
                input: `{"path": "${LONG_WORD}"}`,
                output: LONG_WORD.repeat(40),
              }),
              tool({
                id: 'call_huge',
                name: 'bash',
                status: 'completed',
                icon: 'terminal',
                target: 'seq 1 5000',
                input: '{"command": "seq 1 5000"}',
                output: Array.from({ length: 5000 }, (_, index) => String(index + 1)).join('\n'),
              }),
            ],
            error: {
              cause: 'The provider failed',
              message: LONG_WORD.repeat(40),
              type: 'provider.unknown',
            },
          },
        ],
        order: [
          ...manyMessages(1000)
            .slice(0, 996)
            .map((message) => message.id),
          'msg_long_user',
          'msg_long',
        ],
      }),
    },
  ],
};

export const FIXTURES: Fixture[] = [
  turn,
  pending,
  manyPending,
  error,
  interrupted,
  connection,
  history,
];
