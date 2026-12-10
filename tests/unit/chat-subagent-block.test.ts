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
  SUBAGENT_PREVIEW_LENGTH,
  SUBAGENT_TASK_LENGTH,
  type ViewSubagentBlock,
} from '../../src/chat/protocol';
import {
  cutEscaped,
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

/** A snapshot of `ses_p`, these children (default parent `ses_p`) and these logs (oldest first). */
function snapshotOf(children: Child[], logs: Record<string, Json[]>) {
  return {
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
    messages: new Map(
      Object.entries(logs).map(([id, messages]) => [id, [...messages].reverse()] as const),
    ),
    inbox: new Map(),
  };
}

/** A store whose sessions `open` have a log; `logs` has the messages of each, oldest first. */
function storeWithLogs(
  children: Child[],
  logs: Record<string, Json[]>,
  open: string[] = ['ses_p'],
): SessionStore {
  const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
  store.registerOpenSessions(() => open);
  store.applySnapshot(snapshotOf(children, logs));
  return store;
}

/** A store whose session `ses_p` is open, with these children and messages. */
function storeWith(children: Child[], messages: Json[]): SessionStore {
  return storeWithLogs(children, { ses_p: messages });
}

/** The block of the first call of `msg_c`. */
function blockOf(
  store: SessionStore,
  messageID = 'msg_c',
  index = 0,
  sessionID = 'ses_p',
): ViewSubagentBlock | undefined {
  const message = store.messages(sessionID).find((each) => each.id === messageID);
  const view = message && viewMessage(message, format, store);
  const part = view?.parts?.[index];
  return part?.kind === 'tool' ? part.subagentBlock : undefined;
}

/** The blocks of every message of `ses_p`, oldest first; the number of them says how many calls. */
function blocksOf(store: SessionStore, sessionID = 'ses_p'): ViewSubagentBlock[] {
  const blocks: ViewSubagentBlock[] = [];
  for (const message of store.messages(sessionID)) {
    for (const part of viewMessage(message, format, store)?.parts ?? []) {
      if (part.kind === 'tool' && part.subagentBlock) blocks.push(part.subagentBlock);
    }
  }
  return blocks;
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
      });
    expect(view('Found.')).toEqual({ id: 'msg_r', state: 'completed', text: 'Found.' });
    expect(view('')).toMatchObject({ empty: true, text: '' });
    expect(view('  \n ')).toMatchObject({ empty: true });
    expect(view('Subagent completed without a text response.')).toMatchObject({ empty: true });
    // The same sentence of a failed child is its error message: shown.
    expect(view('Subagent completed without a text response.', 'error').empty).toBeUndefined();
    expect(view('x‮y').text).toBe('x\\u{202E}y');
    const big = view(Array.from({ length: 6000 }, () => 'l').join('\n'));
    expect(big.text.split('\n')).toHaveLength(MAX_SUBAGENT_LINES);
    expect(big.more).toBe(1000);
    // A result has no time: nothing in the view changes with when it came.
    expect(viewSubagentResult({ id: 'm', childID: 'c', state: 'cancelled', text: 't' })).toEqual({
      id: 'm',
      state: 'cancelled',
      text: 't',
    });
  });

  it('cuts before the bidi escapes are made and again after them, so no text is longer than the cut', () => {
    // Every character becomes eight: the first cut keeps 1 Mi characters, the second cuts the escapes.
    const controls = cutEscaped('‮'.repeat(MAX_SUBAGENT_LENGTH));
    expect(controls.text.length).toBeLessThanOrEqual(MAX_SUBAGENT_LENGTH);
    expect(controls.text.startsWith('\\u{202E}\\u{202E}')).toBe(true);
    expect(controls.more).toBeGreaterThan(0);
    // Past the cut they are never looked at.
    const late = cutEscaped(`${'a'.repeat(MAX_SUBAGENT_LENGTH)}‮`);
    expect(late.text).toBe('a'.repeat(MAX_SUBAGENT_LENGTH));
    expect(late.more).toBe(1);
    // A line both cuts went through is one line left out, not two.
    const oneLine = cutEscaped('\u202E'.repeat(MAX_SUBAGENT_LENGTH + 1));
    expect(oneLine.more).toBe(1);
    const lines = cutEscaped(`a\nb\n${'\u202E'.repeat(MAX_SUBAGENT_LENGTH + 1)}\nc`);
    expect(lines.more).toBe(2);
    // Short text with none stays as it is, and one with a control shows it.
    expect(cutEscaped('plain\ntext')).toEqual({ text: 'plain\ntext', more: 0 });
    expect(cutEscaped('a‮b').text).toBe('a\\u{202E}b');
  });

  it('a result is made once: the same result gives the same view', () => {
    const result = {
      id: 'm',
      childID: 'ses_c',
      state: 'completed' as const,
      text: wrapped('ses_c', 'completed', 'd', 'x'),
      description: 'd',
    };
    expect(viewSubagentResult(result)).toBe(viewSubagentResult(result));
    expect(viewSubagentResult({ ...result })).not.toBe(viewSubagentResult(result));
  });

  it('HTML, a code fence and a link in a result stay source text', () => {
    const body = '<img src=x onerror="alert(1)">\n```\n</pre>\n```\n[x](javascript:alert(1))';
    const view = viewSubagentResult({
      id: 'm',
      childID: 'ses_c',
      state: 'completed',
      text: wrapped('ses_c', 'completed', 'd', body),
      description: 'd',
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

  it('the agent, the task and the error show bidi controls as escapes too', () => {
    const raw = callsRaw('msg_c', 1000, [
      ['call_a', undefined, { agent: 'ex‮plore', description: 'ta⁦sk', prompt: 'p' }],
    ]) as { content: { state: Record<string, unknown> }[] };
    expect(blockOf(storeWith([], [raw]))).toMatchObject({
      agent: 'ex\\u{202E}plore',
      task: 'ta\\u{2066}sk',
    });
    const state = raw.content[0]?.state ?? {};
    state.status = 'error';
    state.error = { type: 'unknown', message: 'bad‮' };
    expect(blockOf(storeWith([], [raw]))?.error).toBe('bad\\u{202E}');
  });

  it('the prompt escapes bidi controls and stays text', () => {
    const raw = callsRaw('msg_c', 1000, [['call_a', 'ses_c', { prompt: '<b>x</b>‮' }]]);
    expect(blockOf(storeWith([DONE], [raw]))?.prompt).toBe('<b>x</b>\\u{202E}');
  });

  it('0, 1 and n results; older ones past the limit are counted, not sent', () => {
    expect(blockOf(storeWith([DONE], call))?.results).toBeUndefined();
    const one = storeWith([DONE], [...call, resultRaw('msg_r1', 'ses_c', 'Found.')]);
    expect(blockOf(one)?.results).toEqual([{ id: 'msg_r1', state: 'completed', text: 'Found.' }]);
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

  it('a held synthetic item (what a staged revert of the parent holds in its inbox) is no result until it is delivered', () => {
    const store = storeWith([DONE], call);
    enqueue(store, 'msg_h', item('x'));
    expect(blockOf(store)?.results).toBeUndefined();
  });

  it('5 results at once land in their block in the order they are delivered, one rebuild each', () => {
    const store = storeWith([DONE], call);
    const ids = ['msg_l1', 'msg_l2', 'msg_l3', 'msg_l4', 'msg_l5'];
    // All five are held first, as when five children end at once; the bodies name the order.
    ids.forEach((id, index) => enqueue(store, id, item(`Run ${String(index + 1)}`)));
    expect(blockOf(store)?.results).toBeUndefined();
    let version = store.messageVersion('ses_p', 'msg_c');
    ids.forEach((id, index) => {
      store.applyEvent(ev('session.inbox.delivered', { sessionID: 'ses_p', inboxID: id }));
      const next = store.messageVersion('ses_p', 'msg_c');
      expect(next, id).not.toBe(version);
      version = next;
      expect(blockOf(store)?.results?.map((result) => result.id)).toEqual(ids.slice(0, index + 1));
    });
    expect(blockOf(store)?.results?.map((result) => result.text)).toEqual([
      'Run 1',
      'Run 2',
      'Run 3',
      'Run 4',
      'Run 5',
    ]);
  });

  it('a resync replaces the result built live by the durable one: no duplicate, the same block', () => {
    const store = storeWith([DONE], [...call, callsRaw('msg_c2', 5000, [['call_b', 'ses_c']])]);
    deliver(store, 'msg_live', item('Found live.'));
    // The live result is after both calls: the block of the newest call has it.
    expect(blockOf(store, 'msg_c2')?.results?.map((result) => result.id)).toEqual(['msg_live']);
    store.applySnapshot(
      snapshotOf([DONE], {
        ses_p: [
          ...call,
          resultRaw('msg_live', 'ses_c', 'Found durable.', { created: 2500 }),
          callsRaw('msg_c2', 5000, [['call_b', 'ses_c']]),
        ],
      }),
    );
    // The durable message is dated before the second call: it moved to the block of the first.
    expect(store.messages('ses_p').map((message) => message.id)).toEqual([
      'msg_c',
      'msg_live',
      'msg_c2',
    ]);
    expect(blockOf(store)?.results).toEqual([
      expect.objectContaining({ id: 'msg_live', text: 'Found durable.' }),
    ]);
    expect(blockOf(store, 'msg_c2')?.results).toBeUndefined();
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

/** A child that ended well, with its own ID. */
const childOf = (id: string): Child => ({
  id,
  outcome: 'succeeded',
  agent: 'explore',
  time: { created: 1500, updated: 4210, busy: 1010, idle: 4210 },
});

/** A store whose child `ses_c` works, with these messages. */
function workingStore(messages: Json[]): SessionStore {
  const store = storeWith([], messages);
  store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_p' }));
  store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
  return store;
}

const pad = (index: number): string => String(index).padStart(3, '0');

describe('calls and results: 0, 1, n and very large', () => {
  it.each([0, 1, 5, 50])(
    '%i calls of different children in one answer: one block each, its own results',
    (n) => {
      const ids = Array.from({ length: n }, (_, index) => `ses_k${pad(index)}`);
      const store = storeWith(ids.map(childOf), [
        callsRaw(
          'msg_c',
          1000,
          ids.map((id, index) => [`call_${pad(index)}`, id] as [string, string]),
        ),
        ...ids.map((id, index) =>
          resultRaw(`msg_r${pad(index)}`, id, `Result ${String(index)}`, { created: 2000 + index }),
        ),
      ]);
      const blocks = blocksOf(store);
      expect(blocks).toHaveLength(n);
      blocks.forEach((block, index) => {
        expect(block, String(index)).toMatchObject({ status: 'done', open: true, current: true });
        expect(block.since).toBeUndefined();
        expect(block.results?.map((result) => result.id)).toEqual([`msg_r${pad(index)}`]);
      });
    },
  );

  it.each([2, 10])(
    'a child called %i times in one answer: the last call owns the results, the live time and the current mark',
    (n) => {
      const calls = Array.from(
        { length: n },
        (_, index) => [`call_${pad(index)}`, 'ses_c'] as [string, string],
      );
      const store = workingStore([
        callsRaw('msg_c', 1000, calls),
        resultRaw('msg_r1', 'ses_c', 'first run', { created: 2000 }),
      ]);
      const blocks = blocksOf(store);
      expect(blocks).toHaveLength(n);
      expect(blocks.filter((block) => block.current === true)).toHaveLength(1);
      expect(blocks.filter((block) => block.since !== undefined)).toHaveLength(1);
      expect(blocks.at(-1)).toMatchObject({ current: true, status: 'working' });
      expect(blocks.at(-1)?.since).toBeGreaterThan(0);
      expect(blocks.at(-1)?.results).toHaveLength(1);
      // The v0.2.0 rule for the status stays: every block naming the child shows it.
      for (const block of blocks) expect(block.status).toBe('working');
      for (const block of blocks.slice(0, -1)) {
        expect(block.current).toBeUndefined();
        expect(block.results).toBeUndefined();
      }
    },
  );

  it.each([2, 10])(
    'a child resumed over %i runs, a call each: one live timer, one current block, each block its own result',
    (n) => {
      const messages: Json[] = [];
      for (let run = 1; run <= n; run++) {
        messages.push(callsRaw(`msg_c${pad(run)}`, run * 1000, [[`call_${pad(run)}`, 'ses_c']]));
        // The last run goes on: it has no result yet.
        if (run < n) {
          messages.push(
            resultRaw(`msg_r${pad(run)}`, 'ses_c', `Run ${String(run)}`, {
              created: run * 1000 + 500,
            }),
          );
        }
      }
      const blocks = blocksOf(workingStore(messages));
      expect(blocks).toHaveLength(n);
      expect(blocks.filter((block) => block.current === true)).toHaveLength(1);
      expect(blocks.filter((block) => block.since !== undefined)).toHaveLength(1);
      expect(blocks.at(-1)).toMatchObject({ current: true, status: 'working' });
      blocks.slice(0, -1).forEach((block, index) => {
        expect(block.current).toBeUndefined();
        expect(block.since).toBeUndefined();
        expect(block.status).toBe('working');
        expect(block.results?.map((result) => result.id)).toEqual([`msg_r${pad(index + 1)}`]);
      });
    },
  );

  it('the call that ends the list is current once the child is done, and the earlier ones are not', () => {
    const store = storeWith(
      [DONE],
      [
        callsRaw('msg_c1', 1000, [['call_a', 'ses_c']]),
        resultRaw('msg_r1', 'ses_c', 'one', { created: 1500 }),
        callsRaw('msg_c2', 2000, [['call_b', 'ses_c']]),
        resultRaw('msg_r2', 'ses_c', 'two', { created: 2500 }),
      ],
    );
    expect(blocksOf(store).map((block) => block.current)).toEqual([undefined, true]);
  });

  it('50 results of 1 Mi characters and a usage event: the message stays under a fixed bound', () => {
    const big = 'x'.repeat(MAX_SUBAGENT_LENGTH);
    const store = storeWith(
      [DONE],
      [
        callsRaw('msg_c', 1000, [['call_a', 'ses_c']]),
        ...Array.from({ length: MAX_SUBAGENT_RESULTS }, (_, index) =>
          resultRaw(`msg_r${pad(index)}`, 'ses_c', big, { created: 2000 + index }),
        ),
      ],
    );
    const posted = (): string => {
      const message = store.messages('ses_p')[0];
      return JSON.stringify(message && viewMessage(message, format, store));
    };
    const usage = (cost: number) =>
      store.applyEvent(
        ev('session.usage.updated', {
          sessionID: 'ses_c',
          cost,
          tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
      );
    usage(0.1);
    const first = blockOf(store);
    const json = posted();
    // All texts together: 1 Mi, and each older result its preview at least.
    const bound = MAX_SUBAGENT_LENGTH + MAX_SUBAGENT_RESULTS * 2000;
    expect(json.length).toBeLessThan(bound);
    const results = first?.results ?? [];
    expect(results).toHaveLength(MAX_SUBAGENT_RESULTS);
    // The newest keeps its text whole; the older ones are cut to their preview, with the cut counted.
    expect(results.at(-1)?.text).toHaveLength(MAX_SUBAGENT_LENGTH);
    expect(results.at(-1)?.trimmed).toBeUndefined();
    for (const older of results.slice(0, -1)) {
      expect(older.text).toHaveLength(SUBAGENT_PREVIEW_LENGTH);
      expect(older.more).toBeGreaterThan(0);
      // The block's budget cut it: the page says where the rest is.
      expect(older.trimmed).toBe(true);
    }
    // A later usage event builds it again at the same size, and the newest view is not made again.
    usage(0.2);
    expect(posted().length).toBeLessThan(bound);
    const again = blockOf(store)?.results ?? [];
    expect(again.at(-1)).toBe(results.at(-1));
    // The older ones are cut once, not again at every usage event of the child.
    expect(again[0]).toBe(results[0]);
    expect(again[20]).toBe(results[20]);
  });

  it('an older result that is cut inside a line twice counts that line once', () => {
    const store = storeWith(
      [DONE],
      [
        callsRaw('msg_c', 1000, [['call_a', 'ses_c']]),
        resultRaw('msg_r1', 'ses_c', `x\nx\n${'y'.repeat(MAX_SUBAGENT_LENGTH + 5)}`, {
          created: 2000,
        }),
        resultRaw('msg_r2', 'ses_c', 'z'.repeat(MAX_SUBAGENT_LENGTH), { created: 2001 }),
      ],
    );
    const [older, newest] = blockOf(store)?.results ?? [];
    expect(newest?.trimmed).toBeUndefined();
    expect(older).toMatchObject({ trimmed: true, more: 1 });
    expect(older?.text).toHaveLength(SUBAGENT_PREVIEW_LENGTH);
    expect(older?.text.startsWith('x\nx\ny')).toBe(true);
  });

  it('three results of a little over half of 1 Mi characters: the newest whole, the middle one cut to what is left, the oldest to its preview', () => {
    const half = 'y'.repeat(MAX_SUBAGENT_LENGTH / 2 + 10);
    const store = storeWith(
      [DONE],
      [
        callsRaw('msg_c', 1000, [['call_a', 'ses_c']]),
        resultRaw('msg_r1', 'ses_c', half, { created: 2000 }),
        resultRaw('msg_r2', 'ses_c', half, { created: 2001 }),
        resultRaw('msg_r3', 'ses_c', half, { created: 2002 }),
      ],
    );
    const lengths = blockOf(store)?.results?.map((result) => result.text.length);
    expect(lengths).toEqual([
      SUBAGENT_PREVIEW_LENGTH,
      MAX_SUBAGENT_LENGTH - (MAX_SUBAGENT_LENGTH / 2 + 10),
      MAX_SUBAGENT_LENGTH / 2 + 10,
    ]);
  });
});

describe('one text budget for all the blocks of a message (issue 318)', () => {
  const KI = 1024;
  /** One message with `n` calls of `n` children, each with a prompt and a result of `size` characters. */
  function messageStore(n: number, size: number, unit = 'x'): SessionStore {
    const text = unit.repeat(size);
    const ids = Array.from({ length: n }, (_, index) => `ses_k${pad(index)}`);
    return storeWith(ids.map(childOf), [
      callsRaw(
        'msg_c',
        1000,
        ids.map(
          (id, index) =>
            [
              `call_${pad(index)}`,
              id,
              { agent: 'explore', description: 'Find it', prompt: text },
            ] as [string, string, Json],
        ),
      ),
      ...ids.map((id, index) =>
        resultRaw(`msg_r${pad(index)}`, id, text, { created: 2000 + index }),
      ),
    ]);
  }

  const usageOf = (store: SessionStore, id: string, cost: number) =>
    store.applyEvent(
      ev('session.usage.updated', {
        sessionID: id,
        cost,
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    );

  const posted = (store: SessionStore): string => {
    const message = store.messages('ses_p')[0];
    return JSON.stringify(message && viewMessage(message, format, store));
  };

  /** The text of the results and prompts of all blocks, in UTF-16 units. */
  const textOf = (blocks: ViewSubagentBlock[]): number =>
    blocks.reduce(
      (sum, block) =>
        sum +
        (block.prompt?.length ?? 0) +
        (block.results ?? []).reduce((inner, result) => inner + result.text.length, 0),
      0,
    );

  /** The text budget and the preview every older prompt and result keeps; JSON adds a little per block. */
  const bound = (n: number, perChar = 1): number =>
    perChar * (MAX_SUBAGENT_LENGTH + n * 2 * SUBAGENT_PREVIEW_LENGTH) + n * 4000 + 2000;

  it.each([0, 1, 5, 50])(
    '%i calls of 0, 1 Ki and 1 Mi characters: the posted message stays under a fixed bound',
    (n) => {
      for (const size of [0, KI, MAX_SUBAGENT_LENGTH]) {
        const store = messageStore(n, size);
        const label = `${String(n)} x ${String(size)}`;
        expect(posted(store).length, label).toBeLessThan(bound(n));
        const blocks = blocksOf(store);
        expect(blocks, label).toHaveLength(n);
        expect(textOf(blocks), label).toBeLessThanOrEqual(
          MAX_SUBAGENT_LENGTH + n * 2 * SUBAGENT_PREVIEW_LENGTH,
        );
        // A usage event of the first and of the last child builds the message again, at the same size.
        for (const index of n === 0 ? [] : [0, n - 1]) {
          usageOf(store, `ses_k${pad(index)}`, 0.1);
          expect(posted(store).length, label).toBeLessThan(bound(n));
        }
      }
    },
  );

  it('1 Ki texts: 50 calls fit the budget, nothing is cut or marked', () => {
    const blocks = blocksOf(messageStore(50, KI));
    expect(blocks).toHaveLength(50);
    for (const block of blocks) {
      expect(block.prompt).toHaveLength(KI);
      expect(block.promptMore).toBeUndefined();
      expect(block.results?.[0]?.text).toHaveLength(KI);
      expect(block.results?.[0]?.trimmed).toBeUndefined();
    }
  });

  it('50 calls with 1 Mi: the newest block keeps its result, every older one its preview, marked and counted', () => {
    const blocks = blocksOf(messageStore(50, MAX_SUBAGENT_LENGTH));
    const newest = blocks.at(-1);
    expect(newest?.results?.[0]?.text).toHaveLength(MAX_SUBAGENT_LENGTH);
    expect(newest?.results?.[0]?.trimmed).toBeUndefined();
    // Its prompt gets what the result left: the preview.
    expect(newest?.prompt).toHaveLength(SUBAGENT_PREVIEW_LENGTH);
    for (const block of blocks.slice(0, -1)) {
      const result = block.results?.[0];
      expect(result?.text).toHaveLength(SUBAGENT_PREVIEW_LENGTH);
      expect(result?.trimmed).toBe(true);
      expect(result?.more).toBeGreaterThan(0);
      expect(block.prompt).toHaveLength(SUBAGENT_PREVIEW_LENGTH);
      expect(block.promptMore).toBeGreaterThan(0);
    }
  });

  it('20 calls of 100 Ki: the newest blocks keep their text, the older shrink towards the preview, newest first', () => {
    const blocks = blocksOf(messageStore(20, 100 * KI));
    const lengths = blocks.map((block) => block.results?.[0]?.text.length ?? 0);
    // Oldest to newest: never longer than a newer one.
    for (let index = 1; index < lengths.length; index++) {
      expect(lengths[index], String(index)).toBeGreaterThanOrEqual(lengths[index - 1] ?? 0);
    }
    expect(lengths.at(-1)).toBe(100 * KI);
    expect(lengths[0]).toBe(SUBAGENT_PREVIEW_LENGTH);
    expect(textOf(blocks)).toBeLessThanOrEqual(
      MAX_SUBAGENT_LENGTH + 20 * 2 * SUBAGENT_PREVIEW_LENGTH,
    );
  });

  it('control characters: the JSON of the message stays under 6 times the text bound', () => {
    // One control character becomes six in JSON (`\u0001`).
    const store = messageStore(50, MAX_SUBAGENT_LENGTH, '\u0001');
    expect(posted(store).length).toBeLessThan(bound(50, 6));
    usageOf(store, 'ses_k000', 0.1);
    expect(posted(store).length).toBeLessThan(bound(50, 6));
  });

  it('a usage event builds the message again: the cut views of the older results are not made again', () => {
    const store = messageStore(50, MAX_SUBAGENT_LENGTH);
    const first = blocksOf(store);
    usageOf(store, 'ses_k000', 0.1);
    usageOf(store, 'ses_k049', 0.1);
    const again = blocksOf(store);
    for (const index of [0, 1, 25, 48, 49]) {
      expect(again[index]?.results?.[0], String(index)).toBe(first[index]?.results?.[0]);
    }
  });

  it('the results of two blocks share the budget: the later call keeps its text, the earlier gets the preview', () => {
    const half = 'y'.repeat(MAX_SUBAGENT_LENGTH / 2);
    const store = storeWith(
      [childOf('ses_a'), childOf('ses_b')],
      [
        callsRaw('msg_c', 1000, [
          ['call_a', 'ses_a', { prompt: 'a' }],
          ['call_b', 'ses_b', { prompt: 'b' }],
        ]),
        resultRaw('msg_ra', 'ses_a', half, { created: 2000 }),
        resultRaw('msg_rb', 'ses_b', half, { created: 2001 }),
        resultRaw('msg_rb2', 'ses_b', half, { created: 2002 }),
      ],
    );
    const [a, b] = blocksOf(store);
    expect(b?.results?.map((result) => result.text.length)).toEqual([
      MAX_SUBAGENT_LENGTH / 2,
      MAX_SUBAGENT_LENGTH / 2,
    ]);
    expect(a?.results?.map((result) => result.text.length)).toEqual([SUBAGENT_PREVIEW_LENGTH]);
    expect(a?.results?.[0]?.trimmed).toBe(true);
    // A short prompt is never cut.
    expect(a?.prompt).toBe('a');
    expect(b?.prompt).toBe('b');
  });
});

describe('a child in a tree of depth 2', () => {
  const grandchild: Child = { ...childOf('ses_g'), parentID: 'ses_c' };
  const logs = {
    ses_p: [callsRaw('msg_c', 1000, [['call_a', 'ses_c']])],
    ses_c: [
      callsRaw('msg_cc', 1100, [['call_g', 'ses_g']]),
      resultRaw('msg_rg', 'ses_g', 'deep', { created: 1500 }),
    ],
  };

  it("the block in a child's own chat shows its own child: status, Open, results", () => {
    const store = storeWithLogs([DONE, grandchild], logs, ['ses_p', 'ses_c']);
    expect(blockOf(store, 'msg_cc', 0, 'ses_c')).toMatchObject({
      status: 'done',
      open: true,
      current: true,
      results: [expect.objectContaining({ id: 'msg_rg', text: 'deep' })],
    });
    // The root's block says nothing of the grandchild's result.
    expect(blockOf(store)?.results).toBeUndefined();
  });

  it("a grandchild whose parent is not the chat's session is no child of this call", () => {
    const store = storeWithLogs([DONE, { ...grandchild, parentID: 'ses_p' }], logs, [
      'ses_p',
      'ses_c',
    ]);
    const block = blockOf(store, 'msg_cc', 0, 'ses_c');
    expect(block?.open).toBeUndefined();
    expect(block?.results).toBeUndefined();
  });

  it("the usage of a grandchild moves the root's block and the child's, and counts in both", () => {
    const store = storeWithLogs([DONE, grandchild], logs, ['ses_p', 'ses_c']);
    const root = store.messageVersion('ses_p', 'msg_c');
    const child = store.messageVersion('ses_c', 'msg_cc');
    expect(blockOf(store)?.usage).toBeUndefined();
    store.applyEvent(
      ev('session.usage.updated', {
        sessionID: 'ses_g',
        cost: 0.4,
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    );
    expect(store.messageVersion('ses_p', 'msg_c')).not.toBe(root);
    expect(store.messageVersion('ses_c', 'msg_cc')).not.toBe(child);
    expect(blockOf(store)?.usage?.cost).toBeCloseTo(0.4);
    expect(blockOf(store, 'msg_cc', 0, 'ses_c')?.usage?.cost).toBeCloseTo(0.4);
  });
});

describe('which block of a child is current: the edge cases', () => {
  const calls = (...ids: (string | undefined)[]): Json[] =>
    ids.flatMap((child, index) => [
      callsRaw(`msg_c${String(index + 1)}`, 1000 + index * 1000, [
        [`call_${String(index + 1)}`, child],
      ]),
      resultRaw(`msg_r${String(index + 1)}`, 'ses_c', `Run ${String(index + 1)}`, {
        created: 1500 + index * 1000,
        state: index === 1 ? 'error' : 'completed',
      }),
    ]);

  it('a deleted child: the newest block keeps `current` and the state of its last result, an earlier one its own', () => {
    const blocks = blocksOf(storeWith([], calls('ses_c', 'ses_c')));
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ deleted: true, status: 'done' });
    expect(blocks[0]?.current).toBeUndefined();
    expect(blocks[0]?.results?.map((result) => result.id)).toEqual(['msg_r1']);
    expect(blocks[1]).toMatchObject({ deleted: true, status: 'failed', current: true });
    expect(blocks[1]?.results?.map((result) => result.id)).toEqual(['msg_r2']);
    expect(blocks.some((block) => block.since !== undefined)).toBe(false);
  });

  it('a child of another tree is no child of any call: no `current`, no live time, no results', () => {
    const store = storeWith([{ ...DONE, parentID: 'ses_x' }], calls('ses_c', 'ses_c'));
    for (const block of blocksOf(store)) {
      expect(block.current).toBeUndefined();
      expect(block.since).toBeUndefined();
      expect(block.results).toBeUndefined();
      expect(block.open).toBeUndefined();
    }
  });

  it('a newer call that has no child yet leaves the earlier call current', () => {
    const blocks = blocksOf(
      workingStore([
        ...calls('ses_c').slice(0, 2),
        callsRaw('msg_c2', 3000, [['call_2', undefined]]),
      ]),
    );
    expect(blocks.map((block) => block.current)).toEqual([true, undefined]);
    expect(blocks[0]?.since).toBeGreaterThan(0);
    expect(blocks[1]?.since).toBeUndefined();
  });

  it('the event that makes a later call name the child moves `current` to it, and builds the earlier block again', () => {
    const store = workingStore([
      ...calls('ses_c').slice(0, 2),
      callsRaw('msg_c2', 3000, [['call_2', undefined]]),
    ]);
    expect(blockOf(store, 'msg_c1')).toMatchObject({ current: true });
    expect(blockOf(store, 'msg_c1')?.since).toBeGreaterThan(0);
    const before = store.messageVersion('ses_p', 'msg_c1');
    store.applyEvent(
      ev('session.tool.progress', {
        sessionID: 'ses_p',
        assistantMessageID: 'msg_c2',
        id: 'call_2',
        metadata: { sessionID: 'ses_c' },
      }),
    );
    expect(store.messageVersion('ses_p', 'msg_c1')).not.toBe(before);
    expect(blockOf(store, 'msg_c1')?.current).toBeUndefined();
    expect(blockOf(store, 'msg_c1')?.since).toBeUndefined();
    expect(blockOf(store, 'msg_c2')).toMatchObject({ current: true });
    expect(blockOf(store, 'msg_c2')?.since).toBeGreaterThan(0);
    // The same child named again (the success event) changes nothing more.
    const after = store.messageVersion('ses_p', 'msg_c1');
    store.applyEvent(
      ev('session.tool.success', {
        sessionID: 'ses_p',
        assistantMessageID: 'msg_c2',
        id: 'call_2',
        content: [],
        metadata: { sessionID: 'ses_c' },
      }),
    );
    expect(store.messageVersion('ses_p', 'msg_c1')).toBe(after);
  });

  it('an earlier block of a child that works has neither a live time nor a duration', () => {
    const store = workingStore(calls('ses_c', 'ses_c').slice(0, 3));
    const message = store.messages('ses_p').find((each) => each.id === 'msg_c1');
    const part = message && viewMessage(message, format, store)?.parts?.[0];
    expect(part).toMatchObject({ kind: 'tool', subagent: 'working' });
    expect(part?.kind === 'tool' && part.duration).toBeFalsy();
    expect(part?.kind === 'tool' && part.subagentBlock?.since).toBeUndefined();
  });

  it('an own agent of "" is no agent, a name of the call wins', () => {
    const call = [callsRaw('msg_c', 1000, [['call_a', 'ses_c', { prompt: 'p' }]])];
    expect(blockOf(storeWith([{ ...DONE, agent: '' }], call))?.agent).toBeUndefined();
    expect(blockOf(storeWith([{ ...DONE, agent: 'explore' }], call))?.agent).toBe('explore');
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
