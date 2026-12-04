// SPEC-SES-01, SPEC-INST-02 AC-2, SPEC-INST-10, SPEC-INST-12, SPEC-API-10: the Sessions view
// with the stand-in `vscode`: rows from the store, the throttled refresh, the lazy start, the
// welcome context key and the notices.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import type { ProviderCheck, ProviderState } from '../../src/api/providers';
import { Connection, type ConnectionStatus } from '../../src/api/connection';
import type { CheckedBinary, CheckOutcome } from '../../src/instance/binary';
import {
  type InstanceFailure,
  InstanceManager,
  type InstanceState,
  type StateChange,
} from '../../src/instance/manager';
import { type RunningInstance, StartError } from '../../src/instance/process';
import { SessionStore } from '../../src/store/store';
import type { SessionRow } from '../../src/ui/sessionRows';
import { SessionsView } from '../../src/ui/sessionsView';
import { type FakeFolders, type FakeTreeView, type MarkdownString, mock } from './vscode-mock';

const ROOT = '/work/api';
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

class FakeConnection {
  status: ConnectionStatus = { state: 'disconnected' };
  private readonly listeners = new Set<(status: ConnectionStatus) => void>();
  onDidChangeState(listener: (status: ConnectionStatus) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  set(status: ConnectionStatus): void {
    this.status = status;
    for (const listener of [...this.listeners]) listener(status);
  }
}

class FakeManager {
  state: InstanceState = 'idle';
  private readonly listeners = new Set<(change: StateChange) => void>();
  onDidChangeState(listener: (change: StateChange) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  set(state: InstanceState): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener({ state });
  }
}

class FakeProviders {
  state: ProviderState = 'unknown';
  private readonly listeners = new Set<(state: ProviderState) => void>();
  onDidChange(listener: (state: ProviderState) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  set(state: ProviderState): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener(state);
  }
}

const session = (id: string, updated: number, title = id, directory = ROOT) => ({
  id,
  title,
  location: { directory },
  time: { created: updated - 1000, updated },
});

describe('SessionsView', () => {
  let store: SessionStore;
  let connection: FakeConnection;
  let manager: FakeManager;
  let providers: FakeProviders;
  let start: Mock<() => void>;
  let view: SessionsView;

  const treeView = (): FakeTreeView => {
    const found = mock.treeViews[0];
    if (!found) throw new Error('no tree view');
    return found;
  };
  const welcomes = () =>
    mock.executed
      .filter(([command, key]) => command === 'setContext' && key === 'opencode.sessions.welcome')
      .map(([, , value]) => value);
  const rows = () => treeView().provider.getChildren() as SessionRow[];

  const fill = (...sessions: ReturnType<typeof session>[]) => {
    store.applySnapshot({
      sessions,
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mock.reset();
    mock.folders = [{ uri: { scheme: 'file', fsPath: ROOT } }];
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    connection = new FakeConnection();
    manager = new FakeManager();
    providers = new FakeProviders();
    start = vi.fn<() => void>();
    view = new SessionsView({
      store,
      connection: connection as unknown as Connection,
      manager,
      providers: providers as unknown as ProviderCheck,
      rootFolder: () => ROOT,
      start,
    });
  });

  afterEach(() => {
    view.dispose();
    vi.useRealTimers();
  });

  it('is the view opencode.sessions', () => {
    expect(treeView().id).toBe('opencode.sessions');
  });

  describe('lazy start (SPEC-INST-02 AC-2)', () => {
    it('starts nothing while the view is hidden', () => {
      expect(start).not.toHaveBeenCalled();
      manager.set('stopped');
      connection.set({ state: 'connecting' });
      expect(start).not.toHaveBeenCalled();
    });

    it('starts the instance each time the view becomes visible', () => {
      treeView().setVisible(true);
      expect(start).toHaveBeenCalledTimes(1);
      treeView().setVisible(false);
      expect(start).toHaveBeenCalledTimes(1);
      treeView().setVisible(true);
      expect(start).toHaveBeenCalledTimes(2);
    });

    it('starts again when trust is granted while the view is visible (SPEC-INST-10 AC-2)', () => {
      treeView().setVisible(true);
      manager.set('untrusted');
      expect(start).toHaveBeenCalledTimes(1);
      manager.set('idle');
      expect(start).toHaveBeenCalledTimes(2);
    });

    it('does not start on trust while the view is hidden', () => {
      manager.set('untrusted');
      manager.set('idle');
      expect(start).not.toHaveBeenCalled();
    });
  });

  describe('rows', () => {
    it('lists the sessions of the root folder, working first (SPEC-SES-01 AC-1)', () => {
      fill(
        session('A', NOW - 3_600_000),
        session('C', NOW - 300_000),
        session('other', NOW, 'other', '/work/web'),
      );
      store.applyEvent({ type: 'session.execution.started', data: { sessionID: 'A' }, raw: {} });
      vi.advanceTimersByTime(300);
      expect(rows().map((row) => row.id)).toEqual(['A', 'C']);
    });

    it('draws a row with label, relative time, status icon, tooltip, accessible label and the Open command', () => {
      fill(session('S', NOW - 300_000, 'Fix the build'));
      vi.advanceTimersByTime(300);
      const [row] = rows();
      if (!row) throw new Error('no row');
      const item = treeView().provider.getTreeItem(row as never);
      expect(item).toMatchObject({
        id: 'S',
        label: 'Fix the build',
        description: '5 min. ago',
        contextValue: 'session',
        accessibilityInformation: { label: 'Fix the build, Idle, last activity 5 min. ago' },
        command: { command: 'opencode.session.open', arguments: ['S'] },
      });
      expect(item.iconPath).toMatchObject({ id: 'circle-outline' });
      expect((item.tooltip as MarkdownString).value).toContain('**Fix the build**');
      // The tooltip is not trusted: it can run no command.
      expect((item.tooltip as MarkdownString).isTrusted).toBeUndefined();
    });

    it('gives a working session the spinning icon in its colour', () => {
      fill(session('W', NOW));
      store.applyEvent({ type: 'session.execution.started', data: { sessionID: 'W' }, raw: {} });
      vi.advanceTimersByTime(300);
      const item = treeView().provider.getTreeItem(rows()[0] as never);
      expect(item.iconPath).toMatchObject({ id: 'sync~spin', color: { id: 'charts.blue' } });
    });

    it('gives an interrupted session the context of its inline Continue (SPEC-INST-07)', () => {
      fill(session('I', NOW), session('S', NOW - 1));
      store.setFlag('I', 'interrupted', true);
      vi.advanceTimersByTime(300);
      const items = rows().map((row) => treeView().provider.getTreeItem(row as never));
      expect(items.map((item) => [item.id, item.contextValue])).toEqual([
        ['I', 'session.interrupted'],
        ['S', 'session'],
      ]);
      // Continued: a new turn clears it, and the row goes back to the plain context.
      store.applyEvent({ type: 'session.execution.started', data: { sessionID: 'I' }, raw: {} });
      vi.advanceTimersByTime(300);
      const row = rows().find((each) => each.id === 'I');
      expect(treeView().provider.getTreeItem(row as never).contextValue).toBe('session');
    });

    it('exposes the rows for the Quick Pick', () => {
      fill(session('S', NOW));
      vi.advanceTimersByTime(300);
      expect(view.rows.map((row) => row.id)).toEqual(['S']);
    });
  });

  describe('badge (SPEC-SES-05)', () => {
    const ask = (id: string, sessionID: string) =>
      store.applyEvent({
        type: 'permission.asked',
        data: { id, sessionID, action: 'read', resources: ['.env'] },
        raw: {},
      });
    const badge = () => treeView().badge;
    beforeEach(() => {
      connection.set({ state: 'connected', version: '2.4.2' });
    });

    it('shows only while connected, like the counts of the Status Bar', () => {
      fill(session('A', NOW));
      ask('per_1', 'A');
      vi.advanceTimersByTime(300);
      expect(badge()).toEqual({ value: 1, tooltip: '1 session waiting for you' });
      connection.set({ state: 'connecting' });
      vi.advanceTimersByTime(300);
      expect(badge()).toBeUndefined();
      connection.set({ state: 'connected', version: '2.4.2' });
      vi.advanceTimersByTime(300);
      expect(badge()?.value).toBe(1);
    });

    it('has none while nobody waits', () => {
      fill(session('A', NOW), session('B', NOW));
      vi.advanceTimersByTime(300);
      expect(badge()).toBeUndefined();
    });

    it('shows 1 while a permission request is pending, and goes once it is answered (AC-1)', () => {
      fill(session('A', NOW), session('B', NOW));
      vi.advanceTimersByTime(300);
      ask('per_1', 'A');
      vi.advanceTimersByTime(300);
      expect(badge()).toEqual({ value: 1, tooltip: '1 session waiting for you' });
      store.applyEvent({
        type: 'permission.replied',
        data: { requestID: 'per_1', sessionID: 'A', reply: 'once' },
        raw: {},
      });
      vi.advanceTimersByTime(300);
      expect(badge()).toBeUndefined();
    });

    it('counts sessions, not requests, and names the number in the tooltip', () => {
      fill(session('A', NOW), session('B', NOW), session('C', NOW));
      ask('per_1', 'A');
      ask('per_2', 'A');
      ask('per_3', 'B');
      store.setFlag('C', 'review', true);
      vi.advanceTimersByTime(300);
      expect(badge()).toEqual({ value: 3, tooltip: '3 sessions waiting for you' });
    });

    it('counts a subagent that waits, and ignores another folder', () => {
      store.applySnapshot({
        sessions: [
          session('A', NOW),
          { ...session('C', NOW), parentID: 'A' },
          session('web', NOW, 'web', '/work/web'),
        ],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });
      ask('per_1', 'C');
      ask('per_2', 'web');
      vi.advanceTimersByTime(300);
      expect(badge()).toEqual({ value: 1, tooltip: '1 session waiting for you' });
    });
  });

  describe('refresh at most every 250 ms (SPEC-API-10)', () => {
    it('collapses a burst of changes into one refresh per interval', () => {
      let refreshes = 0;
      treeView().provider.onDidChangeTreeData(() => refreshes++);
      vi.advanceTimersByTime(300);
      refreshes = 0;
      fill(session('S', NOW));
      expect(refreshes).toBe(1);
      for (let i = 0; i < 100; i++) {
        store.applyEvent({
          type: 'session.renamed',
          data: { sessionID: 'S', title: `T${String(i)}` },
          raw: {},
        });
        vi.advanceTimersByTime(2);
      }
      // 200 ms of renames: the first refresh ran at once, the rest waits for the interval.
      expect(refreshes).toBe(1);
      vi.advanceTimersByTime(50);
      expect(refreshes).toBe(2);
      // The last state shows.
      expect(rows()[0]?.label).toBe('T99');
    });

    it('does not refresh for changes no row shows (messages, catalog)', () => {
      let refreshes = 0;
      treeView().provider.onDidChangeTreeData(() => refreshes++);
      vi.advanceTimersByTime(300);
      refreshes = 0;
      store.applyEvent({ type: 'provider.updated', data: {}, raw: {} });
      vi.advanceTimersByTime(1000);
      expect(refreshes).toBe(0);
    });

    it('moves the relative times on every minute while the view is visible', () => {
      fill(session('S', NOW));
      treeView().setVisible(true);
      vi.advanceTimersByTime(300);
      expect(rows()[0]?.description).toBe('now');
      vi.advanceTimersByTime(60_000);
      expect(rows()[0]?.description).toBe('1 min. ago');
      treeView().setVisible(false);
      vi.advanceTimersByTime(5 * 60_000);
      expect(rows()[0]?.description).toBe('1 min. ago');
    });
  });

  describe('welcome content (context key opencode.sessions.welcome)', () => {
    it('follows the instance, the connection and the provider check, with every welcome content on the way', () => {
      const failure = (kind: InstanceFailure): ConnectionStatus => ({
        state: 'error',
        reason: { kind: 'failed', failure: kind },
      });
      const steps: [string, () => void, string][] = [
        ['idle, before the first use', () => undefined, 'connecting'],
        [
          'checking the binary',
          () => {
            // As in the extension: the connection follows the manager before the view does.
            connection.set({ state: 'connecting' });
            manager.set('checking');
          },
          'connecting',
        ],
        [
          'connected, first provider check on its way',
          () => {
            manager.set('running');
            providers.set('checking');
            connection.set({ state: 'connected', version: '2.4.2' });
          },
          'connecting',
        ],
        ['a provider is set up', () => providers.set('ok'), 'empty'],
        ['no provider', () => providers.set('none'), 'noProvider'],
        [
          'restricted mode',
          () => connection.set({ state: 'error', reason: { kind: 'untrusted' } }),
          'untrusted',
        ],
        [
          'binary not found',
          () => connection.set(failure({ kind: 'notFound', configured: '' })),
          'notFound',
        ],
        [
          'binary too old',
          () =>
            connection.set(
              failure({ kind: 'tooOld', path: '/x', version: '2.3.2', minimum: '2.4.1' }),
            ),
          'tooOld',
        ],
        [
          'binary unusable',
          () => connection.set(failure({ kind: 'versionTimeout', path: '/x' })),
          'unusable',
        ],
        [
          'server crashed',
          () =>
            connection.set(
              failure({ kind: 'crashed', exit: { code: 1, signal: null }, stderrTail: [] }),
            ),
          'disconnected',
        ],
        ['stream lost', () => connection.set({ state: 'disconnected' }), 'disconnected'],
        ['connected again', () => connection.set({ state: 'connected' }), 'noProvider'],
      ];
      for (const [name, act, expected] of steps) {
        act();
        vi.advanceTimersByTime(300);
        expect(welcomes().at(-1), name).toBe(expected);
      }
      // The key is set when it changes: one entry per change of the sequence above.
      expect(welcomes()).toEqual([
        'connecting',
        'empty',
        'noProvider',
        'untrusted',
        'notFound',
        'tooOld',
        'unusable',
        'disconnected',
        'noProvider',
      ]);
    });

    it('is set once per change, not per refresh', () => {
      connection.set({ state: 'connecting' });
      vi.advanceTimersByTime(300);
      connection.set({ state: 'connecting', version: '2.4.2' });
      vi.advanceTimersByTime(300);
      expect(welcomes()).toEqual(['connecting']);
    });

    it.each<[string, ConnectionStatus]>([
      ['untrusted', { state: 'error', reason: { kind: 'untrusted' } }],
      [
        'tooOld',
        {
          state: 'error',
          reason: {
            kind: 'failed',
            failure: { kind: 'tooOld', path: '/x', version: '2.3.2', minimum: '2.4.1' },
          },
        },
      ],
      ['disconnected', { state: 'disconnected' }],
    ])('shows %s', (expected, status) => {
      manager.set('running');
      connection.set(status);
      vi.advanceTimersByTime(300);
      expect(welcomes().at(-1)).toBe(expected);
    });

    it('shows "empty" and "noProvider" once connected, and none with rows', () => {
      manager.set('running');
      providers.set('ok');
      connection.set({ state: 'connected' });
      vi.advanceTimersByTime(300);
      expect(welcomes().at(-1)).toBe('empty');
      providers.set('none');
      vi.advanceTimersByTime(300);
      expect(welcomes().at(-1)).toBe('noProvider');
      providers.set('ok');
      fill(session('S', NOW));
      vi.advanceTimersByTime(300);
      expect(welcomes().at(-1)).toBe('none');
    });
  });

  describe('notices and description', () => {
    const recreate = (folders: FakeFolders, rootFolder = ROOT) => {
      view.dispose();
      mock.reset();
      mock.folders = folders;
      view = new SessionsView({
        store,
        connection: connection as unknown as Connection,
        manager,
        providers: providers as unknown as ProviderCheck,
        rootFolder: () => rootFolder,
        start,
      });
    };
    const API = { name: 'api', uri: { scheme: 'file', fsPath: '/work/api' } };
    const WEB = { name: 'web', uri: { scheme: 'file', fsPath: '/work/web' } };
    const NO_FOLDER = 'No folder is open: sessions are not tied to a project.';

    it('says why the server is not usable above the rows', () => {
      manager.set('failed');
      connection.set({
        state: 'error',
        reason: { kind: 'failed', failure: { kind: 'notFound', configured: '' } },
      });
      vi.advanceTimersByTime(300);
      expect(treeView().message).toBe(
        'OpenCode was not found on PATH. Install it or set its path.',
      );
    });

    it('says that no folder is open, and the sessions are the home directory’s (SPEC-INST-12 AC-1)', () => {
      recreate(undefined, '/home/dev');
      expect(treeView().message).toBe(NO_FOLDER);
      expect(treeView().description).toBeUndefined();
    });

    it('names the folder in use in a multi-root workspace (SPEC-INST-12 AC-1)', () => {
      recreate([API, WEB]);
      expect(treeView().description).toBe('api');
      expect(treeView().message).toBeUndefined();
    });

    it('has no description and no notice in a single folder', () => {
      expect(treeView().description).toBeUndefined();
      expect(treeView().message).toBeUndefined();
    });

    it('names no folder, and says so, when the first folder is not on disk: the instance runs in the home directory', () => {
      const remote = { name: 'remote', uri: { scheme: 'vscode-vfs', fsPath: '/remote' } };
      recreate([remote, API], '/home/dev');
      expect(treeView().description).toBeUndefined();
      expect(treeView().message).toBe(NO_FOLDER);
    });

    it('follows the workspace folders when they change', () => {
      expect(treeView().description).toBeUndefined();
      mock.changeFolders([API, WEB]);
      vi.advanceTimersByTime(300);
      expect(treeView().description).toBe('api');
      expect(treeView().message).toBeUndefined();
      mock.changeFolders([WEB, API]);
      vi.advanceTimersByTime(300);
      expect(treeView().description).toBe('web');
      mock.changeFolders(undefined);
      vi.advanceTimersByTime(300);
      expect(treeView().description).toBeUndefined();
      expect(treeView().message).toBe(NO_FOLDER);
      mock.changeFolders([API]);
      vi.advanceTimersByTime(300);
      expect(treeView().message).toBeUndefined();
    });
  });

  describe('a view that is visible when it is created', () => {
    it('starts the instance at once (a restored window with the view open)', () => {
      view.dispose();
      mock.reset();
      mock.viewVisible = true;
      mock.folders = [{ uri: { scheme: 'file', fsPath: ROOT } }];
      start.mockClear();
      view = new SessionsView({
        store,
        connection: connection as unknown as Connection,
        manager,
        providers: providers as unknown as ProviderCheck,
        rootFolder: () => ROOT,
        start,
      });
      expect(start).toHaveBeenCalledTimes(1);
      // The relative times move on while it is visible.
      fill(session('S', NOW));
      vi.advanceTimersByTime(300);
      expect(rows()[0]?.description).toBe('now');
      vi.advanceTimersByTime(60_000);
      expect(rows()[0]?.description).toBe('1 min. ago');
    });
  });

  describe('follows the active chat editor (SPEC-SES-01)', () => {
    class FakeChat {
      activeSessionID: string | undefined;
      private readonly listeners = new Set<(id: string | undefined) => void>();
      onDidChangeActiveSession(listener: (id: string | undefined) => void) {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
      }
      get listenerCount(): number {
        return this.listeners.size;
      }
      activate(id: string | undefined): void {
        this.activeSessionID = id;
        for (const listener of [...this.listeners]) listener(id);
      }
    }
    let chat: FakeChat;
    const shown = () => treeView().revealed.map((call) => call.element.id);

    beforeEach(() => {
      chat = new FakeChat();
      view.follow(chat);
      fill(session('A', NOW - 2000), session('B', NOW - 1000));
      vi.advanceTimersByTime(300);
      treeView().setVisible(true);
    });

    it('has root sessions only: every row has no parent, which TreeView.reveal needs', () => {
      expect(treeView().provider.getParent?.(rows()[0] as never)).toBeUndefined();
    });

    it('selects the session of the chat editor that becomes active, without focus', () => {
      chat.activate('B');
      expect(shown()).toEqual(['B']);
      expect(treeView().revealed[0]?.options).toEqual({
        select: true,
        focus: false,
        expand: false,
      });
      expect(treeView().selection.map((row) => row.id)).toEqual(['B']);
      chat.activate('A');
      expect(treeView().selection.map((row) => row.id)).toEqual(['A']);
      expect(shown()).toEqual(['B', 'A']);
    });

    it('opens nothing: selecting runs no command', () => {
      chat.activate('B');
      expect(mock.executed.filter(([command]) => command === 'opencode.session.open')).toEqual([]);
    });

    it('selects nothing twice for the session that is selected already (a click on its row)', () => {
      treeView().selection = [{ id: 'B' }];
      chat.activate('B');
      expect(shown()).toEqual([]);
    });

    it('keeps the selection when no chat editor is active', () => {
      chat.activate('A');
      chat.activate(undefined);
      expect(shown()).toEqual(['A']);
      expect(treeView().selection.map((row) => row.id)).toEqual(['A']);
    });

    it('does nothing while the view is hidden, and does not catch up when it shows', () => {
      treeView().setVisible(false);
      chat.activate('B');
      treeView().setVisible(true);
      vi.advanceTimersByTime(300);
      expect(shown()).toEqual([]);
    });

    it('selects the session of a chat editor that is active when following starts', () => {
      view.dispose();
      mock.reset();
      mock.viewVisible = true;
      mock.folders = [{ uri: { scheme: 'file', fsPath: ROOT } }];
      view = new SessionsView({
        store,
        connection: connection as unknown as Connection,
        manager,
        providers: providers as unknown as ProviderCheck,
        rootFolder: () => ROOT,
        start,
      });
      vi.advanceTimersByTime(300);
      chat.activeSessionID = 'A';
      view.follow(chat);
      expect(shown()).toEqual(['A']);
    });

    describe('a session that is not in the tree yet', () => {
      it('is selected once it appears, and only once', () => {
        chat.activate('N');
        expect(shown()).toEqual([]);
        fill(session('A', NOW - 2000), session('B', NOW - 1000), session('N', NOW));
        vi.advanceTimersByTime(300);
        expect(shown()).toEqual(['N']);
        // The user picks another row; later refreshes do not take the selection back.
        treeView().selection = [{ id: 'A' }];
        fill(session('A', NOW - 2000), session('B', NOW - 1000), session('N', NOW));
        vi.advanceTimersByTime(60_000);
        expect(shown()).toEqual(['N']);
      });

      it('is forgotten when another chat editor becomes active first', () => {
        chat.activate('N');
        chat.activate('A');
        fill(session('A', NOW - 2000), session('B', NOW - 1000), session('N', NOW));
        vi.advanceTimersByTime(300);
        expect(shown()).toEqual(['A']);
      });

      it('is forgotten when no chat editor is active any more, and when the view is hidden', () => {
        chat.activate('N');
        chat.activate(undefined);
        fill(session('A', NOW - 2000), session('N', NOW));
        vi.advanceTimersByTime(300);
        expect(shown()).toEqual([]);
        chat.activate('M');
        treeView().setVisible(false);
        fill(session('A', NOW - 2000), session('M', NOW));
        vi.advanceTimersByTime(300);
        treeView().setVisible(true);
        vi.advanceTimersByTime(300);
        expect(shown()).toEqual([]);
      });
    });

    it('leaves the selection as it is when the reveal fails', async () => {
      treeView().revealFails = true;
      chat.activate('B');
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toEqual(['B']);
      expect(treeView().selection).toEqual([]);
    });

    it('stops following when the subscription is disposed', () => {
      const other = new FakeChat();
      const subscription = view.follow(other);
      expect(other.listenerCount).toBe(1);
      subscription.dispose();
      expect(other.listenerCount).toBe(0);
      other.activate('B');
      expect(shown()).toEqual([]);
    });
  });

  describe('dispose', () => {
    it('removes every subscription, not only the throttle, and starts nothing afterwards', () => {
      view.dispose();
      mock.reset();
      mock.folders = [{ uri: { scheme: 'file', fsPath: ROOT } }];
      const original = store.onDidChange.bind(store);
      let storeSubscribed = 0;
      let storeDisposed = 0;
      vi.spyOn(store, 'onDidChange').mockImplementation((listener) => {
        storeSubscribed++;
        const subscription = original(listener);
        return {
          dispose: () => {
            storeDisposed++;
            subscription.dispose();
          },
        };
      });
      start.mockClear();
      const fresh = new SessionsView({
        store,
        connection: connection as unknown as Connection,
        manager,
        providers: providers as unknown as ProviderCheck,
        rootFolder: () => ROOT,
        start,
      });
      view = fresh;
      const shown = treeView();
      expect([
        storeSubscribed,
        connection.listenerCount,
        manager.listenerCount,
        providers.listenerCount,
        shown.visibilityListeners,
        mock.foldersChanged.listenerCount,
      ]).toEqual([1, 1, 1, 1, 1, 1]);

      fresh.dispose();
      expect(shown.disposed).toBe(true);
      expect(storeDisposed).toBe(1);
      expect([
        connection.listenerCount,
        manager.listenerCount,
        providers.listenerCount,
        shown.visibilityListeners,
        mock.foldersChanged.listenerCount,
      ]).toEqual([0, 0, 0, 0, 0]);

      // Nothing the view listened to reaches it any more.
      let refreshes = 0;
      shown.provider.onDidChangeTreeData(() => refreshes++);
      shown.setVisible(true);
      manager.set('idle');
      connection.set({ state: 'connecting' });
      providers.set('none');
      fill(session('S', NOW));
      vi.advanceTimersByTime(120_000);
      expect(start).not.toHaveBeenCalled();
      expect(refreshes).toBe(0);
    });

    it('can be called twice', () => {
      view.dispose();
      expect(() => view.dispose()).not.toThrow();
    });
  });
});

describe('restricted mode (SPEC-INST-10 AC-1, AC-2)', () => {
  let manager: InstanceManager;
  let connection: Connection;
  let view: SessionsView;
  let trusted: boolean;
  const check = vi.fn<() => Promise<CheckOutcome>>();
  const spawn = vi.fn<(binary: CheckedBinary, signal: AbortSignal) => Promise<RunningInstance>>();

  beforeEach(() => {
    vi.useFakeTimers();
    mock.reset();
    mock.folders = [{ uri: { scheme: 'file', fsPath: ROOT } }];
    trusted = false;
    check.mockReset();
    spawn.mockReset();
    check.mockResolvedValue({
      ok: true,
      path: '/opt/opencode',
      shell: false,
      version: '2.4.2',
      verdict: 'supported',
    });
    // A start that never ends by itself: only the abort of `dispose` ends it.
    spawn.mockImplementation(
      (_binary, signal) =>
        new Promise<RunningInstance>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new StartError({ kind: 'aborted' })));
        }),
    );
    const log = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
      apiCall: () => undefined,
      event: () => undefined,
    };
    const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    manager = new InstanceManager({ isTrusted: () => trusted, check, spawn, log });
    connection = new Connection({ source: manager, store, log });
    view = new SessionsView({
      store,
      connection,
      manager,
      providers: new FakeProviders() as unknown as ProviderCheck,
      rootFolder: () => ROOT,
      // What the host does for the view: the first use starts the instance.
      start: () => void manager.start(),
    });
  });

  afterEach(async () => {
    view.dispose();
    connection.dispose();
    await manager.dispose();
    vi.useRealTimers();
  });

  const welcome = () =>
    mock.executed
      .filter(([command, key]) => command === 'setContext' && key === 'opencode.sessions.welcome')
      .map(([, , value]) => value)
      .at(-1);

  it('starts no OpenCode process while the workspace is untrusted, and the view says why', async () => {
    const shown = mock.treeViews[0];
    shown?.setVisible(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(manager.state).toBe('untrusted');
    expect(check).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(welcome()).toBe('untrusted');
    // Opening the view again does not start it either.
    shown?.setVisible(false);
    shown?.setVisible(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(check).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    // No Notification for it: the welcome content explains.
    expect(mock.notifications).toEqual([]);
  });

  it('starts the instance without a reload once the workspace is trusted and the view is visible (AC-2)', async () => {
    const shown = mock.treeViews[0];
    shown?.setVisible(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(spawn).not.toHaveBeenCalled();
    trusted = true;
    manager.trustGranted();
    await vi.advanceTimersByTimeAsync(1000);
    expect(check).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(welcome()).toBe('connecting');
  });

  it('does not start when trust is granted while the view is hidden', async () => {
    trusted = true;
    manager.trustGranted();
    await vi.advanceTimersByTimeAsync(1000);
    expect(check).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    mock.treeViews[0]?.setVisible(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
