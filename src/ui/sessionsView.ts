// The Sessions view (SPEC-SES-01): a tree of the main sessions of the session root folder with
// their subagents' sessions below them (SPEC-SUB-01), drawn from the session store and refreshed at
// most every 250 ms (SPEC-API-10). It also starts the
// instance when it becomes visible (SPEC-INST-02 AC-2) and decides, through the context key
// `opencode.sessions.welcome`, which welcome content of package.json shows (SPEC-INST-01 AC-1,
// SPEC-INST-10, SPEC-CFG-09). The decisions live in sessionRows.ts and sessionsWelcome.ts.
import * as vscode from 'vscode';
import type { Connection } from '../api/connection';
import type { ProviderCheck } from '../api/providers';
import { CONTEXT, COMMANDS, VIEWS } from '../ids';
import type { InstanceManager } from '../instance/manager';
import { plural } from '../plural';
import type { SessionStore } from '../store/store';
import { waitingIDs } from './sessionOverview';
import { type SessionRow, type SessionTree, sessionTree } from './sessionRows';
import {
  folderInUse,
  treeMessage,
  viewDescription,
  type WelcomeState,
  welcomeState,
} from './sessionsWelcome';
import { Throttle } from './throttle';

const t = vscode.l10n.t;

/** Relative times ("5 min") move on while nothing else changes. */
const TIME_REFRESH_MS = 60_000;

/**
 * At most this many main sessions are expanded in one refresh when subagents wait for the user
 * (decision 7); the others follow with the next refresh, so a flood of waits never floods the view.
 */
const MAX_EXPANDS_PER_REFRESH = 20;

const NO_TREE: SessionTree = {
  roots: [],
  children: () => [],
  parent: () => undefined,
  row: () => undefined,
  waitingChildren: [],
};

export interface SessionsViewDeps {
  store: SessionStore;
  connection: Connection;
  manager: Pick<InstanceManager, 'state' | 'onDidChangeState'>;
  providers: ProviderCheck;
  /** The session root folder (SPEC-INST-12). */
  rootFolder(): string;
  /** The first use of the instance: starts it unless it runs (SPEC-INST-02). */
  start(): void;
}

/** What the view needs of the chat editors to follow the active one (ChatEditors has both). */
export interface ActiveChat {
  readonly activeSessionID: string | undefined;
  onDidChangeActiveSession(listener: (sessionID: string | undefined) => void): {
    dispose(): void;
  };
}

/**
 * The tree item of a row of the Sessions view: label, description, icon, tooltip, the accessible
 * label "<title>, <status>, last activity <time>" (SPEC-SES-01 AC-2, SPEC-PLAT-03), the menus it
 * gets and the command of a click.
 */
export function sessionItem(row: SessionRow): vscode.TreeItem {
  // Main sessions start collapsed (decision 7); the ID is the session's, so the state the user
  // gave a row survives a refresh.
  const item = new vscode.TreeItem(
    row.label,
    row.childCount > 0
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None,
  );
  item.id = row.id;
  item.description = row.description;
  item.iconPath = new vscode.ThemeIcon(
    row.icon,
    row.color === undefined ? undefined : new vscode.ThemeColor(row.color),
  );
  item.tooltip = new vscode.MarkdownString(row.tooltip);
  item.accessibilityInformation = { label: row.accessibleLabel };
  // The menus go by it (package.json): a subagent's row offers Open and Rename only (decision 8);
  // an interrupted main session offers Continue as an inline action (SPEC-INST-07).
  item.contextValue =
    row.kind === 'child'
      ? 'session.child'
      : row.status === 'interrupted'
        ? 'session.root.interrupted'
        : 'session.root';
  // A click runs it (Enter too, unless the own keybinding takes it over, package.json); `click`
  // keeps the focus in the list, except on a double click (SPEC-SES-01, commands.ts).
  item.command = {
    command: COMMANDS.sessionOpen,
    title: t('Open Session'),
    arguments: [{ id: row.id, click: true }],
  };
  return item;
}

