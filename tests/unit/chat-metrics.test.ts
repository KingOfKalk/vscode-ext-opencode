// SPEC-CHAT-14, SPEC-CHAT-15, FR-CHAT-23: the usage of the session, the metrics of an answer and
// the times of the steps, from a real session store: the host's part (view.ts, metrics.ts). Each
// list and count for 0, 1, n and very large.
import { describe, expect, it } from 'vitest';
import type { Json } from '../../src/api/json';
import {
  FooterMemo,
  sameMetrics,
  treeUsage,
  turnFooters,
  turnMetrics,
  type UsageSource,
} from '../../src/chat/metrics';
import type { ViewMessage, ViewStep, ViewTokens } from '../../src/chat/protocol';
import { viewMessages, viewSession, viewUsage } from '../../src/chat/view';
import { modelKey, modelLimits } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

const TOKENS = { input: 100, output: 20, reasoning: 5, cache: { read: 7, write: 3 } };
const MODEL = { id: 'mock-model', providerID: 'mock' };

/** A store with a session of the given totals and the answers `messages` (oldest first). */
function storeWith(session: Json, messages: Json[] = []): SessionStore {
  const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
  store.registerOpenSessions(() => ['ses_a']);
  store.applySnapshot({
    sessions: [{ id: 'ses_a', title: 'T', time: { created: 1, updated: 2 }, ...session }],
    active: {},
    permissions: [],
    forms: [],
    // The API lists newest first.
    messages: new Map([['ses_a', [...messages].reverse()]]),
    inbox: new Map(),
  });
  return store;
}

const answer = (id: string, created: number, extra: Json = {}): Json => ({
  id,
  type: 'assistant',
  model: MODEL,
  time: { created, firstToken: created + 10, completed: created + 100 },
  tokens: TOKENS,
  cost: 0.01,
  content: [],
  ...extra,
});

const view = (store: SessionStore) =>
  viewSession(store, { sessionID: 'ses_a', deleted: false, folder: undefined, t: format });

describe('the usage indicator (SPEC-CHAT-14)', () => {
  it('0: shows nothing before the first answer', () => {
    expect(view(storeWith({})).usage).toBeUndefined();
  });

  it('shows the session totals as OpenCode reports them, not summed from its messages', () => {
    const store = storeWith({ cost: 0.5, tokens: { ...TOKENS, input: 9000 } }, [
      answer('msg_1', 10),
    ]);
    expect(view(store).usage).toEqual({
      tokens: { input: 9000, output: 20, reasoning: 5, cacheRead: 7, cacheWrite: 3 },
      cost: 0.5,
      // The latest answer's tokens: 100 + 20 + 5 + 7 + 3; its model is not in the catalog yet.
      context: { used: 135 },
    });
  });

  // SPEC-CHAT-14 AC-2
  it('1: the context fill is the latest answer over the context window of its model', () => {
    const store = storeWith({ cost: 0.01, tokens: TOKENS }, [
      answer('msg_1', 10, { tokens: { input: 1, output: 1 } }),
      answer('msg_2', 20),
    ]);
    store.setModelLimits(new Map([[modelKey(MODEL), 200_000]]));
    expect(view(store).usage?.context).toEqual({ used: 135, limit: 200_000 });
  });

  it('skips a step without tokens, so a step that failed does not empty the fill', () => {
    const store = storeWith({ cost: 0.01, tokens: TOKENS }, [
      answer('msg_1', 10),
      answer('msg_2', 20, { tokens: undefined, error: { type: 'x', message: 'y' } }),
    ]);
    expect(view(store).usage?.context).toEqual({ used: 135 });
  });

  it('cost 0: a free model still has its tokens, with the cost 0', () => {
    const store = storeWith({ cost: 0, tokens: TOKENS }, [answer('msg_1', 10, { cost: 0 })]);
    expect(view(store).usage).toMatchObject({ cost: 0 });
  });

  it('cost unknown and no tokens at all: nothing to show, though the session has answers', () => {
    const store = storeWith({}, [answer('msg_1', 10, { tokens: undefined, cost: undefined })]);
    expect(view(store).usage).toBeUndefined();
  });

  it('very large: 10⁹ tokens and a limit of 1,000,000 keep their numbers', () => {
    const store = storeWith({ cost: 1234.5, tokens: { ...TOKENS, input: 1_000_000_000 } }, [
      answer('msg_1', 10, { tokens: { ...TOKENS, input: 1_000_000_000 } }),
    ]);
    store.setModelLimits(new Map([[modelKey(MODEL), 1_000_000]]));
    const usage = view(store).usage;
    expect(usage?.tokens.input).toBe(1_000_000_000);
    expect(usage?.context).toEqual({ used: 1_000_000_035, limit: 1_000_000 });
  });

  it('adds a child session: the tree total (#302; v0.4.0 showed the session only)', () => {
    const store = storeWith({ cost: 0.01, tokens: TOKENS }, [answer('msg_1', 10)]);
    store.applyEvent({
      type: 'session.created',
      id: 'evt_c',
      created: 5,
      data: { sessionID: 'ses_c', parentID: 'ses_a', projectID: 'p', location: {}, slug: 'c' },
      raw: {},
    });
    store.applyEvent({
      type: 'session.usage.updated',
      id: 'evt_u',
      created: 6,
      data: { sessionID: 'ses_c', cost: 5, tokens: { input: 5000, output: 5000 } },
      raw: {},
    });
    expect(view(store).usage).toMatchObject({ cost: 5.01, tokens: { input: 5100 } });
  });

  it('does not need the limit of the store (a source without it)', () => {
    const store = storeWith({ cost: 0.01, tokens: TOKENS }, [answer('msg_1', 10)]);
    const source = {
      session: (id: string) => store.session(id),
      descendants: (id: string) => store.descendants(id),
      messages: (id: string) => store.messages(id),
    } as never;
    expect(viewUsage(source, 'ses_a')?.context).toEqual({ used: 135 });
  });
});

