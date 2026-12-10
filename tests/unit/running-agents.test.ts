// SPEC-SUB-04, FR-SUB-01, FR-SUB-02, FR-UI-01 (issue 301): the running subagents of a chat's session
// for the "N agents" pill and its list, from a real session store: 0, 1, 5, 50 and 1,000 running
// subagents, depth 1, 2 and 10, an agent name and a task of 260 characters, bidi controls, the
// task from the call or from the title, and the Quick Pick of `opencode.subagents.show`.
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import {
  AGENT_ROW_NAME_LENGTH,
  AGENT_ROW_TASK_LENGTH,
  MAX_AGENT_LEVEL,
  MAX_AGENT_ROWS,
} from '../../src/chat/protocol';
import { runningAgents } from '../../src/chat/runningAgents';
import { MAX_PICK_ROWS, showRunningAgents } from '../../src/chat/runningAgentsPick';
import { viewSession } from '../../src/chat/view';
import { COMMANDS } from '../../src/ids';
import type { Message, Part } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';
import { mock } from './vscode-mock';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

interface Spec {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  /** Works (server status busy). */
  busy?: boolean;
}

/** A store with these sessions, in order (a parent before its children); `s0` is the chat's. */
function storeOf(sessions: Spec[]): SessionStore {
  const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
  store.applySnapshot({
    sessions: sessions.map((one, index) => ({
      id: one.id,
      ...(one.parentID === undefined ? {} : { parentID: one.parentID }),
      ...(one.title === undefined ? {} : { title: one.title }),
      ...(one.agent === undefined ? {} : { agent: one.agent }),
      time: { created: index + 1, updated: index + 2 },
    })),
    active: Object.fromEntries(sessions.filter((one) => one.busy).map((one) => [one.id, {}])),
    permissions: [],
    forms: [],
    messages: new Map(),
    inbox: new Map(),
  });
  return store;
}

/** `count` working subagents of `s0`, side by side. */
const flat = (count: number, extra: Partial<Spec> = {}): SessionStore =>
  storeOf([
    { id: 's0', title: 'Main' },
    ...Array.from({ length: count }, (_, index) => ({
      id: `c${String(index)}`,
      parentID: 's0',
      title: `Task ${String(index)}`,
      agent: 'explore',
      busy: true,
      ...extra,
    })),
  ]);

/** The sessions below `s0` that work: what the Status Bar and the view count. */
const runningOf = (store: SessionStore): number =>
  store.descendants('s0').filter((one) => store.serverStatus(one.id) !== 'idle').length;

const rowsOf = (store: SessionStore, limit?: number) =>
  runningAgents(store, 's0', store.descendants('s0'), limit);

