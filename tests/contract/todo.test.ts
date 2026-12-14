// SPEC-CHAT-13, FR-CHAT-16.1 (#392): the agent's todo list from the extension's code against the
// released OpenCode binaries and the mock LLM. The todo tool is on by the extension's own config
// layer (`startLayer` of #391, SPEC-CFG-01); scripted `todowrite` calls reach the store from the
// event stream and from the history alike, and the todo line and the changed items of each row
// are made from them (src/chat/todo.ts). What OpenCode does with the tool itself is pinned by
// probes-todo.test.ts (P5, P6).
//
// Every start keeps the mock provider and model of the sandbox's user config: the extension's
// layer sets neither (the harness refuses a start that would hide them), and the test checks that
// the mock served every turn it sent.
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { findTodo, sessionTodo, todoBefore, viewTodo, viewTodoChanges } from '../../src/chat/todo';
import { startLayer, userContentOf } from '../../src/instance/configContent';
import { readUserConfig } from '../../src/instance/configFiles';
import { SessionStore } from '../../src/store/store';
import {
  cleanUp,
  createSession,
  eventsOf,
  type Instance,
  type OpenCodeEvent,
  prepare,
  runTurn,
  startOpencode,
} from './harness';
import { history } from './instance-config';
import { both, fromUser, notAfterTool } from './mock-llm';
import { TARGETS } from './versions';

afterEach(cleanUp);

const quiet = { debug: () => undefined, warn: () => undefined };

/** SPEC-CHAT-13 AC-1: five items, then two of them completed. */
const FIVE = [
  { content: 'Read the parser', status: 'in_progress' },
  { content: 'Write the failing test', status: 'pending' },
  { content: 'Fix the bug', status: 'pending' },
  { content: 'Run the tests', status: 'pending' },
  { content: 'Update the docs', status: 'pending' },
];
const TWO_DONE = FIVE.map((item, index) => ({
  ...item,
  status: index < 2 ? 'completed' : index === 2 ? 'in_progress' : 'pending',
}));

/** An event of the harness's stream as the extension's EventStream hands it to the store. */
function apiEvent(event: OpenCodeEvent): ApiEvent {
  const parsed: ApiEvent = { type: event.type, data: event.data ?? {}, raw: event };
  if (typeof event.id === 'string') parsed.id = event.id;
  if (typeof event.created === 'number') parsed.created = event.created;
  return parsed;
}

/** A store that knows the session and has its chat editor open, as the extension's. */
async function storeOf(instance: Instance, id: string): Promise<SessionStore> {
  const store = new SessionStore(quiet);
  const session = (await instance.api('GET', `/api/session/${id}`)).body.data as Json;
  store.applySnapshot({
    sessions: [session],
    active: {},
    permissions: [],
    forms: [],
    messages: new Map(),
    inbox: new Map(),
  });
  store.registerOpenSessions(() => [id]);
  return store;
}

