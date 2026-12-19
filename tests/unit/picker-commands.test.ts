// SPEC-CFG-07, FR-CFG-01, FR-CFG-02 (#165): `opencode.session.selectModel`, `selectAgent` and
// `cycleAgent` with the stand-in `vscode`: the Quick Pick items (provider groups, context, price,
// the providers that are not set up, texts of OpenCode made plain), what a switch sends (only what
// the lists offer, no variant), the cycle with a late event, and the failures.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import type { PickAgent, PickModel, PickModels, PickerState } from '../../src/api/pickers';
import type { ActionOutcome } from '../../src/chat/actions';
import {
  formatContext,
  formatPrice,
  modelDescription,
  modelItems,
  ModelAgentCommands,
  viewModels,
} from '../../src/chat/pickerCommands';
import { MAX_AGENT_NAME_LENGTH, MAX_MODEL_ID_LENGTH } from '../../src/chat/protocol';
import { COMMANDS } from '../../src/ids';
import type { ModelRef } from '../../src/store/model';
import { mock, QuickPickItemKind } from './vscode-mock';

/** A `$(icon)` that VS Code would draw: the text escapes every one as `\\$(`. */
const PLAIN_ICON = /(?<!\\)\$\(/;

const flush = async (times = 10) => {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const pickModel = (id: string, extra: Partial<PickModel> = {}): PickModel => ({
  providerID: 'acme',
  id,
  name: `Model ${id}`,
  providerName: 'Acme',
  ...extra,
});

const agents = (...names: string[]): PickAgent[] => names.map((name) => ({ name }));

interface Item {
  label: string;
  description?: string;
  detail?: string;
  kind?: number;
  model?: PickModel;
  login?: true;
}

describe('modelDescription and the number formats (SPEC-CFG-07)', () => {
  it('writes the context compactly and the prices in the language of the window', () => {
    expect(formatContext(128_000, 'en')).toBe('128K');
    expect(formatContext(1_048_576, 'en')).toBe('1M');
    expect(formatContext(200, 'en')).toBe('200');
    expect(formatPrice(3, 'en')).toBe('$3');
    expect(formatPrice(0.075, 'en')).toBe('$0.075');
    expect(formatPrice(3, 'not a language tag!')).toBe('$3');
    // Below the 4 decimals shown, a price that is not 0 is not written as $0.
    expect(formatPrice(0, 'en')).toBe('$0');
    expect(formatPrice(0.0001, 'en')).toBe('$0.0001');
    expect(formatPrice(0.00004, 'en')).toBe('< $0.0001');
    expect(formatPrice(1e-9, 'en')).toBe('< $0.0001');
  });

  // SPEC-CFG-07 AC-5
  it('puts provider, current, context and price together, and says free for 0 / 0 (#204)', () => {
    // Every model entry names its provider (#204): the Command Palette shows the same entries as the
    // list in the chat.
    expect(modelDescription(pickModel('a'), false, 'en')).toBe('Acme');
    expect(modelDescription(pickModel('a'), true, 'en')).toBe('Acme · current');
    expect(
      modelDescription(
        pickModel('a', { context: 128_000, price: { input: 3, output: 15 } }),
        true,
        'en',
      ),
    ).toBe('Acme · current · 128K context · $3 in, $15 out per 1M tokens');
    expect(modelDescription(pickModel('a', { price: { input: 0, output: 0 } }), false, 'en')).toBe(
      'Acme · free',
    );
    expect(modelDescription(pickModel('a', { price: { input: 0, output: 1 } }), false, 'en')).toBe(
      'Acme · $0 in, $1 out per 1M tokens',
    );
  });
});

describe('modelItems (SPEC-CFG-07)', () => {
  const empty: PickModels = { models: [], notSetUp: [], moreModels: 0, moreProviders: 0 };

  it('has no item for no model', () => {
    expect(modelItems(empty, undefined, 'en')).toEqual([]);
  });

  it('has a separator and the model for one model, the ID as detail where it says more', () => {
    const items = modelItems({ ...empty, models: [pickModel('a')] }, undefined, 'en');
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ label: 'Acme', kind: QuickPickItemKind.Separator });
    expect(items[1]).toMatchObject({ label: 'Model a', detail: 'a' });
    const same = modelItems({ ...empty, models: [pickModel('a', { name: 'a' })] }, undefined, 'en');
    expect(same[1]).not.toHaveProperty('detail');
  });

  it('opens a group per provider and marks the current model', () => {
    const items = modelItems(
      {
        ...empty,
        models: [
          pickModel('a'),
          pickModel('b'),
          pickModel('c', { providerID: 'zeta', providerName: 'Zeta' }),
        ],
      },
      { providerID: 'acme', id: 'b' },
      'en',
    ) as Item[];
    expect(
      items.map((item) =>
        item.kind === QuickPickItemKind.Separator ? `-${item.label}` : item.label,
      ),
    ).toEqual(['-Acme', 'Model a', 'Model b', '-Zeta', 'Model c']);
    expect(items[2]?.description).toBe('Acme · current');
    expect(items[1]?.description).toBe('Acme');
    expect(items[4]?.description).toBe('Zeta');
  });

  it('does not take a model of another provider with the same ID for the current one', () => {
    const items = modelItems(
      { ...empty, models: [pickModel('a')] },
      { providerID: 'other', id: 'a' },
      'en',
    ) as Item[];
    expect(items[1]?.description).toBe('Acme');
  });

  it('lists the providers that are not set up last; picking one is a login', () => {
    const items = modelItems(
      {
        models: [pickModel('a')],
        notSetUp: [{ providerID: 'later', name: 'Later' }],
        moreModels: 0,
        moreProviders: 0,
      },
      undefined,
      'en',
    ) as Item[];
    expect(items.slice(-2)).toEqual([
      { label: 'Not set up', kind: QuickPickItemKind.Separator },
      { label: 'Later', description: 'Log in to use its models', login: true },
    ]);
  });

  it('makes every text of OpenCode plain: no icon, no link, no hidden characters', () => {
    const items = modelItems(
      {
        models: [
          pickModel('$(zap)id', {
            name: '$(x) [a](command:evil) ‮',
            providerName: '[p](command:evil)',
          }),
        ],
        notSetUp: [{ providerID: 'l', name: '$(y) [b](command:evil)' }],
        moreModels: 0,
        moreProviders: 0,
      },
      undefined,
      'en',
    ) as Item[];
    const all = items
      .flatMap((item) => [item.label, item.detail ?? '', item.description ?? ''])
      .join('\n');
    expect(all).not.toMatch(PLAIN_ICON);
    expect(all).toContain('\\$(y)');
    expect(all).not.toMatch(/\[[ab p]\]/);
    expect(all).not.toContain('‮');
  });

  it('builds 500 models in 10 groups quickly', () => {
    const models = Array.from({ length: 500 }, (_, index) =>
      pickModel(`m${String(index)}`, {
        providerID: `p${String(index % 10)}`,
        providerName: `P${String(index % 10)}`,
      }),
    ).sort((a, b) => a.providerName.localeCompare(b.providerName));
    const items = modelItems(
      { models, notSetUp: [], moreModels: 0, moreProviders: 0 },
      undefined,
      'en',
    );
    expect(
      items.filter((item) => (item.kind as number) === QuickPickItemKind.Separator),
    ).toHaveLength(10);
    expect(items).toHaveLength(510);
  });
});

