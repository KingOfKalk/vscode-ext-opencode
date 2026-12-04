// The dev commands of the extension host (SPEC-DIST-06), registered in the dev build only
// (`if (__DEV__)` in src/extension.ts). Their IDs and titles come from src/dev/manifest.json, which
// scripts/package.mjs also writes into the dev package.json.
import * as vscode from 'vscode';
import type { Logger } from '../log/logger';
import type { SessionStore } from '../store/store';
import manifest from './manifest.json';
import { DEV_MESSAGE_TYPE, type DevMessage } from './messages';
import { ProtocolLog } from './protocolLog';
import { dumpStore } from './storeDump';

/** What the commands need of the chat editors. */
export interface DevChats {
  /** Posts `message` to the active chat editor; false if none is active. */
  postToActive(message: object): boolean;
}

export interface DevDeps {
  store: SessionStore;
  chats: DevChats;
  protocolLog: ProtocolLog;
}

/** The protocol log, writing into the OpenCode log. */
export function createProtocolLog(logger: Logger): ProtocolLog {
  return new ProtocolLog((line) => logger.info(line));
}

/** The ID of a dev command by its name (`dumpStore`): prefix and name, as in the manifest. */
function command(name: string): string {
  const id = `${manifest.commandPrefix}${name}`;
  if (!manifest.commands.some((candidate) => candidate.command === id)) {
    throw new Error(`${id} is not in src/dev/manifest.json`);
  }
  return id;
}

export function registerDevCommands(deps: DevDeps): vscode.Disposable[] {
  const toActive = (message: DevMessage) => {
    if (!deps.chats.postToActive(message)) {
      void vscode.window.showInformationMessage(
        'OpenCode Dev: open a chat editor and focus it first.',
      );
    }
  };
  return [
    vscode.commands.registerCommand(command('showElementIds'), () =>
      toActive({ type: DEV_MESSAGE_TYPE, action: 'showElementIds' }),
    ),
    vscode.commands.registerCommand(command('toggleLoudPalette'), () =>
      toActive({ type: DEV_MESSAGE_TYPE, action: 'toggleLoudPalette' }),
    ),
    vscode.commands.registerCommand(command('logProtocol'), () => {
      const on = deps.protocolLog.toggle();
      void vscode.window.showInformationMessage(
        on
          ? 'OpenCode Dev: protocol logging is on (message types, IDs and sizes, in the OpenCode log).'
          : 'OpenCode Dev: protocol logging is off.',
      );
    }),
    vscode.commands.registerCommand(command('dumpStore'), async () => {
      const document = await vscode.workspace.openTextDocument({
        language: 'json',
        content: `${JSON.stringify(dumpStore(deps.store), undefined, 2)}\n`,
      });
      await vscode.window.showTextDocument(document, { preview: false });
    }),
    { dispose: () => deps.protocolLog.dispose() },
  ];
}
