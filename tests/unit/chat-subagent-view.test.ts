// SPEC-SUB-06, FR-SUB-03 (#299): the header of a subagent's chat editor, from a real session store:
// the subagent's name and the chain of its ancestors, at depth 1, 2, 3 and 10, with a title that is
// missing, empty or very long, and a parent that is gone.
import { describe, expect, it } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { PARENT_CHAIN_NAMES, PARENT_NAME_LENGTH } from '../../src/chat/protocol';
import { viewParent, viewSession } from '../../src/chat/view';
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

/** A chain of `depth` sessions below a main session: `s0` is the main session, `s<depth>` the leaf. */
function chain(depth: number): SessionStore {
  return storeOf(
    Array.from({ length: depth + 1 }, (_, index) => ({
      id: `s${String(index)}`,
      ...(index === 0 ? {} : { parentID: `s${String(index - 1)}` }),
      title: `Title ${String(index)}`,
      ...(index === depth ? { agent: 'explore' } : {}),
    })),
  );
}

const input = (sessionID: string) => ({ sessionID, deleted: false, folder: undefined, t: format });

describe('viewParent (SPEC-SUB-06, FR-SUB-03)', () => {
  it('none for a main session', () => {
    expect(viewParent(chain(1), 's0', format)).toBeUndefined();
    expect(viewSession(chain(1), input('s0'))).not.toHaveProperty('parent');
  });

  it('depth 1: the agent and the main session as the parent', () => {
    expect(viewParent(chain(1), 's1', format)).toEqual({
      agent: 'explore',
      chain: ['Title 0'],
    });
  });

  it('depth 2: the chain from the main session to the parent, the parent last', () => {
    expect(viewParent(chain(2), 's2', format)).toEqual({
      agent: 'explore',
      chain: ['Title 0', 'Title 1'],
    });
  });

  it('depth 3: three names, none left out', () => {
    expect(viewParent(chain(3), 's3', format)).toEqual({
      agent: 'explore',
      chain: ['Title 0', 'Title 1', 'Title 2'],
    });
  });

  it('depth 4 and 10: the first name and the last two, the rest left out', () => {
    expect(PARENT_CHAIN_NAMES).toBe(3);
    expect(viewParent(chain(4), 's4', format)).toEqual({
      agent: 'explore',
      chain: ['Title 0', 'Title 2', 'Title 3'],
      more: true,
    });
    expect(viewParent(chain(10), 's10', format)).toEqual({
      agent: 'explore',
      chain: ['Title 0', 'Title 8', 'Title 9'],
      more: true,
    });
  });

  it('very deep (1000 levels): still three names', () => {
    const view = viewParent(chain(1000), 's1000', format);
    expect(view?.chain).toEqual(['Title 0', 'Title 998', 'Title 999']);
    expect(view?.more).toBe(true);
  });

  it('the subagent is named by its agent, else its title, else its ID', () => {
    const store = storeOf([
      { id: 'main', title: 'Main' },
      { id: 'a', parentID: 'main', agent: 'explore', title: 'Task a' },
      { id: 'b', parentID: 'main', title: '  Task b  ' },
      { id: 'c', parentID: 'main', title: '   ' },
      { id: 'd', parentID: 'main' },
    ]);
    expect(viewParent(store, 'a', format)?.agent).toBe('explore');
    expect(viewParent(store, 'b', format)?.agent).toBe('Task b');
    expect(viewParent(store, 'c', format)?.agent).toBe('c');
    expect(viewParent(store, 'd', format)?.agent).toBe('d');
  });

  it('a parent without a title is "Untitled session"', () => {
    const store = storeOf([
      { id: 'main' },
      { id: 'blank', parentID: 'main', title: '  ' },
      { id: 'leaf', parentID: 'blank', agent: 'x' },
    ]);
    expect(viewParent(store, 'leaf', format)?.chain).toEqual([
      'Untitled session',
      'Untitled session',
    ]);
  });

  it('a title of 10,000 characters is cut, for the parent and for the subagent', () => {
    const long = 'ä'.repeat(10_000);
    const store = storeOf([
      { id: 'main', title: long },
      { id: 'leaf', parentID: 'main', title: long },
    ]);
    const view = viewParent(store, 'leaf', format);
    expect(view?.chain[0]).toHaveLength(PARENT_NAME_LENGTH);
    expect(view?.chain[0]?.endsWith('…')).toBe(true);
    expect(view?.agent).toHaveLength(PARENT_NAME_LENGTH);
  });

  it('a name of emoji is cut between characters, never inside a surrogate pair', () => {
    const store = storeOf([
      { id: 'main', title: '😀'.repeat(500) },
      { id: 'leaf', parentID: 'main', agent: 'x' },
    ]);
    const name = viewParent(store, 'leaf', format)?.chain[0] ?? '';
    expect(name.endsWith('…')).toBe(true);
    expect(() => encodeURIComponent(name)).not.toThrow();
  });

  it('a parent the store does not hold is deleted: no names, no link', () => {
    const store = storeOf([{ id: 'leaf', parentID: 'gone', agent: 'explore' }]);
    expect(viewParent(store, 'leaf', format)).toEqual({
      agent: 'explore',
      chain: [],
      deleted: true,
    });
  });

  it('the parent deleted while the child is open: the header changes to deleted', () => {
    const store = storeOf([
      { id: 'main', title: 'Main' },
      { id: 'leaf', parentID: 'main', agent: 'explore' },
    ]);
    expect(viewParent(store, 'leaf', format)?.chain).toEqual(['Main']);
    store.applyEvent(ev('session.deleted', { sessionID: 'main' }));
    expect(viewSession(store, input('leaf')).parent).toEqual({
      agent: 'explore',
      chain: [],
      deleted: true,
    });
  });

  it('a higher ancestor that is gone ends the chain there; the parent is still a link', () => {
    const store = storeOf([
      { id: 'mid', parentID: 'gone', title: 'Mid' },
      { id: 'leaf', parentID: 'mid', agent: 'explore' },
    ]);
    expect(viewParent(store, 'leaf', format)).toEqual({ agent: 'explore', chain: ['Mid'] });
  });

  it('a loop of parents ends instead of running on', () => {
    const store = storeOf([
      { id: 'a', parentID: 'b', title: 'A' },
      { id: 'b', parentID: 'a', title: 'B' },
    ]);
    expect(viewParent(store, 'a', format)).toEqual({ agent: 'A', chain: ['B'] });
  });

  it('a renamed parent shows its new title', () => {
    const store = storeOf([
      { id: 'main', title: 'Old' },
      { id: 'leaf', parentID: 'main', agent: 'x' },
    ]);
    store.applyEvent(ev('session.renamed', { sessionID: 'main', title: 'New' }));
    expect(viewParent(store, 'leaf', format)?.chain).toEqual(['New']);
  });

  it('viewSession sets `parent` for a known subagent only, not for a deleted or loading chat', () => {
    const store = chain(2);
    expect(viewSession(store, input('s2')).parent?.chain).toEqual(['Title 0', 'Title 1']);
    expect(viewSession(store, { ...input('s2'), deleted: true })).not.toHaveProperty('parent');
    expect(viewSession(store, input('unknown'))).not.toHaveProperty('parent');
  });
});
