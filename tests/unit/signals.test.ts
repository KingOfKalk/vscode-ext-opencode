// SPEC-PERM-07: which events deserve a Notification, whether to tell, and the texts in English and
// German, with the real store.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { TaskResults } from '../../src/review/summary';
import type { Flag, IndexedTurn, StoreChange } from '../../src/store/state';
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
  const look = (quiet = false) => detector.update(store, now, { quiet });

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

  it('signals a held edit as its own kind, not as an approval or a task result (#358)', () => {
    detector = new SignalDetector({ held: (id) => id === 'per_h' });
    look(true);
    asks(store, 'per_h', 'C');
    asks(store, 'per_a', 'R');
    expect(look()).toEqual([
      { kind: 'held-edit', sessionID: 'C', rootID: 'R' },
      { kind: 'approval', sessionID: 'R', rootID: 'R' },
    ]);
    expect(look()).toEqual([]);
  });

  it('signals a held edit of an unattended session, which never answers it (#358)', () => {
    detector = new SignalDetector({ held: (id) => id === 'per_h' });
    store.setFlag('C', 'unattended', true);
    look(true);
    asks(store, 'per_h', 'C');
    asks(store, 'per_u', 'C');
    expect(look()).toEqual([{ kind: 'held-edit', sessionID: 'C', rootID: 'R' }]);
  });

  it('names the root of a subagent that asks', () => {
    asks(store, 'per_2', 'C');
    expect(look()).toEqual([{ kind: 'approval', sessionID: 'C', rootID: 'R' }]);
  });

  describe("a grandchild's request (SPEC-SUB-03, SPEC-PERM-07, #304)", () => {
    beforeEach(() => {
      fill(store, [
        { id: 'R', title: 'Fix the build' },
        { id: 'C', parentID: 'R', agent: 'explore' },
        { id: 'G', parentID: 'C', agent: 'general' },
        { id: 'H', parentID: 'C', agent: 'plan' },
      ]);
      look(true);
    });

    it('signals once, for its root; answered, it signals nothing more; its question tells too', () => {
      asks(store, 'per_g', 'G');
      expect(look()).toEqual([{ kind: 'approval', sessionID: 'G', rootID: 'R' }]);
      expect(look()).toEqual([]);
      answered(store, 'per_g', 'G');
      expect(look()).toEqual([]);
      question(store, 'frm_g', 'G');
      expect(look()).toEqual([{ kind: 'question', sessionID: 'G', rootID: 'R' }]);
      expect(look()).toEqual([]);
    });

    it('0, 1 and n: 30 requests of two grandchildren and their parent are 30 signals, one notification for the root', () => {
      expect(look()).toEqual([]);
      for (let index = 0; index < 10; index++) {
        asks(store, `per_c${String(index)}`, 'C');
        asks(store, `per_g${String(index)}`, 'G');
        asks(store, `per_h${String(index)}`, 'H');
      }
      const signals = look();
      expect(signals).toHaveLength(30);
      for (const id of ['C', 'G', 'H']) {
        expect(signals.filter((signal) => signal.sessionID === id)).toHaveLength(10);
      }
      expect(signals.every((signal) => signal.rootID === 'R')).toBe(true);
      expect(look()).toEqual([]);
      // One notification per root, whatever the number of requests.
      expect(latestPerRoot(signals)).toHaveLength(1);
    });

    it("the notification names the root's title and the grandchild's agent, not the chain", () => {
      const signal: Signal = { kind: 'approval', sessionID: 'G', rootID: 'R' };
      expect(signalLabel(store, signal, format)).toBe('Fix the build (general)');
    });
  });

  it('no "needs your approval" for a request of an unattended session, its questions still tell (SPEC-PERM-04)', () => {
    store.setFlag('C', 'unattended', true);
    for (let index = 0; index < 30; index++) asks(store, `per_${String(index)}`, 'C');
    expect(look()).toEqual([]);
    question(store, 'form_1', 'C');
    expect(look()).toEqual([{ kind: 'question', sessionID: 'C', rootID: 'R' }]);
    // The root is not unattended: its request tells.
    asks(store, 'per_r', 'R');
    expect(look()).toEqual([{ kind: 'approval', sessionID: 'R', rootID: 'R' }]);
  });

  it('a request of an unattended session whose automatic reply OpenCode refused tells once; so does one left when the session goes back to as configured', () => {
    const refused = new Set<string>();
    detector = new SignalDetector({ refused: (id) => refused.has(id) });
    look(true);
    store.setFlag('C', 'unattended', true);
    asks(store, 'per_1', 'C');
    asks(store, 'per_2', 'C');
    expect(look()).toEqual([]);
    refused.add('per_1');
    expect(look()).toEqual([{ kind: 'approval', sessionID: 'C', rootID: 'R' }]);
    expect(look()).toEqual([]);
    // Back to as configured with a request still pending: it waits for the user now.
    store.setFlag('C', 'unattended', false);
    expect(look()).toEqual([{ kind: 'approval', sessionID: 'C', rootID: 'R' }]);
    expect(look()).toEqual([]);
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

    it('does not say "finished" when the instance ends mid-task, also after an earlier turn that succeeded', () => {
      started(store, 'R');
      look();
      succeeded(store, 'R');
      look();
      advance(1_000);
      expect(detector.due(store, now)).toHaveLength(1);

      advance(10);
      started(store, 'R');
      look();
      advance(5_000);
      // The statuses go idle without an execution event: the outcome is still the earlier turn's.
      store.instanceEnded();
      look();
      advance(1_000);
      expect(store.session('R')?.outcome).toBe('succeeded');
      expect(detector.due(store, now)).toEqual([]);

      // The next real turn is a task again.
      advance(10);
      started(store, 'R');
      look();
      succeeded(store, 'R');
      look();
      advance(1_000);
      expect(detector.due(store, now)).toEqual([{ kind: 'finished', sessionID: 'R', rootID: 'R' }]);
    });

    it('does not say "finished" for a message that went straight to a subagent (the root never ran)', () => {
      started(store, 'R');
      look();
      succeeded(store, 'R');
      look();
      advance(1_000);
      expect(detector.due(store, now)).toHaveLength(1);

      advance(60_000);
      started(store, 'C');
      look();
      advance(1_000);
      succeeded(store, 'C');
      look();
      advance(1_000);
      expect(detector.due(store, now)).toEqual([]);
    });

    it('says nothing for a root flagged as stopped, or a review hold on a subagent', () => {
      started(store, 'R');
      look();
      succeeded(store, 'R');
      store.setFlag('R', 'interrupted', true);
      look();
      advance(1_000);
      expect(detector.due(store, now)).toEqual([]);

      store.setFlag('R', 'interrupted', false);
      advance(10);
      started(store, 'R');
      look();
      succeeded(store, 'R');
      store.setFlag('C', 'review', true);
      look();
      advance(1_000);
      expect(detector.due(store, now)).toEqual([]);
    });
  });

  describe('after a resync (reset)', () => {
    const resetLook = () => detector.update(store, now, { reset: true });

    it('tells a failed turn only for a session that was busy before', () => {
      started(store, 'C');
      look();
      advance(10);
      fill(store, [
        { id: 'R', title: 'Fix the build' },
        { id: 'C', parentID: 'R', agent: 'explore', outcome: 'failed', idle: now + 5 },
        { id: 'O', outcome: 'failed', idle: now + 5 },
      ]);
      const signals = resetLook();
      // C was working and failed meanwhile; O's failure is old news.
      expect(signals).toEqual([{ kind: 'failed', sessionID: 'C', rootID: 'R' }]);
      expect(resetLook()).toEqual([]);
    });

    it('does not tell a failed or finished turn again when only the resync happens', () => {
      started(store, 'R');
      look();
      advance(10);
      failed(store, 'R');
      expect(look()).toHaveLength(1);
      started(store, 'C');
      look();
      succeeded(store, 'C');
      look();
      advance(2_000);
      detector.due(store, now);
      advance(10);
      // The snapshot of the same state, with the server's own times.
      fill(store, [
        { id: 'R', title: 'Fix the build', outcome: 'failed', idle: now + 7_000 },
        { id: 'C', parentID: 'R', agent: 'explore', outcome: 'succeeded', idle: now + 7_000 },
      ]);
      advance(10);
      expect(resetLook()).toEqual([]);
      advance(5_000);
      expect(detector.due(store, now)).toEqual([]);
      expect(detector.nextDueIn(now)).toBeUndefined();
    });
  });

  describe('looking at what changed', () => {
    it('inspects only the changed sessions and the tasks under way, with one index of the children', () => {
      const specs = [{ id: 'R', title: 'Fix the build' }];
      for (let i = 0; i < 200; i++) {
        specs.push({ id: `r${String(i)}`, title: `Session ${String(i)}` });
        specs.push({ id: `c${String(i)}`, parentID: `r${String(i)}`, agent: 'explore' } as never);
      }
      fill(store, specs);
      look(true);

      const calls = { status: 0, descendants: 0 };
      const counting = Object.create(store) as SessionStore;
      counting.serverStatus = (id) => {
        calls.status++;
        return store.serverStatus(id);
      };
      counting.descendants = (id) => {
        calls.descendants++;
        return store.descendants(id);
      };

      started(store, 'r5');
      detector.update(counting, now, { sessionIDs: new Set(['r5']) });
      expect(calls.descendants).toBe(0);
      expect(calls.status).toBeLessThan(10);

      // A look at everything is what costs: one status read per session at least.
      calls.status = 0;
      detector.update(counting, now, {});
      expect(calls.descendants).toBe(0);
      expect(calls.status).toBeGreaterThanOrEqual(400);

      // The task under way is observed on every look, and ends without a look at its session.
      succeeded(store, 'r5');
      detector.update(counting, now, { sessionIDs: new Set(['r5']) });
      advance(1_000);
      detector.update(counting, now, { sessionIDs: new Set(['r6']) });
      expect(detector.due(store, now)).toEqual([
        { kind: 'finished', sessionID: 'r5', rootID: 'r5' },
      ]);
    });

    it('signals a request of a subagent in a partial look, with its root', () => {
      asks(store, 'per_p', 'C');
      expect(detector.update(store, now, { sessionIDs: new Set(['C']) })).toEqual([
        { kind: 'approval', sessionID: 'C', rootID: 'R' },
      ]);
    });
  });
});

