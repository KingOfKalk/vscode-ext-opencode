// @vitest-environment jsdom
// SPEC-CHAT-02, -06, -11, -17, SPEC-PLAT-01..03, FR-UI-01: the webview app in jsdom, driven by
// host messages as the controller sends them, queried by role as a screen reader sees it.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewAgentList,
  ViewCommand,
  ViewMessage,
  ViewPending,
  ViewTool,
} from '../../src/chat/protocol';
import { MAX_PROMPT_LENGTH, MAX_STEP, PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { ANNOUNCE_GROWN_MS, SAVE_DELAY_MS, start } from '../../src/webview/app';
import { setDiagramRenderer } from '../../src/webview/mermaid';
import { hasUnsafeCharacter } from '../../src/permissions/wildcard';
import { GRANT_SETTLE_MS, visibleText } from '../../src/webview/permission';
import { format, restoredState } from '../../src/webview/state';
import { layOut, scrollTo } from './layout';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (file: string) =>
  JSON.parse(readFileSync(join(ROOT, file), 'utf8')) as Record<string, string>;

/** The texts as the host sends them, translated with a bundle as `vscode.l10n.t` does. */
function strings(bundle: Record<string, string> | undefined): ChatStrings {
  return chatStrings((key, ...args) =>
    (bundle?.[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
  );
}

const MESSAGES: ViewMessage[] = [
  { id: 'msg_1', role: 'user', text: 'Fix the build' },
  {
    id: 'msg_2',
    role: 'assistant',
    parts: [
      { kind: 'reasoning', text: 'Look at the log', state: 'done' },
      { kind: 'text', text: '<img src=x onerror=alert(1)> is shown as text', state: 'done' },
      {
        kind: 'tool',
        id: 'call_1',
        name: 'read',
        status: 'completed',
        icon: 'file',
        target: 'src/a.ts',
        input: '{"path": "src/a.ts"}',
        output: '1: a',
      },
    ],
  },
];

function init(extra: Partial<InitMessage> = {}): InitMessage {
  return {
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings: strings(undefined),
    theme: 'dark',
    session: {
      id: 'ses_a',
      title: 'Fix the build',
      status: 'working',
      statusText: 'Working',
      icon: 'sync~spin',
      presence: 'known',
    },
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages: MESSAGES,
    ...extra,
  };
}

describe('chat editor webview', () => {
  let posted: unknown[];
  let saved: unknown[];
  let restored: unknown;
  let stop: (() => void) | undefined;
  let root: HTMLElement;

  const api = {
    // The focus of the page (`pageFocus`, issue 202) has its own tests (toolbar-compact.test.tsx).
    postMessage: (message: unknown) => {
      if ((message as { type?: unknown }).type !== 'pageFocus') posted.push(message);
    },
    getState: () => restored,
    setState: (state: unknown) => saved.push(state),
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const run = async (message: HostMessage = init()) => {
    stop = start(api, root);
    await host(message);
  };

  /**
   * Whether the page has the focus (`document.hasFocus()`): as in VS Code once the chat editor
   * shows with the focus. jsdom says so only once an element had the focus (#457).
   */
  let pageFocused: boolean;
  let hasFocus: { mockRestore(): void } | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    pageFocused = true;
    hasFocus = vi.spyOn(document, 'hasFocus').mockImplementation(() => pageFocused);
    posted = [];
    saved = [];
    restored = undefined;
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
    vi.useRealTimers();
    hasFocus?.mockRestore();
    setDiagramRenderer(undefined);
  });

  it('says ready, and shows nothing before init', () => {
    stop = start(api, root);
    expect(posted).toEqual([{ type: 'ready' }]);
    expect(root.textContent).toBe('');
  });

  it('renders the header, the history as a log of articles and the input box from init (SPEC-CHAT-02)', async () => {
    await run();
    expect(screen.getByRole('heading', { level: 1, name: 'Fix the build' })).toBeTruthy();
    expect(screen.getByText('Working')).toBeTruthy();
    const log = screen.getByRole('log', { name: 'Messages' });
    const articles = within(log).getAllByRole('article');
    expect(articles).toHaveLength(2);
    expect(within(articles[0] as HTMLElement).getByRole('heading', { name: 'You' })).toBeTruthy();
    expect(
      within(articles[1] as HTMLElement).getByRole('heading', { name: 'OpenCode' }),
    ).toBeTruthy();
    expect(within(log).getByRole('button', { name: 'Thought' })).toBeTruthy();
    expect(within(log).getByRole('button', { name: /^read src\/a\.ts/ })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Ask OpenCode' })).toBeTruthy();
    // The input box comes after the history: fixed at the bottom by the grid of the page.
    const textbox = screen.getByRole('textbox');
    expect(log.compareDocumentPosition(textbox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows model output as plain text, never as HTML (SPEC-CHAT-03 AC-3)', async () => {
    await run();
    expect(screen.getByText('<img src=x onerror=alert(1)> is shown as text')).toBeTruthy();
    expect(root.querySelector('img')).toBeNull();
  });

  it('shows the German texts the host sends (SPEC-PLAT-01 AC-1)', async () => {
    const de = read('l10n/bundle.l10n.de.json');
    await run(init({ strings: strings(de), language: 'de', messages: [] }));
    expect(screen.getByRole('log', { name: 'Nachrichten' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Fragen Sie OpenCode' })).toBeTruthy();
    expect(screen.getByText('Noch keine Nachrichten.')).toBeTruthy();
    expect(document.documentElement.lang).toBe('de');
    await host(
      init({
        strings: strings(de),
        session: { ...init().session, presence: 'deleted' },
      }),
    );
    expect(screen.getByText('Diese Sitzung wurde gelöscht.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Schließen' })).toBeTruthy();
  });

  it('reaches every control with Tab in visual order (SPEC-PLAT-02)', async () => {
    await run(
      init({ connection: { state: 'disconnected', text: 'OpenCode disconnected', retry: true } }),
    );
    const focusable = [
      ...root.querySelectorAll<HTMLElement>('button, textarea, a[href], [tabindex]'),
    ].filter((element) => element.tabIndex >= 0);
    // The `...` button of the header (SPEC-SES-02), Retry, the history, Revert of the user message
    // (SPEC-CHG-07), the Thinking and the tool block in it, the input box, the `+` (#168), Send.
    expect(focusable.map((element) => element.getAttribute('role') ?? element.tagName)).toEqual([
      'BUTTON',
      'BUTTON',
      'log',
      'BUTTON',
      'BUTTON',
      'BUTTON',
      'TEXTAREA',
      'BUTTON',
      'BUTTON',
    ]);
    expect(focusable.every((element) => element.tabIndex === 0)).toBe(true);
    expect(focusable[0]?.getAttribute('aria-label')).toBe('Session actions');
    expect(focusable[1]?.textContent).toBe('Retry');
  });

  it('runs a contributed command for every button (FR-UI-01)', async () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      contributes: { commands: { command: string }[] };
    };
    const contributed = manifest.contributes.commands.map((entry) => entry.command);
    const actions = Object.values(WEBVIEW_ACTIONS);
    for (const { command } of actions) expect(contributed).toContain(command);
    // Diagrams are drawn by a stand-in: jsdom has no layout for Mermaid (SPEC-CHAT-10).
    setDiagramRenderer(() =>
      Promise.resolve({
        kind: 'svg',
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><g></g></svg>',
        title: '',
        description: '',
      }),
    );

    // Every state that has buttons: disconnected (Retry) without a provider (its hint), a history
    // with a code block, a failed answer (Retry, Compact and retry), an
    // expanded tool block with a long output and scrolled up (Copy, the blocks, Show all, Jump
    // to latest, Send), working with a permission card, a card of two shell requests that does not
    // list all its commands and a question (Allow once, Allow all and its confirmation, Allow for
    // this session, Save for this project, Deny... and its step, Submit, Dismiss... and its step,
    // Stop), only subagents working (Send and Stop), and deleted (Close).
    const long = Array.from({ length: 250 }, (_, index) => `line ${String(index)}`).join('\n');
    const messages: ViewMessage[] = [
      ...MESSAGES,
      {
        id: 'msg_3',
        role: 'assistant',
        parts: [
          { kind: 'text', text: '```ts\nconst a = 1;\n```', state: 'done' },
          // A drawn Mermaid diagram: Copy source and Show source (SPEC-CHAT-10, issue 390).
          { kind: 'text', text: '```mermaid\ngraph TD; A-->B\n```', state: 'done' },
          { ...(MESSAGES[1]?.parts?.[2] as ViewTool), id: 'call_2', output: long },
          // "Show in changed files" (decision 8 of #16, issue 234).
          { ...(MESSAGES[1]?.parts?.[2] as ViewTool), id: 'call_3', reveal: true },
          // The block of a subagent call (SPEC-SUB-02, issue 300): Open, its agent link, the prompt,
          // a long result and the earlier ones.
          {
            kind: 'tool',
            id: 'call_4',
            name: 'subagent',
            status: 'completed',
            icon: 'organization',
            input: '',
            subagent: 'done',
            duration: 3200,
            subagentBlock: {
              status: 'done',
              agent: 'explore',
              task: 'Find the entry point',
              prompt: 'Look for it.',
              open: true,
              results: [
                { id: 'msg_r1', state: 'completed', text: 'An older answer.' },
                { id: 'msg_r2', state: 'completed', text: long, more: 5 },
              ],
            },
          },
          { kind: 'unknown', type: 'future', json: '{}' },
        ],
      },
    ];
    stop = start(api, root);
    const seen = new Set<string>();
    // The answer a button sends (or nothing).
    const verify = (button: HTMLElement) => {
      // The button's element ID names its action.
      const element = button.getAttribute('data-oc-id') ?? '';
      const action = actions.find((candidate) =>
        (candidate.elements as readonly string[]).includes(element),
      );
      // The click may replace the button: its card first.
      const card = button.closest<HTMLElement>('[data-request]');
      posted = [];
      fireEvent.click(button);
      // A click moves the focus out of the input box once: that is not an answer (#304).
      posted = posted.filter((message) => (message as { type?: string }).type !== 'inputFocus');
      // Deny..., Dismiss... and Allow all of a card that does not list all its commands open a
      // step of the card (#135): nothing goes to the host. The step's own button sends the answer,
      // its Cancel closes it again and sends nothing.
      const step = card?.querySelector<HTMLElement>('[data-step]');
      if (posted.length === 0 && step) {
        // A step that just opened sends nothing for a moment.
        void act(() => {
          vi.advanceTimersByTime(GRANT_SETTLE_MS);
        });
        const send = step.querySelector<HTMLElement>('[data-answer]');
        expect(send, element).not.toBeNull();
        if (send) verify(send);
        const cancel = [...step.querySelectorAll<HTMLElement>('button')].at(-1);
        posted = [];
        if (cancel) fireEvent.click(cancel);
        expect(posted).toEqual([]);
        expect(card?.querySelector('[data-step]')).toBeNull();
        return;
      }
      expect(action, `${button.textContent ?? ''} (${element})`).toBeDefined();
      expect(posted).toHaveLength(1);
      const {
        text,
        block,
        message,
        request,
        requests,
        step: stepIDs,
        unlisted,
        form,
        answer,
        reason,
        card: cardID,
        call,
        item,
        model,
        change,
        turn: turnID,
        to,
        task,
        subagent,
        path,
        held: heldFile,
        overwrite,
        ...rest
      } = posted[0] as {
        text?: unknown;
        block?: unknown;
        message?: unknown;
        request?: unknown;
        requests?: unknown;
        step?: unknown;
        unlisted?: unknown;
        form?: unknown;
        answer?: unknown;
        reason?: unknown;
        card?: unknown;
        call?: unknown;
        item?: unknown;
        model?: unknown;
        change?: unknown;
        turn?: unknown;
        to?: unknown;
        task?: unknown;
        subagent?: unknown;
        path?: unknown;
        held?: unknown;
        overwrite?: unknown;
      };
      expect(rest).toEqual({ type: 'command', command: action?.command, sessionID: 'ses_a' });
      const arg = action && 'arg' in action ? action.arg : undefined;
      // The link on a subagent's card names the card, no session (#304).
      expect(typeof cardID, element).toBe(arg === 'card' ? 'string' : 'undefined');
      // The Open of a subagent block names the call: its message and part (issue 300).
      expect(typeof call, element).toBe(arg === 'call' ? 'object' : 'undefined');
      // Edit and Remove of a queued message name it (SPEC-CHAT-05).
      expect(typeof item, element).toBe(arg === 'item' ? 'string' : 'undefined');
      // Open diff names its change, Open all its turn (SPEC-CHG-04, issue 232); Open file of a
      // task result's row no diff lists names its change, not a path (issue 235, review 1).
      const byChange = arg === 'change' || element === 'chat.task-open-file';
      expect(typeof change, element).toBe(byChange ? 'object' : 'undefined');
      expect(typeof turnID, element).toBe(arg === 'turn' ? 'string' : 'undefined');
      // A task result names its last user turn too (issue 235).
      expect(to === undefined || arg === 'turn', element).toBe(true);
      // Open all of a task result with subagents takes their sets too (issue 303).
      expect(task === undefined || element === 'chat.task-open-all', element).toBe(true);
      // Open of a subagent's line names the task and the subagent (issue 303).
      expect(typeof subagent, element).toBe(arg === 'subagent' ? 'object' : 'undefined');
      expect(typeof path, element).toBe(
        arg === 'path' && element !== 'chat.task-open-file' ? 'string' : 'undefined',
      );
      // An option of the model list names its model: provider and ID (issue 204).
      expect(typeof model, element).toBe(arg === 'model' ? 'object' : 'undefined');
      expect(typeof form, element).toBe(
        arg === 'answer' || arg === 'dismissal' ? 'string' : 'undefined',
      );
      expect(typeof answer, element).toBe(arg === 'answer' ? 'object' : 'undefined');
      // No reason typed: Dismiss sends none.
      expect(reason, element).toBeUndefined();
      // Exactly the argument its action takes.
      expect(typeof text, element).toBe(
        action && 'arg' in action && action.arg === 'text' ? 'string' : 'undefined',
      );
      // "Changes" of the header opens or closes the panel: no block (issue 254).
      expect(typeof block, element).toBe(
        action && 'arg' in action && action.arg === 'block' && element !== 'chat.changes-button'
          ? 'string'
          : 'undefined',
      );
      expect(typeof message, element).toBe(
        action && 'arg' in action && action.arg === 'message' ? 'string' : 'undefined',
      );
      // Allow on a card of several requests names each of them; a deny names its first request.
      const several = card?.querySelector('[data-oc-id="chat.permission-count"]') != null;
      expect(typeof request, element).toBe(
        (arg === 'request' && !several) || arg === 'denial' ? 'string' : 'undefined',
      );
      expect(typeof requests, element).toBe(arg === 'request' && several ? 'object' : 'undefined');
      // A deny on a card of several names the requests the user saw in its step.
      expect(typeof stepIDs, element).toBe(arg === 'denial' && several ? 'object' : 'undefined');
      // Only the confirmed Allow all of a card that does not list all its commands says so.
      expect(unlisted, element).toBe(
        element === 'chat.permission-allow-confirmed' ? true : undefined,
      );
      // Open diff of a held file names its request and index (issue 358).
      expect(typeof heldFile, element).toBe(arg === 'held' ? 'object' : 'undefined');
      // Only the confirmed Accept of a review card whose file changed says so: the indexes of the
      // files the card showed as changed (issue 358).
      expect(overwrite, element).toEqual(
        element === 'chat.review-confirm-accept' ? [0] : undefined,
      );
      seen.add(action?.command ?? '');
      // A Retry waits for its result before the next one.
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'result', protocol: PROTOCOL, action: 'retry', ok: true },
        }),
      );
      // So does a revert (SPEC-CHG-07).
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'result', protocol: PROTOCOL, action: 'revert', ok: true },
        }),
      );
      // An Edit or Remove waits for its result too, which names its message; "Send queue now" and
      // "Remove all" wait for one that names none (SPEC-CHAT-05).
      // In act: the announcement a removal makes must not leave a signal effect queued for a timer
      // that fake timers never fire (it would stall every later effect of the test).
      void act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'result',
              protocol: PROTOCOL,
              action: 'queue',
              ok: true,
              ...(typeof item === 'string' ? { item } : { card: true }),
            },
          }),
        );
      });
    };
    const check = () => {
      // A step replaces its card's row of buttons and gives it back new: each button by its card
      // and ID, found again after every click.
      const done = new Set<string>();
      const name = (button: HTMLElement) =>
        `${button.closest('[data-request]')?.getAttribute('data-request') ?? ''}/${button.getAttribute('data-oc-id') ?? ''}/${button.textContent ?? ''}`;
      for (;;) {
        const button = screen.getAllByRole('button').find((each) => !done.has(name(each)));
        if (!button) return;
        done.add(name(button));
        // The approval and review mode pickers only open their list; their options run the command,
        // below.
        if (
          ['chat.approval-picker', 'chat.review-picker'].includes(
            button.getAttribute('data-oc-id') ?? '',
          )
        ) {
          continue;
        }
        // Cancel of the held question only closes it; below.
        if (button.getAttribute('data-oc-id') === 'chat.queue-held-cancel') continue;
        // So do the agent and model pickers and the header's agent and model: the option of the list
        // runs the command (issue 204).
        if (
          [
            'chat.agents-button',
            'chat.agent-picker',
            'chat.agent',
            'chat.model-picker',
            'chat.model',
          ].includes(button.getAttribute('data-oc-id') ?? '')
        ) {
          continue;
        }
        verify(button);
      }
    };
    // A staged revert (SPEC-CHG-07): Revert of a user message, Undo revert of the banner. First,
    // before the history is scrolled.
    await host(
      init({
        session: { ...init().session, revert: { messageID: 'msg_2' } },
        messages: MESSAGES.slice(0, 2),
      }),
    );
    check();
    // A task result (SPEC-CHG-10, issue 235): Accept all, Discard all, Open all, its rows, and the
    // Open file of a file no diff lists; with a subagent's changes (issue 303), Open of its line.
    await host(
      init({
        messages: [
          { id: 'msg_t1', role: 'user', text: 'Do it.' },
          { id: 'msg_t2', role: 'user', text: 'And more.' },
          {
            id: 'msg_t3',
            role: 'assistant',
            parts: [{ kind: 'text', text: 'Done.', state: 'done' }],
            taskResult: {
              from: 'msg_t1',
              to: 'msg_t2',
              state: 'ready',
              files: [
                {
                  path: 'a.ts',
                  kind: 'modified',
                  added: 1,
                  removed: 1,
                  state: 'unreviewed',
                  sources: [{}, { child: 'ses_c', name: 'explore' }],
                },
              ],
              unlisted: [{ path: 'gen/b.ts', state: 'unreviewed' }],
              unresolved: 2,
              subagents: [{ id: 'ses_c', name: 'explore', files: 1 }],
              bySubagents: 1,
            },
          },
        ],
      }),
    );
    check();
    await host(
      init({
        connection: { state: 'disconnected', text: 'x', retry: true, noProvider: true },
        messages,
      }),
    );
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'toggleBlock',
      block: 'msg_3/tool/call_2',
    });
    scrollTo(
      layOut(screen.getByRole('log'), { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 }) &&
        screen.getByRole('log'),
      1000,
    );
    await act(() => undefined);
    // The diagram is drawn (its Show source shows) once the stand-in's promise settled.
    await act(async () => {
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'Show source' })).toBeDefined();
    check();
    await host(
      init({
        messages: [
          {
            id: 'msg_4',
            role: 'assistant',
            parts: [],
            error: {
              cause: 'Context window exceeded',
              message: 'too long',
              type: 'x',
              overflow: true,
            },
          },
        ],
      }),
    );
    check();
    await host(
      init({
        session: {
          ...init().session,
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
            },
            {
              id: 'per_2',
              kind: 'permission',
              text: 'npm run a',
              action: 'shell',
              key: 'group-2',
              group: ['per_3'],
              targets: ['npm run a', 'npm run b'],
              moreCommands: 1,
              unlisted: 1,
            },
            { id: 'que_1', kind: 'question', text: 'Which file?' },
          ],
        },
        messages: [],
      }),
    );
    // Allow for this session takes clicks once the card has settled (#86).
    await act(() => {
      vi.advanceTimersByTime(GRANT_SETTLE_MS);
    });
    check();
    // Only subagents work: Send, and Stop at the right end of the toolbar.
    await host(init({ session: { ...init().session, subagents: 1 }, messages: [] }));
    check();
    // "from subagent <name>" of a permission card and a question card is a link that names the
    // card (SPEC-SUB-03, #304); a subagent of a subagent says where it sits.
    await host(
      init({
        session: {
          ...init().session,
          busy: true,
          pending: [
            {
              id: 'per_4',
              kind: 'permission',
              text: 'npm test',
              action: 'shell',
              targets: ['npm test'],
              subagent: 'explore',
            },
            {
              id: 'que_2',
              kind: 'question',
              text: 'Which file?',
              subagent: 'general',
              under: ['explore'],
            },
          ],
        },
        messages: [],
      }),
    );
    await act(() => {
      vi.advanceTimersByTime(GRANT_SETTLE_MS);
    });
    check();
    // Review cards (SPEC-CHG-09, issue 358): a file row, its Open diff, Accept, and Reject... with
    // its step; Accept of a card whose file changed since the agent proposed it asks first.
    await host(
      init({
        session: {
          ...init().session,
          busy: true,
          pending: [
            {
              id: 'per_r1',
              kind: 'review',
              text: 'edit src/a.ts',
              action: 'edit',
              review: {
                tool: 'edit',
                files: [{ path: 'src/a.ts', kind: 'modified', added: 2, removed: 1 }],
              },
            },
            {
              id: 'per_r2',
              kind: 'review',
              text: 'write b.ts',
              action: 'write',
              review: {
                tool: 'write',
                files: [{ path: 'b.ts', kind: 'added', added: 1, removed: 0, changed: true }],
                changed: 1,
                overwrite: [0],
              },
            },
          ],
        },
        messages: [],
      }),
    );
    await act(() => {
      vi.advanceTimersByTime(GRANT_SETTLE_MS);
    });
    check();
    // The `/` of the slash commands (SPEC-CHAT-08), from a host that sends them.
    await host(init({ commands: [{ name: 'new', source: 'client' }], messages: [] }));
    check();
    // Two held messages (SPEC-CHAT-05, -07): Send queue now, Remove all, Edit and Remove; then a
    // send with a draft asks first: Send all and Remove held and send; its Cancel sends nothing.
    const held = {
      ...init().session,
      held: true as const,
      queue: [
        { id: 'msg_q1', text: 'one', attachments: 1 },
        { id: 'msg_q2', text: 'two' },
      ],
    };
    await host(init({ session: held, messages: [] }));
    check();
    fireEvent.input(screen.getByRole('textbox'), { target: { value: 'next' } });
    await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
    expect(posted.filter((each) => (each as { type?: string }).type === 'send')).toEqual([]);
    check();
    posted = [];
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // Cancel runs no command: it only gives the focus back to the input box.
    expect(posted).toEqual([{ type: 'inputFocus', focused: true }]);
    expect(screen.queryByRole('button', { name: 'Send all' })).toBeNull();
    // Interrupted when OpenCode stopped (SPEC-INST-07): Continue, and Send.
    await host(
      init({
        session: { ...init().session, status: 'interrupted', continuable: true },
        messages: [],
      }),
    );
    check();
    // The approval mode picker (SPEC-PERM-04): the option of the other mode runs the command with
    // the mode, its only argument.
    await host(init({ session: { ...init().session, approval: 'asConfigured' }, messages: [] }));
    check();
    fireEvent.click(screen.getByRole('button', { name: /Approval: As configured/ }));
    posted = [];
    fireEvent.click(screen.getByRole('option', { name: /Unattended/ }));
    expect(posted).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.setApprovalMode.command,
        sessionID: 'ses_a',
        mode: 'unattended',
      },
    ]);
    seen.add(WEBVIEW_ACTIONS.setApprovalMode.command);
    // The review mode picker (SPEC-CHG-11): the option of the other mode runs the command with the
    // review mode, its only argument.
    await host(
      init({
        session: { ...init().session, approval: 'asConfigured', review: 'perTask' },
        messages: [],
      }),
    );
    check();
    fireEvent.click(screen.getByRole('button', { name: /Review: Per task/ }));
    posted = [];
    fireEvent.click(screen.getByRole('option', { name: /No review/ }));
    expect(posted).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.setReviewMode.command,
        sessionID: 'ses_a',
        reviewMode: 'none',
      },
    ]);
    seen.add(WEBVIEW_ACTIONS.setReviewMode.command);
    // The model and agent pickers (SPEC-CFG-07, issue 204): the model button opens the list and asks
    // the host for the models; an option of the list runs the command with the model, its only
    // argument, a provider that is not set up the login. An option of the agent list runs the
    // command with the agent, its only argument.
    await host(
      init({
        session: { ...init().session, agent: 'build', agentPicker: true },
        agents: { list: [{ name: 'build' }, { name: 'plan', description: 'Plans' }] },
        messages: [],
      }),
    );
    check();
    const models = (seq: number): HostMessage => ({
      type: 'models',
      protocol: PROTOCOL,
      seq,
      models: [{ providerID: 'acme', id: 'a', name: 'Model A', provider: 'Acme' }],
      notSetUp: [{ providerID: 'later', name: 'Later' }],
      moreModels: 0,
    });
    for (const element of ['chat.model-option', 'chat.model-login-option']) {
      posted = [];
      fireEvent.click(screen.getByRole('button', { name: /^Model: / }));
      const query = posted[0] as { type: string; seq: number };
      expect(posted).toEqual([{ type: 'modelsQuery', sessionID: 'ses_a', seq: query.seq }]);
      await host(models(query.seq));
      const option = root.querySelector<HTMLElement>(`[data-oc-id="${element}"]`);
      expect(option, element).not.toBeNull();
      if (option) verify(option);
    }
    expect(posted).toEqual([
      { type: 'command', command: WEBVIEW_ACTIONS.providerLogin.command, sessionID: 'ses_a' },
    ]);
    seen.add(WEBVIEW_ACTIONS.selectModel.command);
    posted = [];
    fireEvent.click(screen.getByRole('button', { name: /^Agent: / }));
    fireEvent.click(screen.getByRole('option', { name: /Plan/ }));
    expect(posted).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.selectAgent.command,
        sessionID: 'ses_a',
        agent: 'plan',
      },
    ]);
    seen.add(WEBVIEW_ACTIONS.selectAgent.command);
    // The pill's list (SPEC-SUB-04, issue 301): a row runs the command with the subagent's session ID,
    // its only argument; "and N more" runs the Status Bar's Quick Pick of the sessions, with none.
    await host(
      init({
        session: {
          ...init().session,
          subagents: 3,
          runningAgents: {
            rows: [
              { id: 'ses_kid', agent: 'explore', task: 'Find it', status: 'working', level: 1 },
            ],
            more: 2,
          },
        },
        messages: [],
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: /^3 agents/ }));
    posted = [];
    fireEvent.click(screen.getByRole('option', { name: /explore/ }));
    expect(posted).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.openAgent.command,
        sessionID: 'ses_a',
        child: 'ses_kid',
      },
    ]);
    seen.add(WEBVIEW_ACTIONS.openAgent.command);
    fireEvent.click(screen.getByRole('button', { name: /^3 agents/ }));
    posted = [];
    fireEvent.click(screen.getByRole('option', { name: /2 more/ }));
    expect(posted).toEqual([
      { type: 'command', command: WEBVIEW_ACTIONS.showSessions.command, sessionID: 'ses_a' },
    ]);
    seen.add(WEBVIEW_ACTIONS.showSessions.command);
    // File links (SPEC-CHAT-12) are links, not buttons: each runs the command with its path, its
    // only argument, as the text has it.
    await host(
      init({
        messages: [
          {
            id: 'msg_f',
            role: 'assistant',
            parts: [
              { kind: 'text', text: 'See src/app.ts:4.', state: 'done' },
              { ...(MESSAGES[1]?.parts?.[2] as ViewTool), id: 'call_f', file: 'src/app.ts' },
            ],
          },
        ],
      }),
    );
    await host({
      type: 'paths',
      protocol: PROTOCOL,
      messageID: 'msg_f',
      paths: ['src/app.ts:4', 'src/app.ts'],
    });
    for (const [name, path] of [
      ['src/app.ts:4', 'src/app.ts:4'],
      ['Open src/app.ts', 'src/app.ts'],
    ] as const) {
      posted = [];
      fireEvent.click(screen.getByRole('link', { name }));
      expect(posted).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.openFile.command, sessionID: 'ses_a', path },
      ]);
    }
    seen.add(WEBVIEW_ACTIONS.openFile.command);
    // The context chips (SPEC-CHAT-09): the remove button of a chip.
    await host({
      type: 'addContext',
      protocol: PROTOCOL,
      items: [{ kind: 'file', uri: 'file:///work/a.ts', label: 'a.ts' }],
    });
    check();
    // The changed files under an answer (issue 228): a row opens (Toggle Block), its diff switches
    // to the whole file (Switch Between Whole File and Compact Diff), 51 rows show all.
    await host(
      init({
        messages: [
          {
            id: 'msg_c',
            role: 'assistant',
            parts: [{ kind: 'text', text: 'Done.', state: 'done' }],
            changes: {
              turn: 'msg_u',
              state: 'ready',
              files: Array.from({ length: 51 }, (_, index) => ({
                path: `src/f${String(index)}.ts`,
                kind: 'modified' as const,
                added: 1,
                removed: 1,
                state: 'unreviewed' as const,
              })),
            },
          },
        ],
      }),
    );
    posted = [];
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'toggleBlock',
      block: 'msg_c/change/src/f0.ts',
    });
    const query = posted.find((each) => (each as { type?: string }).type === 'diffQuery') as
      { seq: number; turn: string; path: string; view: 'compact' } | undefined;
    expect(query).toMatchObject({ turn: 'msg_u', path: 'src/f0.ts', view: 'compact' });
    await host({
      type: 'diff',
      protocol: PROTOCOL,
      seq: query?.seq ?? 0,
      turn: 'msg_u',
      path: 'src/f0.ts',
      view: 'compact',
      patch: '@@ -1 +1 @@\n-a\n+b\n',
    });
    expect(root.querySelector('[data-oc-id="chat.diff-whole-toggle"]')).not.toBeNull();
    check();
    // The session's changes panel (SPEC-CHG-02 per session, issue 254): "Changes (n)" in the
    // header, the answer's "Show in Changes" past 1,000 files, and in the panel a group's button,
    // its Open all, the page buttons of a turn of 2,001 files and "Load earlier messages".
    const panelFiles = (count: number, from = 0) =>
      Array.from({ length: count }, (_, index) => ({
        path: `src/p${String(from + index)}.ts`,
        kind: 'modified' as const,
        added: 1,
        removed: 1,
        state: 'unreviewed' as const,
      }));
    await host(
      init({
        session: { ...init().session, changes: 2001 },
        messages: [
          {
            id: 'msg_p',
            role: 'assistant',
            parts: [{ kind: 'text', text: 'Done.', state: 'done' }],
            changes: { turn: 'msg_pu', state: 'ready', files: panelFiles(1), moreChanges: 2000 },
          },
        ],
      }),
    );
    await host({ type: 'run', protocol: PROTOCOL, action: 'showChanges' });
    const panelQuery = posted.findLast(
      (each) => (each as { type?: string }).type === 'changesQuery',
    ) as { seq: number } | undefined;
    expect(panelQuery).toBeDefined();
    await host({
      type: 'sessionChanges',
      protocol: PROTOCOL,
      seq: panelQuery?.seq ?? 0,
      groups: [
        {
          turn: 'msg_pu',
          messageID: 'msg_pu',
          title: 'Rename everything',
          at: 1_700_000_000_000,
          files: 2001,
          reviewed: 0,
          rows: {
            page: 1,
            changes: {
              turn: 'msg_pu',
              state: 'ready',
              files: panelFiles(1, 1000),
              moreChanges: 1000,
            },
            cut: 1,
          },
        },
      ],
      history: { older: true, loadingOlder: false },
    });
    for (const element of [
      'chat.changes-button',
      'chat.changes-panel-link',
      'chat.changes-group-toggle',
      'chat.changes-group-open-all',
      'chat.changes-group-page',
      'chat.changes-group-show-all',
      'chat.changes-load-earlier',
    ]) {
      expect(root.querySelector(`[data-oc-id="${element}"]`), element).not.toBeNull();
    }
    check();
    // A subagent's chat editor (SPEC-SUB-06, issue 299): the parent link in the header.
    await host(
      init({ session: { ...init().session, parent: { agent: 'explore', chain: ['Main'] } } }),
    );
    check();
    // The warning of saved edit approvals in "per change" (SPEC-PERM-06, issue 360): Show, Remove.
    await host(
      init({
        session: {
          ...init().session,
          review: 'perChange',
          savedEdits: { state: 'found', count: 2 },
        },
      }),
    );
    check();
    // The todo line (SPEC-CHAT-13, issue 392): its button opens the list.
    await host(
      init({
        session: {
          ...init().session,
          todo: {
            message: 'msg_todo',
            call: 'call_todo',
            items: [{ content: 'Fix', status: 'in_progress' }],
            total: 1,
            counts: { pending: 0, in_progress: 1, completed: 0, cancelled: 0 },
            current: 'Fix',
          },
        },
      }),
    );
    check();
    await host(init({ session: { ...init().session, presence: 'deleted' } }));
    check();
    expect([...seen].sort()).toEqual(actions.map((action) => action.command).sort());
  });

  it('applies patches: changed messages, the order, the header (SPEC-API-10)', async () => {
    await run();
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, title: 'Renamed', statusText: 'Idle' },
      messages: [
        {
          id: 'msg_3',
          role: 'assistant',
          parts: [{ kind: 'text', text: 'Next', state: 'streaming' }],
          streaming: true,
        },
      ],
      order: ['msg_1', 'msg_2', 'msg_3'],
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Renamed' })).toBeTruthy();
    expect(screen.getAllByRole('article')).toHaveLength(3);
    expect(screen.getByText('Next')).toBeTruthy();
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      messages: [
        {
          id: 'msg_3',
          role: 'assistant',
          parts: [{ kind: 'text', text: 'Next step', state: 'done' }],
        },
      ],
    });
    expect(screen.getByText('Next step')).toBeTruthy();
    await host({ type: 'patch', protocol: PROTOCOL, order: ['msg_3'] });
    expect(screen.getAllByRole('article')).toHaveLength(1);
  });

  it('ignores messages of another protocol', async () => {
    await run();
    await host({ ...init(), protocol: PROTOCOL + 1, session: { ...init().session, title: 'X' } });
    expect(screen.getByRole('heading', { level: 1, name: 'Fix the build' })).toBeTruthy();
  });

  it('#43: drops the view of a protocol 1 host, whose busy meant the tree: no Queue for an idle session', async () => {
    // A VSIX of the same version installed without a reload: the old host code still runs, the
    // new webview code loads. While only a subagent works, that host sends the idle parent as busy.
    await run(init({ messages: [], session: { ...init().session, status: 'idle', subagents: 1 } }));
    await host({
      type: 'patch',
      protocol: 1,
      session: { ...init().session, status: 'idle', statusText: 'Idle', busy: true },
    });
    // Only the subagent works: Send and, at the right end, Stop (#219); the dropped patch made no Queue.
    expect(screen.queryByRole('button', { name: 'Queue' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Stop' })).toHaveLength(1);
    // The pill of the input bar says it (issue 301), the activity row has nothing to add.
    expect(root.querySelector('[data-oc-id="chat.activity"]')).toBeNull();
    expect(root.querySelector('[data-oc-id="chat.agents-text"]')?.textContent).toBe('1 agent');
  });

  it('SPEC-SES-02: the header has a `...` button that runs the session actions command; the activity row says "Compacting..."', async () => {
    await run(init({ messages: [] }));
    const button = screen.getByRole('button', { name: 'Session actions' });
    expect(button.getAttribute('data-oc-id')).toBe('chat.session-actions');
    expect(button.getAttribute('title')).toBe('Session actions');
    // The icon is decoration: the name comes from the label.
    expect(button.textContent).toBe('');
    expect(button.closest('[data-oc-id="chat.header-line"]')).not.toBeNull();
    posted = [];
    fireEvent.click(button);
    expect(posted).toEqual([
      { type: 'command', command: WEBVIEW_ACTIONS.sessionActions.command, sessionID: 'ses_a' },
    ]);
    // Working on something else: the usual text.
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, busy: true },
    });
    expect(root.querySelector('[data-oc-id="chat.activity-text"]')?.textContent).toBe(
      'OpenCode is answering',
    );
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, busy: true, compacting: true },
    });
    expect(root.querySelector('[data-oc-id="chat.activity-text"]')?.textContent).toBe(
      'Compacting...',
    );
    // 0: a session that is not known yet has no actions.
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, presence: 'loading' },
    });
    expect(screen.queryByRole('button', { name: 'Session actions' })).toBeNull();
  });

  it('SPEC-SES-02, protocol 3: a host that sends no string for the session actions and Compacting gets no button, the usual activity text and no announcement', async () => {
    const { sessionActions, compacting, compacted, notCompacted, ...old } = strings(undefined);
    expect(
      [sessionActions, compacting, compacted, notCompacted].every((text) => text !== undefined),
    ).toBe(true);
    await run(init({ messages: [], strings: old }));
    expect(screen.queryByRole('button', { name: 'Session actions' })).toBeNull();
    expect(root.querySelector('[data-oc-id="chat.session-actions"]')).toBeNull();
    // A view of an older host has no `compacting` and no `compaction`: it works as before.
    await host({ type: 'patch', protocol: PROTOCOL, session: { ...init().session, busy: true } });
    expect(root.querySelector('[data-oc-id="chat.activity-text"]')?.textContent).toBe(
      'OpenCode is answering',
    );
    // Without its strings, a newer host's fields change nothing: no text, no announcement.
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, busy: true, compacting: true },
    });
    expect(root.querySelector('[data-oc-id="chat.activity-text"]')?.textContent).toBe(
      'OpenCode is answering',
    );
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, compaction: 'ended' },
    });
    expect(root.querySelector('[data-oc-id="chat.announcement"]')).toBeNull();
  });

  it('shows the connection state when not connected, and "This session was deleted." with Close', async () => {
    await run(
      init({
        connection: { state: 'connecting', text: 'OpenCode connecting', retry: false },
        messages: [],
      }),
    );
    // The header says so; the input box says the draft stays (SPEC-CHAT-05).
    expect(screen.getAllByRole('status').map((element) => element.textContent)).toEqual([
      'OpenCode connecting',
      'Not connected to OpenCode. Your message is kept.',
    ]);
    // The `...` of the header and the `+` of the chips (#168), icons named by their labels, and Send.
    expect(screen.getAllByRole('button').map((element) => element.textContent)).toEqual([
      '',
      '',
      'Send',
    ]);
    expect(screen.getAllByRole('button')[0]?.getAttribute('aria-label')).toBe('Session actions');
    expect(screen.getAllByRole('button')[1]?.getAttribute('aria-label')).toBe('Add Context...');
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, presence: 'deleted' },
    });
    // A deleted session has no actions any more.
    expect(screen.queryByRole('button', { name: 'Session actions' })).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('This session was deleted.');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('log')).toBeNull();
  });

  it('shows "Interrupted when OpenCode stopped." with Continue, once per click, inert while not connected (SPEC-INST-07)', async () => {
    await run(
      init({
        session: { ...init().session, status: 'interrupted', continuable: true },
        messages: [],
      }),
    );
    const note = screen.getByRole('note');
    expect(note.getAttribute('data-oc-id')).toBe('chat.interrupted-notice');
    expect(note.textContent).toContain('Interrupted when OpenCode stopped.');
    const button = within(note).getByRole('button', { name: 'Continue' });
    posted = [];
    fireEvent.click(button);
    fireEvent.click(button);
    // A second click before the result sends nothing.
    expect(posted).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.continueInterrupted.command,
        sessionID: 'ses_a',
      },
    ]);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    // Continue has its own result: the result of another action leaves the button inert.
    await host({ type: 'result', protocol: PROTOCOL, action: 'retry', ok: true });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    await host({ type: 'result', protocol: PROTOCOL, action: 'continue', ok: true });
    expect(button.getAttribute('aria-disabled')).toBeNull();
    // Not connected: the button stays, inert.
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      connection: { state: 'connecting', text: 'OpenCode connecting', retry: false },
    });
    posted = [];
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(posted).toEqual([]);
    // Working again (any new message clears the flag): the notice goes.
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      connection: { state: 'connected', text: '', retry: false },
      session: { ...init().session, status: 'working' },
    });
    expect(screen.queryByRole('note')).toBeNull();
    // A subagent: the notice without Continue; its main session continues it.
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, status: 'interrupted' },
    });
    expect(screen.getByRole('note').textContent).toContain('Interrupted when OpenCode stopped.');
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    // Other statuses and a deleted session show none.
    for (const status of ['cancelled', 'error', 'idle'] as const) {
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...init().session, status } });
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    }
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, status: 'interrupted', continuable: true, presence: 'deleted' },
    });
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
  });

  describe('the revert (SPEC-CHG-07)', () => {
    const idle = { ...init().session, status: 'idle' as const, statusText: 'Idle' };
    /** User and answer messages, `n` turns: msg_u<i> and msg_a<i>, IDs in order. */
    const turns = (n: number): ViewMessage[] =>
      Array.from({ length: n }, (_, index): ViewMessage[] => {
        const at = String(index).padStart(4, '0');
        return [
          { id: `msg_${at}u`, role: 'user', text: `Question ${String(index + 1)}` },
          {
            id: `msg_${at}v`,
            role: 'assistant',
            parts: [{ kind: 'text', text: `Answer ${String(index + 1)}`, state: 'done' }],
          },
        ];
      }).flat();
    const reverts = () =>
      screen.queryAllByRole('button', { name: 'Revert to before this message' });

    it('has no revert button without messages (0), one per user message (1, n)', async () => {
      await run(init({ session: idle, messages: [] }));
      expect(reverts()).toHaveLength(0);
      await host(init({ session: idle, messages: turns(1) }));
      expect(reverts()).toHaveLength(1);
      await host(init({ session: idle, messages: turns(3) }));
      expect(reverts()).toHaveLength(3);
    });

    it('sends its message, one revert at a time until the result', async () => {
      await run(init({ session: idle, messages: turns(2) }));
      const [, second] = reverts();
      if (!second) throw new Error('no button');
      posted = [];
      fireEvent.click(second);
      fireEvent.click(second);
      expect(posted).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.revert.command,
          sessionID: 'ses_a',
          message: 'msg_0001u',
        },
      ]);
      expect(second.getAttribute('aria-disabled')).toBe('true');
      await host({ type: 'result', protocol: PROTOCOL, action: 'revert', ok: true });
      expect(second.getAttribute('aria-disabled')).toBeNull();
    });

    it('is inert while the session or a subagent works, and says why (FR-CHG-20)', async () => {
      await run(init({ session: { ...idle, busy: true }, messages: turns(1) }));
      const [button] = reverts();
      expect(button?.getAttribute('aria-disabled')).toBe('true');
      expect(button?.getAttribute('title')).toBe('Stop the agent first to revert.');
      posted = [];
      if (button) fireEvent.click(button);
      expect(posted).toEqual([]);
      await host(init({ session: { ...idle, subagents: 1 }, messages: turns(1) }));
      expect(reverts()[0]?.getAttribute('aria-disabled')).toBe('true');
    });

    it('Revert and Undo revert are inert while a message waits for its result, and send nothing (SPEC-CHG-07, review 1 of issue 354, N1)', async () => {
      await run(
        init({ session: { ...idle, revert: { messageID: 'msg_0001u' } }, messages: turns(2) }),
      );
      fireEvent.input(screen.getByRole('textbox'), { target: { value: 'next' } });
      await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
      posted = [];
      const undo = screen.getByRole('button', { name: 'Undo revert' });
      expect(undo.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(undo);
      for (const button of reverts()) {
        expect(button.getAttribute('aria-disabled')).toBe('true');
        fireEvent.click(button);
      }
      expect(posted).toEqual([]);
      // The result came: they work again.
      await host({ type: 'result', protocol: PROTOCOL, action: 'send', ok: false, error: 'x' });
      expect(reverts()[0]?.getAttribute('aria-disabled')).toBeNull();
      expect(
        screen.getByRole('button', { name: 'Undo revert' }).getAttribute('aria-disabled'),
      ).toBeNull();
    });

    it('Retry and "Compact and retry" are inert on a reverted message, and send nothing (SPEC-CHG-07, SPEC-CHAT-16, review 2 of issue 354)', async () => {
      const [u0, a0, u1, a1] = turns(2);
      if (!u0 || !a0 || !u1 || !a1) throw new Error('no turns');
      const failed = (message: ViewMessage, cause: string): ViewMessage => ({
        ...message,
        error: { cause, message: 'x', type: 'provider.invalid-request', overflow: true },
      });
      const messages = [
        u0,
        failed(a0, 'Before the boundary'),
        u1,
        failed(a1, 'After the boundary'),
      ];
      await run(init({ session: { ...idle, revert: { messageID: 'msg_0001u' } }, messages }));
      const buttons = (cause: string) => {
        const block = within(screen.getByRole('group', { name: cause }));
        return [
          block.getByRole<HTMLButtonElement>('button', { name: 'Retry' }),
          block.getByRole<HTMLButtonElement>('button', { name: 'Compact and retry' }),
        ];
      };
      posted = [];
      for (const button of buttons('After the boundary')) {
        expect(button.disabled).toBe(true);
        fireEvent.click(button);
      }
      expect(posted).toEqual([]);
      // A message before the boundary is not reverted: both go.
      const [retry] = buttons('Before the boundary');
      expect(buttons('Before the boundary').map((button) => button.disabled)).toEqual([
        false,
        false,
      ]);
      if (retry) fireEvent.click(retry);
      expect(posted).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.retryMessage.command,
          sessionID: 'ses_a',
          message: 'msg_0000v',
        },
      ]);
      await host({ type: 'result', protocol: PROTOCOL, action: 'retry', ok: true });
      // Undo revert: the message is no longer reverted, and its buttons work again.
      await host(init({ session: idle, messages }));
      expect(buttons('After the boundary').map((button) => button.disabled)).toEqual([
        false,
        false,
      ]);
    });

    it('is inert while not connected, and sends nothing', async () => {
      await run(
        init({
          session: idle,
          connection: { state: 'connecting', text: 'x', retry: false },
          messages: turns(2),
        }),
      );
      posted = [];
      for (const button of reverts()) {
        expect(button.getAttribute('aria-disabled')).toBe('true');
        fireEvent.click(button);
      }
      expect(posted).toEqual([]);
      await host(init({ session: idle, messages: turns(2) }));
      expect(reverts()[0]?.getAttribute('aria-disabled')).toBeNull();
    });

    it('dims the messages from the boundary on, says so to screen readers, and shows the banner', async () => {
      await run(
        init({ session: { ...idle, revert: { messageID: 'msg_0001u' } }, messages: turns(3) }),
      );
      const states = [...root.querySelectorAll('article')].map((article) =>
        article.getAttribute('data-oc-state'),
      );
      expect(states).toEqual([null, 'complete', 'reverted', 'reverted', 'reverted', 'reverted']);
      expect(screen.getAllByRole('heading', { level: 2, name: 'You, reverted' })).toHaveLength(2);
      expect(screen.getAllByRole('heading', { level: 2, name: 'OpenCode, reverted' })).toHaveLength(
        2,
      );
      const banner = root.querySelector<HTMLElement>('[data-oc-id="chat.revert-notice"]');
      expect(banner?.getAttribute('role')).toBe('status');
      expect(banner?.textContent).toContain(
        'Reverted to before a message. The later messages are dimmed. Sending a message makes the revert final.',
      );
      posted = [];
      fireEvent.click(screen.getByRole('button', { name: 'Undo revert' }));
      fireEvent.click(screen.getByRole('button', { name: 'Undo revert' }));
      expect(posted).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.undoRevert.command, sessionID: 'ses_a' },
      ]);
    });

    it('says that held messages make it final; Undo revert is inert while a subagent works or not connected', async () => {
      const staged = { ...idle, revert: { messageID: 'msg_0000u' } };
      await run(
        init({
          session: { ...staged, held: true, queue: [{ id: 'msg_q1', text: 'next' }] },
          messages: turns(1),
        }),
      );
      expect(root.querySelector('[data-oc-id="chat.revert-text"]')?.textContent).toBe(
        'Reverted to before a message. The later messages are dimmed. Sending the held messages makes the revert final.',
      );
      await host(init({ session: { ...staged, subagents: 1 }, messages: turns(1) }));
      const undo = screen.getByRole('button', { name: 'Undo revert' });
      expect(undo.getAttribute('aria-disabled')).toBe('true');
      expect(undo.getAttribute('title')).toBe('Stop the agent first to revert.');
      await host(
        init({
          session: staged,
          connection: { state: 'connecting', text: 'x', retry: false },
          messages: turns(1),
        }),
      );
      posted = [];
      fireEvent.click(screen.getByRole('button', { name: 'Undo revert' }));
      expect(posted).toEqual([]);
    });

    it('dims the messages from the boundary on in 1000 messages (very large)', async () => {
      await run(
        init({ session: { ...idle, revert: { messageID: 'msg_0250u' } }, messages: turns(500) }),
      );
      // The history renders a window of it: each message in it is dimmed from the boundary on.
      const articles = [...root.querySelectorAll('article')];
      expect(articles.length).toBeGreaterThan(0);
      for (const article of articles) {
        const id = article.querySelector('h2')?.id.replace('oc-heading-', '') ?? '';
        expect(article.getAttribute('data-oc-state') === 'reverted', id).toBe(id >= 'msg_0250u');
      }
    });

    it('shows no banner and no buttons for a host without revert strings', async () => {
      const old = strings(undefined);
      delete old.revert;
      await run(
        init({
          strings: old,
          session: { ...idle, revert: { messageID: 'msg_0000u' } },
          messages: turns(1),
        }),
      );
      expect(reverts()).toHaveLength(0);
      expect(screen.queryByRole('button', { name: 'Undo revert' })).toBeNull();
      expect(root.querySelector('[data-oc-state="reverted"]')).toBeNull();
    });
  });

  it('shows restricted mode in its own state, apart from a failure, and still blocks Send (SPEC-INST-10)', async () => {
    await run(
      init({
        connection: { state: 'restricted', text: 'OpenCode in restricted mode', retry: false },
        messages: [],
      }),
    );
    const [header] = screen.getAllByRole('status');
    expect(header?.textContent).toBe('OpenCode in restricted mode');
    expect(header?.getAttribute('data-oc-id')).toBe('chat.connection');
    expect(header?.getAttribute('data-oc-state')).toBe('restricted');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    // The input box says the draft stays: nothing is sent while not connected.
    expect(screen.getAllByRole('status').map((element) => element.textContent)).toContain(
      'Not connected to OpenCode. Your message is kept.',
    );
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      connection: { state: 'error', text: 'OpenCode error', retry: true },
    });
    expect(screen.getAllByRole('status')[0]?.getAttribute('data-oc-state')).toBe('error');
  });

  it('focuses the input box on focusInput (SPEC-SES-02 AC-1)', async () => {
    await run();
    await host({ type: 'focusInput', protocol: PROTOCOL });
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  // #457: a chat editor that was hidden or new loads after the open; meanwhile the user may have
  // opened a Quick Pick or an input box, which VS Code closes when it loses the focus.
  it('takes no focus for focusInput while the page has none; once the focus comes, the input box gets it', async () => {
    pageFocused = false;
    await run();
    await host({ type: 'focusInput', protocol: PROTOCOL });
    expect(document.activeElement).toBe(document.body);
    // The Quick Pick closes and VS Code gives the focus back to the chat editor.
    pageFocused = true;
    await act(() => {
      window.dispatchEvent(new FocusEvent('focus'));
    });
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  it('drops a focusInput that waits for the focus when the user presses into the page', async () => {
    pageFocused = false;
    await run();
    await host({ type: 'focusInput', protocol: PROTOCOL });
    fireEvent.pointerDown(screen.getByRole('log'));
    pageFocused = true;
    await act(() => {
      window.dispatchEvent(new FocusEvent('focus'));
    });
    expect(document.activeElement).not.toBe(screen.getByRole('textbox'));
  });

  it('takes no focus for focusNext while the page has none; the focus coming applies it', async () => {
    pageFocused = false;
    await run();
    // No card waits: the first "card" is the input box (an open from the Status Bar list).
    await host({ type: 'run', protocol: PROTOCOL, action: 'focusNext', first: true });
    expect(document.activeElement).toBe(document.body);
    pageFocused = true;
    await act(() => {
      window.dispatchEvent(new FocusEvent('focus'));
    });
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  it('focuses once per focusInput, not again when the input box is rendered anew', async () => {
    await run();
    await host({ type: 'focusInput', protocol: PROTOCOL });
    screen.getByRole('log').focus();
    // The input box goes (deleted) and comes back (a new snapshot has the session again).
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, presence: 'deleted' },
    });
    await host({ type: 'patch', protocol: PROTOCOL, session: init().session });
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(document.activeElement).not.toBe(screen.getByRole('textbox'));
    await host({ type: 'focusInput', protocol: PROTOCOL });
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  it('moves the focus to Close when the deleted notice replaces the focused input box', async () => {
    await run();
    screen.getByRole('textbox').focus();
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, presence: 'deleted' },
    });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
  });

  it('moves the focus to Close when the deleted notice replaces the focused Stop of the toolbar (#219)', async () => {
    await run(init({ session: { ...init().session, subagents: 1 } }));
    screen.getByRole('button', { name: 'Stop' }).focus();
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, presence: 'deleted' },
    });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
  });

  it('leaves the focus alone when the input box did not have it', async () => {
    await run();
    screen.getByRole('log').focus();
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, presence: 'deleted' },
    });
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Close' }));
  });

  it('follows the theme the host sends (SPEC-CHAT-17)', async () => {
    await run();
    expect(document.body.dataset.theme).toBe('dark');
    await host({ type: 'theme', protocol: PROTOCOL, theme: 'highContrastLight' });
    expect(document.body.dataset.theme).toBe('highContrastLight');
  });

  it('never navigates on a link: http(s) goes to the host, other schemes stay inert (SPEC-CHAT-11)', async () => {
    await run();
    const links = ['https://opencode.ai/', 'command:opencode.auth.login'].map((href) => {
      const link = document.createElement('a');
      link.href = href;
      link.textContent = href;
      screen.getByRole('log').append(link);
      return link;
    });
    posted = [];
    for (const link of links) {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    // The host checks the scheme (checks.ts) and opens only the first.
    expect(posted).toEqual([
      { type: 'openLink', url: 'https://opencode.ai/' },
      { type: 'openLink', url: 'command:opencode.auth.login' },
    ]);
  });

  describe('view state (SPEC-CHAT-01, SPEC-CHAT-06)', () => {
    it('saves the session ID at once on init, so the serializer can restore the editor', async () => {
      await run();
      expect(saved).toEqual([
        { protocol: PROTOCOL, sessionID: 'ses_a', draft: '', contextItems: [] },
      ]);
      expect(posted.at(-1)).toEqual({ type: 'stateSaved', state: saved[0] });
    });

    it('keeps the draft with setState on every change, and tells the host 300 ms after the last one and on hide', async () => {
      await run();
      saved = [];
      const reports = () =>
        posted.filter((message) => (message as { type?: string }).type === 'stateSaved');
      posted = [];
      const textbox = screen.getByRole('textbox');
      fireEvent.input(textbox, { target: { value: 'half' } });
      expect(saved).toMatchObject([{ sessionID: 'ses_a', draft: 'half' }]);
      vi.advanceTimersByTime(SAVE_DELAY_MS - 1);
      fireEvent.input(textbox, { target: { value: 'half a thought' } });
      expect(saved.at(-1)).toMatchObject({ draft: 'half a thought' });
      vi.advanceTimersByTime(SAVE_DELAY_MS - 1);
      expect(reports()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(reports()).toMatchObject([{ state: { draft: 'half a thought' } }]);
      fireEvent.input(textbox, { target: { value: 'more' } });
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      expect(reports().at(-1)).toMatchObject({ state: { draft: 'more' } });
      vi.advanceTimersByTime(SAVE_DELAY_MS);
      expect(reports()).toHaveLength(2);
    });

    it('restores the draft after a reload or a hide (SPEC-CHAT-06 AC-1)', async () => {
      restored = { protocol: PROTOCOL, sessionID: 'ses_a', draft: 'kept', contextItems: [] };
      await run();
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('kept');
    });

    it('appends a draft handed over from a merged chat editor and keeps it at once', async () => {
      restored = { protocol: PROTOCOL, sessionID: 'ses_a', draft: 'mine', contextItems: [] };
      await run();
      saved = [];
      await host({ type: 'addDraft', protocol: PROTOCOL, text: 'from the other tab' });
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
        'mine\n\nfrom the other tab',
      );
      expect(saved).toMatchObject([{ draft: 'mine\n\nfrom the other tab' }]);
    });

    it('keeps only the draft of a state of another protocol', () => {
      const anchor = { messageID: 'msg_1', offset: 3 };
      expect(
        restoredState({
          protocol: PROTOCOL,
          sessionID: 's',
          draft: 'a',
          contextItems: [],
          scrollAnchor: anchor,
        }),
      ).toEqual({ draft: 'a', contextItems: [], scrollAnchor: anchor });
      expect(
        restoredState({
          protocol: 0,
          sessionID: 's',
          draft: 'a',
          contextItems: [1],
          scrollAnchor: anchor,
        }),
      ).toEqual({ draft: 'a' });
      expect(restoredState('junk')).toEqual({});
    });
  });

  describe('send, stop and retry (SPEC-CHAT-05, -06, -07, -16, SPEC-SES-06)', () => {
    const sendRun: HostMessage = { type: 'run', protocol: PROTOCOL, action: 'send' };
    const typed = (text: string) =>
      fireEvent.input(screen.getByRole('textbox'), { target: { value: text } });
    const sent = () => posted.filter((message) => (message as { type?: string }).type === 'send');
    const keydown = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      let reached = false;
      const listener = () => {
        reached = true;
      };
      window.addEventListener('keydown', listener);
      screen.getByRole('textbox').dispatchEvent(event);
      window.removeEventListener('keydown', listener);
      return { prevented: event.defaultPrevented, reached };
    };

    it('Enter inserts no newline and reaches VS Code (its keybinding sends); Shift+Enter inserts one', async () => {
      await run();
      posted = [];
      expect(keydown({ key: 'Enter' })).toEqual({ prevented: true, reached: true });
      expect(keydown({ key: 'Enter', shiftKey: true })).toEqual({
        prevented: false,
        reached: true,
      });
      // An IME picks a candidate with Enter: not a send.
      expect(keydown({ key: 'Enter', isComposing: true })).toEqual({
        prevented: false,
        reached: false,
      });
      expect(keydown({ key: 'Escape' })).toEqual({ prevented: false, reached: true });
      // Escape drops the composition: it does not stop the session either.
      expect(keydown({ key: 'Escape', isComposing: true })).toEqual({
        prevented: false,
        reached: false,
      });
      // The keydown alone posts nothing: VS Code runs opencode.chat.send, which comes back as `run`.
      expect(posted).toEqual([]);
    });

    it('posts the draft on `run send`, and clears it only after the host says it was sent', async () => {
      await run();
      typed('Fix the tests');
      posted = [];
      await host(sendRun);
      expect(sent()).toEqual([{ type: 'send', sessionID: 'ses_a', text: 'Fix the tests' }]);
      // A second Enter while the first is on its way sends nothing.
      await host(sendRun);
      expect(sent()).toHaveLength(1);
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('Fix the tests');
      saved = [];
      await host({ type: 'result', protocol: PROTOCOL, action: 'send', ok: true });
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
      expect(saved.at(-1)).toMatchObject({ draft: '' });
    });

    it('keeps the draft and says why when the send failed', async () => {
      await run();
      typed('Fix the tests');
      await host(sendRun);
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: false,
        error: 'The message was not sent. OpenCode reported: busy',
      });
      expect(screen.getByRole('alert').textContent).toBe(
        'The message was not sent. OpenCode reported: busy',
      );
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('Fix the tests');
      // The next send that works clears the error.
      posted = [];
      await host(sendRun);
      expect(sent()).toHaveLength(1);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps text typed after the sent text, and a changed draft, when the send worked', async () => {
      await run();
      typed('first');
      await host(sendRun);
      typed('first\nand more');
      await host({ type: 'result', protocol: PROTOCOL, action: 'send', ok: true, text: 'first' });
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('and more');
      await host(sendRun);
      typed('changed');
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: true,
        text: 'and more',
      });
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('changed');
    });

    it('clears the sent text when the result comes after a hide or reload (SPEC-CHAT-06)', async () => {
      await run();
      typed('hello');
      await host(sendRun);
      expect(sent()).toEqual([{ type: 'send', sessionID: 'ses_a', text: 'hello' }]);
      // Hidden before the result: the webview starts again from its saved state; the host kept the
      // result and posts it after the next init.
      stop?.();
      restored = saved.at(-1);
      await run();
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('hello');
      await host({ type: 'result', protocol: PROTOCOL, action: 'send', ok: true, text: 'hello' });
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
    });

    // SPEC-API-05 AC-1
    it.each([
      ['no text', ''],
      ['1 character', 'x'],
      ['3 lines', 'one\ntwo\n  three'],
      ['the longest text the page takes', 'y'.repeat(MAX_PROMPT_LENGTH)],
    ])(
      'text typed while connected (%s) is still in the input box after a disconnect and the resync',
      async (_name, text) => {
        await run();
        typed(text);
        const box = () => screen.getByRole<HTMLTextAreaElement>('textbox');
        expect(box().value).toBe(text);
        for (let round = 0; round < 2; round++) {
          await host({
            type: 'patch',
            protocol: PROTOCOL,
            connection: { state: 'disconnected', text: 'OpenCode disconnected', retry: true },
          });
          expect(box().value).toBe(text);
          // The resync: the history and the status as they are now, then connected again.
          await host({
            type: 'patch',
            protocol: PROTOCOL,
            session: { ...init().session, status: 'idle', statusText: 'Idle', icon: 'check' },
            messages: [
              {
                id: 'msg_3',
                role: 'assistant',
                parts: [{ kind: 'text', text: 'Final answer', state: 'done' }],
              },
            ],
            order: ['msg_1', 'msg_2', 'msg_3'],
          });
          await host({
            type: 'patch',
            protocol: PROTOCOL,
            connection: { state: 'connected', text: '', retry: false },
          });
          expect(screen.getByText('Final answer')).toBeTruthy();
          expect(box().value).toBe(text);
        }
        // Nothing was sent by the resync, and the draft is sent whole afterwards.
        expect(sent()).toEqual([]);
        if (text.trim() !== '') {
          await host(sendRun);
          expect(sent()).toEqual([{ type: 'send', sessionID: 'ses_a', text }]);
        }
      },
    );

    it('blocks Send with a hint while not connected and keeps the draft', async () => {
      await run(
        init({ connection: { state: 'disconnected', text: 'OpenCode disconnected', retry: true } }),
      );
      typed('later');
      posted = [];
      await host(sendRun);
      expect(sent()).toEqual([]);
      expect(screen.getByText('Not connected to OpenCode. Your message is kept.')).toBeTruthy();
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('later');
      // Connected again: the hint goes and the same draft is sent.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        connection: { state: 'connected', text: '', retry: false },
      });
      expect(screen.queryByText('Not connected to OpenCode. Your message is kept.')).toBeNull();
      await host(sendRun);
      expect(sent()).toEqual([{ type: 'send', sessionID: 'ses_a', text: 'later' }]);
    });

    it('sends neither an empty nor a too long draft, and says when it is too long', async () => {
      await run();
      typed('  \n ');
      posted = [];
      await host(sendRun);
      typed('x'.repeat(MAX_PROMPT_LENGTH + 1));
      await host(sendRun);
      expect(sent()).toEqual([]);
      expect(
        screen.getByText(/The message is too long: 262,144 characters at most\./),
      ).toBeTruthy();
    });

    // SPEC-CFG-09 AC-1
    it('shows the provider hint with its two buttons, and Send stays (SPEC-CFG-09)', async () => {
      await run(
        init({ connection: { state: 'connected', text: '', retry: false, noProvider: true } }),
      );
      expect(screen.getByRole('note').textContent).toContain(
        'No model provider is set up in OpenCode.',
      );
      expect(screen.getByRole('button', { name: 'How to set one up' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Log in' })).toBeTruthy();
      typed('hi');
      posted = [];
      await host(sendRun);
      expect(sent()).toHaveLength(1);
    });

    it('turns Send into Stop while the session itself works, and back (SPEC-CHAT-07)', async () => {
      await run();
      expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, busy: true, subagents: 1 },
      });
      expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
      // One Stop: the activity row offers none while the session itself works.
      expect(screen.getAllByRole('button', { name: 'Stop' })).toHaveLength(1);
      posted = [];
      fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
      expect(posted).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.cancel.command, sessionID: 'ses_a' },
      ]);
      // Enter while it works sends the draft: the host queues it (SPEC-CHAT-05).
      typed('next');
      posted = [];
      await host(sendRun);
      expect(sent()).toEqual([{ type: 'send', sessionID: 'ses_a', text: 'next' }]);
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: true,
        text: 'next',
        queued: true,
      });
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, statusText: 'Cancelled' },
      });
      expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    });

    it('SPEC-CHAT-05, -07: while only subagents work, Send stays and Stop is in the input toolbar, not in the activity row (#219)', async () => {
      await run(init({ messages: [] }));
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, status: 'done', subagents: 2 },
      });
      // The pill of the input bar says it (issue 301); the activity row has nothing to add.
      expect(root.querySelector('[data-oc-id="chat.activity"]')).toBeNull();
      expect(root.querySelector('[data-oc-id="chat.agents-text"]')?.textContent).toBe('2 agents');
      const stop = screen.getByRole('button', { name: 'Stop' });
      expect(stop.getAttribute('data-oc-id')).toBe('chat.stop');
      expect(stop.closest('[data-oc-id="chat.input-toolbar"]')).not.toBeNull();
      expect(screen.getAllByRole('button', { name: 'Stop' })).toHaveLength(1);
      posted = [];
      fireEvent.click(stop);
      expect(posted).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.cancel.command, sessionID: 'ses_a' },
      ]);
      // Send goes to the idle parent; OpenCode starts a turn and the subagents run on.
      typed('meanwhile');
      posted = [];
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await host(sendRun);
      expect(sent()).toEqual([{ type: 'send', sessionID: 'ses_a', text: 'meanwhile' }]);
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, status: 'done', subagents: 1 },
      });
      expect(root.querySelector('[data-oc-id="chat.agents-text"]')?.textContent).toBe('1 agent');
    });

    it('SPEC-CHAT-07: a Stop under way says "Stopping...", does nothing, and is announced once', async () => {
      await run(init({ messages: [] }));
      const working = { ...init().session, busy: true as const };
      await host({ type: 'patch', protocol: PROTOCOL, session: working });
      const stop = screen.getByRole('button', { name: 'Stop' });
      expect(stop.getAttribute('aria-disabled')).toBeNull();
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...working, stopping: true, statusText: 'Still working' },
      });
      const stopping = screen.getByRole('button', { name: 'Stopping...' });
      // The same element: the focus stays on it.
      expect(stopping).toBe(stop);
      expect(stopping.getAttribute('data-oc-state')).toBe('stopping');
      expect(stopping.getAttribute('aria-disabled')).toBe('true');
      posted = [];
      fireEvent.click(stopping);
      expect(posted).toEqual([]);
      const said = () => root.querySelector('[data-oc-id="chat.announcement"]');
      expect(said()?.textContent).toBe('Stopping...');
      const announcement = said();
      // A second patch while it stops says nothing new: the announcement is not added again.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...working, stopping: true, statusText: 'Still' },
      });
      expect(said()).toBe(announcement);
      // The parent stopped; a subagent still ends its interrupt: Send, and Stopping... still at the right end.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, status: 'cancelled', subagents: 1, stopping: true },
      });
      // Queue turns into Send; Stop stays the same element, in place (#219).
      expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Stopping...' })).toBe(stop);
      expect(stop.getAttribute('data-oc-id')).toBe('chat.stop');
      expect(stop.getAttribute('aria-disabled')).toBe('true');
      expect(said()?.textContent).toBe('The answer was stopped');
      // For a moment nothing works; then a cancelled subagent's result starts a parent turn that
      // the watch stops. The host's flag holds throughout: no Stop flickers, nothing said twice.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, status: 'cancelled', stopping: true },
      });
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...working, stopping: true } });
      expect(screen.getByRole('button', { name: 'Stopping...' })).toBe(stop);
      expect(said()?.textContent).toBe('OpenCode is answering');
      // A failed Stop, or the end of the re-check, ends it: Stop works again.
      await host({ type: 'patch', protocol: PROTOCOL, session: working });
      expect(screen.getByRole('button', { name: 'Stop' }).getAttribute('aria-disabled')).toBeNull();
      // A new Stop is announced again.
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...working, stopping: true } });
      expect(said()?.textContent).toBe('Stopping...');
    });

    it('SPEC-SES-02, SPEC-PLAT-03: a compaction says "Compacting..." when it starts and "Compacted." or "Not compacted." when it ends, whoever started it', async () => {
      await run(init({ messages: [] }));
      const said = () => root.querySelector('[data-oc-id="chat.announcement"]')?.textContent;
      const idle = init().session;
      // Nothing for the state the editor opened with.
      expect(said()).toBeUndefined();
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...idle, compacting: true } });
      expect(said()).toBe('Compacting...');
      const announcement = root.querySelector('[data-oc-id="chat.announcement"]');
      // The same state again: nothing new.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...idle, compacting: true, statusText: 'Still' },
      });
      expect(root.querySelector('[data-oc-id="chat.announcement"]')).toBe(announcement);
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...idle, compaction: 'ended' } });
      expect(said()).toBe('Compacted.');
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...idle, compacting: true } });
      expect(said()).toBe('Compacting...');
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...idle, compaction: 'failed' } });
      expect(said()).toBe('Not compacted.');
      // A compaction that ended without an event (the execution ended): not said as a success.
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...idle, compacting: true } });
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...idle } });
      expect(said()).toBe('Not compacted.');
    });

    it('SPEC-SES-02: an editor that opens while a compaction runs says nothing, and the end of it is said', async () => {
      await run(
        init({ messages: [], session: { ...init().session, busy: true, compacting: true } }),
      );
      const said = () => root.querySelector('[data-oc-id="chat.announcement"]')?.textContent;
      expect(said()).toBeUndefined();
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, compaction: 'ended' },
      });
      expect(said()).toBe('Compacted.');
    });

    it('SPEC-PLAT-03, SPEC-CHAT-07: "Stopping..." and the end of the answer in one patch are both said', async () => {
      await run(init({ messages: [] }));
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: {
          ...init().session,
          status: 'cancelled',
          statusText: 'Cancelled',
          stopping: true,
        },
      });
      expect(root.querySelector('[data-oc-id="chat.announcement"]')?.textContent).toBe(
        'Stopping... The answer was stopped',
      );
    });

    it('SPEC-CHAT-07, SPEC-PERM-02: every Stop and every answer does nothing while not connected', async () => {
      await run(
        init({
          messages: [],
          session: {
            ...init().session,
            busy: true,
            pending: [
              { id: 'per_1', kind: 'permission', text: 'read .env', action: 'read' },
              { id: 'que_1', kind: 'question', text: 'Which file?' },
            ],
          },
          connection: { state: 'disconnected', text: 'Disconnected', retry: true },
        }),
      );
      const stops = screen.getAllByRole('button', { name: 'Stop' });
      expect(stops).toHaveLength(1);
      const card = screen.getByRole('group', { name: 'Permission needed: read .env' });
      const form = screen.getByRole('group', { name: 'Question waiting: Which file?' });
      const answers = [
        ...within(card).getAllByRole('button'),
        ...within(form).getAllByRole('button'),
      ];
      expect(answers.map((button) => button.textContent)).toEqual([
        'Allow once',
        'Deny...',
        'Submit',
        'Dismiss...',
      ]);
      posted = [];
      for (const button of [...stops, ...answers]) {
        expect(button.getAttribute('aria-disabled')).toBe('true');
        fireEvent.click(button);
      }
      expect(posted).toEqual([]);
      // Deny... and Dismiss... open no step either (#135).
      expect(document.querySelector('[data-step]')).toBeNull();
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        connection: { state: 'connected', text: '', retry: false },
      });
      for (const stop of screen.getAllByRole('button', { name: 'Stop' })) {
        expect(stop.getAttribute('aria-disabled')).toBeNull();
      }
    });

    it('Send keeps the focus when it turns into Queue and back, and takes it when Stop goes (#219)', async () => {
      await run(init({ messages: [] }));
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, busy: true },
      });
      const stop = screen.getByRole('button', { name: 'Stop' });
      stop.focus();
      await host({ type: 'patch', protocol: PROTOCOL, session: init().session });
      expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Send' }));
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, subagents: 1 },
      });
      screen.getByRole('button', { name: 'Stop' }).focus();
      await host({ type: 'patch', protocol: PROTOCOL, session: init().session });
      expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Send' }));
      // Send is Queue while the session works, the same element: the focus stays on it.
      const send = screen.getByRole('button', { name: 'Send' });
      send.focus();
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, busy: true },
      });
      expect(screen.getByRole('button', { name: 'Queue' })).toBe(send);
      expect(document.activeElement).toBe(send);
    });

    it("shows the error block with the cause, OpenCode's message and Retry (SPEC-CHAT-16 AC-1)", async () => {
      const failed: ViewMessage = {
        id: 'msg_9',
        role: 'assistant',
        parts: [],
        error: {
          cause: 'Authentication with the provider failed',
          message: 'Invalid API key',
          type: 'provider.auth',
        },
      };
      await run(init({ messages: [...MESSAGES, failed] }));
      const block = screen.getByRole('group', { name: 'Authentication with the provider failed' });
      expect(within(block).getByText('OpenCode reported: Invalid API key')).toBeTruthy();
      expect(within(block).queryByRole('button', { name: 'Compact and retry' })).toBeNull();
      posted = [];
      fireEvent.click(within(block).getByRole('button', { name: 'Retry' }));
      expect(posted).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.retryMessage.command,
          sessionID: 'ses_a',
          message: 'msg_9',
        },
      ]);
      // While the session works, Retry waits.
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...init().session, busy: true } });
      expect(within(block).queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('Retry waits for its result: a second click sends nothing, and no Send goes meanwhile', async () => {
      const failed: ViewMessage = {
        id: 'msg_9',
        role: 'assistant',
        parts: [],
        error: { cause: 'Rate limit reached', message: '', type: 'provider.rate-limit' },
      };
      await run(init({ messages: [...MESSAGES, failed] }));
      const block = screen.getByRole('group', { name: 'Rate limit reached' });
      const retry = () => within(block).getByRole<HTMLButtonElement>('button', { name: 'Retry' });
      posted = [];
      fireEvent.click(retry());
      expect(retry().disabled).toBe(true);
      fireEvent.click(retry());
      typed('next');
      await host(sendRun);
      const types = posted.map((message) => (message as { type?: string }).type);
      expect(types.filter((type) => type === 'command' || type === 'send')).toEqual(['command']);
      await host({ type: 'result', protocol: PROTOCOL, action: 'retry', ok: true });
      expect(retry().disabled).toBe(false);
    });

    it('offers Compact and retry for a context overflow, and says "Cancelled" for a stopped step', async () => {
      await run(
        init({
          messages: [
            {
              id: 'msg_8',
              role: 'assistant',
              parts: [],
              error: {
                cause: 'Context window exceeded; compaction suggested',
                message: 'too long',
                type: 'provider.invalid-request',
                overflow: true,
              },
            },
            {
              id: 'msg_9',
              role: 'assistant',
              parts: [{ kind: 'text', text: 'Partial', state: 'done' }],
              cancelled: true,
            },
          ],
        }),
      );
      posted = [];
      fireEvent.click(screen.getByRole('button', { name: 'Compact and retry' }));
      expect(posted).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.compactAndRetry.command,
          sessionID: 'ses_a',
          message: 'msg_8',
        },
      ]);
      expect(screen.getByText('Cancelled')).toBeTruthy();
      // While a subagent works, Retry stays and Compact and retry waits (SPEC-CHAT-16).
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, subagents: 1 },
      });
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Compact and retry' })).toBeNull();
    });

    it('names a content-filter block and says the answer above is incomplete, with Retry (SPEC-CHAT-16)', async () => {
      await run(
        init({
          messages: [
            {
              id: 'msg_f',
              role: 'assistant',
              parts: [{ kind: 'text', text: 'Lorem ipsum', state: 'done' }],
              error: {
                cause: 'The provider blocked the answer (content filter)',
                message: 'invalid_request_error: Output blocked by content filtering policy',
                type: 'provider.content-filter',
                incomplete: true,
              },
            },
            {
              id: 'msg_g',
              role: 'assistant',
              parts: [],
              error: {
                cause: 'Rate limit reached',
                message: 'slow down',
                type: 'provider.rate-limit',
              },
            },
          ],
        }),
      );
      const blocked = within(
        screen.getByRole('group', { name: 'The provider blocked the answer (content filter)' }),
      );
      expect(
        blocked.getByText(
          'OpenCode reported: invalid_request_error: Output blocked by content filtering policy',
        ),
      ).toBeTruthy();
      expect(blocked.getByText('The answer above is incomplete.')).toBeTruthy();
      expect(blocked.getByRole('button', { name: 'Retry' })).toBeTruthy();
      // An error before any output says nothing about an incomplete answer.
      expect(screen.getAllByText('The answer above is incomplete.')).toHaveLength(1);
    });

    it('counts down while OpenCode retries by itself', async () => {
      await run(
        init({
          session: { ...init().session, busy: true, retry: { attempt: 2, remainingMs: 5000 } },
        }),
      );
      expect(screen.getByText('Retrying in 5 s (attempt 2)')).toBeTruthy();
      await act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(screen.getByText('Retrying in 3 s (attempt 2)')).toBeTruthy();
    });

    it('names a waiting question as its card and announces it assertively (SPEC-PERM-05)', async () => {
      await run();
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: {
          ...init().session,
          busy: true,
          pending: [{ id: 'que_1', kind: 'question', text: 'Which file?' }],
        },
      });
      const area = root.querySelector<HTMLElement>('[data-oc-id="chat.pending-area"]');
      expect(
        area && within(area).getByRole('group', { name: 'Question waiting: Which file?' }),
      ).toBeTruthy();
      const live = root.querySelector('[aria-live="assertive"]');
      expect(live?.textContent).toBe('Question waiting: Which file?');
      // Answered on its card; Stop only in the input row.
      expect(screen.getByRole('button', { name: 'Submit' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /allow|deny|reject/i })).toBeNull();
      expect(screen.getAllByRole('button', { name: 'Stop' })).toHaveLength(1);
    });

    it('tells the host whether the input box has the focus, also when the window loses it', async () => {
      await run();
      posted = [];
      const textbox = screen.getByRole('textbox');
      textbox.focus();
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('focus'));
      textbox.blur();
      expect(posted).toEqual([
        { type: 'inputFocus', focused: true },
        { type: 'inputFocus', focused: false },
        { type: 'inputFocus', focused: true },
        { type: 'inputFocus', focused: false },
      ]);
    });
  });

  describe('the queue (SPEC-CHAT-05, -07)', () => {
    const queued = (n: number) =>
      Array.from({ length: n }, (_, index) => ({
        id: `msg_q${String(index + 1)}`,
        text: `Message ${String(index + 1)}`,
        ...(index === 0 ? { attachments: 2 } : {}),
      }));
    const withQueue = (extra: Partial<InitMessage['session']>): HostMessage => ({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, ...extra },
    });
    const card = () => root.querySelector<HTMLElement>('[data-oc-id="chat.queue"]');
    const rows = () => [...root.querySelectorAll<HTMLElement>('[data-oc-id="chat.queue-item"]')];
    const typed = (text: string) =>
      fireEvent.input(screen.getByRole('textbox'), { target: { value: text } });
    const sent = () => posted.filter((message) => (message as { type?: string }).type === 'send');

    it('0, 1, 30 and 200 of 1000 queued messages while the session works', async () => {
      await run(init({ session: { ...init().session, busy: true }, messages: [] }));
      expect(card()).toBeNull();
      await host(withQueue({ busy: true, queue: queued(1) }));
      const group = screen.getByRole('group', { name: '1 queued message' });
      expect(within(group).getByText(/oldest first, one turn each/)).toBeTruthy();
      expect(within(group).getByText('2 attachments')).toBeTruthy();
      // One message: neither Send queue now (not held) nor Remove all.
      expect(within(group).queryByRole('button', { name: 'Remove all' })).toBeNull();
      expect(within(group).queryByRole('button', { name: 'Send queue now' })).toBeNull();
      const edit = within(group).getByRole('button', { name: 'Edit' });
      expect(edit.getAttribute('aria-describedby')).toBe(
        within(group).getByText('Message 1').getAttribute('id'),
      );
      await host(withQueue({ busy: true, queue: queued(30) }));
      expect(screen.getByRole('group', { name: '30 queued messages' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Remove all' })).toBeTruthy();
      expect(rows()).toHaveLength(30);
      await host(withQueue({ busy: true, queue: queued(200), moreQueued: 800 }));
      expect(screen.getByRole('group', { name: '1000 queued messages' })).toBeTruthy();
      expect(rows()).toHaveLength(200);
      expect(screen.getByText('and 800 more')).toBeTruthy();
      // An older host sends no queue strings: no queue.
      await host({ ...init(), strings: { ...init().strings, queue: undefined } });
      await host(withQueue({ busy: true, queue: queued(3) }));
      expect(card()).toBeNull();
    });

    it('Edit and Remove name their message; the row waits for the result', async () => {
      await run(init({ session: { ...init().session, busy: true, queue: queued(3) } }));
      posted = [];
      const [first] = rows();
      if (!first) throw new Error('no row');
      fireEvent.click(within(first).getByRole('button', { name: 'Remove' }));
      expect(posted).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.removeQueued.command,
          sessionID: 'ses_a',
          item: 'msg_q1',
        },
      ]);
      expect(first.getAttribute('data-oc-state')).toBe('removing');
      expect(first.getAttribute('aria-busy')).toBe('true');
      posted = [];
      fireEvent.click(within(first).getByRole('button', { name: 'Edit' }));
      expect(posted).toEqual([]);
      // The result of another message ends the wait of that one only.
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'queue',
        ok: true,
        item: 'msg_q2',
      });
      expect(first.getAttribute('data-oc-state')).toBe('removing');
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'queue',
        ok: false,
        error: 'No.',
        item: 'msg_q1',
      });
      expect(first.getAttribute('data-oc-state')).toBeNull();
      expect(screen.getByRole('alert').textContent).toBe('No.');
      fireEvent.click(within(first).getByRole('button', { name: 'Edit' }));
      expect(posted).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.editQueued.command,
          sessionID: 'ses_a',
          item: 'msg_q1',
        },
      ]);
    });

    it('a message that goes with the focus on its button hands it to the next, the last to the input box', async () => {
      await run(init({ session: { ...init().session, busy: true, queue: queued(3) } }));
      within(rows()[1] as HTMLElement)
        .getByRole('button', { name: 'Remove' })
        .focus();
      await host(
        withQueue({ busy: true, queue: queued(3).filter((item) => item.id !== 'msg_q2') }),
      );
      expect(
        document.activeElement?.closest('[data-queue-item]')?.getAttribute('data-queue-item'),
      ).toBe('msg_q3');
      expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove');
      // The last one: the one before.
      await host(withQueue({ busy: true, queue: queued(1) }));
      expect(
        document.activeElement?.closest('[data-queue-item]')?.getAttribute('data-queue-item'),
      ).toBe('msg_q1');
      // The queue goes: the input box.
      await host(withQueue({ busy: true }));
      await act(() => undefined);
      expect(document.activeElement).toBe(screen.getByRole('textbox'));
    });

    it('held after a Stop: Send queue now, inert while the Stop is under way; a subagent result sends them', async () => {
      await run(
        init({
          session: { ...init().session, busy: true, stopping: true, held: true, queue: queued(3) },
        }),
      );
      const group = screen.getByRole('group', { name: '3 held messages' });
      expect(card()?.getAttribute('data-oc-state')).toBe('held');
      const now = within(group).getByRole('button', { name: 'Send queue now' });
      expect(now.getAttribute('aria-disabled')).toBe('true');
      posted = [];
      fireEvent.click(now);
      expect(posted).toEqual([]);
      await host(withQueue({ held: true, queue: queued(3), subagents: 1 }));
      expect(screen.getByText(/A subagent is still working: its result sends them\./)).toBeTruthy();
      await host(withQueue({ held: true, queue: queued(1) }));
      expect(screen.getByRole('group', { name: '1 held message' })).toBeTruthy();
      expect(screen.getByText(/they wait until you send or remove them/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Send queue now' }));
      expect(posted).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.sendQueueNow.command, sessionID: 'ses_a' },
      ]);
    });

    it.each([1, 3, 30])(
      'a send while %i messages are held asks first: Send all, Remove held and send, Cancel',
      async (n) => {
        await run(init({ session: { ...init().session, held: true, queue: queued(n) } }));
        typed('next');
        posted = [];
        await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
        expect(sent()).toEqual([]);
        const question = screen.getByRole('group', {
          name:
            n === 1
              ? '1 held message will be sent first.'
              : `${String(n)} held messages will be sent first.`,
        });
        expect(document.activeElement).toBe(
          within(question).getByRole('button', { name: 'Send all' }),
        );
        // The queue's own buttons wait while it asks.
        expect(screen.queryByRole('button', { name: 'Send queue now' })).toBeNull();
        // Escape closes it: the draft stays, the input box has the focus.
        fireEvent.keyDown(within(question).getByRole('button', { name: 'Send all' }), {
          key: 'Escape',
        });
        expect(screen.queryByRole('group', { name: /will be sent first/ })).toBeNull();
        expect(document.activeElement).toBe(screen.getByRole('textbox'));
        expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('next');
        // Asked again; Send all runs its command, which comes back as a run.
        await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
        fireEvent.click(screen.getByRole('button', { name: 'Send all' }));
        expect(posted.at(-1)).toEqual({
          type: 'command',
          command: WEBVIEW_ACTIONS.sendAll.command,
          sessionID: 'ses_a',
        });
        await host({ type: 'run', protocol: PROTOCOL, action: 'sendAll' });
        expect(sent()).toEqual([{ type: 'send', sessionID: 'ses_a', text: 'next', held: 'send' }]);
        expect(screen.queryByRole('group', { name: /will be sent first/ })).toBeNull();
        await host({
          type: 'result',
          protocol: PROTOCOL,
          action: 'send',
          ok: true,
          text: 'next',
          queued: true,
        });
        expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
      },
    );

    it('Remove held and send posts the draft with `remove`; a refusal of the host opens the question', async () => {
      await run(init({ session: { ...init().session, held: true, queue: queued(2) } }));
      typed('next');
      posted = [];
      await host({ type: 'run', protocol: PROTOCOL, action: 'removeHeldAndSend' });
      expect(sent()).toEqual([{ type: 'send', sessionID: 'ses_a', text: 'next', held: 'remove' }]);
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: false,
        error: '1 of 2 held messages were not removed, so the message was not sent.',
      });
      expect(screen.getByRole('alert').textContent).toContain('1 of 2 held messages');
      // The host found held messages the webview did not know of yet: it asks instead of an error.
      await host({ type: 'run', protocol: PROTOCOL, action: 'sendAll' });
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: false,
        error: 'Messages are held in this session. Choose whether they are sent first.',
        held: 2,
      });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(
        screen.getByRole('group', { name: '2 held messages will be sent first.' }),
      ).toBeTruthy();
      // Once nothing is held any more, the question goes.
      await host(withQueue({}));
      expect(screen.queryByRole('group', { name: /will be sent first/ })).toBeNull();
    });

    it('says "Message queued." once a message went to the queue', async () => {
      await run(init({ session: { ...init().session, busy: true } }));
      typed('later');
      await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: true,
        text: 'later',
        queued: true,
      });
      await act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(root.querySelector('[data-oc-id="chat.announcer"]')?.textContent).toContain(
        'Message queued.',
      );
    });

    it('Edit puts back the text after the draft, and no chips: the context items stay as they are', async () => {
      await run();
      typed('draft');
      // A host that still sent context items (an older build) is ignored in them.
      const file = { kind: 'file', uri: 'file:///w/a.ts', label: 'a.ts' };
      await host({
        type: 'addDraft',
        protocol: PROTOCOL,
        text: 'queued',
        contextItems: [file],
      } as never);
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('draft\n\nqueued');
      await act(() => {
        vi.advanceTimersByTime(SAVE_DELAY_MS);
      });
      // Nothing of an Edit goes into the context items (a message with files is not edited).
      expect((saved.at(-1) as { contextItems: unknown }).contextItems).toEqual([]);
      // Without text: nothing.
      await host({ type: 'addDraft', protocol: PROTOCOL, text: '', contextItems: [file] } as never);
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('draft\n\nqueued');
    });

    it('"Send queue now" and "Remove all" wait for their result: a double click runs once', async () => {
      await run(init({ session: { ...init().session, held: true, queue: queued(3) } }));
      posted = [];
      const now = screen.getByRole('button', { name: 'Send queue now' });
      const all = screen.getByRole('button', { name: 'Remove all' });
      fireEvent.click(now);
      fireEvent.click(now);
      fireEvent.click(all);
      expect(posted).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.sendQueueNow.command, sessionID: 'ses_a' },
      ]);
      // Both wait, the other one too: one request at a time.
      expect(now.getAttribute('aria-disabled')).toBe('true');
      expect(all.getAttribute('aria-disabled')).toBe('true');
      // The result of a message does not end it; the one of the queue does.
      await host({ type: 'result', protocol: PROTOCOL, action: 'queue', ok: true, item: 'msg_q1' });
      fireEvent.click(all);
      expect(posted).toHaveLength(1);
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'queue',
        ok: false,
        error: 'No.',
        card: true,
      });
      expect(now.getAttribute('aria-disabled')).toBeNull();
      fireEvent.click(all);
      fireEvent.click(all);
      expect(posted.slice(1)).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.removeAllQueued.command, sessionID: 'ses_a' },
      ]);
      // The queue goes empty before the result: the buttons are free when it shows again.
      await host(withQueue({ held: true }));
      await host(withQueue({ held: true, queue: queued(2) }));
      expect(
        screen.getByRole('button', { name: 'Remove all' }).getAttribute('aria-disabled'),
      ).toBeNull();
    });

    it('a result that names no item and is no card result does not end the wait of "Remove all" (N7)', async () => {
      await run(init({ session: { ...init().session, held: true, queue: queued(3) } }));
      posted = [];
      const all = screen.getByRole('button', { name: 'Remove all' });
      fireEvent.click(all);
      // An Edit or Remove refused before it knew its message (the Command Palette): no item, no card.
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'queue',
        ok: false,
        error: 'This message is no longer queued.',
      });
      expect(screen.getByRole('alert').textContent).toBe('This message is no longer queued.');
      expect(all.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(all);
      expect(posted).toHaveLength(1);
      // The result of the card's own action ends it.
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'queue',
        ok: false,
        error: 'No.',
        card: true,
      });
      expect(all.getAttribute('aria-disabled')).toBeNull();
    });

    const said = () => root.querySelector('[data-oc-id="chat.announcer"]')?.textContent;

    it('says "Message removed." after a Remove that worked, and "Queued messages removed." after Remove all', async () => {
      await run(init({ session: { ...init().session, busy: true, queue: queued(3) } }));
      fireEvent.click(within(rows()[0] as HTMLElement).getByRole('button', { name: 'Remove' }));
      // The message leaves the queue before the result comes: it is still announced.
      await host(withQueue({ busy: true, queue: queued(3).slice(1) }));
      await host({ type: 'result', protocol: PROTOCOL, action: 'queue', ok: true, item: 'msg_q1' });
      await act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(said()).toContain('Message removed.');
      fireEvent.click(screen.getByRole('button', { name: 'Remove all' }));
      await host({ type: 'result', protocol: PROTOCOL, action: 'queue', ok: true, card: true });
      await act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(said()).toContain('Queued messages removed.');
    });

    it('announces no failed removal and no Edit as removed', async () => {
      await run(init({ session: { ...init().session, busy: true, queue: queued(3) } }));
      fireEvent.click(within(rows()[1] as HTMLElement).getByRole('button', { name: 'Remove' }));
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'queue',
        ok: false,
        error: 'No.',
        item: 'msg_q2',
      });
      fireEvent.click(within(rows()[2] as HTMLElement).getByRole('button', { name: 'Edit' }));
      await host({ type: 'result', protocol: PROTOCOL, action: 'queue', ok: true, item: 'msg_q3' });
      await act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(said() ?? '').not.toContain('removed');
    });

    it('Edit is refused before anything is removed when the text and the draft would be too long', async () => {
      const long = (id: string, length: number) => ({
        id,
        text: 'x'.repeat(200),
        length,
      });
      await run(
        init({
          session: {
            ...init().session,
            busy: true,
            queue: [
              long('msg_q1', MAX_PROMPT_LENGTH),
              { id: 'msg_q2', text: 'short' },
              long('msg_q3', MAX_PROMPT_LENGTH - 3),
              long('msg_q4', MAX_PROMPT_LENGTH - 2),
            ],
          },
        }),
      );
      // No draft: the longest message still fits (an empty draft adds nothing).
      posted = [];
      fireEvent.click(within(rows()[0] as HTMLElement).getByRole('button', { name: 'Edit' }));
      expect(posted).toHaveLength(1);
      await host({ type: 'result', protocol: PROTOCOL, action: 'queue', ok: true, item: 'msg_q1' });
      // With a draft of 1 character, 2 more for the blank line: over.
      typed('d');
      posted = [];
      fireEvent.click(within(rows()[0] as HTMLElement).getByRole('button', { name: 'Edit' }));
      expect(posted).toEqual([]);
      expect(screen.getByRole('alert').textContent).toBe(
        'The draft would be too long: 262144 characters at most.',
      );
      expect(rows()[0]?.getAttribute('data-oc-state')).toBeNull();
      // A short one fits, and so does one that makes the draft exactly the limit; one more is over.
      fireEvent.click(within(rows()[1] as HTMLElement).getByRole('button', { name: 'Edit' }));
      expect(posted).toHaveLength(1);
      await host({ type: 'result', protocol: PROTOCOL, action: 'queue', ok: true, item: 'msg_q2' });
      typed('d');
      posted = [];
      fireEvent.click(within(rows()[3] as HTMLElement).getByRole('button', { name: 'Edit' }));
      expect(posted).toEqual([]);
      fireEvent.click(within(rows()[2] as HTMLElement).getByRole('button', { name: 'Edit' }));
      expect(posted).toHaveLength(1);
    });

    it('Edit is refused before anything is removed when the chips and the attachments are more than 100 (#194)', async () => {
      const chips = (count: number) =>
        Array.from({ length: count }, (_, index) => ({
          kind: 'file' as const,
          uri: `file:///work/f${String(index)}.ts`,
          label: `f${String(index)}.ts`,
        }));
      await run(
        init({
          session: {
            ...init().session,
            busy: true,
            queue: [
              { id: 'msg_q1', text: 'fifty', attachments: 50 },
              { id: 'msg_q2', text: 'one', attachments: 1 },
              { id: 'msg_q3', text: 'hundred', attachments: 100 },
            ],
          },
        }),
      );
      const edit = (row: number) =>
        fireEvent.click(within(rows()[row] as HTMLElement).getByRole('button', { name: 'Edit' }));
      // 0 chips: 100 attachments fit.
      posted = [];
      edit(2);
      expect(posted).toHaveLength(1);
      await host({ type: 'result', protocol: PROTOCOL, action: 'queue', ok: true, item: 'msg_q3' });
      // 60 chips and 50 attachments: over, nothing is posted.
      await host({ type: 'addContext', protocol: PROTOCOL, items: chips(60) });
      posted = [];
      edit(0);
      expect(posted).toEqual([]);
      expect(screen.getByRole('alert').textContent).toBe(
        'The input box would have too many context items: 100 at most.',
      );
      expect(rows()[0]?.getAttribute('data-oc-state')).toBeNull();
      // 60 and 1 fit.
      edit(1);
      expect(posted).toHaveLength(1);
    });

    it('Edit goes when the chips and the attachments are exactly 100 (#194)', async () => {
      await run(
        init({
          session: {
            ...init().session,
            busy: true,
            queue: [{ id: 'msg_q1', text: 'fifty', attachments: 50 }],
          },
        }),
      );
      await host({
        type: 'addContext',
        protocol: PROTOCOL,
        items: Array.from({ length: 50 }, (_, index) => ({
          kind: 'file' as const,
          uri: `file:///work/f${String(index)}.ts`,
          label: `f${String(index)}.ts`,
        })),
      });
      posted = [];
      fireEvent.click(within(rows()[0] as HTMLElement).getByRole('button', { name: 'Edit' }));
      expect(posted).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.editQueued.command,
          sessionID: 'ses_a',
          item: 'msg_q1',
        },
      ]);
    });

    it('Edit checks the length against the draft the text is added to while a recall shows (N6)', async () => {
      const recalled = (text: string) => [{ id: 'msg_u1', role: 'user' as const, text }];
      const queue = (length: number) => [{ id: 'msg_q1', text: 'short', length }];
      const recall = () => {
        const field = screen.getByRole<HTMLTextAreaElement>('textbox');
        field.setSelectionRange(field.value.length, field.value.length);
        fireEvent.keyDown(field, { key: 'ArrowUp' });
        return field;
      };
      // A long draft is kept while a short message shows: the text goes after the long draft.
      await run(
        init({
          session: { ...init().session, busy: true, queue: queue(30) },
          messages: recalled('recalled'),
        }),
      );
      typed('k'.repeat(MAX_PROMPT_LENGTH - 10));
      expect(recall().value).toBe('recalled');
      posted = [];
      fireEvent.click(within(rows()[0] as HTMLElement).getByRole('button', { name: 'Edit' }));
      expect(posted).toEqual([]);
      expect(screen.getByRole('alert').textContent).toBe(
        'The draft would be too long: 262144 characters at most.',
      );
    });

    it('Edit fits when a long message shows but the draft it kept is short (N6)', async () => {
      await run(
        init({
          session: {
            ...init().session,
            busy: true,
            queue: [{ id: 'msg_q1', text: 'x', length: MAX_PROMPT_LENGTH - 3 }],
          },
          messages: [{ id: 'msg_u1', role: 'user', text: 'r'.repeat(MAX_PROMPT_LENGTH) }],
        }),
      );
      typed('d');
      const field = screen.getByRole<HTMLTextAreaElement>('textbox');
      field.setSelectionRange(1, 1);
      fireEvent.keyDown(field, { key: 'ArrowUp' });
      expect(field.value).toHaveLength(MAX_PROMPT_LENGTH);
      posted = [];
      fireEvent.click(within(rows()[0] as HTMLElement).getByRole('button', { name: 'Edit' }));
      // 'd' + blank line + the message: exactly the limit.
      expect(posted).toHaveLength(1);
    });

    it('a message with attachments only has "(no text)" for a row, which its buttons describe', async () => {
      await run(
        init({
          session: {
            ...init().session,
            busy: true,
            queue: [
              { id: 'msg_q1', text: '', attachments: 2 },
              { id: 'msg_q2', text: '  ' },
            ],
          },
        }),
      );
      const [first, second] = rows();
      for (const row of [first, second]) {
        expect(within(row as HTMLElement).getByText('(no text)')).toBeTruthy();
      }
      const edit = within(first as HTMLElement).getByRole('button', { name: 'Edit' });
      expect(
        document.getElementById(edit.getAttribute('aria-describedby') ?? '')?.textContent,
      ).toBe('(no text)');
      expect(within(first as HTMLElement).getByText('2 attachments')).toBeTruthy();
    });

    it('the tooltip of a row is the text it shows, cut as the host cut it', async () => {
      const text = `${'y'.repeat(199)}…`;
      await run(
        init({
          session: { ...init().session, busy: true, queue: [{ id: 'msg_q1', text, length: 9000 }] },
        }),
      );
      expect(
        within(rows()[0] as HTMLElement)
          .getByText(text)
          .getAttribute('title'),
      ).toBe(text);
    });

    it('the held question ignores Escape during composition (IME), and closes on a plain one', async () => {
      await run(init({ session: { ...init().session, held: true, queue: queued(2) } }));
      typed('next');
      await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
      const sendAll = screen.getByRole('button', { name: 'Send all' });
      fireEvent.keyDown(sendAll, { key: 'Escape', isComposing: true });
      expect(screen.getByRole('group', { name: /will be sent first/ })).toBeTruthy();
      fireEvent.keyDown(sendAll, { key: 'Escape' });
      expect(screen.queryByRole('group', { name: /will be sent first/ })).toBeNull();
    });

    it.each(['sendAll', 'removeHeldAndSend'] as const)(
      '%s with an empty draft says so and sends nothing',
      async (action) => {
        await run(init({ session: { ...init().session, held: true, queue: queued(2) } }));
        posted = [];
        await host({ type: 'run', protocol: PROTOCOL, action });
        expect(sent()).toEqual([]);
        expect(screen.getByRole('alert').textContent).toBe('The input box is empty.');
        typed('   ');
        await host({ type: 'run', protocol: PROTOCOL, action });
        expect(sent()).toEqual([]);
        typed('next');
        await host({ type: 'run', protocol: PROTOCOL, action });
        expect(sent()).toHaveLength(1);
      },
    );

    it('the focus goes to the row where the message was in the render before, not where it was when focused', async () => {
      await run(init({ session: { ...init().session, busy: true, queue: queued(6) } }));
      within(rows()[3] as HTMLElement)
        .getByRole('button', { name: 'Edit' })
        .focus();
      // Three rows above go (delivered), the list is rendered once more with the focused one still
      // in it, now first.
      await host(withQueue({ busy: true, queue: queued(6).slice(3) }));
      expect(document.activeElement?.getAttribute('data-queue-button')).toBe('edit');
      expect(
        document.activeElement?.closest('[data-queue-item]')?.getAttribute('data-queue-item'),
      ).toBe('msg_q4');
      // The focused one goes: the one that follows it in that render (msg_q5), not the one at the
      // index it had when it got the focus (which would be msg_q6).
      await host(
        withQueue({
          busy: true,
          queue: queued(6)
            .slice(3)
            .filter((item) => item.id !== 'msg_q4'),
        }),
      );
      expect(
        document.activeElement?.closest('[data-queue-item]')?.getAttribute('data-queue-item'),
      ).toBe('msg_q5');
    });
  });

  describe('permission cards (SPEC-PERM-02, -08, SPEC-SUB-03, SPEC-PLAT-02, -03)', () => {
    type Pending = ViewPending;
    const card = (id: string, extra: Partial<Pending> = {}): Pending => ({
      id,
      kind: 'permission',
      text: `npm test ${id}`,
      action: 'shell',
      targets: [`npm test ${id}`],
      ...extra,
    });
    const pending = (...items: Pending[]) =>
      host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, busy: true, pending: items },
      });
    const group = (id: string) =>
      screen.getByRole('group', { name: `Permission needed: npm test ${id}` });
    const command = (action: keyof typeof WEBVIEW_ACTIONS, args: Record<string, unknown>) => ({
      type: 'command',
      command: WEBVIEW_ACTIONS[action].command,
      sessionID: 'ses_a',
      ...args,
    });
    /** Lets the 0.75 s pass in which a step that just opened, or changed, sends nothing. */
    const settle = () => {
      void act(() => {
        vi.advanceTimersByTime(GRANT_SETTLE_MS);
      });
    };
    /** Enter in a field: pressed there and let go. */
    const enter = (field: HTMLElement, init: KeyboardEventInit = {}) => {
      fireEvent.keyDown(field, { key: 'Enter', ...init });
      fireEvent.keyUp(field, { key: 'Enter', ...init });
    };

    // SPEC-PERM-02 AC-1
    it('shows the tool, what it asks for and the subagent, announces it, and has no Stop of its own', async () => {
      await run(init({ messages: [] }));
      await pending(card('per_1', { subagent: 'explore' }));
      // Its name and announcement say who asks (SPEC-SUB-03).
      const one = screen.getByRole('group', {
        name: 'Permission needed: npm test per_1, from subagent explore',
      });
      expect(within(one).getByText('shell')).toBeTruthy();
      expect(within(one).getByText('from subagent explore')).toBeTruthy();
      expect(within(one).getByText('Asks for')).toBeTruthy();
      expect(within(one).getByRole('listitem').textContent).toBe('npm test per_1');
      // Not offered by the host: no Save, no patterns.
      expect(within(one).queryByRole('button', { name: 'Save for this project' })).toBeNull();
      expect(within(one).queryByText('Saved for the project as')).toBeNull();
      expect(root.querySelector('[aria-live="assertive"]')?.textContent).toBe(
        'Permission needed: npm test per_1, from subagent explore',
      );
      // Deny stops the subagent's turn, not the session's; with feedback the subagent goes on.
      fireEvent.click(within(one).getByRole('button', { name: 'Deny...' }));
      const deny = within(one).getByRole('button', { name: 'Deny and stop' });
      const hint = () =>
        document.getElementById(deny.getAttribute('aria-describedby') ?? '')?.textContent;
      expect(hint()).toBe('Without feedback the turn of the subagent stops.');
      fireEvent.input(
        within(one).getByRole('textbox', { name: 'Feedback for the agent (optional)' }),
        { target: { value: 'Not now' } },
      );
      expect(hint()).toBe('The subagent gets your feedback and goes on.');
      // Stop stays in the input row only.
      expect(screen.getAllByRole('button', { name: 'Stop' })).toHaveLength(1);
    });

    it('Allow once and Save for this project post their command with the request; Save names the patterns', async () => {
      await run(init({ messages: [] }));
      await pending(card('per_1', { canSave: true, patterns: ['npm test *'] }));
      const one = group('per_1');
      expect(within(one).getByText('Saved for the project as')).toBeTruthy();
      expect(within(one).getByText('npm test *')).toBeTruthy();
      const save = within(one).getByRole('button', { name: 'Save for this project' });
      expect(save.getAttribute('title')).toBe(
        'Allow always: OpenCode saves these patterns for the whole project. Every session of the project may then do this without asking.',
      );
      posted = [];
      fireEvent.click(within(one).getByRole('button', { name: 'Allow once' }));
      fireEvent.click(save);
      expect(posted).toEqual([
        command('allowOnce', { request: 'per_1' }),
        command('allowAndSave', { request: 'per_1' }),
      ]);
    });

    it('Allow for this session names its scope, takes clicks once settled, and counts several patterns (#86)', async () => {
      await run(init({ messages: [] }));
      await pending(card('per_1', { canGrant: true, patterns: ['npm test *'] }));
      const one = group('per_1');
      const grant = within(one).getByRole('button', { name: 'Allow for this session' });
      // The scope is visible text the button points at, not only its tooltip; `… *` says what it
      // allows.
      const hint = document.getElementById(grant.getAttribute('aria-describedby') ?? '');
      expect(hint?.textContent).toBe(
        'For this session until it ends: other sessions, its subagents included, still ask. A pattern that ends in * allows the command with any arguments.',
      );
      // Inert right after the card appeared: a click posts nothing.
      expect(grant.getAttribute('aria-disabled')).toBe('true');
      expect(grant.getAttribute('data-oc-state')).toBe('settling');
      posted = [];
      fireEvent.click(grant);
      expect(posted).toEqual([]);
      await act(() => {
        vi.advanceTimersByTime(GRANT_SETTLE_MS);
      });
      expect(grant.getAttribute('aria-disabled')).toBeNull();
      // New patterns on the same card: inert again.
      await pending(card('per_1', { canGrant: true, patterns: ['npm test *', 'npm run *'] }));
      const two = within(group('per_1')).getByRole('button', {
        name: 'Allow for this session (2 patterns)',
      });
      expect(two.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(two);
      expect(posted).toEqual([]);
      await act(() => {
        vi.advanceTimersByTime(GRANT_SETTLE_MS);
      });
      fireEvent.click(two);
      expect(posted).toEqual([command('allowForSession', { request: 'per_1' })]);
    });

    it("a subagent's card names the subagent whose session the grant is of, its name escaped (#145)", async () => {
      await run(init({ messages: [] }));
      await pending(
        card('per_1', {
          canGrant: true,
          patterns: ['npm test *'],
          subagent: 'explore‮',
        }),
      );
      const grant = within(
        screen.getByRole('group', { name: /^Permission needed: npm test per_1/ }),
      ).getByRole('button', { name: 'Allow for this session' });
      const [hintID] = (grant.getAttribute('aria-describedby') ?? '').split(' ');
      const hint = document.getElementById(hintID ?? '');
      expect(hint?.textContent).toBe(
        'For the session of subagent explore\\u{202E} until it ends: other sessions, its parent included, still ask. A pattern that ends in * allows the command with any arguments.',
      );
      expect(hint?.textContent).not.toContain('‮');
    });

    it('Allow for this session warns about broad patterns and names them as code (#86)', async () => {
      await run(init({ messages: [] }));
      await pending(
        card('per_1', {
          action: 'glob',
          canGrant: true,
          patterns: ['*', '**/*'],
          broad: ['*', '**/*'],
        }),
      );
      const one = group('per_1');
      const grant = within(one).getByRole('button', {
        name: 'Allow for this session (2 patterns)',
      });
      const [hintID, broadID] = (grant.getAttribute('aria-describedby') ?? '').split(' ');
      // No shell: no "any arguments".
      expect(document.getElementById(hintID ?? '')?.textContent).toBe(
        'For this session until it ends: other sessions, its subagents included, still ask.',
      );
      const warning = document.getElementById(broadID ?? '');
      expect(warning?.textContent).toBe(
        'The patterns *, **/* allow every glob request of this session.',
      );
      expect(
        [...(warning?.querySelectorAll('code') ?? [])].map((each) => each.textContent),
      ).toEqual(['*', '**/*']);
      // One broad pattern: the singular.
      await pending(
        card('per_1', { action: 'glob', canGrant: true, patterns: ['*'], broad: ['*'] }),
      );
      const single = within(group('per_1')).getByRole('button', { name: 'Allow for this session' });
      const singleBroad = (single.getAttribute('aria-describedby') ?? '').split(' ')[1];
      expect(document.getElementById(singleBroad ?? '')?.textContent).toBe(
        'The pattern * allows every glob request of this session.',
      );
    });

    it('Deny... opens a step in the card: the feedback, "Deny and stop" or "Deny", and Cancel (#135)', async () => {
      await run(init({ messages: [] }));
      await pending(card('per_1'));
      const one = group('per_1');
      posted = [];
      fireEvent.click(within(one).getByRole('button', { name: 'Deny...' }));
      expect(posted).toEqual([]);
      const step = within(one).getByRole('group', { name: 'Deny this request' });
      expect(one.getAttribute('data-oc-state')).toBe('denying');
      // The row of answers gives way to the step; what the card asks for stays, greyed (a look,
      // not `aria-disabled`, which a plain `div` may not have).
      expect(within(one).queryByRole('button', { name: 'Allow once' })).toBeNull();
      const content = one.querySelector('[data-oc-id="chat.permission-content"]');
      expect(content?.getAttribute('data-oc-state')).toBe('greyed');
      expect(content?.hasAttribute('aria-disabled')).toBe(false);
      expect(within(one).getByText('npm test per_1')).toBeTruthy();
      const feedback = within(step).getByRole('textbox', {
        name: 'Feedback for the agent (optional)',
      });
      expect(document.activeElement).toBe(feedback);
      const deny = within(step).getByRole('button', { name: 'Deny and stop' });
      const hint = () =>
        document.getElementById(deny.getAttribute('aria-describedby') ?? '')?.textContent;
      expect(hint()).toBe('Without feedback the turn stops.');
      expect(feedback.getAttribute('aria-describedby')).toBe(deny.getAttribute('aria-describedby'));
      // Just opened: a second click of "Deny..." on its place does not deny.
      expect(deny.getAttribute('aria-disabled')).toBe('true');
      expect(deny.getAttribute('data-oc-state')).toBe('settling');
      fireEvent.click(deny);
      expect(posted).toEqual([]);
      settle();
      expect(deny.getAttribute('aria-disabled')).toBeNull();
      expect(deny.getAttribute('data-oc-state')).toBeNull();
      fireEvent.input(feedback, { target: { value: 'Run the unit tests only' } });
      expect(deny.textContent).toBe('Deny');
      expect(hint()).toBe('The agent gets your feedback and goes on.');
      posted = [];
      fireEvent.click(deny);
      expect(posted).toEqual([
        command('deny', { request: 'per_1', feedback: 'Run the unit tests only' }),
      ]);
      // Blank feedback is none.
      fireEvent.input(feedback, { target: { value: '   ' } });
      expect(deny.textContent).toBe('Deny and stop');
      posted = [];
      fireEvent.click(deny);
      expect(posted).toEqual([command('deny', { request: 'per_1' })]);
      // Enter in the field denies with the feedback; Shift+Enter is a new line; Enter without
      // feedback does nothing.
      posted = [];
      enter(feedback);
      fireEvent.input(feedback, { target: { value: 'Not now' } });
      enter(feedback, { shiftKey: true });
      expect(posted).toEqual([]);
      // Only an Enter pressed in the field: not one held down (its repeats), not one pressed
      // elsewhere and let go here.
      fireEvent.keyDown(feedback, { key: 'Enter', repeat: true });
      fireEvent.keyUp(feedback, { key: 'Enter' });
      fireEvent.keyUp(feedback, { key: 'Enter' });
      expect(posted).toEqual([]);
      // Pressed, then the focus left: no deny either.
      fireEvent.keyDown(feedback, { key: 'Enter' });
      fireEvent.blur(feedback);
      fireEvent.keyUp(feedback, { key: 'Enter' });
      expect(posted).toEqual([]);
      enter(feedback);
      expect(posted).toEqual([command('deny', { request: 'per_1', feedback: 'Not now' })]);
      // Cancel closes the step and sends nothing; the feedback stays for the next time.
      posted = [];
      fireEvent.click(within(step).getByRole('button', { name: 'Cancel' }));
      await act(() => undefined);
      expect(posted).toEqual([]);
      expect(within(one).queryByRole('group')).toBeNull();
      expect(one.getAttribute('data-oc-state')).toBeNull();
      expect(document.activeElement).toBe(within(one).getByRole('button', { name: 'Deny...' }));
      fireEvent.click(within(one).getByRole('button', { name: 'Deny...' }));
      expect(
        within(one).getByRole<HTMLTextAreaElement>('textbox', {
          name: 'Feedback for the agent (optional)',
        }).value,
      ).toBe('Not now');
    });

    it('Escape in the deny step closes it; elsewhere in the card it never denies (#135)', async () => {
      await run(init({ messages: [] }));
      await pending(card('per_1', { canSave: true, patterns: ['npm test *'] }));
      const one = group('per_1');
      posted = [];
      for (const button of within(one).getAllByRole('button')) {
        fireEvent.keyDown(button, { key: 'Escape' });
      }
      fireEvent.keyDown(one, { key: 'Escape' });
      expect(posted).toEqual([]);
      expect(within(one).queryByRole('group')).toBeNull();
      fireEvent.click(within(one).getByRole('button', { name: 'Deny...' }));
      const step = within(one).getByRole('group', { name: 'Deny this request' });
      fireEvent.keyDown(within(step).getByRole('button', { name: 'Deny and stop' }), {
        key: 'Escape',
      });
      await act(() => undefined);
      expect(posted).toEqual([]);
      expect(within(one).queryByRole('group')).toBeNull();
      expect(document.activeElement).toBe(within(one).getByRole('button', { name: 'Deny...' }));
      // Anywhere in the card: in its greyed list of what it asks for, too.
      fireEvent.click(within(one).getByRole('button', { name: 'Deny...' }));
      const content = one.querySelector<HTMLElement>('[data-oc-id="chat.permission-content"]');
      fireEvent.keyDown(content?.firstElementChild ?? one, { key: 'Escape' });
      await act(() => undefined);
      expect(posted).toEqual([]);
      expect(within(one).queryByRole('group')).toBeNull();
    });

    // SPEC-PERM-08 AC-2
    it('a deny of a step with other pending requests names them in its step and denies them all', async () => {
      await run(init({ messages: [] }));
      await pending(
        card('per_1', { step: [{ id: 'per_2', action: 'shell', text: 'npm test per_2' }] }),
        card('per_2', { step: [{ id: 'per_1', action: 'shell', text: 'npm test per_1' }] }),
      );
      const one = group('per_1');
      posted = [];
      fireEvent.click(within(one).getByRole('button', { name: 'Deny...' }));
      expect(posted).toEqual([]);
      const step = within(one).getByRole('group', { name: 'Deny all 2 requests of this step' });
      expect(
        within(step)
          .getAllByRole('listitem')
          .map((item) => item.textContent),
      ).toEqual(['npm test per_1', 'npm test per_2']);
      settle();
      fireEvent.click(within(step).getByRole('button', { name: 'Deny and stop' }));
      expect(posted).toEqual([command('deny', { request: 'per_1', step: ['per_1', 'per_2'] })]);
      // The step and the focus stay in the card while the answer is on its way.
      await act(() => undefined);
      expect(within(one).getByRole('group', { name: 'Deny all 2 requests of this step' })).toBe(
        step,
      );
      expect(one.contains(document.activeElement)).toBe(true);
    });

    it('the deny step follows its step: the others go, the heading and list follow, the feedback stays', async () => {
      await run(init({ messages: [] }));
      await pending(
        card('per_1', { step: [{ id: 'per_2', action: 'shell', text: 'npm test per_2' }] }),
        card('per_2', { step: [{ id: 'per_1', action: 'shell', text: 'npm test per_1' }] }),
      );
      fireEvent.click(within(group('per_1')).getByRole('button', { name: 'Deny...' }));
      fireEvent.input(document.activeElement ?? document.body, { target: { value: 'No' } });
      settle();
      // per_2 was answered elsewhere.
      await pending(card('per_1'));
      await act(() => undefined);
      const step = within(group('per_1')).getByRole('group', { name: 'Deny this request' });
      expect(within(step).queryByRole('list')).toBeNull();
      const feedback = within(step).getByRole<HTMLTextAreaElement>('textbox');
      expect(feedback.value).toBe('No');
      expect(document.activeElement).toBe(feedback);
      posted = [];
      fireEvent.click(within(step).getByRole('button', { name: 'Deny' }));
      // The step changed: its button waits again before it denies what the step now names.
      expect(posted).toEqual([]);
      settle();
      fireEvent.click(within(step).getByRole('button', { name: 'Deny' }));
      expect(posted).toEqual([command('deny', { request: 'per_1', feedback: 'No' })]);
    });

    it('a card that goes while its deny step is open: the focus moves on, nothing throws (#135)', async () => {
      await run(init({ messages: [] }));
      await pending(card('per_1'), card('per_2'));
      fireEvent.click(within(group('per_1')).getByRole('button', { name: 'Deny...' }));
      fireEvent.input(document.activeElement ?? document.body, { target: { value: 'No' } });
      expect(group('per_1').contains(document.activeElement)).toBe(true);
      // Answered elsewhere.
      await pending(card('per_2'));
      await act(() => undefined);
      expect(screen.queryByRole('group', { name: 'Permission needed: npm test per_1' })).toBeNull();
      expect(group('per_2').contains(document.activeElement)).toBe(true);
    });

    it('a card waits while its answer is on its way', async () => {
      await run(init({ messages: [] }));
      await pending(card('per_1', { sending: true, canSave: true, patterns: ['npm test *'] }));
      const one = group('per_1');
      expect(one.getAttribute('aria-busy')).toBe('true');
      // Shown, but no live region of its own: `aria-busy` says it.
      expect(within(one).getByText('Sending...')).toBeTruthy();
      expect(within(one).queryByRole('status')).toBeNull();
      posted = [];
      for (const button of within(one).getAllByRole('button')) {
        expect(button.getAttribute('aria-disabled')).toBe('true');
        fireEvent.click(button);
      }
      expect(posted).toEqual([]);
    });

    describe('the link to the saved approvals (SPEC-PERM-09, #173)', () => {
      const link = (scope: HTMLElement) =>
        within(scope).queryByRole('button', { name: 'Manage saved approvals' });

      it('shows on a card that offers Save, and posts only the command and the session', async () => {
        await run(init({ messages: [] }));
        await pending(
          card('per_1', { canSave: true, patterns: ['npm test *'] }),
          card('per_2', { canGrant: true, patterns: ['ls *'] }),
        );
        const one = group('per_1');
        expect(one.querySelector('[data-oc-id="chat.permission-save-hint"]')?.textContent).toBe(
          'Saved approvals apply to every session of the project. Manage saved approvals',
        );
        // No link where Save is not offered.
        expect(link(group('per_2'))).toBeNull();
        posted = [];
        const manage = link(one);
        if (!manage) throw new Error('no link');
        expect(manage.getAttribute('data-oc-id')).toBe('chat.permission-manage-saved');
        fireEvent.click(manage);
        expect(posted).toEqual([
          { type: 'command', command: WEBVIEW_ACTIONS.manageApprovals.command, sessionID: 'ses_a' },
        ]);
      });

      it('shows in the confirmation of Save too', async () => {
        await run(init({ messages: [] }));
        await pending(
          card('per_1', {
            action: 'read',
            targets: ['src/a.ts'],
            moreTargets: 1,
            unlisted: 1,
            canSave: true,
            patterns: ['src/*'],
          }),
        );
        const one = group('per_1');
        fireEvent.click(within(one).getByRole('button', { name: 'Save for this project' }));
        const confirm = within(one).getByRole('group', {
          name: '1 target is not shown. Save anyway?',
        });
        const manage = link(confirm);
        expect(manage?.getAttribute('data-oc-id')).toBe('chat.permission-save-confirm-manage');
        posted = [];
        if (manage) fireEvent.click(manage);
        expect(posted).toEqual([
          { type: 'command', command: WEBVIEW_ACTIONS.manageApprovals.command, sessionID: 'ses_a' },
        ]);
      });

      it('is inert while the card is sending', async () => {
        await run(init({ messages: [] }));
        await pending(card('per_1', { sending: true, canSave: true, patterns: ['npm test *'] }));
        const manage = link(group('per_1'));
        expect(manage?.getAttribute('aria-disabled')).toBe('true');
        posted = [];
        if (manage) fireEvent.click(manage);
        expect(posted).toEqual([]);
      });

      it('is inert while not connected', async () => {
        await run(
          init({
            messages: [],
            connection: { state: 'disconnected', text: 'OpenCode disconnected', retry: true },
          }),
        );
        await pending(card('per_2', { canSave: true, patterns: ['npm test *'] }));
        const manage = link(group('per_2'));
        expect(manage?.getAttribute('aria-disabled')).toBe('true');
        posted = [];
        if (manage) fireEvent.click(manage);
        expect(posted).toEqual([]);
      });

      it('is not there when the host sends no text for it', async () => {
        const all = strings(undefined);
        const older = { ...all.permission };
        delete older.manageSaved;
        delete older.saveHint;
        await run(init({ messages: [], strings: { ...all, permission: older } }));
        await pending(card('per_1', { canSave: true, patterns: ['npm test *'] }));
        expect(link(group('per_1'))).toBeNull();
        expect(group('per_1').querySelector('[data-oc-id="chat.permission-save-hint"]')).toBeNull();
      });
    });

    it('says how many requests wait from four on, and the area scrolls', async () => {
      await run(init({ messages: [] }));
      await pending(card('per_1'), card('per_2'), card('per_3'));
      expect(root.querySelector('[data-oc-id="chat.pending-count"]')).toBeNull();
      await pending(card('per_1'), card('per_2'), card('per_3'), card('per_4'));
      expect(root.querySelector('[data-oc-id="chat.pending-count"]')?.textContent).toBe(
        '4 requests are waiting',
      );
      expect(screen.getAllByRole('group')).toHaveLength(4);
    });

    describe('the whole command of a shell card (#138)', () => {
      const commandCard = (id: string, commands: ViewCommand[], extra: Partial<Pending> = {}) =>
        card(id, { commands, ...extra });
      /** The card of a request, whatever its name. */
      const byRequest = (id: string) => {
        const found = root.querySelector<HTMLElement>(`[data-request="${id}"]`);
        if (!found) throw new Error(`no card ${id}`);
        return found;
      };
      const ofId = (scope: HTMLElement, id: string) =>
        [...scope.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)].map(
          (element) => element.textContent,
        );

      it('shows the whole command in place of the targets: the folder, what runs besides in words, how much is cut, then the command with the asked parts underlined', async () => {
        await run(init({ messages: [] }));
        await pending(
          commandCard(
            'per_1',
            [
              {
                workdir: '/tmp',
                parts: [
                  { text: 'export X=1', kind: 'also' },
                  { text: '; ' },
                  { text: 'npm test', kind: 'asked' },
                ],
                more: 1000,
                also: ['export X=1'],
                asked: ['npm test'],
              },
            ],
            { commandsAlso: 1 },
          ),
        );
        const one = byRequest('per_1');
        expect(within(one).getByText('Runs')).toBeTruthy();
        expect(within(one).queryByText('Asks for')).toBeNull();
        const list = within(one).getByRole('list', { name: 'Runs' });
        expect(within(list).getAllByRole('listitem')).toHaveLength(1);
        expect(ofId(one, 'chat.permission-command-text')).toEqual(['export X=1; npm test']);
        expect(ofId(one, 'chat.permission-command-asked')).toEqual(['npm test']);
        expect(one.querySelector('[data-oc-id="chat.permission-command-asked"]')?.tagName).toBe(
          'MARK',
        );
        // In words, not by the underline alone.
        expect(ofId(one, 'chat.permission-command-also')).toEqual([
          'OpenCode asks only about: npm test. Also runs: export X=1',
        ]);
        expect(ofId(one, 'chat.permission-command-asked-part')).toEqual(['npm test']);
        expect(ofId(one, 'chat.permission-command-also-part')).toEqual(['export X=1']);
        expect(ofId(one, 'chat.permission-command-workdir')).toEqual(['In folder: /tmp']);
        expect(ofId(one, 'chat.permission-command-cut')).toEqual([
          'Long command: 1000 more characters are not shown.',
        ]);
        // The notes first, the command last: the cut note is above it.
        const item = one.querySelector('[data-oc-id="chat.permission-command"]');
        expect(
          [...(item?.children ?? [])].map((child) => child.getAttribute('data-oc-id')),
        ).toEqual([
          'chat.permission-command-workdir',
          'chat.permission-command-also',
          'chat.permission-command-cut',
          'chat.permission-command-text',
        ]);
        // The name says that more runs.
        expect(one.getAttribute('aria-label')).toBe(
          'Permission needed: npm test per_1, runs more than OpenCode asks about',
        );
        // The answers are those of any card.
        posted = [];
        fireEvent.click(within(one).getByRole('button', { name: 'Allow once' }));
        expect(posted).toEqual([command('allowOnce', { request: 'per_1' })]);
      });

      it('MUST: a part besides that is cut off is still named, from the host list', async () => {
        await run(init({ messages: [] }));
        const asked = `npm run ${'x'.repeat(3992)}`;
        await pending(
          commandCard(
            'per_1',
            [
              {
                parts: [{ text: asked, kind: 'asked' }],
                more: 12,
                also: ['rm -rf ~'],
                asked: [`${asked.slice(0, 199)}…`],
              },
            ],
            { commandsAlso: 1 },
          ),
        );
        const one = byRequest('per_1');
        expect(ofId(one, 'chat.permission-command-also-part')).toEqual(['rm -rf ~']);
        expect(ofId(one, 'chat.permission-command-cut')).toEqual([
          'Long command: 12 more characters are not shown.',
        ]);
        // The part asked about is underlined: something else runs.
        expect(ofId(one, 'chat.permission-command-asked')).toEqual([asked]);
      });

      it('the warning lists: none asked about, cut lists with "and N more", other input keys', async () => {
        await run(init({ messages: [] }));
        await pending(
          commandCard('per_1', [
            { parts: [{ text: 'cd sub', kind: 'also' }], also: ['cd sub'], asked: [] },
          ]),
          commandCard('per_2', [
            {
              parts: [{ text: 'a; b', kind: 'also' }],
              also: ['a', 'b'],
              moreAlso: 30,
              asked: ['c'],
              moreAsked: 5,
            },
          ]),
          commandCard('per_3', [
            {
              parts: [{ text: 'ls', kind: 'asked' }],
              other: ['cwd=/var', 'foo=x\u202Ey'],
              moreOther: 18,
            },
          ]),
        );
        expect(ofId(group('per_1'), 'chat.permission-command-also')).toEqual([
          'OpenCode asks about no part of it. It runs: cd sub',
        ]);
        expect(ofId(group('per_2'), 'chat.permission-command-also')).toEqual([
          'OpenCode asks only about: c and 5 more. Also runs: a, b and 30 more',
        ]);
        expect(ofId(group('per_3'), 'chat.permission-command-other')).toEqual([
          'Also has: cwd=/var, foo=x\\u{202E}y and 18 more',
        ]);
        expect(ofId(group('per_3'), 'chat.permission-command-other-part')).toEqual([
          'cwd=/var',
          'foo=x\\u{202E}y',
        ]);
        // Nothing runs besides: nothing underlined, no "Also runs".
        expect(ofId(group('per_3'), 'chat.permission-command-asked')).toEqual([]);
        expect(ofId(group('per_3'), 'chat.permission-command-also')).toEqual([]);
      });

      it('a command OpenCode asks about whole: nothing underlined, no warning', async () => {
        await run(init({ messages: [] }));
        await pending(
          commandCard('per_1', [
            {
              parts: [
                { text: 'echo hi', kind: 'asked' },
                { text: ' && ' },
                { text: 'ls', kind: 'asked' },
              ],
            },
          ]),
        );
        const one = group('per_1');
        expect(ofId(one, 'chat.permission-command-text')).toEqual(['echo hi && ls']);
        expect(ofId(one, 'chat.permission-command-asked')).toEqual([]);
        expect(ofId(one, 'chat.permission-command-also')).toEqual([]);
        expect(ofId(one, 'chat.permission-command-workdir')).toEqual([]);
        expect(ofId(one, 'chat.permission-command-cut')).toEqual([]);
      });

      it('hidden characters show as escapes in a frame, never as themselves; a line break still breaks', async () => {
        await run(init({ messages: [] }));
        await pending(
          commandCard('per_1', [
            {
              parts: [
                { text: 'npm test', kind: 'asked' },
                { text: '\n' },
                { text: 'echo \u202Etxt.exe\u200B\t\u0000', kind: 'also' },
              ],
              also: ['echo \u202Etxt.exe\u200B\t\u0000'],
              asked: ['npm test'],
            },
          ]),
          card('per_2', { targets: ['cat a\u2066b', 'plain\uFE0F\u3164'] }),
        );
        const [text] = ofId(group('per_1'), 'chat.permission-command-text');
        expect(text).toBe('npm test\\n\necho \\u{202E}txt.exe\\u{200B}\\t\\u{0000}');
        // In the "Also runs" line, then in the command; a run of them is one frame.
        expect(ofId(group('per_1'), 'chat.permission-escape')).toEqual([
          '\\u{202E}',
          '\\u{200B}\\t\\u{0000}',
          '\\n',
          '\\u{202E}',
          '\\u{200B}\\t\\u{0000}',
        ]);
        // Targets, as any text of a card; default-ignorable characters too (a variation selector,
        // a Hangul filler).
        expect(ofId(group('per_2'), 'chat.permission-target')).toEqual([
          'cat a\\u{2066}b',
          'plain\\u{FE0F}\\u{3164}',
        ]);
        const shown = group('per_1').textContent ?? '';
        for (const hidden of ['\u202E', '\u200B', '\u2066', '\t', '\u0000']) {
          expect(shown.includes(hidden), JSON.stringify(hidden)).toBe(false);
        }
      });

      it('the tool, the subagent and the name of a card show hidden characters as escapes too', async () => {
        await run(init({ messages: [] }));
        await pending(
          card('per_1', {
            action: 'sh\u202Eell',
            text: 'sh\u202Eell rm\u200B -rf',
            subagent: 'ex\u2066plore',
          }),
        );
        const one = byRequest('per_1');
        expect(one.getAttribute('aria-label')).toBe(
          'Permission needed: sh\\u{202E}ell rm\\u{200B} -rf, from subagent ex\\u{2066}plore',
        );
        expect(ofId(one, 'chat.permission-action')).toEqual(['sh\\u{202E}ell']);
        expect(ofId(one, 'chat.permission-subagent')).toEqual(['from subagent ex\\u{2066}plore']);
        expect((one.textContent ?? '').includes('\u202E')).toBe(false);
      });

      it('the card escapes what permissions/wildcard.ts finds unsafe, every code point, and no other', () => {
        const differ: number[] = [];
        for (let code = 0; code <= 0x10ffff; code++) {
          const char = String.fromCodePoint(code);
          if ((visibleText(char) !== char) !== hasUnsafeCharacter(char)) differ.push(code);
        }
        expect(differ).toEqual([]);
      });

      it('not available: says so, that it may run more, with what OpenCode asks about; the name says so', async () => {
        await run(init({ messages: [] }));
        await pending(
          commandCard('per_1', [{ resources: ['npm test', 'ls'], moreResources: 3 }], {
            commandsMissing: 1,
          }),
        );
        const one = byRequest('per_1');
        expect(ofId(one, 'chat.permission-command-missing')).toEqual([
          'Full command not available. It may run more than OpenCode asks about: npm test, ls and 3 more',
        ]);
        expect(ofId(one, 'chat.permission-command-resource')).toEqual(['npm test', 'ls']);
        expect(ofId(one, 'chat.permission-command-text')).toEqual([]);
        // A card of one request has no summary: the line is in its command.
        expect(ofId(one, 'chat.permission-commands-summary')).toEqual([]);
        expect(one.getAttribute('aria-label')).toBe(
          'Permission needed: npm test per_1, full command not available',
        );
      });

      it('a card of several: each request its own command, and a summary of all of them; 1000 commands: the first 200 and "and 800 more"', async () => {
        await run(init({ messages: [] }));
        const commands: ViewCommand[] = [
          { parts: [{ text: 'npm test', kind: 'asked' }] },
          {
            parts: [
              { text: 'cd docs', kind: 'also' },
              { text: ' && ' },
              { text: 'npm run build', kind: 'asked' },
            ],
            also: ['cd docs'],
            asked: ['npm run build'],
          },
          { resources: ['git status'] },
        ];
        await pending(
          commandCard('per_1', commands, {
            group: ['per_2', 'per_3'],
            commandsAlso: 1,
            commandsMissing: 1,
          }),
        );
        const three = screen.getByRole('group', {
          name: 'Permission needed: 3 requests: shell, runs more than OpenCode asks about, full command not available',
        });
        expect(ofId(three, 'chat.permission-command-text')).toEqual([
          'npm test',
          'cd docs && npm run build',
        ]);
        expect(ofId(three, 'chat.permission-command-missing')).toHaveLength(1);
        expect(ofId(three, 'chat.permission-commands-summary')).toEqual([
          'Commands that run more than OpenCode asks about: 1. Commands not available in full: 1.',
        ]);
        await pending(
          commandCard(
            'per_1',
            Array.from({ length: 200 }, (_, index) => ({
              parts: [{ text: `task ${String(index)}`, kind: 'asked' as const }],
            })),
            {
              group: Array.from({ length: 999 }, (_, index) => `per_${String(index + 2)}`),
              moreCommands: 800,
            },
          ),
        );
        const many = screen.getByRole('group', {
          name: 'Permission needed: 1000 requests: shell',
        });
        const list = within(many).getByRole('list', { name: 'Runs' });
        expect(within(list).getAllByRole('listitem')).toHaveLength(201);
        expect(within(list).getAllByRole('listitem').at(-1)?.textContent).toBe('and 800 more');
        expect(ofId(many, 'chat.permission-commands-summary')).toEqual([]);
      });
    });

    describe('cards of several requests, many cards (#98)', () => {
      /** A card of the `n` reads of one step, `per_1` first. */
      const reads = (n: number, extra: Partial<Pending> = {}): Pending => ({
        id: 'per_1',
        kind: 'permission',
        text: 'read f1.ts, f2.ts',
        key: 'card-read',
        action: 'read',
        targets: Array.from({ length: n }, (_, index) => `f${String(index + 1)}.ts`),
        ...(n > 1
          ? { group: Array.from({ length: n - 1 }, (_, index) => `per_${String(index + 2)}`) }
          : {}),
        ...extra,
      });
      const ids = (n: number) =>
        Array.from({ length: n }, (_, index) => `per_${String(index + 1)}`);
      const named = (name: string) => screen.getByRole('group', { name });
      const count = () => root.querySelector('[data-oc-id="chat.pending-count"]')?.textContent;
      const announced = () => root.querySelector('[aria-live="assertive"]')?.textContent;

      it('1 request is a card of its own; 3 are one card: its count, every target, Allow all (3) and Save post the requests', async () => {
        await run(init({ messages: [] }));
        await pending(reads(1));
        expect(
          within(named('Permission needed: read f1.ts, f2.ts')).getByRole('button', {
            name: 'Allow once',
          }),
        ).toBeTruthy();
        await pending(reads(3, { canSave: true, patterns: ['f*.ts'] }));
        const three = named('Permission needed: 3 requests: read');
        expect(within(three).getByText('3 requests')).toBeTruthy();
        expect(
          within(three)
            .getAllByRole('listitem')
            .map((item) => item.textContent),
        ).toEqual(['f1.ts', 'f2.ts', 'f3.ts', 'f*.ts']);
        expect(within(three).queryByRole('button', { name: 'Allow once' })).toBeNull();
        posted = [];
        fireEvent.click(within(three).getByRole('button', { name: 'Allow all (3)' }));
        fireEvent.click(within(three).getByRole('button', { name: 'Save for this project' }));
        expect(posted).toEqual([
          command('allowOnce', { requests: ids(3) }),
          command('allowAndSave', { requests: ids(3) }),
        ]);
        // The pending count counts requests, not cards.
        expect(count()).toBeUndefined();
        await pending(reads(4));
        expect(count()).toBe('4 requests are waiting');
      });

      it('the deny step of a card that is the whole step names no list; with another tool in the step it names the card and the others', async () => {
        await run(init({ messages: [] }));
        await pending(reads(3));
        const three = named('Permission needed: 3 requests: read');
        posted = [];
        fireEvent.click(within(three).getByRole('button', { name: 'Deny...' }));
        expect(posted).toEqual([]);
        const step = within(three).getByRole('group', { name: 'Deny these 3 requests' });
        expect(within(step).queryByRole('list')).toBeNull();
        settle();
        fireEvent.click(within(step).getByRole('button', { name: 'Deny and stop' }));
        expect(posted).toEqual([command('deny', { request: 'per_1', step: ids(3) })]);
        // Another tool joins the step while the deny step is open: it names them all now.
        await pending(
          reads(3, { step: [{ id: 'per_9', action: 'shell', text: 'shell ls' }] }),
          card('per_9', { step: ids(3).map((id) => ({ id, action: 'read', text: `read ${id}` })) }),
        );
        const four = within(three).getByRole('group', {
          name: 'Deny all 4 requests of this step',
        });
        expect(
          within(four)
            .getAllByRole('listitem')
            .map((item) => item.textContent),
        ).toEqual(['3 requests: read', 'shell ls']);
        // The heading and list changed first; the button waits again, so a click meant for the
        // three reads does not deny the shell request as well.
        const wider = within(four).getByRole('button', { name: 'Deny and stop' });
        expect(wider.getAttribute('data-oc-state')).toBe('settling');
        posted = [];
        fireEvent.click(wider);
        expect(posted).toEqual([]);
        settle();
        fireEvent.click(wider);
        expect(posted).toEqual([command('deny', { request: 'per_1', step: [...ids(3), 'per_9'] })]);
        // The other card's step names the reads per tool too, not one line each.
        const shell = group('per_9');
        fireEvent.click(within(shell).getByRole('button', { name: 'Deny...' }));
        expect(
          within(within(shell).getByRole('group', { name: 'Deny all 4 requests of this step' }))
            .getAllByRole('listitem')
            .map((item) => item.textContent),
        ).toEqual(['npm test per_9', '3 requests: read']);
        // Several steps open at once, one per card: each its own.
        expect(root.querySelectorAll('[data-step]')).toHaveLength(2);
      });

      it('the card stays while its requests settle one by one: its deny step, feedback and focus stay', async () => {
        await run(init({ messages: [] }));
        await pending(reads(3));
        const three = named('Permission needed: 3 requests: read');
        fireEvent.click(within(three).getByRole('button', { name: 'Deny...' }));
        const feedback = within(three).getByRole('textbox', {
          name: 'Feedback for the agent (optional)',
        });
        fireEvent.input(feedback, { target: { value: 'Only the tests' } });
        expect(document.activeElement).toBe(feedback);
        // per_1 was answered: per_2 leads the same card.
        await pending({ ...reads(2), id: 'per_2', group: ['per_3'], sending: true });
        const two = named('Permission needed: 2 requests: read');
        expect(two).toBe(three);
        expect(document.activeElement).toBe(feedback);
        expect((feedback as HTMLTextAreaElement).value).toBe('Only the tests');
        expect(two.getAttribute('aria-busy')).toBe('true');
        expect(within(two).getByRole('group', { name: 'Deny these 2 requests' })).toBeTruthy();
        // Down to one: its heading follows; Cancel shows Allow once again.
        await pending({ ...reads(1), id: 'per_3' });
        expect(document.activeElement).toBe(feedback);
        fireEvent.click(
          within(within(three).getByRole('group', { name: 'Deny this request' })).getByRole(
            'button',
            { name: 'Cancel' },
          ),
        );
        expect(within(three).getByRole('button', { name: 'Allow once' })).toBeTruthy();
      });

      it('Allow all of a card that does not list all its commands asks first; confirmed, it says so (#135)', async () => {
        /** A shell card of `n` requests, its first 200 commands listed (`viewPending`). */
        const shell = (n: number, moreCommands?: number): Pending =>
          card('per_1', {
            key: 'card-shell',
            group: ids(n).slice(1),
            commands: Array.from({ length: Math.min(n, 200) }, (_, index) => ({
              parts: [{ text: `task ${String(index)}`, kind: 'asked' as const }],
            })),
            ...(moreCommands === undefined ? {} : { moreCommands, unlisted: moreCommands }),
          });
        await run(init({ messages: [] }));
        await pending(shell(203, 3));
        const big = named('Permission needed: 203 requests: shell');
        const allowAll = within(big).getByRole('button', { name: 'Allow all (203)' });
        posted = [];
        fireEvent.click(allowAll);
        expect(posted).toEqual([]);
        expect(big.getAttribute('data-oc-state')).toBe('confirming');
        const confirm = within(big).getByRole('group', {
          name: '3 commands are not shown. Allow all anyway?',
        });
        // Cancel has the focus: Enter there allows nothing.
        expect(document.activeElement).toBe(
          within(confirm).getByRole('button', { name: 'Cancel' }),
        );
        // Its button names how many it allows, and waits a moment before it does.
        const confirmed = within(confirm).getByRole('button', { name: 'Allow all 203' });
        expect(confirmed.className).toBe('oc-button');
        expect(confirmed.getAttribute('data-oc-state')).toBe('settling');
        fireEvent.click(confirmed);
        expect(posted).toEqual([]);
        fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
        await act(() => undefined);
        expect(within(big).queryByRole('group')).toBeNull();
        expect(document.activeElement).toBe(
          within(big).getByRole('button', { name: 'Allow all (203)' }),
        );
        // Escape cancels it too.
        fireEvent.click(within(big).getByRole('button', { name: 'Allow all (203)' }));
        fireEvent.keyDown(document.activeElement ?? big, { key: 'Escape' });
        await act(() => undefined);
        expect(within(big).queryByRole('group')).toBeNull();
        expect(posted).toEqual([]);
        // More requests join while it is open: its text and button say so, and it waits again; it
        // allows what it names, not what was there when it opened.
        fireEvent.click(within(big).getByRole('button', { name: 'Allow all (203)' }));
        settle();
        await pending(shell(205, 5));
        const grown = within(big).getByRole('group', {
          name: '5 commands are not shown. Allow all anyway?',
        });
        const five = within(grown).getByRole('button', { name: 'Allow all 205' });
        expect(five.getAttribute('data-oc-state')).toBe('settling');
        fireEvent.click(five);
        expect(posted).toEqual([]);
        settle();
        // One not shown: the singular.
        await pending(shell(201, 1));
        const one = within(big).getByRole('group', {
          name: '1 command is not shown. Allow all anyway?',
        });
        settle();
        // Confirmed: the requests it names, and that the user knew of the commands not shown.
        fireEvent.click(within(one).getByRole('button', { name: 'Allow all 201' }));
        expect(posted).toEqual([command('allowOnce', { requests: ids(201), unlisted: true })]);
        // Its requests settle until it lists every command: the confirmation closes by itself,
        // the focus goes to the card, never to a button that allows.
        await pending(shell(200));
        await act(() => undefined);
        expect(within(big).queryByRole('group')).toBeNull();
        expect(document.activeElement).toBe(big);
        const listed = within(big).getByRole('button', { name: 'Allow all (200)' });
        posted = [];
        fireEvent.click(listed);
        expect(posted).toEqual([command('allowOnce', { requests: ids(200) })]);
        // One request lists its command: Allow once, nothing to confirm.
        await pending(shell(1, 0));
        posted = [];
        fireEvent.click(within(big).getByRole('button', { name: 'Allow once' }));
        expect(posted).toEqual([command('allowOnce', { request: 'per_1' })]);
      });

      it('Allow all of another tool that does not show all its requests asks first, in requests (issue 135)', async () => {
        await run(init({ messages: [] }));
        // 300 reads: the card shows 200 targets.
        await pending(
          reads(300, { targets: ids(200), moreTargets: 100, unlisted: 100, key: 'card-reads' }),
        );
        const many = named('Permission needed: 300 requests: read');
        posted = [];
        fireEvent.click(within(many).getByRole('button', { name: 'Allow all (300)' }));
        expect(posted).toEqual([]);
        const confirm = within(many).getByRole('group', {
          name: '100 requests are not shown. Allow all anyway?',
        });
        settle();
        fireEvent.click(within(confirm).getByRole('button', { name: 'Allow all 300' }));
        expect(posted).toEqual([command('allowOnce', { requests: ids(300), unlisted: true })]);
        // One not shown: the singular.
        await pending(
          reads(201, { targets: ids(200), moreTargets: 1, unlisted: 1, key: 'card-reads' }),
        );
        expect(
          within(many).getByRole('group', { name: '1 request is not shown. Allow all anyway?' }),
        ).toBeTruthy();
      });

      it('Allow once of one request that does not show all its targets asks first too (issue 135)', async () => {
        await run(init({ messages: [] }));
        await pending(
          card('per_1', { action: 'read', targets: ids(200), moreTargets: 5, unlisted: 1 }),
        );
        const one = group('per_1');
        posted = [];
        fireEvent.click(within(one).getByRole('button', { name: 'Allow once' }));
        expect(posted).toEqual([]);
        // One request: it counts the targets it does not show, and asks without "all".
        const confirm = within(one).getByRole('group', {
          name: '5 targets are not shown. Allow anyway?',
        });
        settle();
        // Its button is Allow once; it names the request as the confirmation's.
        fireEvent.click(within(confirm).getByRole('button', { name: 'Allow once' }));
        expect(posted).toEqual([command('allowOnce', { requests: ['per_1'], unlisted: true })]);
        // Save of it likewise; 1 target is singular.
        await pending(
          card('per_2', {
            action: 'read',
            targets: ids(200),
            moreTargets: 1,
            unlisted: 1,
            canSave: true,
            patterns: ['src/*'],
          }),
        );
        const two = group('per_2');
        posted = [];
        fireEvent.click(within(two).getByRole('button', { name: 'Save for this project' }));
        expect(posted).toEqual([]);
        const save = within(two).getByRole('group', {
          name: '1 target is not shown. Save anyway?',
        });
        settle();
        fireEvent.click(within(save).getByRole('button', { name: 'Save for this project' }));
        expect(posted).toEqual([command('allowAndSave', { requests: ['per_2'], unlisted: true })]);
      });

      it('Save of a card that does not show all its patterns or requests asks first; it follows the card (issue 135)', async () => {
        const saving = (n: number, extra: Partial<Pending> = {}): Pending =>
          reads(n, {
            key: 'card-save',
            canSave: true,
            patterns: Array.from({ length: Math.min(n, 200) }, (_, i) => `src/${String(i)}/*`),
            ...(n > 200 ? { morePatterns: n - 200 } : {}),
            ...extra,
          });
        await run(init({ messages: [] }));
        // 0 and 1 not shown: 200 patterns of 2 requests, all shown: Save at once.
        await pending(saving(2, { patterns: ['src/*'] }));
        const card = named('Permission needed: 2 requests: read');
        posted = [];
        fireEvent.click(within(card).getByRole('button', { name: 'Save for this project' }));
        expect(posted).toEqual([command('allowAndSave', { requests: ids(2) })]);
        // 205 patterns of 205 requests, 5 of them not shown either.
        await pending(saving(205, { unlisted: 5 }));
        posted = [];
        fireEvent.click(within(card).getByRole('button', { name: 'Save for this project' }));
        expect(posted).toEqual([]);
        expect(card.getAttribute('data-oc-state')).toBe('confirming');
        const confirm = within(card).getByRole('group', {
          name: '5 patterns are not shown. 5 requests are not shown. Save anyway?',
        });
        // Cancel has the focus: Enter there saves nothing.
        expect(document.activeElement).toBe(
          within(confirm).getByRole('button', { name: 'Cancel' }),
        );
        const save = within(confirm).getByRole('button', { name: 'Save all 205' });
        expect(save.getAttribute('data-oc-state')).toBe('settling');
        fireEvent.click(save);
        expect(posted).toEqual([]);
        settle();
        // More come while it is open: it shows them and waits again; it saves what it names.
        await pending(saving(1000, { unlisted: 800 }));
        const more = within(card).getByRole('group', {
          name: '800 patterns are not shown. 800 requests are not shown. Save anyway?',
        });
        const all = within(more).getByRole('button', { name: 'Save all 1000' });
        expect(all.getAttribute('data-oc-state')).toBe('settling');
        fireEvent.click(all);
        expect(posted).toEqual([]);
        settle();
        // One pattern not shown, all requests shown: the singular, patterns only.
        await pending(saving(201));
        const one = within(card).getByRole('group', {
          name: '1 pattern is not shown. Save anyway?',
        });
        settle();
        fireEvent.click(within(one).getByRole('button', { name: 'Save all 201' }));
        expect(posted).toEqual([command('allowAndSave', { requests: ids(201), unlisted: true })]);
        // Cancel and Escape close it, the focus back on Save.
        fireEvent.click(within(one).getByRole('button', { name: 'Cancel' }));
        await act(() => undefined);
        expect(within(card).queryByRole('group')).toBeNull();
        expect(document.activeElement).toBe(
          within(card).getByRole('button', { name: 'Save for this project' }),
        );
        // The card shows all again while it is open: it closes, the focus on the card.
        fireEvent.click(within(card).getByRole('button', { name: 'Save for this project' }));
        await pending(saving(200));
        await act(() => undefined);
        expect(within(card).queryByRole('group')).toBeNull();
        expect(document.activeElement).toBe(card);
        // Save no longer offered while it is open: it closes too.
        await pending(saving(201));
        fireEvent.click(within(card).getByRole('button', { name: 'Save for this project' }));
        await pending(saving(201, { canSave: undefined }));
        await act(() => undefined);
        expect(within(card).queryByRole('group')).toBeNull();
      });

      it('keyboard: Save of a card that does not show all opens its confirmation; a held key does not save', async () => {
        await run(init({ messages: [] }));
        await pending(
          reads(3, { canSave: true, patterns: ['src/*'], morePatterns: 1, key: 'card-save' }),
        );
        const card = named('Permission needed: 3 requests: read');
        card.focus();
        posted = [];
        const save = () => host({ type: 'run', protocol: PROTOCOL, action: 'allowAndSave' });
        await save();
        await save();
        expect(posted).toEqual([]);
        expect(
          within(card).getByRole('group', { name: '1 pattern is not shown. Save anyway?' }),
        ).toBeTruthy();
        settle();
        await save();
        expect(posted).toEqual([command('allowAndSave', { requests: ids(3), unlisted: true })]);
      });

      it('announces a new card at once, and a card that grows once more with its count when no request has joined it for a second; more than three new cards at once as the number of requests', async () => {
        await run(init({ messages: [] }));
        await pending();
        const said = () =>
          root.querySelector('[data-oc-id="chat.pending-announcement"]') ?? undefined;
        await pending(reads(1));
        expect(announced()).toBe('Permission needed: read f1.ts, f2.ts');
        const first = said();
        // 29 more join one by one: nothing is said on each of them.
        for (let n = 2; n <= 30; n++) {
          await pending(reads(n));
          await act(() => {
            vi.advanceTimersByTime(ANNOUNCE_GROWN_MS / 2);
          });
        }
        expect(said()).toBe(first);
        await act(() => {
          vi.advanceTimersByTime(ANNOUNCE_GROWN_MS / 2 - 1);
        });
        expect(said()).toBe(first);
        // Then once, with the count it has.
        await act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(announced()).toBe('Permission needed: 30 requests: read');
        const grown = said();
        await act(() => {
          vi.advanceTimersByTime(ANNOUNCE_GROWN_MS * 3);
        });
        expect(said()).toBe(grown);
        // Its first request settles: the card stays, nothing new to say.
        await pending({ ...reads(30), id: 'per_2', group: ids(30).slice(2) });
        await act(() => {
          vi.advanceTimersByTime(ANNOUNCE_GROWN_MS * 2);
        });
        expect(said()).toBe(grown);
        // Another step of reads: a new card, with four others.
        const other = { ...reads(2), key: 'card-other' };
        await pending(other, card('per_a'), card('per_b'), card('per_c'), card('per_d'));
        expect(announced()).toBe('6 requests are waiting');
        // Nothing new: nothing said.
        const many = said();
        await pending(other, card('per_a'));
        await act(() => {
          vi.advanceTimersByTime(ANNOUNCE_GROWN_MS * 2);
        });
        expect(said()).toBe(many);
        // A card that grows and goes before the second is up: nothing said about it.
        await pending({ ...reads(3), key: 'card-other' }, card('per_a'));
        await pending(card('per_a'));
        await act(() => {
          vi.advanceTimersByTime(ANNOUNCE_GROWN_MS * 2);
        });
        expect(said()).toBe(many);
      });

      it('a list that scrolls is one tab stop, one that does not is none', async () => {
        // jsdom lays nothing out: a list is as high as its content says.
        let content = 400;
        const list = HTMLUListElement.prototype;
        Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => content });
        Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => 100 });
        try {
          await run(init({ messages: [] }));
          await pending(reads(30));
          const targets = within(named('Permission needed: 30 requests: read')).getByRole('list', {
            name: 'Asks for',
          });
          expect(targets.getAttribute('tabindex')).toBe('0');
          expect(targets.querySelectorAll('[tabindex]')).toHaveLength(0);
          content = 100;
          await pending(reads(2));
          expect(targets.hasAttribute('tabindex')).toBe(false);
        } finally {
          Reflect.deleteProperty(list, 'scrollHeight');
          Reflect.deleteProperty(list, 'clientHeight');
        }
      });

      it('focusNext scrolls the card into view; the answer commands answer the focused card with all its requests', async () => {
        const scrolled: Element[] = [];
        // jsdom has no `scrollIntoView`.
        const proto = Element.prototype as { scrollIntoView?: unknown };
        const before = Object.getOwnPropertyDescriptor(proto, 'scrollIntoView');
        Object.defineProperty(proto, 'scrollIntoView', {
          configurable: true,
          writable: true,
          value(this: Element) {
            scrolled.push(this);
          },
        });
        const scrollIntoView = {
          mockRestore: () => {
            if (before) Object.defineProperty(proto, 'scrollIntoView', before);
            else Reflect.deleteProperty(proto, 'scrollIntoView');
          },
        };
        try {
          await run(init({ messages: [] }));
          await pending(card('per_a'), reads(3));
          await host({ type: 'run', protocol: PROTOCOL, action: 'focusNext' });
          await host({ type: 'run', protocol: PROTOCOL, action: 'focusNext' });
          const three = named('Permission needed: 3 requests: read');
          expect(document.activeElement).toBe(three);
          expect(scrolled.at(-1)).toBe(three);
          posted = [];
          await host({ type: 'run', protocol: PROTOCOL, action: 'allowOnce' });
          expect(posted).toEqual([command('allowOnce', { requests: ids(3) })]);
        } finally {
          scrollIntoView.mockRestore();
        }
      });

      it('a field or button that gets the focus scrolls into view whole, with the room for its ring (issue 117)', async () => {
        const scrolled: { element: Element; options: unknown }[] = [];
        // jsdom has no `scrollIntoView`.
        const proto = Element.prototype as { scrollIntoView?: unknown };
        const before = Object.getOwnPropertyDescriptor(proto, 'scrollIntoView');
        Object.defineProperty(proto, 'scrollIntoView', {
          configurable: true,
          writable: true,
          value(this: Element, options: unknown) {
            scrolled.push({ element: this, options });
          },
        });
        try {
          await run(init({ messages: [] }));
          await pending(card('per_a'));
          const one = named('Permission needed: npm test per_a');
          // The deny step's field takes the focus as the step opens (#135).
          fireEvent.click(within(one).getByRole('button', { name: 'Deny...' }));
          await act(() => undefined);
          const feedback = within(one).getByRole('textbox');
          expect(document.activeElement).toBe(feedback);
          expect(scrolled.at(-1)).toEqual({
            element: feedback,
            options: { block: 'nearest', inline: 'nearest' },
          });
          fireEvent.click(within(one).getByRole('button', { name: 'Cancel' }));
          await act(() => undefined);
          const allow = within(one).getByRole('button', { name: 'Allow once' });
          // Taller than the list: its start.
          const list = root.querySelector('[data-oc-id="chat.pending-cards"]');
          Object.defineProperty(list, 'clientHeight', { configurable: true, value: 40 });
          Object.defineProperty(allow, 'offsetHeight', { configurable: true, value: 100 });
          await act(() => {
            allow.focus();
          });
          expect(scrolled.at(-1)).toEqual({
            element: allow,
            options: { block: 'start', inline: 'nearest' },
          });
          // A card is brought into view by `focusCard`, not twice.
          scrolled.length = 0;
          await act(() => {
            named('Permission needed: npm test per_a').focus();
          });
          expect(scrolled).toEqual([]);
        } finally {
          if (before) Object.defineProperty(proto, 'scrollIntoView', before);
          else Reflect.deleteProperty(proto, 'scrollIntoView');
        }
      });

      it('very large: 1000 cards, and a card of 500 requests whose Allow all posts all 500', async () => {
        await run(init({ messages: [] }));
        await pending(...Array.from({ length: 1000 }, (_, index) => card(`per_${String(index)}`)));
        expect(root.querySelectorAll('[data-oc-id="chat.permission-card"]')).toHaveLength(1000);
        expect(count()).toBe('1000 requests are waiting');
        // The host posts the first 200 targets and how many more (`viewPending`).
        await pending({ ...reads(500), targets: reads(200).targets, moreTargets: 300 });
        const big = named('Permission needed: 500 requests: read');
        const items = within(big).getAllByRole('listitem');
        expect(items).toHaveLength(201);
        expect(items.at(-1)?.textContent).toBe('and 300 more');
        expect(items.at(-1)?.getAttribute('data-oc-id')).toBe('chat.permission-more');
        posted = [];
        fireEvent.click(within(big).getByRole('button', { name: 'Allow all (500)' }));
        expect(posted).toEqual([command('allowOnce', { requests: ids(500) })]);
      });

      it('very large: a deny of a step of more than 1000 requests posts nothing and says why, where errors show', async () => {
        await run(init({ messages: [] }));
        // 1001 reads of one step: a card of 1000 and one of 1, each naming the other as its step.
        const rest = { id: 'per_1001', action: 'read', text: 'read f1001.ts' };
        await pending(
          reads(MAX_STEP, { step: [rest] }),
          card('per_1001', {
            key: 'card-read#1',
            action: 'read',
            step: ids(MAX_STEP).map((id) => ({ id, action: 'read', text: `read ${id}` })),
          }),
        );
        for (const name of [
          'Permission needed: 1000 requests: read',
          'Permission needed: npm test per_1001',
        ]) {
          posted = [];
          fireEvent.click(within(named(name)).getByRole('button', { name: 'Deny...' }));
          expect(posted).toEqual([]);
          expect(named(name).querySelector('[data-step]')).toBeNull();
          expect(root.querySelector('[data-oc-id="chat.action-error"]')?.textContent).toContain(
            'More than 1000 requests of this step are waiting: they cannot be denied at once. Use Stop to end the turn.',
          );
        }
        // 1000 in all can go: the step, then the deny with all 1000.
        await pending(reads(MAX_STEP - 1, { step: [rest] }));
        const card999 = named('Permission needed: 999 requests: read');
        fireEvent.click(within(card999).getByRole('button', { name: 'Deny...' }));
        posted = [];
        expect(
          within(card999).getByRole('group', { name: 'Deny all 1000 requests of this step' }),
        ).toBeTruthy();
        settle();
        fireEvent.click(within(card999).getByRole('button', { name: 'Deny and stop' }));
        expect(posted).toEqual([
          command('deny', { request: 'per_1', step: [...ids(MAX_STEP - 1), 'per_1001'] }),
        ]);
      });
    });

    it('keyboard: focusNext walks the cards and wraps, the answer commands answer the focused card, and the focus moves on when a card goes', async () => {
      await run(init({ messages: [] }));
      await pending(card('per_1'), card('per_2'));
      const runAction = (action: 'focusNext' | 'allowOnce' | 'allowAndSave' | 'deny') =>
        host({ type: 'run', protocol: PROTOCOL, action });
      await runAction('focusNext');
      expect(document.activeElement).toBe(group('per_1'));
      await runAction('focusNext');
      expect(document.activeElement).toBe(group('per_2'));
      await runAction('focusNext');
      expect(document.activeElement).toBe(group('per_1'));
      // Tab reaches the card's buttons, as any button.
      within(group('per_1')).getByRole('button', { name: 'Allow once' }).focus();
      posted = [];
      await runAction('allowOnce');
      expect(posted).toEqual([command('allowOnce', { request: 'per_1' })]);
      // Not offered: Save for this project answers nothing, and says so.
      posted = [];
      await runAction('allowAndSave');
      expect(posted).toEqual([]);
      expect(screen.getByRole('alert').textContent).toBe(
        'Save for this project is not offered for this request.',
      );
      // Without a focused card nothing is answered: the first card gets the focus.
      screen.getByRole('textbox', { name: /^(Ask OpenCode|Queue a message)/ }).focus();
      await runAction('deny');
      expect(posted.filter((message) => (message as { type: string }).type === 'command')).toEqual(
        [],
      );
      expect(document.activeElement).toBe(group('per_1'));
      // The card answered goes: the one after it takes the focus, the first when it was the
      // last, then the input box.
      await pending(card('per_1'), card('per_2'), card('per_3'));
      group('per_2').focus();
      await pending(card('per_1'), card('per_3'));
      expect(document.activeElement).toBe(group('per_3'));
      await pending(card('per_1'));
      expect(document.activeElement).toBe(group('per_1'));
      await pending();
      await act(() => undefined);
      expect(document.activeElement).toBe(
        screen.getByRole('textbox', { name: /^(Ask OpenCode|Queue a message)/ }),
      );
    });

    it('keyboard: the answer commands never skip a step the button would open (#135)', async () => {
      await run(init({ messages: [] }));
      await pending(
        card('per_1', { canSave: true, patterns: ['npm test *'] }),
        card('per_2', {
          key: 'card-shell',
          group: ['per_3'],
          commands: [{ parts: [{ text: 'npm test per_2', kind: 'asked' }] }],
          moreCommands: 1,
          unlisted: 1,
        }),
      );
      const runAction = (action: 'allowOnce' | 'allowAndSave' | 'deny') =>
        host({ type: 'run', protocol: PROTOCOL, action });
      const commands = () =>
        posted.filter((message) => (message as { type: string }).type === 'command');
      // Deny opens the deny step; run again, it denies from the step.
      group('per_1').focus();
      posted = [];
      await runAction('deny');
      expect(commands()).toEqual([]);
      const step = within(group('per_1')).getByRole('group', { name: 'Deny this request' });
      expect(document.activeElement).toBe(within(step).getByRole('textbox'));
      // A held keybinding runs it again and again: it opened the step, it never answers from it.
      for (let repeat = 0; repeat < 30; repeat++) {
        await act(() => {
          vi.advanceTimersByTime(GRANT_SETTLE_MS / 10);
        });
        await runAction('deny');
      }
      expect(commands()).toEqual([]);
      expect(within(group('per_1')).getByRole('group', { name: 'Deny this request' })).toBe(step);
      settle();
      // Another answer of the card while its step is open: nothing, and it says why.
      await runAction('allowAndSave');
      await runAction('allowOnce');
      expect(commands()).toEqual([]);
      expect(screen.getByRole('alert').textContent).toBe(
        'Finish or cancel the open step of this card first.',
      );
      settle();
      await runAction('deny');
      expect(commands()).toEqual([command('deny', { request: 'per_1' })]);
      // Allow once of a card that does not list all its commands opens its confirmation; run
      // again, it allows, saying so.
      const shell = screen.getByRole('group', { name: 'Permission needed: 2 requests: shell' });
      shell.focus();
      posted = [];
      await runAction('allowOnce');
      expect(commands()).toEqual([]);
      expect(
        within(shell).getByRole('group', { name: '1 command is not shown. Allow all anyway?' }),
      ).toBeTruthy();
      await runAction('allowOnce');
      expect(commands()).toEqual([]);
      settle();
      await runAction('allowOnce');
      expect(commands()).toEqual([
        command('allowOnce', { requests: ['per_2', 'per_3'], unlisted: true }),
      ]);
    });

    it('keyboard: a held key answers no card after the first, nor from a step it opened, until let go (#135)', async () => {
      await run(init({ messages: [] }));
      const runAction = (action: 'allowOnce' | 'deny') =>
        host({ type: 'run', protocol: PROTOCOL, action });
      const commands = () =>
        posted.filter((message) => (message as { type: string }).type === 'command');
      /** The keybinding's key (Ctrl+Alt+Y): a keydown, then the command it runs. */
      const press = (repeat = false) => {
        const target = document.activeElement ?? document.body;
        fireEvent.keyDown(target, { key: 'Control', code: 'ControlLeft', ctrlKey: true, repeat });
        fireEvent.keyDown(target, { key: 'y', code: 'KeyY', ctrlKey: true, altKey: true, repeat });
      };
      const release = () => {
        fireEvent.keyUp(document.activeElement ?? document.body, { key: 'y', code: 'KeyY' });
      };
      /** Later than the time window: only the held key keeps the run from answering. */
      const later = async () => {
        await act(() => {
          vi.advanceTimersByTime(1000);
        });
      };
      // Allow once held over 3 cards: the first press answers the first card; the focus moves
      // to the next, and the 30 repeats answer none of them, 1 s apart or not.
      await pending(card('per_1'), card('per_2'), card('per_3'));
      group('per_1').focus();
      posted = [];
      press();
      await runAction('allowOnce');
      expect(commands()).toEqual([command('allowOnce', { request: 'per_1' })]);
      await pending(card('per_2'), card('per_3'));
      expect(document.activeElement).toBe(group('per_2'));
      for (let repeat = 0; repeat < 30; repeat++) {
        if (repeat % 2 === 0) await later();
        press(true);
        await runAction(repeat % 3 === 0 ? 'deny' : 'allowOnce');
      }
      // Deny may open its step, but nothing answers from it.
      expect(commands()).toEqual([command('allowOnce', { request: 'per_1' })]);
      expect(document.activeElement?.closest('[data-request]')).toBe(group('per_2'));
      // Let go, then press again: it answers.
      release();
      await later();
      press();
      await runAction('deny');
      expect(commands()).toEqual([
        command('allowOnce', { request: 'per_1' }),
        command('deny', { request: 'per_2' }),
      ]);
      await pending(card('per_3'));
      // Deny held: it opens the step; its first repeat 1 s later does not deny from it.
      release();
      await later();
      group('per_3').focus();
      posted = [];
      press();
      await runAction('deny');
      const step = within(group('per_3')).getByRole('group', { name: 'Deny this request' });
      await later();
      press(true);
      await runAction('deny');
      expect(commands()).toEqual([]);
      expect(within(group('per_3')).getByRole('group', { name: 'Deny this request' })).toBe(step);
      // Leaving the webview lets go of all keys (their keyup goes elsewhere).
      fireEvent.blur(window);
      await later();
      press();
      await runAction('deny');
      expect(commands()).toEqual([command('deny', { request: 'per_3' })]);
    });

    it('the Quick Pick or a notification\'s "Open" lands on the first card, whatever has the focus, else on the input box (SPEC-SES-04 AC-1)', async () => {
      await run(init({ messages: [] }));
      await pending(card('per_1'), card('per_2'));
      const first = () =>
        host({ type: 'run', protocol: PROTOCOL, action: 'focusNext', first: true });
      group('per_2').focus();
      await first();
      expect(document.activeElement).toBe(group('per_1'));
      await first();
      expect(document.activeElement).toBe(group('per_1'));
      // Only a question waits: its card (SPEC-PERM-05).
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: {
          ...init().session,
          busy: true,
          pending: [{ id: 'que_1', kind: 'question', text: 'Which file?' }],
        },
      });
      await first();
      expect(document.activeElement).toBe(
        screen.getByRole('group', { name: 'Question waiting: Which file?' }),
      );
      // Nothing waits: the input box.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, busy: true, pending: [] },
      });
      await first();
      await act(() => undefined);
      expect(document.activeElement).toBe(
        screen.getByRole('textbox', { name: /^(Ask OpenCode|Queue a message)/ }),
      );
    });

    it('a tool call keeps a note when its request was answered without this window (SPEC-PERM-08)', async () => {
      const tool = MESSAGES[1]?.parts?.[2] as ViewTool;
      await run(
        init({
          messages: [
            {
              id: 'msg_2',
              role: 'assistant',
              parts: [
                { ...tool, id: 'call_a', permissionNote: 'answered-elsewhere' },
                { ...tool, id: 'call_b', permissionNote: 'withdrawn' },
                { ...tool, id: 'call_c', permissionNote: 'saved-approval' },
              ],
            },
          ],
        }),
      );
      expect(screen.getByText('Answered in another client')).toBeTruthy();
      expect(screen.getByText('Withdrawn')).toBeTruthy();
      expect(screen.getByText('Allowed by your saved approval')).toBeTruthy();
      // What the history had when it opened is not said; a new note is, politely.
      const polite = () => root.querySelector('[data-oc-id="chat.announcer"]')?.textContent;
      expect(polite()).toBe('');
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        messages: [
          {
            id: 'msg_2',
            role: 'assistant',
            parts: [
              { ...tool, id: 'call_a', permissionNote: 'answered-elsewhere' },
              { ...tool, id: 'call_b', permissionNote: 'withdrawn' },
              { ...tool, id: 'call_c', permissionNote: 'saved-approval' },
              { ...tool, id: 'call_d', name: 'subagent', permissionNote: 'withdrawn' },
            ],
          },
        ],
      });
      expect(polite()).toBe('Permission request for subagent src/a.ts: Withdrawn');
    });
  });

  describe('model and agent pickers (SPEC-CFG-07, FR-CFG-01, FR-CFG-02)', () => {
    const agentsOf = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ name: `agent-${String(index)}` }));
    const agentList = (list: { name: string; description?: string }[], more?: number) => ({
      list,
      ...(more === undefined ? {} : { more }),
    });
    const known = (
      extra: Record<string, unknown> = {},
      agents: ViewAgentList = {
        list: [{ name: 'build', description: 'Builds' }, { name: 'plan' }],
      },
    ) =>
      init({
        session: {
          ...init().session,
          agent: 'build',
          model: 'm1',
          agentPicker: true,
          ...extra,
        },
        agents,
        messages: [],
      });
    const agentPicker = () => screen.getByRole('button', { name: /^Agent: / });
    const modelPicker = () => screen.getByRole('button', { name: /^Model: / });
    const keys = (...names: string[]) => {
      for (const key of names) fireEvent.keyDown(document.activeElement ?? document.body, { key });
    };
    const command = (agent: string) => ({
      type: 'command',
      command: WEBVIEW_ACTIONS.selectAgent.command,
      sessionID: 'ses_a',
      agent,
    });

    it('no picker without the agent list of the host: the header stays plain text', async () => {
      await run(
        init({ session: { ...init().session, agent: 'build', model: 'm1' }, messages: [] }),
      );
      expect(screen.queryByRole('button', { name: /^Agent: / })).toBeNull();
      expect(screen.queryByRole('button', { name: /^Model: / })).toBeNull();
      expect(root.querySelector('button[data-oc-id="chat.agent"]')).toBeNull();
      expect(root.querySelector('button[data-oc-id="chat.model"]')).toBeNull();
    });

    it("no picker with only half of it: the list without the flag of the session (a subagent's chat), or the flag without the list (not sent yet)", async () => {
      await run({ ...known({ agentPicker: undefined }) });
      expect(screen.queryByRole('button', { name: /^Agent: / })).toBeNull();
      expect(root.querySelector('button[data-oc-id="chat.agent"]')).toBeNull();
      await host(init({ session: { ...known().session }, messages: [] }));
      expect(screen.queryByRole('button', { name: /^Agent: / })).toBeNull();
      await host({ type: 'patch', protocol: PROTOCOL, agents: { list: [{ name: 'build' }] } });
      expect(screen.getByRole('button', { name: /^Agent: / })).toBeTruthy();
    });

    it('two buttons that say the agent and the model as the host sends them, and that a switch applies later', async () => {
      await run(known({ modelLabel: 'Model One (high)' }));
      expect(agentPicker().textContent).toBe('Build');
      expect(agentPicker().getAttribute('aria-haspopup')).toBe('listbox');
      expect(agentPicker().getAttribute('aria-expanded')).toBe('false');
      expect(agentPicker().getAttribute('aria-label')).toBe('Agent: Build');
      expect(agentPicker().title).toBe('Agent: Build\nApplies from the next model step.');
      expect(modelPicker().textContent).toBe('Model One (high)');
      expect(modelPicker().getAttribute('aria-label')).toBe('Model: Model One (high)');
      expect(modelPicker().title).toContain('Applies from the next model step.');
      // A session without a model or an agent yet: the default.
      await host(known({ agent: undefined, model: undefined }));
      expect(agentPicker().textContent).toBe('Default agent');
      expect(modelPicker().textContent).toBe('Default model');
    });

    it('the model button, and the header model, open the model list and ask the host for the models (issue 204)', async () => {
      // The list itself: model-list.test.tsx.
      await run(known());
      posted = [];
      fireEvent.click(modelPicker());
      await act(() => undefined);
      expect(screen.getByRole('combobox', { name: 'Filter models' })).toBeTruthy();
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Filter models' }), { key: 'Escape' });
      await act(() => undefined);
      fireEvent.click(root.querySelector('button[data-oc-id="chat.model"]') as HTMLElement);
      await act(() => undefined);
      expect(posted).toEqual([
        { type: 'modelsQuery', sessionID: 'ses_a', seq: 0 },
        { type: 'modelsQuery', sessionID: 'ses_a', seq: 1 },
      ]);
    });

    it('the keyboard: Down opens the list on the current agent, Down and Enter choose the other; the focus returns', async () => {
      await run(known());
      agentPicker().focus();
      keys('ArrowDown');
      await act(() => undefined);
      const list = screen.getByRole('listbox', { name: 'Agent' });
      expect(document.activeElement).toBe(list);
      const options = within(list).getAllByRole('option');
      expect(options.map((option) => option.getAttribute('aria-selected'))).toEqual([
        'true',
        'false',
      ]);
      expect(options[0]?.textContent).toContain('Builds');
      keys('ArrowDown');
      await act(() => undefined);
      posted = [];
      keys('Enter');
      await act(() => undefined);
      expect(posted).toEqual([command('plan')]);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(document.activeElement).toBe(agentPicker());
      // The picker shows the agent the host sends, not the one chosen.
      expect(agentPicker().textContent).toBe('Build');
    });

    it('Escape closes without choosing; a click on an option chooses it; the header agent opens the list', async () => {
      await run(known());
      fireEvent.click(agentPicker());
      await act(() => undefined);
      keys('Escape');
      await act(() => undefined);
      expect(screen.queryByRole('listbox')).toBeNull();
      posted = [];
      fireEvent.click(root.querySelector('button[data-oc-id="chat.agent"]') as HTMLElement);
      await act(() => undefined);
      expect(screen.getByRole('listbox', { name: 'Agent' })).toBeTruthy();
      fireEvent.click(screen.getByRole('option', { name: /Plan/ }));
      await act(() => undefined);
      expect(posted).toEqual([command('plan')]);
    });

    it('with no agents (0) the picker says so and does not open; with one (1) it lists it', async () => {
      await run(known({}, { list: [] }));
      expect(agentPicker().getAttribute('aria-disabled')).toBe('true');
      expect(agentPicker().title).toBe('Agent: Build\nNo agents available.');
      fireEvent.click(agentPicker());
      await act(() => undefined);
      expect(screen.queryByRole('listbox')).toBeNull();
      await host(known({}, agentList(agentsOf(1))));
      fireEvent.click(agentPicker());
      await act(() => undefined);
      expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1);
    });

    it('lists 200 agents and says how many more are not shown; a name of 200 characters stays one option', async () => {
      const long = 'n'.repeat(200);
      await run(known({ agent: long }, agentList([{ name: long }, ...agentsOf(199)], 1000)));
      fireEvent.click(agentPicker());
      await act(() => undefined);
      const list = screen.getByRole('listbox');
      const options = within(list).getAllByRole('option');
      expect(options).toHaveLength(200);
      expect(options[0]?.getAttribute('aria-selected')).toBe('true');
      expect(list.textContent).toContain('1000 more agents are not listed.');
      // The note is no option: the list is described by it, so a screen reader announces it.
      const note = document.getElementById(list.getAttribute('aria-describedby') ?? 'none');
      expect(note?.textContent).toBe('1000 more agents are not listed.');
      expect(options.every((option) => !note?.contains(option))).toBe(true);
      keys('End');
      await act(() => undefined);
      expect(list.getAttribute('aria-activedescendant')).toBe(options[199]?.id);
    });

    it('a list without a note has no description; the focus goes back to the button that opened it', async () => {
      await run(known());
      const header = root.querySelector<HTMLElement>('button[data-oc-id="chat.agent"]');
      header?.focus();
      fireEvent.click(header as HTMLElement);
      await act(() => undefined);
      expect(screen.getByRole('listbox').getAttribute('aria-describedby')).toBeNull();
      keys('Escape');
      await act(() => undefined);
      expect(document.activeElement).toBe(header);
      // From the toolbar button it goes back to the toolbar button.
      agentPicker().focus();
      fireEvent.click(agentPicker());
      await act(() => undefined);
      keys('Escape');
      await act(() => undefined);
      expect(document.activeElement).toBe(agentPicker());
    });

    it('keeps the active agent in the list when it shrinks while the list is open', async () => {
      await run(known({}, agentList(agentsOf(5))));
      fireEvent.click(agentPicker());
      await act(() => undefined);
      keys('End');
      await act(() => undefined);
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        agents: { list: [{ name: 'only' }] },
      });
      const list = screen.getByRole('listbox');
      const options = within(list).getAllByRole('option');
      expect(options).toHaveLength(1);
      expect(list.getAttribute('aria-activedescendant')).toBe(options[0]?.id);
      posted = [];
      keys('Enter');
      await act(() => undefined);
      expect(posted).toEqual([command('only')]);
    });

    it('closes the list when the host sends no agents any more, while it is open', async () => {
      await run(known());
      fireEvent.click(agentPicker());
      await act(() => undefined);
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        agents: { list: [] },
      });
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('closes the list when the session loses the picker (deleted) while it is open, and an agent list in a patch alone keeps the rest', async () => {
      await run(known());
      fireEvent.click(agentPicker());
      await act(() => undefined);
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...known().session, presence: 'deleted', agentPicker: undefined },
      });
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(screen.queryByRole('button', { name: /^Agent: / })).toBeNull();
      expect(root.querySelector('button[data-oc-id="chat.agent"]')).toBeNull();
    });

    it('a patch without the list keeps the picker and its list; a new init without it takes it away (hidden, then shown without)', async () => {
      await run(known());
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...known().session, busy: true },
      });
      fireEvent.click(agentPicker());
      await act(() => undefined);
      expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2);
      await host(init({ session: { ...known().session }, messages: [] }));
      expect(screen.queryByRole('button', { name: /^Agent: / })).toBeNull();
    });

    it('works while a turn runs: the buttons stay enabled', async () => {
      await run(known({ busy: true, status: 'working' }));
      expect(agentPicker().getAttribute('aria-disabled')).toBeNull();
      expect((agentPicker() as HTMLButtonElement).disabled).toBe(false);
      expect((modelPicker() as HTMLButtonElement).disabled).toBe(false);
    });

    it('in German', async () => {
      const de = read('l10n/bundle.l10n.de.json');
      await run(init({ ...known(), strings: strings(de), language: 'de' }));
      expect(screen.getByRole('button', { name: /^Agent: / }).textContent).toBe('Build');
      expect(screen.getByRole('button', { name: /^Modell: / }).textContent).toBe('m1');
    });
  });

  describe('approval mode (SPEC-PERM-01, -04)', () => {
    const known = (approval?: 'asConfigured' | 'unattended') =>
      init({ session: { ...init().session, ...(approval ? { approval } : {}) }, messages: [] });
    const picker = () => screen.getByRole('button', { name: /^Approval: / });
    const command = (mode: string) => ({
      type: 'command',
      command: WEBVIEW_ACTIONS.setApprovalMode.command,
      sessionID: 'ses_a',
      mode,
    });
    const keys = (...names: string[]) => {
      for (const key of names) fireEvent.keyDown(document.activeElement ?? document.body, { key });
    };

    it('no picker without a mode from the host; with one a button that says the mode and opens a listbox', async () => {
      await run(known());
      expect(screen.queryByRole('button', { name: /^Approval: / })).toBeNull();
      await host(known('asConfigured'));
      expect(picker().textContent).toBe('As configured');
      expect(picker().getAttribute('aria-haspopup')).toBe('listbox');
      expect(picker().getAttribute('aria-expanded')).toBe('false');
      expect(picker().getAttribute('aria-label')).toBe('Approval: As configured');
      expect(picker().title).toBe(
        'Approval: As configured\nYou answer every request OpenCode is configured to ask about.',
      );
      expect(screen.queryByRole('listbox')).toBeNull();
      // Not unattended: no badge in the header.
      expect(root.querySelector('[data-oc-id="chat.unattended-badge"]')).toBeNull();
    });

    it('the keyboard: Down opens the list on the current mode, Down and Enter choose the other; the focus goes back to the button', async () => {
      await run(known('asConfigured'));
      picker().focus();
      keys('ArrowDown');
      await act(() => undefined);
      const list = screen.getByRole('listbox', { name: 'Approval mode' });
      expect(document.activeElement).toBe(list);
      expect(picker().getAttribute('aria-expanded')).toBe('true');
      expect(picker().getAttribute('aria-controls')).toBe(list.id);
      const options = within(list).getAllByRole('option');
      expect(options.map((option) => option.getAttribute('aria-selected'))).toEqual([
        'true',
        'false',
      ]);
      expect(list.getAttribute('aria-activedescendant')).toBe(options[0]?.id);
      expect(options[1]?.textContent).toContain(
        'Every request OpenCode asks about is approved once, automatically. Deny rules stay.',
      );
      keys('ArrowDown', 'ArrowDown');
      await act(() => undefined);
      expect(list.getAttribute('aria-activedescendant')).toBe(options[1]?.id);
      posted = [];
      keys('Enter');
      await act(() => undefined);
      expect(posted).toEqual([command('unattended')]);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(document.activeElement).toBe(picker());
      // The picker shows the mode the host sends, not the one chosen.
      expect(picker().textContent).toBe('As configured');
    });

    it('Home, End, Space; Escape and Shift+Tab close without choosing; Tab moves on and the list closes as the focus leaves; the mode it shows chosen again goes to the host', async () => {
      await run(known('asConfigured'));
      picker().focus();
      keys('ArrowUp');
      await act(() => undefined);
      const list = screen.getByRole('listbox');
      keys('End');
      await act(() => undefined);
      expect(list.getAttribute('aria-activedescendant')).toBe('oc-approval-option-unattended');
      keys('Home');
      await act(() => undefined);
      expect(list.getAttribute('aria-activedescendant')).toBe('oc-approval-option-asConfigured');
      posted = [];
      keys(' ');
      await act(() => undefined);
      // The host decides: a switch to unattended may still be on its way (it compares with that).
      expect(posted).toEqual([command('asConfigured')]);
      expect(screen.queryByRole('listbox')).toBeNull();
      posted = [];
      for (const close of ['Escape', 'Shift+Tab']) {
        fireEvent.click(picker());
        await act(() => undefined);
        keys('End');
        fireEvent.keyDown(document.activeElement ?? document.body, {
          key: close === 'Escape' ? 'Escape' : 'Tab',
          shiftKey: close === 'Shift+Tab',
        });
        await act(() => undefined);
        expect(screen.queryByRole('listbox'), close).toBeNull();
        expect(document.activeElement).toBe(picker());
      }
      // Tab: no trap, the browser moves the focus on; the list closes when it leaves the picker.
      fireEvent.click(picker());
      await act(() => undefined);
      keys('End');
      const tab = fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab' });
      expect(tab).toBe(true);
      expect(screen.getByRole('listbox')).toBeTruthy();
      const outside = document.createElement('button');
      document.body.append(outside);
      fireEvent.blur(screen.getByRole('listbox'), { relatedTarget: outside });
      await act(() => undefined);
      expect(screen.queryByRole('listbox')).toBeNull();
      outside.remove();
      expect(posted).toEqual([]);
    });

    it('the mouse: a click opens, a click on an option chooses, a click outside closes', async () => {
      await run(known('unattended'));
      fireEvent.click(picker());
      await act(() => undefined);
      fireEvent.mouseDown(document.body);
      await act(() => undefined);
      expect(screen.queryByRole('listbox')).toBeNull();
      fireEvent.click(picker());
      await act(() => undefined);
      posted = [];
      fireEvent.click(screen.getByRole('option', { name: /^As configured/ }));
      await act(() => undefined);
      expect(posted).toEqual([command('asConfigured')]);
    });

    it('unattended: the badge in the header, in words and with its hint, and the picker says so', async () => {
      await run(known('unattended'));
      const badge = root.querySelector<HTMLElement>('[data-oc-id="chat.unattended-badge"]');
      expect(badge?.textContent).toBe('Unattended');
      expect(badge?.title).toBe(
        'This session runs unattended: every permission request is approved once, automatically.',
      );
      expect(picker().textContent).toBe('Unattended');
      // Back as configured: the badge goes.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, approval: 'asConfigured' },
      });
      expect(root.querySelector('[data-oc-id="chat.unattended-badge"]')).toBeNull();
    });

    it('in German', async () => {
      const de = read('l10n/bundle.l10n.de.json');
      await run(init({ ...known('unattended'), strings: strings(de), language: 'de' }));
      expect(screen.getByRole('button', { name: /^Freigabe: / }).textContent).toBe(
        'Unbeaufsichtigt',
      );
    });

    it('an automatic approval keeps its note, but is not announced: a burst would flood the region', async () => {
      const tool = MESSAGES[1]?.parts?.[2] as ViewTool;
      await run(known('unattended'));
      const polite = () => root.querySelector('[data-oc-id="chat.announcer"]')?.textContent;
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        messages: [
          {
            id: 'msg_2',
            role: 'assistant',
            parts: Array.from({ length: 30 }, (_, index) => ({
              ...tool,
              id: `call_${String(index)}`,
              permissionNote: 'unattended' as const,
            })),
          },
        ],
        order: ['msg_2'],
      });
      expect(screen.getAllByText('Approved automatically (unattended)')).toHaveLength(30);
      expect(polite()).toBe('');
    });
  });

  describe('the timeline look (issue #38)', () => {
    const byId = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
    const tool = (status: ViewTool['status']): ViewTool => ({
      kind: 'tool',
      id: `call_${status}`,
      name: 'read',
      status,
      icon: 'file',
      target: 'src/a.ts',
      input: '{}',
    });

    it('shows "model · agent" in the header, read-only, labelled for screen readers, and leaves out what is unknown', async () => {
      await run(init({ session: { ...init().session, model: 'model-x', agent: 'build' } }));
      const meta = byId('chat.model-agent')[0];
      // The "·" is the style sheet's (read as a comma): "Model model-x, Agent build".
      expect(byId('chat.model')[0]?.textContent).toBe('Model model-x');
      expect(byId('chat.agent')[0]?.textContent).toBe('Agent Build');
      expect(byId('chat.model-label')[0]?.textContent).toBe('Model ');
      expect(byId('chat.agent-label')[0]?.textContent).toBe('Agent ');
      expect(meta?.querySelector('button')).toBeNull();
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init().session, agent: 'plan' },
      });
      expect(byId('chat.model')).toEqual([]);
      expect(byId('chat.model-agent')[0]?.textContent).toBe('Agent Plan');
      await host({ type: 'patch', protocol: PROTOCOL, session: init().session });
      expect(byId('chat.model-agent')).toEqual([]);
    });

    it('puts a dot with the state of each step on the timeline, silent unless it says what nothing else does', async () => {
      await run(
        init({
          messages: [
            { id: 'msg_1', role: 'user', text: 'Go' },
            {
              id: 'msg_2',
              role: 'assistant',
              incomplete: true,
              parts: [
                { kind: 'reasoning', text: 'r', state: 'done' },
                { kind: 'text', text: 'Done.', state: 'done' },
                tool('streaming'),
                tool('running'),
                tool('completed'),
                tool('error'),
                tool('interrupted'),
                { kind: 'text', text: 'Cut', state: 'incomplete' },
                { kind: 'unknown', type: 'future', json: '{}' },
              ],
            },
            {
              id: 'msg_3',
              role: 'assistant',
              streaming: true,
              parts: [{ kind: 'text', text: 'Writ', state: 'streaming' }],
            },
            { id: 'msg_4', role: 'assistant', cancelled: true, parts: [] },
            {
              id: 'msg_5',
              role: 'assistant',
              parts: [],
              error: { cause: 'Failed', message: '', type: 'x' },
            },
          ],
        }),
      );
      const dots = byId('chat.step-dot');
      expect(dots.map((dot) => dot.getAttribute('data-oc-state'))).toEqual([
        'thinking',
        null,
        'running',
        'running',
        'done',
        'error',
        'interrupted',
        'interrupted',
        null,
        // The incomplete note of msg_2, the streaming text of msg_3, Cancelled, the error block.
        'interrupted',
        'running',
        'interrupted',
        'error',
      ]);
      // The step says its state in words (headings, notes, the tool's status), so the dots stay
      // silent; only the text being written has no other word for it.
      const writing = dots[10];
      expect(writing?.getAttribute('role')).toBe('img');
      expect(writing?.getAttribute('aria-label')).toBe('Being written');
      for (const dot of dots) {
        if (dot !== writing) expect(dot.getAttribute('aria-hidden')).toBe('true');
        expect(dot.textContent).toBe('');
      }
      // The user's message has no timeline; the headings are still there for screen readers.
      const user = byId('chat.user-message')[0] as HTMLElement;
      expect(within(user).getByRole('heading', { name: 'You' })).toBeTruthy();
      expect(user.querySelector('[data-oc-id="chat.step-dot"]')).toBeNull();
    });

    it('shows what the session does in the activity row while it works', async () => {
      const working = { ...init().session, busy: true as const };
      await run(init({ messages: [{ id: 'msg_1', role: 'user', text: 'Go' }] }));
      expect(byId('chat.activity')).toEqual([]);
      await host({ type: 'patch', protocol: PROTOCOL, session: working });
      expect(byId('chat.activity-text')[0]?.textContent).toBe('OpenCode is answering');
      expect(byId('chat.activity-dot')[0]?.getAttribute('aria-hidden')).toBe('true');
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        messages: [{ id: 'msg_2', role: 'assistant', streaming: true, parts: [tool('running')] }],
        order: ['msg_1', 'msg_2'],
      });
      expect(byId('chat.activity-text')[0]?.textContent).toBe('Working: read src/a.ts');
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...working, status: 'waiting-permission', statusText: 'Waiting for permission' },
      });
      expect(byId('chat.activity-text')[0]?.textContent).toBe('Waiting for permission');
      // Not a live region: the announcers speak.
      expect(byId('chat.activity')[0]?.closest('[aria-live]')).toBeNull();
      await host({ type: 'patch', protocol: PROTOCOL, session: init().session });
      expect(byId('chat.activity')).toEqual([]);
    });

    it('holds the text area and a toolbar in one box: empty slots, the key hint, then Send or Stop', async () => {
      await run();
      const box = byId('chat.input-row')[0] as HTMLElement;
      const textbox = within(box).getByRole('textbox', { name: 'Ask OpenCode' });
      const toolbar = byId('chat.input-toolbar')[0] as HTMLElement;
      expect(box.contains(toolbar)).toBe(true);
      expect([...toolbar.children].map((child) => child.getAttribute('data-oc-id'))).toEqual([
        'chat.input-controls',
        'chat.key-hint',
        'chat.input-status',
        'chat.send',
      ]);
      // The `+` of the context chips (#168) only: the other slots are empty.
      expect(
        [...(byId('chat.input-controls')[0]?.children ?? [])].map((child) =>
          child.getAttribute('data-oc-id'),
        ),
      ).toEqual(['chat.context-add']);
      expect(byId('chat.input-status')[0]?.childNodes).toHaveLength(0);
      const hint = byId('chat.key-hint')[0] as HTMLElement;
      expect(hint.textContent).toBe('Enter to send · Shift+Enter for a new line');
      expect(textbox.getAttribute('aria-describedby')).toBe(hint.id);
      await host({ type: 'patch', protocol: PROTOCOL, session: { ...init().session, busy: true } });
      expect(within(toolbar).getByRole('button', { name: 'Stop' })).toBeTruthy();
    });

    it('hides an empty text step with its dot, but keeps it in the page; a text with a gap stays', async () => {
      await run(
        init({
          messages: [
            {
              id: 'msg_1',
              role: 'assistant',
              streaming: true,
              parts: [
                { kind: 'text', text: '', state: 'streaming' },
                { kind: 'text', text: ' \n\t', state: 'done' },
                { kind: 'text', text: '', state: 'done', gap: true },
                { kind: 'text', text: 'Hi', state: 'streaming' },
              ],
            },
          ],
        }),
      );
      const texts = byId('chat.text-part');
      expect(texts).toHaveLength(4);
      expect(texts.map((text) => text.hidden)).toEqual([true, true, false, false]);
      expect(
        texts.map((text) => text.querySelector('[data-oc-id="chat.step-dot"]') !== null),
      ).toEqual([true, true, true, true]);
    });

    it('starts the text area at one line; the style sheet grows it (no layout in jsdom)', async () => {
      await run();
      const textbox = screen.getByRole('textbox', { name: 'Ask OpenCode' });
      expect(textbox.getAttribute('rows')).toBe('1');
      expect(textbox.getAttribute('style')).toBeNull();
    });
  });

  it('fills {0} in the texts', () => {
    expect(format('Tool: {0}', 'read')).toBe('Tool: read');
    expect(format('{1} {0}', 'a')).toBe('{1} a');
  });
});
