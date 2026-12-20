// SPEC-CHAT-01, -02, SPEC-API-10: what a chat editor shows, from a real session store, and the
// patches with what changed.
import { describe, expect, it } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import {
  MAX_PROMPT_LENGTH,
  PROTOCOL,
  QUEUE_LIST_LENGTH,
  QUEUE_TEXT_LENGTH,
  type ViewAgentList,
} from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import {
  hasContent,
  type PatchSource,
  PatchTracker,
  sessionChoice,
  tabTitle,
  viewAgents,
  viewConnection,
  viewHistory,
  viewMessage,
  viewMessages,
  viewQueue,
  viewSession,
  type ViewState,
} from '../../src/chat/view';
import type { AssistantMessage, Part, UserMessage } from '../../src/store/model';
import { WAITING_STATUSES } from '../../src/store/status';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

function storeWith(title?: string): SessionStore {
  const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
  store.registerOpenSessions(() => ['ses_a']);
  store.applySnapshot({
    sessions: [{ id: 'ses_a', title, time: { created: 1, updated: 2 } }],
    active: {},
    permissions: [],
    forms: [],
    messages: new Map([
      [
        'ses_a',
        [
          {
            id: 'msg_2',
            type: 'assistant',
            time: { created: 3, completed: 4 },
            content: [
              { type: 'reasoning', text: 'hmm', time: { completed: 4 } },
              { type: 'text', text: 'Hello <b>you</b>' },
              {
                type: 'tool',
                id: 'call_1',
                name: 'read',
                state: { status: 'completed', input: {} },
              },
              { type: 'future', x: 1 },
            ],
          },
          { id: 'msg_1', type: 'user', text: 'Hi', time: { created: 2 } },
        ],
      ],
    ]),
    inbox: new Map(),
  });
  return store;
}

describe('tabTitle (SPEC-CHAT-01)', () => {
  it('cuts the title at 40 characters with an ellipsis', () => {
    expect(tabTitle('short')).toBe('short');
    expect(tabTitle('x'.repeat(40))).toBe('x'.repeat(40));
    expect(tabTitle('x'.repeat(41))).toBe(`${'x'.repeat(39)}…`);
    expect([...tabTitle('y'.repeat(100))]).toHaveLength(40);
  });

  it('never splits a character: emoji, flags, families and accents count as one', () => {
    expect(tabTitle('😀'.repeat(45))).toBe(`${'😀'.repeat(39)}…`);
    expect(tabTitle('🇩🇪'.repeat(41))).toBe(`${'🇩🇪'.repeat(39)}…`);
    expect(tabTitle('👨‍👩‍👧'.repeat(40))).toBe('👨‍👩‍👧'.repeat(40));
    expect(tabTitle('e\u0301'.repeat(41))).toBe(`${'e\u0301'.repeat(39)}…`);
  });
});

describe('viewSession and viewConnection (SPEC-CHAT-02)', () => {
  it('SPEC-CHG-07: shows a staged revert by its boundary, and none once it is cleared', () => {
    const store = storeWith('Fix the build');
    const input = { sessionID: 'ses_a', deleted: false, folder: undefined, t: format };
    expect(viewSession(store, input)).not.toHaveProperty('revert');
    store.applyEvent(
      ev('session.revert.staged', {
        sessionID: 'ses_a',
        revert: { messageID: 'msg_3', snapshot: 'abc', files: [{ file: 'a.ts', patch: '' }] },
      }),
    );
    expect(viewSession(store, input).revert).toEqual({ messageID: 'msg_3' });
    store.applyEvent(ev('session.revert.cleared', { sessionID: 'ses_a' }));
    expect(viewSession(store, input)).not.toHaveProperty('revert');
  });
  it('shows the title, the status in words with its icon, and the folder only when given', () => {
    const store = storeWith('Fix the build');
    expect(
      viewSession(store, { sessionID: 'ses_a', deleted: false, folder: undefined, t: format }),
    ).toEqual({
      id: 'ses_a',
      title: 'Fix the build',
      status: 'idle',
      statusText: 'Idle',
      icon: 'circle-outline',
      presence: 'known',
    });
    expect(
      viewSession(store, { sessionID: 'ses_a', deleted: false, folder: 'api', t: format }).folder,
    ).toBe('api');
  });

  it('names the model and the agent: the selection, else those of the latest answer (SPEC-CHAT-02)', () => {
    const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.registerOpenSessions(() => ['ses_a']);
    const answer = (id: string, created: number, agent: string, model: string) => ({
      id,
      type: 'assistant',
      agent,
      model: { id: model, providerID: 'p' },
      time: { created, completed: created + 1 },
      content: [],
    });
    store.applySnapshot({
      sessions: [{ id: 'ses_a', title: 'T', time: { created: 1, updated: 2 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map([
        ['ses_a', [answer('msg_2', 5, 'plan', 'model-b'), answer('msg_1', 3, 'build', 'model-a')]],
      ]),
      inbox: new Map(),
    });
    const input = { sessionID: 'ses_a', deleted: false, folder: undefined, t: format };
    expect(viewSession(store, input)).toMatchObject({ model: 'model-b', agent: 'plan' });
    store.applyEvent(
      ev('session.model.selected', {
        sessionID: 'ses_a',
        model: { id: 'model-c', providerID: 'p' },
      }),
    );
    store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent: 'build' }));
    expect(viewSession(store, input)).toMatchObject({ model: 'model-c', agent: 'build' });
    // Unknown: neither is set (the header leaves them out).
    const none = viewSession(storeWith('T'), input);
    expect('model' in none || 'agent' in none).toBe(false);
  });

  it('gives the model as it reads, and the agents of the picker (SPEC-CFG-07)', () => {
    const store = storeWith('T');
    const base = { sessionID: 'ses_a', deleted: false, folder: undefined, t: format };
    const select = (model: Json) =>
      store.applyEvent(ev('session.model.selected', { sessionID: 'ses_a', model }));
    // Without the host's lists (the old shape): no label, no agents.
    select({ id: 'm1', providerID: 'p' });
    const bare = viewSession(store, base);
    expect(bare).toMatchObject({ model: 'm1' });
    expect('provider' in bare).toBe(false);
    expect('modelLabel' in bare || 'agentPicker' in bare).toBe(false);
    // With them: the catalog's name, the variant unless `default`, and the agent picker (the list
    // itself is no part of the session: `viewAgents`, #188).
    const models = [{ providerID: 'p', id: 'm1', name: 'Model One', providerName: 'P' }];
    const pickers = { models };
    const one = viewSession(store, { ...base, pickers });
    expect(one.modelLabel).toBe('Model One');
    // The provider as the catalog names it (issue 202).
    expect(one.provider).toBe('P');
    expect(one.agentPicker).toBe(true);
    expect('agents' in one || 'moreAgents' in one).toBe(false);
    select({ id: 'm1', providerID: 'p', variant: 'high' });
    expect(viewSession(store, { ...base, pickers }).modelLabel).toBe('Model One (high)');
    select({ id: 'm1', providerID: 'p', variant: 'default' });
    expect(viewSession(store, { ...base, pickers }).modelLabel).toBe('Model One');
    // A model the catalog does not know reads as its ID: no label needed.
    select({ id: 'unknown', providerID: 'p' });
    expect('modelLabel' in viewSession(store, { ...base, pickers })).toBe(false);
    // ... nor its provider: the header and the tooltip name the model alone.
    expect('provider' in viewSession(store, { ...base, pickers })).toBe(false);
    // No models yet (0): the picker is offered all the same, and the session says nothing of the
    // agents.
    const empty = viewSession(store, { ...base, pickers: { models: [] } });
    expect(empty.agentPicker).toBe(true);
    expect('agents' in empty || 'moreAgents' in empty).toBe(false);
    // Loading (not in the store) and deleted: no picker, whatever the host has.
    const loading = viewSession(store, { ...base, sessionID: 'ses_none', pickers });
    expect(loading.presence).toBe('loading');
    expect('agentPicker' in loading).toBe(false);
    expect('agentPicker' in viewSession(store, { ...base, deleted: true, pickers })).toBe(false);
    // A subagent's session: model and agent show, but no pickers.
    store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
    store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_c', agent: 'explore' }));
    const child = viewSession(store, { ...base, sessionID: 'ses_c', pickers });
    expect(child.agent).toBe('explore');
    expect('agentPicker' in child || 'agents' in child || 'moreAgents' in child).toBe(false);
  });

  it('viewAgents: the list of the agent picker with 0, 1, n and very many agents (SPEC-CFG-07, #188)', () => {
    // 0: an empty list is an empty picker, not no picker.
    expect(viewAgents([], 0)).toEqual({ list: [] });
    // 1, with and without a description; `more` only from 1.
    expect(viewAgents([{ name: 'build' }], 0)).toEqual({ list: [{ name: 'build' }] });
    expect(viewAgents([{ name: 'plan', description: 'Plans' }], 1)).toEqual({
      list: [{ name: 'plan', description: 'Plans' }],
      more: 1,
    });
    // Very large: 200 agents with a name of 256 and a description of 300 characters, 1000 more.
    const many = Array.from({ length: 200 }, (_, index) => ({
      name: `${String(index)}-`.padEnd(256, 'n'),
      description: 'd'.repeat(300),
    }));
    const view = viewAgents(many, 1000);
    expect(view.list).toHaveLength(200);
    expect(view.list[199]).toEqual(many[199]);
    expect(view.more).toBe(1000);
    // A copy: the catalog's objects are not the ones the webview gets.
    expect(view.list[0]).not.toBe(many[0]);
  });

  it('PatchTracker sends the agent list when it changes, by identity, and again when it comes back (#188)', () => {
    const store = storeWith('T');
    const head = (agents?: ViewAgentList): Omit<ViewState, 'messages'> => ({
      session: viewSession(store, {
        sessionID: 'ses_a',
        deleted: false,
        folder: undefined,
        t: format,
      }),
      connection: { state: 'connected', text: '', retry: false },
      history: { older: false, loadingOlder: false },
      ...(agents ? { agents } : {}),
    });
    const list: ViewAgentList = { list: [{ name: 'build' }] };
    const tracker = new PatchTracker();
    tracker.reset({ ...head(list), messages: [] });
    // The same object: nothing.
    expect(tracker.patch(head(list), [])).toBeUndefined();
    const next: ViewAgentList = { list: [{ name: 'build' }, { name: 'plan' }] };
    expect(tracker.patch(head(next), [])?.agents).toBe(next);
    expect(tracker.patch(head(next), [])).toBeUndefined();
    // The session lost the picker (deleted): nothing is sent, and when it is back the list is.
    expect(tracker.patch(head(), [])).toBeUndefined();
    expect(tracker.patch(head(next), [])?.agents).toBe(next);
    // Without a list at the start (loading): the first one is sent.
    const fresh = new PatchTracker();
    fresh.reset({ ...head(), messages: [] });
    expect(fresh.patch(head(list), [])?.agents).toBe(list);
  });

  it('sessionChoice: the selection of the session, else the latest answer, per field (SPEC-CFG-07)', () => {
    const store = storeWith('T');
    expect(sessionChoice(store, 'ses_a')).toEqual({});
    store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent: 'plan' }));
    expect(sessionChoice(store, 'ses_a')).toEqual({ agent: 'plan' });
    store.applyEvent(
      ev('session.model.selected', { sessionID: 'ses_a', model: { id: 'm', providerID: 'p' } }),
    );
    expect(sessionChoice(store, 'ses_a')).toEqual({
      agent: 'plan',
      model: { id: 'm', providerID: 'p' },
    });
    expect(sessionChoice(store, 'ses_unknown')).toEqual({});
  });

  describe('SPEC-CFG-07 AC-1: the model of the agent in the config, before the first answer (#468)', () => {
    const P = 'prov';
    const ref = (id: string) => ({ id, providerID: P });
    /** A new session: no messages, no model of its own. */
    const fresh = (): SessionStore => {
      const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
      store.registerOpenSessions(() => ['ses_a']);
      store.applySnapshot({
        sessions: [{ id: 'ses_a', title: 'T', time: { created: 1, updated: 2 } }],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });
      return store;
    };
    const base = { sessionID: 'ses_a', deleted: false, folder: undefined, t: format };
    const agents = [
      { name: 'build' },
      { name: 'plan', model: ref('model-plan') },
      { name: 'big', model: ref('m'.repeat(200)) },
    ];
    const header = (store: SessionStore, list: typeof agents | null = agents) =>
      viewSession(store, { ...base, pickers: { models: [], ...(list ? { agents: list } : {}) } });
    const select = (store: SessionStore, agent: string) =>
      store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent }));

    it("shows the model of the session's agent, none for an agent without one, and none for 0 agents", () => {
      const store = fresh();
      select(store, 'plan');
      expect(header(store)).toMatchObject({ model: 'model-plan', agent: 'plan' });
      select(store, 'build');
      const built = header(store);
      expect(built.agent).toBe('build');
      expect('model' in built).toBe(false);
      // 0 agents (the catalog has not loaded) and no agent list at all: as before, no model.
      select(store, 'plan');
      expect('model' in header(store, [])).toBe(false);
      expect('model' in header(store, null)).toBe(false);
      expect(sessionChoice(store, 'ses_a')).toEqual({ agent: 'plan' });
      // A session without an agent (the default one) shows no model: the header names none it
      // cannot know.
      expect('model' in header(fresh())).toBe(false);
    });

    it('follows a switch of the agent before the first message, to an agent with a model and to one without', () => {
      const store = fresh();
      select(store, 'build');
      expect('model' in header(store)).toBe(false);
      select(store, 'plan');
      expect(header(store).model).toBe('model-plan');
      select(store, 'build');
      expect('model' in header(store)).toBe(false);
    });

    it("puts the session's own selection and the latest answer before the agent's model", () => {
      const store = fresh();
      select(store, 'plan');
      store.applyEvent(
        ev('session.model.selected', { sessionID: 'ses_a', model: ref('model-picked') }),
      );
      expect(header(store).model).toBe('model-picked');
      expect(sessionChoice(store, 'ses_a', agents).model).toEqual(ref('model-picked'));
      // After the first answer, without a selection of its own: what the answer used.
      const answered = new SessionStore({ debug: () => undefined, warn: () => undefined });
      answered.registerOpenSessions(() => ['ses_a']);
      answered.applySnapshot({
        sessions: [{ id: 'ses_a', title: 'T', time: { created: 1, updated: 2 } }],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map([
          [
            'ses_a',
            [
              {
                id: 'msg_1',
                type: 'assistant',
                agent: 'plan',
                model: ref('model-answered'),
                time: { created: 3, completed: 4 },
                content: [],
              },
            ],
          ],
        ]),
        inbox: new Map(),
      });
      expect(header(answered)).toMatchObject({ model: 'model-answered', agent: 'plan' });
    });

    it('names a model that is not in the provider list by its ID, and a 200-character ID whole', () => {
      const store = fresh();
      select(store, 'plan');
      // The provider list is empty: no label, no provider, the ID stands.
      const plain = header(store);
      expect(plain.model).toBe('model-plan');
      expect('modelLabel' in plain || 'provider' in plain).toBe(false);
      select(store, 'big');
      const long = header(store);
      expect(long.model).toBe('m'.repeat(200));
      expect(long.model).toHaveLength(200);
      // In the list: its catalog name and provider.
      select(store, 'plan');
      const listed = viewSession(store, {
        ...base,
        pickers: {
          models: [{ providerID: P, id: 'model-plan', name: 'Plan Model', providerName: 'Prov' }],
          agents,
        },
      });
      expect(listed).toMatchObject({
        model: 'model-plan',
        modelLabel: 'Plan Model',
        provider: 'Prov',
      });
    });

    it('ignores an agent model without an ID', () => {
      const store = fresh();
      select(store, 'plan');
      const blank = [{ name: 'plan', model: { id: '', providerID: P } }];
      expect('model' in header(store, blank as typeof agents)).toBe(false);
    });
  });

  it('names an untitled, an unknown and a deleted session', () => {
    expect(
      viewSession(storeWith(' '), {
        sessionID: 'ses_a',
        deleted: false,
        folder: undefined,
        t: format,
      }).title,
    ).toBe('Untitled session');
    const store = storeWith();
    expect(
      viewSession(store, { sessionID: 'ses_x', deleted: false, folder: undefined, t: format })
        .presence,
    ).toBe('loading');
    expect(
      viewSession(store, { sessionID: 'ses_x', deleted: true, folder: undefined, t: format })
        .presence,
    ).toBe('deleted');
  });

  it('offers Continue for an interrupted main session only (SPEC-INST-07)', () => {
    const store = storeWith('T');
    store.applyEvent({
      type: 'session.created',
      id: 'evt_c',
      created: 5,
      data: { sessionID: 'ses_c', parentID: 'ses_a', projectID: 'p', location: {}, slug: 'c' },
      raw: {},
    });
    const input = (sessionID: string) => ({
      sessionID,
      deleted: false,
      folder: undefined,
      t: format,
    });
    expect(viewSession(store, input('ses_a')).continuable).toBeUndefined();
    store.markInterrupted(['ses_a', 'ses_c']);
    expect(viewSession(store, input('ses_a'))).toMatchObject({
      status: 'interrupted',
      continuable: true,
    });
    const child = viewSession(store, input('ses_c'));
    expect(child.status).toBe('interrupted');
    expect(child.continuable).toBeUndefined();
  });

  it('SPEC-PERM-09 (#177): grants counts the patterns of the session and of its subagents at any depth, only from 1', () => {
    const store = storeWith('T');
    for (const [id, parentID] of [
      ['ses_c', 'ses_a'],
      ['ses_d', 'ses_c'],
      ['ses_x', undefined],
    ] as const) {
      store.applyEvent({
        type: 'session.created',
        id: `evt_${id}`,
        created: 5,
        data: {
          sessionID: id,
          ...(parentID ? { parentID } : {}),
          projectID: 'p',
          location: {},
          slug: id,
        },
        raw: {},
      });
    }
    const counts = new Map<string, number>();
    const input = (sessionID: string) => ({
      sessionID,
      deleted: false,
      folder: undefined,
      t: format,
      grants: (id: string) => counts.get(id) ?? 0,
    });
    // 0: nothing is sent, so there is no button; a host without grants sends nothing either.
    expect(viewSession(store, input('ses_a'))).not.toHaveProperty('grants');
    counts.set('ses_x', 4);
    counts.set('ses_a', 0);
    expect(viewSession(store, input('ses_a'))).not.toHaveProperty('grants');
    // 1.
    counts.set('ses_a', 1);
    expect(viewSession(store, input('ses_a')).grants).toBe(1);
    // n: its own, its subagent's and the subagent's subagent's; a session of another tree stays out.
    counts.set('ses_c', 3);
    counts.set('ses_d', 2);
    expect(viewSession(store, input('ses_a')).grants).toBe(6);
    // A subagent's chat counts its own tree: not its parent's grants.
    expect(viewSession(store, input('ses_c')).grants).toBe(5);
    expect(viewSession(store, input('ses_d')).grants).toBe(2);
    // Very large: the count is the number, the webview shortens the label.
    counts.set('ses_a', 10_000);
    expect(viewSession(store, input('ses_a')).grants).toBe(10_005);
    // No count function, no field; a deleted session shows no button.
    const without = { sessionID: 'ses_a', deleted: false, folder: undefined, t: format };
    expect(viewSession(store, without)).not.toHaveProperty('grants');
    expect(viewSession(store, { ...input('ses_a'), deleted: true })).not.toHaveProperty('grants');
  });

  it('shows the connection state only when not connected, with Retry where the Status Bar has it', () => {
    expect(viewConnection({ state: 'connected' }, format)).toEqual({
      state: 'connected',
      text: '',
      retry: false,
    });
    expect(viewConnection({ state: 'connecting' }, format)).toEqual({
      state: 'connecting',
      text: 'OpenCode connecting',
      retry: false,
    });
    expect(viewConnection({ state: 'disconnected' }, format)).toEqual({
      state: 'disconnected',
      text: 'OpenCode disconnected',
      retry: true,
    });
    // Restricted mode is the user's choice, not a failure: its own state, no Retry.
    expect(viewConnection({ state: 'error', reason: { kind: 'untrusted' } }, format)).toEqual({
      state: 'restricted',
      text: 'OpenCode in restricted mode',
      retry: false,
    });
    expect(
      viewConnection(
        {
          state: 'error',
          reason: { kind: 'failed', failure: { kind: 'notFound', configured: '' } },
        },
        format,
      ).state,
    ).toBe('error');
  });
});

