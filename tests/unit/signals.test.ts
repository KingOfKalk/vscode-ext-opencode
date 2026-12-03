// SPEC-PERM-07: which events deserve a Notification, whether to tell, and the texts in English and
// German, with the real store.
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  latestPerRoot,
  needsInput,
  type Signal,
  SignalDetector,
  type SignalKind,
  signalLabel,
  signalText,
  shouldNotify,
} from '../../src/notify/signals';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';
import {
  answered,
  answeredForm,
  asks,
  failed,
  fill,
  interrupted,
  newStore,
  question,
  started,
  succeeded,
} from './waiting-fixture';

const german = JSON.parse(
  readFileSync(new URL('../../l10n/bundle.l10n.de.json', import.meta.url), 'utf8'),
) as Record<string, string>;
const inGerman: typeof format = (message, ...args) => format(german[message] ?? message, ...args);

describe('SignalDetector', () => {
  let store: SessionStore;
  let detector: SignalDetector;
  let now: number;
  const look = (quiet = false) => detector.update(store, now, quiet);

  beforeEach(() => {
    vi.useFakeTimers();
    now = 100_000;
    vi.setSystemTime(now);
    store = newStore();
    detector = new SignalDetector();
    fill(store, [
      { id: 'R', title: 'Fix the build' },
      { id: 'C', parentID: 'R', agent: 'explore' },
    ]);
    look(true);
  });

  const advance = (ms: number) => {
    now += ms;
    vi.setSystemTime(now);
  };

  it('signals a new permission request once, in the session that asks and its root', () => {
    asks(store, 'per_1', 'R');
    expect(look()).toEqual([{ kind: 'approval', sessionID: 'R', rootID: 'R' }]);
    expect(look()).toEqual([]);
    answered(store, 'per_1', 'R');
    expect(look()).toEqual([]);
  });

  it('names the root of a subagent that asks', () => {
    asks(store, 'per_2', 'C');
    expect(look()).toEqual([{ kind: 'approval', sessionID: 'C', rootID: 'R' }]);
  });

  it('signals a new question', () => {
    question(store, 'form_1', 'R');
    expect(look()).toEqual([{ kind: 'question', sessionID: 'R', rootID: 'R' }]);
    answeredForm(store, 'form_1', 'R');
    expect(look()).toEqual([]);
  });

  it('signals a review hold when the flag turns on, not while it stays', () => {
    store.setFlag('R', 'review', true);
    expect(look()).toEqual([{ kind: 'review', sessionID: 'R', rootID: 'R' }]);
    expect(look()).toEqual([]);
    store.setFlag('R', 'review', false);
    expect(look()).toEqual([]);
    store.setFlag('R', 'review', true);
    expect(look()).toEqual([{ kind: 'review', sessionID: 'R', rootID: 'R' }]);
  });

  it('signals a turn that failed, of the root and of a subagent, once each', () => {
    started(store, 'C');
    advance(10);
    failed(store, 'C');
    expect(look()).toEqual([{ kind: 'failed', sessionID: 'C', rootID: 'R' }]);
    expect(look()).toEqual([]);
    advance(10);
    started(store, 'R');
    advance(10);
    failed(store, 'R');
    expect(look()).toEqual([{ kind: 'failed', sessionID: 'R', rootID: 'R' }]);
    // The same session fails again: another turn, another signal.
    advance(10);
    started(store, 'R');
    advance(10);
    failed(store, 'R');
    expect(look()).toEqual([{ kind: 'failed', sessionID: 'R', rootID: 'R' }]);
  });

  it('does not signal a turn that succeeded or was stopped as failed', () => {
    started(store, 'R');
    succeeded(store, 'R');
    started(store, 'R');
    interrupted(store, 'R');
    expect(look()).toEqual([]);
  });

  it('only remembers on a quiet look: what waited before the connect is not news', () => {
    asks(store, 'per_old', 'R');
    question(store, 'form_old', 'R');
    store.setFlag('R', 'review', true);
    expect(look(true)).toEqual([]);
    expect(look()).toEqual([]);
    asks(store, 'per_new', 'R');
    expect(look()).toEqual([{ kind: 'approval', sessionID: 'R', rootID: 'R' }]);
  });

  describe('finished tasks (SPEC-SUB-04)', () => {
    it('reports a task 1 s after the tree went idle with a successful last turn, once', () => {
      started(store, 'R');
      look();
      advance(5_000);
      succeeded(store, 'R');
      look();
      expect(detector.nextDueIn(now)).toBe(1000);
      advance(999);
      expect(detector.due(store, now)).toEqual([]);
      advance(1);
      expect(detector.due(store, now)).toEqual([{ kind: 'finished', sessionID: 'R', rootID: 'R' }]);
      expect(detector.due(store, now + 10_000)).toEqual([]);
    });

    it('does not report while a subagent works after the parent turn ended (AC-1)', () => {
      started(store, 'R');
      started(store, 'C');
      look();
      advance(1_000);
      succeeded(store, 'R');
      look();
      advance(30_000);
      expect(detector.due(store, now)).toEqual([]);
      succeeded(store, 'C');
      // The subagent's result starts a follow-up turn of the parent within the hold.
      advance(400);
      started(store, 'R');
      look();
      advance(1_000);
      expect(detector.due(store, now)).toEqual([]);
      succeeded(store, 'R');
      look();
      advance(1_000);
      expect(detector.due(store, now)).toEqual([{ kind: 'finished', sessionID: 'R', rootID: 'R' }]);
    });

    it('says nothing for a task that failed (it told so), was stopped, or waits for review', () => {
      started(store, 'R');
      look();
      failed(store, 'R');
      look();
      advance(1_000);
      expect(detector.due(store, now)).toEqual([]);

      advance(10);
      started(store, 'R');
      look();
      interrupted(store, 'R');
      look();
      advance(1_000);
      expect(detector.due(store, now)).toEqual([]);

      advance(10);
      started(store, 'R');
      look();
      succeeded(store, 'R');
      store.setFlag('R', 'review', true);
      look();
      advance(1_000);
      expect(detector.due(store, now)).toEqual([]);
    });

    it('does not report a root that never worked', () => {
      advance(60_000);
      look();
      expect(detector.due(store, now + 5_000)).toEqual([]);
    });
  });
});