describe('runningAgents (SPEC-SUB-04, issue 301)', () => {
  it('0 running: no rows, and a session that is idle is not listed', () => {
    expect(rowsOf(flat(0))).toEqual({ rows: [], total: 0, waiting: 0 });
    const idle = flat(3, { busy: false });
    expect(rowsOf(idle)).toEqual({ rows: [], total: 0, waiting: 0 });
  });

  it.each([1, 5, 50])('%i running: one row each, in the order they were created', (count) => {
    const found = rowsOf(flat(count));
    expect(found.total).toBe(count);
    expect(found.waiting).toBe(0);
    expect(found.rows.map((row) => row.id)).toEqual(
      Array.from({ length: count }, (_, index) => `c${String(index)}`),
    );
    expect(found.rows[0]).toEqual({
      id: 'c0',
      agent: 'explore',
      task: 'Task 0',
      status: 'working',
      level: 1,
    });
  });

  it('1000 running: 200 rows, the count of all, none of the rest', () => {
    const store = flat(1000);
    const found = rowsOf(store);
    expect(MAX_AGENT_ROWS).toBe(200);
    expect(found.rows).toHaveLength(200);
    expect(found.total).toBe(1000);
    expect(found.total).toBe(runningOf(store));
    expect(found.rows.at(-1)?.id).toBe('c199');
    // A Quick Pick takes more.
    expect(rowsOf(store, MAX_PICK_ROWS).rows).toHaveLength(1000);
    expect(rowsOf(store, 0)).toMatchObject({ rows: [], total: 1000 });
  });

  it.each([
    [1, [1]],
    [2, [1, 2]],
    [10, [1, 2, 3, 3, 3, 3, 3, 3, 3, 3]],
  ])('depth %i: levels counted from the chat, three at most', (depth, levels) => {
    const store = storeOf([
      { id: 's0' },
      ...Array.from({ length: depth }, (_, index) => ({
        id: `s${String(index + 1)}`,
        parentID: `s${String(index)}`,
        busy: true,
      })),
    ]);
    const found = rowsOf(store);
    expect(MAX_AGENT_LEVEL).toBe(3);
    expect(found.rows.map((row) => row.level)).toEqual(levels);
    expect(found.rows.map((row) => row.id)).toEqual(
      Array.from({ length: depth }, (_, index) => `s${String(index + 1)}`),
    );
  });

  it('a chain of 1,000 subagents does not overflow the stack and counts them all', () => {
    const store = storeOf([
      { id: 's0' },
      ...Array.from({ length: 1000 }, (_, index) => ({
        id: `s${String(index + 1)}`,
        parentID: `s${String(index)}`,
        busy: true,
      })),
    ]);
    const found = rowsOf(store);
    expect(found.total).toBe(1000);
    expect(found.rows).toHaveLength(200);
  });

  it('the tree order: a subagent, then those below it, then its next sibling', () => {
    const store = storeOf([
      { id: 's0' },
      { id: 'a', parentID: 's0', busy: true },
      { id: 'b', parentID: 's0', busy: true },
      { id: 'a1', parentID: 'a', busy: true },
      { id: 'b1', parentID: 'b', busy: true },
      { id: 'a2', parentID: 'a1', busy: true },
    ]);
    expect(rowsOf(store).rows.map((row) => [row.id, row.level])).toEqual([
      ['a', 1],
      ['a1', 2],
      ['a2', 3],
      ['b', 1],
      ['b1', 2],
    ]);
  });

  it('a subagent below one that is done is listed, at its depth', () => {
    const store = storeOf([
      { id: 's0' },
      { id: 'done', parentID: 's0' },
      { id: 'deep', parentID: 'done', busy: true },
    ]);
    expect(rowsOf(store).rows.map((row) => [row.id, row.level])).toEqual([['deep', 2]]);
  });

  it('another tree, and a session whose parent is not below the chat, are not listed', () => {
    const store = storeOf([
      { id: 's0' },
      { id: 'own', parentID: 's0', busy: true },
      { id: 'other', title: 'Another main session', busy: true },
      { id: 'foreign', parentID: 'other', busy: true },
    ]);
    expect(rowsOf(store).rows.map((row) => row.id)).toEqual(['own']);
    expect(runningAgents(store, 'other', store.descendants('other')).rows.map((r) => r.id)).toEqual(
      ['foreign'],
    );
    // A made-up `below` with a session of nobody's tree: it has no parent here, so it is left out.
    const lost = runningAgents(store, 's0', [{ id: 'own' }, { id: 'other' }]);
    expect(lost.rows.map((row) => row.id)).toEqual(['own']);
    expect(lost.total).toBe(1);
  });

  it('a subagent that waits for the user is marked and counted', () => {
    const store = flat(3);
    store.applyEvent(
      ev('permission.asked', { id: 'per_1', sessionID: 'c1', action: 'read', resources: [] }),
    );
    const found = rowsOf(store);
    expect(found.waiting).toBe(1);
    expect(found.total).toBe(3);
    expect(found.rows.map((row) => row.status)).toEqual(['working', 'waiting', 'working']);
  });

  it('260 characters of agent name and of task are cut, with the cut shown', () => {
    const store = flat(1, { title: 'T'.repeat(260), agent: 'A'.repeat(260) });
    const row = rowsOf(store).rows[0];
    expect(row?.agent).toBe(`${'A'.repeat(AGENT_ROW_NAME_LENGTH)}…`);
    // 260 is inside the task's limit: whole.
    expect(row?.task).toBe('T'.repeat(260));
    const cut = rowsOf(flat(1, { title: 'T'.repeat(1000) })).rows[0];
    expect(cut?.task).toBe(`${'T'.repeat(AGENT_ROW_TASK_LENGTH)}…`);
  });

  it('bidi controls show as escapes, never as themselves', () => {
    const row = rowsOf(flat(1, { title: 'a‮b⁦c', agent: 'x‏y' })).rows[0];
    expect(row?.task).toBe('a\\u{202E}b\\u{2066}c');
    expect(row?.agent).toBe('x\\u{200F}y');
    expect(JSON.stringify(row)).not.toMatch(/[‪-‮⁦-⁩‎‏]/u);
  });

  it('no agent and no title: the row has neither, not an empty text', () => {
    const row = rowsOf(
      storeOf([{ id: 's0' }, { id: 'c', parentID: 's0', title: '  ', busy: true }]),
    ).rows[0];
    expect(row).toEqual({ id: 'c', status: 'working', level: 1 });
  });

  it("the task is the call's description where the parent's messages are loaded, else the title", () => {
    const store = storeOf([
      { id: 's0' },
      { id: 'c', parentID: 's0', title: 'Title of the child', agent: 'explore', busy: true },
      { id: 'd', parentID: 's0', title: 'Title of d', busy: true },
    ]);
    // The store keeps the messages of the sessions with an open chat editor: the chat's own.
    store.registerOpenSessions(() => ['s0']);
    store.applyEvent(ev('session.execution.started', { sessionID: 's0' }));
    store.applyEvent(
      ev('session.step.started', { sessionID: 's0', assistantMessageID: 'msg_p', started: 1 }),
    );
    const call = { sessionID: 's0', assistantMessageID: 'msg_p', id: 'call_1', name: 'subagent' };
    store.applyEvent(ev('session.tool.input.started', call));
    store.applyEvent(
      ev('session.tool.called', {
        ...call,
        input: { description: 'Read the build scripts', agent: 'general' },
        executed: false,
      }),
    );
    store.applyEvent(ev('session.tool.progress', { ...call, metadata: { sessionID: 'c' } }));
    const rows = rowsOf(store).rows;
    expect(rows.find((row) => row.id === 'c')).toMatchObject({
      task: 'Read the build scripts',
      agent: 'general',
    });
    // No call of its own: the title.
    expect(rows.find((row) => row.id === 'd')?.task).toBe('Title of d');
  });

  it("the parent's history is read from its end, only as far back as the calls are found (N4)", () => {
    const store = storeOf([
      { id: 's0' },
      { id: 'c0', parentID: 's0', busy: true },
      { id: 'c1', parentID: 's0', busy: true },
    ]);
    let read = 0;
    const call = (child: string, task: string): Message => ({
      kind: 'assistant',
      id: `msg_${child}`,
      parts: [
        {
          kind: 'tool',
          id: `call_${child}`,
          name: 'subagent',
          status: 'running',
          state: 'streaming',
          input: { description: task, agent: 'general' },
          metadata: { sessionID: child },
          time: {},
        },
      ],
      time: { created: 1 },
      complete: true,
      incomplete: false,
    });
    // 5,000 older messages that count how often they are opened, then the calls of both children.
    const old = Array.from({ length: 5000 }, (_, index): Message => ({
      kind: 'assistant',
      id: `msg_${String(index)}`,
      get parts(): Part[] {
        read++;
        return [];
      },
      time: { created: 1 },
      complete: true,
      incomplete: false,
    }));
    const messages: Message[] = [...old, call('c0', 'First task'), call('c1', 'Second task')];
    const source = {
      session: (id: string) => store.session(id),
      serverStatus: (id: string) => store.serverStatus(id),
      displayStatus: (id: string) => store.displayStatus(id),
      messages: () => messages,
    };
    const found = runningAgents(source, 's0', store.descendants('s0'));
    expect(found.rows.map((row) => row.task)).toEqual(['First task', 'Second task']);
    expect(read).toBe(0);
    // A child whose call is not in the history reads all of it, once, for all its siblings.
    const lost = runningAgents({ ...source, messages: () => old }, 's0', store.descendants('s0'));
    expect(lost.rows.map((row) => row.task)).toEqual([undefined, undefined]);
    expect(read).toBe(5000);
  });

  it('the start of the run is the time the store has for it', () => {
    const store = flat(1);
    store.applyEvent(ev('session.execution.started', { sessionID: 'c0' }));
    const since = store.session('c0')?.time?.busy;
    expect(typeof since).toBe('number');
    expect(rowsOf(store).rows[0]?.since).toBe(since);
  });

  it('is the count the view and the Status Bar use, with and without rows to show', () => {
    for (const count of [0, 1, 5, 50, 1000]) {
      const store = flat(count);
      store.applyEvent(
        ev('permission.asked', { id: 'per_1', sessionID: 'c0', action: 'read', resources: [] }),
      );
      const view = viewSession(store, {
        sessionID: 's0',
        deleted: false,
        folder: undefined,
        t: format,
      });
      expect(view.subagents ?? 0, String(count)).toBe(runningOf(store));
      expect(view.runningAgents?.rows.length ?? 0).toBe(Math.min(count, 200));
      expect(view.runningAgents?.more).toBe(count > 200 ? count - 200 : undefined);
      expect(view.runningAgents?.waiting).toBe(count > 0 ? 1 : undefined);
    }
  });
});

