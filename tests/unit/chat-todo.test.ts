// SPEC-CHAT-13, FR-CHAT-16.1 (#392): the latest todo list of a session from its `todowrite` parts
// (the shapes of `probes-todo` P6), its view, what each call changed, and the read-back of older
// pages. Lists of 0, 1, 20, 500 and 501 items, an item of 10,000 characters, every status and an
// unknown one, a failed call, a staged revert, 0, 1 and 12 pages back.
import { describe, expect, it } from 'vitest';
import type { Json } from '../../src/api/json';
import { MAX_TODO_CHANGES, MAX_TODO_ITEMS, TODO_TEXT_LENGTH } from '../../src/chat/protocol';
import {
  findTodo,
  type HistoryPage,
  latestTodo,
  sessionTodo,
  TODO_LOOKBACK_PAGES,
  todoBefore,
  todoChanges,
  type TodoEntry,
  todosOf,
  viewTodo,
  viewTodoChanges,
} from '../../src/chat/todo';
import type { AssistantMessage, Message, ToolPart } from '../../src/store/model';

type Status = 'pending' | 'in_progress' | 'completed' | 'cancelled';

const items = (count: number, status: Status = 'pending'): TodoEntry[] =>
  Array.from({ length: count }, (_, index) => ({ content: `Item ${String(index + 1)}`, status }));

/** A `todowrite` call as the store holds it: completed with `metadata.todos`, or failed. */
function call(
  id: string,
  todos: unknown[],
  status: 'completed' | 'error' | 'running' = 'completed',
  completed = 100,
): ToolPart {
  const part: ToolPart = {
    kind: 'tool',
    id,
    name: 'todowrite',
    status,
    state: status === 'running' ? 'streaming' : 'done',
    input: { todos },
    time: { created: completed - 10, completed },
  };
  if (status === 'completed') part.metadata = { todos, truncated: false };
  if (status === 'error') {
    part.error = { type: 'tool.execution', message: 'Invalid arguments for tool "todowrite"' };
  }
  return part;
}

const answer = (id: string, parts: ToolPart[]): AssistantMessage => ({
  kind: 'assistant',
  id,
  parts,
  time: { created: 1 },
  complete: true,
  incomplete: false,
});

const user = (id: string): Message => ({ kind: 'user', id, text: 'Go on', time: { created: 1 } });

describe('todosOf (P6 shapes)', () => {
  it('reads a completed call from metadata.todos, else from its input', () => {
    expect(todosOf(call('c1', items(2)))).toEqual(items(2));
    const fromInput = call('c1', items(1));
    delete fromInput.metadata;
    expect(todosOf(fromInput)).toEqual(items(1));
  });

  it('has no list for a failed, running or other call (a failed call changes nothing)', () => {
    expect(todosOf(call('c1', items(1), 'error'))).toBeUndefined();
    expect(todosOf(call('c1', items(1), 'running'))).toBeUndefined();
    expect(todosOf({ ...call('c1', items(1)), name: 'read' })).toBeUndefined();
  });

  it('shows an unknown or missing status as pending, an item that is no record not at all', () => {
    const part = call('c1', [
      { content: 'a', status: 'blocked' },
      { content: 'b' },
      'not an item',
      { content: 7, status: 'completed' },
    ]);
    expect(todosOf(part)).toEqual([
      { content: 'a', status: 'pending' },
      { content: 'b', status: 'pending' },
      { content: '', status: 'completed' },
    ]);
  });

  it('gives the same list for the same result, so its view is made once', () => {
    const part = call('c1', items(3));
    expect(todosOf(part)).toBe(todosOf(part));
    expect(viewTodo({ message: 'm', call: 'c1', todos: todosOf(part) ?? [] })).toBe(
      viewTodo({ message: 'm', call: 'c1', todos: todosOf(part) ?? [] }),
    );
  });
});

