// SPEC-CFG-07: what the model and agent pickers offer. The filters (P8: OpenCode checks nothing, so
// the client does), the label of the model, the next agent, and the catalog that reads the lists on
// connect and on every catalog event: 0, 1, n and very large (500 models, 200 agents, long names).
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { ApiClient, Catalog } from '../../src/api/client';
import type { ConnectionStatus } from '../../src/api/connection';
import { OpenCodeError } from '../../src/api/errors';
import type { Json } from '../../src/api/json';
import {
  agentsOf,
  cut,
  MAX_AGENTS,
  MAX_MODELS,
  MAX_NAME_LENGTH,
  MAX_PROVIDERS,
  modelLabel,
  modelsOf,
  nextAgent,
  PICKER_DEBOUNCE_MS,
  PickerCatalog,
  providerLabel,
  TEXT_LENGTH,
  type PickAgent,
  subagentsOf,
} from '../../src/api/pickers';
import { RETRY_DELAYS_MS } from '../../src/api/providers';
import { MAX_AGENT_NAME_LENGTH } from '../../src/chat/protocol';
import { SessionStore } from '../../src/store/store';

const agent = (id: string, extra: Json = {}): Json => ({
  id,
  mode: 'primary',
  hidden: false,
  ...extra,
});

describe('agentsOf (SPEC-CFG-07): the agents the picker offers', () => {
  it('keeps the primary and the all agents that are not hidden, in the order OpenCode lists them', () => {
    const { agents, more } = agentsOf([
      agent('build', { description: 'The default agent' }),
      agent('plan'),
      agent('general', { mode: 'subagent' }),
      agent('explore', { mode: 'subagent' }),
      agent('both', { mode: 'all', description: 'Either' }),
      agent('hid', { hidden: true }),
      agent('compaction', { hidden: true }),
      agent('title', { hidden: true }),
      agent('summary', { hidden: true }),
    ]);
    expect(agents).toEqual([
      { name: 'build', description: 'The default agent' },
      { name: 'plan' },
      { name: 'both', description: 'Either' },
    ]);
    expect(more).toBe(0);
  });

  it('is empty for no agents (the catalog has not loaded) and for agents of no mode', () => {
    expect(agentsOf([])).toEqual({ agents: [], more: 0 });
    expect(agentsOf([{ id: 'x' }, { id: 'y', mode: 'unheard-of' }]).agents).toEqual([]);
  });

  it('SPEC-CFG-07 AC-1: carries the model an agent has in the config, none without one or without an ID (#468)', () => {
    const model = { providerID: 'p', id: 'm', variant: 'high' };
    const { agents } = agentsOf([
      agent('plan', { model }),
      agent('build'),
      agent('empty', { model: { providerID: 'p', id: '' } }),
      agent('junk', { model: 'p/m' }),
      agent('long', { model: { providerID: 'p', id: 'x'.repeat(200) } }),
    ]);
    expect(agents).toEqual([
      { name: 'plan', model },
      { name: 'build' },
      { name: 'empty' },
      { name: 'junk' },
      { name: 'long', model: { providerID: 'p', id: 'x'.repeat(200) } },
    ]);
  });

  it('lists one agent', () => {
    expect(agentsOf([agent('build')]).agents).toEqual([{ name: 'build' }]);
  });

  it('skips an agent without a usable name, a name that is too long and a name twice', () => {
    const { agents } = agentsOf([
      agent(''),
      { mode: 'primary' },
      agent('x'.repeat(MAX_NAME_LENGTH + 1)),
      agent('x'.repeat(MAX_NAME_LENGTH)),
      agent('twice'),
      agent('twice', { description: 'again' }),
    ]);
    expect(agents.map((one) => one.name)).toEqual(['x'.repeat(MAX_NAME_LENGTH), 'twice']);
    expect(agents[1]).toEqual({ name: 'twice' });
  });

  it('keeps a name of 200 characters as it is, and cuts a very long description', () => {
    const { agents } = agentsOf([
      agent('n'.repeat(200), { description: `  ${'d'.repeat(10_000)} ` }),
    ]);
    expect(agents[0]?.name).toBe('n'.repeat(200));
    expect([...(agents[0]?.description ?? '')]).toHaveLength(300);
    expect(agents[0]?.description?.endsWith('…')).toBe(true);
  });

  it('lists at most MAX_AGENTS and counts the rest', () => {
    const many = Array.from({ length: 1000 }, (_, index) => agent(`agent-${String(index)}`));
    const { agents, more } = agentsOf(many);
    expect(agents).toHaveLength(MAX_AGENTS);
    expect(more).toBe(800);
    expect(agents[0]?.name).toBe('agent-0');
  });

  it('agrees with the protocol on the longest name', () => {
    expect(MAX_AGENT_NAME_LENGTH).toBe(MAX_NAME_LENGTH);
  });
});