describe('the task result hears of every task end (SPEC-CHG-10, #235)', () => {
  let store: SessionStore;
  let now: number;

  beforeEach(() => {
    vi.useFakeTimers();
    now = 100_000;
    vi.setSystemTime(now);
    store = newStore();
    fill(store, [{ id: 'R', title: 'Fix the build' }]);
  });

  const advance = (ms: number) => {
    now += ms;
    vi.setSystemTime(now);
  };

  it('calls `ended` with the task start for a task that succeeded, failed or was stopped, before the review check', () => {
    const ends: [string, number][] = [];
    const detector = new SignalDetector({
      // The task result sets the flag here: the task waits for review, it is not "finished".
      ended: (rootID, start) => {
        ends.push([rootID, start]);
        store.setFlag(rootID, 'review', true);
        return true;
      },
    });
    detector.update(store, now, { quiet: true });
    started(store, 'R');
    detector.update(store, now);
    const start = now;
    advance(2_000);
    succeeded(store, 'R');
    detector.update(store, now);
    advance(1_000);
    expect(detector.due(store, now)).toEqual([]);
    expect(ends).toEqual([['R', start]]);

    store.setFlag('R', 'review', false);
    advance(10);
    started(store, 'R');
    detector.update(store, now);
    failed(store, 'R');
    detector.update(store, now);
    advance(1_000);
    detector.due(store, now);
    advance(10);
    started(store, 'R');
    detector.update(store, now);
    interrupted(store, 'R');
    detector.update(store, now);
    advance(1_000);
    detector.due(store, now);
    expect(ends).toHaveLength(3);
  });

  it('a task result that throws does not cost the notification', () => {
    const detector = new SignalDetector({
      ended: () => {
        throw new Error('boom');
      },
    });
    detector.update(store, now, { quiet: true });
    started(store, 'R');
    detector.update(store, now);
    advance(2_000);
    succeeded(store, 'R');
    detector.update(store, now);
    advance(1_000);
    expect(detector.due(store, now)).toEqual([{ kind: 'finished', sessionID: 'R', rootID: 'R' }]);
  });

  it('a review flag that is no news (a reload, another window, a mode switch) does not tell', () => {
    let news = false;
    const detector = new SignalDetector({ reviewNews: () => news });
    detector.update(store, now, { quiet: true });
    store.setFlag('R', 'review', true);
    expect(detector.update(store, now)).toEqual([]);
    store.setFlag('R', 'review', false);
    detector.update(store, now);
    news = true;
    store.setFlag('R', 'review', true);
    expect(detector.update(store, now)).toEqual([{ kind: 'review', sessionID: 'R', rootID: 'R' }]);
  });
});