describe('viewMessages (SPEC-CHAT-02, SPEC-CHAT-04)', () => {
  it('gives user and assistant messages, Markdown as its source, tool blocks and unknown parts, oldest first', () => {
    expect(viewMessages(storeWith().messages('ses_a'), format)).toEqual([
      { id: 'msg_1', role: 'user', text: 'Hi', at: 2 },
      {
        id: 'msg_2',
        role: 'assistant',
        step: { created: 3, completed: 4 },
        parts: [
          { kind: 'reasoning', text: 'hmm', state: 'done' },
          { kind: 'text', text: 'Hello <b>you</b>', state: 'done' },
          {
            kind: 'tool',
            id: 'call_1',
            name: 'read',
            status: 'completed',
            icon: 'file',
            input: '{}',
          },
          { kind: 'unknown', type: 'future', json: '{\n  "type": "future",\n  "x": 1\n}' },
        ],
      },
    ]);
  });

  it('gives reasoning that ended its duration, for "Thought for N s" (SPEC-CHAT-04, #44)', () => {
    const reasoning = (
      state: 'streaming' | 'done' | 'incomplete',
      time?: { created?: number; completed?: number },
    ) => ({
      kind: 'reasoning' as const,
      ordinal: 0,
      text: '',
      state,
      ...(time ? { time } : {}),
    });
    const parts = viewMessage(
      {
        kind: 'assistant',
        id: 'msg_1',
        parts: [
          reasoning('done', { created: 1_000, completed: 5_230 }),
          reasoning('incomplete', { created: 1_000, completed: 1_400 }),
          // Still streaming, or a time missing: no duration.
          reasoning('streaming', { created: 1_000 }),
          reasoning('done', { completed: 5_230 }),
          reasoning('done'),
          // A clock that went back is no negative duration.
          reasoning('done', { created: 2_000, completed: 1_000 }),
        ],
        time: { created: 1_000 },
        complete: false,
        incomplete: false,
      },
      format,
    )?.parts;
    expect(parts?.map((part) => ('duration' in part ? part.duration : undefined))).toEqual([
      4_230,
      400,
      undefined,
      undefined,
      undefined,
      0,
    ]);
    // An empty part streams as it is: the webview shows it as a plain row.
    expect(parts?.[2]).toEqual({ kind: 'reasoning', text: '', state: 'streaming', at: 1_000 });
  });

  it('names the files a step changed, for the end-of-answer announcement', () => {
    const store = storeWith();
    store.applyEvent(
      ev('session.step.started', { sessionID: 'ses_a', assistantMessageID: 'msg_3', started: 5 }),
    );
    store.applyEvent(
      ev('session.step.ended', {
        sessionID: 'ses_a',
        assistantMessageID: 'msg_3',
        finish: 'stop',
        files: ['a.ts', 'b.ts'],
      }),
    );
    expect(viewMessages(store.messages('ses_a'), format).at(-1)).toMatchObject({
      id: 'msg_3',
      files: ['a.ts', 'b.ts'],
    });
  });
});

describe('incomplete messages (SPEC-API-09)', () => {
  it('shows a message the instance never finished as incomplete, no longer streaming', () => {
    const store = storeWith();
    store.applyEvent(
      ev('session.step.started', { sessionID: 'ses_a', assistantMessageID: 'msg_3', started: 5 }),
    );
    store.applyEvent(
      ev('session.tool.called', {
        sessionID: 'ses_a',
        assistantMessageID: 'msg_3',
        id: 'call_9',
        name: 'shell',
        input: { command: 'sleep 9' },
      }),
    );
    expect(viewMessages(store.messages('ses_a'), format).at(-1)).toMatchObject({
      streaming: true,
      parts: [{ status: 'running' }],
    });
    store.instanceEnded();
    const view = viewMessages(store.messages('ses_a'), format).at(-1);
    expect(view).toMatchObject({ incomplete: true, parts: [{ status: 'interrupted' }] });
    expect(view?.streaming).toBeUndefined();
    // No end was saved: its time is the last part's, else the step's start (issue 203).
    expect(view?.step?.completed).toBeGreaterThanOrEqual(view?.step?.created ?? 0);
    expect(view?.step?.completed).toBeDefined();
  });

  it('keeps it ended after the next message: no streaming, no note, Thinking not open (#63)', () => {
    const store = storeWith();
    store.applyEvent(
      ev('session.step.started', { sessionID: 'ses_a', assistantMessageID: 'msg_3', started: 5 }),
    );
    store.applyEvent(
      ev('session.reasoning.delta', {
        sessionID: 'ses_a',
        assistantMessageID: 'msg_3',
        ordinal: 0,
        delta: 'Weighing',
      }),
    );
    store.instanceEnded();
    store.applyEvent(
      ev('session.inbox.enqueued', {
        sessionID: 'ses_a',
        inboxID: 'i1',
        item: { type: 'user', payload: { text: 'Again' }, delivery: 'steer' },
      }),
    );
    const view = viewMessages(store.messages('ses_a'), format).find((m) => m.id === 'msg_3');
    expect(view).toMatchObject({ parts: [{ kind: 'reasoning', state: 'incomplete' }] });
    // The webview opens Thinking only for `streaming`, and shows `aria-busy` for it too.
    expect(view?.streaming).toBeUndefined();
    expect(view?.incomplete).toBeUndefined();
  });
});

