// Who works and who waits (SPEC-SES-03, -04, -05): the counts of the Status Bar item, the rows of
// its tooltip, the order and texts of the Quick Pick, and the number on the Sessions view's badge.
// All from the session store, in the session root folder (SPEC-INST-12), root and child sessions
// alike. No VS Code API here, so the unit tests check every count, order and text.
import type { Translate } from '../instance/messages';
import type { ServerStatus, SessionRecord } from '../store/model';
import type { Flag } from '../store/state';
import { type DisplayStatus, WAITING_STATUSES } from '../store/status';
import { sameFolder, shortTime, statusIcon, statusLabel } from './sessionRows';
import type { StatusSummary, SummaryLine } from './statusBarText';

/** What the overview needs of the session store (`SessionStore` has all of it). */
export interface OverviewSource {
  sessions(): SessionRecord[];
  displayStatus(id: string): DisplayStatus;
  serverStatus(id: string): ServerStatus;
  /** The sessions with an open chat editor. */
  openSessions(): string[];
  /** The client-only flags: `unattended` marks a row of the tooltip (SPEC-PERM-04). */
  hasFlag?(id: string, flag: Flag): boolean;
}

/** The most rows the tooltip lists; the rest is "and n more". */
export const TOOLTIP_ROWS = 10;

const isWaiting = (status: DisplayStatus) => WAITING_STATUSES.includes(status);

/**
 * Since when each session waits for the user. The store has no time for a request, so this is the
 * time the extension first saw the session waiting; the Quick Pick lists the oldest wait first
 * (SPEC-SES-04). Feed it on every store change that can start or end a wait.
 */
export class WaitClock {
  private readonly since = new Map<string, number>();

  update(waiting: readonly string[], now: number): void {
    const keep = new Set(waiting);
    for (const id of [...this.since.keys()]) if (!keep.has(id)) this.since.delete(id);
    for (const id of waiting) if (!this.since.has(id)) this.since.set(id, now);
  }

  /** undefined for a session that does not wait. */
  waitingSince(id: string): number | undefined {
    return this.since.get(id);
  }
}

/** The sessions of the session root folder, children with them; archived ones are not counted. */
export function scopedSessions(source: OverviewSource, root: string): SessionRecord[] {
  const all = source.sessions();
  const byId = new Map(all.map((session) => [session.id, session]));
  const top = (session: SessionRecord): SessionRecord => {
    const seen = new Set([session.id]);
    let current = session;
    while (current.parentID !== undefined) {
      const parent = byId.get(current.parentID);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      current = parent;
    }
    return current;
  };
  return all.filter((session) => {
    const owner = top(session);
    // A record without a folder is listed: the database is this workspace's own (SPEC-SES-01).
    return !owner.archived && (owner.directory === undefined || sameFolder(owner.directory, root));
  });
}

/** The sessions waiting for the user (permission, answer or review), root and child. */
export function waitingIDs(source: OverviewSource, root: string): string[] {
  return scopedSessions(source, root)
    .filter((session) => isWaiting(source.displayStatus(session.id)))
    .map((session) => session.id);
}

const flat = (text: string) => text.replace(/\s+/g, ' ');

/** "Title" of a root, "Title (agent)" of a subagent's session (its own title without an agent). */
function titles(
  sessions: readonly SessionRecord[],
  t: Translate,
): (session: SessionRecord) => string {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const titleOf = (session: SessionRecord) => flat(session.title?.trim() || t('Untitled session'));
  return (session) => {
    if (session.parentID === undefined) return titleOf(session);
    let top = session;
    const seen = new Set([session.id]);
    while (top.parentID !== undefined) {
      const parent = byId.get(top.parentID);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      top = parent;
    }
    const name = flat((session.agent ?? '').trim()) || titleOf(session);
    return `${titleOf(top)} (${name})`;
  };
}

