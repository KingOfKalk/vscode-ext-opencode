// The list of saved approvals and session grants, and their removal (SPEC-PERM-09, FR-PERM-13;
// #173, #137). approvalsCommand.ts shows it in a Quick Pick; this module holds what can be decided
// without VS Code: which saved approvals count, what an entry shows, what a removal covers and the
// removal itself. No VS Code API here: the unit tests drive it with fakes.
//
// Saved approvals come from OpenCode (`GET /api/permission/saved?projectID=…`) and are read as
// untrusted input: an entry counts only with a plain ID, the project asked for, a plain action and
// a non-empty resource; only the first `MAX_SAVED` are read. There is no bulk delete: each goes by
// its own `DELETE /api/permission/saved/{id}`, at most `REMOVE_CONCURRENCY` at a time, and only
// the IDs the user saw are removed. OpenCode answers 204 also for an ID another client removed
// meanwhile (2.4.1–2.4.3, `saved-approvals`), so any other answer, a 404 too (a route that is not
// there, a proxy), is a failure.
//
// Every text from outside (patterns, titles) shows with its hidden characters as escapes, as on the
// permission card (`\n`, `\u{202E}`), with the codicon syntax `$(name)` escaped, and cut after
// `DISPLAY_LENGTH` characters of the escaped text, with a note of what is not shown. Logs name IDs
// and counts, never a pattern.
import { OpenCodeError } from '../api/errors';
import { isRecord, type Json, num, str } from '../api/json';
import type { Translate } from '../instance/messages';
import { plural } from '../plural';
import { pickText as safePickText, safeType } from '../ui/safeText';
import { isGrantAction, type SessionGrant } from './grants';
import { EDIT_ACTION, ruleMatches } from './editRules';
import { isBroad } from './wildcard';

/** Only the first this many saved approvals of a project are read and listed. */
export const MAX_SAVED = 10_000;

/** At most this many `DELETE`s are on their way at a time. */
export const REMOVE_CONCURRENCY = 4;

/**
 * A pattern or title shows at most this many characters (UTF-16 units, escapes included), then
 * "…".
 */
export const DISPLAY_LENGTH = 500;

/** A saved approval of OpenCode (`PermissionSaved.Info`), as far as the list needs it. */
export interface SavedApproval {
  id: string;
  action: string;
  resource: string;
  /** `time.created`, ms since the epoch; unknown if OpenCode gave none or no valid date. */
  created?: number;
}

/**
 * A saved approval or project ID as OpenCode makes them (`psv_…`, a hash): a path or a log line is
 * built from no other.
 */
export const PLAIN_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** How much of an action a list shows (an action of a saved edit approval may be any text). */
const ACTION_DISPLAY_LENGTH = 64;

/**
 * Whether a saved approval of `action` allows edit calls (SPEC-PERM-06, #360): its action matches
 * `edit` as OpenCode's wildcard does (`ruleMatches`: `edit`, `*`, `e*`, a trailing ` *` optional,
 * so `edit *` and `* *` too, at any length), under either case reading, since the server's case
 * rule is not known (over-mark, never under-mark). Only the display is cut
 * (`ACTION_DISPLAY_LENGTH`).
 */
export function allowsEdits(action: string): boolean {
  return ruleMatches(action, EDIT_ACTION) || ruleMatches(action, EDIT_ACTION, { ignoreCase: true });
}

/**
 * The saved approvals of `projectID` in the response, newest first. An entry of another project, a
 * second entry of an ID, and an entry without a plain ID, a plain action (`isGrantAction`) or a
 * resource are ignored (`ignored`); `unread` counts the entries after the first `MAX_SAVED`. With
 * `edits` only those that allow edits count (`allowsEdits`, any action matching `edit`); the
 * others are ignored (#360).
 */