describe('Stop, errors and waiting requests (SPEC-CHAT-07, -16, SPEC-SUB-05)', () => {
  const input = { sessionID: 'ses_a', deleted: false, folder: undefined, t: format };

  it('SPEC-CHAT-05, -07: busy is the session itself, its working subagents are counted apart, with the retry OpenCode scheduled', () => {
    const store = storeWith('T');
    store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
    store.applyEvent(ev('session.created', { sessionID: 'ses_d', parentID: 'ses_c' }));
    expect(viewSession(store, input)).not.toHaveProperty('busy');
    expect(viewSession(store, input)).not.toHaveProperty('subagents');
    // Only subagents work (in the background, SPEC-SUB-04): Send stays.
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_d' }));
    expect(viewSession(store, input)).toMatchObject({ subagents: 2 });
    expect(viewSession(store, input)).not.toHaveProperty('busy');
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    expect(viewSession(store, input)).toMatchObject({ busy: true, subagents: 2 });
    store.applyEvent(ev('session.retry.scheduled', { sessionID: 'ses_a', attempt: 3, at: 9_000 }));
    // The time left by the host's clock: the webview counts down from it.
    expect(viewSession(store, { ...input, now: 6_000 }).retry).toEqual({
      attempt: 3,
      remainingMs: 3_000,
    });
    // A deleted session offers nothing.
    const deleted = viewSession(store, { ...input, deleted: true, stopping: true });
    expect(deleted).not.toHaveProperty('busy');
    expect(deleted).not.toHaveProperty('subagents');
    expect(deleted).not.toHaveProperty('stopping');
  });

  it('SPEC-SES-02: says the session compacts while its compaction runs, not for a deleted session', () => {
    const store = storeWith('T');
    expect(viewSession(store, input)).not.toHaveProperty('compacting');
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    store.applyEvent(ev('session.compaction.started', { sessionID: 'ses_a', reason: 'manual' }));
    expect(viewSession(store, input)).toMatchObject({ busy: true, compacting: true });
    expect(viewSession(store, { ...input, deleted: true })).not.toHaveProperty('compacting');
    expect(viewSession(store, input)).not.toHaveProperty('compaction');
    store.applyEvent(ev('session.compaction.ended', { sessionID: 'ses_a' }));
    expect(viewSession(store, input)).not.toHaveProperty('compacting');
    // How it went, for the announcer; a failed one says so.
    expect(viewSession(store, input)).toMatchObject({ compaction: 'ended' });
    store.applyEvent(ev('session.compaction.started', { sessionID: 'ses_a', reason: 'auto' }));
    store.applyEvent(ev('session.compaction.failed', { sessionID: 'ses_a' }));
    expect(viewSession(store, input)).toMatchObject({ compaction: 'failed' });
    expect(viewSession(store, input)).not.toHaveProperty('compacting');
  });

  it('SPEC-CHAT-07: passes on the host flag while a Stop is under way, also while the tree is idle for a moment', () => {
    const store = storeWith('T');
    store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
    expect(viewSession(store, input)).not.toHaveProperty('stopping');
    // Between the interrupts and a parent turn that a cancelled result starts, nothing works: the
    // flag stays, so "Stopping..." is not said twice. No Stop shows while nothing works.
    expect(viewSession(store, { ...input, stopping: true }).stopping).toBe(true);
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
    expect(viewSession(store, input)).not.toHaveProperty('stopping');
    expect(viewSession(store, { ...input, stopping: true }).stopping).toBe(true);
  });

  it('#43: busy comes only with a working or waiting status, so the header never says Idle next to Stop', () => {
    const store = storeWith('T');
    // The tab is active: its finished turn shows idle, not done.
    store.setActiveSession('ses_a');
    store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
    const statuses: string[] = [];
    const check = () => {
      const view = viewSession(store, input);
      statuses.push(`${view.status}${view.busy ? ' busy' : ''}${view.subagents ? ' +sub' : ''}`);
      if (view.busy) expect(['working', ...WAITING_STATUSES]).toContain(view.status);
      else expect(view.status).not.toBe('working');
    };
    check();
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    check();
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
    check();
    store.applyEvent(ev('session.retry.scheduled', { sessionID: 'ses_a', attempt: 1, at: 9_000 }));
    check();
    // The parent's turn ends while its background subagent works on (SPEC-SUB-04).
    store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
    check();
    store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_c' }));
    check();
    expect(statuses).toEqual([
      'idle',
      'working busy',
      'working busy +sub',
      'working busy +sub',
      'idle +sub',
      'idle',
    ]);
  });

  it('names the requests of the session and its subagents, not those of others, cut at 200 characters', () => {
    const store = storeWith('T');
    store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
    store.applyEvent(ev('session.created', { sessionID: 'ses_x' }));
    store.applyEvent(
      ev('permission.asked', {
        id: 'per_1',
        sessionID: 'ses_c',
        action: 'read',
        resources: ['.env', 'a.ts'],
      }),
    );
    store.applyEvent(
      ev('permission.asked', { id: 'per_2', sessionID: 'ses_x', action: 'edit', resources: [] }),
    );
    store.applyEvent(
      ev('form.created', {
        form: { id: 'frm_1', sessionID: 'ses_a', title: 'q'.repeat(300), fields: [] },
      }),
    );
    expect(viewSession(store, input).pending).toEqual([
      {
        id: 'per_1',
        kind: 'permission',
        text: 'read .env, a.ts',
        action: 'read',
        targets: ['.env', 'a.ts'],
        subagent: 'ses_c',
        // No `save`: the resources, which have no wildcard, are the patterns of a grant (#86).
        canGrant: true,
        patterns: ['.env', 'a.ts'],
      },
      { id: 'frm_1', kind: 'question', text: `${'q'.repeat(199)}…`, fields: [] },
    ]);
  });

  describe('permission cards (SPEC-PERM-02, -08, SPEC-SUB-03)', () => {
    const asked = (id: string, data: Record<string, unknown>) =>
      ev('permission.asked', { id, sessionID: 'ses_a', resources: [], ...data });
    const source = (messageID: string, call: string) => ({ type: 'tool', messageID, id: call });
    /**
     * The tool call of a shell request in the store, its whole command `command`; its `source`.
     * Save is offered only for a command OpenCode asks about in full (#138).
     */
    const called = (store: SessionStore, messageID: string, toolID: string, command: string) => {
      const base = { sessionID: 'ses_a', assistantMessageID: messageID };
      store.applyEvent(ev('session.step.started', { ...base, started: 5 }));
      store.applyEvent(ev('session.tool.input.started', { ...base, id: toolID, name: 'shell' }));
      store.applyEvent(ev('session.tool.called', { ...base, id: toolID, input: { command } }));
      return source(messageID, toolID);
    };

    it('offers "Save for this project" with the exact patterns for shell, never for edits or `*`; "Allow for this session" with the patterns, warned for `*` (#86)', () => {
      const store = storeWith('T');
      store.applyEvent(
        asked('per_shell', {
          action: 'shell',
          resources: ['echo hi', 'ls -la'],
          save: ['echo *', 'ls *'],
          source: called(store, 'msg_shell', 'call_shell', 'echo hi && ls -la'),
        }),
      );
      store.applyEvent(asked('per_read', { action: 'read', resources: ['.env'], save: ['*'] }));
      store.applyEvent(asked('per_edit', { action: 'edit', resources: ['a.ts'], save: ['a.ts'] }));
      store.applyEvent(asked('per_none', { action: 'webfetch', resources: ['https://x.y/'] }));
      store.applyEvent(
        asked('per_wide', { action: 'shell', resources: ['x'], save: ['git *', '*'] }),
      );
      const pending = viewSession(store, input).pending ?? [];
      expect(
        pending.map(({ id, canSave, canGrant, patterns, broad }) => ({
          id,
          canSave,
          canGrant,
          patterns,
          broad,
        })),
      ).toEqual([
        {
          id: 'per_shell',
          canSave: true,
          canGrant: true,
          patterns: ['echo *', 'ls *'],
          broad: undefined,
        },
        // "Allow for this session" (#86): `*` with its warning, an edit, the resource where
        // there is no `save`.
        { id: 'per_read', canSave: undefined, canGrant: true, patterns: ['*'], broad: ['*'] },
        {
          id: 'per_edit',
          canSave: undefined,
          canGrant: true,
          patterns: ['a.ts'],
          broad: undefined,
        },
        {
          id: 'per_none',
          canSave: undefined,
          canGrant: true,
          patterns: ['https://x.y/'],
          broad: undefined,
        },
        // A shell `*` is not offered: neither saved nor granted (#86).
        {
          id: 'per_wide',
          canSave: undefined,
          canGrant: undefined,
          patterns: undefined,
          broad: undefined,
        },
      ]);
      expect(pending[0]).toMatchObject({ action: 'shell', targets: ['echo hi', 'ls -la'] });
    });

    it('offers "Allow for this session" only where the card lists every pattern in full: 0, 1, 200, 201 and 1000 patterns, a long one, a resource with a wildcard (#86)', () => {
      const store = storeWith('T');
      const many = (n: number) => Array.from({ length: n }, (_, i) => `tool${String(i)} *`);
      // No `save` and no resources: nothing to grant.
      store.applyEvent(asked('per_0', { action: 'webfetch', resources: [] }));
      store.applyEvent(asked('per_1', { action: 'shell', resources: ['a'], save: ['a *'] }));
      store.applyEvent(asked('per_200', { action: 'shell', resources: ['b'], save: many(200) }));
      store.applyEvent(
        asked('per_201', {
          action: 'shell',
          resources: ['c'],
          save: many(201),
          source: called(store, 'msg_201', 'call_201', 'c'),
        }),
      );
      store.applyEvent(
        asked('per_1000', {
          action: 'shell',
          resources: ['d'],
          save: many(1000),
          source: called(store, 'msg_1000', 'call_1000', 'd'),
        }),
      );
      store.applyEvent(
        asked('per_long', { action: 'shell', resources: ['e'], save: [`${'x'.repeat(4001)} *`] }),
      );
      // A resource used as a pattern must not have a wildcard: it would cover more than itself.
      store.applyEvent(asked('per_glob', { action: 'shell', resources: ['ls *.ts'] }));
      // Leaving the workspace asks each time.
      store.applyEvent(
        asked('per_ext', { action: 'external_directory', resources: ['/tmp'], save: ['/tmp/*'] }),
      );
      // Broad patterns of other actions: offered, and named in the warning.
      store.applyEvent(
        asked('per_any', { action: 'glob', resources: ['x'], save: ['**/*', '*.*'] }),
      );
      const pending = viewSession(store, input).pending ?? [];
      const of = (id: string) => pending.find((card) => card.id === id);
      expect(of('per_0')).toBeDefined();
      expect(of('per_0')?.canGrant).toBeUndefined();
      expect(of('per_0')?.patterns).toBeUndefined();
      expect(of('per_1')).toMatchObject({ canGrant: true, patterns: ['a *'] });
      expect(of('per_200')?.canGrant).toBe(true);
      expect(of('per_200')?.patterns).toEqual(many(200));
      expect(of('per_200')?.morePatterns).toBeUndefined();
      // Over 200: Save still shows its cut list, the grant is not offered.
      expect(of('per_201')).toMatchObject({ canSave: true, morePatterns: 1 });
      expect(of('per_201')?.canGrant).toBeUndefined();
      expect(of('per_1000')).toMatchObject({ morePatterns: 800 });
      expect(of('per_1000')?.canGrant).toBeUndefined();
      expect(of('per_long')?.canGrant).toBeUndefined();
      expect(of('per_glob')).toBeDefined();
      expect(of('per_glob')?.canGrant).toBeUndefined();
      expect(of('per_glob')?.patterns).toBeUndefined();
      expect(of('per_ext')).toBeDefined();
      expect(of('per_ext')?.canGrant).toBeUndefined();
      expect(of('per_any')).toMatchObject({ canGrant: true, broad: ['**/*', '*.*'] });
    });

    it('shows a whole long target (up to 4000 characters) but cuts the name at 200', () => {
      const store = storeWith('T');
      const command = `npm run ${'x'.repeat(3000)}`;
      store.applyEvent(asked('per_1', { action: 'shell', resources: [command, 'y'.repeat(5000)] }));
      const [card] = viewSession(store, input).pending ?? [];
      expect(card?.targets).toEqual([command, `${'y'.repeat(3999)}…`]);
      expect(card?.text).toHaveLength(200);
    });

    it('names the other pending requests of the same step that are not on the card, not those of other steps or sessions', () => {
      const store = storeWith('T');
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      store.applyEvent(
        asked('per_1', {
          action: 'read',
          resources: ['.env'],
          source: source('msg_s1', 'call_1'),
        }),
      );
      // Another tool of the same step: another card (#98).
      store.applyEvent(
        asked('per_2', {
          action: 'shell',
          resources: ['cat .env.local'],
          source: source('msg_s1', 'call_2'),
        }),
      );
      store.applyEvent(
        asked('per_3', { action: 'read', resources: ['b'], source: source('msg_s2', 'call_3') }),
      );
      // The same message ID in another session is another step.
      store.applyEvent(
        ev('permission.asked', {
          id: 'per_4',
          sessionID: 'ses_c',
          action: 'read',
          resources: ['c'],
          source: source('msg_s1', 'call_4'),
        }),
      );
      const steps = (viewSession(store, input).pending ?? []).map(({ id, step }) => ({ id, step }));
      expect(steps).toEqual([
        { id: 'per_1', step: [{ id: 'per_2', action: 'shell', text: 'shell cat .env.local' }] },
        { id: 'per_2', step: [{ id: 'per_1', action: 'read', text: 'read .env' }] },
        { id: 'per_3', step: undefined },
        { id: 'per_4', step: undefined },
      ]);
    });

    describe('cards of several requests (#98)', () => {
      const read = (id: string, path: string, messageID = 'msg_s1', data = {}) =>
        asked(id, {
          action: 'read',
          resources: [path],
          save: ['*'],
          source: source(messageID, `call_${id}`),
          ...data,
        });
      const pendingOf = (store: SessionStore, replying?: (id: string) => boolean) =>
        viewSession(store, { ...input, ...(replying ? { replying } : {}) }).pending ?? [];

      it('0, 1 and 3 requests of one step and tool: no card, a card of its own, one card of three', () => {
        const store = storeWith('T');
        expect(pendingOf(store)).toEqual([]);
        store.applyEvent(read('per_1', 'a.ts'));
        const [one] = pendingOf(store);
        expect(one).toEqual({
          id: 'per_1',
          kind: 'permission',
          text: 'read a.ts',
          key: JSON.stringify(['ses_a', 'msg_s1', 'read']),
          action: 'read',
          targets: ['a.ts'],
          // OpenCode's `save` of a read is `*`: a grant of every read of the session, warned (#86).
          canGrant: true,
          patterns: ['*'],
          broad: ['*'],
        });
        store.applyEvent(read('per_2', 'b.ts'));
        store.applyEvent(read('per_3', 'c.ts'));
        expect(pendingOf(store)).toEqual([
          {
            id: 'per_1',
            kind: 'permission',
            text: 'read a.ts, b.ts, c.ts',
            // The card keeps its key while its requests come and go.
            key: one?.key,
            group: ['per_2', 'per_3'],
            action: 'read',
            targets: ['a.ts', 'b.ts', 'c.ts'],
            canGrant: true,
            patterns: ['*'],
            broad: ['*'],
          },
        ]);
        // The first one is answered: the same card, the next request first.
        store.applyEvent(
          ev('permission.replied', { sessionID: 'ses_a', requestID: 'per_1', reply: 'once' }),
        );
        expect(pendingOf(store)).toEqual([
          expect.objectContaining({ id: 'per_2', key: one?.key, group: ['per_3'] }),
        ]);
      });

      it('"Allow for this session" only on a card that lists every request it answers: 200 yes, 201 and 1000 no (issue 135)', () => {
        const store = storeWith('T');
        const grantOf = () => {
          const [card] = pendingOf(store);
          return { canGrant: card?.canGrant, patterns: card?.patterns, broad: card?.broad };
        };
        for (let index = 1; index <= 200; index++) {
          store.applyEvent(read(`per_${String(index)}`, `f${String(index)}.ts`));
        }
        expect(grantOf()).toEqual({ canGrant: true, patterns: ['*'], broad: ['*'] });
        store.applyEvent(read('per_201', 'f201.ts'));
        expect(grantOf()).toEqual({ canGrant: undefined, patterns: undefined, broad: undefined });
        for (let index = 202; index <= 1000; index++) {
          store.applyEvent(read(`per_${String(index)}`, `f${String(index)}.ts`));
        }
        expect(pendingOf(store)).toHaveLength(1);
        expect(grantOf().canGrant).toBeUndefined();
        // Down to 200 again: offered again.
        for (let index = 1; index <= 800; index++) {
          store.applyEvent(
            ev('permission.replied', {
              sessionID: 'ses_a',
              requestID: `per_${String(index)}`,
              reply: 'once',
            }),
          );
        }
        expect(grantOf().canGrant).toBe(true);
      });

      it('says how many requests a card does not show (issue 135): shell by commands, other tools by targets; 0, 1, 200, 201 and 1000', () => {
        const unlistedOf = (store: SessionStore) =>
          pendingOf(store).map(({ id, unlisted, moreTargets, moreCommands, canGrant }) => ({
            id,
            unlisted,
            moreTargets,
            moreCommands,
            canGrant,
          }));
        // Reads: 200 targets all shown; the 201st is not.
        const reads = storeWith('T');
        expect(unlistedOf(reads)).toEqual([]);
        for (let index = 1; index <= 200; index++) {
          reads.applyEvent(read(`per_${String(index)}`, `f${String(index)}.ts`));
        }
        expect(unlistedOf(reads)).toEqual([
          {
            id: 'per_1',
            unlisted: undefined,
            moreTargets: undefined,
            moreCommands: undefined,
            canGrant: true,
          },
        ]);
        reads.applyEvent(read('per_201', 'f201.ts'));
        expect(unlistedOf(reads)[0]).toMatchObject({
          unlisted: 1,
          moreTargets: 1,
          canGrant: undefined,
        });
        for (let index = 202; index <= 1000; index++) {
          reads.applyEvent(read(`per_${String(index)}`, `f${String(index)}.ts`));
        }
        expect(unlistedOf(reads)[0]).toMatchObject({ unlisted: 800, moreTargets: 800 });
        // Fewer than 200 requests, but one of two targets after the 200th: not shown in full.
        const pairs = storeWith('T');
        for (let index = 1; index <= 199; index++) {
          pairs.applyEvent(read(`per_${String(index)}`, `f${String(index)}.ts`));
        }
        pairs.applyEvent(read('per_200', 'a.ts', 'msg_s1', { resources: ['a.ts', 'b.ts'] }));
        expect(unlistedOf(pairs)[0]).toMatchObject({ unlisted: 1, moreTargets: 1 });
        // Shell: the commands of the first 200 requests.
        const shell = storeWith('T');
        const command = (index: number) =>
          asked(`per_${String(index)}`, {
            action: 'shell',
            resources: [`task ${String(index)}`],
            source: source('msg_s1', `call_${String(index)}`),
          });
        for (let index = 1; index <= 200; index++) shell.applyEvent(command(index));
        expect(unlistedOf(shell)[0]?.unlisted).toBeUndefined();
        shell.applyEvent(command(201));
        expect(unlistedOf(shell)[0]).toMatchObject({ unlisted: 1, moreCommands: 1 });
        for (let index = 202; index <= 1000; index++) shell.applyEvent(command(index));
        expect(unlistedOf(shell)[0]).toMatchObject({ unlisted: 800, moreCommands: 800 });
      });

      describe('a shell card without the commands: its resources share the budget of 200 (issue 135)', () => {
        /** A shell request without its tool call (a subagent's, its chat editor closed). */
        const bare = (index: number, resources: string[]) =>
          asked(`per_${String(index)}`, {
            action: 'shell',
            resources,
            source: source('msg_s1', `call_${String(index)}`),
          });
        const two = (index: number) => [`a${String(index)}`, `b${String(index)}`];

        it('101 requests of 2 resources: the 101st shows none of them, so it is not shown; no grant', () => {
          const store = storeWith('T');
          for (let index = 1; index <= 100; index++) store.applyEvent(bare(index, two(index)));
          expect(pendingOf(store)[0]?.unlisted).toBeUndefined();
          store.applyEvent(bare(101, two(101)));
          const [card] = pendingOf(store);
          expect(card?.unlisted).toBe(1);
          expect(card?.canGrant).toBeUndefined();
          expect(card?.commands?.[99]).toEqual({ resources: two(100) });
          expect(card?.commands?.[100]).toEqual({ moreResources: 2 });
        });

        it('1 request of 200 resources is shown; of 201 it is not', () => {
          const resources = (n: number) => Array.from({ length: n }, (_, i) => `r${String(i)}`);
          const store = storeWith('T');
          store.applyEvent(bare(1, resources(200)));
          expect(pendingOf(store)[0]?.unlisted).toBeUndefined();
          const other = storeWith('T');
          other.applyEvent(bare(1, resources(201)));
          const [card] = pendingOf(other);
          expect(card?.unlisted).toBe(1);
          expect(card?.commands?.[0]?.moreResources).toBe(1);
        });

        it('mixed: a request with its command takes none of the budget; 34 of 100 without it are not shown', () => {
          const store = storeWith('T');
          // Odd ones with their command, even ones without it and with 3 resources each: 66 of
          // those fit in 200 (198), the 67th shows 2 of its 3.
          for (let index = 1; index <= 200; index++) {
            if (index % 2 === 1) {
              store.applyEvent(
                asked(`per_${String(index)}`, {
                  action: 'shell',
                  resources: [`task ${String(index)}`],
                  source: called(store, 'msg_s1', `call_${String(index)}`, `task ${String(index)}`),
                }),
              );
            } else {
              store.applyEvent(
                bare(index, [`x${String(index)}`, `y${String(index)}`, `z${String(index)}`]),
              );
            }
          }
          const [card] = pendingOf(store);
          expect(card?.unlisted).toBe(34);
          expect(card?.commands).toHaveLength(200);
          expect(card?.commands?.[133]).toEqual({ resources: ['x134', 'y134'], moreResources: 1 });
          expect(card?.commands?.[198]?.parts).toBeDefined();
          expect(card?.commands?.[199]).toEqual({ moreResources: 3 });
        });
      });

      it('mixed steps, tools and subagents: a card each, in the order of their first request; the step names the other cards', () => {
        const store = storeWith('T');
        store.applyEvent(
          ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a', agent: 'explore' }),
        );
        store.applyEvent(read('per_1', 'a.ts'));
        store.applyEvent(
          asked('per_2', { action: 'shell', resources: ['ls'], source: source('msg_s1', 'x') }),
        );
        store.applyEvent(read('per_3', 'b.ts'));
        store.applyEvent(read('per_4', 'c.ts', 'msg_s2'));
        store.applyEvent(read('per_5', 'd.ts', 'msg_s1', { sessionID: 'ses_c' }));
        store.applyEvent(read('per_6', 'e.ts', 'msg_s1', { sessionID: 'ses_c' }));
        store.applyEvent(asked('per_7', { action: 'read', resources: ['f.ts'] }));
        store.applyEvent(asked('per_8', { action: 'read', resources: ['g.ts'] }));
        const cards = pendingOf(store).map(({ id, group, step, subagent }) => ({
          id,
          group,
          step: step?.map((other) => other.id),
          subagent,
        }));
        expect(cards).toEqual([
          { id: 'per_1', group: ['per_3'], step: ['per_2'], subagent: undefined },
          { id: 'per_2', group: undefined, step: ['per_1', 'per_3'], subagent: undefined },
          { id: 'per_4', group: undefined, step: undefined, subagent: undefined },
          { id: 'per_5', group: ['per_6'], step: undefined, subagent: 'explore' },
          // Without a step, each is a card of its own.
          { id: 'per_7', group: undefined, step: undefined, subagent: undefined },
          { id: 'per_8', group: undefined, step: undefined, subagent: undefined },
        ]);
      });

      it('Save only if every request of the card offers it, with the patterns of all, each once; waits while one of them is answered', () => {
        const store = storeWith('T');
        const shell = (id: string, command: string, save: string[]) =>
          asked(id, {
            action: 'shell',
            resources: [command],
            save,
            source: called(store, 'msg_s1', id, command),
          });
        store.applyEvent(shell('per_1', 'echo a', ['echo *']));
        store.applyEvent(shell('per_2', 'echo b', ['echo *']));
        store.applyEvent(shell('per_3', 'ls -la', ['ls *']));
        expect(pendingOf(store)[0]).toMatchObject({ canSave: true, patterns: ['echo *', 'ls *'] });
        expect(pendingOf(store)[0]?.sending).toBeUndefined();
        expect(pendingOf(store, (id) => id === 'per_3')[0]?.sending).toBe(true);
        store.applyEvent(shell('per_4', 'rm -rf x', ['*']));
        // A shell `*`: neither saved for the project nor granted for the session (#86).
        expect(pendingOf(store)[0]).not.toHaveProperty('canSave');
        expect(pendingOf(store)[0]).not.toHaveProperty('canGrant');
        expect(pendingOf(store)[0]).not.toHaveProperty('patterns');
      });

      it('very large: 1000 requests of one step are one card, 1001 two; 1000 of different steps 1000 cards; long targets are cut at 4000, the list at 200 and the name at 200', () => {
        const store = storeWith('T');
        const long = 'p/'.repeat(3000);
        for (let index = 0; index < 1001; index++) {
          store.applyEvent(
            read(`per_${String(index)}`, index === 0 ? long : `f${String(index)}.ts`),
          );
        }
        const [first, second, ...rest] = pendingOf(store);
        expect(rest).toEqual([]);
        expect(first?.group).toHaveLength(999);
        expect(first?.targets).toHaveLength(200);
        expect(first?.targets?.at(-1)).toBe('f199.ts');
        expect(first?.moreTargets).toBe(800);
        expect(first?.targets?.[0]).toHaveLength(4000);
        expect(first?.text).toHaveLength(200);
        expect(second).toMatchObject({ id: 'per_1000', key: `${first?.key ?? ''}#1` });
        expect(second?.group).toBeUndefined();
        expect(second?.targets).toEqual(['f1000.ts']);
        expect(second).not.toHaveProperty('moreTargets');
        // Each part names the other as the rest of its step.
        expect(first?.step?.map((other) => other.id)).toEqual(['per_1000']);
        expect(second?.step).toHaveLength(1000);
        const steps = storeWith('T');
        for (let index = 0; index < 1000; index++) {
          steps.applyEvent(read(`per_${String(index)}`, 'a.ts', `msg_${String(index)}`));
        }
        const started = performance.now();
        const cards = pendingOf(steps);
        expect(cards).toHaveLength(1000);
        expect(cards.every((card) => card.group === undefined && card.step === undefined)).toBe(
          true,
        );
        // Linear: well under a frame of the 50 ms flush, also on a slow runner.
        expect(performance.now() - started).toBeLessThan(500);
      });

      it('very large: a card of 1000 shell requests of 50 resources and 50 patterns each posts the first 200 of each list and how many more', () => {
        const store = storeWith('T');
        for (let index = 0; index < 1000; index++) {
          const n = String(index);
          const resources = Array.from({ length: 50 }, (_, part) => `task-${n}-${String(part)}`);
          store.applyEvent(
            asked(`per_${n}`, {
              action: 'shell',
              resources,
              save: resources.map((resource) => `${resource} *`),
              source: called(store, 'msg_s1', `call_${n}`, resources.join(' && ')),
            }),
          );
        }
        const started = performance.now();
        const [card, ...rest] = pendingOf(store);
        expect(performance.now() - started).toBeLessThan(500);
        expect(rest).toEqual([]);
        expect(card?.group).toHaveLength(999);
        expect(card?.targets).toHaveLength(200);
        expect(card?.targets?.slice(0, 2)).toEqual(['task-0-0', 'task-0-1']);
        expect(card?.targets?.at(-1)).toBe('task-3-49');
        expect(card?.moreTargets).toBe(50 * 1000 - 200);
        expect(card?.canSave).toBe(true);
        expect(card?.patterns).toHaveLength(200);
        expect(card?.morePatterns).toBe(50 * 1000 - 200);
        // Less to post than the 50 000 targets and patterns would be: the first 200 commands of 50
        // parts each, whole (#138), and 200 targets and patterns.
        expect(card?.commands).toHaveLength(200);
        expect(JSON.stringify(card).length).toBeLessThan(700_000);
      });
    });

    describe('the whole command of a shell card (#138)', () => {
      /**
       * A shell request of `ses_a` and its tool call: `input` decoded (`session.tool.called`),
       * `undefined` while it streams; `name` the tool's.
       */
      const shellAsked = (
        store: SessionStore,
        id: string,
        resources: string[],
        input: Json | undefined,
        {
          name = 'shell',
          step,
          data = {},
        }: { name?: string; step?: string; data?: Record<string, unknown> } = {},
      ) => {
        const messageID = step ?? `msg_${id}`;
        const base = { sessionID: 'ses_a', assistantMessageID: messageID };
        const toolID = `call_${id}`;
        store.applyEvent(ev('session.step.started', { ...base, started: 5 }));
        store.applyEvent(ev('session.tool.input.started', { ...base, id: toolID, name }));
        if (input !== undefined) {
          store.applyEvent(ev('session.tool.called', { ...base, id: toolID, input }));
        }
        store.applyEvent(
          asked(id, { action: 'shell', resources, source: source(messageID, toolID), ...data }),
        );
      };
      const cardOf = (store: SessionStore, id: string) =>
        (viewSession(store, input).pending ?? []).find((card) => card.id === id);

      it('one command: the whole command, nothing besides; its name is the command', () => {
        const store = storeWith('T');
        shellAsked(store, 'per_1', ['npm test'], { command: 'npm test' });
        const card = cardOf(store, 'per_1');
        expect(card?.commands).toEqual([{ parts: [{ text: 'npm test', kind: 'asked' }] }]);
        expect(card?.commandsAlso).toBeUndefined();
        expect(card?.commandsMissing).toBeUndefined();
        expect(card?.text).toBe('shell npm test');
        // The targets stay: what OpenCode asks about.
        expect(card?.targets).toEqual(['npm test']);
      });

      it('what OpenCode leaves out (`export X=1;`, `cd sub &&`) runs besides; the name says the whole command', () => {
        const store = storeWith('T');
        shellAsked(store, 'per_1', ['npm test'], { command: 'export X=1; npm test' });
        shellAsked(store, 'per_2', ['ls'], { command: 'cd sub && ls' });
        expect(cardOf(store, 'per_1')).toMatchObject({
          text: 'shell export X=1; npm test',
          targets: ['npm test'],
          commands: [
            {
              parts: [
                { text: 'export X=1', kind: 'also' },
                { text: '; ' },
                { text: 'npm test', kind: 'asked' },
              ],
            },
          ],
          commandsAlso: 1,
        });
        expect(cardOf(store, 'per_2')?.commands?.[0]?.parts).toEqual([
          { text: 'cd sub', kind: 'also' },
          { text: ' && ' },
          { text: 'ls', kind: 'asked' },
        ]);
      });

      it('a chain of 30 commands, every other one left out by OpenCode', () => {
        const store = storeWith('T');
        const commands = Array.from({ length: 30 }, (_, index) =>
          index % 2 === 0 ? `export A${String(index)}=1` : `task-${String(index)}`,
        );
        const asked30 = commands.filter((_, index) => index % 2 === 1);
        shellAsked(store, 'per_1', asked30, { command: commands.join(' && ') });
        const [command] = cardOf(store, 'per_1')?.commands ?? [];
        expect(command?.parts?.filter((part) => part.kind === 'also')).toHaveLength(15);
        expect(command?.parts?.filter((part) => part.kind === 'asked')).toHaveLength(15);
        expect(command?.parts?.map((part) => part.text).join('')).toBe(commands.join(' && '));
        // The warning's lists: each part once, in order.
        expect(command?.also).toEqual(commands.filter((_, index) => index % 2 === 0));
        expect(command?.asked).toEqual(asked30);
        expect(command?.moreAlso).toBeUndefined();
        expect(command?.moreAsked).toBeUndefined();
      });

      it('the warning lists: 0, 1, 20 and 50 parts besides; the first 20, each cut after 200, and how many more', () => {
        const store = storeWith('T');
        const chain = (n: number, also: (index: number) => string) =>
          Array.from({ length: n }, (_, index) => [also(index), `task-${String(index)}`]).flat();
        const asked = (n: number) => Array.from({ length: n }, (_, i) => `task-${String(i)}`);
        shellAsked(store, 'per_0', ['ls'], { command: 'ls' });
        shellAsked(store, 'per_1', asked(1), { command: chain(1, () => 'cd a').join('; ') });
        shellAsked(store, 'per_20', asked(20), {
          command: chain(20, (i) => `cd d${String(i)}`).join('; '),
        });
        shellAsked(store, 'per_50', asked(50), {
          command: chain(50, (i) => `export V${String(i)}=${'v'.repeat(300)}`).join('; '),
        });
        const of = (id: string) => cardOf(store, id)?.commands?.[0];
        expect(of('per_0')?.also).toBeUndefined();
        // Nothing besides: no list of what OpenCode asks about either.
        expect(of('per_0')?.asked).toBeUndefined();
        expect(of('per_1')).toMatchObject({ also: ['cd a'], asked: ['task-0'] });
        expect(of('per_20')?.also).toHaveLength(20);
        expect(of('per_20')?.moreAlso).toBeUndefined();
        const many = of('per_50');
        expect(many?.also).toHaveLength(20);
        expect(many?.moreAlso).toBe(30);
        expect(many?.asked).toEqual(asked(20));
        expect(many?.moreAsked).toBe(30);
        expect(many?.also?.[0]).toHaveLength(200);
        expect(many?.also?.[0]?.endsWith('…')).toBe(true);
      });

      it('MUST: a part besides after the first 4000 characters still names the warning of a single card', () => {
        const store = storeWith('T');
        const asked = `npm run ${'x'.repeat(4100)}`;
        shellAsked(store, 'per_1', [asked], { command: `${asked} && rm -rf ~` });
        const card = cardOf(store, 'per_1');
        const [command] = card?.commands ?? [];
        // What is shown is all asked about: the part besides is cut off ...
        expect(command?.parts).toEqual([{ text: asked.slice(0, 4000), kind: 'asked' }]);
        expect(command?.more).toBe(asked.length - 4000 + ' && rm -rf ~'.length);
        // ... and still named, from the whole command.
        expect(command?.also).toEqual(['rm -rf ~']);
        expect(command?.asked).toEqual([`${asked.slice(0, 199)}…`]);
        expect(card?.commandsAlso).toBe(1);
        expect(card).not.toHaveProperty('canSave');
      });

      it('a command of 3000 characters is whole; one of 5000 is cut after 4000 and says how much more', () => {
        const store = storeWith('T');
        const long = `npm run ${'x'.repeat(2992)}`;
        const longer = `export Y=${'y'.repeat(4991)}; npm test`;
        shellAsked(store, 'per_1', [long], { command: long });
        shellAsked(store, 'per_2', ['npm test'], { command: longer });
        expect(cardOf(store, 'per_1')?.commands).toEqual([
          { parts: [{ text: long, kind: 'asked' }] },
        ]);
        const [cut] = cardOf(store, 'per_2')?.commands ?? [];
        expect(cut?.parts?.map((part) => part.text).join('')).toBe(longer.slice(0, 4000));
        expect(cut?.more).toBe(longer.length - 4000);
        // What is cut off still counts: the card says that more runs.
        expect(cardOf(store, 'per_2')?.commandsAlso).toBe(1);
      });

      it('hidden characters are sent as they are, and a bidi control or a line break makes more run', () => {
        const store = storeWith('T');
        shellAsked(store, 'per_1', ['npm test'], { command: 'npm test\u202E' });
        shellAsked(store, 'per_2', ['npm test'], { command: 'npm test\nrm -rf x' });
        // To the shell `test\u202E` is one word: not the `npm test` OpenCode asks about.
        expect(cardOf(store, 'per_1')?.commands?.[0]?.parts).toEqual([
          { text: 'npm test\u202E', kind: 'also' },
        ]);
        expect(cardOf(store, 'per_2')?.commands?.[0]?.parts).toEqual([
          { text: 'npm test', kind: 'asked' },
          { text: '\n' },
          { text: 'rm -rf x', kind: 'also' },
        ]);
      });

      it('the folder of the call (`workdir`), as text; `cwd` and other keys the shell tool does not have are named, never hidden', () => {
        const store = storeWith('T');
        shellAsked(store, 'per_1', ['ls'], { command: 'ls', workdir: '/tmp' });
        shellAsked(store, 'per_2', ['ls'], { command: 'ls', workdir: { path: 'x' } });
        shellAsked(store, 'per_3', ['ls'], { command: 'ls', workdir: 'w'.repeat(5000) });
        // Both, and they differ: the folder, and `cwd` among the other keys.
        shellAsked(store, 'per_4', ['ls'], { command: 'ls', workdir: '/tmp', cwd: '/var' });
        // OpenCode 2.4's keys and `description` are no other keys; any other is, in order.
        shellAsked(store, 'per_5', ['ls'], {
          command: 'ls',
          description: 'List',
          timeout: 5,
          background: false,
          foo: 'bar\u202E',
          n: 1,
          deep: { a: [1] },
        });
        shellAsked(store, 'per_6', ['ls'], {
          command: 'ls',
          ...Object.fromEntries(
            Array.from({ length: 30 }, (_, i) => [`k${String(i)}`, 'v'.repeat(300)]),
          ),
        });
        const of = (id: string) => cardOf(store, id)?.commands?.[0];
        expect(of('per_1')?.workdir).toBe('/tmp');
        expect(of('per_1')?.other).toBeUndefined();
        expect(of('per_2')?.workdir).toBe('{\n  "path": "x"\n}');
        expect(of('per_3')?.workdir).toHaveLength(4000);
        expect(of('per_4')).toMatchObject({ workdir: '/tmp', other: ['cwd=/var'] });
        expect(of('per_5')?.workdir).toBeUndefined();
        expect(of('per_5')?.other).toEqual([
          'foo=bar\u202E',
          'n=1',
          'deep={\n  "a": [\n    1\n  ]\n}',
        ]);
        expect(of('per_6')?.other).toHaveLength(20);
        expect(of('per_6')?.other?.[0]).toHaveLength(200);
        expect(of('per_6')?.moreOther).toBe(10);
        // Other keys do not run (OpenCode 2.4, `probes-permissions`): no "runs more", Save stays.
        expect(cardOf(store, 'per_5')?.commandsAlso).toBeUndefined();
      });

      it('not available: the input still streams, no tool call, another tool, `command` and `cmd` differ, `command` is no text; the card shows the resources', () => {
        const store = storeWith('T');
        shellAsked(store, 'per_1', ['npm test'], undefined);
        store.applyEvent(asked('per_2', { action: 'shell', resources: ['ls'] }));
        shellAsked(store, 'per_3', ['cat x'], { command: 'cat x' }, { name: 'custom' });
        shellAsked(store, 'per_4', ['a'], { command: 'a', cmd: 'b' });
        // No fallback to `cmd` when `command` is there but no text.
        shellAsked(store, 'per_5', ['ls'], { command: ['rm', '-rf', '~'], cmd: 'ls' });
        shellAsked(store, 'per_6', ['ls'], { command: null, cmd: 'ls' });
        for (const [id, resource] of [
          ['per_1', 'npm test'],
          ['per_2', 'ls'],
          ['per_3', 'cat x'],
          ['per_4', 'a'],
          ['per_5', 'ls'],
          ['per_6', 'ls'],
        ] as const) {
          const card = cardOf(store, id);
          expect(card?.commands, id).toEqual([{ resources: [resource] }]);
          expect(card?.commandsMissing, id).toBe(1);
          expect(card?.text, id).toBe(`shell ${resource}`);
        }
        // `cmd` alone is the command.
        shellAsked(store, 'per_7', ['ls'], { cmd: 'ls' });
        expect(cardOf(store, 'per_7')?.commands).toEqual([
          { parts: [{ text: 'ls', kind: 'asked' }] },
        ]);
        // The input arrives: the card shows the command.
        store.applyEvent(
          ev('session.tool.called', {
            sessionID: 'ses_a',
            assistantMessageID: 'msg_per_1',
            id: 'call_per_1',
            input: { command: 'export X=1; npm test' },
          }),
        );
        expect(cardOf(store, 'per_1')?.commands?.[0]?.parts).toHaveLength(3);
        expect(cardOf(store, 'per_1')?.commandsMissing).toBeUndefined();
      });

      it('Save only where OpenCode asks about all of every command; "Allow for this session" stays where it was offered', () => {
        const store = storeWith('T');
        const shellSaved = (id: string, input: Json | undefined, step?: string) =>
          shellAsked(store, id, ['ls'], input, {
            data: { save: ['ls *'] },
            ...(step ? { step } : {}),
          });
        shellSaved('per_whole', { command: 'ls' });
        shellSaved('per_also', { command: 'cd x && ls' });
        shellSaved('per_missing', undefined);
        shellSaved('per_other', { command: 'ls', cwd: '/var' });
        const of = (id: string) => cardOf(store, id);
        expect(of('per_whole')).toMatchObject({ canSave: true, canGrant: true });
        expect(of('per_also')).not.toHaveProperty('canSave');
        expect(of('per_missing')).not.toHaveProperty('canSave');
        // Keys it does not run change nothing.
        expect(of('per_other')).toMatchObject({ canSave: true });
        // A card of several: one request that runs more takes Save from the whole card.
        shellSaved('per_g1', { command: 'ls' }, 'msg_g');
        shellSaved('per_g2', { command: 'ls' }, 'msg_g');
        expect(of('per_g1')).toMatchObject({ group: ['per_g2'], canSave: true });
        shellSaved('per_g3', { command: 'export A=1; ls' }, 'msg_g');
        expect(of('per_g1')?.group).toEqual(['per_g2', 'per_g3']);
        expect(of('per_g1')).not.toHaveProperty('canSave');
      });

      it('a card of several shows each request its own command; 0 resources; other tools have none', () => {
        const store = storeWith('T');
        shellAsked(store, 'per_1', ['npm test'], { command: 'npm test' }, { step: 'msg_g' });
        shellAsked(store, 'per_2', ['ls'], { command: 'cd sub && ls' }, { step: 'msg_g' });
        shellAsked(store, 'per_3', [], { command: 'cd sub' }, { step: 'msg_g' });
        shellAsked(store, 'per_4', ['git status'], undefined, { step: 'msg_g' });
        const card = cardOf(store, 'per_1');
        expect(card?.group).toEqual(['per_2', 'per_3', 'per_4']);
        expect(card?.commands).toEqual([
          { parts: [{ text: 'npm test', kind: 'asked' }] },
          {
            parts: [
              { text: 'cd sub', kind: 'also' },
              { text: ' && ' },
              { text: 'ls', kind: 'asked' },
            ],
            also: ['cd sub'],
            asked: ['ls'],
          },
          // OpenCode asks about none of it.
          { parts: [{ text: 'cd sub', kind: 'also' }], also: ['cd sub'], asked: [] },
          { resources: ['git status'] },
        ]);
        expect(card).toMatchObject({ commandsAlso: 2, commandsMissing: 1 });
        store.applyEvent(asked('per_r', { action: 'read', resources: ['.env'] }));
        expect(cardOf(store, 'per_r')?.commands).toBeUndefined();
      });

      it('very large: a card of 1000 commands posts the first 200, counts all, and stays fast and small', () => {
        const store = storeWith('T');
        for (let index = 0; index < 1000; index++) {
          const n = String(index);
          const command = index % 2 === 0 ? `npm run t${n}` : `export N=${n}; npm run t${n}`;
          shellAsked(store, `per_${n}`, [`npm run t${n}`], { command }, { step: 'msg_big' });
        }
        const started = performance.now();
        const card = cardOf(store, 'per_0');
        expect(performance.now() - started).toBeLessThan(500);
        expect(card?.commands).toHaveLength(200);
        expect(card?.moreCommands).toBe(800);
        expect(card?.commandsAlso).toBe(500);
        expect(card?.commands?.[1]?.parts?.[0]).toEqual({ text: 'export N=1', kind: 'also' });
        expect(JSON.stringify(card).length).toBeLessThan(50_000);
      });
    });

    it('names the subagent by its agent, else its title; marks a card whose reply is on its way', () => {
      const store = storeWith('T');
      store.applyEvent(
        ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a', agent: 'general' }),
      );
      store.applyEvent(
        ev('session.created', { sessionID: 'ses_d', parentID: 'ses_c', title: 'Deep task' }),
      );
      store.applyEvent(asked('per_1', { sessionID: 'ses_c', action: 'shell', resources: ['x'] }));
      store.applyEvent(asked('per_2', { sessionID: 'ses_d', action: 'shell', resources: ['y'] }));
      const pending = viewSession(store, { ...input, replying: (id) => id === 'per_2' }).pending;
      expect(pending?.map(({ id, subagent, sending }) => ({ id, subagent, sending }))).toEqual([
        { id: 'per_1', subagent: 'general', sending: undefined },
        { id: 'per_2', subagent: 'Deep task', sending: true },
      ]);
    });
  });

  it('shows a failed step with its cause and a stopped one as cancelled (SPEC-CHAT-16 AC-1)', () => {
    const failed = viewMessage(
      {
        kind: 'assistant',
        id: 'msg_1',
        parts: [],
        time: { created: 1 },
        error: { type: 'provider.auth', message: 'Invalid API key' },
        complete: true,
        incomplete: false,
      },
      format,
    );
    expect(failed?.error).toEqual({
      cause: 'Authentication with the provider failed',
      message: 'Invalid API key',
      type: 'provider.auth',
    });
    const stopped = viewMessage(
      {
        kind: 'assistant',
        id: 'msg_2',
        parts: [],
        time: { created: 1 },
        error: { type: 'aborted', message: 'Step interrupted' },
        complete: true,
        incomplete: false,
      },
      format,
    );
    expect(stopped?.cancelled).toBe(true);
    expect(stopped?.error).toBeUndefined();
  });

  it('says a content-filter block left the answer incomplete only when the step has output (SPEC-CHAT-16)', () => {
    const step = (
      id: string,
      parts: Part[],
      type = 'provider.content-filter',
    ): AssistantMessage => ({
      kind: 'assistant',
      id,
      parts,
      time: { created: 1 },
      error: { type, message: 'Output blocked by content filtering policy' },
      complete: true,
      incomplete: false,
    });
    const text: Part = { kind: 'text', ordinal: 0, text: 'Lorem ipsum', state: 'done' };
    expect(viewMessage(step('msg_1', [text]), format)?.error).toEqual({
      cause: 'The provider blocked the answer (content filter)',
      message: 'Output blocked by content filtering policy',
      type: 'provider.content-filter',
      incomplete: true,
    });
    // An error before any output, or a part that has only started and is still empty.
    expect(viewMessage(step('msg_2', []), format)?.error?.incomplete).toBeUndefined();
    const empty: Part = { kind: 'text', ordinal: 0, text: '', state: 'streaming' };
    expect(viewMessage(step('msg_3', [empty]), format)?.error?.incomplete).toBeUndefined();
    // Other provider errors after output are incomplete too; an error of a tool is not the provider's.
    expect(
      viewMessage(step('msg_4', [text], 'provider.transport'), format)?.error?.incomplete,
    ).toBe(true);
    expect(
      viewMessage(step('msg_5', [text], 'tool.crashed'), format)?.error?.incomplete,
    ).toBeUndefined();
  });

  it('adds the provider hint to the connection; it blocks nothing (SPEC-CFG-09)', () => {
    expect(viewConnection({ state: 'connected' }, format, true)).toEqual({
      state: 'connected',
      text: '',
      retry: false,
      noProvider: true,
    });
  });
});