describe('latestTodo and sessionTodo', () => {
  it('none without a call (0 calls)', () => {
    expect(latestTodo([], undefined)).toBeUndefined();
    expect(latestTodo([user('msg_1'), answer('msg_2', [])], undefined)).toBeUndefined();
  });

  it('takes the newest completed call: a later one replaces the list, a failed one does not', () => {
    const messages = [
      answer('msg_1', [call('c1', items(1))]),
      answer('msg_2', [call('c2', items(2)), call('c3', items(3))]),
      answer('msg_3', [call('c4', items(9), 'error')]),
    ];
    expect(latestTodo(messages, undefined)).toMatchObject({ message: 'msg_2', call: 'c3' });
    expect(latestTodo(messages, undefined)?.todos).toHaveLength(3);
  });

  it('ignores the calls from the boundary of a staged revert on, and Undo revert brings them back', () => {
    const messages = [
      answer('msg_1', [call('c1', items(1))]),
      user('msg_2'),
      answer('msg_3', [call('c2', items(5))]),
    ];
    expect(latestTodo(messages, 'msg_2')?.call).toBe('c1');
    expect(latestTodo(messages, 'msg_1')).toBeUndefined();
    expect(latestTodo(messages, undefined)?.call).toBe('c2');
  });

  it('keeps an emptied list (the agent cleared it) as the latest', () => {
    const messages = [answer('msg_1', [call('c1', items(3))]), answer('msg_2', [call('c2', [])])];
    expect(latestTodo(messages, undefined)).toMatchObject({ call: 'c2', todos: [] });
  });

  it('falls back to the list read back, if it is before the boundary', () => {
    const found = { message: 'msg_0', call: 'c0', todos: items(2), found: true as const };
    expect(sessionTodo([user('msg_5')], undefined, found)).toBe(found);
    expect(sessionTodo([user('msg_5')], 'msg_0', found)).toBeUndefined();
    const own = [answer('msg_6', [call('c6', items(1))])];
    expect(sessionTodo(own, undefined, found)?.call).toBe('c6');
  });
});

describe('viewTodo (the line under the header)', () => {
  const view = (todos: TodoEntry[]) => viewTodo({ message: 'msg_1', call: 'c1', todos });

  it('0 items: a list with nothing in it, which shows no line', () => {
    expect(view([])).toMatchObject({ items: [], total: 0 });
    expect(view([]).more).toBeUndefined();
  });

  it('1, 20 and 500 items all shown; 501 shows 500 and counts 1 more', () => {
    expect(view(items(1)).items).toHaveLength(1);
    expect(view(items(20)).items).toHaveLength(20);
    const full = view(items(MAX_TODO_ITEMS));
    expect(full.items).toHaveLength(MAX_TODO_ITEMS);
    expect(full.more).toBeUndefined();
    const over = view(items(MAX_TODO_ITEMS + 1));
    expect(over.items).toHaveLength(MAX_TODO_ITEMS);
    expect(over.more).toBe(1);
    expect(over.total).toBe(MAX_TODO_ITEMS + 1);
  });

  it('counts every status over the whole list and names the first item in progress', () => {
    const todos: TodoEntry[] = [
      { content: 'Read the code', status: 'completed' },
      { content: 'Write the tests', status: 'in_progress' },
      { content: 'Fix the bug', status: 'in_progress' },
      { content: 'Drop the hack', status: 'cancelled' },
      { content: 'Ship it', status: 'pending' },
    ];
    expect(view(todos)).toMatchObject({
      total: 5,
      counts: { completed: 1, in_progress: 2, cancelled: 1, pending: 1 },
      current: 'Write the tests',
    });
    expect(view(items(3)).current).toBeUndefined();
    // The counts are over all items, also those past the 500 shown.
    const many = [...items(MAX_TODO_ITEMS), { content: 'last', status: 'completed' as const }];
    expect(view(many).counts.completed).toBe(1);
  });

  it('cuts a long text (10,000 characters) at 1,000 and shows bidi controls as escapes', () => {
    const long = view([{ content: 'x'.repeat(10_000), status: 'in_progress' }]);
    expect(long.items[0]?.content).toHaveLength(TODO_TEXT_LENGTH);
    expect(long.items[0]?.content.endsWith('…')).toBe(true);
    expect(long.current).toHaveLength(TODO_TEXT_LENGTH);
    const bidi = view([{ content: 'a\u202Eb', status: 'pending' }]);
    expect(bidi.items[0]?.content).toBe('a\\u{202E}b');
  });

  it('marks a list read back as found, and one that ended since the editor opened as live', () => {
    const todos = items(2);
    expect(viewTodo({ message: 'm', call: 'c', todos, found: true }).found).toBe(true);
    expect(viewTodo({ message: 'm', call: 'c', todos, completed: 50 }, 40).live).toBe(true);
    expect(viewTodo({ message: 'm', call: 'c', todos, completed: 30 }, 40).live).toBeUndefined();
    expect(viewTodo({ message: 'm', call: 'c', todos, completed: 50, found: true }, 40).live).toBe(
      undefined,
    );
  });
});

