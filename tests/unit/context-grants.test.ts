// SPEC-CHAT-09 (#168, security review): a send carries only the context items the host added to that
// chat editor itself; the webview's saved state never adds one. 0, 1, 100 and 200+ items, 50+
// sessions, a restore from the workspace state.
import { describe, expect, it, vi } from 'vitest';
import { parseSavedState } from '../../src/chat/checks';
import {
  ContextGrants,
  type GrantPersistence,
  MAX_CLOCK_SEQ,
  MAX_GRANT_SESSIONS,
  MAX_GRANTS,
  MAX_STORED_SEQ,
  workspacePersistence,
} from '../../src/chat/contextGrants';
import { type ContextItem, MAX_CONTEXT_ITEMS, PROTOCOL } from '../../src/chat/protocol';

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

  it('held: the items still granted, by the host’s copy, in order; agents pass (0, 1, 100 items)', () => {
    const grants = new ContextGrants();
    expect(grants.held('ses_a', [])).toEqual([]);
    expect(grants.held('ses_a', [file(1)])).toEqual([]);
    grants.add('ses_a', files(100));
    expect(grants.held('ses_a', files(100))).toEqual(files(100));
    grants.sent('ses_a', [file(1)]);
    expect(grants.held('ses_a', [file(2, { label: 'evil' }), file(1), agent, file(500)])).toEqual([
      file(2),
      agent,
    ]);
    expect(grants.held('ses_b', [file(2)])).toEqual([]);
    expect(grants.size('ses_a')).toBe(99);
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
    before.listed('ses_a', [
      file(1),
      { kind: 'selection', uri: 'file:///work/a.ts', label: 'a.ts', start: 3, end: 10 },
    ]);
    const after = new ContextGrants(state);
    expect(
      after.check('ses_a', [
        file(1),
        { kind: 'selection', uri: 'file:///work/a.ts', label: 'a.ts', start: 3, end: 10 },
      ]).ok,
    ).toBe(true);
    // Listed before the reload: a restored state without it takes it out.
    after.listed('ses_a', [
      { kind: 'selection', uri: 'file:///work/a.ts', label: 'a.ts', start: 3, end: 10 },
    ]);
    expect(after.check('ses_a', [file(1)]).ok).toBe(false);
    expect(
      after.check('ses_a', [
        { kind: 'selection', uri: 'file:///work/a.ts', label: 'a.ts', start: 3, end: 10 },
      ]).ok,
    ).toBe(true);
  });

  it('reads only what it wrote from the workspace state; anything else is dropped', () => {
    for (const value of [
      undefined,
      null,
      'x',
      5,
      {},
      [null, 'x', { sessionID: 1 }],
      { seq: 5 },
      { seq: 5, sessions: 'x' },
      { seq: 5, sessions: { sessionID: 'ses_a', items: [{ item: file(1) }] } },
      [[{ sessionID: 'ses_a', items: [{ item: file(1) }] }]],
    ]) {
      expect(new ContextGrants(memory(value)).size('ses_a'), JSON.stringify(value)).toBe(0);
    }
    const sessions = [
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
    ];
    // As this build keeps it (with the counter, also a broken one), and as a build before #197 did.
    for (const value of [
      { seq: 7, sessions },
      { seq: -1, sessions },
      { seq: 'x', sessions },
      sessions,
    ]) {
      const grants = new ContextGrants(memory(value));
      expect(grants.size('ses_a'), JSON.stringify(value).slice(0, 20)).toBe(1);
      expect(grants.check('ses_a', [file(1)]).ok).toBe(true);
    }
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
    expect((state.value as { sessions: unknown[] }).sessions).toHaveLength(MAX_GRANT_SESSIONS);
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

describe('ContextGrants: numbered adds (SPEC-CHAT-09, verification review)', () => {
  /** A clock that the test moves; the numbers of the adds come from it, and rise past it. */
  const clock = (start = 1000) => {
    let now = start;
    return Object.assign(() => now, {
      set: (value: number) => {
        now = value;
      },
    });
  };

  it('a full row: of 90 chips and 30 more, the 20 the row did not take are refused', () => {
    const grants = new ContextGrants(undefined, clock());
    const first = grants.add('ses_a', files(90));
    grants.listed('ses_a', files(90), first);
    const second = grants.add('ses_a', files(30, 90));
    expect(second).toBeGreaterThan(first);
    // The webview merged 10 of them (the row holds 100) and echoes the add it applied.
    grants.listed('ses_a', files(MAX_CONTEXT_ITEMS), second);
    expect(grants.size('ses_a')).toBe(MAX_CONTEXT_ITEMS);
    expect(grants.check('ses_a', files(MAX_CONTEXT_ITEMS)).ok).toBe(true);
    for (const index of [100, 110, 119]) {
      expect(grants.check('ses_a', [file(index)]), String(index)).toEqual({
        ok: false,
        item: file(index),
      });
    }
  });

  it('a chip removed before the first saved state (inside the 300 ms) goes with that saved state', () => {
    const grants = new ContextGrants(undefined, clock());
    const seq = grants.add('ses_a', files(3));
    grants.listed('ses_a', [file(0), file(2)], seq);
    expect(grants.check('ses_a', [file(1)]).ok).toBe(false);
    expect(grants.check('ses_a', [file(0), file(2)]).ok).toBe(true);
  });

  it('an add the webview has not applied yet stays; once applied and not listed, it goes', () => {
    const grants = new ContextGrants(undefined, clock());
    const first = grants.add('ses_a', [file(1)]);
    grants.add('ses_a', [file(2)]);
    // A saved state written between the two: the second add is on its way.
    grants.listed('ses_a', [file(1)], first);
    expect(grants.check('ses_a', [file(1), file(2)]).ok).toBe(true);
    // Echoes of an older add (a stale saved state) take nothing out either.
    grants.listed('ses_a', [], first - 1);
    expect(grants.check('ses_a', [file(2)]).ok).toBe(true);
  });

  it('a saved state of an older webview (no number) works as before: only a chip listed once goes', () => {
    const grants = new ContextGrants(undefined, clock());
    grants.add('ses_a', files(3));
    grants.listed('ses_a', []);
    expect(grants.size('ses_a')).toBe(3);
    grants.listed('ses_a', files(3));
    grants.listed('ses_a', [file(0)]);
    expect(grants.check('ses_a', [file(0)]).ok).toBe(true);
    expect(grants.check('ses_a', [file(1)]).ok).toBe(false);
    // Nothing to drop, no session: no error.
    expect(() => grants.listed('ses_x', [], undefined)).not.toThrow();
    expect(() => grants.listed('ses_x', [], 5)).not.toThrow();
  });

  it('an add of agents only grants nothing and keeps the last number', () => {
    const grants = new ContextGrants(undefined, clock());
    const seq = grants.add('ses_a', [file(1)]);
    expect(grants.add('ses_a', [agent])).toBe(seq);
    expect(grants.add('ses_b', [])).toBe(seq);
    expect(grants.size('ses_b')).toBe(0);
  });

  it('the numbers rise, also after a reload and with a clock that went back', () => {
    const state = memory();
    const time = clock(5000);
    const before = new ContextGrants(state, time);
    const first = before.add('ses_a', [file(1)]);
    // The same millisecond: still a new number.
    const second = before.add('ses_a', [file(2)]);
    expect(first).toBe(5000);
    expect(second).toBe(5001);
    time.set(10);
    const after = new ContextGrants(state, time);
    expect(after.add('ses_a', [file(3)])).toBe(5002);
    // A clock that is no number: the count alone.
    expect(new ContextGrants(undefined, () => Number.NaN).add('ses_a', [file(4)])).toBe(1);
    // The number is kept with each item: an echo of the first add after the reload covers file 1.
    after.listed('ses_a', [file(2)], first);
    expect(after.check('ses_a', [file(1)]).ok).toBe(false);
    expect(after.check('ses_a', [file(2), file(3)]).ok).toBe(true);
  });

  it('an item kept without a number (an older build) goes with the first echo that does not list it', () => {
    const grants = new ContextGrants(
      memory([
        {
          sessionID: 'ses_a',
          items: [
            { item: file(1), listed: false },
            { item: file(2), listed: false, seq: -3 },
            { item: file(3), listed: true, seq: 'x' },
          ],
        },
      ]),
      clock(),
    );
    expect(grants.size('ses_a')).toBe(3);
    grants.listed('ses_a', [file(3)], 0);
    expect(grants.check('ses_a', [file(3)]).ok).toBe(true);
    expect(grants.size('ses_a')).toBe(1);
  });

  it('a chat editor closed: all its items go, listed or not, also from the workspace state (#197)', () => {
    const state = memory();
    const grants = new ContextGrants(state, clock());
    // 0 items: nothing to do, nothing saved.
    grants.closed('ses_a');
    expect(state.saves).toBe(0);
    // Another session stays as it is.
    grants.add('ses_other', [file(9)]);
    grants.listed('ses_other', [file(9)]);
    // 1, 100 and 100 listed with 1000 more waiting for `init` (or of the last 300 ms).
    for (const [listed, waiting] of [
      [1, 0],
      [MAX_CONTEXT_ITEMS, 0],
      [MAX_CONTEXT_ITEMS, 1000],
    ] as const) {
      const seq = grants.add('ses_a', files(listed));
      grants.listed('ses_a', files(listed), seq);
      if (waiting > 0) grants.add('ses_a', files(waiting, 1000));
      const saves = state.saves;
      grants.closed('ses_a');
      expect(state.saves, `${String(listed)}+${String(waiting)}`).toBe(saves + 1);
      expect(grants.size('ses_a')).toBe(0);
      expect(grants.check('ses_a', [file(0)]).ok).toBe(false);
      // The paths are gone from the workspace state, and a reload brings none back.
      expect(JSON.stringify(state.value)).not.toContain('/work/f0.ts');
      expect(new ContextGrants(state).size('ses_a')).toBe(0);
    }
    // All unlisted: the session goes too.
    grants.add('ses_b', [file(1)]);
    grants.closed('ses_b');
    expect(grants.size('ses_b')).toBe(0);
    expect(grants.check('ses_other', [file(9)]).ok).toBe(true);
    expect(new ContextGrants(state).size('ses_other')).toBe(1);
  });

  it('trimming never drops an item the row lists: 100 listed and 1000 more in 10 adds', () => {
    const grants = new ContextGrants(undefined, clock());
    const seq = grants.add('ses_a', files(MAX_CONTEXT_ITEMS));
    grants.listed('ses_a', files(MAX_CONTEXT_ITEMS), seq);
    for (let batch = 0; batch < 10; batch++) grants.add('ses_a', files(100, 1000 + batch * 100));
    expect(grants.size('ses_a')).toBe(MAX_GRANTS);
    expect(grants.check('ses_a', files(MAX_CONTEXT_ITEMS)).ok).toBe(true);
    // The newest of the rest stay.
    expect(grants.check('ses_a', [file(1999)]).ok).toBe(true);
    expect(grants.check('ses_a', [file(1000)]).ok).toBe(false);
  });
});

describe('ContextGrants: across a reload (SPEC-CHAT-09, #197)', () => {
  const clock = (start = 1000) => {
    let now = start;
    return Object.assign(() => now, {
      set: (value: number) => {
        now = value;
      },
    });
  };

  /**
   * Before the reload: chip 0 applied and listed, then `pending` adds of one file each the webview
   * never applied (waiting for `init`, or posted just before the reload). Returns the number the
   * restored webview echoes.
   */
  const beforeReload = (state: GrantPersistence, pending: number, sessionID = 'ses_a') => {
    const before = new ContextGrants(state, clock());
    const applied = before.add(sessionID, [file(0)]);
    before.listed(sessionID, [file(0)], applied);
    for (let index = 1; index <= pending; index++) before.add(sessionID, [file(index)]);
    return applied;
  };

  for (const pending of [0, 1, 3, 1000]) {
    it(`${String(pending)} adds lost with a reload: the first saved state after it takes them out`, () => {
      const state = memory();
      const applied = beforeReload(state, pending);
      const lost = files(Math.min(pending, 5), 1);
      const after = new ContextGrants(state, clock());
      // The restored chip still goes; until the tab's first saved state, the host knows no better.
      expect(after.check('ses_a', [file(0)]).ok).toBe(true);
      if (pending > 0) expect(after.check('ses_a', [file(pending)]).ok).toBe(true);
      // The restored webview's first saved state lists its chips and echoes the add it applied.
      after.listed('ses_a', [file(0)], applied);
      expect(after.size('ses_a')).toBe(1);
      expect(after.check('ses_a', [file(0)]).ok).toBe(true);
      for (const item of lost) {
        expect(after.check('ses_a', [item]), item.label).toEqual({ ok: false, item });
      }
      if (pending > 0) expect(after.check('ses_a', [file(pending)]).ok).toBe(false);
      // Gone from the workspace state too.
      expect(new ContextGrants(state, clock()).size('ses_a')).toBe(1);
    });
  }

  it('a saved state without a number after a reload takes them out too (the tab never applied an add)', () => {
    const state = memory();
    const before = new ContextGrants(state, clock());
    // Added while the tab waited for its `init`; then the window reloaded.
    before.add('ses_a', files(3));
    const after = new ContextGrants(state, clock());
    after.listed('ses_a', []);
    expect(after.size('ses_a')).toBe(0);
    expect(after.check('ses_a', [file(1)]).ok).toBe(false);
  });

  it('an add after the reload, waiting for the restored tab’s `init`, stays with its saved state', () => {
    const state = memory();
    const applied = beforeReload(state, 3);
    const after = new ContextGrants(state, clock());
    const seq = after.add('ses_a', [file(500)]);
    expect(seq).toBeGreaterThan(applied);
    // The init's saved state: from before the add, which is on its way.
    after.listed('ses_a', [file(0)], applied);
    after.listed('ses_a', [file(0)]);
    expect(after.check('ses_a', [file(0), file(500)]).ok).toBe(true);
    expect(after.check('ses_a', [file(1)]).ok).toBe(false);
    // Applied and listed: it stays; the later saved states change nothing for it.
    after.listed('ses_a', [file(0), file(500)], seq);
    after.listed('ses_a', [file(0), file(500)], applied);
    expect(after.check('ses_a', [file(0), file(500)]).ok).toBe(true);
  });

  it('n sessions: each loses its own lost adds with its own first saved state, not before', () => {
    const state = memory();
    const applied = ['ses_a', 'ses_b', 'ses_c'].map((id) => beforeReload(state, 2, id));
    const after = new ContextGrants(state, clock());
    after.listed('ses_b', [file(0)], applied[1]);
    expect(after.size('ses_b')).toBe(1);
    // Not restored yet (a background tab): its items wait for its saved state.
    expect(after.size('ses_a')).toBe(3);
    expect(after.size('ses_c')).toBe(3);
    after.listed('ses_a', [file(0)], applied[0]);
    after.listed('ses_c', [file(0)]);
    expect([after.size('ses_a'), after.size('ses_c')]).toEqual([1, 1]);
  });

  it('a clock set back after all items were sent: new adds still number above every echo', () => {
    const state = memory();
    const time = clock(5000);
    const before = new ContextGrants(state, time);
    before.add('ses_a', [file(1)]);
    const last = before.add('ses_a', [file(2)]);
    before.listed('ses_a', files(2, 1), last);
    before.sent('ses_a', files(2, 1));
    // No item is kept, the counter is.
    expect(state.value).toEqual({ seq: last, sessions: [] });
    time.set(10);
    const after = new ContextGrants(state, time);
    // Added while the restored tab waits for its `init`, whose saved state echoes `last`.
    const seq = after.add('ses_a', [file(3)]);
    expect(seq).toBe(last + 1);
    after.listed('ses_a', [], last);
    expect(after.check('ses_a', [file(3)]).ok).toBe(true);
    // A counter kept by a build before #197 (items only): the items still raise it.
    const old = new ContextGrants(
      memory([{ sessionID: 'ses_a', items: [{ item: file(1), listed: true, seq: 7000 }] }]),
      time,
    );
    expect(old.add('ses_a', [file(2)])).toBe(7001);
    // 0 adds ever: the clock alone.
    expect(new ContextGrants(memory(), clock(10)).add('ses_a', [file(1)])).toBe(10);
  });
});

describe('ContextGrants: the gaps after a reload (SPEC-CHAT-09, #215)', () => {
  const clock = (start = 1000) => {
    let now = start;
    return Object.assign(() => now, {
      set: (value: number) => {
        now = value;
      },
    });
  };
  /** A saved state as the webview sends it, through the host's check. */
  const saved = (contextSeq: number) =>
    parseSavedState({
      protocol: PROTOCOL,
      sessionID: 'ses_a',
      draft: '',
      contextItems: [],
      contextSeq,
    });

  describe('the floor of a page that loaded again (a hidden tab shown)', () => {
    it('covers the adds up to it, listed or not, and none after it', () => {
      const grants = new ContextGrants(undefined, clock());
      const applied = grants.add('ses_a', [file(0)]);
      grants.listed('ses_a', [file(0)], applied);
      // Posted, then the tab was hidden before the page applied it.
      const lost = grants.add('ses_a', [file(1)]);
      // Queued while hidden, posted after the `init` of the page that loaded again.
      grants.add('ses_a', [file(2)]);
      // The `init`-time saved state of that page: what the page kept, and its number.
      grants.listed('ses_a', [file(0)], applied, lost);
      expect(grants.check('ses_a', [file(1)]).ok).toBe(false);
      expect(grants.check('ses_a', [file(0), file(2)]).ok).toBe(true);
    });

    it('a floor of 0 (no add posted before the load) changes nothing', () => {
      const grants = new ContextGrants(undefined, clock());
      grants.add('ses_a', files(3));
      grants.listed('ses_a', [], undefined, 0);
      expect(grants.size('ses_a')).toBe(3);
    });

    for (const lost of [0, 1, 3, MAX_CONTEXT_ITEMS]) {
      it(`review 1: at the page's \`ready\`, ${String(lost)} adds up to the floor no saved state listed go; listed and later ones stay`, () => {
        const state = memory();
        const grants = new ContextGrants(state, clock());
        const applied = grants.add('ses_a', [file(0)]);
        grants.listed('ses_a', [file(0)], applied);
        let floor = applied;
        for (let index = 1; index <= lost; index++) floor = grants.add('ses_a', [file(index)]);
        // Queued while hidden: posted after the `ready`.
        grants.add('ses_a', [file(1000)]);
        grants.reloaded('ses_a', floor);
        expect(grants.size('ses_a')).toBe(2);
        expect(grants.check('ses_a', [file(0), file(1000)]).ok).toBe(true);
        if (lost > 0) expect(grants.check('ses_a', [file(lost)]).ok).toBe(false);
        expect(JSON.stringify(state.value)).not.toContain('f1.ts');
        // The same `ready` again changes nothing, and writes nothing.
        const saves = state.saves;
        grants.reloaded('ses_a', floor);
        expect(state.saves).toBe(saves);
      });
    }

    it('review 1: `reloaded` of a session without items, or with a floor of 0, takes out nothing it numbered', () => {
      const grants = new ContextGrants(undefined, clock());
      grants.reloaded('ses_x', 5000);
      grants.add('ses_a', files(3));
      grants.reloaded('ses_a', 0);
      expect(grants.size('ses_a')).toBe(3);
      expect(grants.size('ses_x')).toBe(0);
    });

    it('a floor never adds: an item it lists that the host never added stays refused', () => {
      const grants = new ContextGrants(undefined, clock());
      const seq = grants.add('ses_a', [file(0)]);
      grants.listed('ses_a', [file(0), file(9)], seq, seq);
      expect(grants.check('ses_a', [file(9)]).ok).toBe(false);
      expect(grants.check('ses_a', [file(0)]).ok).toBe(true);
    });
  });

  describe(`the counter, at most ${String(MAX_STORED_SEQ)} kept (2^52)`, () => {
    for (const [name, stored] of [
      ['2^53 − 1', Number.MAX_SAFE_INTEGER],
      ['2^52 + 1', MAX_STORED_SEQ + 1],
    ] as const) {
      it(`a stored counter of ${name} is ignored: the next adds get distinct numbers a saved state can echo`, () => {
        const grants = new ContextGrants(memory({ seq: stored, sessions: [] }), clock());
        const first = grants.add('ses_a', [file(1)]);
        const second = grants.add('ses_a', [file(2)]);
        expect(second).toBeGreaterThan(first);
        expect(second).toBeLessThanOrEqual(MAX_STORED_SEQ);
        // The webview applied the first add and removed its chip: the echo passes the check and
        // takes it out; the second is on its way and stays.
        const state = saved(first);
        expect(state?.contextSeq).toBe(first);
        grants.listed('ses_a', state?.contextItems ?? [], state?.contextSeq);
        expect(grants.check('ses_a', [file(1)]).ok).toBe(false);
        expect(grants.check('ses_a', [file(2)]).ok).toBe(true);
        // 30 more: all distinct, all within the cap.
        const more = Array.from({ length: 30 }, (_, index) =>
          grants.add('ses_a', [file(10 + index)]),
        );
        expect(new Set([first, second, ...more]).size).toBe(32);
        expect(Math.max(...more)).toBeLessThanOrEqual(MAX_STORED_SEQ);
      });

      it(`an item kept with the number ${name} counts as 0: the next echo covers it`, () => {
        const grants = new ContextGrants(
          memory({
            seq: 5,
            sessions: [
              { sessionID: 'ses_a', items: [{ item: file(1), listed: false, seq: stored }] },
            ],
          }),
          clock(),
        );
        expect(grants.check('ses_a', [file(1)]).ok).toBe(true);
        // The counter did not take the item's number either.
        const seq = grants.add('ses_a', [file(2)]);
        expect(seq).toBe(1000);
        grants.listed('ses_a', [], 0);
        expect(grants.check('ses_a', [file(1)]).ok).toBe(false);
        expect(grants.check('ses_a', [file(2)]).ok).toBe(true);
      });
    }

    it('2^52 exactly is kept, as counter and as an item’s number; an add never writes above it', () => {
      const counter = new ContextGrants(memory({ seq: MAX_STORED_SEQ, sessions: [] }), clock());
      expect(counter.add('ses_a', [file(2)])).toBe(MAX_STORED_SEQ);
      // The item's number raises the counter, as any kept number does.
      const item = new ContextGrants(
        memory({
          seq: 5,
          sessions: [
            { sessionID: 'ses_a', items: [{ item: file(1), listed: false, seq: MAX_STORED_SEQ }] },
          ],
        }),
        clock(),
      );
      expect(item.add('ses_a', [file(2)])).toBe(MAX_STORED_SEQ);
      expect(item.check('ses_a', [file(1), file(2)]).ok).toBe(true);
    });

    it(`a clock past ${String(MAX_CLOCK_SEQ)} (2^48) counts as that; one that is no safe integer counts as none`, () => {
      for (const now of [MAX_CLOCK_SEQ + 1, MAX_STORED_SEQ, Number.MAX_SAFE_INTEGER]) {
        const far = new ContextGrants(undefined, () => now);
        const first = far.add('ses_a', [file(1)]);
        expect(first).toBe(MAX_CLOCK_SEQ);
        expect(far.add('ses_a', [file(2)])).toBe(MAX_CLOCK_SEQ + 1);
        expect(saved(first + 1)?.contextSeq).toBe(first + 1);
      }
      expect(new ContextGrants(undefined, () => 2 ** 60).add('ses_a', [file(1)])).toBe(1);
    });

    describe('review 1: a number an add writes survives the next load (P3)', () => {
      for (const [name, stored, adds] of [
        ['2^52 − 1, 1 add', MAX_STORED_SEQ - 1, 1],
        ['2^52 − 1, 2 adds', MAX_STORED_SEQ - 1, 2],
        ['2^52, 1 add', MAX_STORED_SEQ, 1],
        ['2^52 − 30, 30 adds', MAX_STORED_SEQ - 30, 30],
        ['2^52 − 30, 1000 adds', MAX_STORED_SEQ - 30, 1000],
      ] as const) {
        it(`stored ${name}: reloaded, the counter and the items are what was written; no add below it`, () => {
          const state = memory({ seq: stored, sessions: [] });
          const before = new ContextGrants(state, clock());
          let last = 0;
          for (let index = 0; index < adds; index++) last = before.add('ses_a', [file(index)]);
          expect(last).toBeLessThanOrEqual(MAX_STORED_SEQ);
          expect((state.value as { seq: number }).seq).toBe(last);
          const written = JSON.stringify(state.value);
          const saves = state.saves;
          const after = new ContextGrants(state, clock());
          // Nothing of it was dropped at load: no rewrite.
          expect(state.saves).toBe(saves);
          expect(JSON.stringify(state.value)).toBe(written);
          // The next add is never below a number the restored page may echo.
          expect(after.add('ses_b', [file(0)])).toBeGreaterThanOrEqual(last);
        });
      }

      for (const adds of [1, 30]) {
        it(`a clock past 2^52, ${String(adds)} adds, two reloads: a restored echo does not take out an add after them`, () => {
          const far = () => MAX_STORED_SEQ + 5;
          const state = memory();
          const first = new ContextGrants(state, far);
          let a = 0;
          for (let index = 0; index < adds; index++) a = first.add('ses_a', [file(index)]);
          first.listed('ses_a', files(adds), a);
          // Reloaded: the page lists its chips and echoes a.
          const second = new ContextGrants(state, far);
          second.listed('ses_a', files(adds), a);
          const b = second.add('ses_a', [file(100)]);
          second.listed('ses_a', [...files(adds), file(100)], b);
          // Reloaded again: restored, then c added; the user removes chip b before the page
          // applied c, so the page echoes b still.
          const third = new ContextGrants(state, far);
          third.listed('ses_a', [...files(adds), file(100)], b);
          const c = third.add('ses_a', [file(200)]);
          expect(c).toBeGreaterThan(b);
          third.listed('ses_a', files(adds), b);
          expect(third.check('ses_a', [file(200)]).ok).toBe(true);
          expect(third.check('ses_a', [file(100)]).ok).toBe(false);
        });
      }

      it('at the cap adds share 2^52: an echo of the earlier takes out the later (refused, fails safe)', () => {
        const state = memory({ seq: MAX_STORED_SEQ, sessions: [] });
        const before = new ContextGrants(state, clock());
        const a = before.add('ses_a', [file(1)]);
        before.listed('ses_a', [file(1)], a);
        const after = new ContextGrants(state, clock());
        after.listed('ses_a', [file(1)], a);
        const b = after.add('ses_a', [file(2)]);
        expect(b).toBe(a);
        after.listed('ses_a', [], a);
        expect(after.check('ses_a', [file(2)]).ok).toBe(false);
        expect(after.check('ses_a', [file(1)]).ok).toBe(false);
      });
    });
  });

  describe('the workspace state rewritten at load when it held more than is kept', () => {
    const entry = (
      index: number,
      items: unknown[] = [{ item: file(index), listed: true, seq: 7 }],
    ) => ({
      sessionID: `ses_${String(index)}`,
      items,
    });
    const sessionsOf = (value: unknown) =>
      (value as { sessions: { sessionID: string; items: unknown[] }[] }).sessions;

    it('an empty state: no write', () => {
      const state = memory();
      new ContextGrants(state, clock());
      expect(state.saves).toBe(0);
      expect(state.value).toBeUndefined();
    });

    it('a clean state, as this build wrote it (0, 1 and 50 sessions; keys in any order): no write', () => {
      for (const count of [0, 1, MAX_GRANT_SESSIONS]) {
        const state = memory({
          seq: 7,
          sessions: Array.from({ length: count }, (_, index) => entry(index)),
        });
        new ContextGrants(state, clock());
        expect(state.saves, String(count)).toBe(0);
      }
      // The same item with its fields in another order: still what this build writes.
      const state = memory({
        sessions: [
          {
            items: [
              {
                seq: 7,
                listed: false,
                item: { label: 'f1.ts', uri: 'file:///work/f1.ts', kind: 'file' },
              },
            ],
            sessionID: 'ses_a',
          },
        ],
        seq: 7,
      });
      new ContextGrants(state, clock());
      expect(state.saves).toBe(0);
    });

    for (const count of [MAX_GRANT_SESSIONS + 1, 1000]) {
      it(`${String(count)} sessions: the newest ${String(MAX_GRANT_SESSIONS)} are written at load, once`, () => {
        const state = memory({
          seq: 7,
          sessions: Array.from({ length: count }, (_, index) => entry(index)),
        });
        new ContextGrants(state, clock());
        expect(state.saves).toBe(1);
        const sessions = sessionsOf(state.value);
        expect(sessions).toHaveLength(MAX_GRANT_SESSIONS);
        expect(sessions[0]?.sessionID).toBe(`ses_${String(count - MAX_GRANT_SESSIONS)}`);
        // The paths of the dropped sessions are gone from the workspace state.
        expect(JSON.stringify(state.value)).not.toContain('/work/f0.ts"');
        // A second load finds it clean.
        new ContextGrants(state, clock());
        expect(state.saves).toBe(1);
      });
    }

    it('the array kept before #197: migrated at load', () => {
      const state = memory([{ sessionID: 'ses_a', items: [{ item: file(1), listed: true }] }]);
      new ContextGrants(state, clock());
      expect(state.saves).toBe(1);
      expect(state.value).toEqual({
        seq: 0,
        sessions: [{ sessionID: 'ses_a', items: [{ item: file(1), listed: true, seq: 0 }] }],
      });
    });

    it('invalid sessions or items, items past the cap, broken numbers, a counter below an item: written at load', () => {
      for (const value of [
        { seq: 7, sessions: [entry(1), { sessionID: '', items: [] }] },
        { seq: 7, sessions: [entry(1), 'x'] },
        {
          seq: 7,
          sessions: [
            { sessionID: 'x'.repeat(300), items: [{ item: file(9), listed: true, seq: 7 }] },
          ],
        },
        { seq: 7, sessions: [entry(1, [{ item: file(1), listed: true, seq: 7 }, 'x'])] },
        { seq: 7, sessions: [entry(1, [{ item: agent, listed: true, seq: 7 }])] },
        {
          seq: 7,
          sessions: [entry(1, [{ item: { ...file(1), extra: 1 }, listed: true, seq: 7 }])],
        },
        { seq: 7, sessions: [entry(1, [{ item: file(1), listed: 'yes', seq: 7 }])] },
        { seq: 7, sessions: [entry(1, [{ item: file(1), listed: true, seq: -1 }])] },
        {
          seq: 7,
          sessions: [entry(1, [{ item: file(1), listed: true, seq: MAX_STORED_SEQ + 1 }])],
        },
        { seq: 'x', sessions: [entry(1)] },
        { seq: MAX_STORED_SEQ + 1, sessions: [] },
        { seq: 3, sessions: [entry(1)] },
        {
          seq: 7,
          sessions: [
            entry(
              1,
              Array.from({ length: MAX_GRANTS + 1 }, (_, index) => ({
                item: file(index),
                listed: false,
                seq: 7,
              })),
            ),
          ],
        },
        { seq: 7, sessions: [entry(1), entry(1)] },
        null,
        'x',
      ]) {
        const state = memory(value);
        new ContextGrants(state, clock());
        const name = JSON.stringify(value).slice(0, 80);
        expect(state.saves, name).toBe(1);
        // What was written is clean: the next load writes nothing.
        new ContextGrants(state, clock());
        expect(state.saves, name).toBe(1);
      }
    });

    it('a workspace state that cannot be read: no write', () => {
      const save = vi.fn();
      new ContextGrants({
        load: () => {
          throw new Error('broken');
        },
        save,
      });
      expect(save).not.toHaveBeenCalled();
    });
  });
});

describe('workspacePersistence (SPEC-CHAT-09)', () => {
  it('reads and writes the key; a write that fails is logged, not an unhandled rejection', async () => {
    const warn = vi.fn();
    const writes: [string, unknown][] = [];
    let fail = false;
    const memento = {
      get: (key: string) => (key === 'k' ? 'kept' : undefined),
      update: (key: string, value: unknown) => {
        writes.push([key, value]);
        return fail ? Promise.reject(new Error('/home/user/secret disk full')) : Promise.resolve();
      },
    };
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const persist = workspacePersistence(memento, 'k', { warn });
      expect(persist.load()).toBe('kept');
      persist.save([1]);
      fail = true;
      persist.save([2]);
      persist.save([3]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(writes).toEqual([
        ['k', [1]],
        ['k', [2]],
        ['k', [3]],
      ]);
      expect(warn.mock.calls).toEqual([
        ['Could not keep the context items in the workspace state'],
        ['Could not keep the context items in the workspace state'],
      ]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
