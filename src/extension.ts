import * as vscode from 'vscode';
import { COMMANDS } from './ids';
import { versionMessage } from './version';

export function activate(context: vscode.ExtensionContext): void {
  const { version } = context.extension.packageJSON as { version: string };
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.showVersion, () => {
      // Not awaited: the promise ends only when the user closes the message.
      void vscode.window.showInformationMessage(versionMessage(version));
    }),
  );
}
