// The Status Bar item (SPEC-SES-03, connection part): always shown from `onStartupFinished`, also
// in an untrusted workspace, and redrawn at once on every change of the connection state, so a
// dropped connection shows "connecting" within 1 s (SPEC-SES-03 AC-2).
import * as vscode from 'vscode';
import type { Connection } from '../api/connection';
import { statusBarView } from './statusBarText';

const t = vscode.l10n.t;

export class ConnectionStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly subscription: { dispose(): void };

  constructor(private readonly connection: Connection) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.name = 'OpenCode';
    this.subscription = connection.onDidChangeState(() => this.render());
    this.render();
    this.item.show();
  }

  dispose(): void {
    this.subscription.dispose();
    this.item.dispose();
  }

  private render(): void {
    const view = statusBarView(this.connection.status, t);
    this.item.text = view.text;
    const tooltip = new vscode.MarkdownString(view.tooltip);
    tooltip.isTrusted = { enabledCommands: view.commands };
    this.item.tooltip = tooltip;
    this.item.accessibilityInformation = { label: view.label };
    this.item.backgroundColor = view.error
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : undefined;
  }
}