describe('the context fill after a compaction (SPEC-CHAT-14, #192)', () => {
  /** OpenCode's compaction record of the history (2.4.1-2.4.3). */
  const compaction = (id: string, created: number, extra: Json = {}): Json => ({
    id,
    type: 'compaction',
    time: { created },
    status: 'completed',
    reason: 'manual',
    model: MODEL,
    summary: '## Objective\nDo the thing.',
    cost: 0.0055,
    // The whole old context in, the summary out.
    tokens: { input: 5100, output: 40, reasoning: 3, cache: { read: 0, write: 0 } },
    ...extra,
  });
  /** `session.compaction.ended` as the live stream brings it. */
  const ended = (created: number, data: Json = {}) => ({
    type: 'session.compaction.ended',
    id: `evt_${String(created)}`,
    created,
    data: {
      sessionID: 'ses_a',
      reason: 'manual',
      model: MODEL,
      text: '## Objective\nDo the thing.',
      tokens: { input: 5100, output: 40, reasoning: 3, cache: { read: 0, write: 0 } },
      ...data,
    },
    raw: {},
  });
  const big = { ...TOKENS, input: 5000 };

  it('0 compactions: the latest answer is the fill', () => {
    const store = storeWith({ cost: 1 }, [answer('msg_1', 10, { tokens: big })]);
    expect(view(store).usage?.context).toEqual({ used: 5035 });
  });

  // SPEC-CHAT-14 AC-4
  it('1: a compaction as the latest step reads as the summary, not the old context', () => {
    const store = storeWith({ cost: 1 }, [
      answer('msg_1', 10, { tokens: big }),
      compaction('msg_2', 20),
    ]);
    store.setModelLimits(new Map([[modelKey(MODEL), 200_000]]));
    // 40 tokens of summary: output only, the reasoning of the summary step is not context.
    expect(view(store).usage?.context).toEqual({ used: 40, limit: 200_000 });
  });

  it('1: the same from the live event, before any history is loaded', () => {
    const store = storeWith({ cost: 1 }, [answer('msg_1', 10, { tokens: big })]);
    store.applyEvent(ended(20));
    expect(view(store).usage?.context).toEqual({ used: 40 });
    expect(store.compactedContext('ses_a')).toEqual({ at: 20, used: 40, model: MODEL });
  });

  it('the next answer after it is the fill again', () => {
    const store = storeWith({ cost: 1 }, [
      answer('msg_1', 10, { tokens: big }),
      compaction('msg_2', 20),
      answer('msg_3', 30, { tokens: { ...TOKENS, input: 300 } }),
    ]);
    expect(view(store).usage?.context).toEqual({ used: 335 });
  });

  it('the next answer after a live compaction is the fill again', () => {
    const store = storeWith({ cost: 1 }, [answer('msg_1', 10, { tokens: big })]);
    store.applyEvent(ended(20));
    store.applyEvent({
      type: 'session.step.started',
      id: 'evt_s',
      created: 30,
      data: { sessionID: 'ses_a', assistantMessageID: 'msg_2', agent: 'build', model: MODEL },
      raw: {},
    });
    store.applyEvent({
      type: 'session.step.ended',
      id: 'evt_e',
      created: 40,
      data: {
        sessionID: 'ses_a',
        assistantMessageID: 'msg_2',
        finish: 'stop',
        tokens: TOKENS,
        cost: 0,
      },
      raw: {},
    });
    expect(view(store).usage?.context).toEqual({ used: 135 });
  });

  it('3 compactions: the newest one counts, also with answers between them', () => {
    const store = storeWith({ cost: 1 }, [
      answer('msg_1', 10, { tokens: big }),
      compaction('msg_2', 20, { tokens: { input: 5000, output: 40 } }),
      answer('msg_3', 30, { tokens: big }),
      compaction('msg_4', 40, { tokens: { input: 6000, output: 50 } }),
      answer('msg_5', 50, { tokens: big }),
      compaction('msg_6', 60, { tokens: { input: 7000, output: 60 } }),
    ]);
    expect(view(store).usage?.context).toEqual({ used: 60 });
    // The answer after the newest one wins again.
    const after = storeWith({ cost: 1 }, [
      compaction('msg_2', 20),
      compaction('msg_4', 40, { tokens: { input: 6000, output: 50 } }),
      answer('msg_5', 50, { tokens: big }),
    ]);
    expect(view(after).usage?.context).toEqual({ used: 5035 });
  });

  it('a live compaction newer than the history record wins, an older one does not', () => {
    const store = storeWith({ cost: 1 }, [answer('msg_1', 10), compaction('msg_2', 20)]);
    store.applyEvent(ended(15, { tokens: { input: 1, output: 7 } }));
    expect(view(store).usage?.context).toEqual({ used: 40 });
    store.applyEvent(ended(25, { tokens: { input: 1, output: 9 } }));
    expect(view(store).usage?.context).toEqual({ used: 9 });
  });

  it('a compaction that reports no tokens leaves no fill, not the old one', () => {
    const store = storeWith({ cost: 1 }, [
      answer('msg_1', 10, { tokens: big }),
      compaction('msg_2', 20, { tokens: undefined }),
    ]);
    expect(view(store).usage?.context).toBeUndefined();
    // The totals stay: the usage shows the tokens and cost without a fill.
    expect(view(store).usage?.cost).toBe(1);
  });

  it('a compaction that failed or still runs changes nothing', () => {
    const store = storeWith({ cost: 1 }, [
      answer('msg_1', 10, { tokens: big }),
      compaction('msg_2', 20, { status: 'failed', tokens: undefined, summary: undefined }),
      compaction('msg_3', 30, { status: 'running', tokens: undefined }),
    ]);
    expect(view(store).usage?.context).toEqual({ used: 5035 });
    store.applyEvent({
      type: 'session.compaction.failed',
      id: 'evt_f',
      created: 40,
      data: { sessionID: 'ses_a', error: { type: 'compaction.failed', message: 'x' } },
      raw: {},
    });
    expect(store.compactedContext('ses_a')).toBeUndefined();
    expect(view(store).usage?.context).toEqual({ used: 5035 });
  });

  it('very large: a summary of 10⁹ tokens keeps its number', () => {
    const store = storeWith({ cost: 1 }, [
      answer('msg_1', 10),
      compaction('msg_2', 20, { tokens: { input: 1, output: 1_000_000_000 } }),
    ]);
    expect(view(store).usage?.context).toEqual({ used: 1_000_000_000 });
  });

  it('is forgotten with the session', () => {
    const store = storeWith({ cost: 1 }, [answer('msg_1', 10)]);
    store.applyEvent(ended(20));
    store.applyEvent({
      type: 'session.deleted',
      id: 'evt_d',
      created: 30,
      data: { sessionID: 'ses_a' },
      raw: {},
    });
    expect(store.compactedContext('ses_a')).toBeUndefined();
  });
});

