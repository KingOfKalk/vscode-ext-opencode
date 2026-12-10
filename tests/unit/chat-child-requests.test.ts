// SPEC-SUB-03, FR-SUB-04 (#304): who asks on a permission or question card of a session tree, from a
// real session store: the subagent's name, and for a subagent of a subagent the names between the
// chat's session and it ("from subagent general (under explore)"), at depth 1, 2, 3 and 10, with
// 0, 1, 30 and 200 cards from 1, 5 and 50 subagents, a name of 260 characters, a loop and a parent
// the store does not hold.
import { describe, expect, it } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { PARENT_CHAIN_NAMES, PARENT_NAME_LENGTH } from '../../src/chat/protocol';
import { requesterOf, viewPending, viewSession } from '../../src/chat/view';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

interface Spec {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
}

/** A store with these sessions, in order (a parent before its children). */
function storeOf(sessions: Spec[]): SessionStore {
  const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
  store.applySnapshot({
    sessions: sessions.map((one, index) => ({
      id: one.id,
      ...(one.parentID === undefined ? {} : { parentID: one.parentID }),
      ...(one.title === undefined ? {} : { title: one.title }),
      ...(one.agent === undefined ? {} : { agent: one.agent }),
      time: { created: index + 1, updated: index + 2 },
    })),
    active: {},
    permissions: [],
    forms: [],
    messages: new Map(),
    inbox: new Map(),
  });
  return store;
}

/** `s0` the main session, `s1` its subagent, ... `s<depth>`; each has the agent `agent<n>`. */
function chain(depth: number): SessionStore {
  return storeOf(
    Array.from({ length: depth + 1 }, (_, index) => ({
      id: `s${String(index)}`,
      ...(index === 0 ? {} : { parentID: `s${String(index - 1)}`, agent: `agent${String(index)}` }),
      title: `Title ${String(index)}`,
    })),
  );
}

const ask = (store: SessionStore, id: string, sessionID: string) =>
  store.applyEvent(
    ev('permission.asked', { id, sessionID, action: 'read', resources: [`${id}.txt`] }),
  );

const askForm = (store: SessionStore, id: string, sessionID: string) =>
  store.applyEvent(ev('form.created', { form: { id, sessionID, title: 'Pick one', fields: [] } }));

