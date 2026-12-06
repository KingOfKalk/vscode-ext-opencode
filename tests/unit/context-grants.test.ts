// SPEC-CHAT-09 (#168, security review): a send carries only the context items the host added to that
// chat editor itself; the webview's saved state never adds one. 0, 1, 100 and 200+ items, 50+
// sessions, a restore from the workspace state.
import { describe, expect, it } from 'vitest';
import {
  ContextGrants,
  type GrantPersistence,
  MAX_GRANT_SESSIONS,
  MAX_GRANTS,
} from '../../src/chat/contextGrants';
import { type ContextItem, MAX_CONTEXT_ITEMS } from '../../src/chat/protocol';

const file = (index: number, extra: Partial<ContextItem> = {}): ContextItem =>
  ({
    kind: 'file',
    uri: `file:///work/f${String(index)}.ts`,
    label: `f${String(index)}.ts`,
    ...extra,
  }) as ContextItem;
const files = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => file(from + index));
const agent: ContextItem = { kind: 'agent', name: 'explore', label: 'explore' };

/** A workspace state: what was saved last, as JSON (as VS Code keeps it). */
function memory(initial?: unknown): GrantPersistence & { value: unknown; saves: number } {
  const store = {
    value: initial === undefined ? undefined : (JSON.parse(JSON.stringify(initial)) as unknown),
    saves: 0,
    load: () => store.value,
    save: (value: unknown) => {
      store.saves++;
      store.value = JSON.parse(JSON.stringify(value)) as unknown;
    },
  };
  return store;
}

