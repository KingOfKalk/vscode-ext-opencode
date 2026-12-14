// SPEC-CHAT-13, FR-CHAT-16.1 (#392): the agent's todo list in the chat editor controller, on a real
// session store. The session's latest completed `todowrite` call is the list (AC-1: "Todo 2/5"); a
// failed call changes nothing; a staged revert hides the calls from its boundary on and its Undo
// shows them again. With no list in the loaded pages, the host reads back older pages once per chat
// editor (0, 1 and 12 pages back: found, found, not found), and aborts that read when the chat
// editor closes. A subagent's chat editor shows its own session's list. Under each `todowrite` row,
// the items its call changed, when the list before it is known. A call that ends while the chat
// editor is open is `live` (announced); one in the loaded history is not.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { ChatEditors, PATCH_INTERVAL_MS } from '../../src/chat/editors';
import type { HostMessage, InitMessage, ViewTool } from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { TODO_LOOKBACK_PAGES } from '../../src/chat/todo';
import { COMMANDS } from '../../src/ids';
import { SessionOpeners } from '../../src/sessions/actions';
import { SessionStore } from '../../src/store/store';
import { type FakeWebviewPanel, mock, Uri } from './vscode-mock';

type Todo = { content: string; status: string };
type Page = { messages: Json[]; older?: string };

/** A message ID of fixed width: OpenCode's IDs ascend as strings. */
const id = (n: number) => `msg_${String(n).padStart(4, '0')}`;

/** SPEC-CHAT-13 AC-1: five items, two completed, one in progress. */
const FIVE: Todo[] = [
  { content: 'Read the parser', status: 'completed' },
  { content: 'Write the failing test', status: 'completed' },
  { content: 'Fix the bug', status: 'in_progress' },
  { content: 'Run the tests', status: 'pending' },
  { content: 'Update the docs', status: 'pending' },
];

/** A `todowrite` call as the history holds it: completed with the list, or failed. */
const todoCall = (
  id: string,
  todos: Todo[],
  status: 'completed' | 'error' = 'completed',
): Json => ({
  type: 'tool',
  id,
  name: 'todowrite',
  state:
    status === 'completed'
      ? { status, input: { todos }, metadata: { todos, truncated: false } }
      : { status, input: { todos }, error: { type: 'unknown', message: 'failed' } },
  time: { created: 1, completed: 2 },
});
const userMessage = (id: string, created: number): Json => ({
  id,
  type: 'user',
  text: 'go',
  time: { created },
});
const answer = (id: string, created: number, content: Json[]): Json => ({
  id,
  type: 'assistant',
  content,
  time: { created, completed: created + 1 },
});

let counter = 0;
const ev = (type: string, data: Json, created = 1000 + counter): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created, data, raw: {} };
};

