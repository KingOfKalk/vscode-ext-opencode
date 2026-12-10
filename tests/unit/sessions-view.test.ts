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
/** The time a refresh of 20,000 sessions may take, in milliseconds (a generous bound: CI is slow). */
const REFRESH_BOUND_MS = 1000;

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
        description: '· 5 min',
        contextValue: 'session.root',
        accessibilityInformation: { label: 'Fix the build, Idle, last activity 5 minutes ago' },
        command: { command: 'opencode.session.open', arguments: [{ id: 'S', click: true }] },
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
        ['I', 'session.root.interrupted'],
        ['S', 'session.root'],
      ]);
      // Continued: a new turn clears it, and the row goes back to the plain context.
      store.applyEvent({ type: 'session.execution.started', data: { sessionID: 'I' }, raw: {} });
      vi.advanceTimersByTime(300);
      const row = rows().find((each) => each.id === 'I');
      expect(treeView().provider.getTreeItem(row as never).contextValue).toBe('session.root');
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
      expect(rows()[0]?.description).toBe('· now');
      vi.advanceTimersByTime(60_000);
      expect(rows()[0]?.description).toBe('· 1 min');
      treeView().setVisible(false);
      vi.advanceTimersByTime(5 * 60_000);
      expect(rows()[0]?.description).toBe('· 1 min');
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
      expect(rows()[0]?.description).toBe('· now');
      vi.advanceTimersByTime(60_000);
      expect(rows()[0]?.description).toBe('· 1 min');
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

    it('a main session row has no parent, which TreeView.reveal needs', () => {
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

    describe('a hidden view (the Explorer reveals the active file when it shows)', () => {
      beforeEach(() => treeView().setVisible(false));

      it('selects nothing while hidden, and the remembered session when it shows', () => {
        chat.activate('B');
        expect(shown()).toEqual([]);
        treeView().setVisible(true);
        expect(shown()).toEqual(['B']);
        expect(treeView().revealed[0]?.options).toEqual({
          select: true,
          focus: false,
          expand: false,
        });
        expect(treeView().selection.map((row) => row.id)).toEqual(['B']);
      });

      it('remembers only the last active session', () => {
        chat.activate('B');
        chat.activate('A');
        treeView().setVisible(true);
        expect(shown()).toEqual(['A']);
      });

      it('selects it once, not again when the view is hidden and shown again', () => {
        chat.activate('B');
        treeView().setVisible(true);
        treeView().setVisible(false);
        treeView().selection = [{ id: 'A' }];
        treeView().setVisible(true);
        vi.advanceTimersByTime(300);
        expect(shown()).toEqual(['B']);
      });

      it('has nothing to select when no chat editor is active when it shows', () => {
        chat.activate('B');
        chat.activate(undefined);
        treeView().setVisible(true);
        expect(shown()).toEqual([]);
      });

      it('leaves the selection when the remembered session was deleted meanwhile, without an error', async () => {
        treeView().selection = [{ id: 'A' }];
        chat.activate('B');
        fill(session('A', NOW - 2000));
        vi.advanceTimersByTime(300);
        treeView().setVisible(true);
        await vi.advanceTimersByTimeAsync(300);
        expect(shown()).toEqual([]);
        expect(treeView().selection.map((row) => row.id)).toEqual(['A']);
      });

      it('selects a session that appears while the view is hidden, once it is shown', () => {
        chat.activate('N');
        fill(session('A', NOW - 2000), session('N', NOW));
        vi.advanceTimersByTime(300);
        expect(shown()).toEqual([]);
        treeView().setVisible(true);
        expect(shown()).toEqual(['N']);
      });

      it('selects a session that appears after the view was shown, in the refresh that draws it', () => {
        chat.activate('N');
        treeView().setVisible(true);
        expect(shown()).toEqual([]);
        fill(session('A', NOW - 2000), session('N', NOW));
        vi.advanceTimersByTime(300);
        expect(shown()).toEqual(['N']);
      });
    });

    describe('reveal(): a session chosen from a list, also when its chat editor is the active one', () => {
      it('selects the row although the active session did not change', () => {
        chat.activate('B');
        // The user selects another row; the chat editor of B stays the active one.
        treeView().selection = [{ id: 'A' }];
        expect(shown()).toEqual(['B']);
        view.reveal('B');
        expect(shown()).toEqual(['B', 'B']);
        expect(treeView().selection.map((row) => row.id)).toEqual(['B']);
      });

      it('selects without focus and runs no command, so a click on a row cannot loop', () => {
        view.reveal('A');
        expect(treeView().revealed[0]?.options).toEqual({
          select: true,
          focus: false,
          expand: false,
        });
        expect(mock.executed.filter(([command]) => command === 'opencode.session.open')).toEqual(
          [],
        );
      });

      it('leaves the selection alone when the row is selected already (the click did it)', () => {
        treeView().selection = [{ id: 'B' }];
        view.reveal('B');
        expect(shown()).toEqual([]);
      });

      it('waits for the view to show while it is hidden', () => {
        treeView().setVisible(false);
        view.reveal('B');
        expect(shown()).toEqual([]);
        treeView().setVisible(true);
        expect(shown()).toEqual(['B']);
      });

      it('does not follow the chat editor that was active before it', () => {
        chat.activate('A');
        view.reveal('B');
        treeView().setVisible(false);
        treeView().setVisible(true);
        expect(shown()).toEqual(['A', 'B']);
      });

      it('does nothing, without an error, for a session that does not exist or was deleted meanwhile', async () => {
        treeView().selection = [{ id: 'A' }];
        view.reveal('gone');
        fill(session('A', NOW - 2000));
        vi.advanceTimersByTime(300);
        await vi.advanceTimersByTimeAsync(0);
        expect(shown()).toEqual([]);
        expect(treeView().selection.map((row) => row.id)).toEqual(['A']);
      });

      it('still selects when the tree refreshed between the choice and the reveal', () => {
        view.reveal('N');
        fill(session('A', NOW - 2000), session('B', NOW - 1000));
        vi.advanceTimersByTime(300);
        expect(shown()).toEqual([]);
        fill(session('A', NOW - 2000), session('B', NOW - 1000), session('N', NOW));
        vi.advanceTimersByTime(300);
        expect(shown()).toEqual(['N']);
      });

      it('leaves the selection as it is when the reveal fails', async () => {
        treeView().revealFails = true;
        view.reveal('B');
        await vi.advanceTimersByTimeAsync(0);
        expect(shown()).toEqual(['B']);
        expect(treeView().selection).toEqual([]);
      });
    });

    describe('a subagent session (its own row, the way to it opens; SPEC-SES-01 AC-6)', () => {
      const withChild = () => {
        store.applySnapshot({
          sessions: [
            session('A', NOW - 2000),
            session('B', NOW - 1000),
            { ...session('C', NOW), parentID: 'A' },
            { ...session('D', NOW), parentID: 'C' },
          ],
          active: {},
          permissions: [],
          forms: [],
          messages: new Map(),
          inbox: new Map(),
        });
        vi.advanceTimersByTime(300);
      };

      it('selects its own row when its chat editor becomes active, and opens the way to it', () => {
        withChild();
        chat.activate('C');
        expect(shown()).toEqual(['C']);
        expect(treeView().selection.map((row) => row.id)).toEqual(['C']);
        expect([...treeView().expanded]).toEqual(['A']);
        chat.activate('D');
        expect(shown()).toEqual(['C', 'D']);
        expect([...treeView().expanded].sort()).toEqual(['A', 'C']);
        treeView().select({ id: 'B' });
        chat.activate('D');
        expect(shown()).toEqual(['C', 'D', 'D']);
      });

      it('selects its own row when it is chosen from a list', () => {
        withChild();
        view.reveal('D');
        expect(shown()).toEqual(['D']);
      });

      it('selects its row once the view shows', () => {
        withChild();
        treeView().setVisible(false);
        chat.activate('C');
        expect(shown()).toEqual([]);
        treeView().setVisible(true);
        expect(shown()).toEqual(['C']);
      });

      it('waits for the row of a subagent that is not drawn yet, and selects it once it is', () => {
        chat.activate('C');
        store.applySnapshot({
          sessions: [session('A', NOW - 2000), { ...session('C', NOW), parentID: 'A' }],
          active: {},
          permissions: [],
          forms: [],
          messages: new Map(),
          inbox: new Map(),
        });
        vi.advanceTimersByTime(300);
        expect(shown()).toEqual(['C']);
      });
    });

    describe('0, 1, n, very large', () => {
      const many = (count: number) =>
        Array.from({ length: count }, (_, index) => session(`S${index}`, NOW - index * 1000));

      it('no sessions: nothing to select, no error', async () => {
        fill();
        vi.advanceTimersByTime(300);
        chat.activate('S0');
        view.reveal('S0');
        treeView().setVisible(false);
        treeView().setVisible(true);
        await vi.advanceTimersByTimeAsync(300);
        expect(shown()).toEqual([]);
      });

      it('one session: selected', () => {
        fill(session('only', NOW));
        vi.advanceTimersByTime(300);
        view.reveal('only');
        expect(shown()).toEqual(['only']);
        expect(rows()).toHaveLength(1);
      });

      it('30 sessions, the chosen one out of view: the row is revealed with select and no focus', () => {
        fill(...many(30));
        vi.advanceTimersByTime(300);
        view.reveal('S29');
        expect(shown()).toEqual(['S29']);
        expect(treeView().revealed[0]?.options).toEqual({
          select: true,
          focus: false,
          expand: false,
        });
        expect(treeView().selection.map((row) => row.id)).toEqual(['S29']);
      });

      it('500 sessions: the chosen row is selected once', () => {
        fill(...many(500));
        vi.advanceTimersByTime(300);
        expect(rows()).toHaveLength(500);
        treeView().setVisible(false);
        chat.activate('S499');
        treeView().setVisible(true);
        expect(shown()).toEqual(['S499']);
      });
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

      it('is forgotten when no chat editor is active any more', () => {
        chat.activate('N');
        chat.activate(undefined);
        fill(session('A', NOW - 2000), session('N', NOW));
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

  describe('subagent sessions as a tree (SPEC-SES-01, SPEC-SUB-01)', () => {
    const child = (id: string, parentID: string, updated = NOW, extra: object = {}) => ({
      ...session(id, updated, id),
      parentID,
      agent: 'explore',
      ...extra,
    });
    const rowOf = (id: string): SessionRow => {
      const found = [rows(), ...rows().flatMap((row) => walk(row))].flat().find((r) => r.id === id);
      if (!found) throw new Error(`no row ${id}`);
      return found;
    };
    const kidsOf = (row?: SessionRow) =>
      treeView().provider.getChildren(row as never) as SessionRow[];
    const walk = (row: SessionRow): SessionRow[] =>
      kidsOf(row).flatMap((kid) => [kid, ...walk(kid)]);
    const item = (row: SessionRow) => treeView().provider.getTreeItem(row as never);
    const refresh = () => vi.advanceTimersByTime(300);
    const wait = (id: string, sessionID: string) =>
      store.applyEvent({
        type: 'permission.asked',
        data: { id, sessionID, action: 'read', resources: ['.env'] },
        raw: {},
      });

    it('0 children: a row with no subagents is not collapsible', () => {
      fill(session('A', NOW));
      refresh();
      expect(kidsOf(rows()[0])).toEqual([]);
      expect(item(rows()[0] as SessionRow).collapsibleState).toBe(0);
    });

    it('1, 5 and 50 children: collapsed under their main session, by start time', () => {
      for (const count of [1, 5, 50]) {
        const kids = Array.from({ length: count }, (_, i) => ({
          ...child(`k${String(i).padStart(2, '0')}`, 'A', NOW - i),
          time: { created: NOW - 100_000 + i * 1000, updated: NOW - i },
        }));
        fill(session('A', NOW), ...kids);
        refresh();
        expect(rows().map((row) => row.id)).toEqual(['A']);
        expect(item(rows()[0] as SessionRow).collapsibleState).toBe(1);
        expect(kidsOf(rows()[0]).map((row) => row.id)).toEqual(kids.map((kid) => kid.id));
      }
    });

    it('draws a subagent row with its title, agent, status icon, the Open command and the child context (decision 8)', () => {
      fill(session('A', NOW), child('C', 'A', NOW - 300_000, { title: 'Find the bug' }));
      store.applyEvent({ type: 'session.execution.started', data: { sessionID: 'C' }, raw: {} });
      refresh();
      const [row] = kidsOf(rows()[0]);
      const drawn = item(row as SessionRow);
      expect(drawn).toMatchObject({
        id: 'C',
        label: 'Find the bug',
        // The start of the turn moved its last activity to now.
        description: '· explore · now',
        contextValue: 'session.child',
        collapsibleState: 0,
        command: { command: 'opencode.session.open', arguments: [{ id: 'C', click: true }] },
      });
      expect(drawn.iconPath).toMatchObject({ id: 'sync~spin' });
    });

    it('keeps the item ID of a row across refreshes, so VS Code keeps its expansion', () => {
      fill(session('A', NOW), child('C', 'A'), child('D', 'C'));
      refresh();
      const before = [rowOf('A'), rowOf('C'), rowOf('D')].map((row) => item(row).id);
      store.setFlag('C', 'unattended', true);
      refresh();
      expect([rowOf('A'), rowOf('C'), rowOf('D')].map((row) => item(row).id)).toEqual(before);
      expect(before).toEqual(['A', 'C', 'D']);
    });

    it('getParent gives the row above, at depth 1, 2 and 10, and none for a main session', () => {
      const chain = [session('s0', NOW)];
      for (let level = 1; level <= 10; level += 1) {
        chain.push(child(`s${level}`, `s${level - 1}`));
      }
      fill(...chain);
      refresh();
      const parent = (id: string) =>
        (treeView().provider.getParent?.(rowOf(id) as never) as SessionRow | undefined)?.id;
      expect(parent('s0')).toBeUndefined();
      expect(parent('s1')).toBe('s0');
      expect(parent('s2')).toBe('s1');
      expect(parent('s10')).toBe('s9');
    });

    it('an orphan subagent (its parent is unknown) is a main session row', () => {
      fill(session('A', NOW), child('O', 'gone', NOW - 1000));
      refresh();
      expect(rows().map((row) => row.id)).toEqual(['A', 'O']);
      expect(item(rowOf('O')).contextValue).toBe('session.root');
    });

    it('the rows for the Quick Pick are the main sessions only', () => {
      fill(session('A', NOW), child('C', 'A'));
      refresh();
      expect(view.rows.map((row) => row.id)).toEqual(['A']);
    });

    it('reveals a collapsed subagent at depth 10: its own row is selected and the way opens', () => {
      const chain = [session('s0', NOW)];
      for (let level = 1; level <= 10; level += 1) {
        chain.push(child(`s${level}`, `s${level - 1}`));
      }
      fill(...chain);
      refresh();
      treeView().setVisible(true);
      view.reveal('s10');
      expect(treeView().revealed.map((call) => call.element.id)).toEqual(['s10']);
      expect(treeView().revealed[0]?.options).toEqual({
        select: true,
        focus: false,
        expand: false,
      });
      expect(treeView().selection.map((row) => row.id)).toEqual(['s10']);
      expect([...treeView().expanded].sort()).toEqual(
        Array.from({ length: 10 }, (_, i) => `s${i}`).sort(),
      );
      // Chosen again: it is selected already, so nothing is revealed twice.
      view.reveal('s10');
      expect(treeView().revealed).toHaveLength(1);
    });

    describe('expansion (decision 7)', () => {
      const expands = () =>
        treeView().revealed.filter((call) => (call.options as { expand?: boolean }).expand);

      beforeEach(() => {
        treeView().setVisible(true);
      });

      it('main sessions start collapsed, and none expands while no subagent waits', () => {
        fill(session('A', NOW), child('C', 'A'));
        store.applyEvent({ type: 'session.execution.started', data: { sessionID: 'C' }, raw: {} });
        refresh();
        expect(item(rowOf('A')).collapsibleState).toBe(1);
        expect(treeView().revealed).toEqual([]);
        expect(treeView().expanded.size).toBe(0);
      });

      it('a main session expands once when one of its subagents waits, and not again on later refreshes', () => {
        fill(session('A', NOW), session('B', NOW - 1), child('C', 'A'));
        refresh();
        wait('per_1', 'C');
        refresh();
        expect(expands().map((call) => call.element.id)).toEqual(['A']);
        expect(expands()[0]?.options).toEqual({ select: false, focus: false, expand: true });
        expect([...treeView().expanded]).toEqual(['A']);
        // The user collapses it again: later refreshes leave it alone.
        store.setFlag('C', 'unattended', true);
        refresh();
        refresh();
        expect(expands()).toHaveLength(1);
        // The wait ends and the same subagent waits again: that expands again.
        store.applyEvent({
          type: 'permission.replied',
          data: { requestID: 'per_1', sessionID: 'C', reply: 'once' },
          raw: {},
        });
        refresh();
        wait('per_2', 'C');
        refresh();
        expect(expands()).toHaveLength(2);
      });

      it('a subagent at depth 2 that waits opens the way down to it', () => {
        fill(session('A', NOW), child('C', 'A'), child('G', 'C'));
        refresh();
        wait('per_1', 'G');
        refresh();
        expect(expands().map((call) => call.element.id)).toEqual(['C']);
        expect([...treeView().expanded].sort()).toEqual(['A', 'C']);
      });

      it('several subagents of one main session expand it once; another main session has its own', () => {
        fill(
          session('A', NOW),
          session('B', NOW - 1),
          child('C1', 'A'),
          child('C2', 'A'),
          child('D', 'B'),
        );
        refresh();
        wait('per_1', 'C1');
        wait('per_2', 'C2');
        wait('per_3', 'D');
        refresh();
        expect(expands().map((call) => call.element.id)).toEqual(['A', 'B']);
      });

      it('a waiting main session expands nothing: only a waiting subagent does', () => {
        fill(session('A', NOW), child('C', 'A'));
        refresh();
        wait('per_1', 'A');
        refresh();
        expect(expands()).toEqual([]);
      });

      it('a hidden view expands nothing (a reveal would show it), and does it when the view shows', () => {
        treeView().setVisible(false);
        fill(session('A', NOW), child('C', 'A'));
        refresh();
        wait('per_1', 'C');
        refresh();
        expect(treeView().revealed).toEqual([]);
        treeView().setVisible(true);
        expect(expands().map((call) => call.element.id)).toEqual(['A']);
      });

      it('1,000 subagents that wait at once: one main session, one expansion', () => {
        fill(
          session('A', NOW),
          ...Array.from({ length: 1000 }, (_, i) => child(`c${i}`, 'A', NOW - i)),
        );
        refresh();
        for (let i = 0; i < 1000; i += 1) wait(`per_${i}`, `c${i}`);
        refresh();
        expect(expands().map((call) => call.element.id)).toEqual(['A']);
      });

      it('50 main sessions whose subagents wait at once: 20 expand at a time, the rest with the next refresh', () => {
        fill(
          ...Array.from({ length: 50 }, (_, i) => session(`m${i}`, NOW - i)),
          ...Array.from({ length: 50 }, (_, i) => child(`k${i}`, `m${i}`)),
        );
        refresh();
        for (let i = 0; i < 50; i += 1) wait(`p${i}`, `k${i}`);
        refresh();
        expect(expands()).toHaveLength(20);
        refresh();
        expect(expands()).toHaveLength(40);
        refresh();
        expect(expands()).toHaveLength(50);
        refresh();
        expect(expands()).toHaveLength(50);
      });
    });

    describe('a subagent that changes during a refresh', () => {
      it('shows a child that is created with the next refresh, not half-way: the tree is a snapshot', () => {
        fill(session('A', NOW));
        refresh();
        // A refresh just ran: the next waits for the end of its 250 ms.
        store.applyEvent({
          type: 'session.renamed',
          data: { sessionID: 'A', title: 'Renamed' },
          raw: {},
        });
        const before = kidsOf(rowOf('A'));
        store.applyEvent({
          type: 'session.created',
          data: { sessionID: 'N', parentID: 'A', agent: 'explore', location: { directory: ROOT } },
          raw: {},
        });
        // The tree is the one of the last refresh, in itself consistent.
        expect(kidsOf(rowOf('A'))).toEqual(before);
        expect(item(rowOf('A')).collapsibleState).toBe(0);
        refresh();
        expect(kidsOf(rowOf('A')).map((row) => row.id)).toEqual(['N']);
        expect(item(rowOf('A')).collapsibleState).toBe(1);
      });

      it('shows a rename in the next refresh, under the same ID', () => {
        fill(session('A', NOW), child('C', 'A', NOW, { title: 'Old' }));
        refresh();
        expect(rowOf('C').label).toBe('Old');
        store.applyEvent({
          type: 'session.renamed',
          data: { sessionID: 'C', title: 'New' },
          raw: {},
        });
        refresh();
        expect(item(rowOf('C'))).toMatchObject({ id: 'C', label: 'New' });
      });

      it('drops a deleted child; a stale row asked for its children gets none', () => {
        fill(session('A', NOW), child('C', 'A'), child('G', 'C'));
        refresh();
        const stale = rowOf('C');
        store.applyEvent({ type: 'session.deleted', data: { sessionID: 'C' }, raw: {} });
        refresh();
        // The grandchild's parent is unknown now: it shows as a main session row.
        expect(rows().map((row) => row.id)).toEqual(['A', 'G']);
        expect(kidsOf(rowOf('A'))).toEqual([]);
        expect(kidsOf(stale)).toEqual([]);
        expect(treeView().provider.getParent?.(stale as never)).toBeUndefined();
      });

      it('drops the subagents of a deleted main session with it', () => {
        fill(session('A', NOW), session('B', NOW - 1), child('C', 'A'));
        refresh();
        store.applyEvent({ type: 'session.deleted', data: { sessionID: 'A' }, raw: {} });
        store.applyEvent({ type: 'session.deleted', data: { sessionID: 'C' }, raw: {} });
        refresh();
        expect(rows().map((row) => row.id)).toEqual(['B']);
      });

      it('a subagent chosen while its row is deleted is not selected, without an error', async () => {
        treeView().setVisible(true);
        fill(session('A', NOW), child('C', 'A'));
        refresh();
        view.reveal('C');
        expect(treeView().selection.map((row) => row.id)).toEqual(['C']);
        treeView().select({ id: 'A' });
        store.applyEvent({ type: 'session.deleted', data: { sessionID: 'C' }, raw: {} });
        refresh();
        view.reveal('C');
        await vi.advanceTimersByTimeAsync(0);
        expect(treeView().selection.map((row) => row.id)).toEqual(['A']);
      });
    });

    describe('Delete does not apply to a subagent (decision 8)', () => {
      const selectedChild = () =>
        mock.executed
          .filter(
            ([command, key]) =>
              command === 'setContext' && key === 'opencode.sessions.selectedChild',
          )
          .map(([, , value]) => value);

      it('tells the keybinding when a subagent is selected, once per change', () => {
        fill(session('A', NOW), child('C', 'A'));
        refresh();
        expect(selectedChild()).toEqual([]);
        treeView().select(rowOf('C'));
        expect(selectedChild()).toEqual([true]);
        treeView().select(rowOf('C'));
        refresh();
        expect(selectedChild()).toEqual([true]);
        treeView().select(rowOf('A'));
        expect(selectedChild()).toEqual([true, false]);
        treeView().select();
        expect(selectedChild()).toEqual([true, false]);
      });

      it('F2 and Delete read the selected row: its ID, whatever its depth', () => {
        fill(session('A', NOW), child('C', 'A'));
        refresh();
        treeView().select(rowOf('C'));
        expect(view.selectedID).toBe('C');
      });
    });

    describe('very large', () => {
      it('20,000 sessions with 1,000 subagents under one main session: a refresh stays within its bound', () => {
        const sessions = [
          ...Array.from({ length: 19_000 }, (_, i) => session(`m${i}`, NOW - i * 1000)),
          ...Array.from({ length: 1000 }, (_, i) => child(`c${i}`, 'm0', NOW - i)),
        ];
        fill(...sessions);
        const started = process.hrtime.bigint();
        view.dispose();
        view = new SessionsView({
          store,
          connection: connection as unknown as Connection,
          manager,
          providers: providers as unknown as ProviderCheck,
          rootFolder: () => ROOT,
          start,
        });
        const milliseconds = Number(process.hrtime.bigint() - started) / 1e6;
        expect(rows()).toHaveLength(19_000);
        expect(kidsOf(rows().find((row) => row.id === 'm0'))).toHaveLength(1000);
        expect(milliseconds).toBeLessThan(REFRESH_BOUND_MS);
        // Asking for the children is a lookup, not a scan of the 20,000.
        const asked = process.hrtime.bigint();
        for (let i = 0; i < 100; i += 1) kidsOf(rowOf('m0'));
        expect(Number(process.hrtime.bigint() - asked) / 1e6).toBeLessThan(200);
      });

      it('a 10,000-character title of a subagent is one short line in the row', () => {
        fill(session('A', NOW), child('C', 'A', NOW, { title: `a\n${'b'.repeat(10_000)}` }));
        refresh();
        const drawn = item(rowOf('C'));
        expect(String(drawn.label).length).toBeLessThanOrEqual(200);
        expect(String(drawn.label)).not.toContain('\n');
        expect((drawn.tooltip as MarkdownString).value.length).toBeLessThan(1200);
      });

      it('an unattended subagent says so before the time', () => {
        fill(session('A', NOW), child('C', 'A', NOW - 300_000));
        store.setFlag('C', 'unattended', true);
        refresh();
        expect(item(rowOf('C')).description).toBe('· explore · Unattended · 5 min');
      });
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