const ACME = { id: 'acme', name: 'Acme', activation: 'enabled' };
const SETUP = { id: 'later', name: 'Later', activation: 'auto' };
const model = (id: string, extra: Json = {}): Json => ({
  id,
  modelID: id,
  providerID: 'acme',
  name: `Model ${id}`,
  enabled: true,
  limit: { context: 128_000, output: 4096 },
  cost: [{ input: 3, output: 15, cache: { read: 0, write: 0 } }],
  ...extra,
});
const catalog = (extra: Partial<Catalog> = {}): Catalog => ({
  models: [model('a')],
  providers: [ACME, SETUP],
  integrations: [],
  ...extra,
});

describe('modelsOf (SPEC-CFG-07, SPEC-CFG-09): the models the picker offers', () => {
  it('offers the usable models with their provider, context limit and price', () => {
    expect(modelsOf(catalog())).toEqual({
      models: [
        {
          providerID: 'acme',
          id: 'a',
          name: 'Model a',
          providerName: 'Acme',
          context: 128_000,
          price: { input: 3, output: 15 },
        },
      ],
      notSetUp: [],
      moreModels: 0,
      moreProviders: 0,
    });
  });

  it('is empty when the catalog is', () => {
    expect(modelsOf({ models: [], providers: [], integrations: [] })).toEqual({
      models: [],
      notSetUp: [],
      moreModels: 0,
      moreProviders: 0,
    });
  });

  it('names a provider by its ID when its name is empty, blank or missing (issue 204)', () => {
    const picks = modelsOf(
      catalog({
        models: [
          model('e', { providerID: 'empty' }),
          model('b', { providerID: 'blank' }),
          model('n', { providerID: 'nameless' }),
          model('l', { providerID: 'later-empty' }),
        ],
        providers: [
          { id: 'empty', name: '', activation: 'enabled' },
          { id: 'blank', name: '   ', activation: 'enabled' },
          { id: 'nameless', activation: 'enabled' },
          { id: 'later-empty', name: '', activation: 'auto' },
        ],
      }),
    );
    expect(picks.models.map((one) => `${one.providerID}=${one.providerName}`)).toEqual([
      'blank=blank',
      'empty=empty',
      'nameless=nameless',
    ]);
    expect(picks.notSetUp).toEqual([{ providerID: 'later-empty', name: 'later-empty' }]);
  });

  it('sorts by provider name, then model name, and groups a provider together', () => {
    const { models } = modelsOf(
      catalog({
        models: [
          model('z', { providerID: 'zeta', name: 'Alpha' }),
          model('b', { name: 'Beta' }),
          model('a', { name: 'alpha' }),
          model('10', { name: 'Model 10' }),
          model('2', { name: 'Model 2' }),
        ],
        providers: [ACME, { id: 'zeta', name: 'Zeta', activation: 'enabled' }],
      }),
    );
    expect(models.map((one) => `${one.providerName}/${one.name}`)).toEqual([
      'Acme/alpha',
      'Acme/Beta',
      'Acme/Model 2',
      'Acme/Model 10',
      'Zeta/Alpha',
    ]);
  });

  it('leaves out models that are disabled and lists the providers that are not set up apart, once each', () => {
    const picks = modelsOf(
      catalog({
        models: [
          model('a'),
          model('off', { enabled: false }),
          model('l1', { providerID: 'later' }),
          model('l2', { providerID: 'later' }),
          model('off2', { providerID: 'later', enabled: false }),
        ],
      }),
    );
    expect(picks.models.map((one) => one.id)).toEqual(['a']);
    expect(picks.notSetUp).toEqual([{ providerID: 'later', name: 'Later' }]);
  });

  it('counts a login as set up, and the free provider', () => {
    const picks = modelsOf({
      models: [
        model('m', { providerID: 'keyed' }),
        model('f', { providerID: 'opencode' }),
        model('n', { providerID: 'none' }),
      ],
      providers: [
        { id: 'keyed', name: 'Keyed', activation: 'auto' },
        { id: 'opencode', name: 'OpenCode', activation: 'auto' },
        { id: 'none', name: 'None', activation: 'auto' },
      ],
      integrations: [{ id: 'keyed', connections: [{ type: 'env', name: 'KEY' }] }],
    });
    expect(picks.models.map((one) => one.id).sort()).toEqual(['f', 'm']);
    expect(picks.notSetUp.map((one) => one.providerID)).toEqual(['none']);
  });

  it('falls back to the ID without a name, and to the provider ID without a provider record', () => {
    const picks = modelsOf({
      models: [{ id: 'bare', providerID: 'opencode' }],
      providers: [],
      integrations: [],
    });
    expect(picks.models).toEqual([
      { providerID: 'opencode', id: 'bare', name: 'bare', providerName: 'opencode' },
    ]);
  });

  it('takes the price without a context tier, else the first, and none without both numbers', () => {
    const tiered = model('t', {
      cost: [
        { tier: { type: 'context', size: 200_000 }, input: 6, output: 30 },
        { input: 3, output: 15 },
      ],
    });
    const tiersOnly = model('o', {
      cost: [{ tier: { type: 'context', size: 200_000 }, input: 6, output: 30 }],
    });
    const free = model('f', { cost: [{ input: 0, output: 0 }] });
    const unknown = model('u', { cost: [], limit: {} });
    const byId = new Map(
      modelsOf(catalog({ models: [tiered, tiersOnly, free, unknown] })).models.map((one) => [
        one.id,
        one,
      ]),
    );
    expect(byId.get('t')?.price).toEqual({ input: 3, output: 15 });
    expect(byId.get('o')?.price).toEqual({ input: 6, output: 30 });
    expect(byId.get('f')?.price).toEqual({ input: 0, output: 0 });
    expect(byId.get('u')).not.toHaveProperty('price');
    expect(byId.get('u')).not.toHaveProperty('context');
  });

  it('skips a model without an ID or provider, or with one that is too long', () => {
    const picks = modelsOf(
      catalog({
        models: [
          { providerID: 'acme', name: 'no id' },
          { id: 'x' },
          model('y'.repeat(MAX_NAME_LENGTH + 1)),
          model('ok'),
        ],
      }),
    );
    expect(picks.models.map((one) => one.id)).toEqual(['ok']);
  });

  it('cuts a model name of 10000 characters, keeps one of 200', () => {
    const { models } = modelsOf(
      catalog({
        models: [
          model('long', { name: 'n'.repeat(10_000) }),
          model('mid', { name: 'm'.repeat(200) }),
        ],
      }),
    );
    const byId = new Map(models.map((one) => [one.id, one.name]));
    expect([...(byId.get('long') ?? '')]).toHaveLength(200);
    expect(byId.get('long')?.endsWith('…')).toBe(true);
    expect(byId.get('mid')).toBe('m'.repeat(200));
  });

  it('lists 500 models and 10 000 in full, and cuts a list beyond MAX_MODELS (20 000), counting what it leaves out', () => {
    const five = Array.from({ length: 500 }, (_, index) => model(`m${String(index)}`));
    expect(modelsOf(catalog({ models: five })).models).toHaveLength(500);
    const many = Array.from({ length: 10_000 }, (_, index) => model(`m${String(index)}`));
    expect(modelsOf(catalog({ models: many })).models).toHaveLength(10_000);
    const huge = Array.from({ length: MAX_MODELS + 25 }, (_, index) => model(`m${String(index)}`));
    const picks = modelsOf(catalog({ models: huge }));
    expect(picks.models).toHaveLength(MAX_MODELS);
    expect(picks.moreModels).toBe(25);
    expect(picks.moreProviders).toBe(0);
  });

  it('cuts the providers that are not set up at MAX_PROVIDERS', () => {
    const providers = Array.from({ length: MAX_PROVIDERS + 5 }, (_, index) => ({
      id: `p${String(index)}`,
      name: `P ${String(index).padStart(3, '0')}`,
      activation: 'auto',
    }));
    const picks = modelsOf({
      models: providers.map((provider) => model('m', { providerID: provider.id })),
      providers,
      integrations: [],
    });
    expect(picks.models).toEqual([]);
    expect(picks.notSetUp).toHaveLength(MAX_PROVIDERS);
    expect(picks.moreProviders).toBe(5);
    expect(picks.moreModels).toBe(0);
  });
});

