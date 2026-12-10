// The texts of the Status Bar item (SPEC-SES-03): text, Markdown tooltip and the accessibility
// label per connection state and, when connected, the session counts, in English and German
// through `t` (SPEC-PLAT-01). No VS Code API here, so the unit tests check every state.
import type { ConnectionStatus } from '../api/connection';
import { BUILTIN_COMMANDS, COMMANDS } from '../ids';
import {
  failureMessage,
  manageTrustLabel,
  type Translate,
  untrustedMessage,
} from '../instance/messages';
import { plural } from '../plural';

/** The product icon in front of the text: the "OC" glyph of `contributes.icons` (`media/opencode.woff`, SPEC-SES-03). */
export const ICON = '$(opencode-icon)';

/** Spacing in a Status Bar item can only come from spaces: three after the icon and between the groups, one between a group's icon and its number. */
const GAP = '   ';

/** One row of the tooltip's table (SPEC-SES-03, FR-UI-11). */
export interface SummaryLine {
  title: string;
  /** The display status in words. */
  statusText: string;
  /** Running subagents of the session. */
  subagents: number;
}

/** The session counts of the item (SPEC-SES-03); `sessionOverview.ts` builds it from the store. */
export interface StatusSummary {
  /** Sessions with an open chat editor. */
  open: number;
  /** Root sessions that work. */
  working: number;
  /** Sessions waiting for the user: permission, answer or review. */
  waiting: number;
  /** Running subagents. */
  subagents: number;
  lines: SummaryLine[];
  /** Rows the tooltip leaves out. */
  hidden: number;
}

export interface StatusBarView {
  text: string;
  /** Markdown; its links run the commands named in `commands`. */
  tooltip: string;
  /** `accessibilityInformation.label`: the state in words (SPEC-SES-03). */
  label: string;
  /** `statusBarItem.errorBackground`: a real error only; restricted mode is the user's choice, not a failure. */
  error: boolean;
  /** `statusBarItem.warningBackground`: connected, and someone waits for the user. */
  warning: boolean;
  /** The commands the tooltip may run. */
  commands: string[];
}

/** Text that comes from outside (a failure message, a path) must not be read as Markdown. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>~&]/g, '\\$&');
}

/** The counts in words for screen readers: "3 open, 1 working, 2 are waiting for you, 1 subagent running". */
function countsLabel(summary: StatusSummary, t: Translate, language: string): string {
  const parts = [t('{0} open', summary.open)];
  if (summary.working > 0) parts.push(t('{0} working', summary.working));
  if (summary.waiting > 0) {
    const count = summary.waiting;
    parts.push(
      plural(
        count,
        { one: t('{0} is waiting for you', count), other: t('{0} are waiting for you', count) },
        language,
      ),
    );
  }
  if (summary.subagents > 0) {
    const count = summary.subagents;
    parts.push(
      plural(
        count,
        { one: t('{0} subagent running', count), other: t('{0} subagents running', count) },
        language,
      ),
    );
  }
  return parts.join(', ');
}

/** `$(window) 3   $(sync) 1   $(bell) 2   $(organization) 1`: zero counts are hidden but the open count. */
function countsText(summary: StatusSummary): string {
  const parts = [`$(window) ${String(summary.open)}`];
  if (summary.working > 0) parts.push(`$(sync) ${String(summary.working)}`);
  if (summary.waiting > 0) parts.push(`$(bell) ${String(summary.waiting)}`);
  if (summary.subagents > 0) parts.push(`$(organization) ${String(summary.subagents)}`);
  return parts.join(GAP);
}

/** A table cell: outside text must not break the row or become Markdown. */
const cell = (text: string) => escapeMarkdown(text.replace(/\s+/g, ' '));

/** The Markdown table of the tooltip, one row per session (FR-UI-11); empty without rows. */
function summaryTable(summary: StatusSummary, t: Translate): string[] {
  if (summary.lines.length === 0) return [];
  const table = [
    `| ${escapeMarkdown(t('Session'))} | ${escapeMarkdown(t('Status'))} | ${escapeMarkdown(t('Subagents'))} |`,
    '| --- | --- | --- |',
    ...summary.lines.map(
      (line) => `| ${cell(line.title)} | ${cell(line.statusText)} | ${String(line.subagents)} |`,
    ),
  ].join('\n');
  return summary.hidden > 0 ? [table, escapeMarkdown(t('and {0} more', summary.hidden))] : [table];
}

export function statusBarView(
  status: ConnectionStatus,
  t: Translate,
  summary?: StatusSummary,
  /** The display language (`env.language`), for the plural forms; English if not given. */
  language = 'en',
): StatusBarView {
  const { state, reason } = status;
  // Counts only while connected: without a connection they would be stale.
  const counts = state === 'connected' ? summary : undefined;
  const untrusted = state === 'error' && reason?.kind === 'untrusted';
  const stateLabel =
    state === 'connected'
      ? t('OpenCode connected')
      : state === 'connecting'
        ? t('OpenCode connecting')
        : state === 'disconnected'
          ? t('OpenCode disconnected')
          : untrusted
            ? t('OpenCode in restricted mode')
            : t('OpenCode error');
  const label = counts ? `${stateLabel}, ${countsLabel(counts, t, language)}` : stateLabel;
  const text =
    state === 'connected'
      ? counts
        ? `${ICON}${GAP}${countsText(counts)}`
        : ICON
      : `${ICON}${GAP}${
          state === 'connecting'
            ? t('connecting')
            : state === 'disconnected'
              ? t('disconnected')
              : untrusted
                ? t('restricted')
                : t('error')
        }`;

  // Screen readers get the label of the item from `label`; the tooltip's bold first line names the state.
  const lines = [`**${escapeMarkdown(stateLabel)}**`];
  if (counts) lines.push(...summaryTable(counts, t));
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
    warning: counts !== undefined && counts.waiting > 0,
    commands,
  };
}