describe('the model and agent commands (SPEC-CFG-07)', () => {
  let state: PickerState;
  let record: { model?: ModelRef; agent?: string; parentID?: string } | undefined;
  let messages: unknown[];
  let sessions: Set<string>;
  let chatOf: string | undefined;
  let connected: boolean;
  let switchModel: Mock<(sessionID: string, model: unknown) => Promise<void>>;
  let switchAgent: Mock<(sessionID: string, agent: string) => Promise<void>>;
  let refresh: Mock<() => Promise<void>>;
  let reported: { sessionID: string; action: string; outcome: ActionOutcome }[];
  let lines: string[];
  let clock: number;
  let commands: ModelAgentCommands;

  const run = async (id: string, ...args: unknown[]) => {
    const handler = mock.commands.get(id);
    if (!handler) throw new Error(`no command ${id}`);
    await handler(...args);
    await flush();
  };

  beforeEach(() => {
    mock.commands.clear();
    mock.quickPicks.length = 0;
    mock.notifications.length = 0;
    mock.executed.length = 0;
    mock.pick = undefined;
    mock.answer = undefined;
    state = {
      agents: agents('build', 'plan'),
      moreAgents: 0,
      models: {
        models: [pickModel('a'), pickModel('b')],
        notSetUp: [],
        moreModels: 0,
        moreProviders: 0,
      },
      loaded: true,
    };
    record = { agent: 'build', model: { providerID: 'acme', id: 'a' } };
    messages = [];
    sessions = new Set(['ses_1']);
    chatOf = 'ses_1';
    connected = true;
    switchModel = vi.fn().mockResolvedValue(undefined);
    switchAgent = vi.fn().mockResolvedValue(undefined);
    refresh = vi.fn().mockResolvedValue(undefined);
    reported = [];
    lines = [];
    clock = 1000;
    commands = new ModelAgentCommands({
      store: {
        session: (id: string) => (sessions.has(id) ? (record ?? {}) : undefined),
        messages: () => messages,
      } as never,
      catalog: {
        get state() {
          return state;
        },
        refresh,
      },
      client: () => (connected ? { switchModel, switchAgent } : undefined),
      chats: {
        chatSession: (arg) => (typeof arg === 'string' ? arg : chatOf),
        reportResult: (sessionID, action, outcome) => reported.push({ sessionID, action, outcome }),
      },
      log: {
        debug: (message) => lines.push(`debug ${message}`),
        warn: (message) => lines.push(`warn ${message}`),
      },
      language: () => 'en',
      now: () => clock,
    });
  });

  afterEach(() => {
    commands.dispose();
  });

  it('registers the three commands and removes them on dispose', () => {
    for (const id of [
      COMMANDS.sessionSelectModel,
      COMMANDS.sessionSelectAgent,
      COMMANDS.sessionCycleAgent,
    ]) {
      expect(mock.commands.has(id)).toBe(true);
    }
    commands.dispose();
    expect(mock.commands.size).toBe(0);
  });

  // SPEC-CFG-07 AC-3
  it("refuses all three in a subagent's chat: its parent chose model and agent", async () => {
    record = { agent: 'explore', parentID: 'ses_parent' };
    for (const [id, ...args] of [
      [COMMANDS.sessionSelectModel],
      [COMMANDS.sessionSelectAgent],
      [COMMANDS.sessionSelectAgent, 'ses_1', { agent: 'plan' }],
      [COMMANDS.sessionCycleAgent],
    ] as const) {
      mock.notifications.length = 0;
      await run(id, ...args);
      expect(mock.notifications[0]?.message).toBe(
        'The model and the agent cannot be changed in the chat of a subagent.',
      );
    }
    expect(refresh).not.toHaveBeenCalled();
    expect(mock.quickPicks).toEqual([]);
    expect(switchModel).not.toHaveBeenCalled();
    expect(switchAgent).not.toHaveBeenCalled();
    expect(reported).toEqual([]);
  });

  describe('selectModel', () => {
    it('reads the catalog now, offers the models, and switches to the pick without a variant', async () => {
      mock.pick = (items) => (items as Item[]).find((item) => item.model?.id === 'b');
      await run(COMMANDS.sessionSelectModel);
      expect(refresh).toHaveBeenCalledOnce();
      expect(mock.quickPicks).toHaveLength(1);
      expect(switchModel).toHaveBeenCalledExactlyOnceWith('ses_1', { providerID: 'acme', id: 'b' });
      expect(reported).toEqual([{ sessionID: 'ses_1', action: 'model', outcome: { ok: true } }]);
    });

    it('marks the model the session uses, from the session or from its latest answer', async () => {
      record = {};
      messages = [{ kind: 'assistant', model: { providerID: 'acme', id: 'b' }, agent: 'plan' }];
      await run(COMMANDS.sessionSelectModel);
      const items = mock.quickPicks[0]?.items as Item[];
      expect(items.find((item) => item.model?.id === 'b')?.description).toContain('current');
      expect(items.find((item) => item.model?.id === 'a')?.description).not.toContain('current');
    });

    it('switches nothing when the Quick Pick is dismissed', async () => {
      await run(COMMANDS.sessionSelectModel);
      expect(switchModel).not.toHaveBeenCalled();
      expect(reported).toEqual([]);
    });

    it('opens the login for a provider that is not set up, and switches nothing', async () => {
      state = {
        ...state,
        models: {
          models: [],
          notSetUp: [{ providerID: 'later', name: 'Later' }],
          moreModels: 0,
          moreProviders: 0,
        },
      };
      mock.pick = (items) => (items as Item[]).find((item) => item.login);
      await run(COMMANDS.sessionSelectModel);
      expect(mock.executed).toContainEqual([COMMANDS.login]);
      expect(switchModel).not.toHaveBeenCalled();
    });

    it('says so, and offers the login, when OpenCode lists no model at all (0)', async () => {
      state = { ...state, models: { models: [], notSetUp: [], moreModels: 0, moreProviders: 0 } };
      mock.answer = (_message, items) => items[0];
      await run(COMMANDS.sessionSelectModel);
      expect(mock.quickPicks).toEqual([]);
      expect(mock.notifications[0]?.message).toContain('lists no model');
      expect(mock.executed).toContainEqual([COMMANDS.login]);
    });

    it('works with one model (1)', async () => {
      state = {
        ...state,
        models: { models: [pickModel('only')], notSetUp: [], moreModels: 0, moreProviders: 0 },
      };
      mock.pick = (items) => (items as Item[]).find((item) => item.model);
      await run(COMMANDS.sessionSelectModel);
      expect(switchModel).toHaveBeenCalledExactlyOnceWith('ses_1', {
        providerID: 'acme',
        id: 'only',
      });
    });

    it('says what a very large list leaves out in the title: models and providers counted apart', async () => {
      await run(COMMANDS.sessionSelectModel);
      expect((mock.quickPicks[0]?.options as { title?: string }).title).toBeUndefined();
      state = { ...state, models: { ...state.models, moreModels: 25 } };
      await run(COMMANDS.sessionSelectModel);
      const first = mock.quickPicks[1];
      expect((first?.options as { title?: string }).title).toBe('25 more models are not listed.');
      // No note item: a trailing separator is never drawn, and the filter cannot reach what is cut.
      expect((first?.items as Item[]).every((item) => !item.label.includes('not listed'))).toBe(
        true,
      );
      state = { ...state, models: { ...state.models, moreModels: 0, moreProviders: 3 } };
      await run(COMMANDS.sessionSelectModel);
      expect((mock.quickPicks[2]?.options as { title?: string }).title).toBe(
        '3 more providers that are not set up are not listed.',
      );
      state = { ...state, models: { ...state.models, moreModels: 1, moreProviders: 1 } };
      await run(COMMANDS.sessionSelectModel);
      expect((mock.quickPicks[3]?.options as { title?: string }).title).toBe(
        '1 more model is not listed. 1 more provider that is not set up is not listed.',
      );
    });

    it('reports a failure with the text of OpenCode made plain', async () => {
      mock.pick = (items) => (items as Item[]).find((item) => item.model);
      switchModel.mockRejectedValue(
        new OpenCodeError(400, 'BadRequest', '$(x) [a](command:evil)', undefined),
      );
      await run(COMMANDS.sessionSelectModel);
      const outcome = reported[0]?.outcome;
      expect(outcome?.ok).toBe(false);
      expect(outcome && !outcome.ok ? outcome.error : '').toContain('The model was not switched');
      expect(outcome && !outcome.ok ? outcome.error : '').not.toMatch(PLAIN_ICON);
      expect(outcome && !outcome.ok ? outcome.error : '').not.toContain('[a]');
      expect(lines.join('\n')).not.toContain('evil');
    });

    it('reports "Not connected" and offers nothing while disconnected', async () => {
      connected = false;
      await run(COMMANDS.sessionSelectModel);
      expect(mock.quickPicks).toEqual([]);
      expect(reported[0]?.outcome).toEqual({ ok: false, error: 'Not connected to OpenCode.' });
    });

    it('shows a hint without a chat editor, and ignores a session that does not exist', async () => {
      chatOf = undefined;
      await run(COMMANDS.sessionSelectModel);
      expect(mock.notifications[0]?.message).toContain('Open the chat editor');
      expect(mock.quickPicks).toEqual([]);
      mock.notifications.length = 0;
      await run(COMMANDS.sessionSelectModel, 'ses_unknown');
      expect(mock.notifications).toEqual([]);
      expect(mock.quickPicks).toEqual([]);
    });

    it('opens one Quick Pick at a time', async () => {
      let release: (() => void) | undefined;
      refresh.mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));
      const first = mock.commands.get(COMMANDS.sessionSelectModel)?.();
      await flush();
      await mock.commands.get(COMMANDS.sessionSelectModel)?.();
      release?.();
      await first;
      expect(mock.quickPicks).toHaveLength(1);
    });

    describe('with a model from the list in the chat (#204)', () => {
      it('switches to the model of the list, by provider and ID, without a Quick Pick', async () => {
        await run(COMMANDS.sessionSelectModel, 'ses_1', {
          model: { providerID: 'acme', id: 'b' },
        });
        expect(mock.quickPicks).toEqual([]);
        expect(refresh).not.toHaveBeenCalled();
        expect(switchModel).toHaveBeenCalledExactlyOnceWith('ses_1', {
          providerID: 'acme',
          id: 'b',
        });
        expect(reported).toEqual([{ sessionID: 'ses_1', action: 'model', outcome: { ok: true } }]);
      });

      it('keeps the same model ID of two providers apart (#191)', async () => {
        state = {
          ...state,
          models: {
            ...state.models,
            models: [
              pickModel('same'),
              pickModel('same', { providerID: 'zeta', providerName: 'Zeta' }),
            ],
          },
        };
        await run(COMMANDS.sessionSelectModel, 'ses_1', {
          model: { providerID: 'zeta', id: 'same' },
        });
        expect(switchModel).toHaveBeenCalledExactlyOnceWith('ses_1', {
          providerID: 'zeta',
          id: 'same',
        });
        await run(COMMANDS.sessionSelectModel, 'ses_1', {
          model: { providerID: 'other', id: 'same' },
        });
        expect(switchModel).toHaveBeenCalledOnce();
        expect(reported.at(-1)?.outcome).toEqual({
          ok: false,
          error: '"same" is not a model that can be selected.',
        });
      });

      it('reads the list once for a model it does not have yet, then takes it', async () => {
        refresh.mockImplementation(() => {
          state = { ...state, models: { ...state.models, models: [pickModel('new')] } };
          return Promise.resolve();
        });
        await run(COMMANDS.sessionSelectModel, 'ses_1', {
          model: { providerID: 'acme', id: 'new' },
        });
        expect(refresh).toHaveBeenCalledOnce();
        expect(switchModel).toHaveBeenCalledExactlyOnceWith('ses_1', {
          providerID: 'acme',
          id: 'new',
        });
      });

      it('makes the ID of a model the list does not have plain in the error', async () => {
        await run(COMMANDS.sessionSelectModel, 'ses_1', {
          model: { providerID: 'acme', id: '$(x) [a](command:evil)' },
        });
        const outcome = reported[0]?.outcome;
        const text = outcome && !outcome.ok ? outcome.error : '';
        expect(text).toContain('is not a model that can be selected');
        expect(text).not.toMatch(PLAIN_ICON);
        expect(text).not.toContain('[a]');
        expect(switchModel).not.toHaveBeenCalled();
      });

      it('ignores an argument that is no model: wrong types, empty, too long', async () => {
        for (const model of [
          7,
          null,
          'acme/a',
          {},
          { providerID: 'acme' },
          { providerID: '', id: 'a' },
          { providerID: 'acme', id: 7 },
          { providerID: 'acme', id: 'x'.repeat(MAX_MODEL_ID_LENGTH + 1) },
          { providerID: 'p'.repeat(MAX_MODEL_ID_LENGTH + 1), id: 'a' },
        ]) {
          await run(COMMANDS.sessionSelectModel, 'ses_1', { model });
        }
        expect(switchModel).not.toHaveBeenCalled();
        expect(mock.quickPicks).toEqual([]);
        expect(reported).toEqual([]);
      });

      it('switches nothing while the Quick Pick is open: one choice at a time', async () => {
        let read: () => void = () => undefined;
        refresh.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              read = resolve;
            }),
        );
        const handler = mock.commands.get(COMMANDS.sessionSelectModel);
        const picking = handler?.('ses_1');
        await flush();
        await run(COMMANDS.sessionSelectModel, 'ses_1', {
          model: { providerID: 'acme', id: 'b' },
        });
        expect(switchModel).not.toHaveBeenCalled();
        read();
        await picking;
        await flush();
        // Closed: the next choice of the list switches.
        await run(COMMANDS.sessionSelectModel, 'ses_1', {
          model: { providerID: 'acme', id: 'b' },
        });
        expect(switchModel).toHaveBeenCalledExactlyOnceWith('ses_1', {
          providerID: 'acme',
          id: 'b',
        });
      });

      it('reports "Not connected" while disconnected', async () => {
        connected = false;
        await run(COMMANDS.sessionSelectModel, 'ses_1', {
          model: { providerID: 'acme', id: 'a' },
        });
        expect(reported[0]?.outcome).toEqual({ ok: false, error: 'Not connected to OpenCode.' });
      });
    });
  });

  describe('selectAgent', () => {
    it('offers the agents in a Quick Pick when no agent is given, the current one marked (#204)', async () => {
      state = {
        ...state,
        agents: [{ name: 'build', description: 'Builds' }, { name: 'plan' }],
      };
      mock.pick = (items) => (items as { agent: string }[]).find((item) => item.agent === 'plan');
      await run(COMMANDS.sessionSelectAgent);
      expect(refresh).toHaveBeenCalledOnce();
      const items = mock.quickPicks[0]?.items as (Item & { agent: string })[];
      expect(items).toEqual([
        { label: 'Build', agent: 'build', description: 'current', detail: 'Builds' },
        { label: 'Plan', agent: 'plan' },
      ]);
      expect((mock.quickPicks[0]?.options as { title?: string }).title).toBeUndefined();
      expect(switchAgent).toHaveBeenCalledExactlyOnceWith('ses_1', 'plan');
    });

    it('says so for no agent (0), takes one (1), and counts what a long list leaves out', async () => {
      state = { ...state, agents: [] };
      await run(COMMANDS.sessionSelectAgent);
      expect(mock.quickPicks).toEqual([]);
      expect(mock.notifications[0]?.message).toBe('No agents available.');
      state = { ...state, agents: agents('only') };
      mock.pick = (items) => items[0];
      await run(COMMANDS.sessionSelectAgent);
      expect(switchAgent).toHaveBeenCalledExactlyOnceWith('ses_1', 'only');
      state = {
        ...state,
        agents: agents(...Array.from({ length: 200 }, (_, index) => `a${String(index)}`)),
        moreAgents: 12,
      };
      mock.pick = undefined;
      await run(COMMANDS.sessionSelectAgent);
      expect(mock.quickPicks[1]?.items).toHaveLength(200);
      expect((mock.quickPicks[1]?.options as { title?: string }).title).toBe(
        '12 more agents are not listed.',
      );
    });

    it('makes the names and descriptions of OpenCode plain in the Quick Pick', async () => {
      state = {
        ...state,
        agents: [{ name: '$(x)evil', description: '[a](command:evil) $(y)' }],
      };
      await run(COMMANDS.sessionSelectAgent);
      const items = mock.quickPicks[0]?.items as Item[];
      const all = items.flatMap((item) => [item.label, item.detail ?? '']).join('\n');
      expect(all).not.toMatch(PLAIN_ICON);
      expect(all).not.toContain('[a]');
    });

    it('reports "Not connected" and offers nothing while disconnected', async () => {
      connected = false;
      await run(COMMANDS.sessionSelectAgent);
      expect(mock.quickPicks).toEqual([]);
      expect(reported[0]?.outcome).toEqual({ ok: false, error: 'Not connected to OpenCode.' });
    });

    it('switches to an agent of the list', async () => {
      await run(COMMANDS.sessionSelectAgent, 'ses_1', { agent: 'plan' });
      expect(switchAgent).toHaveBeenCalledExactlyOnceWith('ses_1', 'plan');
      expect(reported).toEqual([{ sessionID: 'ses_1', action: 'agent', outcome: { ok: true } }]);
    });

    it('does not send an agent the list does not have (P8: OpenCode checks nothing), after one read', async () => {
      await run(COMMANDS.sessionSelectAgent, 'ses_1', { agent: 'ghost' });
      expect(switchAgent).not.toHaveBeenCalled();
      expect(refresh).toHaveBeenCalledOnce();
      expect(reported[0]?.outcome).toEqual({
        ok: false,
        error: '"ghost" is not an agent that can be selected.',
      });
    });

    it('takes an agent that the list got in the meantime', async () => {
      refresh.mockImplementation(() => {
        state = { ...state, agents: agents('build', 'plan', 'new') };
        return Promise.resolve();
      });
      await run(COMMANDS.sessionSelectAgent, 'ses_1', { agent: 'new' });
      expect(switchAgent).toHaveBeenCalledExactlyOnceWith('ses_1', 'new');
    });

    it('ignores an argument that is no agent name: wrong type, empty, 10000 characters', async () => {
      for (const agent of [7, '', 'x'.repeat(MAX_AGENT_NAME_LENGTH + 1), null, {}]) {
        await run(COMMANDS.sessionSelectAgent, 'ses_1', { agent });
      }
      expect(switchAgent).not.toHaveBeenCalled();
      expect(reported).toEqual([]);
    });

    it('turns what OpenCode answers to text without a link or an icon', async () => {
      switchAgent.mockRejectedValue(
        new OpenCodeError(404, 'NotFound', '$(x) [a](command:evil)', undefined),
      );
      await run(COMMANDS.sessionSelectAgent, 'ses_1', { agent: 'plan' });
      const outcome = reported[0]?.outcome;
      const text = outcome && !outcome.ok ? outcome.error : '';
      expect(text).toContain('The agent was not switched');
      expect(text).not.toMatch(PLAIN_ICON);
      expect(text).not.toContain('[a]');
    });

    it('reports "Not connected" for a given agent while disconnected', async () => {
      connected = false;
      await run(COMMANDS.sessionSelectAgent, 'ses_1', { agent: 'plan' });
      expect(reported[0]?.outcome).toEqual({ ok: false, error: 'Not connected to OpenCode.' });
    });
  });

  describe('cycleAgent', () => {
    it('switches from Build to Plan, and from Plan to Build', async () => {
      await run(COMMANDS.sessionCycleAgent);
      expect(switchAgent).toHaveBeenLastCalledWith('ses_1', 'plan');
      record = { agent: 'plan' };
      clock += 10_000;
      await run(COMMANDS.sessionCycleAgent);
      expect(switchAgent).toHaveBeenLastCalledWith('ses_1', 'build');
    });

    it('goes on from the first press when the event has not arrived (two quick presses)', async () => {
      state = { ...state, agents: agents('a', 'b', 'c') };
      record = { agent: 'a' };
      await run(COMMANDS.sessionCycleAgent);
      clock += 500;
      await run(COMMANDS.sessionCycleAgent);
      expect(switchAgent.mock.calls.map((call) => call[1])).toEqual(['b', 'c']);
    });

    it('serializes presses that are not awaited between them: b, then c, in order', async () => {
      state = { ...state, agents: agents('a', 'b', 'c') };
      record = { agent: 'a' };
      const press = mock.commands.get(COMMANDS.sessionCycleAgent);
      if (!press) throw new Error('no command');
      // A switch that takes a moment: the second press would see the same agent without the queue.
      const gates: (() => void)[] = [];
      switchAgent.mockImplementation(() => new Promise<void>((resolve) => gates.push(resolve)));
      const first = press();
      const second = press();
      await flush();
      expect(switchAgent.mock.calls.map((call) => call[1])).toEqual(['b']);
      gates[0]?.();
      await flush();
      expect(switchAgent.mock.calls.map((call) => call[1])).toEqual(['b', 'c']);
      gates[1]?.();
      await Promise.all([first, second]);
      expect(reported.map((one) => one.outcome)).toEqual([{ ok: true }, { ok: true }]);
    });

    it('goes on with the next press after a press that failed', async () => {
      state = { ...state, agents: agents('a', 'b', 'c') };
      record = { agent: 'a' };
      switchAgent.mockRejectedValueOnce(new Error('boom'));
      const press = mock.commands.get(COMMANDS.sessionCycleAgent);
      if (!press) throw new Error('no command');
      const both = [press(), press()];
      await flush();
      await Promise.all(both);
      expect(switchAgent.mock.calls.map((call) => call[1])).toEqual(['b', 'b']);
    });

    it('goes back to the store once it shows the switch, or after 3 s', async () => {
      state = { ...state, agents: agents('a', 'b', 'c') };
      record = { agent: 'a' };
      await run(COMMANDS.sessionCycleAgent);
      record = { agent: 'b' };
      await run(COMMANDS.sessionCycleAgent);
      expect(switchAgent.mock.calls.map((call) => call[1])).toEqual(['b', 'c']);
      record = { agent: 'c' };
      clock += 4000;
      await run(COMMANDS.sessionCycleAgent);
      expect(switchAgent.mock.calls.at(-1)?.[1]).toBe('a');
    });

    it('takes the first agent as the current one when the session shows none', async () => {
      record = {};
      await run(COMMANDS.sessionCycleAgent);
      expect(switchAgent).toHaveBeenCalledExactlyOnceWith('ses_1', 'plan');
    });

    it('says there is no other agent for one agent (1) and for none (0)', async () => {
      state = { ...state, agents: agents('build') };
      await run(COMMANDS.sessionCycleAgent);
      expect(mock.notifications.at(-1)?.message).toBe('There is no other agent to switch to.');
      state = { ...state, agents: [] };
      await run(COMMANDS.sessionCycleAgent);
      expect(refresh).toHaveBeenCalled();
      expect(switchAgent).not.toHaveBeenCalled();
    });

    it('cycles through 200 agents and wraps', async () => {
      const many = Array.from({ length: 200 }, (_, index) => `a${String(index)}`);
      state = { ...state, agents: agents(...many) };
      record = { agent: 'a199' };
      await run(COMMANDS.sessionCycleAgent);
      expect(switchAgent).toHaveBeenLastCalledWith('ses_1', 'a0');
    });

    it('reports "Not connected" while disconnected,', async () => {
      connected = false;
      await run(COMMANDS.sessionCycleAgent);
      expect(reported[0]?.outcome).toEqual({ ok: false, error: 'Not connected to OpenCode.' });
      expect(switchAgent).not.toHaveBeenCalled();
    });

    it('logs the session ID and nothing of the agent', async () => {
      await run(COMMANDS.sessionCycleAgent);
      expect(lines.join('\n')).toContain('ses_1');
      expect(lines.join('\n')).not.toContain('plan');
    });
  });
});