describe('providerLabel (SPEC-CFG-07, issue 202)', () => {
  const models = modelsOf(catalog({ models: [model('a', { name: 'Model A' })] })).models;

  it('is undefined for no model, a model the catalog does not list, and no catalog (0)', () => {
    expect(providerLabel(undefined, models)).toBeUndefined();
    expect(providerLabel({ id: '', providerID: 'acme' }, models)).toBeUndefined();
    expect(providerLabel({ id: 'unknown', providerID: 'acme' }, models)).toBeUndefined();
    expect(providerLabel({ id: 'a', providerID: 'other' }, models)).toBeUndefined();
    expect(providerLabel({ id: 'a', providerID: 'acme' }, [])).toBeUndefined();
  });

  it('is the name of the provider of the model (1), whatever the variant, and cut when very long', () => {
    const known = { id: 'a', providerID: 'acme' };
    expect(providerLabel(known, models)).toBe(models[0]?.providerName);
    expect(providerLabel({ ...known, variant: 'high' }, models)).toBe(models[0]?.providerName);
    const long = [{ ...(models[0] as (typeof models)[number]), providerName: 'P'.repeat(500) }];
    expect([...(providerLabel(known, long) ?? '')]).toHaveLength(TEXT_LENGTH);
    // Many models of other providers do not matter.
    const many = Array.from({ length: 1000 }, (_, index) => ({
      ...(models[0] as (typeof models)[number]),
      id: `m${String(index)}`,
      providerName: `Provider ${String(index)}`,
    }));
    expect(providerLabel({ id: 'm999', providerID: 'acme' }, many)).toBe('Provider 999');
  });
});

