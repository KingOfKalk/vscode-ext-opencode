// SPEC-SES-01, SPEC-INST-02 AC-2, SPEC-INST-10, SPEC-INST-12, SPEC-API-10: the Sessions view
// with the stand-in `vscode`: rows from the store, the throttled refresh, the lazy start, the
// welcome context key and the notices.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { Connection, ConnectionStatus } from '../../src/api/connection';
import type { ProviderCheck, ProviderState } from '../../src/api/providers';
import type { InstanceState, StateChange } from '../../src/instance/manager';
import { SessionStore } from '../../src/store/store';
import type { SessionRow } from '../../src/ui/sessionRows';
import { SessionsView } from '../../src/ui/sessionsView';
import { type FakeTreeView, type MarkdownString, mock } from './vscode-mock';

const ROOT = '/work/api';
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

class FakeConnection {
  status: ConnectionStatus = { state: 'disconnected' };
  private readonly listeners = new Set<(status: ConnectionStatus) => void>();
  onDidChangeState(listener: (status: ConnectionStatus) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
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

    it('exposes the rows for the Quick Pick', () => {
      fill(session('S', NOW));
      vi.advanceTimersByTime(300);
      expect(view.rows.map((row) => row.id)).toEqual(['S']);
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
    it('follows the instance, the connection and the provider check', () => {
      const connected: ConnectionStatus = { state: 'connected', version: '2.4.2' };
      manager.set('checking');
      connection.set({ state: 'connecting' });
      manager.set('running');
      connection.set(connected);
      providers.set('checking');
      providers.set('ok');
      providers.set('none');
      connection.set({ state: 'error', reason: { kind: 'untrusted' } });
      connection.set({
        state: 'error',
        reason: { kind: 'failed', failure: { kind: 'notFound', configured: '' } },
      });
      vi.advanceTimersByTime(1000);
      // The refresh is throttled: the last state of each 250 ms shows, the key is set on change.
      expect(welcomes().at(-1)).toBe('notFound');
      expect(welcomes()[0]).toBe('connecting');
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
      view.dispose();
      mock.reset();
      mock.folders = undefined;
      view = new SessionsView({
        store,
        connection: connection as unknown as Connection,
        manager,
        providers: providers as unknown as ProviderCheck,
        rootFolder: () => '/home/dev',
        start,
      });
      expect(treeView().message).toBe('No folder is open: sessions are not tied to a project.');
      expect(treeView().description).toBeUndefined();
    });

    it('names the folder in use in a multi-root workspace (SPEC-INST-12 AC-1)', () => {
      view.dispose();
      mock.reset();
      mock.folders = [
        { name: 'api', uri: { scheme: 'file', fsPath: '/work/api' } },
        { name: 'web', uri: { scheme: 'file', fsPath: '/work/web' } },
      ];
      view = new SessionsView({
        store,
        connection: connection as unknown as Connection,
        manager,
        providers: providers as unknown as ProviderCheck,
        rootFolder: () => '/work/api',
        start,
      });
      expect(treeView().description).toBe('api');
      expect(treeView().message).toBeUndefined();
    });

    it('has no description and no notice in a single folder', () => {
      expect(treeView().description).toBeUndefined();
      expect(treeView().message).toBeUndefined();
    });
  });

  it('disposes the tree view and stops refreshing', () => {
    const shown = treeView();
    view.dispose();
    expect(shown.disposed).toBe(true);
    let refreshes = 0;
    shown.provider.onDidChangeTreeData(() => refreshes++);
    fill(session('S', NOW));
    vi.advanceTimersByTime(1000);
    expect(refreshes).toBe(0);
  });
});
