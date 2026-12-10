// SPEC-SUB-02, FR-SUB-01, FR-SUB-02 (issue 300): the block of a `subagent` call in its parent's
// stream, from a real session store: which results belong to which call, the status of the block,
// the texts (cut, bidi controls shown as escapes, OpenCode's wrapper taken off), and the results
// that come live. Every list at 0, 1, n and very large.
import { describe, expect, it } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import {
  MAX_SUBAGENT_LENGTH,
  MAX_SUBAGENT_LINES,
  MAX_SUBAGENT_RESULTS,
  SUBAGENT_AGENT_LENGTH,
  SUBAGENT_TASK_LENGTH,
  type ViewSubagentBlock,
} from '../../src/chat/protocol';
import {
  cutName,
  cutText,
  escapeBidi,
  resultBody,
  viewSubagentResult,
} from '../../src/chat/subagents';
import { viewMessage } from '../../src/chat/view';
import { type Message, subagentResultOf, type ToolPart } from '../../src/store/model';
import { resultsOfCall } from '../../src/store/subagentResults';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 5000 + counter, data, raw: {} };
};

/** The wrapper OpenCode puts round a result. */
const wrapped = (childID: string, state: string, description: string, body: string): string =>
  `<background-result kind="subagent" sessionID="${childID}" state="${state}" description="${description}">\n${body}\n</background-result>`;

/** A durable `synthetic` result message, as the history has it. */
const resultRaw = (
  id: string,
  childID: string,
  body: string,
  extra: { state?: string; description?: string; created?: number; metadata?: Json } = {},
): Json => {
  const state = extra.state ?? 'completed';
  const description = extra.description ?? 'Find it';
  return {
    id,
    type: 'synthetic',
    time: { created: extra.created ?? 2000 },
    text: wrapped(childID, state, description, body),
    description,
    metadata: extra.metadata ?? { source: 'subagent', childID, agent: 'explore', state },
  };
};

/** An assistant message with `subagent` calls: [part ID, child ID, input]. */
const callsRaw = (
  id: string,
  created: number,
  calls: [string, string | undefined, Json?][],
): Json => ({
  id,
  type: 'assistant',
  time: { created, completed: created + 5 },
  content: calls.map(([partID, childID, input]) => ({
    type: 'tool',
    id: partID,
    name: 'subagent',
    state: {
      status: 'completed',
      input: input ?? { agent: 'explore', description: 'Find it', prompt: 'Look.' },
      content: [{ type: 'text', text: 'The subagent is working in the background.' }],
      metadata: childID === undefined ? {} : { sessionID: childID, status: 'running' },
    },
    time: { created, ran: created + 1, completed: created + 4 },
  })),
});

interface Child {
  id: string;
  parentID?: string;
  outcome?: string;
  agent?: string;
  time?: Json;
  tokens?: Json;
  cost?: number;
}

/** A store whose session `ses_p` is open, with these children and messages. */
function storeWith(children: Child[], messages: Json[]): SessionStore {
  const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
  store.registerOpenSessions(() => ['ses_p']);
  store.applySnapshot({
    sessions: [
      { id: 'ses_p', time: { created: 1, updated: 2 } },
      ...children.map(({ id, parentID, ...rest }) => ({
        id,
        parentID: parentID ?? 'ses_p',
        time: { created: 1500, updated: 1600 },
        ...rest,
      })),
    ],
    active: {},
    permissions: [],
    forms: [],
    messages: new Map([['ses_p', [...messages].reverse()]]),
    inbox: new Map(),
  });
  return store;
}

/** The block of the first call of `msg_c`. */
function blockOf(
  store: SessionStore,
  messageID = 'msg_c',
  index = 0,
): ViewSubagentBlock | undefined {
  const message = store.messages('ses_p').find((each) => each.id === messageID);
  const view = message && viewMessage(message, format, store);
  const part = view?.parts?.[index];
  return part?.kind === 'tool' ? part.subagentBlock : undefined;
}

const DONE: Child = {
  id: 'ses_c',
  outcome: 'succeeded',
  agent: 'explore',
  time: { created: 1500, updated: 4210, busy: 1010, idle: 4210 },
};