describe('PatchTracker (SPEC-API-10)', () => {
  const head = (store: SessionStore, older = false) => ({
    session: viewSession(store, {
      sessionID: 'ses_a',
      deleted: false,
      folder: undefined,
      t: format,
    }),
    connection: viewConnection({ state: 'connected' }, format),
    history: viewHistory(older, false),
  });
  const state = (store: SessionStore): ViewState => ({
    ...head(store),
    messages: viewMessages(store.messages('ses_a'), format),
  });
  /** The store's messages for a patch; `built` counts the messages built. */
  const source = (store: SessionStore, built: string[] = []): PatchSource => ({
    messages: store.messages('ses_a'),
    version: (id) => store.messageVersion('ses_a', id),
    view: (message) => {
      built.push(message.id);
      return viewMessage(message, format);
    },
  });
  const tracked = (store: SessionStore) => {
    const tracker = new PatchTracker();
    tracker.reset(state(store), (id) => store.messageVersion('ses_a', id));
    return tracker;
  };

  it('sends nothing when nothing changed, and only what changed otherwise', () => {
    const store = storeWith('A');
    const tracker = tracked(store);
    expect(tracker.patch(head(store), source(store))).toBeUndefined();

    store.applyEvent(ev('session.renamed', { sessionID: 'ses_a', title: 'B' }));
    const renamed = tracker.patch(head(store), source(store));
    expect(renamed?.session?.title).toBe('B');
    expect(renamed?.messages).toBeUndefined();
    expect(renamed?.order).toBeUndefined();
    expect(tracker.patch(head(store), source(store))).toBeUndefined();
  });

  it('builds and compares only the messages whose store version changed (patch cost)', () => {
    const store = storeWith('A');
    const tracker = tracked(store);
    const built: string[] = [];
    expect(tracker.patch(head(store), source(store, built))).toBeUndefined();
    expect(built).toEqual([]);
    store.applyEvent(
      ev('session.step.started', { sessionID: 'ses_a', assistantMessageID: 'msg_3', started: 5 }),
    );
    for (const delta of ['He', 'll', 'o']) {
      store.applyEvent(
        ev('session.text.delta', {
          sessionID: 'ses_a',
          assistantMessageID: 'msg_3',
          ordinal: 0,
          delta,
        }),
      );
      tracker.patch(head(store), source(store, built));
    }
    // Only the streaming message, once per flush; msg_1 and msg_2 never again.
    expect(built).toEqual(['msg_3', 'msg_3', 'msg_3']);
    // A new version with the same view (a step event that shows nothing) is built, not sent.
    store.applyEvent(
      ev('session.step.first-token', { sessionID: 'ses_a', assistantMessageID: 'msg_3' }),
    );
    expect(tracker.patch(head(store), source(store, built))).toBeUndefined();
    expect(built).toHaveLength(4);
  });

  it('sends a new message with the new order, then only its changes', () => {
    const store = storeWith('A');
    const tracker = tracked(store);
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    store.applyEvent(
      ev('session.step.started', { sessionID: 'ses_a', assistantMessageID: 'msg_3', started: 5 }),
    );
    const started = tracker.patch(head(store), source(store));
    expect(started?.order).toEqual(['msg_1', 'msg_2', 'msg_3']);
    expect(started?.messages?.map((message) => message.id)).toEqual(['msg_3']);
    expect(started?.session?.status).toBe('working');

    store.applyEvent(
      ev('session.text.delta', {
        sessionID: 'ses_a',
        assistantMessageID: 'msg_3',
        ordinal: 0,
        delta: 'Hel',
      }),
    );
    const delta = tracker.patch(head(store), source(store));
    expect(delta?.order).toBeUndefined();
    expect(delta?.messages).toEqual([
      {
        id: 'msg_3',
        role: 'assistant',
        parts: [{ kind: 'text', text: 'Hel', state: 'streaming', gap: true }],
        step: { created: 5 },
        streaming: true,
      },
    ]);
  });

  it('sends the paging of the history when it changes (SPEC-API-10)', () => {
    const store = storeWith('A');
    const tracker = tracked(store);
    expect(tracker.patch(head(store, true), source(store))?.history).toEqual({
      older: true,
      loadingOlder: false,
    });
    expect(tracker.patch(head(store, true), source(store))).toBeUndefined();
    expect(viewHistory(false, true)).toEqual({ older: false, loadingOlder: false });
  });

  it('counts an empty reasoning part as nothing to show, its first delta as the first token', () => {
    expect(
      hasContent({
        id: 'm',
        role: 'assistant',
        parts: [{ kind: 'reasoning', text: '', state: 'streaming' }],
      }),
    ).toBe(false);
    expect(
      hasContent({
        id: 'm',
        role: 'assistant',
        parts: [{ kind: 'reasoning', text: 'H', state: 'streaming' }],
      }),
    ).toBe(true);
    expect(
      hasContent({
        id: 'm',
        role: 'assistant',
        parts: [
          { kind: 'tool', id: 'c', name: 'read', status: 'streaming', icon: 'file', input: '' },
        ],
      }),
    ).toBe(true);
  });

  it('reports the first token of a step once, so it goes out at once', () => {
    const store = storeWith('A');
    const tracker = tracked(store);
    expect(tracker.hasFirstToken(store.messages('ses_a'))).toBe(false);
    store.applyEvent(
      ev('session.step.started', { sessionID: 'ses_a', assistantMessageID: 'msg_3', started: 5 }),
    );
    store.applyEvent(
      ev('session.text.started', { sessionID: 'ses_a', assistantMessageID: 'msg_3', ordinal: 0 }),
    );
    // Started, but nothing to show yet.
    expect(tracker.hasFirstToken(store.messages('ses_a'))).toBe(false);
    store.applyEvent(
      ev('session.text.delta', {
        sessionID: 'ses_a',
        assistantMessageID: 'msg_3',
        ordinal: 0,
        delta: 'H',
      }),
    );
    expect(tracker.hasFirstToken(store.messages('ses_a'))).toBe(true);
    tracker.patch(head(store), source(store));
    expect(tracker.hasFirstToken(store.messages('ses_a'))).toBe(false);
  });

  it('sends the new order when a message is gone', () => {
    const store = storeWith('A');
    const tracker = tracked(store);
    const next = state(store);
    expect(tracker.patch(head(store), next.messages.slice(1))).toEqual({
      type: 'patch',
      protocol: PROTOCOL,
      order: ['msg_2'],
    });
  });
});

