// SPEC-API-03, -05, -06, -07, -08, -09: the session store, with plain events as OpenCode 2.4.x
// sends them (shapes recorded by tests/contract/baseline.test.ts).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import type { ViewTool } from '../../src/chat/protocol';
import { viewMessages } from '../../src/chat/view';
import type { AssistantMessage, TextPart, ToolPart } from '../../src/store/model';
import { type Snapshot, type StoreChange, SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

const anyNumber = expect.any(Number) as number;
const log = { debug: vi.fn<(m: string) => void>(), warn: vi.fn<(m: string) => void>() };
let store: SessionStore;
let counter = 0;

/** An event as the stream delivers it: `id`, `created`, `type`, `data`. */
function ev(type: string, data: Json = {}, created = 1_000 + counter): ApiEvent {
  counter++;
  return { type, id: `evt_${String(counter)}`, created, data, raw: { type, data } };
}

const TOKENS = { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } };

function apply(...events: ApiEvent[]): void {
  for (const event of events) store.applyEvent(event);
}

const create = (id: string, extra: Json = {}) =>
  ev('session.created', {
    sessionID: id,
    projectID: 'p',
    location: { directory: '/work' },
    slug: 's',
    ...extra,
  });

/** The events of a one-step turn that answers `text` (after `session.created`). */
function turn(id: string, message: string, text: string, reasoning?: string): ApiEvent[] {
  return [
    ev('session.inbox.enqueued', {
      sessionID: id,
      inboxID: `msg_user_${message}`,
      item: { type: 'user', payload: { text: 'HELLO' }, delivery: 'steer' },
    }),
    ev('session.execution.started', { sessionID: id }),
    ev('session.inbox.delivered', { sessionID: id, inboxID: `msg_user_${message}` }),
    ev('session.step.started', {
      sessionID: id,
      assistantMessageID: message,
      agent: 'build',
      model: { id: 'mock-model', providerID: 'mock' },
      started: 2_000,
    }),
    ev('session.step.first-token', { sessionID: id, assistantMessageID: message }),
    ...(reasoning
      ? [
          ev('session.reasoning.started', {
            sessionID: id,
            assistantMessageID: message,
            ordinal: 0,
          }),
          ev('session.reasoning.delta', {
            sessionID: id,
            assistantMessageID: message,
            ordinal: 0,
            delta: reasoning,
          }),
          ev('session.reasoning.ended', {
            sessionID: id,
            assistantMessageID: message,
            ordinal: 0,
            text: reasoning,
          }),
        ]
      : []),
    ev('session.text.started', { sessionID: id, assistantMessageID: message, ordinal: 0 }),
    ev('session.text.delta', {
      sessionID: id,
      assistantMessageID: message,
      ordinal: 0,
      delta: text.slice(0, 3),
    }),
    ev('session.text.delta', {
      sessionID: id,
      assistantMessageID: message,
      ordinal: 0,
      delta: text.slice(3),
    }),
    ev('session.text.ended', { sessionID: id, assistantMessageID: message, ordinal: 0, text }),
    ev('session.step.streamed', { sessionID: id, assistantMessageID: message }),
    ev('session.step.ended', {
      sessionID: id,
      assistantMessageID: message,
      finish: 'stop',
      tokens: TOKENS,
      cost: 0.0002,
    }),
    ev('session.usage.updated', { sessionID: id, cost: 0.0002, tokens: TOKENS }),
    ev('session.execution.succeeded', { sessionID: id }),
  ];
}

const emptySnapshot = (extra: Partial<Snapshot> = {}): Snapshot => ({
  sessions: [],
  active: {},
  permissions: [],
  forms: [],
  messages: new Map(),
  inbox: new Map(),
  ...extra,
});

const sessionJson = (id: string, extra: Json = {}): Json => ({
  id,
  projectID: 'p',
  cost: 0,
  tokens: TOKENS,
  time: { created: 100, updated: 200 },
  location: { directory: '/work' },
  ...extra,
});

const textPart = () => assistant('msg_a').parts[0] as TextPart;

const assistant = (id: string): AssistantMessage => {
  const message = store.messages('ses_1').find((m) => m.id === id);
  if (message?.kind !== 'assistant') throw new Error(`no assistant message ${id}`);
  return message;
};

/** The sessions with an open chat editor: only their messages are kept. */
const open = new Set(['ses_1', 'ses_2', 'ses_3']);

beforeEach(() => {
  open.clear();
  for (const id of ['ses_1', 'ses_2', 'ses_3']) open.add(id);
  store = new SessionStore(log);
  store.registerOpenSessions(() => open);
  log.debug.mockClear();
  log.warn.mockClear();
  counter = 0;
});

