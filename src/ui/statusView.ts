// The Status view (SPEC-CFG-08, FR-CFG-04): rows of the MCP servers and the providers of OpenCode,
// below the Sessions view and collapsed by default. It only shows, with one action: a server that
// needs a login has "Log In to MCP Server", which opens a terminal that logs in to this instance
// (owner decision Q7(a), replaces the read-only hint of decision 2 (a)); nothing else starts, stops
// or changes anything.
// The readers (src/status/) read only while the view is shown, because reading starts OpenCode's
// MCP servers (#426, P2); the rows are built in src/status/rows.ts and redrawn at most every
// 250 ms (SPEC-API-10).
import * as vscode from 'vscode';
import type { ConnectionStatus } from '../api/connection';
import { COMMANDS, VIEWS } from '../ids';
import type { InstanceState } from '../instance/manager';
import type { ReaderState } from '../status/reader';
import { type StatusRow, statusMessage, statusRows, summaryLine } from '../status/rows';
import type { McpServer } from '../status/mcp';
import type { ProviderInfo } from '../status/providers';
import { Throttle } from './throttle';

const t = vscode.l10n.t;

/** What the view needs of a reader (`McpReader` and `ProviderReader` have all of it). */
export interface ListReader<T> {
  readonly state: ReaderState<T>;
  setActive(active: boolean): void;
  refresh(): void;
  onDidChange(listener: (state: ReaderState<T>) => void): { dispose(): void };
}

export interface StatusViewDeps {
  mcp: ListReader<McpServer[]>;
  providers: ListReader<ProviderInfo[]>;
  connection: {
    readonly status: ConnectionStatus;
    onDidChangeState(listener: (status: ConnectionStatus) => void): { dispose(): void };
  };
  manager: {
    readonly state: InstanceState;
    onDidChangeState(listener: (change: { state: InstanceState }) => void): { dispose(): void };
  };
  /** The first use of the instance: starts it unless it runs (SPEC-INST-02). */
  start(): void;
  /** "Log In to MCP Server": opens the login terminal of a server (Q7(a)); nothing starts for it. */
  login(name: string): void | Promise<void>;
  /** Whether the login can start for a server of this name (the host knows the binary). */
  acceptsLogin?: (name: string) => boolean;
  /** One info line per change of what the lists hold: counts only (`summaryLine`). */
  log?: { info(message: string): void };
}

/**
 * The tree item of a row of the Status view: label, description, icon, plain-text tooltip, the
 * accessible label "<name>, <state>" (SPEC-CFG-08, SPEC-PLAT-03), the menus it gets and, for an
 * empty group, the command that opens the user guide.
 */
export function statusItem(row: StatusRow): vscode.TreeItem {
  // A group with rows is open; the user's choice survives a refresh (the ID stays the same while
  // the group has rows, see below).
  const item = new vscode.TreeItem(
    row.label,
    row.children.length > 0
      ? vscode.TreeItemCollapsibleState.Expanded
      : vscode.TreeItemCollapsibleState.None,
  );
  // VS Code keeps the state of an item whose ID it knows: a group first drawn without rows
  // (OpenCode is not connected yet) would stay closed once it has rows. Without rows it has
  // another ID (#429).
  item.id = row.kind === 'group' && row.children.length === 0 ? `${row.id}:empty` : row.id;
  item.description = row.description;
  item.iconPath = new vscode.ThemeIcon(
    row.icon,
    row.color === undefined ? undefined : new vscode.ThemeColor(row.color),
  );
  // Plain text: an outside text is never read as Markdown (a link would run a command).
  item.tooltip = row.tooltip;
  item.accessibilityInformation = { label: row.accessibleLabel };
  // The action "Log In" belongs to the rows that have a server to log in to (package.json).
  item.contextValue =
    row.loginServer === undefined ? `status.${row.kind}` : `status.${row.kind}.needsLogin`;
  if (row.guide !== undefined) {
    item.command = {
      command: COMMANDS.guideOpen,
      title: t('Open User Guide'),
      arguments: [row.guide],
    };
  }
  return item;
}

