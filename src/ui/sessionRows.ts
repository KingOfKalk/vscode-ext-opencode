// The rows of the Sessions view (SPEC-SES-01): which sessions, in which order, and the label,
// description, icon, Markdown tooltip and accessible label of each. No VS Code API here, so the
// unit tests check the order, the texts in English and German and every status.
import type { Translate } from '../instance/messages';
import type { SessionRecord } from '../store/model';
import type { Flag } from '../store/state';
import { type DisplayStatus, WAITING_STATUSES } from '../store/status';
import { escapeMarkdown } from './statusBarText';

/** What the rows need of the session store (`SessionStore` has all of it). */
export interface RowSource {
  rootSessions(): SessionRecord[];
  displayStatus(id: string): DisplayStatus;
  hasFlag(id: string, flag: Flag): boolean;
}

export interface SessionRow {
  id: string;
  label: string;
  /** The dot that separates it from the title, and the short time: "· 4 days" (SPEC-SES-01). */
  description: string;
  status: DisplayStatus;
  /** The status in words, localized. */
  statusText: string;
  /** A codicon ID, with its animation (`sync~spin`). */
  icon: string;
  /** A theme colour ID for the icon. */
  color: string | undefined;
  /** Markdown, every outside text escaped. */
  tooltip: string;
  /** `accessibilityInformation.label`: title, status in words and time (SPEC-SES-01 AC-2). */
  accessibleLabel: string;
}

/** The status icons of SPEC-SES-01. */
const ICONS: Record<DisplayStatus, { icon: string; color?: string }> = {
  idle: { icon: 'circle-outline' },
  working: { icon: 'sync~spin', color: 'charts.blue' },
  'waiting-permission': { icon: 'shield', color: 'list.warningForeground' },
  'waiting-answer': { icon: 'question', color: 'list.warningForeground' },
  'waiting-review': { icon: 'diff', color: 'list.warningForeground' },
  done: { icon: 'check', color: 'testing.iconPassed' },
  cancelled: { icon: 'circle-slash' },
  interrupted: { icon: 'debug-disconnect', color: 'charts.orange' },
  error: { icon: 'error', color: 'testing.iconFailed' },
};

export function statusIcon(status: DisplayStatus): { icon: string; color: string | undefined } {
  const { icon, color } = ICONS[status];
  return { icon, color };
}

/** The status in words: the accessible alternative of the icon (SPEC-PLAT-03). */
export function statusLabel(status: DisplayStatus, t: Translate): string {
  switch (status) {
    case 'idle':
      return t('Idle');
    case 'working':
      return t('Working');
    case 'waiting-permission':
      return t('Waiting for permission');
    case 'waiting-answer':
      return t('Waiting for an answer');
    case 'waiting-review':
      return t('Waiting for review');
    case 'done':
      return t('Done');
    case 'cancelled':
      return t('Cancelled');
    case 'interrupted':
      return t('Interrupted');
    case 'error':
      return t('Error');
  }
}

/** A locale `Intl` knows; English if the tag is not one. */
function locale(language: string): string {
  try {
    return new Intl.DateTimeFormat(language).resolvedOptions().locale;
  } catch {
    return 'en';
  }
}

type Unit = 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year';

/**
 * The time since `then` in its largest full unit: under a minute "now" (a time in the future,
 * clock skew, too), then minutes, hours, days (under 7), weeks (under 30 days), months of 30 days
 * (at most 11) and years of 365 days.
 */
function elapsed(then: number, now: number): { value: number; unit: Unit } {
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return { value: 0, unit: 'second' };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { value: minutes, unit: 'minute' };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { value: hours, unit: 'hour' };
  const days = Math.floor(hours / 24);
  if (days < 7) return { value: days, unit: 'day' };
  if (days < 30) return { value: Math.floor(days / 7), unit: 'week' };
  if (days < 365) return { value: Math.min(11, Math.floor(days / 30)), unit: 'month' };
  return { value: Math.floor(days / 365), unit: 'year' };
}

/**
 * "4 days ago", "vor 4 Tagen" (SPEC-SES-01): the full words, by `Intl` with VS Code's display
 * language (SPEC-PLAT-01). For the tooltip and the accessible label; the row shows
 * {@link shortTime}.
 */
export function relativeTime(then: number, now: number, language: string): string {
  const { value, unit } = elapsed(then, now);
  return new Intl.RelativeTimeFormat(locale(language), { numeric: 'auto', style: 'long' }).format(
    -value,
    unit,
  );
}