/** The todo line and the changed items of each `todowrite` row, as the host makes them. */
function viewOf(store: SessionStore, id: string) {
  const messages = store.messages(id);
  const list = sessionTodo(messages, store.session(id)?.revert?.messageID, undefined);
  const rows = messages.flatMap((message) =>
    message.kind === 'assistant'
      ? message.parts.flatMap((part) =>
          part.kind === 'tool' && part.name === 'todowrite'
            ? [
                {
                  status: part.status,
                  changes: viewTodoChanges(
                    part,
                    todoBefore(messages, message.id, part.id, undefined, true),
                  ),
                },
              ]
            : [],
        )
      : [],
  );
  return { todo: list ? viewTodo(list) : undefined, rows };
}

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  it('SPEC-CHAT-13 AC-1 (FR-CHAT-16.1): with the tool on by the extension\'s layer, a list of 5 items and then 2 of them completed reach the store from the events and from the history alike: "Todo 2/5", both rows with their changed items; a failed call changes nothing; the read-back finds the list on older pages', async () => {
    const { mock, sandbox } = await prepare();
    // The host's own decision (no copy of its logic): no user layer sets the key, so ours does.
    const read = await readUserConfig(
      { XDG_CONFIG_HOME: sandbox.config },
      sandbox.work,
      sandbox.home,
    );
    const layer = startLayer(userContentOf(undefined), read, undefined);
    expect(layer.todoOn).toBe(true);
    expect(layer.built.value).toBeDefined();
    const instance = await startOpencode({
      binary,
      sandbox,
      env: { OPENCODE_CONFIG_CONTENT: layer.built.value as string },
    });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    const live = await storeOf(instance, id);
    live.applyHistory(id, [], []);
    const from = stream.mark();
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('FIRST'), notAfterTool),
        calls: [{ name: 'todowrite', args: { todos: FIVE } }],
      },
      {
        kind: 'tools',
        when: both(fromUser('SECOND'), notAfterTool),
        calls: [{ name: 'todowrite', args: { todos: TWO_DONE } }],
      },
      {
        kind: 'tools',
        when: both(fromUser('BAD'), notAfterTool),
        calls: [{ name: 'todowrite', args: { todos: [{ content: 'x', status: 'blocked' }] } }],
      },
    );
    for (const text of ['FIRST', 'SECOND', 'BAD']) await runTurn(instance, stream, id, text);
    // The mock served every request of the three turns, each whole: a call and the answer after it.
    const turns = mock.turns();
    expect(turns.length).toBeGreaterThanOrEqual(6);
    for (const turn of turns) expect(turn.aborted).toBe(false);

    // From the events, as the connection applies them.
    for (const event of eventsOf(stream, id, from)) live.applyEvent(apiEvent(event));
    const fromEvents = viewOf(live, id);
    expect(fromEvents.todo).toMatchObject({
      total: 5,
      counts: { pending: 2, in_progress: 1, completed: 2, cancelled: 0 },
      current: 'Fix the bug',
    });
    expect(fromEvents.todo?.items.map((item) => item.status)).toEqual(
      TWO_DONE.map((item) => item.status),
    );
    expect(fromEvents.rows.map((row) => row.status)).toEqual(['completed', 'completed', 'error']);
    expect(fromEvents.rows[0]?.changes?.items.map((item) => item.change)).toEqual(
      FIVE.map(() => 'added'),
    );
    expect(fromEvents.rows[1]?.changes).toEqual({
      items: [
        {
          change: 'changed',
          content: 'Read the parser',
          status: 'completed',
          before: 'in_progress',
        },
        {
          change: 'changed',
          content: 'Write the failing test',
          status: 'completed',
          before: 'pending',
        },
        { change: 'changed', content: 'Fix the bug', status: 'in_progress', before: 'pending' },
      ],
    });
    // The failed call has no list, so no changed items.
    expect(fromEvents.rows[2]?.changes).toBeUndefined();

    // From the history, as a chat editor opened later loads it (newest first, as the API lists).
    const loaded = await storeOf(instance, id);
    loaded.applyHistory(id, (await history(instance, id)).toReversed() as Json[], []);
    const fromHistory = viewOf(loaded, id);
    expect(fromHistory.todo).toEqual(fromEvents.todo);
    expect(fromHistory.rows).toEqual(fromEvents.rows);

    // The read-back over OpenCode's own paging: the newest page (2 messages, of the failed call)
    // has no list; `findTodo` goes on with its older cursor and finds the second call's list.
    const page = async (cursor: string | undefined) => {
      const query = cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const result = await instance.api('GET', `/api/session/${id}/message?limit=2${query}`);
      expect(result.status).toBe(200);
      const messages = result.body.data as Json[];
      const older = result.body.cursor?.next as string | undefined;
      return older !== undefined && messages.length >= 2 ? { messages, older } : { messages };
    };
    const newest = await page(undefined);
    expect(newest.older).toBeDefined();
    let reads = 0;
    const found = await findTodo(
      (cursor) => {
        reads++;
        return page(cursor);
      },
      newest.older,
      undefined,
      new AbortController().signal,
    );
    expect(reads).toBeGreaterThanOrEqual(1);
    expect(found).toMatchObject({ found: true, call: fromEvents.todo?.call });
    expect(found && viewTodo(found)).toMatchObject({ total: 5, found: true });
  });
});
