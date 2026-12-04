// SPEC-SES-03 (counts and tooltip rows), SPEC-SES-04 (the Quick Pick order), SPEC-SES-05 (the
// number on the badge): what the overview makes of a real store.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  pickEntries,
  scopedSessions,
  statusSummary,
  TOOLTIP_ROWS,
  waitingIDs,
  WaitClock,
} from '../../src/ui/sessionOverview';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';
import {
  answered,
  asks,
  fill,
  newStore,
  question,
  ROOT,
  type SessionSpec,
  started,
} from './waiting-fixture';

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

const german = JSON.parse(
  readFileSync(new URL('../../l10n/bundle.l10n.de.json', import.meta.url), 'utf8'),
) as Record<string, string>;
const inGerman: typeof format = (message, ...args) => format(german[message] ?? message, ...args);

describe('session overview', () => {
  let store: SessionStore;
  let open: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    store = newStore();
    open = [];
    store.registerOpenSessions(() => open);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const summary = () => statusSummary(store, ROOT, format);

  describe('scope', () => {
    it('is the sessions of the session root folder with their children; archived roots are out', () => {
      fill(store, [
        { id: 'A' },
        { id: 'A1', parentID: 'A', directory: '/elsewhere' },
        { id: 'web', directory: '/work/web' },
        { id: 'web1', parentID: 'web', directory: ROOT },
        { id: 'old', archived: true },
        { id: 'old1', parentID: 'old' },
      ]);
      expect(scopedSessions(store, ROOT).map((session) => session.id)).toEqual(['A', 'A1']);
    });

    it('lists a session without a folder, and a child whose parent is unknown', () => {
      store.applySnapshot({
        sessions: [
          { id: 'N', time: { created: 1, updated: 1 } },
          { id: 'O', parentID: 'gone', time: { created: 1, updated: 1 } },
        ],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });
      expect(scopedSessions(store, ROOT).map((session) => session.id)).toEqual(['N', 'O']);
    });
  });

  describe('statusSummary (SPEC-SES-03 AC-1)', () => {
    it('counts 2 open, 1 working, 1 waiting for permission and 1 running subagent', () => {
      fill(store, [{ id: 'A' }, { id: 'B' }, { id: 'C', parentID: 'B', agent: 'explore' }], {
        active: ['A', 'C'],
      });
      asks(store, 'per_1', 'C');
      open = ['A', 'B'];
      expect(summary()).toMatchObject({ open: 2, working: 1, waiting: 1, subagents: 1 });
    });

    it('counts a working session that waits for a permission as working and as waiting (SPEC-API-06)', () => {
      fill(store, [{ id: 'A' }], { active: ['A'] });
      asks(store, 'per_1', 'A');
      expect(summary()).toMatchObject({ open: 0, working: 1, waiting: 1, subagents: 0 });
    });

    it('counts questions and review holds as waiting, and nothing for an idle session', () => {
      fill(store, [{ id: 'A' }, { id: 'B' }, { id: 'C' }]);
      question(store, 'form_1', 'A');
      store.setFlag('B', 'review', true);
      expect(summary()).toMatchObject({ working: 0, waiting: 2, subagents: 0 });
    });

    it('counts running subagents at every depth, and never in the working count', () => {
      fill(
        store,
        [
          { id: 'R' },
          { id: 'C', parentID: 'R' },
          { id: 'G', parentID: 'C' },
          { id: 'S', parentID: 'R' },
        ],
        { active: ['C', 'G'] },
      );
      const counts = summary();
      expect(counts).toMatchObject({ working: 0, subagents: 2 });
      // C has G below it; both are rows, named after the root and, without an agent, their own title.
      expect(counts.lines).toEqual([
        { title: 'R (C)', statusText: 'Working', subagents: 1 },
        { title: 'R (G)', statusText: 'Working', subagents: 0 },
      ]);
    });

    it('lists the sessions with an open chat editor or that work or wait, waiting first, with their subagents', () => {
      fill(
        store,
        [
          { id: 'idle', title: 'Idle one', updated: NOW - 5_000 },
          { id: 'open', title: 'Open one', updated: NOW - 4_000 },
          { id: 'work', title: 'Working | one', updated: NOW - 3_000 },
          { id: 'sub', title: 'Child', parentID: 'work', agent: 'explore', updated: NOW - 2_000 },
          { id: 'wait', title: 'Waiting one', updated: NOW - 6_000 },
        ],
        { active: ['work', 'sub'] },
      );
      asks(store, 'per_1', 'wait');
      open = ['open'];
      expect(summary().lines).toEqual([
        { title: 'Waiting one', statusText: 'Waiting for permission', subagents: 0 },
        { title: 'Working | one (explore)', statusText: 'Working', subagents: 0 },
        { title: 'Working | one', statusText: 'Working', subagents: 1 },
        { title: 'Open one', statusText: 'Idle', subagents: 0 },
      ]);
      expect(summary().hidden).toBe(0);
    });

    it('lists an unattended session, also while it is idle, with ", unattended" after its status (SPEC-PERM-04)', () => {
      fill(store, [
        { id: 'idle', title: 'Idle one', updated: NOW - 5_000 },
        { id: 'away', title: 'Away one', updated: NOW - 4_000 },
      ]);
      store.setFlag('away', 'unattended', true);
      expect(summary().lines).toEqual([
        { title: 'Away one', statusText: 'Idle, unattended', subagents: 0 },
      ]);
      expect(statusSummary(store, ROOT, inGerman).lines[0]?.statusText).toBe(
        'Inaktiv, unbeaufsichtigt',
      );
    });

    it('cuts the rows at ten and says how many are left', () => {
      const specs: SessionSpec[] = Array.from({ length: 13 }, (_, index) => ({
        id: `s${String(index)}`,
      }));
      fill(store, specs, { active: specs.map((spec) => spec.id) });
      expect(summary().lines).toHaveLength(TOOLTIP_ROWS);
      expect(summary().hidden).toBe(3);
      expect(summary().working).toBe(13);
    });

    it('counts a chat editor of any session as open', () => {
      fill(store, [{ id: 'A' }]);
      open = ['A', 'elsewhere'];
      expect(summary().open).toBe(2);
    });
  });

  describe('waitingIDs (SPEC-SES-05 AC-1)', () => {
    it('is the badge: 1 while a permission request is pending, 0 once it is answered', () => {
      fill(store, [{ id: 'A' }, { id: 'B' }], { active: ['A'] });
      expect(waitingIDs(store, ROOT)).toEqual([]);
      asks(store, 'per_1', 'A');
      expect(waitingIDs(store, ROOT)).toEqual(['A']);
      answered(store, 'per_1', 'A');
      expect(waitingIDs(store, ROOT)).toEqual([]);
    });

    it('counts root and child sessions, but not those of another folder', () => {
      fill(store, [{ id: 'A' }, { id: 'C', parentID: 'A' }, { id: 'web', directory: '/work/web' }]);
      asks(store, 'per_1', 'C');
      asks(store, 'per_2', 'web');
      question(store, 'form_1', 'A');
      expect(waitingIDs(store, ROOT).sort()).toEqual(['A', 'C']);
    });
  });

  describe('German', () => {
    it('names the statuses of the rows and of the Quick Pick in German', () => {
      fill(store, [{ id: 'A', title: 'Alpha', updated: NOW - 300_000 }, { id: 'B' }], {
        active: ['B'],
      });
      asks(store, 'per_1', 'A');
      expect(statusSummary(store, ROOT, inGerman).lines).toEqual([
        { title: 'Alpha', statusText: 'Wartet auf Berechtigung', subagents: 0 },
        { title: 'B', statusText: 'Arbeitet', subagents: 0 },
      ]);
      const waits = new WaitClock();
      waits.update(['A'], NOW);
      const [first] = pickEntries(store, {
        root: ROOT,
        now: NOW,
        language: 'de',
        t: inGerman,
        waits,
      });
      expect(first).toMatchObject({
        label: 'Alpha',
        description: 'vor 5 Min.',
        detail: 'Wartet auf Berechtigung',
      });
    });

    it('has the badge texts in the German bundle, with the number', () => {
      expect(german['{0} session waiting for you']).toBe('{0} Sitzung wartet auf Sie');
      expect(german['{0} sessions waiting for you']).toBe('{0} Sitzungen warten auf Sie');
    });
  });

  describe('WaitClock', () => {
    it('remembers since when a session waits, and forgets it once it does not', () => {
      const clock = new WaitClock();
      clock.update(['A'], 100);
      clock.update(['A', 'B'], 200);
      expect(clock.waitingSince('A')).toBe(100);
      expect(clock.waitingSince('B')).toBe(200);
      clock.update(['B'], 300);
      expect(clock.waitingSince('A')).toBeUndefined();
      clock.update(['A', 'B'], 400);
      expect(clock.waitingSince('A')).toBe(400);
      expect(clock.waitingSince('B')).toBe(200);
    });
  });

  describe('pickEntries (SPEC-SES-04 AC-1)', () => {
    const entries = (waits = new WaitClock()) =>
      pickEntries(store, { root: ROOT, now: NOW, language: 'en', t: format, waits });

    it('lists the waiting session first, then the working ones, then the rest by last activity', () => {
      fill(
        store,
        [
          { id: 'one', title: 'One', updated: NOW - 60_000 },
          { id: 'two', title: 'Two', updated: NOW - 3_600_000 },
          { id: 'busy', title: 'Busy', updated: NOW - 120_000 },
          { id: 'new', title: 'New', updated: NOW - 300_000 },
          { id: 'wait', title: 'Waits', updated: NOW - 7_200_000 },
        ],
        { active: ['busy'] },
      );
      asks(store, 'per_1', 'wait');
      const waits = new WaitClock();
      waits.update(waitingIDs(store, ROOT), NOW - 1000);
      expect(entries(waits).map((entry) => entry.id)).toEqual([
        'wait',
        'busy',
        'one',
        'new',
        'two',
      ]);
      expect(entries(waits)[0]).toEqual({
        id: 'wait',
        icon: 'shield',
        label: 'Waits',
        description: '2 hr. ago',
        detail: 'Waiting for permission',
        waiting: true,
      });
      expect(entries(waits)[1]).toMatchObject({
        icon: 'sync~spin',
        detail: 'Working',
        waiting: false,
      });
      expect(entries(waits)[2]).toMatchObject({ waiting: false, description: '1 min. ago' });
    });

    it('lists the longest waiting first, whatever the last activity', () => {
      fill(store, [
        { id: 'a', updated: NOW - 1_000 },
        { id: 'b', updated: NOW - 9_000 },
        { id: 'c', updated: NOW - 5_000 },
      ]);
      const waits = new WaitClock();
      asks(store, 'per_b', 'b');
      waits.update(waitingIDs(store, ROOT), NOW - 50_000);
      asks(store, 'per_a', 'a');
      question(store, 'form_c', 'c');
      waits.update(waitingIDs(store, ROOT), NOW - 10_000);
      expect(entries(waits).map((entry) => entry.id)).toEqual(['b', 'a', 'c']);
    });

    it('includes the children with their subagent name and the status icons', () => {
      fill(store, [
        { id: 'R', title: 'Parent', updated: NOW - 600_000 },
        { id: 'C', title: 'Look around', parentID: 'R', agent: 'explore', updated: NOW - 300_000 },
      ]);
      expect(entries()).toEqual([
        {
          id: 'C',
          icon: 'circle-outline',
          label: 'Look around',
          description: 'explore · 5 min. ago',
          detail: 'Idle',
          waiting: false,
        },
        {
          id: 'R',
          icon: 'circle-outline',
          label: 'Parent',
          description: '10 min. ago',
          detail: 'Idle',
          waiting: false,
        },
      ]);
    });

    it('has a label for a session without a title, and none for other folders', () => {
      fill(store, [
        { id: 'A', title: ' ' },
        { id: 'web', directory: '/work/web' },
      ]);
      expect(entries().map((entry) => entry.label)).toEqual(['Untitled session']);
    });

    it('moves a session out of the waiting group once it works on', () => {
      fill(store, [{ id: 'A' }, { id: 'B' }], { active: ['B'] });
      asks(store, 'per_1', 'A');
      expect(entries().map((entry) => entry.id)).toEqual(['A', 'B']);
      answered(store, 'per_1', 'A');
      started(store, 'A');
      expect(entries().every((entry) => !entry.waiting)).toBe(true);
    });
  });
});
