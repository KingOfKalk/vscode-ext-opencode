// SPEC-API-09, #444: from OpenCode 2.4.5 on (opencode#68097) a history read or snapshot taken
// mid-step holds the text a part streamed so far, and the events that waited while it was read
// begin with deltas it already holds. The replay skips those, so every character shows once.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import type { AssistantMessage, TextPart } from '../../src/store/model';
import { coveredDeltas } from '../../src/store/overlap';
import { type Snapshot, SessionStore } from '../../src/store/store';

const log = { debug: vi.fn<(m: string) => void>(), warn: vi.fn<(m: string) => void>() };
let store: SessionStore;
let counter = 0;
const open = new Set<string>();

function ev(type: string, data: Json = {}): ApiEvent {
  counter++;
  return {
    type,
    id: `evt_${String(counter)}`,
    created: 1_000 + counter,
    data,
    raw: { type, data },
  };
}

const base = { sessionID: 'ses_1', assistantMessageID: 'msg_a', ordinal: 0 };
const delta = (text: string, kind: 'text' | 'reasoning' = 'text') =>
  ev(`session.${kind}.delta`, { ...base, delta: text });
const deltas = (...texts: string[]) => texts.map((text) => delta(text));

const SESSION: Json = {
  id: 'ses_1',
  projectID: 'p',
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 100, updated: 200 },
  location: { directory: '/work' },
};

/** The message in flight as a read mid-step returns it: the open text part holds `text`. */
const inFlight = (text: string, reasoning?: string): Json => ({
  id: 'msg_a',
  type: 'assistant',
  time: { created: 5 },
  content: [
    ...(reasoning === undefined ? [] : [{ type: 'reasoning', text: reasoning }]),
    { type: 'text', text },
  ],
});

const snapshot = (message: Json): Snapshot => ({
  sessions: [SESSION],
  active: { ses_1: { type: 'busy' } },
  permissions: [],
  forms: [],
  messages: new Map([['ses_1', [message]]]),
  inbox: new Map(),
});

const assistant = (): AssistantMessage => {
  const message = store.messages('ses_1').find((m) => m.id === 'msg_a');
  if (message?.kind !== 'assistant') throw new Error('no answer');
  return message;
};
const part = (kind: 'text' | 'reasoning' = 'text') =>
  assistant().parts.find((entry) => entry.kind === kind) as TextPart;

/** A session that works, its step started; `seen` streamed live before the read if given. */
function working(seen?: string[]): void {
  if (seen) open.add('ses_1');
  store.applyEvent(ev('session.created', { sessionID: 'ses_1', projectID: 'p' }));
  store.applyEvent(ev('session.execution.started', { sessionID: 'ses_1' }));
  store.applyEvent(ev('session.step.started', { ...base, started: 5 }));
  if (seen) {
    store.applyEvent(ev('session.text.started', base));
    for (const text of seen) store.applyEvent(delta(text));
  }
}

/** The history load of a chat editor: the read, then the events that waited, in one batch. */
function load(message: Json, held: ApiEvent[]): void {
  open.add('ses_1');
  store.batch(() => {
    store.applyHistory('ses_1', [message], []);
    store.replay(held);
  });
}

/** A resync: the snapshot, then the stream's buffer, in one batch. */
function resync(message: Json, buffer: ApiEvent[]): void {
  store.batch(() => {
    store.applySnapshot(snapshot(message));
    store.replay(buffer);
  });
}

beforeEach(() => {
  open.clear();
  store = new SessionStore(log);
  store.registerOpenSessions(() => open);
  log.debug.mockClear();
  log.warn.mockClear();
  counter = 0;
});

