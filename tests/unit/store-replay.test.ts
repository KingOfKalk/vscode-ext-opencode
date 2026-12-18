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

/**
 * A session that works, its step started. `started`: the stream brought the text part's start (it
 * is counted, in every session); `seen`: then these deltas; `open`: its chat editor is open then.
 */
function working(options: { started?: boolean; seen?: string[]; open?: boolean } = {}): void {
  if (options.open) open.add('ses_1');
  store.applyEvent(ev('session.created', { sessionID: 'ses_1', projectID: 'p' }));
  store.applyEvent(ev('session.execution.started', { sessionID: 'ses_1' }));
  store.applyEvent(ev('session.step.started', { ...base, started: 5 }));
  if (options.started) store.applyEvent(ev('session.text.started', base));
  for (const text of options.seen ?? []) store.applyEvent(delta(text));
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

describe('the editor opens mid-answer: the stream brought the part from its start (counted)', () => {
  it('0 replayed deltas: the text of the read, no gap', () => {
    working({ started: true, seen: ['Hello ', 'world'] });
    load(inFlight('Hello world'), []);
    expect(part()).toMatchObject({ text: 'Hello world', state: 'streaming' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('none of the replayed deltas held by the read: all appended', () => {
    working({ started: true, seen: ['Hello ', 'world'] });
    load(inFlight('Hello world'), deltas('!'));
    expect(part().text).toBe('Hello world!');
  });

  it('1 replayed delta held by the read: skipped', () => {
    working({ started: true, seen: ['Hello '] });
    load(inFlight('Hello world'), deltas('world'));
    expect(part().text).toBe('Hello world');
    expect(part()).not.toHaveProperty('gap');
  });

  it('n replayed deltas held, the rest not: each character once, and live deltas go on', () => {
    working({ started: true, seen: ['Hello '] });
    load(inFlight('Hello brave new world'), deltas('brave ', 'new ', 'world', '!', ' Bye.'));
    expect(part()).toMatchObject({ text: 'Hello brave new world! Bye.', state: 'streaming' });
    expect(part()).not.toHaveProperty('gap');
    store.applyEvent(delta(' Again.'));
    expect(part().text).toBe('Hello brave new world! Bye. Again.');
  });

  it('a delta that repeats the end of the read by chance is not skipped', () => {
    working({ started: true, seen: ['ha'] });
    load(inFlight('ha'), deltas('ha', '!'));
    expect(part().text).toBe('haha!');
    expect(part()).not.toHaveProperty('gap');
  });

  it('a repeat at the end, part of it held: exactly the held ones skipped', () => {
    working({ started: true, seen: ['count: 1'] });
    load(inFlight('count: 10'), deltas('0', '0', ' items'));
    expect(part().text).toBe('count: 100 items');
  });

  it('fewer replayed deltas than the read holds: all of them skipped', () => {
    working({ started: true, seen: ['Hello '] });
    load(inFlight('Hello brave world'), deltas('brave '));
    expect(part().text).toBe('Hello brave world');
  });

  it('replayed deltas that do not fit the read: a gap, never glued text', () => {
    working({ started: true, seen: ['Hello '] });
    load(inFlight('Hello world'), deltas('there', '!'));
    expect(part()).toMatchObject({ text: 'there!', gap: true });
  });

  it('a read shorter than what the stream brought (no OpenCode does that): a gap', () => {
    working({ started: true, seen: ['Hello ', 'world'] });
    load(inFlight('Hello'), deltas('!'));
    expect(part()).toMatchObject({ text: '!', gap: true });
  });

  it('the editor was open from the start: the same count', () => {
    working({ open: true, started: true, seen: ['Hello '] });
    expect(part().text).toBe('Hello ');
    load(inFlight('Hello brave new world'), deltas('brave ', 'new ', 'world', '!'));
    expect(part().text).toBe('Hello brave new world!');
  });

  it('the part started while the history was read: its replayed start counts from 0', () => {
    working();
    load(inFlight('Hel'), [ev('session.text.started', base), ...deltas('Hel', 'lo')]);
    expect(part().text).toBe('Hello');
    expect(part()).not.toHaveProperty('gap');
  });

  it('a very long text: 100,000 characters in 1,000 deltas, 600 read, 200 of them replayed', () => {
    const pieces = Array.from({ length: 1_000 }, (_, i) => String(i).padStart(4, '0').repeat(25));
    const full = pieces.join('');
    expect(full).toHaveLength(100_000);
    working({ started: true, seen: pieces.slice(0, 400) });
    load(inFlight(pieces.slice(0, 600).join('')), deltas(...pieces.slice(400)));
    expect(part().text).toBe(full);
    expect(part()).not.toHaveProperty('gap');
  });

  it('an empty read (OpenCode 2.4.4 and earlier): a gap, and the replayed deltas are the rest', () => {
    working({ started: true, seen: ['Hello '] });
    load(inFlight(''), deltas('world', '!'));
    expect(part()).toMatchObject({ text: 'world!', state: 'streaming', gap: true });
    store.applyEvent(ev('session.text.ended', { ...base, text: 'Hello world!' }));
    expect(part()).toMatchObject({ text: 'Hello world!', state: 'done' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('reasoning: a read mid-step has none of its text (no OpenCode version fills it), so it keeps its gap', () => {
    working();
    load(inFlight('', ''), [delta('Thinking', 'reasoning')]);
    expect(part('reasoning')).toMatchObject({ text: 'Thinking', gap: true });
  });

  it('a text that ended before the read: its own late deltas and its end change nothing', () => {
    working({ started: true, seen: ['Hello '] });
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
});

describe('a start the window never saw: nothing is guessed', () => {
  it('0 replayed deltas: the text of the read, no gap', () => {
    working();
    load(inFlight('Hello world'), []);
    expect(part()).toMatchObject({ text: 'Hello world', state: 'streaming' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('no replayed delta can end the read: none is held, all appended', () => {
    working();
    load(inFlight('Hello world'), deltas('!', ' Bye.'));
    expect(part().text).toBe('Hello world! Bye.');
    expect(part()).not.toHaveProperty('gap');
  });

  it('"count: 10" and "0", " items": held or a repeat cannot be told, so a gap', () => {
    working();
    load(inFlight('count: 10'), deltas('0', ' items'));
    expect(part()).toMatchObject({ text: '0 items', gap: true });
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('shown with a gap (2 deltas)'));
    store.applyEvent(ev('session.text.ended', { ...base, text: 'count: 100 items' }));
    expect(part()).toMatchObject({ text: 'count: 100 items', state: 'done' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('"ha" and "ha", "!": a gap, never a skip', () => {
    working();
    load(inFlight('ha'), deltas('ha', '!'));
    expect(part()).toMatchObject({ text: 'ha!', gap: true });
  });

  it('n replayed deltas the read holds: a gap, never text twice', () => {
    working();
    load(inFlight('Hello brave new world'), deltas('brave ', 'new ', 'world', '!'));
    expect(part()).toMatchObject({ text: 'brave new world!', gap: true });
  });
});

describe('a resync mid-step (the stream dropped, deltas were missed)', () => {
  it('keeps the text of the snapshot without a gap when no buffered delta can end it', () => {
    working({ open: true, started: true, seen: ['Hello '] });
    resync(inFlight('Hello brave new world'), deltas('!'));
    expect(part()).toMatchObject({ text: 'Hello brave new world!', state: 'streaming' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('with 0 buffered deltas', () => {
    working({ open: true, started: true, seen: ['Hello '] });
    resync(inFlight('Hello brave'), []);
    expect(part()).toMatchObject({ text: 'Hello brave', state: 'streaming' });
    expect(part()).not.toHaveProperty('gap');
  });

  it('buffered deltas the snapshot may hold: the count of before the drop no longer holds, so a gap', () => {
    working({ open: true, started: true, seen: ['Hello '] });
    resync(inFlight('Hello brave new world'), deltas('new ', 'world', '!'));
    expect(part()).toMatchObject({ text: 'new world!', gap: true });
  });

  it('a part that started after the reconnect: its buffered start counts from 0', () => {
    working({ open: true });
    resync(inFlight('Hel'), [ev('session.text.started', base), ...deltas('Hel', 'lo')]);
    expect(part().text).toBe('Hello');
    expect(part()).not.toHaveProperty('gap');
  });

  it('an empty snapshot (OpenCode 2.4.4 and earlier): the streamed text goes, a gap', () => {
    working({ open: true, started: true, seen: ['Hello '] });
    resync(inFlight(''), deltas('world'));
    expect(part()).toMatchObject({ text: 'world', gap: true });
  });

  it('the instance ends before `.ended`: the text stays once, incomplete, also after the next snapshot', () => {
    working({ open: true, started: true, seen: ['Hello '] });
    resync(inFlight('Hello brave new world'), deltas('!'));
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
    working({ open: true, started: true, seen: ['Hello '] });
    store.replay(deltas('world'));
    expect(part().text).toBe('Hello world');
  });

  it('forgets the read after one replay: a later one skips nothing', () => {
    working({ started: true, seen: ['Hello '] });
    load(inFlight('Hello world'), deltas('world'));
    store.replay(deltas(' world'));
    expect(part().text).toBe('Hello world world');
  });
});

describe('the count of what streamed (memory)', () => {
  const started = (sessionID: string, message: string, ordinal = 0) =>
    ev('session.text.started', { sessionID, assistantMessageID: message, ordinal });

  it('0 sessions: nothing counted; a session the store does not know: nothing counted', () => {
    expect(store.countedParts()).toBe(0);
    store.applyEvent(started('ses_unknown', 'msg_x'));
    expect(store.countedParts()).toBe(0);
  });

  it('1 part: counted from its start, also without an editor, dropped at its end', () => {
    working({ started: true, seen: ['Hello'] });
    expect(store.countedParts()).toBe(1);
    store.applyEvent(ev('session.text.ended', { ...base, text: 'Hello' }));
    expect(store.countedParts()).toBe(0);
  });

  it('a delta of a part whose start was not seen counts nothing', () => {
    working({ seen: ['tail'] });
    expect(store.countedParts()).toBe(0);
  });

  it('many sessions: dropped with the end of each execution, a removal, a resync and the end of the instance', () => {
    for (let i = 0; i < 50; i++) {
      const sessionID = `ses_${String(i)}`;
      store.applyEvent(ev('session.created', { sessionID, projectID: 'p' }));
      store.applyEvent(ev('session.execution.started', { sessionID }));
      store.applyEvent(started(sessionID, `msg_${String(i)}`));
      store.applyEvent(started(sessionID, `msg_${String(i)}`, 1));
    }
    expect(store.countedParts()).toBe(100);
    store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_0', reason: 'user' }));
    store.applyEvent(ev('session.execution.failed', { sessionID: 'ses_1' }));
    store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_2' }));
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_3' }));
    expect(store.countedParts()).toBe(92);
    store.instanceEnded();
    expect(store.countedParts()).toBe(0);
    store.applyEvent(started('ses_10', 'msg_10'));
    expect(store.countedParts()).toBe(1);
    store.applySnapshot(snapshot(inFlight('')));
    expect(store.countedParts()).toBe(0);
  });

  it('a long-running part: one number for 10,000 deltas, and its count places the replay exactly', () => {
    working({ started: true, seen: Array.from({ length: 10_000 }, () => 'ab') });
    expect(store.countedParts()).toBe(1);
    load(inFlight(`${'ab'.repeat(10_000)}cd`), deltas('cd', 'ef'));
    expect(part().text).toBe(`${'ab'.repeat(10_000)}cdef`);
  });
});

describe('coveredDeltas', () => {
  it('counts from a known start: 0, 1, n, all, a mismatch, a start past the text', () => {
    expect(coveredDeltas({ text: 'ab', from: 2 }, ['c'])).toBe(0);
    expect(coveredDeltas({ text: 'abc', from: 2 }, ['c', 'd'])).toBe(1);
    expect(coveredDeltas({ text: 'abcde', from: 1 }, ['bc', 'de', 'f'])).toBe(2);
    expect(coveredDeltas({ text: 'abcde', from: 1 }, ['bc'])).toBe(1);
    expect(coveredDeltas({ text: 'abcde', from: 1 }, ['bx'])).toBeUndefined();
    // A delta across the end of the read: the guarantee does not hold.
    expect(coveredDeltas({ text: 'abc', from: 1 }, ['bcd'])).toBeUndefined();
    expect(coveredDeltas({ text: 'ab', from: 3 }, ['c'])).toBeUndefined();
  });

  it('without a start: 0 only when no other count fits, else it cannot be told', () => {
    expect(coveredDeltas({ text: 'abc' }, [])).toBe(0);
    expect(coveredDeltas({ text: 'abc' }, ['d'])).toBe(0);
    expect(coveredDeltas({ text: 'ab' }, ['xab'])).toBe(0);
    expect(coveredDeltas({ text: 'abc' }, ['b', 'c', 'd'])).toBeUndefined();
    expect(coveredDeltas({ text: 'abc' }, ['abc', 'd'])).toBeUndefined();
    expect(coveredDeltas({ text: 'count: 10' }, ['0', ' items'])).toBeUndefined();
    expect(coveredDeltas({ text: 'ha' }, ['ha', '!'])).toBeUndefined();
  });
});