describe('a full turn (SPEC-API-03)', () => {
  it('reduces a turn with reasoning and text to the expected state', () => {
    apply(create('ses_1'), ...turn('ses_1', 'msg_a', 'Hello there.', 'Thinking.'));
    apply(ev('session.renamed', { sessionID: 'ses_1', title: 'Mock title' }));
    expect(store.session('ses_1')).toMatchObject({
      id: 'ses_1',
      title: 'Mock title',
      directory: '/work',
      outcome: 'succeeded',
      cost: 0.0002,
      tokens: TOKENS,
      archived: false,
    });
    expect(store.serverStatus('ses_1')).toBe('idle');
    expect(store.messages('ses_1')).toEqual([
      { kind: 'user', id: 'msg_user_msg_a', text: 'HELLO', time: { created: anyNumber } },
      {
        kind: 'assistant',
        id: 'msg_a',
        agent: 'build',
        model: { id: 'mock-model', providerID: 'mock' },
        parts: [
          {
            kind: 'reasoning',
            ordinal: 0,
            text: 'Thinking.',
            state: 'done',
            time: { created: anyNumber, completed: anyNumber },
          },
          {
            kind: 'text',
            ordinal: 0,
            text: 'Hello there.',
            state: 'done',
            time: { created: anyNumber, completed: anyNumber },
          },
        ],
        time: {
          created: 2_000,
          firstToken: anyNumber,
          streamed: anyNumber,
          completed: anyNumber,
        },
        finish: 'stop',
        tokens: TOKENS,
        cost: 0.0002,
        complete: true,
        incomplete: false,
        snapshot: false,
      },
    ]);
    expect(store.inbox('ses_1')).toEqual([]);
  });

  it('is busy from the start of the execution until a terminal event, and keeps the outcome', () => {
    apply(create('ses_1'), ev('session.execution.started', { sessionID: 'ses_1' }));
    expect(store.serverStatus('ses_1')).toBe('busy');
    expect(store.workingSessions()).toEqual(['ses_1']);
    apply(
      ev('session.execution.failed', { sessionID: 'ses_1', error: { type: 'x', message: 'y' } }),
    );
    expect(store.serverStatus('ses_1')).toBe('idle');
    expect(store.session('ses_1')?.outcome).toBe('failed');
    apply(
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.execution.interrupted', { sessionID: 'ses_1', reason: 'user' }),
    );
    expect(store.session('ses_1')?.outcome).toBe('interrupted');
  });

  it('is retry from a scheduled retry until the next step event', () => {
    apply(create('ses_1'), ev('session.execution.started', { sessionID: 'ses_1' }));
    apply(
      ev('session.retry.scheduled', {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_a',
        attempt: 1,
      }),
    );
    expect(store.serverStatus('ses_1')).toBe('retry');
    expect(store.workingSessions()).toEqual(['ses_1']);
    apply(
      ev('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'msg_b', started: 5 }),
    );
    expect(store.serverStatus('ses_1')).toBe('busy');
  });

  it('keeps tool calls with any tool name, input and output (SPEC-API-08 AC-2)', () => {
    const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a' };
    apply(
      create('ses_1'),
      ev('session.step.started', { ...base, started: 5 }),
      ev('session.tool.input.started', { ...base, id: 'call_1', name: 'newtool' }),
      ev('session.tool.input.delta', { ...base, id: 'call_1', delta: '{"a":' }),
      ev('session.tool.input.delta', { ...base, id: 'call_1', delta: '1}' }),
    );
    const part = () => assistant('msg_a').parts[0] as ToolPart;
    expect(part()).toMatchObject({
      kind: 'tool',
      name: 'newtool',
      status: 'streaming',
      input: '{"a":1}',
    });
    apply(
      ev('session.tool.input.ended', { ...base, id: 'call_1', text: '{"a":1}' }),
      ev('session.tool.called', { ...base, id: 'call_1', input: { a: 1 }, executed: false }),
    );
    expect(part()).toMatchObject({ status: 'running', input: { a: 1 }, state: 'streaming' });
    apply(
      ev('session.tool.progress', { ...base, id: 'call_1', metadata: { pct: 50 } }),
      ev('session.tool.success', {
        ...base,
        id: 'call_1',
        content: [{ type: 'text', text: 'out' }],
        executed: true,
      }),
    );
    expect(part()).toEqual({
      kind: 'tool',
      id: 'call_1',
      name: 'newtool',
      status: 'completed',
      state: 'done',
      input: { a: 1 },
      content: [{ type: 'text', text: 'out' }],
      metadata: { pct: 50 },
      // When it began to stream, ran and ended: the duration of SPEC-CHAT-04.
      time: { created: anyNumber, ran: anyNumber, completed: anyNumber },
    });
    const { created = 0, ran = 0, completed = 0 } = part().time;
    expect(created < ran && ran < completed).toBe(true);
    apply(
      ev('session.tool.input.started', { ...base, id: 'call_2', name: 'read' }),
      ev('session.tool.failed', {
        ...base,
        id: 'call_2',
        error: { type: 'tool.execution', message: 'File not found' },
      }),
    );
    expect(assistant('msg_a').parts[1]).toMatchObject({
      status: 'error',
      error: { message: 'File not found' },
    });
  });

  it('stores the files of a step and the error of a failed step', () => {
    const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a' };
    apply(
      create('ses_1'),
      ev('session.step.started', { ...base, started: 5 }),
      ev('session.step.ended', {
        ...base,
        finish: 'stop',
        tokens: TOKENS,
        cost: 1,
        files: ['a.ts'],
      }),
      ev('session.step.started', { ...base, assistantMessageID: 'msg_b', started: 6 }),
      ev('session.step.failed', {
        ...base,
        assistantMessageID: 'msg_b',
        error: { type: 'aborted', message: 'Step interrupted' },
      }),
    );
    expect(assistant('msg_a').files).toEqual(['a.ts']);
    expect(assistant('msg_b')).toMatchObject({
      complete: true,
      error: { type: 'aborted', message: 'Step interrupted' },
    });
  });
});

describe('unknown and incomplete events (SPEC-API-08)', () => {
  // SPEC-API-08 AC-1
  it('AC-1: an unknown event type changes nothing and is logged once at debug', () => {
    apply(create('ses_1'));
    const before = JSON.stringify(store.sessions());
    apply(
      ev('session.future.thing', { sessionID: 'ses_1', x: 1 }),
      ev('session.future.thing', { sessionID: 'ses_1' }),
    );
    expect(JSON.stringify(store.sessions())).toBe(before);
    expect(log.debug).toHaveBeenCalledOnce();
    expect(log.debug.mock.calls[0]?.[0]).toContain('session.future.thing');
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('does not log the event types that later sub-issues reduce', () => {
    apply(ev('server.connected'), ev('session.compaction.started', { sessionID: 'ses_1' }));
    expect(log.debug).not.toHaveBeenCalled();
  });

  it('reports `mcp.status.changed` as a change of the MCP servers and keeps nothing of it (SPEC-CFG-08)', () => {
    const kinds: string[][] = [];
    store.onDidChange((change) => kinds.push([...change.kinds]));
    const before = JSON.stringify(store.sessions());
    apply(ev('mcp.status.changed', { server: 'x' }), ev('mcp.status.changed', {}));
    expect(kinds).toEqual([['mcp'], ['mcp']]);
    expect(JSON.stringify(store.sessions())).toBe(before);
    expect(log.debug).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('drops an event that lacks a required field, with a warning, and goes on', () => {
    apply(create('ses_1'));
    apply(
      ev('session.renamed', { sessionID: 'ses_1' }),
      ev('session.text.delta', { sessionID: 'ses_1', assistantMessageID: 'msg_a', ordinal: 0 }),
      ev('session.renamed', {}),
      ev('permission.asked', { id: 'per_1' }),
      ev('session.renamed', { sessionID: 'ses_1', title: 'Still works' }),
    );
    expect(log.warn.mock.calls.map(([m]) => m)).toEqual([
      'Dropped an event (session.renamed: missing title)',
      'Dropped an event (session.text.delta: missing delta)',
      'Dropped an event (session.renamed: missing sessionID)',
      'Dropped an event (permission.asked: missing id and sessionID)',
    ]);
    expect(store.session('ses_1')?.title).toBe('Still works');
  });

  it('ignores events of a session it does not know, and an event it saw before', () => {
    apply(ev('session.renamed', { sessionID: 'ses_x', title: 'T' }));
    expect(store.sessions()).toEqual([]);
    apply(create('ses_1'));
    const delta = ev('session.text.delta', {
      sessionID: 'ses_1',
      assistantMessageID: 'm',
      ordinal: 0,
      delta: 'a',
    });
    apply(delta, delta);
    expect((assistant('m').parts[0] as { text: string }).text).toBe('a');
  });

  it('stores a part it does not know as unknown, with its raw JSON', () => {
    store.applySnapshot(
      emptySnapshot({
        sessions: [sessionJson('ses_1')],
        messages: new Map([
          [
            'ses_1',
            [
              {
                id: 'm',
                type: 'assistant',
                time: { created: 1, completed: 2 },
                content: [{ type: 'image', url: 'u' }],
              },
            ],
          ],
        ]),
      }),
    );
    expect(assistant('m').parts).toEqual([
      { kind: 'unknown', type: 'image', raw: { type: 'image', url: 'u' } },
    ]);
  });
});

describe('sessions, children and deletion', () => {
  it('lists root sessions and the children of a session', () => {
    apply(
      create('ses_p'),
      create('ses_c1', { parentID: 'ses_p', title: 'Child task', agent: 'general' }),
      create('ses_c2', { parentID: 'ses_p' }),
    );
    expect(store.rootSessions().map((s) => s.id)).toEqual(['ses_p']);
    expect(store.childrenOf('ses_p').map((s) => s.id)).toEqual(['ses_c1', 'ses_c2']);
    expect(store.session('ses_c1')).toMatchObject({
      parentID: 'ses_p',
      title: 'Child task',
      agent: 'general',
    });
  });

  it('applies move, metadata, archive, agent and model events', () => {
    apply(
      create('ses_1'),
      ev('session.moved', { sessionID: 'ses_1', location: { directory: '/other' } }),
      ev('session.metadata.updated', {
        sessionID: 'ses_1',
        metadata: { vscodeExt: { reviewMode: 'perChange' } },
      }),
      ev('session.archived', { sessionID: 'ses_1' }),
      ev('session.agent.selected', { sessionID: 'ses_1', agent: 'plan' }),
      ev('session.model.selected', { sessionID: 'ses_1', model: { id: 'm', providerID: 'p' } }),
    );
    expect(store.session('ses_1')).toMatchObject({
      directory: '/other',
      metadata: { vscodeExt: { reviewMode: 'perChange' } },
      archived: true,
      agent: 'plan',
      model: { id: 'm', providerID: 'p' },
    });
    apply(ev('session.unarchived', { sessionID: 'ses_1' }));
    expect(store.session('ses_1')?.archived).toBe(false);
  });

  it('keeps the variant of a selected model, and none for an empty one (SPEC-CFG-07)', () => {
    apply(
      create('ses_1'),
      ev('session.model.selected', {
        sessionID: 'ses_1',
        model: { id: 'm', providerID: 'p', variant: 'high' },
      }),
    );
    expect(store.session('ses_1')?.model).toEqual({ id: 'm', providerID: 'p', variant: 'high' });
    apply(
      ev('session.model.selected', {
        sessionID: 'ses_1',
        model: { id: 'm', providerID: 'p', variant: '' },
      }),
    );
    expect(store.session('ses_1')?.model).toEqual({ id: 'm', providerID: 'p' });
    apply(
      ev('session.model.selected', {
        sessionID: 'ses_1',
        model: { id: 'n', providerID: 'p', variant: 7 },
      }),
    );
    expect(store.session('ses_1')?.model).toEqual({ id: 'n', providerID: 'p' });
  });

  it('reports `agent.updated` as a catalog change (SPEC-CFG-07)', () => {
    const kinds: string[][] = [];
    store.onDidChange((change) => kinds.push([...change.kinds]));
    apply(ev('agent.updated', {}));
    expect(kinds.flat()).toContain('catalog');
  });

  it('reports `command.updated` as a change of the commands, not of the catalog (SPEC-CHAT-08)', () => {
    const kinds: string[][] = [];
    store.onDidChange((change) => kinds.push([...change.kinds]));
    apply(ev('command.updated', {}));
    expect(kinds).toEqual([['commands']]);
  });

  it('removes a deleted session with its messages, inbox, requests and forms', () => {
    apply(create('ses_1'), create('ses_2'), ...turn('ses_1', 'msg_a', 'Hi there'));
    apply(
      ev('permission.asked', {
        id: 'per_1',
        sessionID: 'ses_1',
        action: 'read',
        resources: ['.env'],
      }),
      ev('form.created', { form: { id: 'frm_1', sessionID: 'ses_1', title: 'Q', fields: [] } }),
      ev('session.deleted', { sessionID: 'ses_1' }),
    );
    expect(store.sessions().map((s) => s.id)).toEqual(['ses_2']);
    expect(store.messages('ses_1')).toEqual([]);
    expect(store.permissions()).toEqual([]);
    expect(store.forms()).toEqual([]);
  });

  it('SPEC-SES-02: a deleted session leaves its children to their own events, as OpenCode sends one session.deleted for each', () => {
    apply(
      create('ses_1'),
      ev('session.created', { sessionID: 'ses_2', parentID: 'ses_1' }),
      ev('session.created', { sessionID: 'ses_3', parentID: 'ses_2' }),
      create('ses_4'),
    );
    expect(store.descendants('ses_1').map((child) => child.id)).toEqual(['ses_3', 'ses_2']);
    // In no fixed order (probed): the parent may go first.
    apply(
      ev('session.deleted', { sessionID: 'ses_1' }),
      ev('session.deleted', { sessionID: 'ses_3' }),
      ev('session.deleted', { sessionID: 'ses_2' }),
    );
    expect(store.sessions().map((s) => s.id)).toEqual(['ses_4']);
    expect(store.descendants('ses_1')).toEqual([]);
  });

  it('SPEC-SES-02: a rename from another client (the TUI) changes the title, also to one that is 10,000 characters long or has control characters', () => {
    apply(create('ses_1'));
    apply(ev('session.renamed', { sessionID: 'ses_1', title: 'From the TUI' }));
    expect(store.session('ses_1')?.title).toBe('From the TUI');
    apply(ev('session.renamed', { sessionID: 'ses_1', title: 'x'.repeat(10_000) }));
    expect(store.session('ses_1')?.title).toHaveLength(10_000);
    apply(ev('session.renamed', { sessionID: 'ses_1', title: 'a\u0000b\nc' }));
    expect(store.session('ses_1')?.title).toBe('a\u0000b\nc');
  });

  it('SPEC-SES-02: compacting runs from session.compaction.started to its end, its failure, the end of the execution or the deletion', () => {
    apply(create('ses_1'), create('ses_2'));
    expect(store.compacting('ses_1')).toBe(false);
    apply(ev('session.execution.started', { sessionID: 'ses_1' }));
    apply(ev('session.compaction.started', { sessionID: 'ses_1', reason: 'manual' }));
    expect(store.compacting('ses_1')).toBe(true);
    expect(store.compacting('ses_2')).toBe(false);
    const changes: string[] = [];
    store.onDidChange((change) => changes.push([...change.kinds].join()));
    apply(ev('session.compaction.ended', { sessionID: 'ses_1' }));
    expect(store.compacting('ses_1')).toBe(false);
    // The chat editor redraws: the status changed.
    expect(changes.some((kinds) => kinds.includes('status'))).toBe(true);
    apply(ev('session.compaction.started', { sessionID: 'ses_1', reason: 'auto' }));
    apply(
      ev('session.compaction.failed', { sessionID: 'ses_1', error: { type: 'x', message: 'y' } }),
    );
    expect(store.compacting('ses_1')).toBe(false);
    // An execution that ends without a compaction event (an interrupt) ends it too.
    apply(ev('session.compaction.started', { sessionID: 'ses_1', reason: 'manual' }));
    apply(ev('session.execution.interrupted', { sessionID: 'ses_1', reason: 'user' }));
    expect(store.compacting('ses_1')).toBe(false);
    apply(ev('session.execution.started', { sessionID: 'ses_1' }));
    apply(ev('session.compaction.started', { sessionID: 'ses_1', reason: 'manual' }));
    apply(ev('session.deleted', { sessionID: 'ses_1' }));
    expect(store.compacting('ses_1')).toBe(false);
    // An event of a session the store does not know changes nothing.
    apply(ev('session.compaction.started', { sessionID: 'ses_9' }));
    expect(store.compacting('ses_9')).toBe(false);
  });
});

describe('the inbox, permissions and forms', () => {
  it('queues, changes and cancels inbox items, and turns a delivered one into a user message', () => {
    apply(create('ses_1'));
    const enqueue = (id: string, text: string, delivery = 'queue') =>
      ev('session.inbox.enqueued', {
        sessionID: 'ses_1',
        inboxID: id,
        item: { type: 'user', payload: { text }, delivery },
      });
    apply(enqueue('i1', 'LATER 1'), enqueue('i2', 'LATER 2'));
    expect(store.inbox('ses_1')).toEqual([
      { id: 'i1', sessionID: 'ses_1', type: 'user', delivery: 'queue', text: 'LATER 1' },
      { id: 'i2', sessionID: 'ses_1', type: 'user', delivery: 'queue', text: 'LATER 2' },
    ]);
    apply(
      ev('session.inbox.delivery.changed', {
        sessionID: 'ses_1',
        inboxID: 'i1',
        delivery: 'steer',
      }),
      ev('session.inbox.cancelled', { sessionID: 'ses_1', inboxID: 'i2' }),
    );
    expect(store.inbox('ses_1').map((i) => [i.id, i.delivery])).toEqual([['i1', 'steer']]);
    apply(ev('session.inbox.delivered', { sessionID: 'ses_1', inboxID: 'i1' }));
    expect(store.inbox('ses_1')).toEqual([]);
    expect(store.messages('ses_1')).toMatchObject([{ kind: 'user', id: 'i1', text: 'LATER 1' }]);
  });

  it('counts the files and subagents of an inbox item, of any kind, and keeps no content', () => {
    apply(create('ses_1'));
    const enqueue = (id: string, payload: Json) =>
      ev('session.inbox.enqueued', {
        sessionID: 'ses_1',
        inboxID: id,
        item: { type: 'user', payload, delivery: 'queue' },
      });
    apply(
      enqueue('i0', { text: 'none' }),
      enqueue('i1', { text: 'one', files: [{ mime: 'image/png', data: 'aGk=' }] }),
      enqueue('i3', {
        files: [{ source: { uri: 'file:///a' } }, { source: { uri: 'https://x/a' } }],
        agents: [{ name: 'explore' }],
      }),
    );
    expect(store.inbox('ses_1').map((item) => [item.id, item.attachments])).toEqual([
      ['i0', undefined],
      ['i1', 1],
      ['i3', 3],
    ]);
    expect(JSON.stringify(store.inbox('ses_1'))).not.toContain('aGk=');
  });

  it('counts skills and every other array of the payload as attachments, but not text or metadata (Edit must not lose them)', () => {
    apply(create('ses_1'));
    const enqueue = (id: string, payload: Json) =>
      ev('session.inbox.enqueued', {
        sessionID: 'ses_1',
        inboxID: id,
        item: { type: 'user', payload, delivery: 'queue' },
      });
    apply(
      enqueue('s0', { text: 'none', files: [], agents: [], skills: [] }),
      enqueue('s1', { text: 'skill', skills: [{ id: 'skill_a' }] }),
      enqueue('s2', { text: '', skills: [{ id: 'skill_a' }, { id: 'skill_b' }] }),
      enqueue('s3', {
        text: 'mixed',
        files: [{ mime: 'image/png' }],
        agents: [{ name: 'explore' }],
        skills: [{ id: 'skill_a' }],
      }),
      enqueue('s4', { text: 'future', widgets: [{ a: 1 }, 'b'] }),
      enqueue('s5', { text: 'meta', metadata: { a: [1, 2, 3] }, other: 'x', n: 4 }),
      enqueue('s6', {
        text: 'many',
        skills: Array.from({ length: 1000 }, (_, i) => ({ id: `k${String(i)}` })),
      }),
    );
    expect(store.inbox('ses_1').map((item) => [item.id, item.attachments])).toEqual([
      ['s0', undefined],
      ['s1', 1],
      ['s2', 2],
      ['s3', 3],
      ['s4', 2],
      ['s5', undefined],
      ['s6', 1000],
    ]);
  });

  it('withdrawInbox drops only the candidates the list no longer has (SPEC-CHAT-05)', () => {
    apply(create('ses_1'));
    store.applyHistory(
      'ses_1',
      [],
      [
        { id: 'i1', type: 'user', payload: { text: 'one' }, delivery: 'queue' },
        { id: 'i2', type: 'user', payload: { text: 'two' }, delivery: 'queue' },
        { id: 'i3', type: 'user', payload: { text: 'three' }, delivery: 'queue' },
      ],
    );
    const changes: string[] = [];
    store.onDidChange((change) => changes.push([...change.kinds].join()));
    // Still listed: stays. Not a candidate: stays, although the list lacks it. An older list never adds.
    store.withdrawInbox('ses_1', ['i1'], [{ id: 'i1' }, { id: 'i9' }]);
    expect(store.inbox('ses_1').map((item) => item.id)).toEqual(['i1', 'i2', 'i3']);
    expect(changes).toEqual([]);
    store.withdrawInbox('ses_1', ['i2', 'i7'], [{ id: 'i1' }, { id: 'i3' }]);
    expect(store.inbox('ses_1').map((item) => item.id)).toEqual(['i1', 'i3']);
    expect(changes).toHaveLength(1);
    // 0 candidates, an empty list, an unknown session.
    store.withdrawInbox('ses_1', [], []);
    store.withdrawInbox('ses_9', ['i1'], []);
    expect(store.inbox('ses_1').map((item) => item.id)).toEqual(['i1', 'i3']);
    store.withdrawInbox('ses_1', ['i1', 'i3'], []);
    expect(store.inbox('ses_1')).toEqual([]);
  });

  it('keeps the files (by URI) and agents of a delivered message, not their content (F11, #168)', () => {
    apply(create('ses_1'));
    const file = (index: number) => ({
      data: 'QUJD',
      mime: 'text/plain',
      name: `f${String(index)}.ts`,
      source: { type: 'uri', uri: `file:///work/f${String(index)}.ts` },
    });
    const enqueue = (id: string, payload: Json) =>
      ev('session.inbox.enqueued', {
        sessionID: 'ses_1',
        inboxID: id,
        item: { type: 'user', payload, delivery: 'steer' },
      });
    apply(
      // 0: none, 1 file and an agent, n with inline files left out, very large: 150 files.
      enqueue('i0', { text: 'zero', files: [] }),
      enqueue('i1', { text: 'one', files: [file(1)], agents: [{ name: 'explore' }] }),
      enqueue('i2', {
        text: 'n',
        files: [file(1), { data: 'QQ==', mime: 'text/plain', name: 'inline' }, file(2), 'x'],
        agents: [{}, { name: '' }, { name: 'a'.repeat(5000) }],
      }),
      enqueue('i3', {
        text: 'huge',
        files: Array.from({ length: 150 }, (_, index) => file(index)),
      }),
      ...['i0', 'i1', 'i2', 'i3'].map((id) =>
        ev('session.inbox.delivered', { sessionID: 'ses_1', inboxID: id }),
      ),
    );
    const [zero, one, n, huge] = store.messages('ses_1') as unknown as {
      files?: unknown[];
      agents?: string[];
    }[];
    expect(zero?.files).toBeUndefined();
    expect(one).toMatchObject({
      files: [{ uri: 'file:///work/f1.ts', name: 'f1.ts', mime: 'text/plain' }],
      agents: ['explore'],
    });
    expect(JSON.stringify(one)).not.toContain('QUJD');
    expect(n?.files).toHaveLength(2);
    expect(n?.agents).toBeUndefined();
    expect(huge?.files).toHaveLength(100);
  });

  it('marks a session whose delivered message it never saw enqueued', () => {
    apply(
      create('ses_1'),
      ev('session.inbox.delivered', { sessionID: 'ses_1', inboxID: 'unknown' }),
    );
    expect(store.messages('ses_1')).toEqual([]);
    expect(store.takeStaleSessions()).toEqual(['ses_1']);
    expect(store.takeStaleSessions()).toEqual([]);
  });

  it('holds pending permission requests and forms until they are replied', () => {
    apply(
      create('ses_1'),
      ev('permission.asked', {
        id: 'per_1',
        sessionID: 'ses_1',
        action: 'read',
        resources: ['.env'],
        save: ['*.env'],
        source: { type: 'tool', messageID: 'msg_a', id: 'call_1' },
      }),
      ev('form.created', {
        form: {
          id: 'frm_1',
          sessionID: 'ses_1',
          title: 'Pick',
          fields: [{ key: 'k', title: 'Pick' }],
        },
      }),
    );
    expect(store.permissions('ses_1')).toMatchObject([
      {
        id: 'per_1',
        action: 'read',
        resources: ['.env'],
        source: { messageID: 'msg_a', toolID: 'call_1' },
      },
    ]);
    expect(store.forms('ses_1')).toMatchObject([
      { id: 'frm_1', title: 'Pick', fields: [{ key: 'k', title: 'Pick' }] },
    ]);
    expect(store.permissions('ses_2')).toEqual([]);
    apply(
      ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_1', reply: 'reject' }),
      ev('form.replied', { id: 'frm_1', sessionID: 'ses_1', answer: { k: 'B' } }),
    );
    expect(store.permissions()).toEqual([]);
    expect(store.forms()).toEqual([]);
    apply(
      ev('form.created', { form: { id: 'frm_2', sessionID: 'ses_1', title: 'Q', fields: [] } }),
      ev('form.cancelled', { id: 'frm_2', sessionID: 'ses_1' }),
    );
    expect(store.forms()).toEqual([]);
  });

  it('reports how each request settled: its reply, or withdrawn; keeps its save patterns (SPEC-PERM-08)', () => {
    const asked = (id: string) =>
      ev('permission.asked', {
        id,
        sessionID: 'ses_1',
        action: 'shell',
        resources: ['npm test'],
        save: ['npm test *', 3],
        source: { type: 'tool', messageID: 'msg_a', id: `call_${id}` },
      });
    apply(create('ses_1'), asked('per_1'), asked('per_2'), asked('per_3'), asked('per_4'));
    expect(store.permission('per_1')?.save).toEqual(['npm test *']);
    const changes: StoreChange[] = [];
    store.onDidChange((change) => changes.push(change));
    apply(
      ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_1', reply: 'once' }),
      ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_2', reply: 'always' }),
      ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_3', reply: 'reject' }),
      // An unknown request settles nothing.
      ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_9', reply: 'once' }),
    );
    store.withdrawPermissions(['per_4'], []);
    const settled = changes.flatMap((change) =>
      change.settled.map((entry) => `${entry.request.id} ${entry.how}`),
    );
    expect(settled).toEqual(['per_1 once', 'per_2 always', 'per_3 reject', 'per_4 withdrawn']);
    expect(store.permissions()).toEqual([]);
  });

  describe('how the store learned a request (#368, SPEC-CHG-09)', () => {
    const raw = (id: string): Json => ({
      id,
      sessionID: 'ses_1',
      action: 'edit',
      resources: [],
      save: [],
    });
    const snapshotWith = (ids: string[]) =>
      store.applySnapshot(
        emptySnapshot({ sessions: [sessionJson('ses_1')], permissions: ids.map(raw) }),
      );

    it('a request of a live event is live, also after a resync that lists it again', () => {
      apply(create('ses_1'), ev('permission.asked', raw('per_live')));
      expect(store.permissionLive('per_live')).toBe(true);
      snapshotWith(['per_live']);
      expect(store.permission('per_live')).toBeDefined();
      expect(store.permissionLive('per_live')).toBe(true);
    });

    it('a request first listed by a snapshot is not live, also when its event comes after', () => {
      snapshotWith(['per_late']);
      expect(store.permissionLive('per_late')).toBe(false);
      apply(ev('permission.asked', raw('per_late')));
      expect(store.permissionLive('per_late')).toBe(false);
      snapshotWith(['per_late']);
      expect(store.permissionLive('per_late')).toBe(false);
    });

    it('an unknown request is not live; a settled or withdrawn one goes, and is not live when listed again', () => {
      expect(store.permissionLive('per_x')).toBe(false);
      apply(
        create('ses_1'),
        ev('permission.asked', raw('per_1')),
        ev('permission.asked', raw('per_2')),
        ev('permission.asked', raw('per_3')),
      );
      apply(ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_1', reply: 'once' }));
      expect(store.permissionLive('per_1')).toBe(false);
      // A resync that no longer lists per_2 withdraws it; one that lists it again later is late.
      snapshotWith(['per_3']);
      expect(store.permissionLive('per_2')).toBe(false);
      expect(store.permissionLive('per_3')).toBe(true);
      snapshotWith(['per_2', 'per_3']);
      expect(store.permissionLive('per_2')).toBe(false);
      expect(store.permissionLive('per_3')).toBe(true);
    });

    it.each([
      [
        'a reply',
        () => apply(ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_1' })),
      ],
      [
        'a Stop of its session',
        () => apply(ev('session.execution.interrupted', { sessionID: 'ses_1', reason: 'user' })),
      ],
      ['a withdrawal after a cancel', () => store.withdrawPermissions(['per_1'], [])],
      ['markInterrupted', () => void store.markInterrupted(['ses_1'])],
      ['a deleted session', () => apply(ev('session.deleted', { sessionID: 'ses_1' }))],
      ['a snapshot that no longer lists it', () => snapshotWith([])],
    ])('after %s, the same ID listed by a snapshot is not live', (_name, end) => {
      apply(create('ses_1'), ev('permission.asked', raw('per_1')));
      expect(store.permissionLive('per_1')).toBe(true);
      end();
      expect(store.permission('per_1')).toBeUndefined();
      snapshotWith(['per_1']);
      expect(store.permission('per_1')).toBeDefined();
      expect(store.permissionLive('per_1')).toBe(false);
    });

    it('an ask that waited in the buffer of a resync or during a history load is not live; one as it happens is', () => {
      apply(create('ses_1'));
      store.applyEvent(ev('permission.asked', raw('per_buffered')), { replayed: true });
      store.applyEvent(ev('permission.asked', raw('per_live')));
      expect(store.permission('per_buffered')).toBeDefined();
      expect(store.permissionLive('per_buffered')).toBe(false);
      expect(store.permissionLive('per_live')).toBe(true);
      // The flag does not stick to the next event.
      store.applyEvent(ev('permission.asked', raw('per_next')));
      expect(store.permissionLive('per_next')).toBe(true);
    });

    it('1,000 requests: the live ones stay live across a resync, those first listed there do not', () => {
      const ids = Array.from({ length: 1000 }, (_, index) => `per_${String(index)}`);
      apply(create('ses_1'));
      for (const id of ids.slice(0, 500)) apply(ev('permission.asked', raw(id)));
      snapshotWith(ids);
      expect(ids.map((id) => store.permissionLive(id))).toEqual(ids.map((_, index) => index < 500));
      snapshotWith([]);
      expect(ids.some((id) => store.permissionLive(id))).toBe(false);
    });
  });

  it("keeps the latest note of a child session and rebuilds its parent's subagent row (SPEC-SUB-03)", () => {
    apply(
      create('ses_1'),
      create('ses_2', { parentID: 'ses_1' }),
      ev('permission.asked', {
        id: 'per_1',
        sessionID: 'ses_2',
        action: 'read',
        resources: ['.env'],
        source: { type: 'tool', messageID: 'msg_c', id: 'call_c' },
      }),
    );
    store.registerOpenSessions(() => ['ses_1']);
    store.applyHistory(
      'ses_1',
      [
        {
          id: 'msg_p',
          type: 'assistant',
          time: { created: 2 },
          content: [
            {
              type: 'tool',
              id: 'call_s',
              name: 'subagent',
              state: { status: 'completed', input: {}, metadata: { sessionID: 'ses_2' } },
            },
          ],
        },
      ],
      [],
    );
    const version = store.messageVersion('ses_1', 'msg_p');
    const request = store.permission('per_1');
    if (!request) throw new Error('no request');
    store.setPermissionNote(request, 'withdrawn');
    expect(store.subagentNote('ses_2')).toBe('withdrawn');
    expect(store.permissionNote('msg_c', 'call_c')).toBe('withdrawn');
    expect(store.messageVersion('ses_1', 'msg_p')).not.toBe(version);
    // A root session's request is no subagent's.
    expect(store.subagentNote('ses_1')).toBeUndefined();
  });

  it('keeps a note per tool call, oldest out first, and rebuilds the message that shows it', () => {
    apply(create('ses_1'));
    const request = (index: number) => ({
      id: `per_${String(index)}`,
      sessionID: 'ses_1',
      action: 'read',
      resources: [],
      save: [],
      source: { messageID: 'msg_a', toolID: `call_${String(index)}` },
      raw: {},
    });
    const changes: StoreChange[] = [];
    store.onDidChange((change) => changes.push(change));
    store.setPermissionNote(request(0), 'withdrawn');
    expect(store.permissionNote('msg_a', 'call_0')).toBe('withdrawn');
    expect(changes).toHaveLength(1);
    // The same note again changes nothing.
    store.setPermissionNote(request(0), 'withdrawn');
    expect(changes).toHaveLength(1);
    for (let index = 1; index <= 1000; index++)
      store.setPermissionNote(request(index), 'withdrawn');
    expect(store.permissionNote('msg_a', 'call_0')).toBeUndefined();
    expect(store.permissionNote('msg_a', 'call_1000')).toBe('withdrawn');
    // A request without a tool call has nowhere to show it.
    changes.length = 0;
    store.setPermissionNote({ sessionID: 'ses_1' }, 'withdrawn');
    expect(changes).toEqual([]);
  });
});

describe('the tool call of a pending permission request (#94, SPEC-PERM-08)', () => {
  const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a' };
  const row = (sessionID = 'ses_1', index = 0) =>
    viewMessages(store.messages(sessionID), format, store)
      .flatMap((message) => message.parts ?? [])
      .filter((part): part is ViewTool => part.kind === 'tool')[index];
  const asked = (id: string, extra: Json = {}) =>
    ev('permission.asked', {
      id,
      sessionID: 'ses_1',
      action: 'shell',
      resources: ['npm test'],
      source: { type: 'tool', messageID: 'msg_a', id: 'call_1' },
      ...extra,
    });
  const running = () => [
    create('ses_1'),
    ev('session.step.started', { ...base, started: 5 }),
    ev('session.tool.input.started', { ...base, id: 'call_1', name: 'shell' }),
    ev('session.tool.called', { ...base, id: 'call_1', input: { command: 'npm test' } }),
  ];

  it('waits while the request is pending, runs again once it is allowed, and rebuilds the message each time', () => {
    store.registerOpenSessions(() => ['ses_1']);
    apply(...running());
    expect(row()?.status).toBe('running');
    const before = store.messageVersion('ses_1', 'msg_a');
    apply(asked('per_1'));
    expect(row()?.status).toBe('waiting');
    const waiting = store.messageVersion('ses_1', 'msg_a');
    expect(waiting).not.toBe(before);
    expect(store.permissionPending('msg_a', 'call_1')).toBe(true);
    expect(store.permissionPending('msg_a', 'call_2')).toBe(false);
    apply(ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_1', reply: 'once' }));
    expect(row()?.status).toBe('running');
    expect(store.messageVersion('ses_1', 'msg_a')).not.toBe(waiting);
    apply(ev('session.tool.success', { ...base, id: 'call_1', content: [], executed: true }));
    expect(row()?.status).toBe('completed');
  });

  it('ends as the call ends after a deny, and is not waiting any more', () => {
    store.registerOpenSessions(() => ['ses_1']);
    apply(...running(), asked('per_1'));
    expect(row()?.status).toBe('waiting');
    apply(
      ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_1', reply: 'reject' }),
      ev('session.tool.failed', {
        ...base,
        id: 'call_1',
        error: { type: 'permission.rejected', message: 'No' },
      }),
    );
    expect(row()).toMatchObject({ status: 'error', error: 'No' });
  });

  it('is running again, with nothing stale, when the request is withdrawn or answered in another client', () => {
    store.registerOpenSessions(() => ['ses_1']);
    apply(...running(), asked('per_1'));
    expect(row()?.status).toBe('waiting');
    // Withdrawn by a Stop's relist.
    store.withdrawPermissions(['per_1'], []);
    expect(row()?.status).toBe('running');
    // Asked again, then a resync that no longer has it.
    apply(asked('per_2'));
    expect(row()?.status).toBe('waiting');
    store.applySnapshot(emptySnapshot({ sessions: [sessionJson('ses_1')] }));
    expect(store.permissionPending('msg_a', 'call_1')).toBe(false);
  });

  it('does not wait for a request of another call, and only while the call runs', () => {
    store.registerOpenSessions(() => ['ses_1']);
    apply(
      ...running(),
      asked('per_1', { source: { type: 'tool', messageID: 'msg_a', id: 'call_x' } }),
    );
    expect(row()?.status).toBe('running');
    apply(
      ev('session.tool.success', { ...base, id: 'call_1', content: [], executed: true }),
      asked('per_2'),
    );
    expect(row()?.status).toBe('completed');
  });

  it('0, 1, n requests on one call: waits until the last one is gone', () => {
    store.registerOpenSessions(() => ['ses_1']);
    apply(...running());
    // 0: running.
    expect(row()?.status).toBe('running');
    // 1: waiting; n: still waiting after one of two is answered.
    apply(asked('per_1'), asked('per_2'));
    expect(row()?.status).toBe('waiting');
    apply(ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_1', reply: 'once' }));
    expect(row()?.status).toBe('waiting');
    apply(ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_2', reply: 'once' }));
    expect(row()?.status).toBe('running');
  });

  it.each([1, 30, 1000])(
    '%i calls wait at once, each for its own request, and go one by one',
    (count) => {
      store.registerOpenSessions(() => ['ses_1']);
      const ids = Array.from({ length: count }, (_, index) => `call_${String(index)}`);
      apply(
        create('ses_1'),
        ev('session.step.started', { ...base, started: 5 }),
        ...ids.flatMap((id) => [
          ev('session.tool.input.started', { ...base, id, name: 'shell' }),
          ev('session.tool.called', { ...base, id, input: { command: id } }),
          asked(`per_${id}`, { source: { type: 'tool', messageID: 'msg_a', id } }),
        ]),
      );
      const statuses = () =>
        viewMessages(store.messages('ses_1'), format, store)
          .flatMap((message) => message.parts ?? [])
          .filter((part): part is ViewTool => part.kind === 'tool')
          .map((tool) => tool.status);
      expect(statuses()).toEqual(ids.map(() => 'waiting'));
      // Answer the first and the last: only those two run again.
      const first = ids[0] ?? '';
      const last = ids[count - 1] ?? '';
      apply(
        ev('permission.replied', { sessionID: 'ses_1', requestID: `per_${first}`, reply: 'once' }),
        ev('permission.replied', { sessionID: 'ses_1', requestID: `per_${last}`, reply: 'once' }),
      );
      const expected = ids.map((id) => (id === first || id === last ? 'running' : 'waiting'));
      expect(statuses()).toEqual(expected);
      // A resync without any request: nothing waits.
      store.applySnapshot(emptySnapshot({ sessions: [sessionJson('ses_1')] }));
      expect(ids.some((id) => store.permissionPending('msg_a', id))).toBe(false);
    },
  );

  it("shows a subagent's call as waiting in the history of the subagent's session", () => {
    store.registerOpenSessions(() => ['ses_1', 'ses_2']);
    const child = { sessionID: 'ses_2', assistantMessageID: 'msg_c' };
    apply(
      create('ses_1'),
      create('ses_2', { parentID: 'ses_1' }),
      ev('session.step.started', { ...child, started: 5 }),
      ev('session.tool.input.started', { ...child, id: 'call_c', name: 'shell' }),
      ev('session.tool.called', { ...child, id: 'call_c', input: { command: 'ls' } }),
      asked('per_c', {
        sessionID: 'ses_2',
        source: { type: 'tool', messageID: 'msg_c', id: 'call_c' },
      }),
    );
    expect(row('ses_2')?.status).toBe('waiting');
    apply(ev('permission.replied', { sessionID: 'ses_2', requestID: 'per_c', reply: 'once' }));
    expect(row('ses_2')?.status).toBe('running');
  });
});

describe('the session status (SPEC-API-06)', () => {
  const working = () =>
    apply(create('ses_1'), ev('session.execution.started', { sessionID: 'ses_1' }));

  it('AC-1: a working session with a pending permission is waiting for permission, and still counts as working', () => {
    working();
    expect(store.displayStatus('ses_1')).toBe('working');
    apply(
      ev('permission.asked', { id: 'per_1', sessionID: 'ses_1', action: 'read', resources: [] }),
    );
    expect(store.displayStatus('ses_1')).toBe('waiting-permission');
    expect(store.workingSessions()).toEqual(['ses_1']);
    expect(store.waitingSessions()).toEqual(['ses_1']);
    apply(ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_1', reply: 'once' }));
    expect(store.displayStatus('ses_1')).toBe('working');
  });

  it('ranks a pending form below a permission and above working, then the review flag', () => {
    working();
    apply(
      ev('form.created', { form: { id: 'frm_1', sessionID: 'ses_1', title: 'Q', fields: [] } }),
    );
    expect(store.displayStatus('ses_1')).toBe('waiting-answer');
    apply(
      ev('permission.asked', { id: 'per_1', sessionID: 'ses_1', action: 'read', resources: [] }),
    );
    expect(store.displayStatus('ses_1')).toBe('waiting-permission');
    apply(
      ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_1', reply: 'once' }),
      ev('form.cancelled', { id: 'frm_1', sessionID: 'ses_1' }),
    );
    store.setFlag('ses_1', 'review', true);
    expect(store.displayStatus('ses_1')).toBe('waiting-review');
    store.setFlag('ses_1', 'review', false);
    expect(store.displayStatus('ses_1')).toBe('working');
  });

  // SPEC-API-06 AC-3
  it('a held edit request waits for review, any other request of the session for permission (F10, #359)', () => {
    working();
    store.held = (request) => request.action === 'edit';
    apply(
      ev('permission.asked', { id: 'per_e', sessionID: 'ses_1', action: 'edit', resources: [] }),
    );
    expect(store.displayStatus('ses_1')).toBe('waiting-review');
    expect(store.waitingSessions()).toEqual(['ses_1']);
    apply(
      ev('permission.asked', { id: 'per_b', sessionID: 'ses_1', action: 'bash', resources: [] }),
    );
    expect(store.displayStatus('ses_1')).toBe('waiting-permission');
    apply(ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_b', reply: 'once' }));
    expect(store.displayStatus('ses_1')).toBe('waiting-review');
    apply(ev('permission.replied', { sessionID: 'ses_1', requestID: 'per_e', reply: 'once' }));
    expect(store.displayStatus('ses_1')).toBe('working');
    store.held = undefined;
  });

  it('derives error, cancelled, interrupted, done and idle from the last outcome and the client flags', () => {
    apply(create('ses_1'));
    expect(store.displayStatus('ses_1')).toBe('idle');
    apply(
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.execution.failed', { sessionID: 'ses_1', error: { type: 'x', message: 'y' } }),
    );
    expect(store.displayStatus('ses_1')).toBe('error');
    apply(
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.execution.interrupted', { sessionID: 'ses_1', reason: 'user' }),
    );
    expect(store.displayStatus('ses_1')).toBe('cancelled');
    // SPEC-INST-07: the flag goes before the outcome, which is that of the turn before a kill.
    store.setFlag('ses_1', 'interrupted', true);
    expect(store.displayStatus('ses_1')).toBe('interrupted');
    apply(
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.execution.failed', { sessionID: 'ses_1', error: { type: 'x', message: 'y' } }),
    );
    // A new turn cleared it.
    expect(store.displayStatus('ses_1')).toBe('error');
    store.setFlag('ses_1', 'interrupted', true);
    expect(store.displayStatus('ses_1')).toBe('interrupted');
    store.setFlag('ses_1', 'interrupted', false);
    expect(store.displayStatus('ses_1')).toBe('error');
    apply(
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.execution.succeeded', { sessionID: 'ses_1' }),
    );
    expect(store.displayStatus('ses_1')).toBe('done');
  });

  it('SPEC-INST-07: any new message or turn clears "interrupted"; working and waiting go first', () => {
    apply(create('ses_1'), create('ses_2'));
    store.setFlag('ses_1', 'interrupted', true);
    store.setFlag('ses_2', 'interrupted', true);
    apply(
      ev('session.inbox.enqueued', {
        sessionID: 'ses_1',
        inboxID: 'msg_1',
        item: { type: 'user', delivery: 'steer', payload: { text: 'go on' } },
      }),
    );
    expect(store.hasFlag('ses_1', 'interrupted')).toBe(false);
    expect(store.hasFlag('ses_2', 'interrupted')).toBe(true);
    apply(ev('session.execution.started', { sessionID: 'ses_2' }));
    expect(store.hasFlag('ses_2', 'interrupted')).toBe(false);
    expect(store.displayStatus('ses_2')).toBe('working');
  });

  it('SPEC-INST-07: a main session that goes on clears the flags of its subagents, at any depth; a subagent’s turn clears only its own', () => {
    apply(
      create('ses_1'),
      create('ses_c', { parentID: 'ses_1' }),
      create('ses_g', { parentID: 'ses_c' }),
      create('ses_2'),
      create('ses_d', { parentID: 'ses_2' }),
    );
    store.markInterrupted(['ses_1', 'ses_c', 'ses_g', 'ses_2', 'ses_d']);
    apply(ev('session.execution.started', { sessionID: 'ses_d' }));
    expect(['ses_2', 'ses_d'].map((id) => store.hasFlag(id, 'interrupted'))).toEqual([true, false]);
    store.clearInterrupted('ses_1');
    expect(
      ['ses_1', 'ses_c', 'ses_g', 'ses_2'].map((id) => store.hasFlag(id, 'interrupted')),
    ).toEqual([false, false, false, true]);
  });

  it('SPEC-INST-07: a turn that ends `interrupted` with the reason `shutdown` (a reject without a message) is cancelled, never interrupted', () => {
    apply(create('ses_1'));
    apply(
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.execution.interrupted', { sessionID: 'ses_1', reason: 'shutdown' }),
    );
    expect(store.hasFlag('ses_1', 'interrupted')).toBe(false);
    expect(store.displayStatus('ses_1')).toBe('cancelled');
  });

  describe('markInterrupted (SPEC-INST-07)', () => {
    const snapshotOf = (ids: string[], active: string[], permissions: Json[] = []) =>
      store.applySnapshot(
        emptySnapshot({
          sessions: ids.map((id) => sessionJson(id)),
          active: Object.fromEntries(active.map((id) => [id, { type: 'running' }])),
          permissions,
        }),
      );

    it('marks known idle sessions once, skips running and unknown ones, and withdraws their requests', () => {
      snapshotOf(
        ['ses_1', 'ses_2', 'ses_3'],
        ['ses_2'],
        [
          { id: 'per_1', sessionID: 'ses_1', action: 'read', resources: [] },
          { id: 'per_3', sessionID: 'ses_3', action: 'read', resources: [] },
        ],
      );
      const changes: StoreChange[] = [];
      store.onDidChange((change) => changes.push(change));
      expect(store.markInterrupted(['ses_1', 'ses_2', 'ses_x', 'ses_1'])).toEqual(['ses_1']);
      expect(store.displayStatus('ses_1')).toBe('interrupted');
      expect(store.displayStatus('ses_2')).toBe('working');
      expect(store.permissions().map((request) => request.id)).toEqual(['per_3']);
      // One change, with the withdrawal: the prompts go, nobody answers them.
      expect(changes).toHaveLength(1);
      expect(changes[0]?.withdrawn.permissions).toEqual(['per_1']);
      expect(changes[0]?.settled.map(({ how }) => how)).toEqual(['withdrawn']);
    });

    it('0, 1 and 200 candidates', () => {
      const ids = Array.from({ length: 200 }, (_, index) => `ses_${String(index)}`);
      snapshotOf(ids, []);
      expect(store.markInterrupted([])).toEqual([]);
      expect(store.markInterrupted(['ses_0'])).toEqual(['ses_0']);
      expect(store.markInterrupted(ids)).toHaveLength(200);
      expect(ids.every((id) => store.displayStatus(id) === 'interrupted')).toBe(true);
    });

    it('the flag stays through a resync and goes with a deleted session', () => {
      snapshotOf(['ses_1', 'ses_2'], []);
      store.markInterrupted(['ses_1', 'ses_2']);
      snapshotOf(['ses_1', 'ses_2'], []);
      expect(store.hasFlag('ses_1', 'interrupted')).toBe(true);
      apply(ev('session.deleted', { sessionID: 'ses_2' }));
      expect(store.hasFlag('ses_2', 'interrupted')).toBe(false);
      snapshotOf(['ses_1'], []);
      expect(store.hasFlag('ses_1', 'interrupted')).toBe(true);
    });
  });

  it('AC-2: a session that finished in a background tab is done until the user looks at it', () => {
    apply(create('ses_1'), create('ses_2'));
    store.setActiveSession('ses_2');
    apply(
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.execution.succeeded', { sessionID: 'ses_1' }),
    );
    apply(
      ev('session.execution.started', { sessionID: 'ses_2' }),
      ev('session.execution.succeeded', { sessionID: 'ses_2' }),
    );
    expect(store.displayStatus('ses_1')).toBe('done');
    expect(store.displayStatus('ses_2')).toBe('idle');
    store.setActiveSession('ses_1');
    expect(store.displayStatus('ses_1')).toBe('idle');
  });
});

describe('several sessions at once (SPEC-API-07 AC-1)', () => {
  it('routes interleaved events of three sessions to their own sessions', () => {
    apply(create('ses_1'), create('ses_2'), create('ses_3'));
    const runs = [
      turn('ses_1', 'msg_1', 'One one one'),
      turn('ses_2', 'msg_2', 'Two two two'),
      turn('ses_3', 'msg_3', 'Three three'),
    ];
    const longest = Math.max(...runs.map((run) => run.length));
    for (let i = 0; i < longest; i++) for (const run of runs) if (run[i]) apply(run[i]!);
    for (const [id, text] of [
      ['ses_1', 'One one one'],
      ['ses_2', 'Two two two'],
      ['ses_3', 'Three three'],
    ] as const) {
      const messages = store.messages(id);
      expect(messages).toHaveLength(2);
      expect((messages[1] as AssistantMessage).parts).toEqual([
        {
          kind: 'text',
          ordinal: 0,
          text,
          state: 'done',
          time: { created: anyNumber, completed: anyNumber },
        },
      ]);
      expect(store.displayStatus(id)).toBe('done');
    }
  });

  it('keeps the status of one session while another one streams', () => {
    apply(
      create('ses_1'),
      create('ses_2'),
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ...turn('ses_2', 'msg_2', 'Done'),
    );
    expect(store.serverStatus('ses_1')).toBe('busy');
    expect(store.serverStatus('ses_2')).toBe('idle');
  });
});

describe('subscribing', () => {
  it('reports each event once, with what changed', () => {
    const changes: StoreChange[] = [];
    const subscription = store.onDidChange((change) => changes.push(change));
    apply(create('ses_1'));
    apply(ev('session.renamed', { sessionID: 'ses_1', title: 'T' }));
    expect(changes).toHaveLength(2);
    expect([...changes[0]!.kinds].sort()).toEqual(['sessions', 'status']);
    expect([...changes[1]!.sessionIDs]).toEqual(['ses_1']);
    expect(changes[1]).toMatchObject({ reset: false });
    subscription.dispose();
    apply(ev('session.renamed', { sessionID: 'ses_1', title: 'U' }));
    expect(changes).toHaveLength(2);
  });

  it('reports a batch once, and does not report an ignored event', () => {
    const changes: StoreChange[] = [];
    store.onDidChange((change) => changes.push(change));
    store.batch(() =>
      apply(create('ses_1'), ev('session.renamed', { sessionID: 'ses_1', title: 'T' })),
    );
    expect(changes).toHaveLength(1);
    apply(ev('session.future.thing', { sessionID: 'ses_1' }));
    expect(changes).toHaveLength(1);
  });

  it('keeps going when a listener throws', () => {
    const seen = vi.fn();
    store.onDidChange(() => {
      throw new Error('broken view');
    });
    store.onDidChange(seen);
    apply(create('ses_1'));
    expect(seen).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith('A store listener failed: broken view');
  });

  it.each([
    'model.updated',
    'provider.updated',
    'integration.updated',
    'credential.updated',
    'credential.switched',
    'models-dev.refreshed',
  ])('reports %s as a change of the catalog, without a session (SPEC-CFG-09)', (type) => {
    const changes: StoreChange[] = [];
    store.onDidChange((change) => changes.push(change));
    apply(ev(type, {}));
    expect(changes).toHaveLength(1);
    expect([...changes[0]!.kinds]).toEqual(['catalog']);
    expect([...changes[0]!.sessionIDs]).toEqual([]);
    // Understood, so not logged as an unknown type (SPEC-API-08).
    expect(log.debug).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('asks the registered chat editors for their open sessions', () => {
    const own = new SessionStore(log);
    const a = own.registerOpenSessions(() => ['ses_1', 'ses_2']);
    own.registerOpenSessions(() => ['ses_2', 'ses_3']);
    expect(own.openSessions().sort()).toEqual(['ses_1', 'ses_2', 'ses_3']);
    expect(own.isOpen('ses_3')).toBe(true);
    expect(own.isOpen('ses_4')).toBe(false);
    a.dispose();
    expect(own.openSessions().sort()).toEqual(['ses_2', 'ses_3']);
  });
});

describe('a snapshot replaces the server state (SPEC-API-05)', () => {
  it('replaces sessions and status, keeps the client-only state of sessions that remain', () => {
    apply(create('ses_1'), create('ses_gone'));
    store.setFlag('ses_1', 'unattended', true);
    store.setFlag('ses_gone', 'unattended', true);
    store.applySnapshot(
      emptySnapshot({
        sessions: [
          sessionJson('ses_1', { title: 'From snapshot', outcome: 'succeeded' }),
          sessionJson('ses_2'),
        ],
        active: { ses_2: { type: 'running' } },
      }),
    );
    expect(store.sessions().map((s) => s.id)).toEqual(['ses_1', 'ses_2']);
    expect(store.session('ses_1')).toMatchObject({ title: 'From snapshot', outcome: 'succeeded' });
    expect(store.serverStatus('ses_2')).toBe('busy');
    expect(store.serverStatus('ses_1')).toBe('idle');
    expect(store.hasFlag('ses_1', 'unattended')).toBe(true);
    expect(store.hasFlag('ses_gone', 'unattended')).toBe(false);
  });

  it('AC-2: withdraws the permission requests and forms that are gone, reports a reset', () => {
    const changes: StoreChange[] = [];
    apply(
      create('ses_1'),
      ev('permission.asked', { id: 'per_1', sessionID: 'ses_1', action: 'read', resources: [] }),
      ev('permission.asked', { id: 'per_2', sessionID: 'ses_1', action: 'read', resources: [] }),
      ev('form.created', { form: { id: 'frm_1', sessionID: 'ses_1', title: 'Q', fields: [] } }),
    );
    store.onDidChange((change) => changes.push(change));
    store.applySnapshot(
      emptySnapshot({
        sessions: [sessionJson('ses_1')],
        permissions: [
          { id: 'per_2', sessionID: 'ses_1', action: 'read', resources: [] },
          { id: 'per_3', sessionID: 'ses_1', action: 'edit', resources: [] },
        ],
      }),
    );
    expect(store.permissions().map((p) => p.id)).toEqual(['per_2', 'per_3']);
    expect(store.forms()).toEqual([]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      reset: true,
      withdrawn: { permissions: ['per_1'], forms: ['frm_1'] },
    });
  });

  it('keeps the history of a session with a fetched history, oldest first, and drops the others', () => {
    apply(create('ses_1'), create('ses_2'), ...turn('ses_2', 'msg_b', 'Old news'));
    store.applySnapshot(
      emptySnapshot({
        sessions: [sessionJson('ses_1'), sessionJson('ses_2')],
        // Newest first, as the API sends it.
        messages: new Map([
          [
            'ses_1',
            [
              { id: 'msg_idle', type: 'idle', outcome: 'succeeded', time: { created: 30 } },
              {
                id: 'msg_a',
                type: 'assistant',
                time: { created: 20, completed: 25 },
                content: [
                  { type: 'reasoning', text: 'R' },
                  { type: 'text', text: 'Answer' },
                ],
                finish: 'stop',
              },
              { id: 'msg_u', type: 'user', text: 'Question', time: { created: 10 } },
            ],
          ],
        ]),
        inbox: new Map([
          ['ses_1', [{ id: 'i1', type: 'user', delivery: 'queue', payload: { text: 'next' } }]],
        ]),
      }),
    );
    expect(store.messages('ses_1').map((m) => [m.kind, m.id])).toEqual([
      ['user', 'msg_u'],
      ['assistant', 'msg_a'],
      ['other', 'msg_idle'],
    ]);
    expect(assistant('msg_a').parts).toEqual([
      { kind: 'reasoning', ordinal: 0, text: 'R', state: 'done' },
      { kind: 'text', ordinal: 0, text: 'Answer', state: 'done' },
    ]);
    expect(store.inbox('ses_1')).toMatchObject([{ id: 'i1', delivery: 'queue', text: 'next' }]);
    expect(store.messages('ses_2')).toEqual([]);
  });

  it('a turn that ended during the disconnect ends as done, unless its chat editor is the active one', () => {
    apply(
      create('ses_1'),
      create('ses_2'),
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.execution.started', { sessionID: 'ses_2' }),
    );
    store.setActiveSession('ses_2');
    store.applySnapshot(
      emptySnapshot({
        sessions: [
          sessionJson('ses_1', { outcome: 'succeeded' }),
          sessionJson('ses_2', { outcome: 'succeeded' }),
        ],
      }),
    );
    expect(store.displayStatus('ses_1')).toBe('done');
    expect(store.displayStatus('ses_2')).toBe('idle');
    // A session that was idle before is not "done" because of a snapshot.
    store.markSeen('ses_1');
    store.applySnapshot(
      emptySnapshot({ sessions: [sessionJson('ses_1', { outcome: 'succeeded' })] }),
    );
    expect(store.displayStatus('ses_1')).toBe('idle');
  });

  it('AC-3: a turn that ended during the disconnect is complete after the snapshot', () => {
    apply(
      create('ses_1'),
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'msg_a', started: 5 }),
      ev('session.text.started', { sessionID: 'ses_1', assistantMessageID: 'msg_a', ordinal: 0 }),
      ev('session.text.delta', {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_a',
        ordinal: 0,
        delta: 'Half',
      }),
    );
    expect(assistant('msg_a').parts[0]).toMatchObject({ text: 'Half', state: 'streaming' });
    store.applySnapshot(
      emptySnapshot({
        sessions: [sessionJson('ses_1', { outcome: 'succeeded' })],
        messages: new Map([
          [
            'ses_1',
            [
              {
                id: 'msg_a',
                type: 'assistant',
                time: { created: 5, completed: 9 },
                content: [{ type: 'text', text: 'Half and the rest.' }],
                finish: 'stop',
              },
            ],
          ],
        ]),
      }),
    );
    expect(store.serverStatus('ses_1')).toBe('idle');
    expect(assistant('msg_a')).toMatchObject({
      complete: true,
      incomplete: false,
      parts: [{ kind: 'text', text: 'Half and the rest.', state: 'done' }],
    });
  });

  describe('the times of a text part (SPEC-CHAT-15, FR-CHAT-23)', () => {
    const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a', ordinal: 0 };
    const start = () =>
      apply(
        create('ses_1'),
        ev('session.execution.started', { sessionID: 'ses_1' }),
        ev('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'msg_a', started: 5 }),
      );
    const snapshotWith = (content: Json[], id = 'msg_a') =>
      store.applySnapshot(
        emptySnapshot({
          sessions: [sessionJson('ses_1', { outcome: 'succeeded' })],
          messages: new Map([
            [
              'ses_1',
              [
                {
                  id,
                  type: 'assistant',
                  time: { created: 5, completed: 9 },
                  content,
                  finish: 'stop',
                },
              ],
            ],
          ]),
        }),
      );

    it('takes the times of its started and ended events', () => {
      start();
      apply(
        ev('session.text.started', base, 5_100),
        ev('session.text.delta', { ...base, delta: 'Hi' }, 5_200),
        ev('session.text.ended', { ...base, text: 'Hi there' }, 5_300),
      );
      expect(textPart().time).toEqual({ created: 5_100, completed: 5_300 });
    });

    it('ends a part whose end was missed with its step, so it still has a duration', () => {
      start();
      apply(
        ev('session.text.started', base, 6_000),
        ev('session.text.delta', { ...base, delta: 'Hi' }, 6_100),
        ev(
          'session.step.ended',
          { sessionID: 'ses_1', assistantMessageID: 'msg_a', finish: 'stop' },
          6_500,
        ),
      );
      expect(textPart()).toMatchObject({
        state: 'done',
        time: { created: 6_000, completed: 6_500 },
      });
    });

    it('survives a resync: the saved text has no time, so the part keeps the one this window saw', () => {
      start();
      apply(
        ev('session.text.started', base, 5_100),
        ev('session.text.ended', { ...base, text: 'Hi there' }, 5_300),
      );
      snapshotWith([{ type: 'text', text: 'Hi there' }]);
      expect(textPart()).toMatchObject({
        text: 'Hi there',
        time: { created: 5_100, completed: 5_300 },
      });
    });

    it('fills in what a resync lacks: the saved start gets the end this window saw', () => {
      start();
      apply(
        ev('session.text.started', base, 5_100),
        ev('session.text.ended', { ...base, text: 'Hi' }, 5_300),
      );
      snapshotWith([{ type: 'text', text: 'Hi', time: { created: 7 } }]);
      expect(textPart().time).toEqual({ created: 7, completed: 5_300 });
    });

    it('fills in what a resync lacks: a part this window saw start only gets the saved end', () => {
      start();
      apply(ev('session.text.started', base, 6_100));
      snapshotWith([{ type: 'text', text: 'Hi', time: { completed: 6_900 } }]);
      expect(textPart().time).toEqual({ created: 6_100, completed: 6_900 });
    });

    it('prefers a time OpenCode saved, and has none for a text this window never saw', () => {
      start();
      apply(ev('session.text.started', base, 5_100));
      snapshotWith([{ type: 'text', text: 'Saved', time: { created: 7, completed: 8 } }]);
      expect(textPart().time).toEqual({ created: 7, completed: 8 });
      snapshotWith([{ type: 'text', text: 'Never seen' }], 'msg_b');
      const unseen = store
        .messages('ses_1')
        .find((message) => message.id === 'msg_b' && message.kind === 'assistant');
      expect(unseen?.kind === 'assistant' ? unseen.parts[0] : undefined).not.toHaveProperty('time');
    });
  });

  it('after a gap, drops the text that streamed before it: later deltas must not be glued to it', () => {
    const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a', ordinal: 0 };
    apply(
      create('ses_1'),
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'msg_a', started: 5 }),
      ev('session.text.started', base),
      ev('session.text.delta', { ...base, delta: 'Hel' }),
    );
    expect(textPart()).toMatchObject({ text: 'Hel', state: 'streaming' });
    expect(textPart().gap).toBeUndefined();
    // The stream drops; "lo wor" is lost; the snapshot has no text of the part (not saved yet).
    store.applySnapshot(
      emptySnapshot({
        sessions: [sessionJson('ses_1')],
        active: { ses_1: { type: 'running' } },
        messages: new Map([
          [
            'ses_1',
            [
              {
                id: 'msg_a',
                type: 'assistant',
                time: { created: 5 },
                content: [{ type: 'text', text: '' }],
              },
            ],
          ],
        ]),
      }),
    );
    expect(store.serverStatus('ses_1')).toBe('busy');
    expect(assistant('msg_a')).toMatchObject({ incomplete: false });
    expect(textPart()).toMatchObject({ text: '', state: 'streaming', gap: true });
    // The buffered delta is replayed: only the rest, marked as having a gap, never "Helld".
    apply(ev('session.text.delta', { ...base, delta: 'ld' }));
    expect(textPart()).toMatchObject({ text: 'ld', state: 'streaming', gap: true });
    // The end of the part brings the whole text and clears the gap.
    apply(ev('session.text.ended', { ...base, text: 'Hello world' }));
    // The part started in this window: the snapshot part (no time saved) keeps its times.
    expect(textPart()).toEqual({
      kind: 'text',
      ordinal: 0,
      text: 'Hello world',
      state: 'done',
      time: { created: anyNumber, completed: anyNumber },
    });
  });

  it('after a gap, an interrupted turn shows the rest only, marked, never glued text', () => {
    const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a', ordinal: 0 };
    apply(
      create('ses_1'),
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'msg_a', started: 5 }),
      ev('session.text.delta', { ...base, delta: 'Hel' }),
    );
    store.applySnapshot(
      emptySnapshot({
        sessions: [sessionJson('ses_1')],
        active: { ses_1: { type: 'running' } },
        messages: new Map([
          ['ses_1', [{ id: 'msg_a', type: 'assistant', time: { created: 5 }, content: [] }]],
        ]),
      }),
    );
    apply(
      ev('session.text.delta', { ...base, delta: 'ld' }),
      ev('session.step.failed', {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_a',
        error: { type: 'aborted', message: 'Step interrupted' },
      }),
      ev('session.execution.interrupted', { sessionID: 'ses_1', reason: 'user' }),
    );
    expect(textPart()).toMatchObject({ text: 'ld', state: 'done', gap: true });
  });

  it('after a gap, text of an instance that ended in the meantime stays, the longer of the two', () => {
    const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a', ordinal: 0 };
    apply(
      create('ses_1'),
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'msg_a', started: 5 }),
      ev('session.text.started', base),
      ev('session.text.delta', { ...base, delta: 'Hel' }),
    );
    store.instanceEnded();
    store.applySnapshot(
      emptySnapshot({
        sessions: [sessionJson('ses_1')],
        messages: new Map([
          [
            'ses_1',
            [
              {
                id: 'msg_a',
                type: 'assistant',
                time: { created: 5 },
                content: [{ type: 'text', text: '' }],
              },
            ],
          ],
        ]),
      }),
    );
    expect(textPart()).toMatchObject({ text: 'Hel', state: 'incomplete' });
    expect(textPart().gap).toBeUndefined();
  });

  it('marks a part gap when its first event is a delta, or when it streams in a message known from a snapshot only', () => {
    const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a' };
    apply(
      create('ses_1'),
      ev('session.step.started', { ...base, started: 5 }),
      ev('session.text.delta', { ...base, ordinal: 0, delta: 'tail' }),
      ev('session.tool.input.delta', { ...base, id: 'call_1', delta: 'put":1}' }),
    );
    expect(textPart()).toMatchObject({ text: 'tail', gap: true });
    expect(assistant('msg_a').parts[1]).toMatchObject({ kind: 'tool', gap: true });
    apply(ev('session.tool.input.ended', { ...base, id: 'call_1', text: '{"input":1}' }));
    expect(assistant('msg_a').parts[1]).toMatchObject({ input: '{"input":1}' });
    expect((assistant('msg_a').parts[1] as { gap?: boolean }).gap).toBeUndefined();

    // A session opened in the middle of a step: its history has the part, empty.
    const own = new SessionStore(log);
    own.registerOpenSessions(() => ['ses_2']);
    own.applyEvent(create('ses_2'));
    own.applyEvent(ev('session.execution.started', { sessionID: 'ses_2' }));
    own.applyHistory(
      'ses_2',
      [
        {
          id: 'msg_b',
          type: 'assistant',
          time: { created: 5 },
          content: [{ type: 'text', text: '' }],
        },
      ],
      [],
    );
    expect(own.messages('ses_2')[0]).toMatchObject({ parts: [{ text: '', gap: true }] });
  });

  it('ignores a delta for a part that ended already, as a replay after a snapshot may bring', () => {
    const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a', ordinal: 0 };
    apply(
      create('ses_1'),
      ev('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'msg_a', started: 5 }),
      ev('session.text.ended', { ...base, text: 'Hello' }),
      ev('session.text.delta', { ...base, delta: 'Hel' }),
    );
    expect(textPart()).toMatchObject({ text: 'Hello', state: 'done' });
  });
});

describe('only sessions with an open chat editor keep messages', () => {
  it('keeps record, status, permissions and display status of every session, and no messages of the others', () => {
    open.delete('ses_2');
    apply(create('ses_1'), create('ses_2'));
    apply(...turn('ses_2', 'msg_b', 'Not kept'));
    apply(...turn('ses_1', 'msg_a', 'Kept'));
    expect(store.session('ses_2')).toMatchObject({ outcome: 'succeeded', cost: 0.0002 });
    expect(store.displayStatus('ses_2')).toBe('done');
    expect(store.messages('ses_2')).toEqual([]);
    expect(store.messages('ses_1')).toHaveLength(2);
    // A retry still ends with the next step, and a turn is busy, in a session without an editor.
    apply(
      ev('session.execution.started', { sessionID: 'ses_2' }),
      ev('session.retry.scheduled', {
        sessionID: 'ses_2',
        assistantMessageID: 'msg_c',
        attempt: 1,
      }),
    );
    expect(store.serverStatus('ses_2')).toBe('retry');
    apply(
      ev('session.step.started', { sessionID: 'ses_2', assistantMessageID: 'msg_c', started: 9 }),
    );
    expect(store.serverStatus('ses_2')).toBe('busy');
    expect(store.messages('ses_2')).toEqual([]);
    apply(
      ev('permission.asked', { id: 'per_1', sessionID: 'ses_2', action: 'read', resources: [] }),
    );
    expect(store.displayStatus('ses_2')).toBe('waiting-permission');
  });

  it('shows the history once the editor opened, and then the live events', () => {
    open.delete('ses_2');
    apply(create('ses_2'), ev('session.execution.started', { sessionID: 'ses_2' }));
    apply(
      ev('session.step.started', { sessionID: 'ses_2', assistantMessageID: 'msg_b', started: 5 }),
      ev('session.text.delta', {
        sessionID: 'ses_2',
        assistantMessageID: 'msg_b',
        ordinal: 0,
        delta: 'Not kept',
      }),
    );
    expect(store.messages('ses_2')).toEqual([]);
    open.add('ses_2');
    store.applyHistory(
      'ses_2',
      [
        {
          id: 'msg_b',
          type: 'assistant',
          time: { created: 5 },
          content: [{ type: 'text', text: '' }],
        },
      ],
      [],
    );
    expect(store.messages('ses_2')).toMatchObject([{ id: 'msg_b' }]);
    apply(
      ev('session.text.delta', {
        sessionID: 'ses_2',
        assistantMessageID: 'msg_b',
        ordinal: 0,
        delta: 'Live',
      }),
    );
    expect((store.messages('ses_2')[0] as AssistantMessage).parts[0]).toMatchObject({
      text: 'Live',
      gap: true,
    });
  });
});

describe('keeping displayed content when the instance ends (SPEC-API-09)', () => {
  const halfAnswer = () =>
    apply(
      create('ses_1'),
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'msg_a', started: 5 }),
      ev('session.text.delta', {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_a',
        ordinal: 0,
        delta: 'Half answer',
      }),
    );

  it('marks streaming text incomplete and keeps it, and nothing runs any more', () => {
    halfAnswer();
    store.instanceEnded();
    expect(store.serverStatus('ses_1')).toBe('idle');
    expect(assistant('msg_a')).toMatchObject({
      incomplete: true,
      parts: [{ text: 'Half answer', state: 'incomplete' }],
    });
  });

  it('AC-1: the half answer is still there, marked incomplete, after the restart and the resync', () => {
    halfAnswer();
    store.instanceEnded();
    // After a kill the saved message has an empty text part, or none at all.
    for (const content of [[{ type: 'text', text: '' }], []]) {
      store.applySnapshot(
        emptySnapshot({
          sessions: [sessionJson('ses_1')],
          messages: new Map([
            ['ses_1', [{ id: 'msg_a', type: 'assistant', time: { created: 5 }, content }]],
          ]),
        }),
      );
      expect(assistant('msg_a')).toMatchObject({
        incomplete: true,
        parts: [{ kind: 'text', text: 'Half answer', state: 'incomplete' }],
      });
    }
    // Not saved at all: it stays after the history.
    store.applySnapshot(
      emptySnapshot({ sessions: [sessionJson('ses_1')], messages: new Map([['ses_1', []]]) }),
    );
    expect(assistant('msg_a').incomplete).toBe(true);
  });

  it('ends the note when the session receives a new message', () => {
    halfAnswer();
    store.instanceEnded();
    apply(
      ev('session.inbox.enqueued', {
        sessionID: 'ses_1',
        inboxID: 'i1',
        item: {
          type: 'user',
          payload: { text: 'Continue where you left off.' },
          delivery: 'steer',
        },
      }),
    );
    expect(assistant('msg_a').incomplete).toBe(false);
  });

  describe('after the new message ended the note (#63)', () => {
    const newMessage = () =>
      apply(
        ev('session.inbox.enqueued', {
          sessionID: 'ses_1',
          inboxID: 'i1',
          item: { type: 'user', payload: { text: 'Continue.' }, delivery: 'steer' },
        }),
      );

    it('the answer stays ended, it does not stream again', () => {
      halfAnswer();
      store.instanceEnded();
      newMessage();
      expect(assistant('msg_a')).toMatchObject({
        incomplete: false,
        complete: false,
        ended: true,
        parts: [{ text: 'Half answer', state: 'incomplete' }],
      });
    });

    it('a resync keeps a half answer that was never saved', () => {
      halfAnswer();
      store.instanceEnded();
      newMessage();
      store.applySnapshot(
        emptySnapshot({ sessions: [sessionJson('ses_1')], messages: new Map([['ses_1', []]]) }),
      );
      expect(assistant('msg_a')).toMatchObject({
        incomplete: false,
        ended: true,
        parts: [{ text: 'Half answer', state: 'incomplete' }],
      });
    });

    it('a resync that reads the saved start of it brings neither the note nor the streaming back', () => {
      halfAnswer();
      store.instanceEnded();
      newMessage();
      for (const active of [{}, { ses_1: { type: 'running' } }]) {
        store.applySnapshot(
          emptySnapshot({
            sessions: [sessionJson('ses_1')],
            active,
            messages: new Map([
              [
                'ses_1',
                [
                  {
                    id: 'msg_a',
                    type: 'assistant',
                    time: { created: 5 },
                    content: [{ type: 'text', text: '' }],
                  },
                ],
              ],
            ]),
          }),
        );
        expect(assistant('msg_a')).toMatchObject({
          incomplete: false,
          ended: true,
          parts: [{ text: 'Half answer', state: 'incomplete' }],
        });
      }
    });
  });

  it('marks an unfinished saved message incomplete when nothing runs it, and not while something does', () => {
    const snapshot = (active: Json) =>
      emptySnapshot({
        sessions: [sessionJson('ses_1')],
        active,
        messages: new Map([
          [
            'ses_1',
            [
              {
                id: 'msg_a',
                type: 'assistant',
                time: { created: 5 },
                content: [{ type: 'text', text: '' }],
              },
            ],
          ],
        ]),
      });
    store.applySnapshot(snapshot({ ses_1: { type: 'running' } }));
    expect(assistant('msg_a')).toMatchObject({
      incomplete: false,
      parts: [{ state: 'streaming' }],
    });
    store.applySnapshot(snapshot({}));
    expect(assistant('msg_a')).toMatchObject({
      incomplete: true,
      parts: [{ state: 'incomplete' }],
    });
  });
});

describe('message versions and history pages (SPEC-API-10)', () => {
  /** User messages, newest first as the API lists them: IDs and times from `from` down. */
  const page = (from: number, count: number): Json[] =>
    Array.from({ length: count }, (_, index) => ({
      id: `msg_${String(from - index).padStart(3, '0')}`,
      type: 'user',
      text: 'x',
      time: { created: from - index },
    }));
  const ids = () => store.messages('ses_1').map((message) => message.id);

  it('changes the version of a message with every change of it, and of no other', () => {
    apply(create('ses_1'), ...turn('ses_1', 'msg_a', 'Hello'));
    const user = store.messageVersion('ses_1', 'msg_user_msg_a');
    const before = store.messageVersion('ses_1', 'msg_a');
    expect(before).toBeGreaterThan(0);
    apply(ev('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'msg_b' }));
    apply(
      ev('session.text.delta', {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_b',
        ordinal: 0,
        delta: 'H',
      }),
    );
    const streaming = store.messageVersion('ses_1', 'msg_b');
    apply(
      ev('session.text.delta', {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_b',
        ordinal: 0,
        delta: 'i',
      }),
    );
    expect(store.messageVersion('ses_1', 'msg_b')).toBeGreaterThan(streaming);
    expect(store.messageVersion('ses_1', 'msg_a')).toBe(before);
    expect(store.messageVersion('ses_1', 'msg_user_msg_a')).toBe(user);
    expect(store.messageVersion('ses_1', 'msg_none')).toBe(0);
    // The instance ends: the message that streamed changes, the finished one does not.
    store.instanceEnded();
    expect(store.messageVersion('ses_1', 'msg_a')).toBe(before);
    expect(store.messageVersion('ses_1', 'msg_b')).toBeGreaterThan(streaming);
  });

  it('puts an older page before the messages, keeps their versions, and takes the next cursor', () => {
    apply(create('ses_1'));
    store.applyHistory('ses_1', page(100, 3), [], 'cursor-1');
    expect(store.olderCursor('ses_1')).toBe('cursor-1');
    const version = store.messageVersion('ses_1', 'msg_100');
    store.prependHistory('ses_1', page(97, 2), 'cursor-2');
    expect(ids()).toEqual(['msg_096', 'msg_097', 'msg_098', 'msg_099', 'msg_100']);
    expect(store.messageVersion('ses_1', 'msg_100')).toBe(version);
    expect(store.olderCursor('ses_1')).toBe('cursor-2');
    // A page with messages it has already adds only the others; the last page ends the paging.
    store.prependHistory('ses_1', page(96, 2), undefined);
    expect(ids()[0]).toBe('msg_095');
    expect(ids()).toHaveLength(6);
    expect(store.olderCursor('ses_1')).toBeUndefined();
  });

  it('keeps the older pages and their cursor when the latest page is read again', () => {
    apply(create('ses_1'));
    store.applyHistory('ses_1', page(100, 3), [], 'cursor-1');
    store.prependHistory('ses_1', page(97, 3), 'cursor-2');
    // Two new messages: the latest page moved on.
    store.applyHistory('ses_1', page(102, 3), [], 'cursor-3');
    expect(ids()).toEqual([
      'msg_095',
      'msg_096',
      'msg_097',
      'msg_098',
      'msg_099',
      'msg_100',
      'msg_101',
      'msg_102',
    ]);
    expect(store.olderCursor('ses_1')).toBe('cursor-2');
    // Without older pages loaded, the latest page's cursor.
    store.applySnapshot(
      emptySnapshot({
        sessions: [sessionJson('ses_2')],
        messages: new Map([['ses_2', page(10, 2)]]),
        older: new Map([['ses_2', 'cursor-b']]),
      }),
    );
    expect(store.olderCursor('ses_2')).toBe('cursor-b');
    expect(store.olderCursor('ses_1')).toBeUndefined();
  });

  it('drops the older pages when the latest page does not reach them: no hole after a long gap', () => {
    apply(create('ses_1'));
    store.applyHistory('ses_1', page(100, 50), [], 'cursor-1');
    store.prependHistory('ses_1', page(50, 50), 'cursor-2');
    expect(ids()).toHaveLength(100);
    // A resync after 60 new messages: its latest page (a full one) shares no message with them.
    store.applyHistory('ses_1', page(160, 50), [], 'cursor-3');
    expect(ids()).toEqual(
      page(160, 50)
        .map((message) => String(message.id))
        .reverse(),
    );
    expect(store.olderCursor('ses_1')).toBe('cursor-3');
  });

  it('forgets the cursor of a deleted session, and ignores a page of a session without history', () => {
    apply(create('ses_1'));
    store.applyHistory('ses_1', page(100, 3), [], 'cursor-1');
    apply(ev('session.deleted', { sessionID: 'ses_1' }));
    expect(store.olderCursor('ses_1')).toBeUndefined();
    store.prependHistory('ses_2', page(10, 2), 'x');
    expect(store.messages('ses_2')).toEqual([]);
    expect(store.olderCursor('ses_2')).toBeUndefined();
  });
});

describe('retries, context overflow and the session tree (SPEC-CHAT-16, SPEC-SUB-05)', () => {
  const step = (message: string) =>
    ev('session.step.started', { sessionID: 'ses_1', assistantMessageID: message, started: 2_000 });

  it('keeps the scheduled retry while the status is retry; the next step ends it', () => {
    apply(create('ses_1'), ev('session.execution.started', { sessionID: 'ses_1' }), step('msg_a'));
    apply(
      ev('session.retry.scheduled', {
        sessionID: 'ses_1',
        attempt: 2,
        at: 5_000,
        error: { type: 'provider.rate-limit', status: 429, retryAfterMs: 200 },
      }),
    );
    expect(store.serverStatus('ses_1')).toBe('retry');
    expect(store.retryOf('ses_1')).toEqual({ attempt: 2, at: 5_000 });
    apply(step('msg_b'));
    expect(store.serverStatus('ses_1')).toBe('busy');
    expect(store.retryOf('ses_1')).toBeUndefined();
  });

  it('takes the wait from retryAfterMs when OpenCode names no time', () => {
    apply(create('ses_1'), ev('session.execution.started', { sessionID: 'ses_1' }));
    apply(
      ev(
        'session.retry.scheduled',
        {
          sessionID: 'ses_1',
          error: { type: 'provider.rate-limit', retryAfterMs: 3_000 },
        },
        50_000,
      ),
    );
    const retry = store.retryOf('ses_1');
    expect(retry?.attempt).toBe(1);
    // From the time of the event.
    expect(retry?.at).toBe(53_000);
    apply(ev('session.execution.failed', { sessionID: 'ses_1' }));
    expect(store.retryOf('ses_1')).toBeUndefined();
  });

  it('OS-3: marks provider.invalid-request after a failed compaction in the same execution as an overflow', () => {
    const invalid = { type: 'provider.invalid-request', message: 'prompt is too long' };
    apply(
      create('ses_1'),
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.compaction.started', { sessionID: 'ses_1', reason: 'auto' }),
      ev('session.compaction.failed', { sessionID: 'ses_1', error: invalid }),
      step('msg_a'),
      ev('session.step.failed', {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_a',
        error: invalid,
      }),
      ev('session.execution.failed', { sessionID: 'ses_1', error: invalid }),
      // The next execution starts afresh: the same error is no overflow there.
      ev('session.execution.started', { sessionID: 'ses_1' }),
      step('msg_b'),
      ev('session.step.failed', {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_b',
        error: invalid,
      }),
    );
    expect(assistant('msg_a').overflow).toBe(true);
    expect(assistant('msg_b').overflow).toBeUndefined();
  });

  it('OS-3: marks the overflow in a fetched history from its compaction record', () => {
    const invalid = { type: 'provider.invalid-request', message: 'prompt is too long' };
    apply(create('ses_1'));
    store.applyHistory(
      'ses_1',
      [
        // As 2.4.x lists it, newest first: the compaction record is newer than the failed step.
        { id: 'msg_8', type: 'idle', outcome: 'failed', error: invalid, time: { created: 8 } },
        { id: 'msg_7', type: 'compaction', reason: 'auto', error: invalid, time: { created: 7 } },
        { id: 'msg_6', type: 'assistant', time: { created: 6, completed: 6 }, error: invalid },
        { id: 'msg_5', type: 'user', text: 'again', time: { created: 5 } },
        // An invalid request without a failed compaction is no overflow.
        { id: 'msg_4', type: 'idle', outcome: 'failed', error: invalid, time: { created: 4 } },
        { id: 'msg_3', type: 'assistant', time: { created: 3, completed: 3 }, error: invalid },
        { id: 'msg_2', type: 'compaction', reason: 'auto', time: { created: 2 } },
        { id: 'msg_1', type: 'user', text: 'hi', time: { created: 1 } },
      ],
      [],
    );
    expect(assistant('msg_6').overflow).toBe(true);
    expect(assistant('msg_3').overflow).toBeUndefined();
  });

  it('lists the descendants deepest first, the ancestry, and whether the tree works', () => {
    apply(
      create('ses_1'),
      create('ses_2', { parentID: 'ses_1' }),
      create('ses_3', { parentID: 'ses_2' }),
      create('ses_4'),
    );
    expect(store.descendants('ses_1')).toEqual([
      { id: 'ses_3', depth: 2 },
      { id: 'ses_2', depth: 1 },
    ]);
    expect(store.ancestry('ses_3')).toEqual(['ses_3', 'ses_2', 'ses_1']);
    expect(store.treeBusy('ses_1')).toBe(false);
    apply(ev('session.execution.started', { sessionID: 'ses_3' }));
    expect(store.treeBusy('ses_1')).toBe(true);
    expect(store.treeBusy('ses_4')).toBe(false);
  });

  it('withdraws only the candidates a new list no longer has: it adds none and leaves the others (SPEC-CHAT-07)', () => {
    apply(
      create('ses_1'),
      create('ses_2'),
      ev('permission.asked', { id: 'per_1', sessionID: 'ses_1', action: 'read', resources: [] }),
      ev('permission.asked', { id: 'per_2', sessionID: 'ses_1', action: 'edit', resources: [] }),
      ev('permission.asked', { id: 'per_3', sessionID: 'ses_2', action: 'read', resources: [] }),
    );
    const changes: StoreChange[] = [];
    store.onDidChange((change) => changes.push(change));
    // The list was taken before per_4 was asked, and it still has per_5, answered meanwhile.
    apply(
      ev('permission.asked', { id: 'per_4', sessionID: 'ses_1', action: 'bash', resources: [] }),
    );
    changes.length = 0;
    store.withdrawPermissions(
      ['per_1', 'per_2'],
      [
        { id: 'per_2', sessionID: 'ses_1', action: 'edit', resources: [] },
        { id: 'per_5', sessionID: 'ses_1', action: 'read', resources: [] },
      ],
    );
    expect(store.permissions().map((request) => request.id)).toEqual(['per_2', 'per_3', 'per_4']);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.withdrawn.permissions).toEqual(['per_1']);
    expect([...(changes[0]?.sessionIDs ?? [])]).toEqual(['ses_1']);
    // Nothing gone: no change.
    store.withdrawPermissions(['per_2'], [{ id: 'per_2' }]);
    expect(changes).toHaveLength(1);
  });

  it('remembers how the compactions of the last execution ended until the next one starts (SPEC-CHAT-16)', () => {
    apply(create('ses_1'), ev('session.execution.started', { sessionID: 'ses_1' }));
    expect(store.compactionOf('ses_1')).toBeUndefined();
    apply(
      ev('session.compaction.ended', { sessionID: 'ses_1' }),
      ev('session.execution.succeeded', { sessionID: 'ses_1' }),
    );
    expect(store.compactionOf('ses_1')).toBe('ended');
    apply(
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.compaction.failed', { sessionID: 'ses_1', error: { type: 'x', message: 'y' } }),
      ev('session.compaction.ended', { sessionID: 'ses_1' }),
      ev('session.execution.failed', { sessionID: 'ses_1' }),
    );
    expect(store.compactionOf('ses_1')).toBe('failed');
    apply(ev('session.execution.started', { sessionID: 'ses_1' }));
    expect(store.compactionOf('ses_1')).toBeUndefined();
  });
});

describe('reasoning without text (SPEC-CHAT-04, #44)', () => {
  const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a', ordinal: 0 };
  const signature = { native: { signature: 'EqQBCkgIAxABGAIiQL' } };

  it('reduces the events of an answer whose provider keeps its reasoning to itself, with their times', () => {
    // As OpenCode 2.4.3 sends them for Claude Sonnet with thinking on by default (recorded
    // 2026-12-03): `started` and `ended` with the signature only, no delta, an empty text.
    apply(
      create('ses_1'),
      ev('session.execution.started', { sessionID: 'ses_1' }),
      ev('session.step.started', { ...base, started: 5 }, 1_000),
      ev('session.reasoning.started', { ...base, ...signature }, 1_010),
    );
    expect(textPart()).toEqual({
      kind: 'reasoning',
      ordinal: 0,
      text: '',
      state: 'streaming',
      time: { created: 1_010 },
    });
    apply(
      ev('session.reasoning.ended', { ...base, text: '', ...signature }, 5_240),
      ev('session.text.started', base, 5_250),
      ev('session.text.ended', { ...base, text: 'Done.' }, 5_300),
      ev('session.step.ended', { ...base, finish: 'stop', tokens: TOKENS, cost: 0 }, 5_310),
    );
    expect(assistant('msg_a').parts).toEqual([
      {
        kind: 'reasoning',
        ordinal: 0,
        text: '',
        state: 'done',
        time: { created: 1_010, completed: 5_240 },
      },
      {
        kind: 'text',
        ordinal: 0,
        text: 'Done.',
        state: 'done',
        time: { created: 5_250, completed: 5_300 },
      },
    ]);
    // Nothing of it is dropped or unknown.
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('keeps the streamed text when the end of a part brings an empty one', () => {
    apply(
      create('ses_1'),
      ev('session.step.started', { ...base, started: 5 }),
      ev('session.reasoning.started', base),
      ev('session.reasoning.delta', { ...base, delta: 'Weighing ' }),
      ev('session.reasoning.delta', { ...base, delta: 'options' }),
      ev('session.reasoning.ended', { ...base, text: '' }),
      ev('session.text.started', base),
      ev('session.text.delta', { ...base, delta: 'Hello' }),
      ev('session.text.ended', { ...base, text: '' }),
    );
    expect(assistant('msg_a').parts).toMatchObject([
      { kind: 'reasoning', text: 'Weighing options', state: 'done' },
      { kind: 'text', text: 'Hello', state: 'done' },
    ]);
    // A text in the end still wins over the deltas, as before.
    apply(ev('session.text.ended', { ...base, text: 'Hello there' }));
    expect(assistant('msg_a').parts[1]).toMatchObject({ text: 'Hello there' });
  });

  it('ends reasoning that never got its end with the step, stopped or failed, at the step time', () => {
    for (const [type, data] of [
      ['session.step.failed', { error: { type: 'aborted', message: 'Step interrupted' } }],
      ['session.step.ended', { finish: 'stop', tokens: TOKENS, cost: 0 }],
    ] as const) {
      store = new SessionStore(log);
      store.registerOpenSessions(() => open);
      apply(
        create('ses_1'),
        ev('session.step.started', { ...base, started: 5 }, 1_000),
        ev('session.reasoning.started', { ...base, ...signature }, 1_010),
        // A second part whose start was missed has no start time: it gets no end time either.
        ev('session.reasoning.delta', { ...base, ordinal: 1, delta: 'rest' }, 1_020),
        ev(type, { ...base, ...data }, 3_010),
      );
      expect(assistant('msg_a').parts, type).toMatchObject([
        { kind: 'reasoning', state: 'done', time: { created: 1_010, completed: 3_010 } },
        { kind: 'reasoning', ordinal: 1, state: 'done' },
      ]);
      expect((assistant('msg_a').parts[1] as TextPart).time, type).toBeUndefined();
    }
    // A part that ended keeps its own end.
    store = new SessionStore(log);
    store.registerOpenSessions(() => open);
    apply(
      create('ses_1'),
      ev('session.step.started', { ...base, started: 5 }, 1_000),
      ev('session.reasoning.started', base, 1_010),
      ev('session.reasoning.ended', { ...base, text: '' }, 2_000),
      ev('session.step.ended', { ...base, finish: 'stop', tokens: TOKENS, cost: 0 }, 3_010),
    );
    expect(textPart().time).toEqual({ created: 1_010, completed: 2_000 });
  });

  it('keeps a gap marked when the end brings no text to replace the rest that arrived', () => {
    apply(
      create('ses_1'),
      ev('session.step.started', { ...base, started: 5 }),
      ev('session.reasoning.delta', { ...base, delta: 'rest' }),
      ev('session.reasoning.ended', { ...base, text: '' }),
    );
    expect(textPart()).toMatchObject({ text: 'rest', state: 'done', gap: true });
  });

  it('reads the times of a text or reasoning part from its record, when it has them (SPEC-CHAT-15)', () => {
    apply(create('ses_1'));
    store.applyHistory(
      'ses_1',
      [
        {
          id: 'msg_a',
          type: 'assistant',
          time: { created: 5, completed: 9 },
          content: [
            { type: 'reasoning', text: '', native: {}, time: { created: 6, completed: 8 } },
            { type: 'reasoning', text: 'R', time: { created: 8 } },
            { type: 'text', text: 'Answer', time: { created: 8, completed: 9 } },
          ],
        },
      ],
      [],
    );
    expect(assistant('msg_a').parts).toEqual([
      {
        kind: 'reasoning',
        ordinal: 0,
        text: '',
        state: 'done',
        time: { created: 6, completed: 8 },
      },
      { kind: 'reasoning', ordinal: 1, text: 'R', state: 'done', time: { created: 8 } },
      {
        kind: 'text',
        ordinal: 0,
        text: 'Answer',
        state: 'done',
        time: { created: 8, completed: 9 },
      },
    ]);
  });
});