describe('modelLabel (SPEC-CFG-07 decision 1a.3)', () => {
  const models = modelsOf(catalog({ models: [model('a', { name: 'Model A' })] })).models;

  it('is undefined for no model', () => {
    expect(modelLabel(undefined, models)).toBeUndefined();
    expect(modelLabel({ id: '', providerID: 'acme' }, models)).toBeUndefined();
  });

  it('is the name of the catalog, else the ID', () => {
    expect(modelLabel({ id: 'a', providerID: 'acme' }, models)).toBe('Model A');
    expect(modelLabel({ id: 'a', providerID: 'other' }, models)).toBe('a');
    expect(modelLabel({ id: 'unknown', providerID: 'acme' }, [])).toBe('unknown');
  });

  it('shows a variant in brackets and hides `default`, which a switch without one leaves (P8)', () => {
    expect(modelLabel({ id: 'a', providerID: 'acme', variant: 'high' }, models)).toBe(
      'Model A (high)',
    );
    expect(modelLabel({ id: 'a', providerID: 'acme', variant: 'default' }, models)).toBe('Model A');
    expect(modelLabel({ id: 'a', providerID: 'acme', variant: '' }, models)).toBe('Model A');
  });

  it('cuts an ID and a variant of very many characters', () => {
    const label = modelLabel(
      { id: 'i'.repeat(5000), providerID: 'x', variant: 'v'.repeat(5000) },
      [],
    );
    expect([...(label ?? '')].length).toBeLessThanOrEqual(200 + 200 + 3);
  });
});