describe('todoChanges (the stream row)', () => {
  it('names added, removed and changed statuses; an unchanged list changes nothing', () => {
    expect(todoChanges(items(2), items(2))).toEqual({ items: [] });
    const before = [
      { content: 'a', status: 'pending' as const },
      { content: 'b', status: 'in_progress' as const },
      { content: 'c', status: 'pending' as const },
    ];
    const after = [
      { content: 'new', status: 'pending' as const },
      { content: 'a', status: 'completed' as const },
      { content: 'b', status: 'in_progress' as const },
    ];
    expect(todoChanges(before, after).items).toEqual([
      { change: 'added', content: 'new', status: 'pending' },
      { change: 'changed', content: 'a', status: 'completed', before: 'pending' },
      { change: 'removed', content: 'c', status: 'pending' },
    ]);
  });

  it('counts an item whose text changed as removed plus added, and pairs duplicates in order', () => {
    expect(
      todoChanges([{ content: 'old', status: 'pending' }], [{ content: 'new', status: 'pending' }])
        .items,
    ).toEqual([
      { change: 'added', content: 'new', status: 'pending' },
      { change: 'removed', content: 'old', status: 'pending' },
    ]);
    const twice = [
      { content: 'x', status: 'completed' as const },
      { content: 'x', status: 'pending' as const },
    ];
    expect(todoChanges(twice, twice).items).toEqual([]);
  });

  it('a list emptied by the agent removes every item; a first list adds every item', () => {
    expect(todoChanges(items(3), []).items.map((item) => item.change)).toEqual([
      'removed',
      'removed',
      'removed',
    ]);
    expect(todoChanges([], items(1)).items).toEqual([
      { change: 'added', content: 'Item 1', status: 'pending' },
    ]);
  });

  it('shows at most 50 changes, then how many more', () => {
    const changes = todoChanges([], items(500));
    expect(changes.items).toHaveLength(MAX_TODO_CHANGES);
    expect(changes.more).toBe(450);
    expect(todoChanges([], items(MAX_TODO_CHANGES)).more).toBeUndefined();
  });

  it('cuts and escapes the texts as the line does', () => {
    const [change] = todoChanges(
      [],
      [{ content: `\u2066${'y'.repeat(5000)}`, status: 'pending' }],
    ).items;
    expect(change?.content).toHaveLength(TODO_TEXT_LENGTH);
    expect(change?.content.startsWith('\\u{2066}')).toBe(true);
  });
});

describe('todoBefore (the list a call changed)', () => {
  const messages = [
    answer('msg_1', [call('c1', items(1))]),
    answer('msg_2', [call('c2', items(2), 'error'), call('c3', items(3))]),
    answer('msg_3', [call('c4', items(4))]),
  ];

  it('is the newest completed call before it, also in the same message', () => {
    expect(todoBefore(messages, 'msg_3', 'c4', undefined, false)).toHaveLength(3);
    expect(todoBefore(messages, 'msg_2', 'c3', undefined, false)).toHaveLength(1);
  });

  it('is empty for the first call of a whole history, unknown while older pages are left', () => {
    expect(todoBefore(messages, 'msg_1', 'c1', undefined, true)).toEqual([]);
    expect(todoBefore(messages, 'msg_1', 'c1', undefined, false)).toBeUndefined();
    const found = { message: 'msg_0', call: 'c0', todos: items(7), found: true as const };
    expect(todoBefore(messages, 'msg_1', 'c1', found, false)).toHaveLength(7);
    expect(todoBefore(messages, 'msg_9', 'c9', found, false)).toBeUndefined();
  });

  it('gives the changes of a completed call, none of a failed one', () => {
    expect(viewTodoChanges(call('c', items(2)), items(1))?.items).toHaveLength(1);
    expect(viewTodoChanges(call('c', items(2), 'error'), items(1))).toBeUndefined();
    expect(viewTodoChanges(call('c', items(2)), undefined)).toBeUndefined();
  });
});

