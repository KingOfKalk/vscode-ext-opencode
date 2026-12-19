// SPEC-CFG-08, SPEC-INST-02: the Status view with the stand-in `vscode`: the tree items (plain
// tooltips, accessible labels, no action but the guide link), the readers that read only while the
// view is shown, the lazy start, the message and Refresh.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { ConnectionStatus } from '../../src/api/connection';
import type { InstanceState } from '../../src/instance/manager';
import type { McpServer } from '../../src/status/mcp';
import type { ProviderInfo } from '../../src/status/providers';
import type { ReaderState } from '../../src/status/reader';
import type { StatusRow } from '../../src/status/rows';
import { type ListReader, StatusView } from '../../src/ui/statusView';
import { type FakeTreeView, mock } from './vscode-mock';

class FakeReader<T> implements ListReader<T> {
  state: ReaderState<T>;
  active = false;
  refreshes = 0;
  private readonly listeners = new Set<(state: ReaderState<T>) => void>();
  constructor(empty: T) {
    this.state = { value: empty, loaded: false, failure: undefined };
  }
  setActive(active: boolean): void {
    this.active = active;
  }
  refresh(): void {
    this.refreshes++;
  }
  onDidChange(listener: (state: ReaderState<T>) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  set(state: Partial<ReaderState<T>>): void {
    this.state = { ...this.state, ...state };
    for (const listener of [...this.listeners]) listener(this.state);
  }
}

class FakeConnection {
  status: ConnectionStatus = { state: 'connected' };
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
  state: InstanceState = 'running';
  private readonly listeners = new Set<(change: { state: InstanceState }) => void>();
  onDidChangeState(listener: (change: { state: InstanceState }) => void) {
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

describe('StatusView', () => {
  let mcp: FakeReader<McpServer[]>;
  let providers: FakeReader<ProviderInfo[]>;
  let connection: FakeConnection;
  let manager: FakeManager;
  let start: Mock<() => void>;
  let log: { info: Mock<(message: string) => void> };
  let login: Mock<(name: string) => void>;
  let accepted: (name: string) => boolean;
  let view: StatusView;

  const tree = (): FakeTreeView => {
    const found = mock.treeViews[0];
    if (!found) throw new Error('no tree view');
    return found;
  };
  const roots = () => tree().provider.getChildren() as StatusRow[];
  const children = (row: StatusRow) => tree().provider.getChildren(row as never) as StatusRow[];
  const item = (row: StatusRow) => tree().provider.getTreeItem(row as never);
  /** The throttle runs the first change at once and the next ones after 250 ms. */
  const redraw = () => vi.advanceTimersByTime(300);

  beforeEach(() => {
    vi.useFakeTimers();
    mock.reset();
    mcp = new FakeReader<McpServer[]>([]);
    providers = new FakeReader<ProviderInfo[]>([]);
    connection = new FakeConnection();
    manager = new FakeManager();
    start = vi.fn<() => void>();
    log = { info: vi.fn<(message: string) => void>() };
    login = vi.fn<(name: string) => void>();
    accepted = () => true;
    view = new StatusView({
      mcp,
      providers,
      connection,
      manager,
      start,
      login,
      acceptsLogin: (name) => accepted(name),
      log,
    });
  });
  afterEach(() => {
    view.dispose();
    vi.useRealTimers();
  });

  it('is the view opencode.status', () => {
    expect(tree().id).toBe('opencode.status');
  });

  describe('shown and hidden (SPEC-CFG-08: no reads while collapsed, SPEC-INST-02: lazy start)', () => {
    it('reads nothing and starts nothing while the view is not shown', () => {
      expect(mcp.active).toBe(false);
      expect(providers.active).toBe(false);
      expect(start).not.toHaveBeenCalled();
      manager.set('stopped');
      connection.set({ state: 'connecting' });
      expect(mcp.active).toBe(false);
      expect(start).not.toHaveBeenCalled();
    });

    it('the readers read while it is shown and stop when it is collapsed again, each time it comes back', () => {
      tree().setVisible(true);
      expect([mcp.active, providers.active]).toEqual([true, true]);
      expect(start).toHaveBeenCalledTimes(1);
      tree().setVisible(false);
      expect([mcp.active, providers.active]).toEqual([false, false]);
      expect(start).toHaveBeenCalledTimes(1);
      tree().setVisible(true);
      expect([mcp.active, providers.active]).toEqual([true, true]);
      expect(start).toHaveBeenCalledTimes(2);
    });

    it('starts again when trust is granted while it is shown, not while it is hidden', () => {
      manager.set('untrusted');
      manager.set('idle');
      expect(start).not.toHaveBeenCalled();
      tree().setVisible(true);
      manager.set('untrusted');
      manager.set('idle');
      expect(start).toHaveBeenCalledTimes(2);
    });

    it('Refresh reads both lists again when shown; hidden, it shows the view first, which reads', () => {
      view.refresh();
      expect([mcp.refreshes, providers.refreshes]).toEqual([0, 0]);
      expect(mock.executed.map(([command]) => command)).toContain('opencode.status.focus');
      tree().setVisible(true);
      view.refresh();
      expect([mcp.refreshes, providers.refreshes]).toEqual([1, 1]);
    });

    it('dispose ends the reads and removes every listener', () => {
      tree().setVisible(true);
      view.dispose();
      expect([mcp.active, providers.active]).toEqual([false, false]);
      expect([
        mcp.listenerCount,
        providers.listenerCount,
        connection.listenerCount,
        manager.listenerCount,
      ]).toEqual([0, 0, 0, 0]);
      expect(tree().disposed).toBe(true);
    });
  });

  describe('"Log In to MCP Server" (Q7(a))', () => {
    const needs = { name: 'remote', state: 'needs_auth', error: 'Unauthorized' } as const;
    const rowOfServer = (id: string): StatusRow => {
      const [group] = roots();
      const found = (group ? children(group) : []).find((row) => row.id === id);
      if (!found) throw new Error(`no row ${id}`);
      return found;
    };

    it('logs in to the server of the row it ran on: its name, once, nothing else', () => {
      mcp.set({ loaded: true, value: [{ name: 'docs', state: 'connected' }, needs] });
      redraw();
      view.logIn(rowOfServer('mcp:remote'));
      expect(login.mock.calls).toEqual([['remote']]);
    });

    it('does nothing for a row without the action, no row at all, or a group', () => {
      mcp.set({ loaded: true, value: [{ name: 'docs', state: 'connected' }, needs] });
      redraw();
      view.logIn(rowOfServer('mcp:docs'));
      view.logIn(undefined);
      view.logIn(roots()[0]);
      expect(login).not.toHaveBeenCalled();
      expect(mock.notifications).toEqual([]);
    });

    it('a server that does not need a login any more (the row is older than the read) says so, reads again, and opens nothing', () => {
      mcp.set({ loaded: true, value: [needs] });
      redraw();
      const row = rowOfServer('mcp:remote');
      mcp.set({ value: [{ name: 'remote', state: 'connected' }] });
      view.logIn(row);
      expect(login).not.toHaveBeenCalled();
      expect(mock.notifications.map(({ kind, message }) => [kind, message])).toEqual([
        ['info', 'This server does not need a login any more.'],
      ]);
      expect(mcp.refreshes).toBe(1);
      mcp.set({ value: [] });
      view.logIn(row);
      expect(login).not.toHaveBeenCalled();
    });

    it('a name the host cannot put on a command line (a Windows shim) has no action', () => {
      mcp.set({ loaded: true, value: [needs, { name: 'plain', state: 'needs_auth' }] });
      accepted = (name) => name !== 'remote';
      redraw();
      expect(children(roots()[0] as StatusRow).map((row) => item(row).contextValue)).toEqual([
        'status.mcp',
        'status.mcp.needsLogin',
      ]);
      accepted = () => true;
      mcp.set({ value: [needs] });
      redraw();
      expect(item(rowOfServer('mcp:remote')).contextValue).toBe('status.mcp.needsLogin');
    });

    it('has no action while OpenCode is not connected, and a row from before says so', () => {
      mcp.set({ loaded: true, value: [needs] });
      redraw();
      expect(item(rowOfServer('mcp:remote')).contextValue).toBe('status.mcp.needsLogin');
      const staleRow = rowOfServer('mcp:remote');
      connection.set({ state: 'disconnected' });
      redraw();
      const [group] = roots();
      const row = (group ? children(group) : []).find((entry) => entry.id === 'mcp:remote');
      expect(row?.loginServer).toBeUndefined();
      expect(row && item(row).contextValue).toBe('status.mcp');
      // A row that was drawn before: nothing starts, the reason is the one that is true.
      view.logIn(staleRow);
      expect(login).not.toHaveBeenCalled();
      expect(mock.notifications.map(({ kind, message }) => [kind, message])).toEqual([
        ['info', 'OpenCode is not running.'],
      ]);
    });
  });

  describe('rows', () => {
    const fill = () => {
      mcp.set({
        loaded: true,
        value: [
          { name: 'docs', title: 'Docs', state: 'connected' },
          { name: 'broken', state: 'failed', error: 'Connection closed: exit code 1' },
          { name: 'remote', state: 'needs_auth', error: 'Unauthorized' },
        ],
      });
      providers.set({
        loaded: true,
        value: [{ id: 'anthropic', name: 'Anthropic', login: 'logged-in', kinds: ['oauth'] }],
      });
      redraw();
    };

    it('two groups, open when they have rows, with the counts', () => {
      fill();
      const [group, list] = roots();
      if (!group || !list) throw new Error('two groups expected');
      expect(item(group)).toMatchObject({
        id: 'group:mcp',
        label: 'MCP servers',
        description: '1 of 3 connected',
        collapsibleState: 2,
        contextValue: 'status.group',
      });
      expect(item(list)).toMatchObject({
        id: 'group:providers',
        label: 'Providers',
        description: '1 provider',
        collapsibleState: 2,
      });
    });

    it('a group without rows (OpenCode is not connected) cannot be opened; one that reads shows its row', () => {
      const [reading] = roots();
      expect(reading && item(reading).collapsibleState).toBe(2);
      connection.set({ state: 'disconnected' });
      redraw();
      const [group] = roots();
      expect(group && item(group).collapsibleState).toBe(0);
      // Another ID: VS Code would keep the group closed once it has rows again (#429).
      expect(group && item(group).id).toBe('group:mcp:empty');
      expect(reading && item(reading).id).toBe('group:mcp');
    });

    it('draws a server with label, state, icon, plain tooltip and accessible label, and no command', () => {
      fill();
      const [group] = roots();
      const rows = group ? children(group) : [];
      const failed = rows.find((row) => row.id === 'mcp:broken');
      if (!failed) throw new Error('no row');
      const drawn = item(failed);
      expect(drawn).toMatchObject({
        id: 'mcp:broken',
        label: 'broken',
        description: 'Failed',
        contextValue: 'status.mcp',
        accessibilityInformation: { label: 'broken, Failed' },
        collapsibleState: 0,
      });
      expect(drawn.iconPath).toMatchObject({ id: 'error', color: { id: 'testing.iconFailed' } });
      // Plain text, never Markdown: an outside text can run no command.
      expect(typeof drawn.tooltip).toBe('string');
      expect(drawn.tooltip).toBe('broken\nFailed\nConnection closed: exit code 1');
      expect(drawn.command).toBeUndefined();
    });

    it('a server that needs a login has the action "Log In" (contextValue) and no row command', () => {
      fill();
      const [group] = roots();
      const remote = (group ? children(group) : []).find((row) => row.id === 'mcp:remote');
      const drawn = remote ? item(remote) : undefined;
      expect(drawn?.description).toBe('Needs login');
      expect(drawn?.tooltip).toContain('Use "Log In to MCP Server" on this row');
      expect(drawn?.tooltip).not.toContain('opencode mcp auth');
      expect(drawn?.command).toBeUndefined();
      expect(drawn?.contextValue).toBe('status.mcp.needsLogin');
      // The other rows have none.
      const others = (group ? children(group) : []).filter((row) => row.id !== 'mcp:remote');
      expect(others.length).toBeGreaterThan(0);
      for (const row of others) expect(item(row).contextValue, row.id).toBe('status.mcp');
    });

    it('the title of a server is its label, and the accessible label reads "<name>, <state>"', () => {
      fill();
      const [group] = roots();
      const docs = group ? children(group)[0] : undefined;
      expect(docs && item(docs)).toMatchObject({
        label: 'Docs',
        accessibilityInformation: { label: 'Docs, Connected' },
      });
    });

    it('a provider shows its login kind, nothing else', () => {
      fill();
      const list = roots()[1];
      const row = list ? children(list)[0] : undefined;
      expect(row && item(row)).toMatchObject({
        id: 'provider:anthropic',
        label: 'Anthropic',
        description: 'Logged in · OAuth',
        accessibilityInformation: { label: 'Anthropic, Logged in · OAuth' },
        contextValue: 'status.provider',
      });
    });

    it('the empty states open the user guide at the section that helps', () => {
      mcp.set({ loaded: true });
      providers.set({ loaded: true });
      redraw();
      const [group, list] = roots();
      const noMcp = group ? children(group)[0] : undefined;
      const noProvider = list ? children(list)[0] : undefined;
      expect(noMcp && item(noMcp).command).toMatchObject({
        command: 'opencode.guide.open',
        arguments: ['status'],
      });
      expect(noProvider && item(noProvider).command).toMatchObject({
        command: 'opencode.guide.open',
        arguments: ['provider-login'],
      });
      expect(noMcp && item(noMcp).label).toBe('No MCP servers are configured.');
    });

    it('connected and nothing believed yet: "Reading …" rows, no empty row; not connected or failed: no row', () => {
      connection.set({ state: 'connected' });
      redraw();
      const labels = () => roots().map((group) => children(group).map((row) => row.label));
      expect(labels()).toEqual([['Reading the MCP servers…'], ['Reading the providers…']]);
      mcp.set({ loaded: true });
      redraw();
      expect(labels()).toEqual([['No MCP servers are configured.'], ['Reading the providers…']]);
      mcp.set({ loaded: false, failure: 'x' });
      redraw();
      expect(labels()[0]).toEqual([]);
      connection.set({ state: 'disconnected' });
      redraw();
      expect(labels()).toEqual([[], []]);
    });

    it('500 servers: 200 rows and "and 300 more", redrawn at most every 250 ms', () => {
      mcp.set({
        loaded: true,
        value: Array.from({ length: 500 }, (_, index) => ({
          name: `s${String(index).padStart(3, '0')}`,
          state: 'connected' as const,
        })),
      });
      redraw();
      const [group] = roots();
      const rows = group ? children(group) : [];
      expect(rows).toHaveLength(201);
      expect(rows.at(-1) && item(rows.at(-1) as StatusRow).label).toBe('and 300 more');
    });

    it('a burst of changes is one redraw per 250 ms', () => {
      const fired = vi.fn();
      tree().provider.onDidChangeTreeData(fired);
      redraw();
      fired.mockClear();
      for (let i = 0; i < 20; i++)
        mcp.set({ loaded: true, value: [{ name: `s${String(i)}`, state: 'pending' }] });
      redraw();
      expect(fired.mock.calls.length).toBeLessThanOrEqual(2);
      expect(roots()).toHaveLength(2);
    });
  });

  describe('message', () => {
    it('is empty while connected and well', () => {
      redraw();
      expect(tree().message).toBeUndefined();
    });

    it('says that OpenCode is starting, not running, or not allowed to run', () => {
      connection.set({ state: 'connecting' });
      redraw();
      expect(tree().message).toBe('OpenCode is starting.');
      connection.set({ state: 'disconnected' });
      manager.set('stopped');
      redraw();
      expect(tree().message).toBe('OpenCode is not running.');
      connection.set({ state: 'error', reason: { kind: 'untrusted' } });
      redraw();
      expect(tree().message).toBe('OpenCode does not run in Restricted Mode.');
      connection.set({ state: 'connected' });
      redraw();
      expect(tree().message).toBeUndefined();
    });

    it('names a read that failed, and Refresh as the way out; the next read clears it', () => {
      mcp.set({ failure: 'NetworkError: down' });
      redraw();
      expect(tree().message).toBe(
        'Could not read the MCP servers: NetworkError: down · Use Refresh to try again.',
      );
      mcp.set({ failure: undefined, loaded: true });
      redraw();
      expect(tree().message).toBeUndefined();
    });
  });
});

describe('StatusView log', () => {
  it('writes one info line when what the lists hold changes: counts only, never a name, title or error', () => {
    vi.useFakeTimers();
    mock.reset();
    const mcp = new FakeReader<McpServer[]>([]);
    const providers = new FakeReader<ProviderInfo[]>([]);
    const info = vi.fn<(message: string) => void>();
    const view = new StatusView({
      mcp,
      providers,
      connection: new FakeConnection(),
      manager: new FakeManager(),
      start: () => undefined,
      login: () => undefined,
      log: { info },
    });
    vi.advanceTimersByTime(300);
    // Nothing read yet: nothing to say.
    expect(info).not.toHaveBeenCalled();
    mcp.set({
      loaded: true,
      value: [
        { name: 'secret-name', title: 'Secret Title', state: 'connected' },
        { name: 'b', state: 'failed', error: 'Bearer abcdefghijklmnop' },
        { name: 'c', state: 'needs_auth', error: 'Unauthorized' },
      ],
    });
    vi.advanceTimersByTime(300);
    expect(info.mock.calls).toEqual([
      ['Status view: 3 MCP servers (connected 1, failed 1, needs login 1), 0 providers'],
    ]);
    // A redraw that changes nothing says nothing more.
    providers.set({ failure: 'x' });
    vi.advanceTimersByTime(300);
    expect(info).toHaveBeenCalledTimes(1);
    providers.set({
      loaded: true,
      value: [{ id: 'p', name: 'P', login: 'logged-in', kinds: ['key'] }],
    });
    vi.advanceTimersByTime(300);
    expect(info).toHaveBeenCalledTimes(2);
    const said = JSON.stringify(info.mock.calls);
    for (const word of ['secret-name', 'Secret Title', 'abcdefghijklmnop', 'Unauthorized']) {
      expect(said).not.toContain(word);
    }
    view.dispose();
    vi.useRealTimers();
  });
});
