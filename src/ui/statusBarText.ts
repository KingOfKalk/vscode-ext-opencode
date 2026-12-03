// The texts of the Status Bar item (SPEC-SES-03, connection part): text, Markdown tooltip and the
// accessibility label per connection state, in English and German through `t` (SPEC-PLAT-01). No
// VS Code API here, so the unit tests check every state. Session counts follow in v0.3.0.
import type { ConnectionStatus } from '../api/connection';
import { BUILTIN_COMMANDS, COMMANDS } from '../ids';
import {
  failureMessage,
  manageTrustLabel,
  type Translate,
  untrustedMessage,
} from '../instance/messages';

/** The codicon in front of the text; the product icon `opencode-icon` of SPEC-SES-03 comes with the icon assets. */
export const ICON = '$(hubot)';

export interface StatusBarView {
  text: string;
  /** Markdown; its links run the commands named in `commands`. */
  tooltip: string;
  /** `accessibilityInformation.label`: the state in words (SPEC-SES-03). */
  label: string;
  /** `statusBarItem.errorBackground`: a real error only; restricted mode is the user's choice, not a failure. */
  error: boolean;
  /** The commands the tooltip may run. */
  commands: string[];
}

/** Text that comes from outside (a failure message, a path) must not be read as Markdown. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>~&]/g, '\\$&');
}

export function statusBarView(status: ConnectionStatus, t: Translate): StatusBarView {
  const { state, reason } = status;
  const untrusted = state === 'error' && reason?.kind === 'untrusted';
  const label =
    state === 'connected'
      ? t('OpenCode connected')
      : state === 'connecting'
        ? t('OpenCode connecting')
        : state === 'disconnected'
          ? t('OpenCode disconnected')
          : untrusted
            ? t('OpenCode in restricted mode')
            : t('OpenCode error');
  const text =
    state === 'connected'
      ? ICON
      : `${ICON} ${
          state === 'connecting'
            ? t('connecting')
            : state === 'disconnected'
              ? t('disconnected')
              : untrusted
                ? t('OpenCode: restricted')
                : t('error')
        }`;

  const lines = [`**${escapeMarkdown(label)}**`];
  const commands: string[] = [];
  if (state === 'error') {
    lines.push(
      escapeMarkdown(
        reason?.kind === 'failed' ? failureMessage(reason.failure, t, false) : untrustedMessage(t),
      ),
    );
  }
  if (status.version !== undefined) {
    lines.push(escapeMarkdown(t('OpenCode version: {0}', status.version)));
  }
  if (untrusted) {
    commands.push(BUILTIN_COMMANDS.manageTrust);
    lines.push(`[${escapeMarkdown(manageTrustLabel(t))}](command:${BUILTIN_COMMANDS.manageTrust})`);
  } else if (state === 'disconnected' || (state === 'error' && reason?.kind === 'failed')) {
    commands.push(COMMANDS.retry);
    lines.push(`[${escapeMarkdown(t('Retry'))}](command:${COMMANDS.retry})`);
  }
  return {
    text,
    tooltip: lines.join('\n\n'),
    label,
    error: state === 'error' && !untrusted,
    commands,
  };
}
