// The rows of the Sessions view (SPEC-SES-01): which sessions, in which order, and the label,
// description, icon, Markdown tooltip and accessible label of each, and the tree of subagent
// sessions below them (SPEC-SUB-01). No VS Code API here, so the unit tests check the order, the
// texts in English and German and every status.
import type { Translate } from '../instance/messages';
import type { SessionRecord } from '../store/model';
import type { Flag } from '../store/state';
import { type DisplayStatus, WAITING_STATUSES } from '../store/status';
import { escapeMarkdown } from './statusBarText';

/** What the rows need of the session store (`SessionStore` has all of it). */
export interface RowSource {
  /** Every session, root and child. */
  sessions(): SessionRecord[];
  displayStatus(id: string): DisplayStatus;
  hasFlag(id: string, flag: Flag): boolean;
}

export interface SessionRow {
  id: string;
  /** A main session, or a subagent's (child) session below another row (SPEC-SUB-01). */
  kind: 'root' | 'child';
  /** The row above this one; `undefined` for a root row. */
  parentID: string | undefined;
  /** The rows directly below it: the tree item is collapsible if there are any. */
  childCount: number;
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

/**
 * The `Intl` formatters, made once per locale and style: making one costs more than formatting
 * with it, and a refresh of the Sessions view formats every row (20,000 of them: SPEC-SES-01).
 */
const formatters = new Map<string, unknown>();
function cached<T>(key: string, make: () => T): T {
  let found = formatters.get(key) as T | undefined;
  if (found === undefined) {
    found = make();
    formatters.set(key, found);
  }
  return found;
}

/** A locale `Intl` knows; English if the tag is not one. */
function locale(language: string): string {
  return cached(`locale:${language}`, () => {
    try {
      return new Intl.DateTimeFormat(language).resolvedOptions().locale;
    } catch {
      return 'en';
    }
  });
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
  const tag = locale(language);
  return cached(
    `relative:${tag}`,
    () => new Intl.RelativeTimeFormat(tag, { numeric: 'auto', style: 'long' }),
  ).format(-value, unit);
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
    return cached(
      `now:${tag}`,
      () => new Intl.RelativeTimeFormat(tag, { numeric: 'auto', style: 'short' }),
    ).format(0, unit);
  }
  return cached(
    `unit:${tag}:${unit}`,
    () => new Intl.NumberFormat(tag, { style: 'unit', unit, unitDisplay: 'short' }),
  ).format(value);
}