describe('nextAgent (SPEC-CFG-07 decision 1a.2)', () => {
  const list = (...names: string[]): PickAgent[] => names.map((name) => ({ name }));

  it('is undefined for no agent, and for one that is the current one', () => {
    expect(nextAgent([], 'build')).toBeUndefined();
    expect(nextAgent(list('build'), 'build')).toBeUndefined();
  });

  it('cycles Build and Plan', () => {
    expect(nextAgent(list('build', 'plan'), 'build')).toBe('plan');
    expect(nextAgent(list('build', 'plan'), 'plan')).toBe('build');
  });

  it('wraps round a list of many, and starts at the first one when the current is not in it', () => {
    const many = list(...Array.from({ length: 20 }, (_, index) => `a${String(index)}`));
    expect(nextAgent(many, 'a18')).toBe('a19');
    expect(nextAgent(many, 'a19')).toBe('a0');
    expect(nextAgent(many, 'elsewhere')).toBe('a0');
    expect(nextAgent(many, undefined)).toBe('a0');
  });

  it('goes on from a single agent that is not the current one', () => {
    expect(nextAgent(list('build'), 'hidden-one')).toBe('build');
  });
});

describe('cut', () => {
  it('keeps a short text, cuts a long one with "…" and splits no surrogate pair', () => {
    expect(cut('abc', 3)).toBe('abc');
    expect(cut('abcd', 3)).toBe('ab…');
    expect(cut('😀😀😀😀', 3)).toBe('😀😀…');
  });
});

class FakeConnection {
  status: ConnectionStatus = { state: 'disconnected' };
  client: ApiClient | undefined;
  private readonly listeners = new Set<(status: ConnectionStatus) => void>();
  readonly catalog: Mock<(directory: string, signal?: AbortSignal) => Promise<Catalog>> = vi.fn();
  readonly agents: Mock<(directory: string, signal?: AbortSignal) => Promise<Json[]>> = vi.fn();

  constructor() {
    this.client = { catalog: this.catalog, agents: this.agents } as unknown as ApiClient;
  }

  onDidChangeState(listener: (status: ConnectionStatus) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  set(status: ConnectionStatus): void {
    this.status = status;
    for (const listener of [...this.listeners]) listener(status);
  }
}

describe('PickerCatalog (SPEC-CFG-07)', () => {
  let connection: FakeConnection;
  let store: SessionStore;
  let warnings: string[];
  let pickers: PickerCatalog;
  let changes: number;

  beforeEach(() => {
    vi.useFakeTimers();
    connection = new FakeConnection();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    warnings = [];
    pickers = new PickerCatalog({
      connection,
      store,
      directory: () => '/work/api',
      log: { debug: () => undefined, warn: (message) => warnings.push(message) },
    });
    changes = 0;
    pickers.onDidChange(() => changes++);
  });

  afterEach(() => {
    pickers.dispose();
    vi.useRealTimers();
  });

  const connect = async () => {
    connection.set({ state: 'connected', version: '2.4.2' });
    await vi.advanceTimersByTimeAsync(0);
  };
  const loaded = () => {
    connection.catalog.mockResolvedValue(catalog());
    connection.agents.mockResolvedValue([agent('build'), agent('plan')]);
  };

  it('reads nothing until the connection is up, and offers nothing', () => {
    expect(pickers.state.loaded).toBe(false);
    expect(pickers.state.agents).toEqual([]);
    expect(connection.catalog).not.toHaveBeenCalled();
  });

  it('reads the models and the agents of the session root folder on connect', async () => {
    loaded();
    await connect();
    expect(connection.catalog).toHaveBeenCalledExactlyOnceWith(
      '/work/api',
      expect.any(AbortSignal),
    );
    expect(connection.agents).toHaveBeenCalledExactlyOnceWith('/work/api', expect.any(AbortSignal));
    expect(pickers.state.loaded).toBe(true);
    expect(pickers.state.agents.map((one) => one.name)).toEqual(['build', 'plan']);
    expect(pickers.state.models.models.map((one) => one.id)).toEqual(['a']);
    expect(changes).toBe(1);
  });

  it('reads again after 1, 2 and 4 s while a list is empty (the catalog loads lazily), and then stops', async () => {
    connection.catalog.mockResolvedValue({ models: [], providers: [], integrations: [] });
    connection.agents.mockResolvedValue([]);
    await connect();
    for (const delay of RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
    expect(connection.catalog).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.catalog).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length);
    expect(pickers.state.loaded).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops reading once both lists are there', async () => {
    connection.catalog.mockResolvedValueOnce({ models: [], providers: [], integrations: [] });
    connection.agents.mockResolvedValueOnce([]);
    loaded();
    await connect();
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
    expect(pickers.state.agents).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.catalog).toHaveBeenCalledTimes(2);
  });