/** A page of the API (newest first) with one answer per message ID, the call in `withTodo`. */
function pages(count: number, withTodo: number | undefined): HistoryPage[] {
  return Array.from({ length: count }, (_, page) => {
    const messages: Json[] = [];
    for (let index = 49; index >= 0; index--) {
      const n = (count - page) * 100 + index;
      const id = `msg_${String(n).padStart(6, '0')}`;
      const content =
        page === withTodo && index === 10
          ? [
              {
                type: 'tool',
                id: `call_${String(n)}`,
                name: 'todowrite',
                state: {
                  status: 'completed',
                  input: { todos: items(2) },
                  metadata: { todos: items(2), truncated: false },
                },
              },
            ]
          : [];
      messages.push({ id, type: 'assistant', time: { created: n, completed: n }, content });
    }
    return page < count - 1 ? { messages, older: `cursor_${String(page + 1)}` } : { messages };
  });
}

function reader(list: HistoryPage[]) {
  const read: string[] = [];
  return {
    read,
    page: (cursor: string) => {
      read.push(cursor);
      const index = Number(cursor.slice('cursor_'.length));
      return Promise.resolve(list[index] ?? { messages: [] });
    },
  };
}

describe('findTodo (the read-back after a load)', () => {
  it('finds a call 1 page back and stops there', async () => {
    const list = pages(20, 0);
    const { read, page } = reader(list);
    const found = await findTodo(page, 'cursor_0', undefined, new AbortController().signal);
    expect(found).toMatchObject({ found: true, todos: items(2) });
    expect(read).toEqual(['cursor_0']);
  });

  it(`finds one ${String(TODO_LOOKBACK_PAGES)} pages back, not 12 pages back`, async () => {
    const tenth = reader(pages(20, TODO_LOOKBACK_PAGES - 1));
    expect(
      await findTodo(tenth.page, 'cursor_0', undefined, new AbortController().signal),
    ).toBeDefined();
    const twelfth = reader(pages(20, 11));
    expect(
      await findTodo(twelfth.page, 'cursor_0', undefined, new AbortController().signal),
    ).toBeUndefined();
    expect(twelfth.read).toHaveLength(TODO_LOOKBACK_PAGES);
  });

  it('reads nothing without older pages (0 pages back) and stops when the pages run out', async () => {
    const none = reader([]);
    expect(
      await findTodo(none.page, undefined, undefined, new AbortController().signal),
    ).toBeUndefined();
    expect(none.read).toEqual([]);
    const short = reader(pages(2, undefined));
    expect(
      await findTodo(short.page, 'cursor_0', undefined, new AbortController().signal),
    ).toBeUndefined();
    expect(short.read).toEqual(['cursor_0', 'cursor_1']);
  });

  it('ignores a call from the revert boundary on', async () => {
    const list = pages(3, 0);
    const { page } = reader(list);
    // The call of page 0 is msg_000310; a boundary before it takes it back.
    expect(
      await findTodo(page, 'cursor_0', 'msg_000300', new AbortController().signal),
    ).toBeUndefined();
  });

  it('stops when aborted (the chat editor closed)', async () => {
    const controller = new AbortController();
    const { read } = reader([]);
    const found = await findTodo(
      (cursor) => {
        read.push(cursor);
        controller.abort();
        return Promise.resolve(pages(3, 2)[0] as HistoryPage);
      },
      'cursor_0',
      undefined,
      controller.signal,
    );
    expect(found).toBeUndefined();
    expect(read).toEqual(['cursor_0']);
  });
});