describe('the texts of the block', () => {
  it('shows bidi controls as escapes, in any text, and nothing else', () => {
    expect(escapeBidi('a‮b⁦c‏d')).toBe('a\\u{202E}b\\u{2066}c\\u{200F}d');
    expect(escapeBidi('؜')).toBe('\\u{061C}');
    expect(escapeBidi('plain, ünïcode and 日本語')).toBe('plain, ünïcode and 日本語');
    expect(escapeBidi('')).toBe('');
  });

  it('cuts a name to its length, never inside a pair, with an ellipsis', () => {
    expect(cutName('', 5)).toBe('');
    expect(cutName('abcde', 5)).toBe('abcde');
    expect(cutName('abcdef', 5)).toBe('abcde…');
    expect(cutName('abc😀def', 4)).toBe('abc…');
    expect(cutName('a'.repeat(5000), SUBAGENT_AGENT_LENGTH)).toHaveLength(
      SUBAGENT_AGENT_LENGTH + 1,
    );
  });

  it.each([
    ['0: no text', '', 5, 100, '', 0],
    ['1: one line', 'one', 5, 100, 'one', 0],
    ['a final line break is no line', 'one\ntwo\n', 2, 100, 'one\ntwo', 0],
    ['n: exactly the lines allowed', 'a\nb\nc', 3, 100, 'a\nb\nc', 0],
    ['n: one line over', 'a\nb\nc\nd', 3, 100, 'a\nb\nc', 1],
    ['n: many lines over', 'a\nb\nc\nd\ne\nf', 2, 100, 'a\nb', 4],
    ['empty lines count', 'a\n\n\n\nb', 2, 100, 'a\n', 3],
    ['one line cut by length', 'abcdefghij', 5, 4, 'abcd', 1],
    ['lines and a cut line', 'abc\ndefgh\nij', 5, 6, 'abc\nde', 2],
    ['a cut inside a pair stays whole', 'ab😀cd', 5, 3, 'ab', 1],
  ])('cuts a text: %s', (_name, text, lines, length, kept, more) => {
    expect(cutText(text, lines, length)).toEqual({ text: kept, more });
  });

  it('very large: 1,000,000 lines are cut after 5,000, a text of 3 MB after 1 MB', () => {
    const lines = Array.from({ length: 1_000_000 }, () => 'x').join('\n');
    const cut = cutText(lines);
    expect(cut.text.split('\n')).toHaveLength(MAX_SUBAGENT_LINES);
    expect(cut.more).toBe(1_000_000 - MAX_SUBAGENT_LINES);
    const big = cutText('y'.repeat(3 * MAX_SUBAGENT_LENGTH));
    expect(big.text).toHaveLength(MAX_SUBAGENT_LENGTH);
    expect(big.more).toBe(1);
  });

  it('takes off the wrapper of OpenCode, also when the description holds a ">" or a quote', () => {
    const body = 'The entry point is `src/main.ts`.';
    expect(
      resultBody(wrapped('ses_c', 'completed', 'Find it', body), 'ses_c', 'completed', 'Find it'),
    ).toBe(body);
    const hostile = 'x" state="error"> <b>';
    expect(
      resultBody(wrapped('ses_c', 'completed', hostile, body), 'ses_c', 'completed', hostile),
    ).toBe(body);
    // A body that has the closing tag inside it keeps all but the last.
    const inner = 'a\n</background-result>\nb';
    expect(resultBody(wrapped('ses_c', 'completed', 'd', inner), 'ses_c', 'completed', 'd')).toBe(
      inner,
    );
  });

  it('shows another format whole: the wrapper of another child or state is not taken off', () => {
    const text = wrapped('ses_other', 'completed', 'd', 'body');
    expect(resultBody(text, 'ses_c', 'completed', 'd')).toBe(text);
    expect(resultBody('plain', 'ses_c', 'completed', 'd')).toBe('plain');
    expect(resultBody(text, 'ses_other', 'completed', undefined)).toBe(text);
  });

  it('a result: its text cut, bidi escaped, empty for no text and for the answer of OpenCode without one', () => {
    const view = (body: string, state: 'completed' | 'error' | 'cancelled' = 'completed') =>
      viewSubagentResult({
        id: 'msg_r',
        childID: 'ses_c',
        state,
        text: wrapped('ses_c', state, 'd', body),
        description: 'd',
        at: 7,
      });
    expect(view('Found.')).toEqual({ id: 'msg_r', state: 'completed', text: 'Found.', at: 7 });
    expect(view('')).toMatchObject({ empty: true, text: '' });
    expect(view('  \n ')).toMatchObject({ empty: true });
    expect(view('Subagent completed without a text response.')).toMatchObject({ empty: true });
    // The same sentence of a failed child is its error message: shown.
    expect(view('Subagent completed without a text response.', 'error').empty).toBeUndefined();
    expect(view('x‮y').text).toBe('x\\u{202E}y');
    const big = view(Array.from({ length: 6000 }, () => 'l').join('\n'));
    expect(big.text.split('\n')).toHaveLength(MAX_SUBAGENT_LINES);
    expect(big.more).toBe(1000);
    // An unknown time is not sent.
    expect(
      viewSubagentResult({ id: 'm', childID: 'c', state: 'cancelled', text: 't', at: 0 }),
    ).toEqual({ id: 'm', state: 'cancelled', text: 't' });
  });

  it('HTML, a code fence and a link in a result stay source text', () => {
    const body = '<img src=x onerror="alert(1)">\n```\n</pre>\n```\n[x](javascript:alert(1))';
    const view = viewSubagentResult({
      id: 'm',
      childID: 'ses_c',
      state: 'completed',
      text: wrapped('ses_c', 'completed', 'd', body),
      description: 'd',
      at: 1,
    });
    expect(view.text).toBe(body);
  });
});

