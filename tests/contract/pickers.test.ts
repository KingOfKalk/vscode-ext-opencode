// SPEC-CFG-07 (FR-CFG-01, FR-CFG-02, #165) against the released OpenCode binaries and the mock LLM:
// what the pickers offer (the agents and the models of the instance, filtered as the client must,
// probe P8), a switch through the extension's own client, what the store and the view show of it,
// and that the next model request carries the new model.
import { afterEach, describe, expect, it } from 'vitest';
import { PickerCatalog } from '../../src/api/pickers';
import { sessionChoice, viewAgents, viewSession } from '../../src/chat/view';
import { format } from '../unit/l10n-format';
import { cleanUp, eventually, KEY_VARIABLE, MODEL, PROVIDER } from './harness';
import { fromUser } from './mock-llm';
import { closeStacks, connect, idle, lastAssistant, newSession, type Setup, until } from './stack';
import { TARGETS } from './versions';

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

const SECOND = 'mock-model-2';

/** The sandbox's config of the mock provider with a second model. */
const twoModels = (url: string) => ({
  providers: {
    [PROVIDER]: {
      name: 'Mock LLM',
      env: [KEY_VARIABLE],
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: url },
      models: {
        [MODEL]: {
          name: 'Mock model',
          cost: { input: 1, output: 10 },
          limit: { context: 100_000, output: 4096 },
        },
        [SECOND]: {
          name: 'Second mock model',
          cost: { input: 0, output: 0 },
          limit: { context: 50_000, output: 2048 },
        },
      },
    },
  },
  model: `${PROVIDER}/${MODEL}`,
});

function catalogOf(setup: Setup): PickerCatalog {
  return new PickerCatalog({
    connection: setup.connection,
    store: setup.store,
    directory: () => setup.sandbox.work,
    log: {
      debug: (message) => setup.lines.push(`debug ${message}`),
      warn: (message) => setup.lines.push(`warn ${message}`),
    },
  });
}