describe('requesterOf (SPEC-SUB-03, FR-SUB-04)', () => {
  it('depth 1: the name only, no chain', () => {
    expect(requesterOf(chain(1), 's0', 's1')).toEqual({ subagent: 'agent1' });
  });

  it('depth 2: "general (under explore)"', () => {
    const store = storeOf([
      { id: 'main' },
      { id: 'a', parentID: 'main', agent: 'explore' },
      { id: 'b', parentID: 'a', agent: 'general' },
    ]);
    expect(requesterOf(store, 'main', 'b')).toEqual({ subagent: 'general', under: ['explore'] });
    // Seen from the subagent's own chat editor, its subagent is a direct child again.
    expect(requesterOf(store, 'a', 'b')).toEqual({ subagent: 'general' });
  });

  it("depth 3: the chain from the main session's subagent down, nearest the chat first", () => {
    expect(requesterOf(chain(3), 's0', 's3')).toEqual({
      subagent: 'agent3',
      under: ['agent1', 'agent2'],
    });
  });

  it('depth 4, 5 and 10: three names at most, the first and the last two, with the rest left out', () => {
    expect(PARENT_CHAIN_NAMES).toBe(3);
    expect(requesterOf(chain(4), 's0', 's4')).toEqual({
      subagent: 'agent4',
      under: ['agent1', 'agent2', 'agent3'],
    });
    expect(requesterOf(chain(5), 's0', 's5')).toEqual({
      subagent: 'agent5',
      under: ['agent1', 'agent3', 'agent4'],
      underMore: true,
    });
    expect(requesterOf(chain(10), 's0', 's10')).toEqual({
      subagent: 'agent10',
      under: ['agent1', 'agent8', 'agent9'],
      underMore: true,
    });
  });

  it('very deep (1000 levels): still three names, and it is quick', () => {
    const store = chain(1000);
    const started = performance.now();
    expect(requesterOf(store, 's0', 's1000')).toEqual({
      subagent: 'agent1000',
      under: ['agent1', 'agent998', 'agent999'],
      underMore: true,
    });
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('the name is the agent, else the title, else the ID; none is longer than 200 characters', () => {
    const store = storeOf([
      { id: 'main' },
      { id: 'a', parentID: 'main', title: '  Task a  ' },
      { id: 'b', parentID: 'a' },
      { id: 'c', parentID: 'b', agent: 'x'.repeat(260) },
      { id: 'd', parentID: 'c', title: 'y'.repeat(260) },
    ]);
    expect(requesterOf(store, 'main', 'a').subagent).toBe('Task a');
    expect(requesterOf(store, 'main', 'b')).toEqual({ subagent: 'b', under: ['Task a'] });
    const long = requesterOf(store, 'main', 'd');
    expect(long.subagent).toBe(`${'y'.repeat(PARENT_NAME_LENGTH - 1)}…`);
    expect(long.under).toEqual(['Task a', 'b', `${'x'.repeat(PARENT_NAME_LENGTH - 1)}…`]);
  });

  it('a loop of parents ends it, and a parent the store does not hold ends the chain', () => {
    const looped = storeOf([
      { id: 'main' },
      { id: 'a', parentID: 'b', agent: 'a' },
      { id: 'b', parentID: 'a', agent: 'b' },
    ]);
    expect(requesterOf(looped, 'main', 'a')).toEqual({ subagent: 'a', under: ['b'] });
    const orphan = storeOf([
      { id: 'main' },
      { id: 'c', parentID: 'gone', agent: 'c' },
      { id: 'd', parentID: 'c', agent: 'd' },
    ]);
    expect(requesterOf(orphan, 'main', 'd')).toEqual({ subagent: 'd', under: ['c'] });
    expect(requesterOf(orphan, 'main', 'c')).toEqual({ subagent: 'c' });
  });
});

describe('the cards of a session tree name who asks (SPEC-SUB-03)', () => {
  it("0 cards: none; 1: the session's own has no subagent; a subagent's at depth 1 and 2 names it", () => {
    const store = chain(2);
    expect(viewPending(store, 's0')).toEqual([]);
    expect(
      viewSession(store, { sessionID: 's0', deleted: false, folder: undefined, t: format }),
    ).not.toHaveProperty('pending');
    ask(store, 'per_own', 's0');
    expect(viewPending(store, 's0')[0]).not.toHaveProperty('subagent');
    ask(store, 'per_1', 's1');
    ask(store, 'per_2', 's2');
    askForm(store, 'frm_2', 's2');
    const cards = viewPending(store, 's0');
    expect(cards.map(({ id, subagent, under }) => ({ id, subagent, under }))).toEqual([
      { id: 'per_own', subagent: undefined, under: undefined },
      { id: 'per_1', subagent: 'agent1', under: undefined },
      { id: 'per_2', subagent: 'agent2', under: ['agent1'] },
      { id: 'frm_2', subagent: 'agent2', under: ['agent1'] },
    ]);
    // The chat of the subagent: its own request has none, its subagent's is a direct child's.
    expect(
      viewPending(store, 's1').map(({ id, subagent, under }) => ({ id, subagent, under })),
    ).toEqual([
      { id: 'per_1', subagent: undefined, under: undefined },
      { id: 'per_2', subagent: 'agent2', under: undefined },
      { id: 'frm_2', subagent: 'agent2', under: undefined },
    ]);
    // The chat of the grandchild sees only its own.
    expect(viewPending(store, 's2').map((card) => card.id)).toEqual(['per_2', 'frm_2']);
  });

  it('a tree of depth 10: the card of the deepest subagent names three of the nine', () => {
    const store = chain(10);
    ask(store, 'per_deep', 's10');
    const [card] = viewPending(store, 's0');
    expect(card).toMatchObject({
      id: 'per_deep',
      subagent: 'agent10',
      under: ['agent1', 'agent8', 'agent9'],
      underMore: true,
    });
  });

  it.each([
    { cards: 30, subagents: 1 },
    { cards: 30, subagents: 5 },
    { cards: 200, subagents: 5 },
    { cards: 200, subagents: 50 },
    { cards: 1000, subagents: 50 },
  ])(
    '$cards cards from $subagents subagents: each names its own subagent, quickly',
    ({ cards, subagents }) => {
      // The subagents are a chain of `subagents` levels below the main session: the deepest ones
      // have the longest chains.
      const store = chain(subagents);
      for (let n = 0; n < cards; n++) {
        const owner = (n % subagents) + 1;
        if (n % 2 === 0) ask(store, `per_${String(n)}`, `s${String(owner)}`);
        else askForm(store, `frm_${String(n)}`, `s${String(owner)}`);
      }
      const started = performance.now();
      const view = viewPending(store, 's0');
      expect(performance.now() - started).toBeLessThan(1000);
      expect(view).toHaveLength(cards);
      for (const card of view) {
        const n = Number(card.id.split('_')[1]);
        const owner = (n % subagents) + 1;
        expect(card.subagent, card.id).toBe(`agent${String(owner)}`);
        expect(card.under?.length ?? 0, card.id).toBe(Math.min(owner - 1, PARENT_CHAIN_NAMES));
        expect(card.underMore === true, card.id).toBe(owner - 1 > PARENT_CHAIN_NAMES);
      }
    },
  );
});