describe('which result belongs to which call (resultsOfCall)', () => {
  const messages = (raw: Json[]): readonly Message[] => {
    const store = storeWith([DONE, { id: 'ses_d', outcome: 'succeeded' }], raw);
    return store.messages('ses_p');
  };

  it('0: a call without results; a message or call the list lacks; a call of another child', () => {
    const list = messages([callsRaw('msg_c', 1000, [['call_a', 'ses_c']])]);
    expect(resultsOfCall(list, 'msg_c', 'call_a', 'ses_c')).toEqual([]);
    expect(resultsOfCall(list, 'msg_x', 'call_a', 'ses_c')).toEqual([]);
    expect(resultsOfCall(list, 'msg_c', 'call_x', 'ses_c')).toEqual([]);
    expect(resultsOfCall(list, 'msg_c', 'call_a', 'ses_d')).toEqual([]);
    expect(resultsOfCall([], 'msg_c', 'call_a', 'ses_c')).toEqual([]);
  });

  it('1 and n: the results after the call, oldest first, of its child only', () => {
    const list = messages([
      callsRaw('msg_c', 1000, [['call_a', 'ses_c']]),
      resultRaw('msg_r1', 'ses_c', 'first', { created: 2000 }),
      resultRaw('msg_o', 'ses_d', 'of another child', { created: 2100 }),
      resultRaw('msg_r2', 'ses_c', 'second', { created: 2200, state: 'error' }),
    ]);
    expect(resultsOfCall(list, 'msg_c', 'call_a', 'ses_c').map((result) => result.id)).toEqual([
      'msg_r1',
      'msg_r2',
    ]);
  });

  it('a call that resumes the child gets the results after it; the call before keeps the earlier ones', () => {
    const list = messages([
      callsRaw('msg_c1', 1000, [['call_a', 'ses_c']]),
      resultRaw('msg_r1', 'ses_c', 'first'),
      callsRaw('msg_c2', 3000, [['call_b', 'ses_c']]),
      resultRaw('msg_r2', 'ses_c', 'second', { created: 4000 }),
      resultRaw('msg_r3', 'ses_c', 'third', { created: 5000 }),
    ]);
    expect(resultsOfCall(list, 'msg_c1', 'call_a', 'ses_c').map((result) => result.id)).toEqual([
      'msg_r1',
    ]);
    expect(resultsOfCall(list, 'msg_c2', 'call_b', 'ses_c').map((result) => result.id)).toEqual([
      'msg_r2',
      'msg_r3',
    ]);
  });

  it('two calls of one child in one message: the later one gets the results', () => {
    const list = messages([
      callsRaw('msg_c', 1000, [
        ['call_a', 'ses_c'],
        ['call_b', 'ses_c'],
      ]),
      resultRaw('msg_r1', 'ses_c', 'first'),
    ]);
    expect(resultsOfCall(list, 'msg_c', 'call_a', 'ses_c')).toEqual([]);
    expect(resultsOfCall(list, 'msg_c', 'call_b', 'ses_c')).toHaveLength(1);
  });

  it('a synthetic message that is no subagent result is not matched; the text is never read for an ID', () => {
    const bad: [string, Json][] = [
      ['no metadata', { ...(resultRaw('m1', 'ses_c', 'x') as object), metadata: undefined }],
      [
        'another source',
        resultRaw('m2', 'ses_c', 'x', {
          metadata: { source: 'other', childID: 'ses_c', state: 'completed' },
        }),
      ],
      [
        'no child',
        resultRaw('m3', 'ses_c', 'x', { metadata: { source: 'subagent', state: 'completed' } }),
      ],
      [
        'an empty child',
        resultRaw('m4', 'ses_c', 'x', {
          metadata: { source: 'subagent', childID: '', state: 'completed' },
        }),
      ],
      [
        'an unknown state',
        resultRaw('m5', 'ses_c', 'x', {
          metadata: { source: 'subagent', childID: 'ses_c', state: 'fine' },
        }),
      ],
      // The wrapper names ses_c, the metadata another child: the metadata decides.
      [
        'another child in the metadata',
        resultRaw('m6', 'ses_c', 'x', {
          metadata: { source: 'subagent', childID: 'ses_d', state: 'completed' },
        }),
      ],
    ];
    for (const [name, raw] of bad.slice(0, 5)) {
      const list = messages([callsRaw('msg_c', 1000, [['call_a', 'ses_c']]), raw]);
      expect(resultsOfCall(list, 'msg_c', 'call_a', 'ses_c'), name).toEqual([]);
    }
    const list = messages([callsRaw('msg_c', 1000, [['call_a', 'ses_c']]), bad[5]?.[1] ?? {}]);
    expect(resultsOfCall(list, 'msg_c', 'call_a', 'ses_c')).toEqual([]);
    expect(resultsOfCall(list, 'msg_c', 'call_a', 'ses_d')).toEqual([]);
  });

  it('reads a result: its child, state, description and time', () => {
    const [, result] = messages([
      callsRaw('msg_c', 1000, [['call_a', 'ses_c']]),
      resultRaw('msg_r1', 'ses_c', 'x', { state: 'cancelled', description: 'D', created: 2077 }),
    ]);
    expect(result && subagentResultOf(result)).toMatchObject({
      id: 'msg_r1',
      childID: 'ses_c',
      state: 'cancelled',
      description: 'D',
      at: 2077,
    });
  });
});