describe('shouldNotify (SPEC-PERM-07)', () => {
  it.each([
    [{ unattended: false, visible: true, focused: true }, false],
    [{ unattended: false, visible: false, focused: true }, true],
    [{ unattended: false, visible: true, focused: false }, true],
    [{ unattended: false, visible: false, focused: false }, true],
    // AC-2: an unattended session whose chat editor is visible.
    [{ unattended: true, visible: true, focused: true }, true],
  ])('%j -> %s', (attention, expected) => {
    expect(shouldNotify(attention)).toBe(expected);
  });
});

describe('latestPerRoot', () => {
  it('keeps the newest signal of each root: one Notification per session, a newer replaces the older', () => {
    const signals: Signal[] = [
      { kind: 'approval', sessionID: 'C', rootID: 'R' },
      { kind: 'finished', sessionID: 'X', rootID: 'X' },
      { kind: 'question', sessionID: 'R', rootID: 'R' },
    ];
    expect(latestPerRoot(signals)).toEqual([
      { kind: 'finished', sessionID: 'X', rootID: 'X' },
      { kind: 'question', sessionID: 'R', rootID: 'R' },
    ]);
  });
});

describe('texts', () => {
  const KINDS: SignalKind[] = ['finished', 'failed', 'approval', 'question', 'review'];

  it('says the title and the kind, in English', () => {
    expect(KINDS.map((kind) => signalText(kind, 'Fix the build', format))).toEqual([
      'Fix the build: finished',
      'Fix the build: failed',
      'Fix the build: needs your approval',
      'Fix the build: asks a question',
      'Fix the build: waits for review',
    ]);
  });

  it('and in German', () => {
    expect(KINDS.map((kind) => signalText(kind, 'Fix the build', inGerman))).toEqual([
      'Fix the build: fertig',
      'Fix the build: fehlgeschlagen',
      'Fix the build: braucht Ihre Zustimmung',
      'Fix the build: stellt eine Frage',
      'Fix the build: wartet auf Prüfung',
    ]);
  });

  it('knows which kinds need the user', () => {
    expect(KINDS.filter(needsInput)).toEqual(['approval', 'question', 'review']);
  });

  describe('signalLabel', () => {
    let store: SessionStore;
    beforeEach(() => {
      store = newStore();
      fill(store, [
        { id: 'R', title: '  Fix\nthe   build ' },
        { id: 'C', parentID: 'R', agent: 'explore', title: 'Child task: read secrets' },
        { id: 'D', parentID: 'R' },
        { id: 'E', title: '' },
        { id: 'L', title: 'x'.repeat(200) },
      ]);
    });

    it('is the title of a root session, on one line', () => {
      expect(signalLabel(store, { kind: 'finished', sessionID: 'R', rootID: 'R' }, format)).toBe(
        'Fix the build',
      );
    });

    it("is the parent's title and the subagent's name for a child (never the child's own text)", () => {
      expect(signalLabel(store, { kind: 'approval', sessionID: 'C', rootID: 'R' }, format)).toBe(
        'Fix the build (explore)',
      );
      expect(signalLabel(store, { kind: 'approval', sessionID: 'D', rootID: 'R' }, format)).toBe(
        'Fix the build',
      );
    });

    it('has a name for an untitled session, and shortens a long title', () => {
      expect(signalLabel(store, { kind: 'failed', sessionID: 'E', rootID: 'E' }, format)).toBe(
        'Untitled session',
      );
      const label = signalLabel(store, { kind: 'failed', sessionID: 'L', rootID: 'L' }, format);
      expect(label).toHaveLength(60);
      expect(label.endsWith('…')).toBe(true);
    });
  });
});