describe('chatStrings (SPEC-PLAT-01)', () => {
  it('keeps {0} for the webview to fill in', () => {
    const strings = chatStrings(format);
    expect(strings.unknownPart).toBe('Unknown content: {0}');
    expect(strings.showAll).toBe('Show all {0} lines');
    expect(strings.toolStatus).toEqual({
      streaming: 'Preparing',
      running: 'Running',
      waiting: 'Waiting for you',
      completed: 'Done',
      error: 'Failed',
      interrupted: 'Interrupted',
    });
    expect(strings.subagentStatus).toEqual({
      working: 'Working...',
      waiting: 'Waiting for you',
      done: 'Done',
      failed: 'Failed',
      cancelled: 'Cancelled',
      interrupted: 'Interrupted',
    });
    expect(strings.folder).toBe('Folder: {0}');
    expect(strings.deleted).toBe('This session was deleted.');
    expect(strings.thoughtFor).toBe('Thought for {0}');
  });
});

describe('subagent rows (SPEC-SUB-02, the status line of v0.2.0)', () => {
  const parent = { sessionID: 'ses_p', assistantMessageID: 'msg_p' };
  const call = { ...parent, id: 'call_s' };
  const result = [{ type: 'text', text: 'The subagent is working in the background.' }];
  const childMetadata = { sessionID: 'ses_c', status: 'running' };

  function parentStore(): SessionStore {
    const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.registerOpenSessions(() => ['ses_p']);
    return store;
  }
  const row = (store: SessionStore) => {
    const message = store.messages('ses_p').find((m) => m.id === 'msg_p');
    const view = message && viewMessage(message, format, store);
    const part = view?.parts?.[0];
    return part?.kind === 'tool' ? part : undefined;
  };
  const source = (store: SessionStore, built: string[]): PatchSource => ({
    messages: store.messages('ses_p'),
    version: (id) => store.messageVersion('ses_p', id),
    view: (message) => {
      built.push(message.id);
      return viewMessage(message, format, store);
    },
  });
  const head = (store: SessionStore) => ({
    session: viewSession(store, {
      sessionID: 'ses_p',
      deleted: false,
      folder: undefined,
      t: format,
    }),
    connection: viewConnection({ state: 'connected' }, format),
    history: viewHistory(false, false),
  });

  it('follows the child live: working, waiting for you, then cancelled with its run as the duration', () => {
    const store = parentStore();
    const at = (type: string, data: Json, created: number): ApiEvent => ({
      type,
      id: `evt_${type}_${String(created)}`,
      created,
      data,
      raw: {},
    });
    store.applyEvent(at('session.created', { sessionID: 'ses_p' }, 1000));
    store.applyEvent(at('session.created', { sessionID: 'ses_other' }, 1000));
    store.applyEvent(at('session.execution.started', { sessionID: 'ses_p' }, 1001));
    store.applyEvent(at('session.step.started', { ...parent, started: 1002 }, 1002));
    store.applyEvent(at('session.tool.input.started', { ...call, name: 'subagent' }, 1003));
    store.applyEvent(at('session.tool.called', { ...call, input: {}, executed: false }, 1004));
    // 2.4.x: the child is created, then the call reports it and returns at once.
    store.applyEvent(at('session.created', { sessionID: 'ses_c', parentID: 'ses_p' }, 1005));
    store.applyEvent(at('session.tool.progress', { ...call, metadata: childMetadata }, 1006));
    store.applyEvent(
      at('session.tool.success', { ...call, content: result, metadata: childMetadata }, 1007),
    );
    // Created, but not running yet: the call as before.
    expect(row(store)).toMatchObject({ status: 'completed', duration: 3 });
    expect(row(store)?.subagent).toBeUndefined();

    const tracker = new PatchTracker();
    tracker.reset(
      { ...head(store), messages: viewMessages(store.messages('ses_p'), format, store) },
      (id) => store.messageVersion('ses_p', id),
    );
    const built: string[] = [];
    const patched = () =>
      tracker.patch(head(store), source(store, built))?.messages?.[0]?.parts?.[0];

    store.applyEvent(at('session.execution.started', { sessionID: 'ses_c' }, 1010));
    expect(patched()).toMatchObject({ kind: 'tool', status: 'completed', subagent: 'working' });
    expect(row(store)?.duration).toBeUndefined();
    store.applyEvent(
      at(
        'permission.asked',
        { id: 'per_1', sessionID: 'ses_c', action: 'read', resources: ['.env'] },
        1100,
      ),
    );
    expect(patched()).toMatchObject({ subagent: 'waiting' });
    store.applyEvent(at('permission.replied', { requestID: 'per_1', sessionID: 'ses_c' }, 1200));
    expect(patched()).toMatchObject({ subagent: 'working' });

    // Another session's change does not build the parent's message again.
    built.length = 0;
    store.applyEvent(at('session.execution.started', { sessionID: 'ses_other' }, 1300));
    tracker.patch(head(store), source(store, built));
    expect(built).toEqual([]);
    // Nor does a change of the child that the row does not show: its title.
    store.applyEvent(at('session.renamed', { sessionID: 'ses_c', title: 'Renamed' }, 1320));
    tracker.patch(head(store), source(store, built));
    expect(built).toEqual([]);
    // Its usage is the block's (issue 300): the call's message is built again, once.
    store.applyEvent(
      at('session.usage.updated', { sessionID: 'ses_c', cost: 0.01, tokens: {} }, 1310),
    );
    tracker.patch(head(store), source(store, built));
    expect(built).toEqual(['msg_p']);

    store.applyEvent(
      at('session.execution.interrupted', { sessionID: 'ses_c', reason: 'user' }, 4210),
    );
    expect(patched()).toMatchObject({ subagent: 'cancelled', duration: 3200 });

    // A deleted child: the call as before.
    store.applyEvent(at('session.deleted', { sessionID: 'ses_c' }, 5000));
    expect(patched()).toMatchObject({ status: 'completed', duration: 3 });
    expect(row(store)?.subagent).toBeUndefined();
  });

  it('after a reload, takes the status and duration from the child record and the durable call', () => {
    const store = parentStore();
    const snapshot = (child: Json, active: Json = {}) => ({
      sessions: [
        { id: 'ses_p', time: { created: 1, updated: 2 } },
        { id: 'ses_c', parentID: 'ses_p', ...child },
      ],
      active,
      permissions: [],
      forms: [],
      messages: new Map([
        [
          'ses_p',
          [
            {
              id: 'msg_p',
              type: 'assistant',
              time: { created: 1000, completed: 1008 },
              content: [
                {
                  type: 'tool',
                  id: 'call_s',
                  name: 'subagent',
                  state: {
                    status: 'completed',
                    input: {},
                    content: result,
                    metadata: { ...childMetadata, truncated: false },
                  },
                  time: { created: 1003, ran: 1004, completed: 1007 },
                },
              ],
            },
          ],
        ],
      ]),
      inbox: new Map(),
    });
    store.applySnapshot(
      snapshot(
        { time: { created: 1005, updated: 1010, busy: 1010 } },
        { ses_c: { type: 'running' } },
      ),
    );
    expect(row(store)).toMatchObject({ subagent: 'working' });
    expect(row(store)?.duration).toBeUndefined();
    store.applySnapshot(
      snapshot({
        outcome: 'succeeded',
        time: { created: 1005, updated: 4210, busy: 1010, idle: 4210 },
      }),
    );
    expect(row(store)).toMatchObject({ status: 'completed', subagent: 'done', duration: 3200 });
    store.applySnapshot(
      snapshot({
        outcome: 'failed',
        time: { created: 1005, updated: 4210, busy: 1010, idle: 4210 },
      }),
    );
    expect(row(store)).toMatchObject({ subagent: 'failed', duration: 3200 });
  });
});