describe('viewModels (SPEC-CFG-07, #218): the entries of the list in the page, filtered by the host', () => {
  const empty: PickModels = { models: [], notSetUp: [], moreModels: 0, moreProviders: 0 };
  const many = (count: number): PickModel[] =>
    Array.from({ length: count }, (_, index) => pickModel(`m${String(index)}`));

  it('0 models: nothing, matched 0, with no filter and with one', () => {
    for (const filter of [undefined, '', 'x']) {
      expect(viewModels(empty, undefined, 'en', filter)).toEqual({
        models: [],
        notSetUp: [],
        matched: 0,
        moreModels: 0,
      });
    }
  });

  it('1 model: its provider, name, ID and the facts; `matched` is always there, also for no filter', () => {
    const one = { ...empty, models: [pickModel('a', { context: 128_000 })] };
    expect(viewModels(one, { providerID: 'acme', id: 'a' }, 'en')).toEqual({
      models: [
        {
          providerID: 'acme',
          id: 'a',
          name: 'Model a',
          provider: 'Acme',
          detail: '128K context',
        },
      ],
      notSetUp: [],
      matched: 1,
      moreModels: 0,
      current: { providerID: 'acme', id: 'a' },
    });
    expect(viewModels(one, undefined, 'en', 'acme').matched).toBe(1);
    expect(viewModels(one, undefined, 'en', 'nothing').matched).toBe(0);
  });

  it('filters by name, provider and ID: every word, any case; the logins by name and ID', () => {
    const picks: PickModels = {
      ...empty,
      models: [
        pickModel('a'),
        pickModel('claude-x', { providerID: 'zeta', providerName: 'Zeta', name: 'Claude X' }),
      ],
      notSetUp: [
        { providerID: 'mistral', name: 'Mistral AI' },
        { providerID: 'later', name: 'Later' },
      ],
    };
    const ids = (filter: string) =>
      viewModels(picks, undefined, 'en', filter).models.map((model) => model.id);
    expect(ids('ZETA')).toEqual(['claude-x']);
    expect(ids('claude zeta')).toEqual(['claude-x']);
    expect(ids('claude acme')).toEqual([]);
    expect(ids('model')).toEqual(['a']);
    const login = (filter: string) =>
      viewModels(picks, undefined, 'en', filter).notSetUp.map((each) => each.providerID);
    expect(login('')).toEqual(['mistral', 'later']);
    expect(login('mistral ai')).toEqual(['mistral']);
    expect(login('LATER')).toEqual(['later']);
    expect(login('zeta')).toEqual([]);
  });

  it('500 models: all; 501 and 20,000: the first 500, in the catalog order, with how many match', () => {
    for (const [count, sent] of [
      [100, 100],
      [500, 500],
      [501, 500],
      [20_000, 500],
    ] as const) {
      const answer = viewModels({ ...empty, models: many(count) }, undefined, 'en');
      expect(answer.models, String(count)).toHaveLength(sent);
      expect(answer.matched, String(count)).toBe(count);
      expect(answer.models[0]?.id).toBe('m0');
      expect(answer.models.at(-1)?.id).toBe(`m${String(sent - 1)}`);
    }
    // A filter that matches only the last of 20,000 finds it past the first 500.
    const last = viewModels({ ...empty, models: many(20_000) }, undefined, 'en', 'm19999');
    expect(last.models.map((model) => model.id)).toEqual(['m19999']);
    expect(last.matched).toBe(1);
  });

  it('passes what the host left out of the catalog on, and the current model only with an ID', () => {
    const picks = { ...empty, models: [pickModel('a')], moreModels: 9, moreProviders: 3 };
    const answer = viewModels(picks, { providerID: 'acme', id: '' }, 'en');
    expect(answer.moreModels).toBe(9);
    expect(answer.moreProviders).toBe(3);
    expect(answer).not.toHaveProperty('current');
    expect(viewModels(empty, undefined, 'en')).not.toHaveProperty('moreProviders');
  });
});
