import * as vscode from 'vscode';
import { COMMANDS } from './ids';
import { InstanceHost } from './instance/host';
import { versionMessage } from './version';

let host: InstanceHost | undefined;

/**
 * Registers the contributions only: no I/O, no binary check, no process (SPEC-INST-02). The
 * instance starts on first use.
 */
export function activate(context: vscode.ExtensionContext): void {
  const { version } = context.extension.packageJSON as { version: string };
  host = new InstanceHost(context);
  host.logger.info(`OpenCode extension ${version} activated; the server starts on first use`);
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.showVersion, () => {
      // Not awaited: the promise ends only when the user closes the message.
      void vscode.window.showInformationMessage(versionMessage(version));
    }),
  );
}

/** Ends the own instance (SPEC-INST-05): stdin closed, SIGTERM after 2 s, SIGKILL after 2 s more. */
export async function deactivate(): Promise<void> {
  const ending = host;
  host = undefined;
  await ending?.dispose();
}