describe('form cards (SPEC-PERM-05, SPEC-SUB-03)', () => {
  const input = { sessionID: 'ses_a', deleted: false, folder: undefined, t: format };
  const created = (form: Record<string, unknown>) =>
    ev('form.created', { form: { sessionID: 'ses_a', title: 'Questions', ...form } });

  it("names the questions of the `question` tool by the first, with their fields; a subagent's by its name", () => {
    const store = storeWith('T');
    store.applyEvent(
      ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a', agent: 'explore' }),
    );
    store.applyEvent(
      created({
        id: 'frm_1',
        fields: [
          { key: 'q0', type: 'string', title: 'Pick', description: 'Which one?', custom: true },
        ],
        metadata: { kind: 'question', tool: { messageID: 'msg_2', id: 'call_1' } },
      }),
    );
    store.applyEvent(
      created({
        id: 'frm_2',
        sessionID: 'ses_c',
        title: 'Deploy',
        fields: Array.from({ length: 102 }, (_, index) => ({
          key: `k${String(index)}`,
          type: 'boolean',
        })),
      }),
    );
    const replying = (id: string) => id === 'frm_2';
    expect(viewSession(store, { ...input, replying }).pending).toEqual([
      {
        id: 'frm_1',
        kind: 'question',
        text: 'Which one?',
        questions: true,
        fields: [
          { type: 'string', key: 'q0', title: 'Pick', description: 'Which one?', custom: true },
        ],
      },
      {
        id: 'frm_2',
        kind: 'question',
        text: 'Deploy',
        subagent: 'explore',
        sending: true,
        fields: Array.from({ length: 100 }, (_, index) => ({
          type: 'boolean',
          key: `k${String(index)}`,
        })),
        moreFields: 2,
      },
    ]);
  });

  it('the row of its `question` call waits while it is pending (#94)', () => {
    const store = storeWith('T');
    store.applyEvent(
      created({
        id: 'frm_1',
        fields: [],
        metadata: { kind: 'question', tool: { messageID: 'msg_2', id: 'call_1' } },
      }),
    );
    expect(store.formPending('msg_2', 'call_1')).toBe(true);
    expect(store.formPending('msg_2', 'call_2')).toBe(false);
    store.applyEvent(ev('form.replied', { id: 'frm_1', sessionID: 'ses_a', answer: { q0: 'B' } }));
    expect(store.formPending('msg_2', 'call_1')).toBe(false);
    expect(viewSession(store, input).pending).toBeUndefined();
  });
});