describe('opencode.subagents.show (SPEC-SUB-04, FR-SUB-02, issue 301)', () => {
  beforeEach(() => {
    mock.reset();
  });
  const info = () =>
    mock.notifications.filter((each) => each.kind === 'info').map((each) => each.message);

  it('none works: says so, shows no Quick Pick', async () => {
    expect(await showRunningAgents(flat(0), 's0')).toBe(false);
    expect(info()).toEqual(['No subagents are working']);
    expect(mock.quickPicks).toEqual([]);
  });

  it('lists the running subagents with agent, task and status; the one picked opens in its chat', async () => {
    const store = flat(3);
    store.applyEvent(
      ev('permission.asked', { id: 'per_1', sessionID: 'c1', action: 'read', resources: [] }),
    );
    mock.pick = (items) => items[1];
    expect(await showRunningAgents(store, 's0')).toBe(false);
    const items = mock.quickPicks[0]?.items as {
      label: string;
      description: string;
      detail: string;
    }[];
    expect(items.map((item) => [item.label, item.description, item.detail])).toEqual([
      ['$(sync~spin) explore', 'Task 0', 'Working...'],
      ['$(bell) explore', 'Task 1', 'Waiting for you'],
      ['$(sync~spin) explore', 'Task 2', 'Working...'],
    ]);
    // A mock command answers nothing: the call is what counts, with the chat's session and the child.
    expect(mock.executed).toEqual([[COMMANDS.subagentOpen, { sessionID: 's0', childID: 'c1' }]]);
  });

  it('nothing picked: nothing opens', async () => {
    mock.pick = () => undefined;
    expect(await showRunningAgents(flat(2), 's0')).toBe(false);
    expect(mock.executed).toEqual([]);
  });

  it('an icon in a name or a task stays text, bidi controls show as escapes', async () => {
    mock.pick = () => undefined;
    await showRunningAgents(flat(1, { agent: '$(trash) x‮', title: '$(close) y' }), 's0');
    const item = (mock.quickPicks[0]?.items as { label: string; description: string }[])[0];
    expect(item?.label).toBe('$(sync~spin) \\$(trash) x\\u{202E}');
    expect(item?.description).toBe('\\$(close) y');
  });

  it('1,000 running: all in the list, no count in the title; more than that: the title says how many', async () => {
    mock.pick = () => undefined;
    await showRunningAgents(flat(1000), 's0');
    expect(mock.quickPicks[0]?.items).toHaveLength(1000);
    expect((mock.quickPicks[0]?.options as { title?: string }).title).toBeUndefined();
    await showRunningAgents(flat(1001), 's0');
    expect(mock.quickPicks[1]?.items).toHaveLength(1000);
    expect((mock.quickPicks[1]?.options as { title?: string }).title).toBe(
      '1001 subagents running',
    );
  });

  it('260 characters of name and task fit the entry, cut', async () => {
    mock.pick = () => undefined;
    await showRunningAgents(flat(1, { agent: 'A'.repeat(260), title: 'T'.repeat(260) }), 's0');
    const item = (mock.quickPicks[0]?.items as { label: string; description: string }[])[0];
    expect(item?.label.length).toBeLessThanOrEqual('$(sync~spin) '.length + 205);
    expect(item?.description.length).toBeLessThanOrEqual(205);
  });
});