/** The counts and the tooltip rows of the Status Bar item (SPEC-SES-03). */
export function statusSummary(source: OverviewSource, root: string, t: Translate): StatusSummary {
  const sessions = scopedSessions(source, root);
  const title = titles(sessions, t);
  const open = new Set(source.openSessions());
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const running = (id: string) => source.serverStatus(id) !== 'idle';

  // Running subagents below each session, at any depth (`runningChildren`, SPEC-SUB-04).
  const below = new Map<string, number>();
  let subagents = 0;
  for (const session of sessions) {
    if (session.parentID === undefined || !running(session.id)) continue;
    subagents++;
    const seen = new Set([session.id]);
    let parent = byId.get(session.parentID);
    while (parent && !seen.has(parent.id)) {
      seen.add(parent.id);
      below.set(parent.id, (below.get(parent.id) ?? 0) + 1);
      parent = parent.parentID === undefined ? undefined : byId.get(parent.parentID);
    }
  }

  let working = 0;
  let waiting = 0;
  const rows: { order: number; updated: number; line: SummaryLine }[] = [];
  for (const session of sessions) {
    const status = source.displayStatus(session.id);
    const waits = isWaiting(status);
    if (waits) waiting++;
    if (session.parentID === undefined && running(session.id)) working++;
    // An unattended session is listed as such, also while it is idle (SPEC-PERM-04, FR-PERM-07).
    const unattended = source.hasFlag?.(session.id, 'unattended') ?? false;
    // One row per session with an open chat editor, that is not idle (working or waiting), or that
    // runs unattended.
    if (!open.has(session.id) && !waits && status !== 'working' && !unattended) continue;
    const words = statusLabel(status, t);
    rows.push({
      order: waits ? 0 : status === 'working' ? 1 : 2,
      updated: session.time.updated,
      line: {
        title: title(session),
        statusText: unattended ? t('{0}, unattended', words) : words,
        subagents: below.get(session.id) ?? 0,
      },
    });
  }
  rows.sort((a, b) => a.order - b.order || b.updated - a.updated);
  return {
    open: open.size,
    working,
    waiting,
    subagents,
    lines: rows.slice(0, TOOLTIP_ROWS).map((row) => row.line),
    hidden: Math.max(0, rows.length - TOOLTIP_ROWS),
  };
}

/** One entry of the Quick Pick (SPEC-SES-04). */
export interface PickEntry {
  id: string;
  /** A codicon ID with the animation, as `statusIcon` has it. */
  icon: string;
  label: string;
  /** "· 4 days", a subagent (a child) with its name before the time: "· explore · 4 days". */
  description: string;
  /** The status in words. */
  detail: string;
  /** The session waits for the user: opening it focuses what waits. */
  waiting: boolean;
}

export interface PickOptions {
  root: string;
  now: number;
  language: string;
  t: Translate;
  waits: WaitClock;
}

/**
 * The sessions of the Quick Pick (SPEC-SES-04): those waiting for the user first, the longest
 * waiting first; then the working ones; then the rest. The working and the rest by last activity,
 * newest first.
 */
export function pickEntries(source: OverviewSource, options: PickOptions): PickEntry[] {
  const { root, now, language, t, waits } = options;
  const sessions = scopedSessions(source, root);
  const rank = (status: DisplayStatus) => (isWaiting(status) ? 0 : status === 'working' ? 1 : 2);
  return sessions
    .map((session) => ({ session, status: source.displayStatus(session.id) }))
    .sort(
      (a, b) =>
        rank(a.status) - rank(b.status) ||
        (rank(a.status) === 0
          ? (waits.waitingSince(a.session.id) ?? now) - (waits.waitingSince(b.session.id) ?? now)
          : 0) ||
        b.session.time.updated - a.session.time.updated ||
        a.session.id.localeCompare(b.session.id),
    )
    .map(({ session, status }) => {
      const since = shortTime(session.time.updated, now, language);
      const agent = flat((session.agent ?? '').trim());
      return {
        id: session.id,
        icon: statusIcon(status).icon,
        // A subagent's row shows its own title; its name is in the description.
        label: flat(session.title?.trim() || t('Untitled session')),
        // The dot separates it from the title, as in the Sessions view row (SPEC-SES-01).
        description:
          session.parentID !== undefined && agent !== '' ? `· ${agent} · ${since}` : `· ${since}`,
        detail: statusLabel(status, t),
        waiting: isWaiting(status),
      };
    });
}