describe('the block of a call', () => {
  const call = [callsRaw('msg_c', 1000, [['call_a', 'ses_c']])];

  it('a call without a child yet is starting: its agent, task and prompt, no Open', () => {
    const store = storeWith([], [callsRaw('msg_c', 1000, [['call_a', undefined]])]);
    expect(blockOf(store)).toEqual({
      status: 'starting',
      agent: 'explore',
      task: 'Find it',
      prompt: 'Look.',
    });
  });

  it('a child that has not run yet is still starting; one that works counts up from its busy time', () => {
    const idle = storeWith([{ id: 'ses_c', agent: 'explore' }], call);
    expect(blockOf(idle)).toMatchObject({ status: 'starting', open: true });
    expect(blockOf(idle)?.since).toBeUndefined();
    const store = storeWith([], call);
    store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_p' }));
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
    expect(blockOf(store)).toMatchObject({ status: 'working', open: true });
    expect(blockOf(store)?.since).toBeGreaterThan(0);
  });

  it('a child that ended: its status, Open, and the usage of its tree once above 0', () => {
    const store = storeWith(
      [
        {
          ...DONE,
          tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0.5,
        },
        {
          id: 'ses_g',
          parentID: 'ses_c',
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0.25,
        },
      ],
      call,
    );
    const block = blockOf(store);
    expect(block).toMatchObject({ status: 'done', open: true });
    expect(block?.usage?.cost).toBeCloseTo(0.75);
    expect(block?.usage?.tokens.input).toBe(101);
    // No usage: none shown.
    expect(blockOf(storeWith([DONE], call))?.usage).toBeUndefined();
  });

  it.each([
    ['failed', 'failed'],
    ['interrupted', 'cancelled'],
  ] as const)('a child that %s has that status', (outcome, status) => {
    const store = storeWith([{ ...DONE, outcome }], call);
    expect(blockOf(store)?.status).toBe(status);
  });

  it('a child that is gone: deleted, no Open, the status of its last result', () => {
    const store = storeWith([], [...call, resultRaw('msg_r1', 'ses_c', 'x', { state: 'error' })]);
    const block = blockOf(store);
    expect(block).toMatchObject({ deleted: true, status: 'failed' });
    expect(block?.open).toBeUndefined();
    expect(block?.results).toHaveLength(1);
    // Without a result: OpenCode's delete cancels a working child (P6).
    expect(blockOf(storeWith([], call))).toMatchObject({ deleted: true, status: 'cancelled' });
  });

  it('a child of another tree is no child of this call: no Open, no status, no results', () => {
    const store = storeWith(
      [{ id: 'ses_x' }, { ...DONE, parentID: 'ses_x' }],
      [...call, resultRaw('msg_r1', 'ses_c', 'x')],
    );
    const block = blockOf(store);
    expect(block).toEqual({
      status: 'starting',
      agent: 'explore',
      task: 'Find it',
      prompt: 'Look.',
    });
  });

  it('a call that failed without a child: its message, cut, as the note', () => {
    const raw = callsRaw('msg_c', 1000, [['call_a', undefined]]) as {
      content: { state: Record<string, unknown> }[];
    };
    const state = raw.content[0]?.state ?? {};
    state.status = 'error';
    state.error = { type: 'unknown', message: 'Unknown agent: nobody' };
    const block = blockOf(storeWith([], [raw]));
    expect(block).toMatchObject({ status: 'failed', error: 'Unknown agent: nobody' });
    state.error = { type: 'unknown', message: 'x'.repeat(5000) };
    expect(blockOf(storeWith([], [raw]))?.error).toHaveLength(SUBAGENT_TASK_LENGTH + 1);
  });

  it("the agent of the input wins over the child's; names and prompts of any size are cut", () => {
    const long = callsRaw('msg_c', 1000, [
      [
        'call_a',
        'ses_c',
        {
          agent: 'a'.repeat(1000),
          description: 'b'.repeat(5000),
          prompt: Array.from({ length: 6000 }, () => 'p').join('\n'),
        },
      ],
    ]);
    const block = blockOf(storeWith([DONE], [long]));
    expect(block?.agent).toHaveLength(SUBAGENT_AGENT_LENGTH + 1);
    expect(block?.task).toHaveLength(SUBAGENT_TASK_LENGTH + 1);
    expect(block?.prompt?.split('\n')).toHaveLength(MAX_SUBAGENT_LINES);
    expect(block?.promptMore).toBe(1000);
    // No agent in the input: the child's own.
    const bare = callsRaw('msg_c', 1000, [['call_a', 'ses_c', {}]]);
    expect(blockOf(storeWith([DONE], [bare]))).toMatchObject({ agent: 'explore', open: true });
    expect(blockOf(storeWith([DONE], [bare]))?.prompt).toBeUndefined();
    // An empty prompt is the empty text.
    const empty = callsRaw('msg_c', 1000, [['call_a', 'ses_c', { prompt: '' }]]);
    expect(blockOf(storeWith([DONE], [empty]))?.prompt).toBe('');
  });

  it('the prompt escapes bidi controls and stays text', () => {
    const raw = callsRaw('msg_c', 1000, [['call_a', 'ses_c', { prompt: '<b>x</b>‮' }]]);
    expect(blockOf(storeWith([DONE], [raw]))?.prompt).toBe('<b>x</b>\\u{202E}');
  });

  it('0, 1 and n results; older ones past the limit are counted, not sent', () => {
    expect(blockOf(storeWith([DONE], call))?.results).toBeUndefined();
    const one = storeWith([DONE], [...call, resultRaw('msg_r1', 'ses_c', 'Found.')]);
    expect(blockOf(one)?.results).toEqual([
      { id: 'msg_r1', state: 'completed', text: 'Found.', at: 2000 },
    ]);
    expect(blockOf(one)?.omitted).toBeUndefined();
    const many = storeWith(
      [DONE],
      [
        ...call,
        ...Array.from({ length: MAX_SUBAGENT_RESULTS + 7 }, (_, index) =>
          resultRaw(
            `msg_r${String(index + 1).padStart(3, '0')}`,
            'ses_c',
            `Run ${String(index + 1)}`,
            { created: 2000 + index },
          ),
        ),
      ],
    );
    const block = blockOf(many);
    expect(block?.results).toHaveLength(MAX_SUBAGENT_RESULTS);
    expect(block?.omitted).toBe(7);
    // The newest are kept.
    expect(block?.results?.at(-1)?.id).toBe(
      `msg_r${String(MAX_SUBAGENT_RESULTS + 7).padStart(3, '0')}`,
    );
  });

  it('the row of the call keeps its own status, and no result is a message of its own', () => {
    const store = storeWith([DONE], [...call, resultRaw('msg_r1', 'ses_c', 'x')]);
    const views = store
      .messages('ses_p')
      .map((message) => viewMessage(message, format, store))
      .filter((view) => view !== undefined);
    expect(views.map((view) => view.id)).toEqual(['msg_c']);
    const part = views[0]?.parts?.[0];
    expect(part).toMatchObject({ kind: 'tool', status: 'completed', subagent: 'done', input: '' });
    expect(part?.kind === 'tool' && part.output).toBeUndefined();
  });
});