/**
 * "now", "5 min", "16 hr", "4 days", "1 wk", "3 mths", "1 yr" (SPEC-SES-01): short, without "ago",
 * like the Timeline. The unit words are those of `Intl` with VS Code's display language
 * (SPEC-PLAT-01), so "16 Std." and "4 Tg." in German.
 */
export function shortTime(then: number, now: number, language: string): string {
  const tag = locale(language);
  const { value, unit } = elapsed(then, now);
  // `RelativeTimeFormat` has the localized "now", `NumberFormat` the short units.
  if (value === 0) {
    return new Intl.RelativeTimeFormat(tag, { numeric: 'auto', style: 'short' }).format(0, unit);
  }
  return new Intl.NumberFormat(tag, { style: 'unit', unit, unitDisplay: 'short' }).format(value);
}

/** The absolute time of the tooltip. */
export function absoluteTime(time: number, language: string): string {
  return new Intl.DateTimeFormat(locale(language), {
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(time);
}

const normalize = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '');

/** Whether two folder paths are the same folder; drive letters compare without case. */
export function sameFolder(a: string, b: string): boolean {
  const [x, y] = [normalize(a), normalize(b)];
  return /^[a-z]:/i.test(x) && /^[a-z]:/i.test(y) ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Working and waiting sessions first, then all others by last activity, newest first
 * (SPEC-SES-01 AC-1). Within the first group the order is by last activity too.
 */
export function sortSessions(
  sessions: readonly SessionRecord[],
  statusOf: (id: string) => DisplayStatus,
): SessionRecord[] {
  const active = (id: string) => {
    const status = statusOf(id);
    return status === 'working' || WAITING_STATUSES.includes(status);
  };
  return [...sessions].sort(
    (a, b) =>
      Number(active(b.id)) - Number(active(a.id)) ||
      b.time.updated - a.time.updated ||
      a.id.localeCompare(b.id),
  );
}

export interface RowOptions {
  /** The session root folder (SPEC-INST-12): only its sessions are listed. */
  root: string;
  now: number;
  /** `vscode.env.language`. */
  language: string;
  t: Translate;
}

export function sessionRows(source: RowSource, options: RowOptions): SessionRow[] {
  const { root, now, language, t } = options;
  const sessions = source
    .rootSessions()
    // A record without a folder is listed: the database is this workspace's own.
    .filter(
      (session) =>
        !session.archived &&
        (session.directory === undefined || sameFolder(session.directory, root)),
    );
  return sortSessions(sessions, (id) => source.displayStatus(id)).map((session) => {
    const status = source.displayStatus(session.id);
    // An empty title (a rename to nothing) is none: the row would have no label.
    const title = session.title?.trim() ? session.title : t('Untitled session');
    const words = statusLabel(status, t);
    const since = relativeTime(session.time.updated, now, language);
    const short = shortTime(session.time.updated, now, language);
    const lines = [`**${escapeMarkdown(title)}**`, escapeMarkdown(t('Status: {0}', words))];
    // SPEC-INST-07: why, next to the row's inline action Continue.
    if (status === 'interrupted')
      lines.push(escapeMarkdown(t('Interrupted when OpenCode stopped.')));
    lines.push(
      escapeMarkdown(
        t('Last activity: {0} ({1})', since, absoluteTime(session.time.updated, language)),
      ),
    );
    if (session.model) {
      lines.push(
        escapeMarkdown(t('Model: {0}', `${session.model.providerID}/${session.model.id}`)),
      );
    }
    if (session.agent !== undefined) lines.push(escapeMarkdown(t('Agent: {0}', session.agent)));
    if (session.directory !== undefined) {
      lines.push(escapeMarkdown(t('Folder: {0}', session.directory)));
    }
    // SPEC-PERM-04, FR-PERM-07: an unattended session is marked in the tooltip, before the time
    // (a tree description shows no codicon) and in the accessible label. The description starts
    // with the dot that separates it from the title: "Title · Unattended · 4 days".
    const unattended = source.hasFlag(session.id, 'unattended');
    if (unattended) lines.push(escapeMarkdown(t('Runs unattended')));
    return {
      id: session.id,
      label: title,
      description: unattended ? `· ${t('Unattended')} · ${short}` : `· ${short}`,
      status,
      statusText: words,
      ...statusIcon(status),
      tooltip: lines.join('\n\n'),
      accessibleLabel: unattended
        ? t('{0}, {1}, runs unattended, last activity {2}', title, words, since)
        : t('{0}, {1}, last activity {2}', title, words, since),
    };
  });
}
