// The Sessions view (SPEC-SES-01): a tree of the root sessions of the session root folder, drawn
// from the session store and refreshed at most every 250 ms (SPEC-API-10). It also starts the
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
import { type SessionRow, sessionRows } from './sessionRows';
import {
  folderInUse,
  treeMessage,
  viewDescription,
  type WelcomeState,
  welcomeState,
} from './sessionsWelcome';
import { Throttle } from './throttle';

const t = vscode.l10n.t;

/** Relative times ("5 min. ago") move on while nothing else changes. */
const TIME_REFRESH_MS = 60_000;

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

export class SessionsView implements vscode.TreeDataProvider<SessionRow>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly view: vscode.TreeView<SessionRow>;
  private readonly throttle: Throttle;
  private readonly disposables: { dispose(): void }[] = [];
  private current: SessionRow[] = [];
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
        }
        refresh();
      }),
    );
    this.setClock(this.view.visible);
    this.update();
    this.startIfVisible();
  }

  /** The rows as drawn now, for the Quick Pick of `opencode.session.open`. */
  get rows(): readonly SessionRow[] {
    return this.current;
  }

  /** The selected row, for F2 and Delete in the view (SPEC-SES-02). */
  get selectedID(): string | undefined {
    return this.view.selection[0]?.id;
  }

  getChildren(): SessionRow[] {
    return this.current;
  }

  /** Every row is a root session; `TreeView.reveal` needs the parent (child sessions: SPEC-SUB-02). */
  getParent(): undefined {
    return undefined;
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
   * item's command, so no chat editor opens or activates again. A subagent selects the row of its
   * root session. Hidden view: the last session waits for it to show. A session that is not in the
   * tree yet waits for the next refresh.
   */
  reveal(sessionID: string): void {
    this.want(sessionID);
  }

  getTreeItem(row: SessionRow): vscode.TreeItem {
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
    item.id = row.id;
    item.description = row.description;
    item.iconPath = new vscode.ThemeIcon(
      row.icon,
      row.color === undefined ? undefined : new vscode.ThemeColor(row.color),
    );
    item.tooltip = new vscode.MarkdownString(row.tooltip);
    item.accessibilityInformation = { label: row.accessibleLabel };
    // An interrupted row offers Continue as an inline action (SPEC-INST-07, package.json menus).
    item.contextValue = row.status === 'interrupted' ? 'session.interrupted' : 'session';
    // A click runs it (Enter too, unless the own keybinding takes it over, package.json); `click`
    // keeps the focus in the list, except on a double click (SPEC-SES-01, commands.ts).
    item.command = {
      command: COMMANDS.sessionOpen,
      title: t('Open Session'),
      arguments: [{ id: row.id, click: true }],
    };
    return item;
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
    // Only root rows exist: a subagent selects its root (the last of its ancestry).
    const rootID = this.deps.store.ancestry(this.pending).at(-1) ?? this.pending;
    const row = this.current.find((candidate) => candidate.id === rootID);
    if (!row) return;
    this.pending = undefined;
    if (this.view.selection.some((selected) => selected.id === rootID)) return;
    // A failed reveal (the tree changed meanwhile) leaves the selection as it is.
    void Promise.resolve(
      this.view.reveal(row, { select: true, focus: false, expand: false }),
    ).catch(() => undefined);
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
    this.current = sessionRows(store, {
      root: this.deps.rootFolder(),
      now: Date.now(),
      language: vscode.env.language,
      t,
    });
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
  }
}