export function parseSaved(
  raw: readonly Json[],
  projectID: string,
  options: { edits?: boolean } = {},
): { approvals: SavedApproval[]; ignored: number; unread: number } {
  const approvals: SavedApproval[] = [];
  const seen = new Set<string>();
  let ignored = 0;
  for (const entry of raw.slice(0, MAX_SAVED)) {
    const id = str(entry.id);
    const resource = str(entry.resource);
    const action = entry.action;
    if (
      id === undefined ||
      !PLAIN_ID.test(id) ||
      seen.has(id) ||
      str(entry.projectID) !== projectID ||
      typeof action !== 'string' ||
      (options.edits === true ? !allowsEdits(action) : !isGrantAction(action)) ||
      resource === undefined ||
      resource === ''
    ) {
      ignored++;
      continue;
    }
    seen.add(id);
    const created = validTime(isRecord(entry.time) ? num(entry.time.created) : undefined);
    approvals.push({
      id,
      action,
      resource,
      ...(created === undefined ? {} : { created }),
    });
  }
  approvals.sort(
    (a, b) =>
      (b.created ?? -Infinity) - (a.created ?? -Infinity) ||
      compare(a.action, b.action) ||
      compare(a.resource, b.resource) ||
      compare(a.id, b.id),
  );
  return { approvals, ignored, unread: Math.max(0, raw.length - MAX_SAVED) };
}

/** The latest a `Date` takes: a time beyond it would show as "Invalid Date". */
const MAX_TIME = 8.64e15;