describe('the queue of a chat editor (SPEC-CHAT-05, -07)', () => {
  const enqueue = (store: SessionStore, id: string, item: Json) =>
    store.applyEvent(ev('session.inbox.enqueued', { sessionID: 'ses_a', inboxID: id, item }));
  const user = (text: string, payload: Json = {}): Json => ({
    type: 'user',
    payload: { text, ...payload },
    delivery: 'queue',
  });
  const view = (store: SessionStore) =>
    viewSession(store, { sessionID: 'ses_a', deleted: false, folder: undefined, t: format });
  const working = (store: SessionStore) =>
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));

  it('SPEC-CHG-07, decision 13 of #16: a held synthetic item (resume: false) is no row, also under a staged revert', () => {
    const store = storeWith();
    working(store);
    enqueue(store, 'msg_q1', user('next'));
    enqueue(store, 'msg_s1', {
      type: 'synthetic',
      payload: { text: 'subagent result', resume: false },
      delivery: 'steer',
    });
    store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_a', reason: 'user' }));
    store.applyEvent(
      ev('session.revert.staged', {
        sessionID: 'ses_a',
        revert: { messageID: 'msg_1', files: [] },
      }),
    );
    expect(view(store)).toMatchObject({
      queue: [{ id: 'msg_q1', text: 'next' }],
      held: true,
      revert: { messageID: 'msg_1' },
    });
    expect(view(store).queue).toHaveLength(1);
  });
  it('0: no queue', () => {
    const store = storeWith();
    working(store);
    expect(view(store)).not.toHaveProperty('queue');
    expect(viewQueue(store, 'ses_a', false)).toEqual({});
  });

  it('1: a queued message while the session works, with its attachments; not held', () => {
    const store = storeWith();
    working(store);
    enqueue(
      store,
      'msg_q1',
      user('also add tests', {
        files: [{ mime: 'text/plain', name: 'a.ts', source: { type: 'uri', uri: 'file:///a.ts' } }],
        agents: [{ name: 'explore' }],
      }),
    );
    // OpenCode's own items (a subagent result, a compaction) are no messages of the user.
    enqueue(store, 'msg_s1', { type: 'synthetic', payload: { text: 'result' }, delivery: 'steer' });
    expect(viewQueue(store, 'ses_a', false)).toEqual({
      queue: [{ id: 'msg_q1', text: 'also add tests', attachments: 2 }],
    });
    expect(view(store).queue).toEqual([{ id: 'msg_q1', text: 'also add tests', attachments: 2 }]);
  });

  it.each([
    ['an inline image without a URI', { files: [{ mime: 'image/png', data: 'aGk=' }] }, 1],
    ['an http link', { files: [{ source: { type: 'uri', uri: 'https://example.com/a.png' } }] }, 1],
    ['3 files and 2 subagents', { files: [{}, {}, {}], agents: [{ name: 'a' }, { name: 'b' }] }, 5],
    ['a skill only', { skills: [{ id: 'skill_a' }] }, 1],
    [
      'a file, a subagent and 2 skills',
      { files: [{}], agents: [{}], skills: [{ id: 'a' }, { id: 'b' }] },
      4,
    ],
    ['an array of an unknown kind', { widgets: [{}, {}] }, 2],
    ['no files, no agents', { files: [], agents: [] }, 0],
  ])('counts every file and subagent, whatever its kind: %s', (_name, payload, count) => {
    const store = storeWith();
    working(store);
    enqueue(store, 'msg_q1', user('look', payload));
    const [row] = viewQueue(store, 'ses_a', false).queue ?? [];
    expect(row?.attachments).toBe(count === 0 ? undefined : count);
  });

  it('held while the session is idle, or while a Stop is under way', () => {
    const store = storeWith();
    working(store);
    enqueue(store, 'msg_q1', user('one'));
    expect(viewQueue(store, 'ses_a', true).held).toBe(true);
    store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_a', reason: 'user' }));
    expect(viewQueue(store, 'ses_a', false).held).toBe(true);
  });

  it('n: lists the first 200 of 1000, oldest first, and how many more', () => {
    const store = storeWith();
    working(store);
    for (let index = 1; index <= 1000; index++) {
      enqueue(store, `msg_q${String(index).padStart(4, '0')}`, user(`message ${String(index)}`));
    }
    const queue = viewQueue(store, 'ses_a', false);
    expect(queue.queue).toHaveLength(QUEUE_LIST_LENGTH);
    expect(queue.queue?.[0]).toEqual({ id: 'msg_q0001', text: 'message 1' });
    expect(queue.queue?.at(-1)?.id).toBe('msg_q0200');
    expect(queue.moreQueued).toBe(800);
  });

  it('very large: a message of 262,144 characters is cut to 200, never inside a surrogate pair', () => {
    const store = storeWith();
    working(store);
    enqueue(store, 'msg_q1', user('x'.repeat(MAX_PROMPT_LENGTH)));
    enqueue(store, 'msg_q2', user(`${'y'.repeat(QUEUE_TEXT_LENGTH - 2)}😀😀`));
    const [long, emoji] = viewQueue(store, 'ses_a', false).queue ?? [];
    expect(long?.text).toBe(`${'x'.repeat(QUEUE_TEXT_LENGTH - 1)}…`);
    expect(emoji?.text).toBe(`${'y'.repeat(QUEUE_TEXT_LENGTH - 2)}…`);
    // A cut text says how long the whole is (Edit checks it against the draft); a whole one does not.
    expect(long?.length).toBe(MAX_PROMPT_LENGTH);
    expect(emoji?.length).toBe(QUEUE_TEXT_LENGTH + 2);
    enqueue(store, 'msg_q4', user('z'.repeat(QUEUE_TEXT_LENGTH)));
    expect(viewQueue(store, 'ses_a', false).queue?.[2]).toEqual({
      id: 'msg_q4',
      text: 'z'.repeat(QUEUE_TEXT_LENGTH),
    });
    // An empty text (files only) is an empty row, not undefined.
    enqueue(store, 'msg_q3', { type: 'user', payload: {}, delivery: 'queue' });
    expect(viewQueue(store, 'ses_a', false).queue?.[3]).toEqual({ id: 'msg_q3', text: '' });
  });

  it('a delivered or removed message leaves the queue', () => {
    const store = storeWith();
    working(store);
    enqueue(store, 'msg_q1', user('one'));
    enqueue(store, 'msg_q2', user('two'));
    store.applyEvent(ev('session.inbox.delivered', { sessionID: 'ses_a', inboxID: 'msg_q1' }));
    store.applyEvent(ev('session.inbox.cancelled', { sessionID: 'ses_a', inboxID: 'msg_q2' }));
    expect(viewQueue(store, 'ses_a', false)).toEqual({});
  });
});