describe('a history read mid-step, the editor opened then (no text seen before)', () => {
  it('0 replayed deltas: the text of the read, no gap', () => {
    working();
    load(inFlight('Hello world'), []);
    expect(part()).toMatchObject({ text: 'Hello world', state: 'streaming' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('0 of 1 replayed deltas held by the read: appended', () => {
    working();
    load(inFlight('Hello world'), deltas('!'));
    expect(part().text).toBe('Hello world!');
  });

  it('1 replayed delta held by the read: skipped', () => {
    working();
    load(inFlight('Hello world'), deltas('world'));
    expect(part().text).toBe('Hello world');
    expect(part()).not.toHaveProperty('gap');
  });

  it('n replayed deltas held, the rest not: each character once', () => {
    working();
    load(inFlight('Hello brave new world'), deltas('brave ', 'new ', 'world', '!', ' Bye.'));
    expect(part()).toMatchObject({ text: 'Hello brave new world! Bye.', state: 'streaming' });
    expect(part()).not.toHaveProperty('gap');
    // Live deltas after the replay append as before.
    store.applyEvent(delta(' Again.'));
    expect(part().text).toBe('Hello brave new world! Bye. Again.');
  });

  it('an empty read (OpenCode 2.4.4 and earlier): a gap, and the replayed deltas are the rest', () => {
    working();
    load(inFlight(''), deltas('world', '!'));
    expect(part()).toMatchObject({ text: 'world!', state: 'streaming', gap: true });
    store.applyEvent(ev('session.text.ended', { ...base, text: 'Hello world!' }));
    expect(part()).toMatchObject({ text: 'Hello world!', state: 'done' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('two counts that fit (a delta repeats the end by chance): a gap until the end brings the text', () => {
    working();
    // "x a a" could hold " a" or " a a" of the replayed deltas.
    load(inFlight('x a a'), deltas(' a', ' a', ' a', '!'));
    expect(part()).toMatchObject({ text: ' a a a!', gap: true });
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('shown with a gap (4 deltas)'));
    store.applyEvent(ev('session.text.ended', { ...base, text: 'x a a a!' }));
    expect(part()).toMatchObject({ text: 'x a a a!', state: 'done' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('reasoning: a read mid-step has none of its text (no OpenCode version fills it), so it keeps its gap', () => {
    working();
    load(inFlight('', ''), [delta('Thinking', 'reasoning')]);
    expect(part('reasoning')).toMatchObject({ text: 'Thinking', gap: true });
  });

  it('a text that ended before the read: its own late deltas and its end change nothing', () => {
    working();
    load(
      {
        id: 'msg_a',
        type: 'assistant',
        time: { created: 5 },
        content: [{ type: 'text', text: 'Hello world', time: { created: 5, completed: 6 } }],
      },
      [...deltas('world'), ev('session.text.ended', { ...base, text: 'Hello world' })],
    );
    expect(part()).toMatchObject({ text: 'Hello world', state: 'done' });
  });

  it('a very long text: 100,000 characters in 1,000 deltas, 600 read, 200 of them replayed', () => {
    const pieces = Array.from({ length: 1_000 }, (_, i) => String(i).padStart(4, '0').repeat(25));
    const full = pieces.join('');
    expect(full).toHaveLength(100_000);
    working();
    load(inFlight(pieces.slice(0, 600).join('')), deltas(...pieces.slice(400)));
    expect(part().text).toBe(full);
    expect(part()).not.toHaveProperty('gap');
  });
});

describe('a history read mid-step of a text this window saw stream', () => {
  it('starts the replay where the seen text ends: none held', () => {
    working(['ha']);
    load(inFlight('ha'), deltas('ha', '!'));
    // "ha" repeats the end of the read by chance, yet the read holds only what was seen.
    expect(part().text).toBe('haha!');
    expect(part()).not.toHaveProperty('gap');
  });

  it('starts the replay where the seen text ends: n held', () => {
    working(['Hello ']);
    load(inFlight('Hello brave new world'), deltas('brave ', 'new ', 'world', '!'));
    expect(part().text).toBe('Hello brave new world!');
  });

  it('replayed deltas that do not fit the read: a gap, never glued text', () => {
    working(['Hello ']);
    load(inFlight('Hello world'), deltas('there', '!'));
    expect(part()).toMatchObject({ text: 'there!', gap: true });
  });

  it('fewer replayed deltas than the read holds: all of them skipped', () => {
    working(['Hello ']);
    load(inFlight('Hello brave world'), deltas('brave '));
    expect(part().text).toBe('Hello brave world');
  });
});

describe('a resync mid-step (the stream dropped, deltas were missed)', () => {
  it('keeps the text of the snapshot without a gap and skips the buffered deltas it holds', () => {
    working(['Hello ']);
    resync(inFlight('Hello brave new world'), deltas('new ', 'world', '!'));
    expect(part()).toMatchObject({ text: 'Hello brave new world!', state: 'streaming' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('with 0 buffered deltas', () => {
    working(['Hello ']);
    resync(inFlight('Hello brave'), []);
    expect(part()).toMatchObject({ text: 'Hello brave', state: 'streaming' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('an empty snapshot (OpenCode 2.4.4 and earlier): the streamed text goes, a gap', () => {
    working(['Hello ']);
    resync(inFlight(''), deltas('world'));
    expect(part()).toMatchObject({ text: 'world', gap: true });
  });

  it('the instance ends before `.ended`: the text stays once, incomplete, also after the next snapshot', () => {
    working(['Hello ']);
    resync(inFlight('Hello brave new world'), deltas('new ', 'world', '!'));
    store.instanceEnded();
    expect(part()).toMatchObject({ text: 'Hello brave new world!', state: 'incomplete' });
    // The next instance has the step unsaved: the longer text, the one shown, stays.
    resync(inFlight(''), []);
    expect(part()).toMatchObject({ text: 'Hello brave new world!', state: 'incomplete' });
    expect(part()).not.toHaveProperty('gap');
  });
});

describe('the replay without a read before it', () => {
  it('applies every delta, as `applyEvent` does (a history that could not be fetched)', () => {
    working(['Hello ']);
    store.replay(deltas('world'));
    expect(part().text).toBe('Hello world');
  });

  it('forgets the read after one replay: a later one skips nothing', () => {
    working();
    load(inFlight('Hello world'), deltas('world'));
    store.replay(deltas(' world'));
    expect(part().text).toBe('Hello world world');
  });
});

describe('coveredDeltas', () => {
  it('counts from a known start: 0, 1, n, all, a mismatch', () => {
    expect(coveredDeltas({ text: 'ab', from: 2 }, ['c'])).toBe(0);
    expect(coveredDeltas({ text: 'abc', from: 2 }, ['c', 'd'])).toBe(1);
    expect(coveredDeltas({ text: 'abcde', from: 1 }, ['bc', 'de', 'f'])).toBe(2);
    expect(coveredDeltas({ text: 'abcde', from: 1 }, ['bc'])).toBe(1);
    expect(coveredDeltas({ text: 'abcde', from: 1 }, ['bx'])).toBeUndefined();
    // A delta across the end of the read: the guarantee does not hold.
    expect(coveredDeltas({ text: 'abc', from: 1 }, ['bcd'])).toBeUndefined();
  });

  it('counts without a start: none, one count that fits, two that fit', () => {
    expect(coveredDeltas({ text: 'abc' }, [])).toBe(0);
    expect(coveredDeltas({ text: 'abc' }, ['d'])).toBe(0);
    expect(coveredDeltas({ text: 'abc' }, ['b', 'c', 'd'])).toBe(2);
    expect(coveredDeltas({ text: 'abc' }, ['abc', 'd'])).toBe(1);
    expect(coveredDeltas({ text: 'aa' }, ['a', 'a', 'b'])).toBeUndefined();
    // Longer than the read: not held.
    expect(coveredDeltas({ text: 'ab' }, ['xab'])).toBe(0);
  });
});