describe('the context limits of the models (SPEC-CHAT-14)', () => {
  it('reads limit.context by provider and model, and skips what is no limit', () => {
    const limits = modelLimits([
      { id: 'a', providerID: 'p', limit: { context: 128_000, output: 4096 } },
      { id: 'a', providerID: 'q', limit: { context: 8192 } },
      { id: 'b', providerID: 'p', limit: { context: 0 } },
      { id: 'c', providerID: 'p', limit: { context: -5 } },
      { id: 'd', providerID: 'p', limit: { context: 1.5 } },
      { id: 'e', providerID: 'p', limit: { output: 10 } },
      { id: 'f', providerID: 'p' },
      { providerID: 'p', limit: { context: 5 } },
    ]);
    expect([...limits]).toEqual([
      [modelKey({ id: 'a', providerID: 'p' }), 128_000],
      [modelKey({ id: 'a', providerID: 'q' }), 8192],
    ]);
    // 0 models: none. Very large: 5000 models.
    expect(modelLimits([]).size).toBe(0);
    const many = modelLimits(
      Array.from({ length: 5000 }, (_, index) => ({
        id: `m${String(index)}`,
        providerID: 'p',
        limit: { context: index + 1 },
      })),
    );
    expect(many.size).toBe(5000);
    expect(many.get(modelKey({ id: 'm4999', providerID: 'p' }))).toBe(5000);
  });

  it('reports a change once as `models`, and keeps its limits when the catalog is empty', () => {
    const store = storeWith({});
    const changes: string[][] = [];
    store.onDidChange((change) => changes.push([...change.kinds]));
    store.setModelLimits(new Map([['k', 10]]));
    store.setModelLimits(new Map([['k', 10]]));
    store.setModelLimits(new Map());
    expect(changes).toEqual([['models']]);
    expect(store.modelLimit({ id: 'k', providerID: '' })).toBeUndefined();
    store.setModelLimits(new Map([[modelKey(MODEL), 7]]));
    expect(store.modelLimit(MODEL)).toBe(7);
    store.setModelLimits(new Map());
    expect(store.modelLimit(MODEL)).toBe(7);
  });
});