describe('a result that comes live', () => {
  const call = [callsRaw('msg_c', 1000, [['call_a', 'ses_c']])];
  /** An inbox item as OpenCode sends it: its text and metadata in `payload`. */
  const enqueue = (store: SessionStore, id: string, item: Json) =>
    store.applyEvent(ev('session.inbox.enqueued', { sessionID: 'ses_p', inboxID: id, item }));
  const deliver = (store: SessionStore, id: string, item: Json) => {
    enqueue(store, id, item);
    store.applyEvent(ev('session.inbox.delivered', { sessionID: 'ses_p', inboxID: id }));
  };
  const item = (body: string, metadata?: Json): Json => ({
    type: 'synthetic',
    delivery: 'steer',
    payload: {
      text: wrapped('ses_c', 'completed', 'Find it', body),
      description: 'Find it',
      metadata: metadata ?? {
        source: 'subagent',
        childID: 'ses_c',
        agent: 'explore',
        state: 'completed',
      },
    },
  });

  it('shows in the block of its call at once, and builds only that message again', () => {
    const store = storeWith(
      [DONE],
      [...call, callsRaw('msg_other', 1100, [['call_o', undefined]])],
    );
    const before = store.messageVersion('ses_p', 'msg_c');
    const other = store.messageVersion('ses_p', 'msg_other');
    expect(blockOf(store)?.results).toBeUndefined();
    deliver(store, 'msg_live', item('Found live.'));
    expect(blockOf(store)?.results).toEqual([
      expect.objectContaining({ id: 'msg_live', state: 'completed', text: 'Found live.' }),
    ]);
    expect(store.messageVersion('ses_p', 'msg_c')).not.toBe(before);
    expect(store.messageVersion('ses_p', 'msg_other')).toBe(other);
  });

  it('a synthetic item that is no result (a note, another source) leaves the history as it was', () => {
    const store = storeWith([DONE], call);
    deliver(store, 'msg_note', {
      type: 'synthetic',
      delivery: 'steer',
      payload: { text: 'a note' },
    });
    deliver(
      store,
      'msg_foreign',
      item('x', { source: 'other', childID: 'ses_c', state: 'completed' }),
    );
    expect(blockOf(store)?.results).toBeUndefined();
    expect(store.messages('ses_p').map((message) => message.id)).toEqual(['msg_c']);
  });

  it('a held synthetic item is no result until it is delivered', () => {
    const store = storeWith([DONE], call);
    enqueue(store, 'msg_h', item('x'));
    expect(blockOf(store)?.results).toBeUndefined();
  });

  it('the usage of the child moves the block of its call', () => {
    const store = storeWith([DONE], call);
    const before = store.messageVersion('ses_p', 'msg_c');
    store.applyEvent(
      ev('session.usage.updated', {
        sessionID: 'ses_c',
        cost: 0.3,
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    );
    expect(store.messageVersion('ses_p', 'msg_c')).not.toBe(before);
    expect(blockOf(store)?.usage?.cost).toBeCloseTo(0.3);
  });
});

describe('the part types', () => {
  it("a block has no input and no output of its own: the prompt and the results are the block's", () => {
    const store = storeWith([DONE], [callsRaw('msg_c', 1000, [['call_a', 'ses_c']])]);
    const message = store.messages('ses_p')[0];
    const part = message?.kind === 'assistant' ? (message.parts[0] as ToolPart) : undefined;
    expect(part?.name).toBe('subagent');
    const view = message && viewMessage(message, format, store);
    const tool = view?.parts?.[0];
    expect(tool).toMatchObject({ kind: 'tool', input: '' });
    expect(tool?.kind === 'tool' && 'output' in tool).toBe(false);
  });
});
