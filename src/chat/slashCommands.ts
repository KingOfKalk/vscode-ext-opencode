// The question before one of OpenCode's commands runs for the first time in a workspace (SPEC-CHAT-08,
// #170, owner decision of 2026-12-06): a command's template can run shell commands (`` !`cmd` ``)
// while OpenCode renders it, without a permission request, even under `shell: ask` or `deny` (probe
// P4), and `GET /api/command` does not say whether a command is OpenCode's own or one of the
// project, the configuration or a plugin (a project's `review.md` replaces the built-in `review`).
// So every one of OpenCode's commands is asked for once per workspace; the extension's own (`/new`,
// `/compact`, `/models`, `/agents`) never reach OpenCode and run without it.
import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { notifyText } from '../ui/safeText';
import { AllowedCommands, type AllowedPersistence } from './slash';

const t = vscode.l10n.t;

/** The modal shows at most this many characters of a command's name; the rest is cut with "…". */
export const SHOWN_NAME_LENGTH = 100;

/** A SHA-256 of a text, in hex. */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The check of `SlashCommands.confirm`: true at once for a command allowed before in this
 * workspace; else a modal warning, and Run allows it from now on. A no (Cancel, Escape) runs
 * nothing and is not kept. The name is text from outside: escaped and cut in the modal.
 */
export function commandConfirmer(persist: AllowedPersistence): (name: string) => Promise<boolean> {
  const allowed = new AllowedCommands(persist, sha256);
  return async (name) => {
    if (allowed.allowed(name)) return true;
    const run = t('Run');
    const answer = await vscode.window.showWarningMessage(
      t('Run the command /{0}?', notifyText(name, SHOWN_NAME_LENGTH)),
      {
        modal: true,
        detail: t(
          'Custom commands can run shell commands without asking: OpenCode runs the shell commands of a command while it prepares the message, without a permission request, even when shell commands are set to ask or deny. OpenCode does not say whether a command is its own or one of this project, its configuration or a plugin. Run it only if you trust where it comes from. You are asked once per command in this workspace.',
        ),
      },
      run,
    );
    if (answer !== run) return false;
    allowed.allow(name);
    return true;
  };
}
