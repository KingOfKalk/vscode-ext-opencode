// The Status Bar item (SPEC-SES-03): always shown from `onStartupFinished`, also in an untrusted
// workspace. A change of the connection state redraws it at once, so a dropped connection shows
// "connecting" within 1 s (SPEC-SES-03 AC-2); a change of the sessions redraws it at most every
// 250 ms (SPEC-API-10). A click runs the Quick Pick of sessions (SPEC-SES-04).
import * as vscode from 'vscode';
import type { Connection } from '../api/connection';
import { COMMANDS } from '../ids';
import type { SessionStore } from '../store/store';
import { type OverviewSource, statusSummary } from './sessionOverview';
import { statusBarView } from './statusBarText';
import { Throttle } from './throttle';

const t = vscode.l10n.t;

export interface StatusBarDeps {
  connection: Pick<Connection, 'status' | 'onDidChangeState'>;
  store: Pick<SessionStore, 'onDidChange'> & OverviewSource;
  /** The session root folder (SPEC-INST-12). */
  rootFolder(): string;
}

export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly throttle: Throttle;
  private readonly subscriptions: { dispose(): void }[];

  constructor(private readonly deps: StatusBarDeps) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.name = 'OpenCode';
    this.item.command = COMMANDS.sessionQuickPick;
    this.throttle = new Throttle(() => this.render());
    this.subscriptions = [
      this.throttle,
      deps.connection.onDidChangeState(() => this.throttle.flush()),
      deps.store.onDidChange((change) => {
        // Messages, inbox and catalog changes do not show in the item.
        const shown = ['sessions', 'status', 'permissions', 'forms', 'flags'] as const;
        if (change.reset || shown.some((kind) => change.kinds.has(kind))) this.throttle.trigger();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.throttle.trigger()),
    ];
    this.render();
    this.item.show();
  }

  /** Something the item shows changed without a store change, e.g. a chat editor opened or closed. */
  refresh(): void {
    this.throttle.trigger();
  }

  dispose(): void {
    for (const subscription of this.subscriptions.splice(0)) subscription.dispose();
    this.item.dispose();
  }

  private render(): void {
    const { connection, store } = this.deps;
    const view = statusBarView(
      connection.status,
      t,
      statusSummary(store, this.deps.rootFolder(), t),
      vscode.env.language,
    );
    this.item.text = view.text;
    const tooltip = new vscode.MarkdownString(view.tooltip);
    tooltip.isTrusted = { enabledCommands: view.commands };
    this.item.tooltip = tooltip;
    this.item.accessibilityInformation = { label: view.label };
    this.item.backgroundColor = view.error
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : view.warning
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
  }
}