export class SessionsView implements vscode.TreeDataProvider<SessionRow>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly view: vscode.TreeView<SessionRow>;
  private readonly throttle: Throttle;
  private readonly disposables: { dispose(): void }[] = [];
  /** The main sessions' rows: the top level of the tree and the Quick Pick lists. */
  private current: SessionRow[] = [];
  /** The tree of the latest refresh, every row at any depth. */
  private tree: SessionTree = NO_TREE;
  /**
   * The waiting subagents whose way has been expanded (decision 7): one wait expands once, so a
   * row the user collapsed again stays collapsed until another subagent starts to wait.
   */
  private readonly expandedFor = new Set<string>();
  /** The value of the context key `opencode.sessions.selectedChild` now, so it is set on change. */
  private selectedChild = false;
  private welcome: WelcomeState | undefined;
  private clock: ReturnType<typeof setInterval> | undefined;
  /**
   * The session to select: the last active one or the one just chosen from a list. It waits while
   * the view is hidden or its row is not in the tree yet, and is dropped once it is selected, so
   * later refreshes never take back a selection the user made.
   */
  private pending: string | undefined;
  /** The number on the badge now (SPEC-SES-05), so an unchanged one is not set again. */
  private badge = 0;

  constructor(private readonly deps: SessionsViewDeps) {
    this.throttle = new Throttle(() => this.update());
    this.view = vscode.window.createTreeView(VIEWS.sessions, { treeDataProvider: this });
    const refresh = () => this.throttle.trigger();
    this.disposables.push(
      this.changed,
      this.view,
      this.throttle,
      deps.store.onDidChange((change) => {
        // Messages, inbox and catalog changes do not show in a row.
        const shown = ['sessions', 'status', 'permissions', 'forms', 'flags'] as const;
        if (change.reset || shown.some((kind) => change.kinds.has(kind))) refresh();
      }),
      deps.connection.onDidChangeState(refresh),
      deps.providers.onDidChange(refresh),
      // The folder in use, its description and the notice about it follow the workspace folders.
      vscode.workspace.onDidChangeWorkspaceFolders(refresh),
      deps.manager.onDidChangeState(({ state }) => {
        // Trust granted (SPEC-INST-10 AC-2): back to idle, and the visible view starts it again.
        if (state === 'idle') this.startIfVisible();
        refresh();
      }),
      this.view.onDidChangeVisibility(({ visible }) => {
        this.setClock(visible);
        if (visible) {
          this.startIfVisible();
          // Like the Explorer shows the active file when it appears (SPEC-SES-01).
          this.selectPending();
          this.expandWaiting();
        }
        refresh();
      }),
      // Delete does not apply to a subagent's row (decision 8): the keybinding checks the key.
      this.view.onDidChangeSelection(() => this.syncSelection()),
    );
    this.setClock(this.view.visible);
    this.update();
    this.startIfVisible();
  }

  /**
   * The main sessions' rows as drawn now, for the Quick Pick of `opencode.session.open`. A
   * subagent's row is chosen in the tree, or in the Status Bar list (SPEC-SES-04).
   */
  get rows(): readonly SessionRow[] {
    return this.current;
  }

  /** The selected row, for F2 and Delete in the view (SPEC-SES-02). */
  get selectedID(): string | undefined {
    return this.view.selection[0]?.id;
  }

  /** The top level, or the subagents below a row, from the tree of the latest refresh. */
  getChildren(row?: SessionRow): SessionRow[] {
    return row === undefined ? this.current : [...this.tree.children(row.id)];
  }

  /** The row above a subagent's row; `TreeView.reveal` walks it to expand the way (SPEC-SUB-01). */
  getParent(row: SessionRow): SessionRow | undefined {
    return this.tree.parent(row.id);
  }

  /**
   * The Sessions view follows the active chat editor (SPEC-SES-01): its session is selected, like
   * the Explorer follows the active file. Focus stays in the editor. No chat editor active: the
   * selection stays. Dispose the result to stop following.
   */
  follow(chat: ActiveChat): { dispose(): void } {
    const subscription = chat.onDidChangeActiveSession((sessionID) => this.want(sessionID));
    this.want(chat.activeSessionID);
    return subscription;
  }

  /**
   * Selects the row of a session without focus and without scrolling more than needed (SPEC-SES-01).
   * A session chosen from the Status Bar list or by `opencode.session.open` calls this after its
   * chat editor opened: the active chat editor may not have changed, so `follow` would not fire,
   * and a selection made elsewhere in the list would stay. A reveal with `select` does not run the
   * item's command, so no chat editor opens or activates again. A subagent selects its own row and
   * the way to it opens (SPEC-SES-01). Hidden view: the last session waits for it to show. A
   * session that is not in the tree yet waits for the next refresh.
   */
  reveal(sessionID: string): void {
    this.want(sessionID);
  }

  getTreeItem(row: SessionRow): vscode.TreeItem {
    return sessionItem(row);
  }

  dispose(): void {
    this.setClock(false);
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
  }

  /** What to select next; `undefined` (no chat editor active) leaves the selection and drops what waited. */
  private want(sessionID: string | undefined): void {
    this.pending = sessionID;
    this.selectPending();
  }

  /** Selects `pending` if the view is visible and its row exists; else it keeps waiting. */
  private selectPending(): void {
    if (this.pending === undefined || !this.view.visible) return;
    // A subagent selects its own row; the reveal expands the rows above it (getParent).
    const row = this.tree.row(this.pending);
    if (!row) return;
    this.pending = undefined;
    if (this.view.selection.some((selected) => selected.id === row.id)) return;
    // A failed reveal (the tree changed meanwhile) leaves the selection as it is.
    void Promise.resolve(
      this.view.reveal(row, { select: true, focus: false, expand: false }),
    ).catch(() => undefined);
  }

  /**
   * Decision 7: a main session expands by itself while one of its subagents waits for the user.
   * Once per wait, and only while the view is visible (a reveal would show a hidden one): a row
   * the user collapsed again stays collapsed. Waits that ended are forgotten, so the next one of
   * the same subagent expands again.
   */
  private expandWaiting(): void {
    const waiting = this.tree.waitingChildren;
    const ids = new Set(waiting.map((row) => row.id));
    for (const id of this.expandedFor) if (!ids.has(id)) this.expandedFor.delete(id);
    if (!this.view.visible) return;
    const parents = new Map<string, SessionRow>();
    let more = false;
    for (const row of waiting) {
      if (this.expandedFor.has(row.id)) continue;
      const above = this.tree.parent(row.id);
      if (above === undefined) continue;
      if (!parents.has(above.id) && parents.size >= MAX_EXPANDS_PER_REFRESH) {
        more = true;
        continue;
      }
      this.expandedFor.add(row.id);
      parents.set(above.id, above);
    }
    for (const above of parents.values()) {
      void Promise.resolve(
        this.view.reveal(above, { select: false, focus: false, expand: true }),
      ).catch(() => undefined);
    }
    // The rest follows with the next refresh, not a minute later.
    if (more) this.throttle.trigger();
  }

  /** The context key that tells the keybinding of Delete the selected row is a subagent's. */
  private syncSelection(): void {
    const child = this.view.selection.some((row) => row.kind === 'child');
    if (child === this.selectedChild) return;
    this.selectedChild = child;
    void vscode.commands.executeCommand('setContext', CONTEXT.sessionsSelectedChild, child);
  }

  private startIfVisible(): void {
    if (this.view.visible) this.deps.start();
  }

  private setClock(on: boolean): void {
    clearInterval(this.clock);
    this.clock = on ? setInterval(() => this.throttle.trigger(), TIME_REFRESH_MS) : undefined;
  }

  /**
   * SPEC-SES-05: the Activity Bar badge counts the sessions, root and child, that wait for the
   * user (permission, answer or review); none removes it.
   */
  private updateBadge(): void {
    // Like the Status Bar counts, only while connected: without a connection they would be stale.
    const count =
      this.deps.connection.status.state === 'connected'
        ? waitingIDs(this.deps.store, this.deps.rootFolder()).length
        : 0;
    if (count === this.badge) return;
    this.badge = count;
    this.view.badge =
      count === 0
        ? undefined
        : {
            value: count,
            tooltip: plural(
              count,
              {
                one: t('{0} session waiting for you', count),
                other: t('{0} sessions waiting for you', count),
              },
              vscode.env.language,
            ),
          };
  }

  /** Reads the store and redraws: rows, the notices, the description and the welcome content. */
  private update(): void {
    const { store, connection, manager, providers } = this.deps;
    this.tree = sessionTree(store, {
      root: this.deps.rootFolder(),
      now: Date.now(),
      language: vscode.env.language,
      t,
    });
    this.current = [...this.tree.roots];
    const folders = vscode.workspace.workspaceFolders?.map((folder) => ({
      name: folder.name,
      scheme: folder.uri.scheme,
    }));
    const input = {
      status: connection.status,
      instance: manager.state,
      provider: providers.state,
      rows: this.current.length,
    };
    const welcome = welcomeState(input);
    if (welcome !== this.welcome) {
      this.welcome = welcome;
      void vscode.commands.executeCommand('setContext', CONTEXT.sessionsWelcome, welcome);
    }
    this.view.message = treeMessage({ ...input, hasFolder: folderInUse(folders) !== undefined }, t);
    this.view.description = viewDescription(folders);
    this.updateBadge();
    this.changed.fire();
    this.selectPending();
    this.expandWaiting();
    this.syncSelection();
  }
}