describe('the times of the messages and steps (FR-CHAT-23)', () => {
  it('gives a user message and every step of an answer its clock time', () => {
    const store = storeWith({}, [
      { id: 'msg_1', type: 'user', text: 'Hi', time: { created: 2_000 } },
      answer('msg_2', 3_000, {
        content: [
          { type: 'reasoning', text: 'hmm', time: { created: 3_010, completed: 3_050 } },
          { type: 'text', text: 'Hello' },
          {
            type: 'tool',
            id: 'call_1',
            name: 'read',
            time: { created: 3_060, ran: 3_070, completed: 3_090 },
            state: { status: 'completed', input: {} },
          },
        ],
      }),
    ]);
    const [user, step] = viewMessages(store.messages('ses_a'), format);
    expect(user?.at).toBe(2_000);
    expect(step?.step).toMatchObject({ created: 3_000, firstToken: 3_010, completed: 3_100 });
    expect(step?.parts).toMatchObject([
      { kind: 'reasoning', at: 3_010, duration: 40 },
      // OpenCode saves no time with a text part: a text this window did not see has none.
      { kind: 'text' },
      { kind: 'tool', at: 3_060, duration: 20 },
    ]);
    expect(step?.parts?.[1]).not.toHaveProperty('at');
  });

  it('leaves out a time that is 0 (a record without one) and the model of a step that has none', () => {
    const store = storeWith({}, [
      { id: 'msg_1', type: 'user', text: 'Hi' },
      { id: 'msg_2', type: 'assistant', content: [] },
    ]);
    const [user, step] = viewMessages(store.messages('ses_a'), format);
    expect(user).not.toHaveProperty('at');
    expect(step).not.toHaveProperty('step');
  });

  it('holds the first token back until the step ends: it costs no patch of its own', () => {
    const store = storeWith({}, []);
    store.applyEvent({
      type: 'session.step.started',
      id: 'evt_s',
      created: 5_000,
      data: { sessionID: 'ses_a', assistantMessageID: 'msg_3', started: 5_000, model: MODEL },
      raw: {},
    });
    store.applyEvent({
      type: 'session.step.first-token',
      id: 'evt_f',
      created: 5_100,
      data: { sessionID: 'ses_a', assistantMessageID: 'msg_3' },
      raw: {},
    });
    expect(viewMessages(store.messages('ses_a'), format)[0]?.step).toEqual({
      model: 'mock-model',
      provider: 'mock',
      created: 5_000,
    });
    store.applyEvent({
      type: 'session.step.ended',
      id: 'evt_e',
      created: 5_900,
      data: { sessionID: 'ses_a', assistantMessageID: 'msg_3', finish: 'stop', tokens: TOKENS },
      raw: {},
    });
    expect(viewMessages(store.messages('ses_a'), format)[0]?.step).toEqual({
      model: 'mock-model',
      provider: 'mock',
      created: 5_000,
      firstToken: 5_100,
      completed: 5_900,
      tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 7, cacheWrite: 3 },
    });
  });
});

const T = (input: number, output = 0): ViewTokens => ({
  input,
  output,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
});
const user = (at?: number): ViewMessage => ({
  id: 'u',
  role: 'user',
  text: 'x',
  ...(at ? { at } : {}),
});
const step = (id: string, view: ViewStep, extra: Partial<ViewMessage> = {}): ViewMessage => ({
  id,
  role: 'assistant',
  parts: [],
  step: view,
  ...extra,
});

