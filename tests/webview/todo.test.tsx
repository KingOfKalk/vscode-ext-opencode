// @vitest-environment jsdom
// SPEC-CHAT-13, FR-CHAT-16.1 (decision 3a of #19, issue 392): the agent's todo list in the app. The
// line under the header ("Todo 2/5 · Writing the tests"), none for no list, an emptied list or
// without strings; it opens and closes on the host's `run` (its button runs
// `opencode.chat.toggleTodo`); open, every item with its status in words, at most 500 and "N more
// items"; Escape closes it and gives the focus back to the button. The announcement once per new
// call. The changed items under a `todowrite` row: 0, 1, 50 and "and N more". English and German.
import { act, fireEvent, screen } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewMessage,
  ViewSession,
  ViewTodo,
  ViewTodoChanges,
  ViewTodoItem,
  ViewTool,
} from '../../src/chat/protocol';
import { MAX_TODO_ITEMS, PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';

const ROOT = join(import.meta.dirname, '..', '..');
const bundle = (file: string) =>
  JSON.parse(readFileSync(join(ROOT, file), 'utf8')) as Record<string, string>;
const texts = (translations?: Record<string, string>): ChatStrings =>
  chatStrings((key, ...args) =>
    (translations?.[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) =>
      String(args[Number(index)]),
    ),
  );
const EN = texts();
const DE = texts(bundle('l10n/bundle.l10n.de.json'));

const items = (count: number, status: ViewTodoItem['status'] = 'pending'): ViewTodoItem[] =>
  Array.from({ length: count }, (_, index) => ({ content: `Item ${String(index + 1)}`, status }));

/** A list as the host sends it: the counts over all items. */
function todo(list: ViewTodoItem[], extra: Partial<ViewTodo> = {}): ViewTodo {
  const counts = { pending: 0, in_progress: 0, completed: 0, cancelled: 0 };
  for (const item of list) counts[item.status]++;
  const current = list.find((item) => item.status === 'in_progress')?.content;
  return {
    message: 'msg_2',
    call: 'call_1',
    items: list.slice(0, MAX_TODO_ITEMS),
    total: list.length,
    counts,
    ...(list.length > MAX_TODO_ITEMS ? { more: list.length - MAX_TODO_ITEMS } : {}),
    ...(current === undefined ? {} : { current }),
    ...extra,
  };
}

/** SPEC-CHAT-13 AC-1: five items, two completed, one in progress. */
const FIVE: ViewTodoItem[] = [
  { content: 'Read the parser', status: 'completed' },
  { content: 'Write the failing test', status: 'completed' },
  { content: 'Writing the tests', status: 'in_progress' },
  { content: 'Fix the bug', status: 'pending' },
  { content: 'Drop the old flag', status: 'cancelled' },
];

const view = (extra: Partial<ViewSession> = {}): ViewSession => ({
  id: 'ses_a',
  title: 'Todo',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  ...extra,
});

describe('the todo line (SPEC-CHAT-13, issue 392)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: unknown[];
  const api = {
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const init = (
    session: ViewSession,
    strings: ChatStrings = EN,
    messages: ViewMessage[] = [],
  ): InitMessage => ({
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: strings === DE ? 'de' : 'en',
    strings,
    theme: 'dark',
    session,
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages,
  });
  const open = async (session: ViewSession, strings?: ChatStrings, messages?: ViewMessage[]) => {
    stop = start(api, root);
    await host(init(session, strings, messages));
  };
  const patch = (session: ViewSession) => host({ type: 'patch', protocol: PROTOCOL, session });
  const run = () => host({ type: 'run', protocol: PROTOCOL, action: 'toggleTodo' });
  const byId = (id: string) => root.querySelector<HTMLElement>(`[data-oc-id="${id}"]`);
  const allById = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
  const said = () =>
    allById('chat.announcement')
      .map((each) => each.textContent)
      .join(' ');

  beforeEach(() => {
    posted = [];
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
  });

  it('shows no line without a list, for an emptied list, while loading and without its strings', async () => {
    await open(view());
    expect(byId('chat.todo')).toBeNull();
    await patch(view({ todo: todo([]) }));
    expect(byId('chat.todo')).toBeNull();
    await patch(view({ presence: 'loading', todo: todo(FIVE) }));
    expect(byId('chat.todo')).toBeNull();
    // An older host: no todo strings, no line.
    const strings = { ...EN };
    delete strings.todo;
    await host(init(view({ todo: todo(FIVE) }), strings));
    expect(byId('chat.todo')).toBeNull();
  });

  it('AC-1: "Todo 2/5" and the item in progress, in the header, without scrolling', async () => {
    await open(view({ todo: todo(FIVE) }));
    const header = byId('chat.header');
    const line = byId('chat.todo');
    expect(line).not.toBeNull();
    expect(header?.contains(line)).toBe(true);
    expect(byId('chat.history')?.contains(line)).toBe(false);
    expect(byId('chat.todo-summary')?.textContent).toBe('Todo 2/5');
    expect(byId('chat.todo-current')?.textContent).toBe('Writing the tests');
    const button = screen.getByRole('button', {
      name: 'Todo 2/5 Writing the tests',
    });
    expect(button).toBe(byId('chat.todo-button'));
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('title')).toBe('Show the todo list');
    // The list opens only on the host's run.
    expect(byId('chat.todo-list')).toBeNull();
  });

  it('a list with 1 item, none in progress; all done stays as "Todo 7/7"', async () => {
    await open(view({ todo: todo(items(1)) }));
    expect(byId('chat.todo-summary')?.textContent).toBe('Todo 0/1');
    expect(byId('chat.todo-current')).toBeNull();
    expect(screen.getByRole('button', { name: 'Todo 0/1' })).toBeDefined();
    await patch(view({ todo: todo(items(7, 'completed')) }));
    expect(byId('chat.todo-summary')?.textContent).toBe('Todo 7/7');
  });

  it('the button runs its command; the run opens and closes the list', async () => {
    await open(view({ todo: todo(FIVE) }));
    fireEvent.click(byId('chat.todo-button') as HTMLElement);
    expect(posted.filter((each) => (each as { type: string }).type === 'command')).toEqual([
      { type: 'command', command: WEBVIEW_ACTIONS.toggleTodo.command, sessionID: 'ses_a' },
    ]);
    expect(byId('chat.todo-list')).toBeNull();
    await run();
    const list = screen.getByRole('list', { name: 'Todo list' });
    const button = byId('chat.todo-button') as HTMLElement;
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-controls')).toBe(list.id);
    expect(button.getAttribute('data-oc-state')).toBe('expanded');
    expect(button.getAttribute('title')).toBe('Hide the todo list');
    expect(allById('chat.todo-item').map((each) => each.getAttribute('data-oc-state'))).toEqual([
      'completed',
      'completed',
      'in-progress',
      'planned',
      'cancelled',
    ]);
    // Each item says its status in words, before its text.
    expect(allById('chat.todo-item').map((each) => each.textContent)).toEqual([
      'Done: Read the parser',
      'Done: Write the failing test',
      'In progress: Writing the tests',
      'Pending: Fix the bug',
      'Cancelled: Drop the old flag',
    ]);
    await run();
    expect(byId('chat.todo-list')).toBeNull();
  });

  it('20 and 500 items all listed; 501 lists 500 and "1 more item", 600 "100 more items"', async () => {
    await open(view({ todo: todo(items(20)) }));
    await run();
    expect(allById('chat.todo-item')).toHaveLength(20);
    expect(byId('chat.todo-more')).toBeNull();
    await patch(view({ todo: todo(items(500)) }));
    expect(allById('chat.todo-item')).toHaveLength(500);
    await patch(view({ todo: todo(items(501)) }));
    expect(allById('chat.todo-item')).toHaveLength(500);
    expect(byId('chat.todo-more')?.textContent).toBe('1 more item');
    expect(byId('chat.todo-summary')?.textContent).toBe('Todo 0/501');
    await patch(view({ todo: todo(items(600)) }));
    expect(byId('chat.todo-more')?.textContent).toBe('100 more items');
  });

  it('an item of 1,000 characters is one text node; an unknown status shows as pending', async () => {
    const long = 'x'.repeat(999) + '…';
    await open(
      view({
        todo: todo([
          { content: long, status: 'in_progress' },
          { content: 'odd', status: 'blocked' as never },
        ]),
      }),
    );
    await run();
    const [first, second] = allById('chat.todo-item');
    expect(first?.textContent).toBe(`In progress: ${long}`);
    expect(second?.getAttribute('data-oc-state')).toBe('planned');
  });

  it('Escape closes the list and gives the focus back to its button', async () => {
    await open(view({ todo: todo(FIVE) }));
    await run();
    const list = byId('chat.todo-list') as HTMLElement;
    list.focus();
    fireEvent.keyDown(list, { key: 'Escape' });
    expect(byId('chat.todo-list')).toBeNull();
    expect(document.activeElement).toBe(byId('chat.todo-button'));
  });

  it('says "Todo list updated: 3 of 5 done" once per new live call, not for the first state or a read-back', async () => {
    await open(view({ todo: todo(FIVE, { live: true }) }));
    expect(said()).toBe('');
    const three = FIVE.map((item, index) =>
      index === 2 ? { ...item, status: 'completed' as const } : item,
    );
    await patch(view({ todo: todo(three, { call: 'call_2', live: true }) }));
    expect(said()).toBe('Todo list updated: 3 of 5 done');
    // The same call again (another change of the session): nothing new.
    await patch(view({ todo: todo(three, { call: 'call_2', live: true }), status: 'working' }));
    expect(said()).not.toContain('Todo list updated: 3 of 5 done Todo');
    // A list read back from older pages is no update.
    await patch(view({ todo: todo(items(2), { call: 'call_0', message: 'msg_1', found: true }) }));
    expect(said()).not.toContain('0 of 2');
    // An emptied list says so.
    await patch(view({ todo: todo([], { call: 'call_3', message: 'msg_3', live: true }) }));
    expect(said()).toContain('Todo list cleared');
  });

  it('two quick updates in one patch are said once, with the newer list', async () => {
    await open(view());
    await patch(view({ todo: todo(items(2, 'completed'), { live: true }) }));
    expect(said()).toBe('Todo list updated: 2 of 2 done');
  });

  it('German: "Aufgaben 2/5", the statuses and "weitere Aufgaben"', async () => {
    await open(view({ todo: todo([...FIVE, ...items(MAX_TODO_ITEMS)]) }), DE);
    expect(byId('chat.todo-summary')?.textContent).toBe('Aufgaben 2/505');
    await run();
    expect(allById('chat.todo-item')[2]?.textContent).toBe('In Arbeit: Writing the tests');
    expect(byId('chat.todo-more')?.textContent).toBe('5 weitere Aufgaben');
    expect(byId('chat.todo-button')?.getAttribute('aria-label')).toBeNull();
    expect(byId('chat.todo-button')?.textContent).toBe('Aufgaben 2/505 Writing the tests');
  });
});