describe('the todo list in the chat editor controller (SPEC-CHAT-13, #392)', () => {
  let store: SessionStore;
  let editors: ChatEditors;
  let openers: SessionOpeners;
  let historyPage: ReturnType<
    typeof vi.fn<(sessionID: string, cursor: string, signal: AbortSignal) => Promise<Page>>
  >;
  let debug: ReturnType<typeof vi.fn<(message: string) => void>>;

  const posted = (panel: FakeWebviewPanel) => panel.webview.posted as HostMessage[];
  const inits = (panel: FakeWebviewPanel) =>
    posted(panel).filter((message): message is InitMessage => message.type === 'init');
  const panel = (index = 0): FakeWebviewPanel => {
    const found = mock.panels[index];
    if (!found) throw new Error(`no panel ${String(index)}`);
    return found;
  };
  /** The list the chat editor shows now: the last one sent. */
  const todoNow = (target = panel()) => {
    for (const message of [...posted(target)].reverse()) {
      if (message.type === 'init') return message.session.todo;
      if (message.type === 'patch' && message.session) return message.session.todo;
    }
    return undefined;
  };
  const flush = () => vi.advanceTimersByTimeAsync(PATCH_INTERVAL_MS);
  /** The `todowrite` rows the chat editor sent last, by call. */
  const rows = (target = panel()) => {
    const found = new Map<string, ViewTool>();
    for (const message of posted(target)) {
      const list =
        message.type === 'init' || message.type === 'patch' ? (message.messages ?? []) : [];
      for (const each of list) {
        for (const part of each.parts ?? []) {
          if (part.kind === 'tool' && part.name === 'todowrite') found.set(part.id, part);
        }
      }
    }
    return found;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    mock.reset();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.applySnapshot({
      sessions: ['ses_a', 'ses_c'].map((sessionID) => ({
        id: sessionID,
        title: `Session ${sessionID}`,
        location: { directory: '/work' },
        time: { created: 1, updated: 2 },
        ...(sessionID === 'ses_c' ? { parentID: 'ses_a' } : {}),
      })),
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    historyPage = vi.fn(() => Promise.resolve({ messages: [] }));
    debug = vi.fn<(message: string) => void>();
    openers = new SessionOpeners();
    editors = new ChatEditors({
      extensionUri: new Uri('/ext') as never,
      store,
      connection: {
        status: { state: 'connected' },
        loadHistory: () => Promise.resolve(),
        loadOlder: () => Promise.resolve(),
        historyPage: (sessionID: string, cursor: string, signal: AbortSignal) =>
          historyPage(sessionID, cursor, signal),
        onDidChangeState: () => ({ dispose: () => undefined }),
      } as never,
      logger: { debug, info: () => undefined, warn: () => undefined },
      openers,
      start: () => undefined,
    });
    store.registerOpenSessions(() => ['ses_a', 'ses_c']);
  });

  afterEach(() => {
    editors.dispose();
    vi.useRealTimers();
  });

  const open = async (sessionID = 'ses_a') => {
    await openers.open(sessionID);
    const target = mock.panels.at(-1) as FakeWebviewPanel;
    target.receive({ type: 'ready' });
    await flush();
    return target;
  };

  it('AC-1: the latest completed call is the list, "Todo 2/5"; a failed call after it changes nothing', async () => {
    store.applyHistory(
      'ses_a',
      [
        answer('msg_4', 40, [todoCall('call_2', [], 'error')]),
        userMessage('msg_3', 30),
        answer('msg_2', 20, [todoCall('call_1', FIVE)]),
        userMessage('msg_1', 10),
      ],
      [],
    );
    await open();
    expect(inits(panel())[0]?.session.todo).toEqual({
      message: 'msg_2',
      call: 'call_1',
      items: FIVE,
      total: 5,
      counts: { pending: 2, in_progress: 1, completed: 2, cancelled: 0 },
      current: 'Fix the bug',
    });
    // The whole history is loaded: nothing is read back.
    expect(historyPage).not.toHaveBeenCalled();
  });

  it('a session without a todowrite call and without older pages has no list; an emptied list is sent as it is', async () => {
    store.applyHistory('ses_a', [userMessage('msg_1', 10)], []);
    await open();
    expect(inits(panel())[0]?.session.todo).toBeUndefined();
    store.applyHistory(
      'ses_a',
      [answer('msg_2', 20, [todoCall('call_1', [])]), userMessage('msg_1', 10)],
      [],
    );
    await flush();
    expect(todoNow()).toMatchObject({ items: [], total: 0 });
  });

  it('a staged revert hides the calls from its boundary on; its Undo shows them again', async () => {
    store.applyHistory(
      'ses_a',
      [
        answer('msg_4', 40, [todoCall('call_2', FIVE.slice(0, 1))]),
        userMessage('msg_3', 30),
        answer('msg_2', 20, [todoCall('call_1', FIVE)]),
        userMessage('msg_1', 10),
      ],
      [],
    );
    await open();
    expect(todoNow()?.call).toBe('call_2');
    store.applyEvent(
      ev('session.revert.staged', {
        sessionID: 'ses_a',
        revert: { messageID: 'msg_3', files: [] },
      }),
    );
    await flush();
    expect(todoNow()?.call).toBe('call_1');
    // The boundary before every call: no list.
    store.applyEvent(
      ev('session.revert.staged', {
        sessionID: 'ses_a',
        revert: { messageID: 'msg_1', files: [] },
      }),
    );
    await flush();
    expect(todoNow()).toBeUndefined();
    store.applyEvent(ev('session.revert.cleared', { sessionID: 'ses_a' }));
    await flush();
    expect(todoNow()?.call).toBe('call_2');
  });

  it('a compaction keeps the list: its parts stay in the history (P6)', async () => {
    store.applyHistory(
      'ses_a',
      [
        { id: 'msg_5', type: 'compaction', time: { created: 50 } },
        userMessage('msg_3', 30),
        answer('msg_2', 20, [todoCall('call_1', FIVE)]),
        userMessage('msg_1', 10),
      ],
      [],
    );
    await open();
    expect(todoNow()).toMatchObject({ call: 'call_1', total: 5 });
  });

  describe('the read-back of older pages', () => {
    /** `count` older pages of one user message each; the one at `withTodo` (1-based) has a call. */
    const pages = (count: number, withTodo?: number) => {
      historyPage.mockImplementation((_sessionID, cursor) => {
        const page = Number(cursor.replace('cursor-', ''));
        const messages: Json[] = [userMessage(id(100 - page * 2), 100 - page * 2)];
        if (page === withTodo) {
          messages.unshift(
            answer(id(101 - page * 2), 101 - page * 2, [todoCall('call_old', FIVE)]),
          );
        }
        return Promise.resolve(
          page < count ? { messages, older: `cursor-${String(page + 1)}` } : { messages },
        );
      });
    };
    const loaded = () =>
      store.applyHistory('ses_a', [userMessage('msg_0100', 100)], [], 'cursor-1');

    it('1 page back: found once, shown as read back, never announced', async () => {
      pages(20, 1);
      loaded();
      await open();
      expect(historyPage).toHaveBeenCalledTimes(1);
      expect(historyPage.mock.calls[0]?.slice(0, 2)).toEqual(['ses_a', 'cursor-1']);
      await flush();
      expect(todoNow()).toMatchObject({ call: 'call_old', found: true, total: 5 });
      expect(todoNow()).not.toHaveProperty('live');
      // Once per chat editor: more flushes and a new page read nothing again.
      store.applyHistory('ses_a', [userMessage('msg_0100', 100)], [], 'cursor-1');
      await flush();
      await flush();
      expect(historyPage).toHaveBeenCalledTimes(1);
      expect(debug.mock.calls.flat().join('\n')).not.toContain('Fix the bug');
    });

    it.each([
      [1, 1, 'call_old'],
      [TODO_LOOKBACK_PAGES, TODO_LOOKBACK_PAGES, 'call_old'],
      [12, TODO_LOOKBACK_PAGES, undefined],
    ])('the latest call %i pages back: %i reads, list %s', async (back, reads, call) => {
      pages(20, back);
      loaded();
      await open();
      await flush();
      expect(historyPage).toHaveBeenCalledTimes(reads);
      expect(todoNow()?.call).toBe(call);
    });

    it('a list in the loaded pages reads nothing back; a newer call replaces a list read back', async () => {
      pages(20, 1);
      loaded();
      await open();
      await flush();
      expect(todoNow()?.call).toBe('call_old');
      // The agent writes a new list while the chat editor is open: live, announced.
      const call = { sessionID: 'ses_a', assistantMessageID: 'msg_0200', id: 'call_new' };
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(
        ev('session.step.started', {
          sessionID: 'ses_a',
          assistantMessageID: 'msg_0200',
          started: 1,
        }),
      );
      store.applyEvent(ev('session.tool.input.started', { ...call, name: 'todowrite' }));
      store.applyEvent(
        ev('session.tool.called', {
          ...call,
          name: 'todowrite',
          input: { todos: FIVE.slice(0, 2) },
          executed: false,
        }),
      );
      store.applyEvent(
        ev(
          'session.tool.success',
          {
            ...call,
            name: 'todowrite',
            content: [{ type: 'text', text: '[]' }],
            metadata: { todos: FIVE.slice(0, 2), truncated: false },
          },
          Date.now(),
        ),
      );
      await flush();
      expect(todoNow()).toMatchObject({ call: 'call_new', live: true, total: 2 });
      expect(todoNow()).not.toHaveProperty('found');
      // Its row: the items it changed against the list read back.
      expect(rows().get('call_new')?.todoChanges).toEqual({
        items: [
          { change: 'removed', content: 'Fix the bug', status: 'in_progress' },
          { change: 'removed', content: 'Run the tests', status: 'pending' },
          { change: 'removed', content: 'Update the docs', status: 'pending' },
        ],
      });
      expect(historyPage).toHaveBeenCalledTimes(1);
    });

    it('aborts the read when the chat editor closes; a late answer changes nothing', async () => {
      let answerPage: (page: Page) => void = () => undefined;
      historyPage.mockImplementation(
        () =>
          new Promise<Page>((resolve) => {
            answerPage = resolve;
          }),
      );
      loaded();
      await open();
      const signal = historyPage.mock.calls[0]?.[2];
      expect(signal?.aborted).toBe(false);
      panel().dispose();
      expect(signal?.aborted).toBe(true);
      answerPage({ messages: [answer('msg_0099', 99, [todoCall('call_old', FIVE)])] });
      await flush();
      expect(debug.mock.calls.flat().join('\n')).not.toContain('read back from older pages');
    });

    it('a failed read shows no line and logs no text', async () => {
      historyPage.mockImplementation(() => Promise.reject(new Error('Fix the bug: secret')));
      loaded();
      await open();
      await flush();
      expect(todoNow()).toBeUndefined();
      const logged = debug.mock.calls.flat().join('\n');
      expect(logged).toContain('Reading back the todo list failed: Error');
      expect(logged).not.toContain('secret');
    });
  });

  it("a subagent's chat editor shows its own session's list", async () => {
    store.applyHistory('ses_a', [answer('msg_2', 20, [todoCall('call_a', FIVE)])], []);
    store.applyHistory('ses_c', [answer('msg_c2', 20, [todoCall('call_c', FIVE.slice(0, 1))])], []);
    const parent = await open('ses_a');
    const child = await open('ses_c');
    expect(todoNow(parent)?.call).toBe('call_a');
    expect(todoNow(child)).toMatchObject({ call: 'call_c', total: 1 });
  });

  it('the rows: the items each call changed, the first against the empty list when the whole history is loaded', async () => {
    const after = FIVE.map((item, index) =>
      index === 2 ? { ...item, status: 'completed' } : item,
    );
    store.applyHistory(
      'ses_a',
      [
        answer('msg_2', 20, [todoCall('call_1', FIVE), todoCall('call_2', after)]),
        userMessage('msg_1', 10),
      ],
      [],
    );
    await open();
    expect(
      rows()
        .get('call_1')
        ?.todoChanges?.items.map((item) => item.change),
    ).toEqual(['added', 'added', 'added', 'added', 'added']);
    expect(rows().get('call_2')?.todoChanges).toEqual({
      items: [
        { change: 'changed', content: 'Fix the bug', status: 'completed', before: 'in_progress' },
      ],
    });
  });

  it('the rows: unknown before the first call of the loaded pages while older pages exist', async () => {
    historyPage.mockImplementation(() => Promise.resolve({ messages: [] }));
    store.applyHistory(
      'ses_a',
      [answer('msg_0100', 100, [todoCall('call_1', FIVE)])],
      [],
      'cursor-1',
    );
    await open();
    expect(rows().get('call_1')).toBeDefined();
    expect(rows().get('call_1')?.todoChanges).toBeUndefined();
    // A list in the loaded pages: nothing is read back.
    expect(historyPage).not.toHaveBeenCalled();
  });

  it('runs toggleTodo in the chat editor: the command posts the run (FR-UI-01)', async () => {
    store.applyHistory('ses_a', [answer('msg_2', 20, [todoCall('call_a', FIVE)])], []);
    await open();
    await mock.commands.get(COMMANDS.chatToggleTodo)?.('ses_a');
    expect(posted(panel()).filter((message) => message.type === 'run')).toEqual([
      { type: 'run', protocol: PROTOCOL, action: 'toggleTodo' },
    ]);
  });
});