function validTime(ms: number | undefined): number | undefined {
  return ms !== undefined && Number.isFinite(ms) && Math.abs(ms) <= MAX_TIME ? ms : undefined;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** One entry of the list: a saved approval of the project, or a pattern of a session's grant. */
export type Listed =
  | { kind: 'saved'; key: string; id: string; action: string; pattern: string; created?: number }
  | { kind: 'grant'; key: string; sessionID: string; action: string; pattern: string };

/** The entries of saved approvals. */
export function savedEntries(approvals: readonly SavedApproval[]): Listed[] {
  return approvals.map((approval) => ({
    kind: 'saved',
    key: `saved ${approval.id}`,
    id: approval.id,
    action: approval.action,
    pattern: approval.resource,
    ...(approval.created === undefined ? {} : { created: approval.created }),
  }));
}

/** The entries of a session's grants, one per pattern, by action in the order granted. */
export function grantEntries(grants: readonly SessionGrant[]): Listed[] {
  return grants.flatMap((grant) =>
    grant.patterns.map((pattern): Listed => ({
      kind: 'grant',
      // The parts of a key: no NUL in a session ID, an action or a pattern (grants.ts).
      key: `grant\u0000${grant.sessionID}\u0000${grant.action}\u0000${pattern}`,
      sessionID: grant.sessionID,
      action: grant.action,
      pattern,
    })),
  );
}

/** `pickText` of ui/safeText.ts, at most `DISPLAY_LENGTH` characters by default. */
export function pickText(text: string, max = DISPLAY_LENGTH): { text: string; cut: number } {
  return safePickText(text, max);
}

/** What an entry of the Quick Pick shows. */
export interface EntryText {
  label: string;
  description: string;
  detail?: string;
}

/**
 * The texts of an entry: the pattern (with a warning icon if it covers every request of its
 * action, `isBroad`), the action, and a detail with the time it was saved, the warning in words and
 * how much of a long pattern is not shown.
 */
export function entryText(
  entry: Listed,
  t: Translate,
  time: (ms: number) => string,
  /** The display language (`env.language`), for the plural forms; English if not given. */
  language = 'en',
): EntryText {
  const pattern = pickText(entry.pattern);
  const broad = isBroad(entry.pattern);
  // A saved edit approval's action may be any text (`allowsEdits`): escaped and cut to its length.
  const action = pickText(entry.action, ACTION_DISPLAY_LENGTH).text;
  const notes = [
    entry.kind === 'saved' && entry.created !== undefined
      ? t('Saved {0}', time(entry.created))
      : '',
    broad ? t('Allows every {0} request', action) : '',
    pattern.cut > 0
      ? plural(
          pattern.cut,
          {
            one: t('{0} more character is not shown', pattern.cut),
            other: t('{0} more characters are not shown', pattern.cut),
          },
          language,
        )
      : '',
  ].filter((note) => note !== '');
  return {
    label: broad ? `$(warning) ${pattern.text}` : pattern.text,
    description: action,
    ...(notes.length > 0 ? { detail: notes.join(' · ') } : {}),
  };
}

/** What a removal covers: saved approval IDs, and the grant patterns per session and action. */
export interface Removal {
  saved: string[];
  grants: Map<string, { action: string; patterns: string[] }[]>;
  /** The number of grant patterns. */
  grantCount: number;
}

/** The removal of the entries, each once. */
export function removalOf(entries: readonly Listed[]): Removal {
  const saved = new Set<string>();
  const grants = new Map<string, Map<string, Set<string>>>();
  for (const entry of entries) {
    if (entry.kind === 'saved') {
      saved.add(entry.id);
      continue;
    }
    const byAction = grants.get(entry.sessionID) ?? new Map<string, Set<string>>();
    grants.set(entry.sessionID, byAction);
    const patterns = byAction.get(entry.action) ?? new Set<string>();
    byAction.set(entry.action, patterns);
    patterns.add(entry.pattern);
  }
  let grantCount = 0;
  const bySession = new Map<string, { action: string; patterns: string[] }[]>();
  for (const [sessionID, byAction] of grants) {
    bySession.set(
      sessionID,
      [...byAction].map(([action, patterns]) => {
        grantCount += patterns.size;
        return { action, patterns: [...patterns] };
      }),
    );
  }
  return { saved: [...saved], grants: bySession, grantCount };
}

/** "3 saved approvals", "1 session grant", or both: what a confirmation names. */
export function removalPhrase(removal: Removal, t: Translate, language = 'en'): string {
  const saved = removal.saved.length;
  const grants = removal.grantCount;
  const savedText = plural(
    saved,
    { one: t('{0} saved approval', saved), other: t('{0} saved approvals', saved) },
    language,
  );
  const grantText = plural(
    grants,
    { one: t('{0} session grant', grants), other: t('{0} session grants', grants) },
    language,
  );
  if (saved > 0 && grants > 0) return t('{0} and {1}', savedText, grantText);
  return saved > 0 ? savedText : grantText;
}

/** How a removal of saved approvals went: the IDs removed, failed and not tried (Cancel). */
export interface RemoveOutcome {
  removed: string[];
  failed: { id: string; type: string }[];
  cancelled: string[];
}

export interface RemoveOptions {
  /** One `DELETE`; throws on a failure (an `OpenCodeError`). */
  remove(id: string): Promise<void>;
  /** Cancel: no further `DELETE` starts; those on their way end. */
  cancelled(): boolean;
  /** Called after each one ended, with how many have. */
  progress?(done: number): void;
  concurrency?: number;
}

/**
 * Removes the saved approvals one `DELETE` each, at most `REMOVE_CONCURRENCY` at a time, in the
 * order given. A failure does not stop the others; a 404 is one too: OpenCode answers 204 for an ID
 * that is gone, so a 404 comes from elsewhere (a missing route, a proxy).
 * After Cancel the ones not started are `cancelled`; the ones on their way end first, so the
 * outcome says what OpenCode did.
 */
export async function removeSaved(
  ids: readonly string[],
  options: RemoveOptions,
): Promise<RemoveOutcome> {
  const outcome: RemoveOutcome = { removed: [], failed: [], cancelled: [] };
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (next < ids.length) {
      if (options.cancelled()) return;
      const id = ids[next++] as string;
      try {
        await options.remove(id);
        outcome.removed.push(id);
      } catch (error) {
        outcome.failed.push({ id, type: errorTypeOf(error) });
      }
      options.progress?.(++done);
    }
  };
  const workers = Math.max(1, Math.min(options.concurrency ?? REMOVE_CONCURRENCY, ids.length));
  await Promise.all(Array.from({ length: workers }, worker));
  outcome.cancelled = ids.slice(next);
  return outcome;
}

/** The type of an error, plain (`safeType`): it goes into logs. */
export function errorTypeOf(error: unknown): string {
  if (error instanceof OpenCodeError) return safeType(error.type);
  return error instanceof Error ? safeType(error.name) : 'Error';
}

/**
 * What the user is told after a removal: "5 removed.", "3 removed, 2 failed.", or with Cancel
 * "3 removed, 0 failed, 27 not removed (cancelled)." Grant patterns always count as removed.
 */
export function outcomeText(outcome: RemoveOutcome, grantsRevoked: number, t: Translate): string {
  const removed = outcome.removed.length + grantsRevoked;
  const failed = outcome.failed.length;
  const cancelled = outcome.cancelled.length;
  if (cancelled > 0) {
    return t('{0} removed, {1} failed, {2} not removed (cancelled).', removed, failed, cancelled);
  }
  return failed > 0 ? t('{0} removed, {1} failed.', removed, failed) : t('{0} removed.', removed);
}