describe('the changed items of a todowrite row (SPEC-CHAT-13, issue 392)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  const api = {
    postMessage: () => undefined,
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const byId = (id: string) => root.querySelector<HTMLElement>(`[data-oc-id="${id}"]`);
  const allById = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
  const row = (todoChanges?: ViewTodoChanges): ViewMessage => {
    const tool: ViewTool = {
      kind: 'tool',
      id: 'call_1',
      name: 'todowrite',
      status: 'completed',
      icon: 'checklist',
      target: 'Todo list updated',
      input: '{"todos": []}',
      output: 'Todos updated',
      ...(todoChanges ? { todoChanges } : {}),
    };
    return { id: 'msg_2', role: 'assistant', parts: [tool] };
  };
  const show = async (message: ViewMessage, strings: ChatStrings = EN) => {
    stop = start(api, root);
    await host({
      type: 'init',
      protocol: PROTOCOL,
      sessionID: 'ses_a',
      language: strings === DE ? 'de' : 'en',
      strings,
      theme: 'dark',
      session: view(),
      connection: { state: 'connected', text: '', retry: false },
      history: { older: false, loadingOlder: false },
      messages: [{ id: 'msg_1', role: 'user', text: 'Plan it' }, message],
    });
  };

  beforeEach(() => {
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
  });

  it('keeps "Todo list updated" and shows nothing more while the list before is not known', async () => {
    await show(row());
    expect(byId('chat.tool-target')?.textContent).toContain('Todo list updated');
    expect(byId('chat.tool-todo-changes')).toBeNull();
  });

  it('0 changes: "No item changed"', async () => {
    await show(row({ items: [] }));
    expect(byId('chat.tool-todo-changes')?.textContent).toBe('No item changed');
  });

  it('added, removed and a changed status, each with what happened', async () => {
    await show(
      row({
        items: [
          { change: 'added', content: 'Write docs', status: 'pending' },
          { change: 'changed', content: 'Fix the bug', status: 'completed', before: 'in_progress' },
          { change: 'removed', content: 'Old step', status: 'pending' },
        ],
      }),
    );
    expect(
      allById('chat.tool-todo-change').map((each) => each.getAttribute('data-oc-state')),
    ).toEqual(['added', 'changed', 'removed']);
    expect(allById('chat.tool-todo-change').map((each) => each.textContent)).toEqual([
      'Write docsAdded',
      'Fix the bugDone (was In progress)',
      'Old stepRemoved',
    ]);
  });

  it('50 changes and "and 450 more"; in German "und 450 weitere"', async () => {
    const fifty = {
      items: items(50).map((item) => ({ change: 'added' as const, ...item })),
      more: 450,
    };
    await show(row(fifty));
    expect(allById('chat.tool-todo-change')).toHaveLength(50);
    expect(byId('chat.tool-todo-more')?.textContent).toBe('and 450 more');
    stop?.();
    root.replaceChildren();
    await show(row(fifty), DE);
    expect(byId('chat.tool-todo-more')?.textContent).toBe('und 450 weitere');
    expect(allById('chat.tool-todo-change-note')[0]?.textContent).toBe('Hinzugefügt');
  });
});
