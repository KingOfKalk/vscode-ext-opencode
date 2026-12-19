// SPEC-PERM-07, SPEC-SUB-04: the Notifications with the stand-in `vscode` and a real store: when
// they show, what they say, "Open", one per session, and the 1 s of the task-end hold.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Notifier, SUPPRESS_MS } from '../../src/notify/notifier';
import { type OpenTarget, SessionOpeners } from '../../src/sessions/actions';
import type { SessionStore } from '../../src/store/store';
import { mock } from './vscode-mock';
import {
  answered,
  answeredForm,
  asks,
  failed,
  fill,
  interrupted,
  newStore,
  question,
  ROOT,
  started,
  succeeded,
} from './waiting-fixture';

describe('Notifier', () => {
  let store: SessionStore;
  let notifier: Notifier;
  let visible: Set<string>;
  let opened: [string, OpenTarget | undefined][];
  let debug: string[];

  /** Lets the promise of a Notification settle: the user has closed it. */
  const settle = () => vi.advanceTimersByTimeAsync(0);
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
      rootFolder: () => ROOT,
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

    // SPEC-PERM-07 AC-2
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

    it('an unattended session: nothing for a request it approves by itself; one whose automatic reply OpenCode refused tells (SPEC-PERM-04)', () => {
      notifier.dispose();
      const refused = new Set<string>();
      const listeners: ((sessionID: string) => void)[] = [];
      notifier = new Notifier({
        store,
        rootFolder: () => ROOT,
        chats: { isVisible: (id) => visible.has(id) },
        openers: new SessionOpeners(),
        logger: { debug: (message) => debug.push(message) },
        refused: {
          refused: (id) => refused.has(id),
          onDidRefuse: (listener) => {
            listeners.push(listener);
            return { dispose: () => undefined };
          },
        },
      });
      store.setFlag('U', 'unattended', true);
      asks(store, 'per_1', 'U');
      asks(store, 'per_2', 'U');
      expect(texts()).toEqual([]);
      refused.add('per_2');
      for (const listener of listeners) listener('U');
      expect(texts()).toEqual(['warning: Unattended one: needs your approval']);
    });
  });

  describe('what it tells', () => {
    it('a question, a review hold and a failed turn', async () => {
      question(store, 'form_1', 'R');
      store.setFlag('U', 'review', true);
      // The Notification of a session is closed before the next one of it shows.
      await settle();
      started(store, 'R');
      vi.advanceTimersByTime(10);
      failed(store, 'R');
      expect(texts()).toEqual([
        'warning: Fix the build: asks a question',
        'warning: Unattended one: waits for review',
        'error: Fix the build: failed',
      ]);
    });

    // SPEC-PERM-07 AC-1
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
        rootFolder: () => ROOT,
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

    it('tells a resync that found a turn failed that was working before', () => {
      started(store, 'R');
      vi.advanceTimersByTime(10);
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

    it('never carries prompt text, tool output or form answers, and logs only the kind (SPEC-PLAT-04)', async () => {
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
      await settle();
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

  describe('while a Notification of the same kind is pending', () => {
    const pendingForever = () => {
      mock.answer = () => new Promise<string | undefined>(() => undefined);
    };

    it('drops the next signals of that root and kind, so requests that arrive one by one show one toast', async () => {
      const closers: ((choice?: string) => void)[] = [];
      mock.answer = () =>
        new Promise<string | undefined>((resolve) => {
          closers.push(resolve);
        });
      asks(store, 'per_1', 'R');
      asks(store, 'per_2', 'R');
      asks(store, 'per_3', 'C');
      expect(texts()).toEqual(['warning: Fix the build: needs your approval']);
      // Another session is told of on its own.
      asks(store, 'per_4', 'U');
      expect(texts()).toHaveLength(2);
      // Closed: the next signal shows.
      closers[0]?.();
      await settle();
      asks(store, 'per_5', 'R');
      expect(texts()).toEqual([
        'warning: Fix the build: needs your approval',
        'warning: Unattended one: needs your approval',
        'warning: Fix the build: needs your approval',
      ]);
    });

    it('does not let it silence other kinds: a pending approval toast, then a question, a failure and a finished task', async () => {
      pendingForever();
      asks(store, 'per_1', 'R');
      question(store, 'form_1', 'R');
      expect(texts()).toEqual([
        'warning: Fix the build: needs your approval',
        'warning: Fix the build: asks a question',
      ]);
      answered(store, 'per_1', 'R');
      answeredForm(store, 'form_1', 'R');
      started(store, 'R');
      succeeded(store, 'R');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(texts().at(-1)).toBe('info: Fix the build: finished');
      started(store, 'C');
      failed(store, 'C');
      expect(texts().at(-1)).toBe('error: Fix the build (explore): failed');
    });

    it('also shows a finished task while the approval toast of the same step is still pending', async () => {
      pendingForever();
      asks(store, 'per_1', 'R');
      started(store, 'R');
      succeeded(store, 'R');
      answered(store, 'per_1', 'R');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(texts()).toEqual([
        'warning: Fix the build: needs your approval',
        'info: Fix the build: finished',
      ]);
    });

    it('suppresses a second request of the same step within the window, not after it', async () => {
      pendingForever();
      asks(store, 'per_1', 'R');
      await vi.advanceTimersByTimeAsync(SUPPRESS_MS - 1_000);
      asks(store, 'per_2', 'R');
      expect(texts()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      asks(store, 'per_3', 'R');
      expect(texts()).toHaveLength(2);
      // The new one holds again.
      asks(store, 'per_4', 'R');
      expect(texts()).toHaveLength(2);
    });

    it('tells a new request again once nothing waits in the root any more, although the old toast is still pending', () => {
      pendingForever();
      asks(store, 'per_1', 'R');
      asks(store, 'per_2', 'C');
      answered(store, 'per_1', 'R');
      asks(store, 'per_3', 'R');
      expect(texts()).toHaveLength(1);
      answered(store, 'per_2', 'C');
      answered(store, 'per_3', 'R');
      asks(store, 'per_4', 'R');
      expect(texts()).toEqual([
        'warning: Fix the build: needs your approval',
        'warning: Fix the build: needs your approval',
      ]);
    });

    it('a held edit that waits never holds back the next approval, and tells as its own kind (#358)', () => {
      notifier.dispose();
      notifier = new Notifier({
        store,
        rootFolder: () => ROOT,
        chats: { isVisible: (id) => visible.has(id) },
        openers: new SessionOpeners(),
        logger: { debug: () => undefined },
        held: (id) => id === 'per_h',
      });
      pendingForever();
      asks(store, 'per_1', 'R');
      asks(store, 'per_h', 'C');
      answered(store, 'per_1', 'R');
      asks(store, 'per_2', 'R');
      expect(texts()).toEqual([
        'warning: Fix the build: needs your approval',
        'warning: Fix the build (explore): waits for review',
        'warning: Fix the build: needs your approval',
      ]);
    });

    it('does the same for a question and for a review hold', () => {
      pendingForever();
      question(store, 'form_1', 'R');
      question(store, 'form_2', 'R');
      expect(texts()).toHaveLength(1);
      answeredForm(store, 'form_1', 'R');
      answeredForm(store, 'form_2', 'R');
      question(store, 'form_3', 'R');
      expect(texts()).toHaveLength(2);

      store.setFlag('C', 'review', true);
      expect(texts()).toHaveLength(3);
      store.setFlag('R', 'review', true);
      expect(texts()).toHaveLength(3);
      store.setFlag('R', 'review', false);
      store.setFlag('C', 'review', false);
      store.setFlag('R', 'review', true);
      expect(texts()).toHaveLength(4);
    });
  });

  describe('news of many sessions at once', () => {
    const many = (count: number) => {
      const ids = Array.from({ length: count }, (_, index) => `s${String(index)}`);
      fill(
        store,
        ids.map((id) => ({ id, title: `Task ${id}` })),
      );
      store.batch(() => {
        for (const id of ids) asks(store, `per_${id}`, id);
      });
    };

    it('tells up to three sessions each', () => {
      many(3);
      expect(texts()).toEqual([
        'warning: Task s0: needs your approval',
        'warning: Task s1: needs your approval',
        'warning: Task s2: needs your approval',
      ]);
    });

    it('turns more than three into one "n sessions need you", whose button runs the Quick Pick', async () => {
      mock.answer = () => 'Show Sessions';
      many(5);
      expect(mock.notifications).toEqual([
        { kind: 'warning', message: '5 sessions need you', items: ['Show Sessions'] },
      ]);
      await settle();
      expect(mock.executed).toContainEqual(['opencode.session.quickPick']);
      expect(opened).toEqual([]);
    });

    it('does not stack a second summary while the first is on screen', () => {
      mock.answer = () => new Promise<string | undefined>(() => undefined);
      many(5);
      store.batch(() => {
        for (const id of ['s0', 's1', 's2', 's3', 's4']) asks(store, `more_${id}`, id);
      });
      expect(mock.notifications).toHaveLength(1);
    });
  });

  describe('scope (the session root folder, like the badge and the counts)', () => {
    it('tells nothing for a session of another folder, an archived one, or their subagents', () => {
      fill(store, [
        { id: 'web', directory: '/work/web' },
        { id: 'web1', parentID: 'web', directory: ROOT },
        { id: 'old', archived: true },
        { id: 'old1', parentID: 'old' },
        { id: 'mine', title: 'Mine' },
      ]);
      asks(store, 'per_1', 'web');
      asks(store, 'per_2', 'web1');
      asks(store, 'per_3', 'old');
      asks(store, 'per_4', 'old1');
      expect(mock.notifications).toEqual([]);
      asks(store, 'per_5', 'mine');
      expect(texts()).toEqual(['warning: Mine: needs your approval']);
    });
  });

  describe('titles', () => {
    it('cannot make a link of a title that is Markdown (the messages read links)', () => {
      fill(store, [{ id: 'T', title: '[click](command:workbench.action.reloadWindow) (x)' }]);
      asks(store, 'per_1', 'T');
      const [message] = mock.notifications;
      expect(message?.message).not.toMatch(/\]\(/);
      expect(message?.message).toContain('command:workbench.action.reloadWindow');
      expect(message?.message).toBe(
        '［click］（command:workbench.action.reloadWindow） （x）: needs your approval',
      );
    });
  });

  describe('the instance ends mid-task (SPEC-INST-07)', () => {
    it('does not say "finished" for a task that died', () => {
      started(store, 'R');
      vi.advanceTimersByTime(5_000);
      store.instanceEnded();
      vi.advanceTimersByTime(5_000);
      expect(mock.notifications).toEqual([]);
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