  it('reads again once per burst of catalog events: agent, model, provider, credential', async () => {
    loaded();
    await connect();
    connection.agents.mockResolvedValue([agent('build'), agent('plan'), agent('review')]);
    for (const type of [
      'agent.updated',
      'model.updated',
      'provider.updated',
      'credential.updated',
    ]) {
      store.applyEvent({ type, data: {}, raw: {} });
    }
    await vi.advanceTimersByTimeAsync(PICKER_DEBOUNCE_MS);
    expect(connection.agents).toHaveBeenCalledTimes(2);
    expect(pickers.state.agents.map((one) => one.name)).toEqual(['build', 'plan', 'review']);
    expect(changes).toBe(2);
  });

  it('tells its listeners only when the lists changed', async () => {
    loaded();
    await connect();
    store.applyEvent({ type: 'agent.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(PICKER_DEBOUNCE_MS);
    expect(connection.agents).toHaveBeenCalledTimes(2);
    expect(changes).toBe(1);
  });

  it('keeps what it has when a read fails, and logs the error type only', async () => {
    loaded();
    await connect();
    connection.agents.mockRejectedValue(
      new OpenCodeError(500, 'Boom', 'Boom: /secret/path', undefined),
    );
    store.applyEvent({ type: 'agent.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(PICKER_DEBOUNCE_MS);
    expect(pickers.state.agents).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('secret');
  });

  it('marks the lists as not loaded when the connection drops, and reads again when it is back', async () => {
    loaded();
    await connect();
    connection.set({ state: 'disconnected' });
    expect(pickers.state.loaded).toBe(false);
    expect(pickers.state.agents).toHaveLength(2);
    await connect();
    expect(pickers.state.loaded).toBe(true);
    expect(connection.catalog).toHaveBeenCalledTimes(2);
  });

  it('refresh reads now, once, and resolves when it is done; not while disconnected', async () => {
    loaded();
    await pickers.refresh();
    expect(connection.catalog).not.toHaveBeenCalled();
    await connect();
    connection.agents.mockResolvedValue([agent('only')]);
    let done = false;
    void pickers.refresh().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    expect(pickers.state.agents.map((one) => one.name)).toEqual(['only']);
  });

  it('refresh does not re-read an empty answer after a wait', async () => {
    await connect();
    connection.catalog.mockResolvedValue({ models: [], providers: [], integrations: [] });
    connection.agents.mockResolvedValue([]);
    connection.catalog.mockClear();
    await pickers.refresh();
    expect(connection.catalog).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('refresh (#190): joins what is in flight and keeps the re-reads', () => {
    const empty = { models: [], providers: [], integrations: [] };
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const names = () => pickers.state.agents.map((one) => one.name);

    it('during the re-reads: reads once more, and the 1, 2 and 4 s re-reads go on', async () => {
      connection.catalog.mockResolvedValue(empty);
      connection.agents.mockResolvedValue([]);
      await connect();
      await vi.advanceTimersByTimeAsync(500);
      await pickers.refresh();
      expect(connection.catalog).toHaveBeenCalledTimes(2);
      for (const delay of RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
      // First read, the refresh, and the three re-reads: the refresh cancelled none of them.
      expect(connection.catalog).toHaveBeenCalledTimes(2 + RETRY_DELAYS_MS.length);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connection.catalog).toHaveBeenCalledTimes(2 + RETRY_DELAYS_MS.length);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('during the re-reads: lists that the refresh found stop them', async () => {
      connection.catalog.mockResolvedValueOnce(empty);
      connection.agents.mockResolvedValueOnce([]);
      await connect();
      loaded();
      await pickers.refresh();
      expect(names()).toEqual(['build', 'plan']);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connection.catalog).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('right after connecting: the first read is still going, the refresh waits for a newer one', async () => {
      const first = deferred<Catalog>();
      connection.catalog.mockReturnValueOnce(first.promise);
      connection.agents.mockResolvedValueOnce([]);
      await connect();
      loaded();
      let done = false;
      void pickers.refresh().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      expect(connection.catalog).toHaveBeenCalledTimes(1);
      first.resolve(empty);
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true);
      expect(connection.catalog).toHaveBeenCalledTimes(2);
      expect(names()).toEqual(['build', 'plan']);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connection.catalog).toHaveBeenCalledTimes(2);
    });

    it('two overlapping calls: both resolve with the newest data', async () => {
      loaded();
      await connect();
      const old = deferred<Catalog>();
      connection.catalog.mockReturnValueOnce(old.promise);
      connection.agents.mockResolvedValueOnce([agent('old')]);
      const results: string[] = [];
      void pickers.refresh().then(() => results.push(`first ${names().join()}`));
      await vi.advanceTimersByTimeAsync(0);
      connection.agents.mockResolvedValue([agent('new')]);
      void pickers.refresh().then(() => results.push(`second ${names().join()}`));
      await vi.advanceTimersByTimeAsync(0);
      expect(results).toEqual([]);
      old.resolve(catalog());
      await vi.advanceTimersByTimeAsync(0);
      expect(results.sort()).toEqual(['first new', 'second new']);
      expect(connection.catalog).toHaveBeenCalledTimes(3);
    });

    it('100 overlapping calls: one read in flight and one after it, for all of them', async () => {
      loaded();
      await connect();
      connection.catalog.mockClear();
      const hold = deferred<Catalog>();
      connection.catalog.mockReturnValueOnce(hold.promise);
      let done = 0;
      for (let n = 0; n < 100; n++) void pickers.refresh().then(() => done++);
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(0);
      connection.agents.mockResolvedValue([agent('newest')]);
      hold.resolve(catalog());
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(100);
      expect(connection.catalog).toHaveBeenCalledTimes(2);
      expect(names()).toEqual(['newest']);
    });

    it('a catalog event that cuts the read in flight: the refresh resolves with the new read', async () => {
      loaded();
      await connect();
      const interrupted = deferred<Catalog>();
      connection.catalog.mockReturnValueOnce(interrupted.promise);
      let done = false;
      void pickers.refresh().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      connection.agents.mockResolvedValue([agent('after-event')]);
      store.applyEvent({ type: 'agent.updated', data: {}, raw: {} });
      await vi.advanceTimersByTimeAsync(PICKER_DEBOUNCE_MS);
      interrupted.resolve(catalog());
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true);
      expect(names()).toEqual(['after-event']);
    });

    it('after a failed read: reads again, and keeps the lists while it fails', async () => {
      loaded();
      await connect();
      connection.agents.mockRejectedValue(new OpenCodeError(500, 'Boom', 'Boom', undefined));
      await pickers.refresh();
      expect(names()).toEqual(['build', 'plan']);
      expect(warnings).toHaveLength(1);
      connection.agents.mockResolvedValue([agent('back')]);
      await pickers.refresh();
      expect(names()).toEqual(['back']);
      expect(warnings).toHaveLength(1);
    });

    it('overlapping calls on a failing read: all resolve after two reads (one in flight, one after it)', async () => {
      loaded();
      await connect();
      connection.agents.mockRejectedValue(new OpenCodeError(500, 'Boom', 'Boom', undefined));
      let done = 0;
      for (let n = 0; n < 30; n++) void pickers.refresh().then(() => done++);
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(30);
      expect(warnings).toHaveLength(2);
    });

    it('after dispose: resolves without a read; a call in flight resolves on dispose', async () => {
      loaded();
      await connect();
      connection.catalog.mockClear();
      const hold = deferred<Catalog>();
      connection.catalog.mockReturnValueOnce(hold.promise);
      let done = 0;
      void pickers.refresh().then(() => done++);
      void pickers.refresh().then(() => done++);
      await vi.advanceTimersByTimeAsync(0);
      pickers.dispose();
      hold.resolve(catalog());
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(2);
      expect(connection.catalog).toHaveBeenCalledTimes(1);
      await pickers.refresh();
      expect(connection.catalog).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('leaves no timer or listener after dispose', async () => {
    loaded();
    await connect();
    store.applyEvent({ type: 'agent.updated', data: {}, raw: {} });
    pickers.dispose();
    await vi.advanceTimersByTimeAsync(PICKER_DEBOUNCE_MS * 10);
    expect(connection.agents).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('subagentsOf (SPEC-CHAT-09, FR-SUB-06, #169): the subagents the @-mentions offer', () => {
  it('keeps the subagent and the all agents that are not hidden; a hidden subagent is not listed', () => {
    const { agents } = subagentsOf([
      agent('build'),
      agent('general', { mode: 'subagent', description: 'General work' }),
      agent('both', { mode: 'all' }),
      agent('secret', { mode: 'subagent', hidden: true }),
      agent('general', { mode: 'subagent' }),
    ]);
    expect(agents).toEqual([{ name: 'general', description: 'General work' }, { name: 'both' }]);
  });

  it('a subagent whose name has a hidden character (bidi, zero-width, a Unicode tag) is not listed', () => {
    const { agents } = subagentsOf([
      agent('review\u202Eer', { mode: 'subagent' }),
      agent('zero\u200Bwidth', { mode: 'subagent' }),
      agent(`tag${String.fromCodePoint(0xe0041)}`, { mode: 'all' }),
      agent('tab\there', { mode: 'subagent' }),
      agent('plain', { mode: 'subagent', description: 'Has \u202E in it' }),
    ]);
    expect(agents).toEqual([{ name: 'plain', description: 'Has \u202E in it' }]);
  });

  it('0, 1 and 30 subagents', () => {
    expect(subagentsOf([]).agents).toEqual([]);
    expect(subagentsOf([agent('one', { mode: 'subagent' })]).agents).toEqual([{ name: 'one' }]);
    const thirty = Array.from({ length: 30 }, (_, index) =>
      agent(`sub${String(index)}`, { mode: 'subagent' }),
    );
    expect(subagentsOf(thirty).agents).toHaveLength(30);
  });

  it('the catalog keeps them next to the agents of the picker', async () => {
    vi.useFakeTimers();
    const client = {
      catalog: () => Promise.resolve({ models: [], providers: [], integrations: [] }),
      agents: () =>
        Promise.resolve([
          agent('build'),
          agent('reviewer', { mode: 'subagent' }),
          agent('hidden', { mode: 'subagent', hidden: true }),
        ]),
    } as unknown as ApiClient;
    const catalog = new PickerCatalog({
      connection: {
        status: { state: 'connected' },
        client,
        onDidChangeState: () => ({ dispose: () => undefined }),
      },
      store: { onDidChange: () => ({ dispose: () => undefined }) },
      directory: () => '/w',
      log: { debug: () => undefined, warn: () => undefined },
      retryDelaysMs: [],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(catalog.state.subagents).toEqual([{ name: 'reviewer' }]);
    catalog.dispose();
    vi.useRealTimers();
  });
});