export class StatusView implements vscode.TreeDataProvider<StatusRow>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly view: vscode.TreeView<StatusRow>;
  private readonly throttle: Throttle;
  private readonly disposables: { dispose(): void }[] = [];
  private roots: readonly StatusRow[] = [];
  /** The last summary logged, so a redraw that changes nothing logs nothing. */
  private logged: string | undefined;

  constructor(private readonly deps: StatusViewDeps) {
    this.throttle = new Throttle(() => this.update());
    this.view = vscode.window.createTreeView(VIEWS.status, { treeDataProvider: this });
    const refresh = () => this.throttle.trigger();
    this.disposables.push(
      this.changed,
      this.view,
      this.throttle,
      deps.mcp.onDidChange(refresh),
      deps.providers.onDidChange(refresh),
      deps.connection.onDidChangeState(refresh),
      deps.manager.onDidChangeState(({ state }) => {
        // Trust granted (SPEC-INST-10 AC-2): back to idle, and the visible view starts it again.
        if (state === 'idle') this.startIfVisible();
        refresh();
      }),
      this.view.onDidChangeVisibility(({ visible }) => this.show(visible)),
    );
    this.update();
    this.show(this.view.visible);
  }

  /**
   * Refresh (SPEC-CFG-08): reads both lists again. A view that is not shown reads nothing, so it
   * is shown first (a collapsed view expands), which reads.
   */
  refresh(): void {
    if (!this.view.visible) {
      void vscode.commands.executeCommand(`${VIEWS.status}.focus`);
      return;
    }
    this.deps.mcp.refresh();
    this.deps.providers.refresh();
  }

  /**
   * "Log In to MCP Server" (Q7(a)): for the row it was run on. The server must still need a login
   * (the row may be older than the last read); a name the row did not offer is not taken.
   */
  logIn(row: StatusRow | undefined): void {
    const name = row?.loginServer;
    if (name === undefined) return;
    // A row older than the connection: nothing is started for a login.
    if (this.deps.connection.status.state !== 'connected') {
      void vscode.window.showInformationMessage(t('OpenCode is not running.'));
      return;
    }
    const server = this.deps.mcp.state.value.find((entry) => entry.name === name);
    if (server?.state !== 'needs_auth') {
      void vscode.window.showInformationMessage(t('This server does not need a login any more.'));
      this.deps.mcp.refresh();
      return;
    }
    void this.deps.login(name);
  }

  getChildren(row?: StatusRow): StatusRow[] {
    return [...(row === undefined ? this.roots : row.children)];
  }

  getTreeItem(row: StatusRow): vscode.TreeItem {
    return statusItem(row);
  }

  dispose(): void {
    this.deps.mcp.setActive(false);
    this.deps.providers.setActive(false);
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
  }

  /** Shown: the readers read, and the instance starts if nothing has. Hidden: they stop. */
  private show(visible: boolean): void {
    this.deps.mcp.setActive(visible);
    this.deps.providers.setActive(visible);
    if (visible) this.startIfVisible();
    this.throttle.trigger();
  }

  private startIfVisible(): void {
    if (this.view.visible) this.deps.start();
  }

  /** Builds the rows and the message from the readers and redraws. */
  private update(): void {
    const { mcp, providers, connection, manager } = this.deps;
    // Connected and nothing believed yet: "reading", not "none" (OpenCode lists nothing while it loads).
    const reading = (state: ReaderState<unknown>): boolean =>
      connection.status.state === 'connected' && !state.loaded && state.failure === undefined;
    this.roots = statusRows({
      mcp: { servers: mcp.state.value, loaded: mcp.state.loaded, reading: reading(mcp.state) },
      providers: {
        list: providers.state.value,
        loaded: providers.state.loaded,
        reading: reading(providers.state),
      },
      canLogin: connection.status.state === 'connected',
      acceptsLogin: this.deps.acceptsLogin,
      language: vscode.env.language,
      t,
    });
    if (mcp.state.loaded || providers.state.loaded) {
      const line = summaryLine(mcp.state.value, providers.state.value.length);
      if (line !== this.logged) {
        this.logged = line;
        this.deps.log?.info(line);
      }
    }
    this.view.message = statusMessage(
      {
        status: connection.status,
        instance: manager.state,
        mcpFailure: mcp.state.failure,
        providersFailure: providers.state.failure,
      },
      t,
    );
    this.changed.fire();
  }
}
