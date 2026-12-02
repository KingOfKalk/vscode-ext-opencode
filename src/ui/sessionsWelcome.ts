// Which welcome content the Sessions view shows, and the notices above the rows (SPEC-SES-01,
// SPEC-INST-01 AC-1, SPEC-INST-10, SPEC-INST-12, SPEC-CFG-09). The view sets the result as the
// context key `opencode.sessions.welcome`; the `viewsWelcome` entries of package.json test it. No
// VS Code API here, so the unit tests check every state.
import type { ProviderState } from '../api/providers';
import type { ConnectionStatus } from '../api/connection';
import type { InstanceState } from '../instance/manager';
import { failureActions, failureMessage, type Translate } from '../instance/messages';

/**
 * - `untrusted`: restricted mode, nothing starts (SPEC-INST-10 AC-1).
 * - `notFound`, `tooOld`: the binary is missing or too old; the three fix actions (SPEC-INST-01 AC-1).
 * - `unusable`: the binary check failed for another reason (an unsafe path, `--version` timed out,
 *   failed or printed no version); the same three fix actions, and the reason above the list.
 * - `disconnected`: no usable server (stopped, crashed, did not start, lost); Retry.
 * - `connecting`: starting or connecting, or the first provider check is on its way.
 * - `noProvider`: connected, but no model of a provider that is set up (SPEC-CFG-09).
 * - `empty`: all well, no session yet; "Start a session".
 * - `none`: there are rows, no welcome content.
 */
export const WELCOME_STATES = [
  'untrusted',
  'notFound',
  'tooOld',
  'unusable',
  'disconnected',
  'connecting',
  'noProvider',
  'empty',
  'none',
] as const;

export type WelcomeState = (typeof WELCOME_STATES)[number];

export interface WelcomeInput {
  status: ConnectionStatus;
  /** The instance manager's state: `idle` means the view has not started it yet. */
  instance: InstanceState;
  provider: ProviderState;
  /** How many rows the tree has. */
  rows: number;
}

export function welcomeState({ status, instance, provider, rows }: WelcomeInput): WelcomeState {
  switch (status.state) {
    case 'error':
      if (status.reason?.kind === 'untrusted') return 'untrusted';
      if (status.reason?.kind === 'failed') {
        const { failure } = status.reason;
        if (failure.kind === 'notFound') return 'notFound';
        if (failure.kind === 'tooOld') return 'tooOld';
        // The other binary problems offer the same fix actions as the two above.
        return failureActions(failure)[0] === 'installGuide' ? 'unusable' : 'disconnected';
      }
      return 'disconnected';
    // Idle: the view starts the instance as soon as it is visible (SPEC-INST-02 AC-2).
    case 'disconnected':
      return instance === 'idle' ? 'connecting' : 'disconnected';
    case 'connecting':
      return 'connecting';
    case 'connected':
      if (provider === 'none') return 'noProvider';
      if (rows > 0) return 'none';
      return provider === 'checking' ? 'connecting' : 'empty';
  }
}

export interface MessageInput extends WelcomeInput {
  /** Whether the workspace has a folder (SPEC-INST-12). */
  hasFolder: boolean;
}

/**
 * The notices above the rows, as plain text: why the server is not usable (the reason is only
 * known at run time, the welcome content is static), that no provider is set up while sessions
 * exist (the welcome content shows only for an empty view), and that no folder is open
 * (SPEC-INST-12 AC-1).
 */
export function treeMessage(input: MessageInput, t: Translate): string | undefined {
  const lines: string[] = [];
  const { status } = input;
  if (status.state === 'error' && status.reason?.kind === 'failed') {
    lines.push(failureMessage(status.reason.failure, t, false));
  }
  if (status.state === 'connected' && input.provider === 'none' && input.rows > 0) {
    lines.push(t('No model provider is set up in OpenCode.'));
  }
  if (!input.hasFolder) {
    lines.push(t('No folder is open: sessions are not tied to a project.'));
  }
  return lines.length === 0 ? undefined : lines.join('\n');
}

/** A workspace folder as the view needs it. */
export interface WorkspaceFolderInfo {
  name: string;
  /** `uri.scheme`: `file` for a folder on disk. */
  scheme: string;
}

/**
 * The folder the instance runs in and new sessions go to (SPEC-INST-12): the first folder, as
 * `sessionRoot` takes it, if it is on disk; undefined otherwise (the home directory is used).
 */
export function folderInUse(
  folders: readonly WorkspaceFolderInfo[] | undefined,
): WorkspaceFolderInfo | undefined {
  const first = folders?.[0];
  return first?.scheme === 'file' ? first : undefined;
}

/**
 * The folder in use as the view's description, in multi-root workspaces only (SPEC-INST-12). It
 * names the same folder `folderInUse` and the notice "no folder is open" go by.
 */
export function viewDescription(
  folders: readonly WorkspaceFolderInfo[] | undefined,
): string | undefined {
  return (folders?.length ?? 0) > 1 ? folderInUse(folders)?.name : undefined;
}