describe('the metrics of an answer (SPEC-CHAT-15)', () => {
  it('0: an answer without a step has none, and a step that knows nothing neither', () => {
    expect(turnMetrics(user(1000), [])).toBeUndefined();
    expect(turnMetrics(user(1000), [{ id: 'a', role: 'assistant', parts: [] }])).toBeUndefined();
    expect(turnFooters([user(1000)], true).size).toBe(0);
    expect(turnFooters([], true).size).toBe(0);
  });

  // SPEC-CHAT-15 AC-1
  it('1: sums one step, with the times from the user message (AC-1)', () => {
    const metrics = turnMetrics(user(1000), [
      step('a', {
        model: 'm',
        tokens: T(2100, 380),
        cost: 0.004,
        firstToken: 2200,
        completed: 10_800,
      }),
    ]);
    expect(metrics).toEqual({
      models: [{ id: 'm' }],
      tokens: { input: 2100, output: 380, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0.004,
      firstOutput: 1200,
      total: 9800,
      endedAt: 10_800,
      steps: 1,
    });
  });

  it('n: three steps sum their tokens and cost, the first output is the earliest, the end the latest', () => {
    const metrics = turnMetrics(user(0 + 1000), [
      step('a', { model: 'm', tokens: T(10, 1), cost: 0.1, firstToken: 1500, completed: 2000 }),
      step('b', { model: 'm', tokens: T(20, 2), cost: 0.2, firstToken: 2100, completed: 3000 }),
      step('c', { model: 'm', tokens: T(30, 3), cost: 0.3, firstToken: 3100, completed: 4000 }),
    ]);
    expect(metrics?.tokens).toMatchObject({ input: 60, output: 6 });
    expect(metrics?.cost).toBeCloseTo(0.6);
    expect(metrics).toMatchObject({
      firstOutput: 500,
      total: 3000,
      endedAt: 4000,
      steps: 3,
      models: [{ id: 'm' }],
    });
  });

  it('very large: 50 steps and 10⁹ tokens each', () => {
    const steps = Array.from({ length: 50 }, (_, index) =>
      step(`s${String(index)}`, {
        model: index % 2 === 0 ? 'a' : 'b',
        tokens: T(1_000_000_000, 1),
        cost: 1,
        firstToken: 2000 + index,
        completed: 3000 + index,
      }),
    );
    const metrics = turnMetrics(user(1000), steps);
    expect(metrics?.tokens?.input).toBe(50_000_000_000);
    expect(metrics).toMatchObject({
      cost: 50,
      steps: 50,
      models: [{ id: 'a' }, { id: 'b' }],
      total: 2049,
      endedAt: 3049,
    });
  });

  it('a model switched in the middle of the turn lists both, in the order they answered', () => {
    const metrics = turnMetrics(user(1000), [
      step('a', { model: 'small', tokens: T(1) }),
      step('b', { model: 'large', tokens: T(1) }),
      step('c', { model: 'small', tokens: T(1) }),
    ]);
    expect(metrics?.models).toEqual([{ id: 'small' }, { id: 'large' }]);
  });

  it('the same model ID of two providers is two models (#191)', () => {
    const metrics = turnMetrics(user(1000), [
      step('a', { model: 'gpt-5', provider: 'openai', tokens: T(1) }),
      step('b', { model: 'gpt-5', provider: 'azure', tokens: T(1) }),
    ]);
    expect(metrics?.models).toEqual([
      { id: 'gpt-5', provider: 'openai' },
      { id: 'gpt-5', provider: 'azure' },
    ]);
  });

  it('the same provider and ID over 3 steps is one model; a step without a provider is a model of its own (#191)', () => {
    const same = turnMetrics(user(1000), [
      step('a', { model: 'gpt-5', provider: 'openai', tokens: T(1) }),
      step('b', { model: 'gpt-5', provider: 'openai', tokens: T(1) }),
      step('c', { model: 'gpt-5', provider: 'openai', tokens: T(1) }),
    ]);
    expect(same?.models).toEqual([{ id: 'gpt-5', provider: 'openai' }]);
    const older = turnMetrics(user(1000), [
      step('a', { model: 'gpt-5', tokens: T(1) }),
      step('b', { model: 'gpt-5', provider: 'openai', tokens: T(1) }),
      step('c', { model: 'gpt-5', tokens: T(1) }),
    ]);
    expect(older?.models).toEqual([{ id: 'gpt-5' }, { id: 'gpt-5', provider: 'openai' }]);
  });

  it('0: no step with a model gives no models; 100 steps over 50 providers and 2 IDs give 100 in answer order (#191)', () => {
    expect(turnMetrics(user(1000), [step('a', { tokens: T(1) })])?.models).toEqual([]);
    const steps = Array.from({ length: 100 }, (_, index) =>
      step(`s${String(index)}`, {
        model: index % 2 === 0 ? 'a' : 'b',
        provider: `p${String(Math.floor(index / 2))}`,
        tokens: T(1),
      }),
    );
    // The same 100 again: every pair is there already.
    const metrics = turnMetrics(user(1000), [...steps, ...steps]);
    expect(metrics?.models).toHaveLength(100);
    expect(metrics?.models.slice(0, 3)).toEqual([
      { id: 'a', provider: 'p0' },
      { id: 'b', provider: 'p0' },
      { id: 'a', provider: 'p1' },
    ]);
    expect(metrics?.models.at(-1)).toEqual({ id: 'b', provider: 'p49' });
  });

  it('the cost shows only when above 0: a free model and an unknown cost have none (issue 203)', () => {
    expect(turnMetrics(user(1000), [step('a', { tokens: T(5), cost: 0 })])?.cost).toBeUndefined();
    expect(turnMetrics(user(1000), [step('a', { tokens: T(5) })])?.cost).toBeUndefined();
    expect(
      turnMetrics(user(1000), [step('a', { cost: 0, completed: 2000 })])?.cost,
    ).toBeUndefined();
    expect(turnMetrics(user(1000), [step('a', { cost: 0.5 })])?.cost).toBe(0.5);
    expect(
      turnMetrics(user(1000), [step('a', { tokens: T(0), model: 'm' })])?.tokens,
    ).toBeUndefined();
  });

  it('has no times without the message of the user (an older page not loaded), and never a negative one', () => {
    const steps = [step('a', { model: 'm', firstToken: 2000, completed: 3000 })];
    expect(turnMetrics(undefined, steps)).toEqual({
      models: [{ id: 'm' }],
      endedAt: 3000,
      steps: 1,
    });
    // A clock that went back.
    expect(turnMetrics(user(9000), steps)).toMatchObject({ firstOutput: 0, total: 0 });
    expect(turnMetrics(user(1000), [step('a', { firstToken: Number.NaN })])).toBeUndefined();
  });

  it('an answer cut off ends where its last step began, never with an earlier step (issue 203)', () => {
    const steps = [
      step('a', { model: 'm', created: 2000, completed: 3000 }),
      step('b', { model: 'm', created: 5000 }, { incomplete: true }),
    ];
    expect(turnMetrics(user(1000), steps)).toMatchObject({ endedAt: 5000, total: 4000, steps: 2 });
    // An end the host did send wins; so does a later end of an earlier step.
    const ended = [
      step('a', { created: 2000, completed: 3000 }),
      step('b', { created: 4000, completed: 4500 }, { incomplete: true }),
    ];
    expect(turnMetrics(user(1000), ended)).toMatchObject({ endedAt: 4500, total: 3500 });
    expect(
      turnMetrics(user(1000), [
        step('a', { created: 2000, completed: 9000 }),
        step('b', { created: 5000 }, { incomplete: true }),
      ]),
    ).toMatchObject({ endedAt: 9000 });
    // Not cut off and without an end: the answer has none yet (the footer is not shown while it streams).
    expect(turnMetrics(user(1000), [step('a', { created: 2000 })])).toBeUndefined();
  });

  it('a turn across midnight: the times are differences, whatever the clock says', () => {
    const before = Date.UTC(2026, 11, 6, 23, 59, 50);
    const after = Date.UTC(2026, 11, 7, 0, 0, 10);
    const metrics = turnMetrics(user(before), [
      step('a', { firstToken: before + 1000, completed: after }),
    ]);
    expect(metrics).toMatchObject({ firstOutput: 1000, total: 20_000 });
  });

  it('puts the footer under the last step of each answer, once the answer is done', () => {
    const messages: ViewMessage[] = [
      { id: 'u1', role: 'user', text: '1', at: 1000 },
      step('a1', { model: 'm', tokens: T(1) }),
      step('a2', { model: 'm', tokens: T(2), completed: 2000 }),
      { id: 'u2', role: 'user', text: '2', at: 5000 },
      step('b1', { model: 'm', tokens: T(4) }),
    ];
    expect([...turnFooters(messages, true).keys()]).toEqual(['a2', 'b1']);
    expect(turnFooters(messages, true).get('a2')?.tokens?.input).toBe(3);
    // The newest answer waits while the session works; an earlier one never does.
    expect([...turnFooters(messages, false).keys()]).toEqual(['a2']);
    // A step that still streams is no end.
    const streaming = [...messages.slice(0, 4), step('b1', { tokens: T(4) }, { streaming: true })];
    expect([...turnFooters(streaming, true).keys()]).toEqual(['a2']);
  });

  it('500 messages: one pass, one footer per answer', () => {
    const messages: ViewMessage[] = [];
    for (let turn = 0; turn < 250; turn++) {
      messages.push({ id: `u${String(turn)}`, role: 'user', text: 'x', at: turn * 10_000 });
      messages.push(
        step(`a${String(turn)}`, { model: 'm', tokens: T(1), completed: turn * 10_000 + 500 }),
      );
    }
    const footers = turnFooters(messages, true);
    expect(footers.size).toBe(250);
    expect(footers.get('a249')?.total).toBe(500);
  });

  it('500 messages: a patch computes the answers it changed, and every footer keeps its object', () => {
    const messages: ViewMessage[] = [];
    for (let turn = 0; turn < 250; turn++) {
      messages.push({ id: `u${String(turn)}`, role: 'user', text: 'x', at: turn * 10_000 });
      messages.push(
        step(`a${String(turn)}`, { model: 'm', tokens: T(1), completed: turn * 10_000 + 500 }),
      );
    }
    const memo = new FooterMemo();
    const first = memo.update(messages, true);
    expect(first.size).toBe(250);
    expect(memo.computed).toBe(250);
    // The same messages again (the patch changed something else): nothing is computed again.
    const same = memo.update([...messages], true);
    expect(memo.computed).toBe(250);
    for (const [id, metrics] of first) expect(same.get(id)).toBe(metrics);
    // The newest step gets more tokens: one answer is computed, the other 249 keep their object.
    const last = messages.at(-1);
    if (!last?.step) throw new Error('no step');
    const changed = [...messages.slice(0, -1), { ...last, step: { ...last.step, tokens: T(9) } }];
    const next = memo.update(changed, true);
    expect(memo.computed).toBe(251);
    expect(next.get('a249')?.tokens?.input).toBe(9);
    for (const [id, metrics] of first) if (id !== 'a249') expect(next.get(id)).toBe(metrics);
    // A new message object with the same figures: computed, but the footer keeps its object.
    const copied = [...changed.slice(0, -1), { ...last, step: { ...last.step, tokens: T(9) } }];
    const again = memo.update(copied, true);
    expect(memo.computed).toBe(252);
    expect(again.get('a249')).toBe(next.get('a249'));
    // An answer that is not settled has none, and one that settles is computed once.
    expect(memo.update(copied, false).has('a249')).toBe(false);
    expect(memo.update(copied, true).has('a249')).toBe(true);
    expect(memo.computed).toBe(253);
  });

  it('compares footers by their figures', () => {
    const one = turnMetrics(user(1000), [step('a', { model: 'm', tokens: T(1) })]);
    const same = turnMetrics(user(1000), [step('a', { model: 'm', tokens: T(1) })]);
    const other = turnMetrics(user(1000), [step('a', { model: 'm', tokens: T(2) })]);
    if (!one || !same || !other) throw new Error('no metrics');
    expect(sameMetrics(one, same)).toBe(true);
    expect(sameMetrics(one, other)).toBe(false);
  });
});

describe('the usage over the session tree (SPEC-CHAT-14, FR-CHAT-08, #302)', () => {
  const EMPTY = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const kinds = (input: number, output = 0): ViewTokens => ({ ...EMPTY, input, output });
  const own = (tokens: Json | undefined, cost: number | undefined) => ({
    ...(tokens ? { tokens: tokens as never } : {}),
    ...(cost === undefined ? {} : { cost }),
  });

  /** A source over a table: the sessions by ID and the descendants of the root, deepest first. */
  const source = (
    sessions: Record<string, ReturnType<typeof own>>,
    below: string[],
  ): UsageSource & { reads: string[] } => {
    const reads: string[] = [];
    return {
      reads,
      session: (id) => {
        reads.push(id);
        return sessions[id];
      },
      descendants: () => below.map((id) => ({ id })),
    };
  };
  const flat = (count: number, each = { input: 10, output: 1 }) => {
    const sessions: Record<string, ReturnType<typeof own>> = {
      root: own({ input: 100, output: 20, reasoning: 5, cache: { read: 7, write: 3 } }, 0.5),
    };
    const ids: string[] = [];
    for (let index = 0; index < count; index++) {
      const id = `c${String(index)}`;
      ids.push(id);
      sessions[id] = own({ ...each, reasoning: 0, cache: { read: 1, write: 2 } }, 0.25);
    }
    return source(sessions, ids);
  };

  describe('treeUsage: the session plus every descendant, per token kind and cost', () => {
    it('0 subagents: the total is the session itself, and no subagent is counted', () => {
      const usage = treeUsage(flat(0), 'root');
      expect(usage.subagents).toEqual({ tokens: EMPTY, cost: 0, count: 0 });
      expect(usage.total).toEqual(usage.own);
      expect(usage.own).toEqual({
        tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 7, cacheWrite: 3 },
        cost: 0.5,
      });
    });

    it.each([1, 5, 50, 1000])('%i subagents: each token kind and the cost add up', (count) => {
      const usage = treeUsage(flat(count), 'root');
      expect(usage.subagents.count).toBe(count);
      expect(usage.subagents.tokens).toEqual({
        input: 10 * count,
        output: count,
        reasoning: 0,
        cacheRead: count,
        cacheWrite: 2 * count,
      });
      expect(usage.subagents.cost).toBeCloseTo(0.25 * count, 9);
      expect(usage.total.tokens).toEqual({
        input: 100 + 10 * count,
        output: 20 + count,
        reasoning: 5,
        cacheRead: 7 + count,
        cacheWrite: 3 + 2 * count,
      });
      expect(usage.total.cost).toBeCloseTo(0.5 + 0.25 * count, 9);
    });

    it('reads every session once: linear in the size of the tree (1,000 subagents)', () => {
      const tree = flat(1000);
      treeUsage(tree, 'root');
      expect(tree.reads).toHaveLength(1001);
      expect(new Set(tree.reads).size).toBe(1001);
    });

    it('a chain of depth 10: every level counts once', () => {
      const sessions: Record<string, ReturnType<typeof own>> = {};
      const ids = Array.from({ length: 11 }, (_, level) => `l${String(level)}`);
      for (const id of ids)
        sessions[id] = own({ input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, 1);
      const usage = treeUsage(source(sessions, ids.slice(1).reverse()), 'l0');
      expect(usage.subagents.count).toBe(10);
      expect(usage.total).toEqual({ tokens: kinds(11), cost: 11 });
    });

    it('10⁹ tokens in the tree add up exactly', () => {
      const big = { input: 1_000_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
      const usage = treeUsage(
        source({ root: own(big, 1e6), a: own(big, 1e6), b: own(big, undefined) }, ['a', 'b']),
        'root',
      );
      expect(usage.total.tokens.input).toBe(3_000_000_000);
      expect(usage.total.cost).toBe(2e6);
    });

    it('a subagent with an unknown cost counts 0, and its tokens still count', () => {
      const tokens = { input: 5, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
      const usage = treeUsage(
        source({ root: own(tokens, 1), a: own(tokens, undefined) }, ['a']),
        'root',
      );
      expect(usage.subagents).toEqual({ tokens: kinds(5), cost: 0, count: 1 });
      expect(usage.total.cost).toBe(1);
    });

    it('a figure that is not a finite number counts 0 and never poisons the sum', () => {
      const broken = {
        input: Number.NaN,
        output: Number.POSITIVE_INFINITY,
        reasoning: 2,
        cache: { read: 0, write: 0 },
      };
      const usage = treeUsage(
        source({ root: own(broken, Number.NaN), a: own(broken, Number.NaN) }, ['a']),
        'root',
      );
      expect(usage.total).toEqual({ tokens: { ...EMPTY, reasoning: 4 }, cost: 0 });
    });

    it('a deleted subagent (listed, but gone) counts nothing and is not counted', () => {
      const usage = treeUsage(source({ root: own(undefined, 1) }, ['gone']), 'root');
      expect(usage.subagents.count).toBe(0);
      expect(usage.total).toEqual(usage.own);
    });

    it('an unknown session has no usage at all', () => {
      const usage = treeUsage(source({}, []), 'nope');
      expect(usage.total).toEqual({ tokens: EMPTY, cost: 0 });
    });
  });

  describe('the indicator of a session with subagents, from a real store', () => {
    const created = (store: SessionStore, id: string, parentID: string, at: number) =>
      store.applyEvent({
        type: 'session.created',
        id: `evt_${id}`,
        created: at,
        data: { sessionID: id, parentID, projectID: 'p', location: {}, slug: id },
        raw: {},
      });
    const used = (store: SessionStore, id: string, cost: number, input: number, at = 50) =>
      store.applyEvent({
        type: 'session.usage.updated',
        id: `evt_u_${id}_${String(at)}`,
        created: at,
        data: { sessionID: id, cost, tokens: { input, output: 0 } },
        raw: {},
      });
    const viewOf = (store: SessionStore, id: string) =>
      viewSession(store, { sessionID: id, deleted: false, folder: undefined, t: format });

    // SPEC-CHAT-14 AC-1
    it('1 subagent: the total and the split, the fill still the session’s own', () => {
      const store = storeWith({ cost: 0.01, tokens: TOKENS }, [answer('msg_1', 10)]);
      created(store, 'ses_c', 'ses_a', 5);
      used(store, 'ses_c', 5, 5000);
      const usage = viewOf(store, 'ses_a').usage;
      expect(usage).toEqual({
        tokens: { input: 5100, output: 20, reasoning: 5, cacheRead: 7, cacheWrite: 3 },
        cost: 5.01,
        split: {
          own: {
            tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 7, cacheWrite: 3 },
            cost: 0.01,
          },
          subagents: { count: 1, tokens: kinds(5000), cost: 5 },
        },
        // The latest answer of the session itself: the child's tokens are no part of it.
        context: { used: 135 },
      });
    });

    it("0 subagents: no split, the session's own as before", () => {
      const store = storeWith({ cost: 0.01, tokens: TOKENS }, [answer('msg_1', 10)]);
      const usage = viewOf(store, 'ses_a').usage;
      expect(usage).not.toHaveProperty('split');
      expect(usage?.cost).toBe(0.01);
    });

    it('a session without usage of its own shows its subagents’ (the slot is not empty)', () => {
      const store = storeWith({});
      created(store, 'ses_c', 'ses_a', 5);
      expect(viewOf(store, 'ses_a').usage).toBeUndefined();
      used(store, 'ses_c', 0.5, 300);
      expect(viewOf(store, 'ses_a').usage).toEqual({
        tokens: kinds(300),
        cost: 0.5,
        split: {
          own: { tokens: EMPTY, cost: 0 },
          subagents: { count: 1, tokens: kinds(300), cost: 0.5 },
        },
      });
    });

    it("a subagent's chat editor shows its own subtree, not its parent's", () => {
      const store = storeWith({ cost: 1, tokens: TOKENS });
      created(store, 'ses_c', 'ses_a', 5);
      created(store, 'ses_d', 'ses_c', 6);
      used(store, 'ses_c', 2, 200);
      used(store, 'ses_d', 4, 400);
      expect(viewOf(store, 'ses_c').usage).toMatchObject({
        tokens: kinds(600),
        cost: 6,
        split: { own: { cost: 2 }, subagents: { count: 1, cost: 4 } },
      });
      // The deepest child has no subagents of its own.
      const leaf = viewOf(store, 'ses_d').usage;
      expect(leaf).toMatchObject({ tokens: kinds(400), cost: 4 });
      expect(leaf).not.toHaveProperty('split');
      // The root counts both levels.
      expect(viewOf(store, 'ses_a').usage?.split?.subagents).toMatchObject({ count: 2, cost: 6 });
    });

    it('depth 10 and 50 subagents in the real store add up', () => {
      const store = storeWith({ cost: 1, tokens: TOKENS });
      let parent = 'ses_a';
      for (let level = 1; level <= 10; level++) {
        const id = `ses_l${String(level)}`;
        created(store, id, parent, 10 + level);
        used(store, id, 1, 10);
        parent = id;
      }
      for (let index = 0; index < 50; index++) {
        const id = `ses_f${String(index)}`;
        created(store, id, 'ses_a', 100 + index);
        used(store, id, 0.5, 1);
      }
      const usage = viewOf(store, 'ses_a').usage;
      expect(usage?.split?.subagents.count).toBe(60);
      expect(usage?.cost).toBeCloseTo(1 + 10 + 25, 9);
      expect(usage?.tokens.input).toBe(100 + 100 + 50);
    });

    it('1,000 subagents: the total is right and the view is built in a blink', () => {
      const store = storeWith({ cost: 0, tokens: TOKENS });
      for (let index = 0; index < 1000; index++) {
        const id = `ses_c${String(index)}`;
        created(store, id, 'ses_a', 100 + index);
        used(store, id, 0.001, 1);
      }
      const began = performance.now();
      const usage = viewOf(store, 'ses_a').usage;
      const took = performance.now() - began;
      expect(usage?.split?.subagents.count).toBe(1000);
      expect(usage?.tokens.input).toBe(1100);
      // A repaint builds this at most every 50 ms; a generous bound that no quadratic walk of
      // the store in a loop of 1,000 would keep on a slow machine either.
      expect(took).toBeLessThan(1000);
    });

    it('a deleted subagent leaves the total', () => {
      const store = storeWith({ cost: 1, tokens: TOKENS });
      created(store, 'ses_c', 'ses_a', 5);
      used(store, 'ses_c', 2, 200);
      expect(viewOf(store, 'ses_a').usage?.cost).toBe(3);
      store.applyEvent({
        type: 'session.deleted',
        id: 'evt_del',
        created: 60,
        data: { sessionID: 'ses_c' },
        raw: {},
      });
      const usage = viewOf(store, 'ses_a').usage;
      expect(usage?.cost).toBe(1);
      expect(usage).not.toHaveProperty('split');
    });

    it('a subagent that reports no cost: its tokens count, its cost 0', () => {
      const store = storeWith({ cost: 1, tokens: TOKENS });
      created(store, 'ses_c', 'ses_a', 5);
      store.applyEvent({
        type: 'session.usage.updated',
        id: 'evt_u',
        created: 50,
        data: { sessionID: 'ses_c', tokens: { input: 200, output: 0 } },
        raw: {},
      });
      expect(viewOf(store, 'ses_a').usage).toMatchObject({
        cost: 1,
        tokens: { input: 300 },
        split: { subagents: { count: 1, cost: 0 } },
      });
    });

    it('10⁹ tokens in a subagent keep their numbers', () => {
      const store = storeWith({ cost: 1, tokens: TOKENS });
      created(store, 'ses_c', 'ses_a', 5);
      used(store, 'ses_c', 1234.5, 1_000_000_000);
      expect(viewOf(store, 'ses_a').usage?.tokens.input).toBe(1_000_000_100);
    });
  });
});