/** The absolute time of the tooltip. */
export function absoluteTime(time: number, language: string): string {
  const tag = locale(language);
  return cached(
    `date:${tag}`,
    () => new Intl.DateTimeFormat(tag, { dateStyle: 'long', timeStyle: 'short' }),
  ).format(time);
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

/**
 * The longest label, tooltip title and accessible title of a row, a main session's or a subagent's,
 * in characters: a title from outside (the TUI, the API) may be longer than a rename allows.
 */
export const MAX_ROW_TITLE = 200;

const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

/** `text` cut at `max` characters with an ellipsis (by code point, so no pair is split). */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${[...text.slice(0, max * 2)].slice(0, max - 1).join('')}…`;
}

/**
 * The tree of the Sessions view (SPEC-SES-01, SPEC-SUB-01), read once from the store: the rows
 * are a snapshot, so a session that appears, changes or goes while VS Code asks for children shows
 * in the next refresh and never as half a tree.
 */
export interface SessionTree {
  /** The main sessions' rows, in the order of the view (SPEC-SES-01 AC-1). */
  readonly roots: readonly SessionRow[];
  /** The rows below a row, by start time; none for an unknown ID or a row without children. */
  children(id: string): readonly SessionRow[];
  /** The row above a row; `undefined` for a root row and an unknown ID. */
  parent(id: string): SessionRow | undefined;
  /** A row at any depth. */
  row(id: string): SessionRow | undefined;
  /** The subagents' rows that wait for the user (permission, answer or review). */
  readonly waitingChildren: readonly SessionRow[];
}

export function sessionTree(source: RowSource, options: RowOptions): SessionTree {
  const { root, now, language, t } = options;
  const all = source.sessions();
  const byId = new Map(all.map((session) => [session.id, session]));

  // The parent of a session is its `parentID` if the store knows it. A session whose parent is
  // unknown is a root row; so is the one that closes a cycle (OpenCode makes none).
  const parent = new Map<string, string>();
  const top = new Map<string, SessionRecord>();
  for (const start of all) {
    if (top.has(start.id)) continue;
    const path: SessionRecord[] = [];
    const onPath = new Set<string>();
    let current: SessionRecord | undefined = start;
    let found = start;
    while (current) {
      const known = top.get(current.id);
      if (known) {
        found = known;
        break;
      }
      if (onPath.has(current.id)) {
        parent.delete(current.id);
        found = current;
        break;
      }
      onPath.add(current.id);
      path.push(current);
      const above: SessionRecord | undefined =
        current.parentID === undefined ? undefined : byId.get(current.parentID);
      if (!above) {
        found = current;
        break;
      }
      parent.set(current.id, above.id);
      current = above;
    }
    for (const member of path) top.set(member.id, found);
  }

  // A tree is in the folder and not archived by its top session, like the counts (SPEC-SES-03).
  const inFolder = new Map<string, boolean>();
  const listed = (session: SessionRecord): boolean => {
    const owner = top.get(session.id) ?? session;
    // A record without a folder is listed: the database is this workspace's own.
    if (owner.archived) return false;
    if (owner.directory === undefined) return true;
    let same = inFolder.get(owner.directory);
    if (same === undefined) {
      same = sameFolder(owner.directory, root);
      inFolder.set(owner.directory, same);
    }
    return same;
  };
  const shown = all.filter(listed);
  const statuses = new Map(shown.map((session) => [session.id, source.displayStatus(session.id)]));
  const statusOf = (id: string): DisplayStatus => statuses.get(id) ?? 'idle';

  const below = new Map<string, SessionRecord[]>();
  const rootRecords: SessionRecord[] = [];
  for (const session of shown) {
    const above = parent.get(session.id);
    if (above === undefined) {
      rootRecords.push(session);
    } else {
      const list = below.get(above);
      if (list) list.push(session);
      else below.set(above, [session]);
    }
  }

  const make = (session: SessionRecord): SessionRow => {
    const status = statusOf(session.id);
    const child = parent.has(session.id);
    const words = statusLabel(status, t);
    const since = relativeTime(session.time.updated, now, language);
    const short = shortTime(session.time.updated, now, language);
    const agent = clip(flat(session.agent ?? ''), MAX_ROW_TITLE);
    // An empty title (a rename to nothing) is none: the row would have no label. A subagent's
    // row says which agent it is instead. Every title is one line of at most MAX_ROW_TITLE.
    const titled = session.title?.trim() ? session.title : undefined;
    const title = child
      ? titled !== undefined
        ? clip(flat(titled), MAX_ROW_TITLE)
        : agent !== ''
          ? t('Subagent {0}', agent)
          : t('Subagent')
      : titled !== undefined
        ? clip(flat(titled), MAX_ROW_TITLE)
        : t('Untitled session');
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
    // A subagent's agent name is the one the description shows: one short line.
    if (session.agent !== undefined) {
      lines.push(escapeMarkdown(t('Agent: {0}', child ? agent : session.agent)));
    }
    if (session.directory !== undefined) {
      lines.push(escapeMarkdown(t('Folder: {0}', session.directory)));
    }
    // SPEC-PERM-04, FR-PERM-07: an unattended session is marked in the tooltip, before the time
    // (a tree description shows no codicon) and in the accessible label. The description starts
    // with the dot that separates it from the title: "Title · Unattended · 4 days". A subagent's
    // row names its agent first, as the Quick Pick does (SPEC-SES-04): "Title · explore · 4 days".
    const unattended = source.hasFlag(session.id, 'unattended');
    if (unattended) lines.push(escapeMarkdown(t('Runs unattended')));
    const parts = [
      ...(child && agent !== '' ? [agent] : []),
      ...(unattended ? [t('Unattended')] : []),
      short,
    ];
    return {
      id: session.id,
      kind: child ? 'child' : 'root',
      parentID: parent.get(session.id),
      childCount: below.get(session.id)?.length ?? 0,
      label: title,
      description: `· ${parts.join(' · ')}`,
      status,
      statusText: words,
      ...statusIcon(status),
      tooltip: lines.join('\n\n'),
      accessibleLabel: unattended
        ? t('{0}, {1}, runs unattended, last activity {2}', title, words, since)
        : t('{0}, {1}, last activity {2}', title, words, since),
    };
  };
  const rows = new Map<string, SessionRow>();
  const rowOf = (session: SessionRecord): SessionRow => {
    const row = make(session);
    rows.set(row.id, row);
    return row;
  };

  const roots = sortSessions(rootRecords, statusOf).map(rowOf);
  const childRows = new Map<string, SessionRow[]>();
  const waitingChildren: SessionRow[] = [];
  for (const [above, records] of below) {
    records.sort((a, b) => a.time.created - b.time.created || a.id.localeCompare(b.id));
    const list = records.map(rowOf);
    childRows.set(above, list);
    for (const row of list) if (WAITING_STATUSES.includes(row.status)) waitingChildren.push(row);
  }

  return {
    roots,
    children: (id) => childRows.get(id) ?? [],
    parent: (id) => {
      const above = parent.get(id);
      return above === undefined ? undefined : rows.get(above);
    },
    row: (id) => rows.get(id),
    waitingChildren,
  };
}

/** The rows of the main sessions only (the Quick Pick lists of the Sessions view commands). */
export function sessionRows(source: RowSource, options: RowOptions): SessionRow[] {
  return [...sessionTree(source, options).roots];
}