describe('the task result and the detector together (SPEC-CHG-06, #235, review 1)', () => {
  let store: SessionStore;
  let now: number;
  let results: TaskResults | undefined;
  let turns: IndexedTurn[];

  beforeEach(() => {
    vi.useFakeTimers();
    now = 100_000;
    vi.setSystemTime(now);
    store = newStore();
    fill(store, [{ id: 'R', title: 'Fix the build' }]);
    turns = [];
  });
  afterEach(() => {
    results?.dispose();
    results = undefined;
  });

  const advance = (ms: number) => {
    now += ms;
    vi.setSystemTime(now);
  };
  const turn = (id: string, paths: string[]): IndexedTurn => ({
    id,
    at: now,
    open: false,
    paths: new Set(paths),
    more: 0,
    steps: new Set(),
  });

  /**
   * The notifier's wiring: the detector looks at every store change (so a flag a task end sets is
   * seen while it is news) and at the task-end hold; `told` is everything it would show.
   */
  function wire(resolved = false) {
    const flagsOn: string[] = [];
    const summaryStore = {
      session: (id: string) => store.session(id),
      sessions: () => store.sessions(),
      messages: (id: string) => store.messages(id),
      reviewTurns: () => turns,
      hasFlag: (id: string, flag: Flag) => store.hasFlag(id, flag),
      setFlag: (id: string, flag: Flag, on: boolean) => {
        if (on) flagsOn.push(id);
        store.setFlag(id, flag, on);
      },
      onDidChange: (listener: (change: StoreChange) => void) => store.onDidChange(listener),
    };
    const summary = new TaskResults({
      store: summaryStore,
      review: {
        changes: () => undefined,
        // `resolved`: the task's set is read, and every file of it accepted already (R2-5).
        cachedChanges: (sessionID: string, key: string) =>
          resolved
            ? {
                sessionID,
                turn: key,
                state: 'ready' as const,
                changes: [
                  {
                    path: 'a.ts',
                    kind: 'modified' as const,
                    added: 1,
                    removed: 0,
                    binary: false,
                    truncated: false,
                  },
                ],
                final: true,
                reading: false,
              }
            : undefined,
        statesOf: () => () => (resolved ? 'accepted' : 'unreviewed'),
        resolvesTask: () => true,
        viewChanges: () => undefined,
        peekChanges: () => undefined,
        wholeChanges: () => Promise.resolve(undefined),
        listed: () => Promise.resolve(undefined),
        nameNow: () => Promise.resolve(),
        onDidChange: () => ({ dispose: () => undefined }),
      },
      states: { setTasks: () => Promise.resolve() },
      mode: () => 'perTask',
      log: { debug: () => undefined, warn: () => undefined },
      t: (message) => message,
      now: () => now,
      defer: (run) => run(),
    });
    results = summary;
    const told: Signal[] = [];
    const detector = new SignalDetector({
      ended: (rootID, start) => summary.ended(rootID, start),
      reviewNews: (id) => summary.reviewNews(id),
    });
    detector.update(store, now, { quiet: true });
    store.onDidChange(() => told.push(...detector.update(store, now)));
    const due = () => told.push(...detector.due(store, now));
    return { told, due, flagsOn };
  }

  it('B1: a task whose turns named no file says "finished" and never sets the flag', () => {
    const { told, due, flagsOn } = wire();
    started(store, 'R');
    turns.push(turn('msg_u1', []));
    advance(2_000);
    succeeded(store, 'R');
    advance(1_000);
    due();
    expect(told).toEqual([{ kind: 'finished', sessionID: 'R', rootID: 'R' }]);
    expect(flagsOn).toEqual([]);
    expect(store.hasFlag('R', 'review')).toBe(false);
  });

  // SPEC-CHG-10 AC-2
  it('AC-2 of SPEC-CHG-10: sent while unreviewed, the flag stays through the run, and the next task end tells again', () => {
    const { told, due } = wire();
    started(store, 'R');
    turns.push(turn('msg_u1', ['a.ts']));
    advance(2_000);
    succeeded(store, 'R');
    advance(1_000);
    due();
    expect(told).toEqual([{ kind: 'review', sessionID: 'R', rootID: 'R' }]);
    expect(store.hasFlag('R', 'review')).toBe(true);

    // The user sends while a.ts waits for review: nothing holds the send, the flag stays.
    told.length = 0;
    advance(10);
    started(store, 'R');
    turns.push(turn('msg_u2', ['b.ts']));
    expect(store.hasFlag('R', 'review')).toBe(true);
    advance(2_000);
    succeeded(store, 'R');
    expect(store.hasFlag('R', 'review')).toBe(true);
    advance(1_000);
    due();
    // I3: the second task end says "waits for review" again, not nothing and not "finished".
    expect(told).toEqual([{ kind: 'review', sessionID: 'R', rootID: 'R' }]);
    expect(store.hasFlag('R', 'review')).toBe(true);
  });

  it('a task with no files while an earlier one waits: "finished", the flag stays', () => {
    const { told, due } = wire();
    started(store, 'R');
    turns.push(turn('msg_u1', ['a.ts']));
    advance(2_000);
    succeeded(store, 'R');
    advance(1_000);
    due();
    told.length = 0;
    advance(10);
    started(store, 'R');
    turns.push(turn('msg_u2', []));
    advance(2_000);
    succeeded(store, 'R');
    advance(1_000);
    due();
    expect(told).toEqual([{ kind: 'finished', sessionID: 'R', rootID: 'R' }]);
    expect(store.hasFlag('R', 'review')).toBe(true);
  });

  it('R2-5: a task whose files were all reviewed before it ended says "finished" and sets no flag', () => {
    const { told, due, flagsOn } = wire(true);
    started(store, 'R');
    turns.push(turn('msg_u1', ['a.ts']));
    advance(2_000);
    succeeded(store, 'R');
    advance(1_000);
    due();
    expect(told).toEqual([{ kind: 'finished', sessionID: 'R', rootID: 'R' }]);
    expect(flagsOn).toEqual([]);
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
  const KINDS: SignalKind[] = ['finished', 'failed', 'approval', 'question', 'review', 'held-edit'];

  it('says the title and the kind, in English', () => {
    expect(KINDS.map((kind) => signalText(kind, 'Fix the build', format))).toEqual([
      'Fix the build: finished',
      'Fix the build: failed',
      'Fix the build: needs your approval',
      'Fix the build: asks a question',
      'Fix the build: waits for review',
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
      'Fix the build: wartet auf Prüfung',
    ]);
  });

  it('knows which kinds need the user', () => {
    expect(KINDS.filter(needsInput)).toEqual(['approval', 'question', 'review', 'held-edit']);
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

    it('makes no link of a title that is Markdown (the messages read links)', () => {
      fill(store, [
        { id: 'M', title: 'Click [here](command:workbench.action.quit) now' },
        { id: 'N', parentID: 'M', agent: '[x](command:y)' },
      ]);
      const label = signalLabel(store, { kind: 'approval', sessionID: 'N', rootID: 'M' }, format);
      expect(label).toBe(
        'Click ［here］（command:workbench.action.quit） now (［x］（command:y）)',
      );
      expect(signalLabel(store, { kind: 'finished', sessionID: 'M', rootID: 'M' }, format)).toBe(
        'Click ［here］（command:workbench.action.quit） now',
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