describe('ContextGrants (SPEC-CHAT-09)', () => {
  it('0 items: a send without chips goes; any file item is refused', () => {
    const grants = new ContextGrants();
    expect(grants.check('ses_a', [])).toEqual({ ok: true, items: [] });
    expect(grants.check('ses_a', [file(1)])).toEqual({ ok: false, item: file(1) });
  });

  it('1 item: what the host added goes, by the host’s copy; a forged one is refused', () => {
    const grants = new ContextGrants();
    grants.add('ses_a', [file(1)]);
    // The webview's copy with another label and a badge: the same item, the host's copy goes.
    expect(grants.check('ses_a', [file(1, { label: 'evil', ignored: true })])).toEqual({
      ok: true,
      items: [file(1)],
    });
    // Another path, the same path with lines, the same path as a folder, another session.
    for (const forged of [
      file(2),
      { kind: 'file', uri: 'file:///etc/passwd', label: 'f1.ts' } as ContextItem,
      {
        kind: 'selection',
        uri: 'file:///work/f1.ts',
        label: 'f1.ts',
        start: 1,
        end: 2,
      } as ContextItem,
      { kind: 'folder', uri: 'file:///work/f1.ts', label: 'f1.ts' } as ContextItem,
    ]) {
      expect(grants.check('ses_a', [file(1), forged])).toEqual({ ok: false, item: forged });
    }
    expect(grants.check('ses_b', [file(1)]).ok).toBe(false);
  });

  it('lets agent chips pass: they name no path', () => {
    const grants = new ContextGrants();
    expect(grants.check('ses_a', [agent])).toEqual({ ok: true, items: [agent] });
    grants.add('ses_a', [agent]);
    expect(grants.size('ses_a')).toBe(0);
  });

  it('100 items: all go; a send that worked takes them out', () => {
    const grants = new ContextGrants();
    grants.add('ses_a', files(MAX_CONTEXT_ITEMS));
    expect(grants.check('ses_a', files(MAX_CONTEXT_ITEMS))).toEqual({
      ok: true,
      items: files(MAX_CONTEXT_ITEMS),
    });
    grants.sent('ses_a', files(60));
    expect(grants.size('ses_a')).toBe(40);
    expect(grants.check('ses_a', [file(0)]).ok).toBe(false);
    expect(grants.check('ses_a', [file(99)]).ok).toBe(true);
  });

  it('a saved state never adds an item; one that drops an item it listed removes it', () => {
    const grants = new ContextGrants();
    // The webview's saved state lists what the host never added: nothing changes.
    grants.listed('ses_a', [file(1)]);
    expect(grants.check('ses_a', [file(1)]).ok).toBe(false);
    grants.add('ses_a', files(3));
    // A saved state on its way before the webview had them: nothing is taken out.
    grants.listed('ses_a', []);
    expect(grants.size('ses_a')).toBe(3);
    grants.listed('ses_a', [...files(3), file(7)]);
    expect(grants.check('ses_a', [file(7)]).ok).toBe(false);
    // Chip 1 removed.
    grants.listed('ses_a', [file(0), file(2)]);
    expect(grants.check('ses_a', [file(1)]).ok).toBe(false);
    expect(grants.check('ses_a', [file(0), file(2)]).ok).toBe(true);
    // Added again after the removal: it goes again, and a stale saved state does not take it out.
    grants.add('ses_a', [file(1)]);
    grants.listed('ses_a', [file(0), file(2)]);
    expect(grants.check('ses_a', [file(1)]).ok).toBe(true);
  });

  it(`keeps at most ${String(MAX_GRANTS)} items a session: the oldest never listed go first`, () => {
    const grants = new ContextGrants();
    grants.add('ses_a', files(MAX_CONTEXT_ITEMS));
    grants.listed('ses_a', files(MAX_CONTEXT_ITEMS));
    // A chip removed that the host has not heard of yet: the new one still finds room.
    grants.add('ses_a', [file(500)]);
    expect(grants.check('ses_a', [file(500), file(0)]).ok).toBe(true);
    // 1000 more that the full row dropped: the listed ones stay, the newest of the rest too.
    grants.add('ses_a', files(1000, 1000));
    expect(grants.size('ses_a')).toBe(MAX_GRANTS);
    expect(grants.check('ses_a', files(MAX_CONTEXT_ITEMS)).ok).toBe(true);
    expect(grants.check('ses_a', [file(1999)]).ok).toBe(true);
    expect(grants.check('ses_a', [file(1000)]).ok).toBe(false);
  });

  it('is kept in the workspace state: the chips restored after a reload still send', () => {
    const state = memory();
    const before = new ContextGrants(state);
    before.add('ses_a', [
      file(1),
      { kind: 'selection', uri: 'file:///work/a.ts', label: 'a.ts', start: 3, end: 10 },
    ]);
    before.listed('ses_a', [file(1)]);
    const after = new ContextGrants(state);
    expect(
      after.check('ses_a', [
        file(1),
        { kind: 'selection', uri: 'file:///work/a.ts', label: 'a.ts', start: 3, end: 10 },
      ]).ok,
    ).toBe(true);
    // Listed before the reload: a restored state without it takes it out.
    after.listed('ses_a', []);
    expect(after.check('ses_a', [file(1)]).ok).toBe(false);
    expect(
      after.check('ses_a', [
        { kind: 'selection', uri: 'file:///work/a.ts', label: 'a.ts', start: 3, end: 10 },
      ]).ok,
    ).toBe(true);
  });

  it('reads only what it wrote from the workspace state; anything else is dropped', () => {
    for (const value of [undefined, null, 'x', 5, {}, [null, 'x', { sessionID: 1 }]]) {
      expect(new ContextGrants(memory(value)).size('ses_a'), JSON.stringify(value)).toBe(0);
    }
    const grants = new ContextGrants(
      memory([
        {
          sessionID: 'ses_a',
          items: [
            { item: file(1), listed: true },
            { item: { kind: 'file', uri: 'https://x/a.ts', label: 'a' }, listed: false },
            { item: agent, listed: false },
            'x',
          ],
        },
        { sessionID: 'x'.repeat(300), items: [{ item: file(2), listed: false }] },
      ]),
    );
    expect(grants.size('ses_a')).toBe(1);
    expect(grants.check('ses_a', [file(1)]).ok).toBe(true);
    const throwing = new ContextGrants({
      load: () => {
        throw new Error('broken');
      },
      save: () => undefined,
    });
    expect(throwing.size('ses_a')).toBe(0);
  });

  it(`keeps at most ${String(MAX_GRANT_SESSIONS)} sessions, the least recently changed go first`, () => {
    const state = memory();
    const grants = new ContextGrants(state);
    for (let index = 0; index <= MAX_GRANT_SESSIONS; index++) {
      grants.add(`ses_${String(index)}`, [file(index)]);
    }
    expect(grants.size('ses_0')).toBe(0);
    expect(grants.size(`ses_${String(MAX_GRANT_SESSIONS)}`)).toBe(1);
    expect(state.value).toHaveLength(MAX_GRANT_SESSIONS);
    expect(new ContextGrants(state).size('ses_1')).toBe(1);
  });

  it('saves only on a change', () => {
    const state = memory();
    const grants = new ContextGrants(state);
    grants.listed('ses_a', files(3));
    grants.sent('ses_a', files(3));
    expect(state.saves).toBe(0);
    grants.add('ses_a', files(2));
    grants.listed('ses_a', files(2));
    grants.listed('ses_a', files(2));
    expect(state.saves).toBe(2);
  });
});