describe.each(TARGETS)('OpenCode $version: model and agent pickers', ({ binary, version }) => {
  it('SPEC-CFG-07: offers the primary agents that are not hidden and the usable models, with the context limit and the price', async () => {
    const setup = await connect(binary, version, { userConfig: twoModels });
    const pickers = catalogOf(setup);
    try {
      await until('the lists are there', () => {
        const { agents, models } = pickers.state;
        return agents.length > 0 && models.models.some((model) => model.id === SECOND);
      });
      const names = pickers.state.agents.map((agent) => agent.name);
      // The primary agents; the subagent-only and the internal ones are not offered.
      expect(names).toEqual(expect.arrayContaining(['build', 'plan']));
      for (const hidden of ['general', 'explore', 'compaction', 'title', 'summary']) {
        expect(names, hidden).not.toContain(hidden);
      }
      const mine = pickers.state.models.models.filter((model) => model.providerID === PROVIDER);
      expect(mine.map((model) => model.id).sort()).toEqual([MODEL, SECOND].sort());
      expect(mine.find((model) => model.id === SECOND)).toMatchObject({
        name: 'Second mock model',
        providerName: 'Mock LLM',
        context: 50_000,
        price: { input: 0, output: 0 },
      });
      expect(mine.find((model) => model.id === MODEL)?.price).toEqual({ input: 1, output: 10 });
      // A provider without a login offers no model.
      expect(pickers.state.models.models.map((model) => model.providerID)).not.toContain(
        'anthropic',
      );
    } finally {
      pickers.dispose();
    }
  });

  it('SPEC-CFG-07 AC-2: switching the model and the agent shows in the store and the view; the next request carries the new model; no variant shows for `default`', async () => {
    const setup = await connect(binary, version, { userConfig: twoModels });
    const { store, mock, connection } = setup;
    const pickers = catalogOf(setup);
    try {
      await until('the lists are there', () => {
        const { agents, models } = pickers.state;
        // The second model itself, not any two: 2.4.6 and later also list OpenCode's own free
        // models (#427).
        return (
          agents.some((agent) => agent.name === 'plan') &&
          models.models.some((model) => model.id === SECOND)
        );
      });
      const id = await newSession(setup);
      store.registerOpenSessions(() => [id]);
      const client = connection.client;
      if (!client) throw new Error('not connected');
      mock.script({ kind: 'text', when: fromUser('SECOND'), text: 'Second.' });
      await client.switchModel(id, { providerID: PROVIDER, id: SECOND });
      await client.switchAgent(id, 'plan');
      // Read-your-write; the events may come after the calls return (#41).
      await eventually('the store shows the switch', () =>
        sessionChoice(store, id).model?.id === SECOND && sessionChoice(store, id).agent === 'plan'
          ? true
          : undefined,
      );
      // The label comes from the pickers' list, which is read again on every catalog event: the
      // view is built once the list holds the model (#427: a CI run of 2.5.1 built it without).
      await eventually('the pickers list the second model', () =>
        pickers.state.models.models.some(
          (model) => model.providerID === PROVIDER && model.id === SECOND,
        )
          ? true
          : undefined,
      );
      const view = viewSession(store, {
        sessionID: id,
        deleted: false,
        folder: undefined,
        t: format,
        pickers: {
          models: pickers.state.models.models,
        },
      });
      expect(view).toMatchObject({ model: SECOND, modelLabel: 'Second mock model', agent: 'plan' });
      expect(view.agentPicker).toBe(true);
      expect(
        viewAgents(pickers.state.agents, pickers.state.moreAgents).list.map((agent) => agent.name),
      ).toContain('build');
      // The record's variant is `default` after a switch without one: the label hides it.
      expect(sessionChoice(store, id).model?.variant ?? 'default').toBe('default');

      expect(await setup.actions.send(id, 'SECOND')).toEqual({ ok: true });
      await until('the turn ended', idle(setup, id));
      expect(mock.turns().find(fromUser('SECOND'))?.body.model).toBe(SECOND);
      // A reply to the turn says which model answered (SPEC-CHAT-15).
      expect(lastAssistant(setup, id).model).toMatchObject({ providerID: PROVIDER, id: SECOND });
    } finally {
      pickers.dispose();
    }
  });

  // SPEC-CFG-07 AC-1
  it('SPEC-CFG-07 AC-1: agent `plan` has the second model in the config; a session started with agent `plan` shows it in the header, one with `build` does not, and the first request carries it', async () => {
    const setup = await connect(binary, version, {
      userConfig: (url) => ({
        ...twoModels(url),
        agents: { plan: { model: `${PROVIDER}/${SECOND}` } },
      }),
    });
    const { store, mock, connection } = setup;
    const pickers = catalogOf(setup);
    try {
      await until('the lists are there', () => {
        const { agents, models } = pickers.state;
        return (
          agents.some((agent) => agent.name === 'plan') &&
          models.models.some((model) => model.id === SECOND)
        );
      });
      const client = connection.client;
      if (!client) throw new Error('not connected');
      const header = (id: string) =>
        viewSession(store, {
          sessionID: id,
          deleted: false,
          folder: undefined,
          t: format,
          pickers: { models: pickers.state.models.models, agents: pickers.state.agents },
        });
      const started = async (agent: string) => {
        const created = await client.createSession({
          location: { directory: setup.sandbox.work },
          agent,
        });
        const id = created?.id;
        if (typeof id !== 'string') throw new Error('no session created');
        await until('the store knows the session', () => store.session(id) !== undefined);
        store.registerOpenSessions(() => [id]);
        return id;
      };

      // 1: the agent with a model in the config. The header names it before any message.
      const planned = await started('plan');
      await eventually('the header shows the model of plan', () =>
        header(planned).model === SECOND ? true : undefined,
      );
      expect(header(planned)).toMatchObject({
        model: SECOND,
        modelLabel: 'Second mock model',
        agent: 'plan',
      });
      // The next request carries it, with no switch of the user.
      mock.script({ kind: 'text', when: fromUser('PLANNED'), text: 'Planned.' });
      expect(await setup.actions.send(planned, 'PLANNED')).toEqual({ ok: true });
      await until('the turn ended', idle(setup, planned));
      expect(mock.turns().find(fromUser('PLANNED'))?.body.model).toBe(SECOND);
      expect(header(planned)).toMatchObject({ model: SECOND, agent: 'plan' });

      // 0: an agent without a model in the config does not get the model of another agent.
      const built = await started('build');
      await eventually('the header names the agent', () =>
        header(built).agent === 'build' ? true : undefined,
      );
      expect(header(built).model).not.toBe(SECOND);
      // n: two sessions of the agent side by side each show it (the setting is the agent's, not
      // the first session's).
      const again = await started('plan');
      await eventually('the header shows the model of plan again', () =>
        header(again).model === SECOND ? true : undefined,
      );
      expect(header(planned).model).toBe(SECOND);
    } finally {
      pickers.dispose();
    }
  });

  it('SPEC-CFG-07: an agent the list does not offer is accepted by OpenCode (204) and shows in the store, so the client is the filter', async () => {
    const setup = await connect(binary, version, { userConfig: twoModels });
    const { store, connection } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const client = connection.client;
    if (!client) throw new Error('not connected');
    // 204 for a name that does not exist (probe P8): the client has to be the filter.
    await client.switchAgent(id, 'no-such-agent');
    await eventually('the store shows the unknown agent', () =>
      sessionChoice(store, id).agent === 'no-such-agent' ? true : undefined,
    );
  });
});
