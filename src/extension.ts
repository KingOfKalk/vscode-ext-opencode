import * as vscode from 'vscode';
import { ChatEditors } from './chat/editors';
import { COMMANDS } from './ids';
import { InstanceHost } from './instance/host';
import { registerSessionCommands } from './sessions/commands';
import { SessionsView } from './ui/sessionsView';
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
  const sessions = new SessionsView({
    store: host.store,
    connection: host.connection,
    manager: host.manager,
    providers: host.providers,
    rootFolder: () => host?.rootFolder() ?? '',
    start: () => host?.startForView(),
  });
  // Registers the session opener and the serializer of restored chat editors (SPEC-CHAT-01).
  const chats = new ChatEditors({
    extensionUri: context.extensionUri,
    store: host.store,
    connection: host.connection,
    logger: host.logger,
    openers: host.openers,
    start: () => host?.startForView(),
  });
  context.subscriptions.push(
    sessions,
    chats,
    ...registerSessionCommands({
      connection: host.connection,
      openers: host.openers,
      logger: host.logger,
      rootFolder: () => host?.rootFolder() ?? '',
      ensureInstance: () => host?.ensureInstance() ?? Promise.resolve(undefined),
      rows: () => sessions.rows,
      openGuide: (section) => host?.openGuide(section) ?? Promise.resolve(),
    }),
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
