// SPEC-PERM-07, SPEC-SUB-04: the Notifications with the stand-in `vscode` and a real store: when
// they show, what they say, "Open", one per session, and the 1 s of the task-end hold.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Notifier } from '../../src/notify/notifier';
import { type OpenTarget, SessionOpeners } from '../../src/sessions/actions';
import type { SessionStore } from '../../src/store/store';
import { mock } from './vscode-mock';
import {
  answered,
  asks,
  failed,
  fill,
  interrupted,
  newStore,
  question,
  started,
  succeeded,
} from './waiting-fixture';

describe('Notifier', () => {
  let store: SessionStore;
  let notifier: Notifier;
  let visible: Set<string>;
  let opened: [string, OpenTarget | undefined][];
  let debug: string[];

  const texts = () => mock.notifications.map((n) => `${n.kind}: ${n.message}`);
  const sessions = () =>
    fill(store, [
      { id: 'R', title: 'Fix the build' },
      { id: 'C', parentID: 'R', agent: 'explore' },
      { id: 'U', title: 'Unattended one' },
    ]);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    mock.reset();
    store = newStore();
    visible = new Set();
    opened = [];
    debug = [];
    const openers = new SessionOpeners();
    openers.register((id, target) => {
      opened.push([id, target]);
    });
    sessions();
    notifier = new Notifier({
      store,
      chats: { isVisible: (id) => visible.has(id) },
      openers,
      logger: { debug: (message) => debug.push(message) },
    });
  });

  afterEach(() => {
    notifier.dispose();
    vi.useRealTimers();
  });

  describe('when it shows', () => {
    it('tells of a permission request while the chat editor is in a background tab', () => {
      asks(store, 'per_1', 'R');
      expect(mock.notifications).toEqual([
        { kind: 'warning', message: 'Fix the build: needs your approval', items: ['Open'] },
      ]);
    });

    it('tells nothing while the chat editor is visible and the window has the focus', () => {
      visible.add('R');
      asks(store, 'per_1', 'R');
      question(store, 'form_1', 'R');
      expect(mock.notifications).toEqual([]);
    });

    it('tells when the chat editor is visible but the window has no focus', () => {
      visible.add('R');
      mock.windowFocused = false;
      asks(store, 'per_1', 'R');
      expect(texts()).toEqual(['warning: Fix the build: needs your approval']);
    });

    it('tells always for an unattended session, also with its chat editor in sight (AC-2)', () => {
      visible.add('U');
      store.setFlag('U', 'unattended', true);
      started(store, 'U');
      succeeded(store, 'U');
      vi.advanceTimersByTime(1000);
      expect(texts()).toEqual(['info: Unattended one: finished']);
    });

    it('takes the chat editor of the parent as the one the user sees for a subagent', () => {
      visible.add('R');
      asks(store, 'per_1', 'C');
      expect(mock.notifications).toEqual([]);
      visible.clear();
      asks(store, 'per_2', 'C');
      expect(texts()).toEqual(['warning: Fix the build (explore): needs your approval']);
    });

    it('treats an unattended parent as unattended for its subagent', () => {
      visible.add('R');
      store.setFlag('R', 'unattended', true);
      asks(store, 'per_1', 'C');
      expect(texts()).toEqual(['warning: Fix the build (explore): needs your approval']);
    });
  });

  describe('what it tells', () => {
    it('a question, a review hold and a failed turn', () => {
      question(store, 'form_1', 'R');
      store.setFlag('U', 'review', true);
      started(store, 'R');
      vi.advanceTimersByTime(10);
      failed(store, 'R');
      expect(texts()).toEqual([
        'warning: Fix the build: asks a question',
        'warning: Unattended one: waits for review',
        'error: Fix the build: failed',
      ]);
    });

    it('a finished task only 1 s after the tree went idle, in a background tab (AC-1)', () => {
      started(store, 'R');
      vi.advanceTimersByTime(5_000);
      succeeded(store, 'R');
      vi.advanceTimersByTime(999);
      expect(mock.notifications).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(mock.notifications).toEqual([
        { kind: 'info', message: 'Fix the build: finished', items: ['Open'] },
      ]);
      vi.advanceTimersByTime(60_000);
      expect(mock.notifications).toHaveLength(1);
    });

    it('no finished notice while a subagent works or its result starts a follow-up turn (SPEC-SUB-04 AC-1)', () => {
      started(store, 'R');
      started(store, 'C');
      vi.advanceTimersByTime(2_000);
      succeeded(store, 'R');
      vi.advanceTimersByTime(20_000);
      expect(mock.notifications).toEqual([]);
      succeeded(store, 'C');
      vi.advanceTimersByTime(500);
      started(store, 'R');
      vi.advanceTimersByTime(5_000);
      expect(mock.notifications).toEqual([]);
      succeeded(store, 'R');
      vi.advanceTimersByTime(1_000);
      expect(texts()).toEqual(['info: Fix the build: finished']);
    });

    it('no finished notice for a stopped task, or after a failure it told of already', () => {
      started(store, 'R');
      interrupted(store, 'R');
      vi.advanceTimersByTime(5_000);
      expect(mock.notifications).toEqual([]);
      started(store, 'R');
      vi.advanceTimersByTime(10);
      failed(store, 'R');
      vi.advanceTimersByTime(5_000);
      expect(texts()).toEqual(['error: Fix the build: failed']);
    });

    it('nothing that waited before the first snapshot is news', () => {
      const fresh = newStore();
      const openers = new SessionOpeners();
      const second = new Notifier({
        store: fresh,
        chats: { isVisible: () => false },
        openers,
        logger: { debug: () => undefined },
      });
      fill(fresh, [{ id: 'R', title: 'Old' }], {
        permissions: [{ id: 'per_old', sessionID: 'R', action: 'read', resources: [] }],
        forms: [{ id: 'form_old', sessionID: 'R', title: 'Q', fields: [] }],
      });
      expect(mock.notifications).toEqual([]);
      // A later resync that brings a new request is news.
      fill(fresh, [{ id: 'R', title: 'Old' }], {
        permissions: [
          { id: 'per_old', sessionID: 'R', action: 'read', resources: [] },
          { id: 'per_new', sessionID: 'R', action: 'read', resources: [] },
        ],
      });
      expect(texts()).toEqual(['warning: Old: needs your approval']);
      second.dispose();
    });

    it('tells a resync that found a turn failed meanwhile', () => {
      store.applySnapshot({
        sessions: [
          {
            id: 'R',
            title: 'Fix the build',
            location: { directory: '/work/api' },
            time: { created: 1, updated: 2, idle: 3 },
            outcome: 'failed',
          },
        ],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });
      expect(texts()).toEqual(['error: Fix the build: failed']);
    });

    it('never carries prompt text, tool output or form answers, and logs only the kind (SPEC-PLAT-04)', () => {
      store.applyEvent({
        type: 'permission.asked',
        id: 'evt_secret',
        created: 1,
        data: {
          id: 'per_s',
          sessionID: 'R',
          action: 'bash',
          resources: ['rm -rf secret-plan'],
          message: 'Run rm -rf secret-plan',
        },
        raw: {},
      });
      question(store, 'form_s', 'R');
      expect(texts().join('\n')).not.toMatch(/secret|rm -rf|Which one/);
      expect(debug).toEqual(['Notified: approval', 'Notified: question']);
    });
  });

  describe('one per session at a time', () => {
    it('collapses signals of one session that arise together into the newest', () => {
      store.applySnapshot({
        sessions: [
          {
            id: 'R',
            title: 'Fix the build',
            location: { directory: '/work/api' },
            time: { created: 1, updated: 2 },
          },
        ],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });
      store.batch(() => {
        asks(store, 'per_1', 'R');
        question(store, 'form_1', 'R');
      });
      expect(texts()).toEqual(['warning: Fix the build: asks a question']);
    });

    it('tells each session of its own', () => {
      store.batch(() => {
        asks(store, 'per_1', 'R');
        asks(store, 'per_2', 'U');
      });
      expect(texts()).toEqual([
        'warning: Fix the build: needs your approval',
        'warning: Unattended one: needs your approval',
      ]);
    });

    it('shows a request once, not again for another change in the session', () => {
      asks(store, 'per_1', 'R');
      started(store, 'R');
      answered(store, 'per_1', 'R');
      expect(texts()).toEqual(['warning: Fix the build: needs your approval']);
    });
  });

  describe('"Open"', () => {
    it('opens the chat editor with what waits focused for a request', async () => {
      mock.answer = () => 'Open';
      asks(store, 'per_1', 'R');
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toEqual([['R', 'pending']]);
    });

    it("opens the parent's chat editor for a subagent's request: its pending area has the card", async () => {
      mock.answer = () => 'Open';
      asks(store, 'per_1', 'C');
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toEqual([['R', 'pending']]);
    });

    it('opens the chat editor of a finished task, nothing focused in particular', async () => {
      mock.answer = () => 'Open';
      started(store, 'R');
      succeeded(store, 'R');
      await vi.advanceTimersByTimeAsync(1000);
      expect(opened).toEqual([['R', undefined]]);
    });

    it('opens nothing when the Notification is closed', async () => {
      asks(store, 'per_1', 'R');
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toEqual([]);
    });
  });

  it('stops listening and stops the timer on dispose', () => {
    started(store, 'R');
    succeeded(store, 'R');
    notifier.dispose();
    vi.advanceTimersByTime(5_000);
    asks(store, 'per_1', 'R');
    expect(mock.notifications).toEqual([]);
  });
});