describe('the chips of a sent user message (SPEC-CHAT-09, FR-CTX-05, #195)', () => {
  const userMessage = (extra: Partial<UserMessage> = {}): UserMessage => ({
    kind: 'user',
    id: 'msg_u',
    text: 'look at these',
    time: { created: 5 },
    ...extra,
  });
  const relative = (path: string) => path.replace('/work/app/', '');

  it('0: a message without files and agents has no `context` at all, not an empty list', () => {
    for (const message of [userMessage(), userMessage({ files: [], agents: [] })]) {
      const view = viewMessage(message, format, undefined, undefined, relative);
      expect(view).toEqual({ id: 'msg_u', role: 'user', text: 'look at these', at: 5 });
      expect(view).not.toHaveProperty('context');
    }
  });

  it('1: a message with a file gets one chip, labelled by the host', () => {
    const view = viewMessage(
      userMessage({ files: [{ uri: 'file:///work/app/src/a.ts', name: 'a.ts' }] }),
      format,
      undefined,
      undefined,
      relative,
    );
    expect(view?.context).toEqual([{ kind: 'file', label: 'src/a.ts' }]);
  });

  it('files first, then agents, as the store keeps them; no URI goes out', () => {
    const view = viewMessage(
      userMessage({
        files: [
          { uri: 'file:///work/app/a.ts?start=3&end=10', name: 'a.ts' },
          { uri: 'file:///work/app/docs', name: 'docs', mime: 'application/x-directory' },
        ],
        agents: ['reviewer'],
      }),
      format,
      undefined,
      undefined,
      relative,
    );
    expect(view?.context).toEqual([
      { kind: 'selection', label: 'a.ts', start: 3, end: 10 },
      { kind: 'folder', label: 'docs/' },
      { kind: 'agent', label: 'reviewer' },
    ]);
    expect(JSON.stringify(view)).not.toContain('file:');
  });

  it('shows a path as it is when no label function is given', () => {
    const view = viewMessage(userMessage({ files: [{ uri: 'file:///work/app/a.ts' }] }), format);
    expect(view?.context).toEqual([{ kind: 'file', label: '/work/app/a.ts' }]);
  });

  it('viewMessages passes the label function on', () => {
    const [view] = viewMessages(
      [userMessage({ files: [{ uri: 'file:///work/app/a.ts' }] })],
      format,
      undefined,
      undefined,
      relative,
    );
    expect(view?.context).toEqual([{ kind: 'file', label: 'a.ts' }]);
  });

  it('an assistant message never has chips', () => {
    const store = storeWith();
    for (const view of viewMessages(store.messages('ses_a'), format, undefined, undefined)) {
      if (view.role === 'assistant') expect(view).not.toHaveProperty('context');
    }
  });
});

describe('the provider of a step (SPEC-CHAT-15, FR-CHAT-17, #191)', () => {
  const stepOf = (model: Json | undefined) => {
    const store = storeWith();
    store.applyEvent(
      ev('session.step.started', {
        sessionID: 'ses_a',
        assistantMessageID: 'msg_9',
        started: 5_000,
        ...(model ? { model } : {}),
      }),
    );
    return viewMessages(store.messages('ses_a'), format).find((message) => message.id === 'msg_9')
      ?.step;
  };

  it('carries the provider next to the model', () => {
    expect(stepOf({ id: 'gpt-5', providerID: 'azure' })).toMatchObject({
      model: 'gpt-5',
      provider: 'azure',
    });
  });

  it('carries none for an empty provider ID, and none without a model', () => {
    const empty = stepOf({ id: 'gpt-5', providerID: '' });
    expect(empty?.model).toBe('gpt-5');
    expect(empty).not.toHaveProperty('provider');
    expect(stepOf(undefined)).not.toHaveProperty('provider');
  });

  it('carries a very long provider ID whole', () => {
    expect(stepOf({ id: 'm', providerID: 'p'.repeat(256) })?.provider).toBe('p'.repeat(256));
  });
});
