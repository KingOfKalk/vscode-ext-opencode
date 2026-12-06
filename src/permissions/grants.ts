// "Allow for this session" (SPEC-PERM-02, SPEC-PERM-03 rule 1, FR-PERM-01.2; #86): a session grant
// `{sessionID, action, patterns}` answers the later requests of that session `once` by itself
// (`UnattendedResponder`), with the note "Allowed for this session".
//
// A grant counts only if this VS Code made it (owner decision of 2026-12-05): the click keeps it in
// this window and in the workspace state (`persist`, like the opt-ins of unattended mode, #81), so
// a reload keeps it. Nothing another client or window wrote counts, also not a grant in a
// session's metadata: the extension neither reads nor writes `metadata["vscodeExt.grants"]`.
// A grant applies to the session that asked only, never to its children (FR-PERM-01.2).
//
// The workspace state is read back as untrusted input (an old version, a damaged file):
// - an entry is `{sessionID, action, patterns}` and nothing else; a session ID and an action are
//   plain names; a pattern a non-empty string of at most `MAX_PATTERN_LENGTH` without control or
//   format characters; 1 to `MAX_GRANT_PATTERNS` patterns. Anything else is ignored, entry by
//   entry; only the first `MAX_ENTRIES_READ` entries are read at all;
// - at most `MAX_GRANTS` actions per session, `MAX_GRANT_PATTERNS` patterns per action and
//   `MAX_GRANT_CHARACTERS` per session (an entry over them is ignored whole); at most
//   `MAX_GRANT_SESSIONS` sessions and `MAX_STORED_CHARACTERS` in all: the sessions granted to
//   longest ago lose their grants first (they ask again), never the session of a new grant;
// - the grants of a session that is deleted, or missing from OpenCode's list after a resync, go.
// Patterns are only ever given to the matcher (wildcard.ts), never run or turned into a regular
// expression; logs name session and request IDs and counts, never a pattern or a target.
//
// A shell request is covered only if its whole command is what OpenCode checked: OpenCode leaves
// parts of a command out of `resources` (a `cd`, declarations such as `export X=1;`; 2.4.1–2.4.3,
// `probes-permissions`), so the command of the tool call (command.ts) must be one resource, the
// same text, without a shell metacharacter or control character, and without a working directory
// of its own. The tool call is the one of the store's messages, or the one loaded for a request
// of a session without an open chat editor (#145, calls.ts), with the same checks; without it
// the card shows.
//
// Cost: `covers` is kept per request until the grants or the request's command change. The worst
// case of one check is resources × patterns of the action × 4000², bounded by this window's own
// caps (200 patterns, 64 Ki characters per session); the shell patterns a grant may hold
// (`isNarrowShellPattern`) are literal words and a trailing ` *`, matched in linear time.
// No VS Code API here: the unit tests drive it with a real store.
import type { Json } from '../api/json';
import type { Message, PermissionRequest, SessionRecord } from '../store/model';
import type { StoreChange } from '../store/state';
import { type CallSource, shellInputOf } from './command';
import {
  coversAll,
  hasUnsafeCharacter,
  hasWildcard,
  isNarrowShellPattern,
  MAX_PATTERN_LENGTH,
  SHELL_META,
  startsWithRunner,
} from './wildcard';

/** At most this many actions (tools) per session have a grant. */
export const MAX_GRANTS = 50;

/**
 * At most this many patterns per action, and per card: a card lists 200 patterns in full
 * (`PENDING_LIST_LENGTH`), so "Allow for this session" is offered only where it shows them all.
 */
export const MAX_GRANT_PATTERNS = 200;

/** At most this many characters in all the patterns of a session (64 Ki). */
export const MAX_GRANT_CHARACTERS = 65_536;

/** At most this many sessions have grants; a new one drops those granted to longest ago. */
export const MAX_GRANT_SESSIONS = 50;

/** At most this many pattern characters of all sessions (256 Ki). */
export const MAX_STORED_CHARACTERS = 262_144;

/** Only the first this many entries of the workspace state are read. */
export const MAX_ENTRIES_READ = 1000;

/** The action of shell commands (OpenCode's `bash` tool asks as `shell`). */
const SHELL = 'shell';

/** Actions "Allow for this session" is never offered for: leaving the workspace asks each time. */
const NEVER_GRANTED: ReadonlySet<string> = new Set(['external_directory']);

/** A grant of one session: the action and the patterns that answer its requests. */
export interface SessionGrant {
  sessionID: string;
  action: string;
  patterns: string[];
}

/** An action as OpenCode names them (`read`, `edit`, `shell`, ...). */
const ACTION = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A session ID as OpenCode makes them (`ses_…`). */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function isGrantAction(action: unknown): action is string {
  return typeof action === 'string' && ACTION.test(action);
}

/** A pattern a grant may hold. */
export function isGrantPattern(pattern: unknown): pattern is string {
  return (
    typeof pattern === 'string' &&
    pattern !== '' &&
    pattern.length <= MAX_PATTERN_LENGTH &&
    !hasUnsafeCharacter(pattern)
  );
}

const ENTRY_KEYS = ['action', 'patterns', 'sessionID'];

/** One entry of the workspace state, if it is a valid grant. */
function parseEntry(raw: unknown): SessionGrant | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== ENTRY_KEYS.length || keys.some((key, i) => key !== ENTRY_KEYS[i])) {
    return undefined;
  }
  const { sessionID, action, patterns } = record;
  if (typeof sessionID !== 'string' || !SESSION_ID.test(sessionID)) return undefined;
  if (!isGrantAction(action) || !Array.isArray(patterns)) return undefined;
  if (patterns.length === 0 || patterns.length > MAX_GRANT_PATTERNS) return undefined;
  if (!patterns.every(isGrantPattern)) return undefined;
  return { sessionID, action, patterns: [...new Set(patterns)] };
}

/**
 * Grants by action, within the caps of a session: `add` takes a grant whole or not at all, and
 * says whether it changed anything.
 */
class GrantSet {
  readonly byAction = new Map<string, string[]>();
  characters = 0;

  constructor(readonly sessionID: string) {}

  /** `full`: the grant would go over a cap; nothing is taken. */
  add(action: string, patterns: readonly string[]): 'added' | 'known' | 'full' {
    const known = this.byAction.get(action);
    if (known === undefined && this.byAction.size >= MAX_GRANTS) return 'full';
    const fresh = [...new Set(patterns)].filter((pattern) => !known?.includes(pattern));
    if (fresh.length === 0) return 'known';
    const added = fresh.reduce((sum, pattern) => sum + pattern.length, 0);
    if ((known?.length ?? 0) + fresh.length > MAX_GRANT_PATTERNS) return 'full';
    if (this.characters + added > MAX_GRANT_CHARACTERS) return 'full';
    this.byAction.set(action, [...(known ?? []), ...fresh]);
    this.characters += added;
    return 'added';
  }

  copy(): GrantSet {
    const copy = new GrantSet(this.sessionID);
    for (const [action, patterns] of this.byAction) copy.add(action, patterns);
    return copy;
  }

  get grants(): SessionGrant[] {
    return [...this.byAction].map(([action, patterns]) => ({
      sessionID: this.sessionID,
      action,
      patterns: [...patterns],
    }));
  }
}

/** All the grants, by session, the one granted to longest ago first. */
type Grants = Map<string, GrantSet>;

const charactersOf = (grants: Grants) =>
  [...grants.values()].reduce((sum, set) => sum + set.characters, 0);

/** Drops the sessions granted to longest ago, but `keep`, until the caps of all sessions hold. */
function evict(grants: Grants, keep: string | undefined): number {
  let dropped = 0;
  for (const id of [...grants.keys()]) {
    if (grants.size <= MAX_GRANT_SESSIONS && charactersOf(grants) <= MAX_STORED_CHARACTERS) break;
    if (id === keep) continue;
    grants.delete(id);
    dropped++;
  }
  return dropped;
}

/** The grants of the workspace state, valid and within the caps, the oldest first. */
function grantsOf(raw: unknown): Grants {
  const grants: Grants = new Map();
  if (!Array.isArray(raw)) return grants;
  const entries: unknown[] = raw;
  for (const entry of entries.slice(0, MAX_ENTRIES_READ)) {
    const grant = parseEntry(entry);
    if (!grant) continue;
    const set = grants.get(grant.sessionID) ?? new GrantSet(grant.sessionID);
    // An entry over a cap of its session is ignored whole.
    if (set.add(grant.action, grant.patterns) === 'added') grants.set(set.sessionID, set);
  }
  evict(grants, undefined);
  return grants;
}

/** The grants the workspace state holds, valid and within the caps (see `SessionGrants`). */
export function parseGrants(raw: unknown): SessionGrant[] {
  return [...grantsOf(raw).values()].flatMap((set) => set.grants);
}

/**
 * The patterns "Allow for this session" grants for a request: its `save` patterns, or its
 * `resources` if `save` is empty (SPEC-PERM-02). Undefined where it is not offered: no patterns,
 * a pattern no grant may hold, a resource used as a pattern that has a wildcard (it would cover
 * more than the request), more than `MAX_GRANT_PATTERNS`, a shell pattern other than an exact
 * command or literal words and a trailing ` *` (`isNarrowShellPattern`), and an
 * `external_directory` request.
 */
export function grantPatternsOf(request: PermissionRequest): string[] | undefined {
  if (!isGrantAction(request.action) || NEVER_GRANTED.has(request.action)) return undefined;
  const fromSave = request.save.length > 0;
  const patterns = [...new Set(fromSave ? request.save : request.resources)];
  if (patterns.length === 0 || patterns.length > MAX_GRANT_PATTERNS) return undefined;
  if (!patterns.every(isGrantPattern)) return undefined;
  if (!fromSave && patterns.some(hasWildcard)) return undefined;
  if (request.action === SHELL && !patterns.every(isNarrowShellPattern)) return undefined;
  return patterns;
}

/**
 * The patterns "Allow for this session" grants for the requests of a card (one session, step and
 * action, #98): those of each, each once, in order. Undefined unless every request offers it and
 * all of them fit on the card (`MAX_GRANT_PATTERNS`).
 */
export function cardGrantPatterns(requests: readonly PermissionRequest[]): string[] | undefined {
  const all = new Set<string>();
  for (const request of requests) {
    const patterns = grantPatternsOf(request);
    if (patterns === undefined) return undefined;
    for (const pattern of patterns) all.add(pattern);
    if (all.size > MAX_GRANT_PATTERNS) return undefined;
  }
  return all.size > 0 ? [...all] : undefined;
}

/**
 * Whether a shell request is all of its tool call's command: one resource, the same text as the
 * command, no shell metacharacter or control character in the command, no working directory of
 * its own, not started by a command runner (`env sh p.sh`, `startsWithRunner`). Else OpenCode
 * checked only part of what runs (a `cd`, `export X=1;`, what `env` runs).
 */
export function isWholeShellCommand(store: CallSource, request: PermissionRequest): boolean {
  const [resource] = request.resources;
  if (resource === undefined || request.resources.length !== 1) return false;
  const input = shellInputOf(store, request);
  if (!input || input.workdir !== undefined) return false;
  const { command } = input;
  if (command.length > MAX_PATTERN_LENGTH) return false;
  if (SHELL_META.test(command) || hasUnsafeCharacter(command)) return false;
  if (startsWithRunner(command)) return false;
  return command.trim() === resource.trim();
}

/** How a grant went. `refused`: not a grant (invalid, or over a cap of its session): nothing kept. */
export type GrantOutcome = { ok: true } | { ok: false; reason: 'refused' };

/** What the grants need of the session store (`SessionStore` has all of it). */
export interface GrantsStore {
  session(id: string): SessionRecord | undefined;
  messages(sessionID: string): readonly Message[];
  /** The tool call loaded for a pending shell request of a session not open here (#145). */
  loadedCall: CallSource['loadedCall'];
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

export interface GrantsDeps {
  store: GrantsStore;
  log: { debug(message: string): void; info(message: string): void; warn(message: string): void };
  /**
   * The workspace state (`opencode.permissions.sessionGrants`): what `load` gives is read as
   * untrusted; `save` gets the grants after every change, `undefined` when there are none.
   */
  persist?: { load(): unknown; save(grants: Json[] | undefined): void };
  /**
   * An edit request held for review in "per change" (SPEC-CHG-09, a later version): a grant never
   * answers it, and it offers no grant (SPEC-PERM-03 rule 1). None yet: nothing is held.
   */
  held?(request: PermissionRequest): boolean;
}

/** A coverage check of a request, kept until the grants or the request's command change. */
interface Checked {
  version: number;
  command: string | undefined;
  covered: boolean;
}

/** At most this many checks are kept; then they are all checked again. */
const MAX_CHECKED = 2000;

export class SessionGrants {
  /** The grants this VS Code made, by session, the one granted to longest ago first. */
  private readonly grants: Grants;
  /** Counts every change of the grants: a kept check of an older version is checked again. */
  private version = 0;
  private readonly checked = new Map<string, Checked>();
  private readonly listeners = new Set<(sessionID: string) => void>();
  private readonly subscription: { dispose(): void };

  constructor(private readonly deps: GrantsDeps) {
    this.grants = grantsOf(deps.persist?.load());
    this.subscription = deps.store.onDidChange((change) => this.storeChanged(change));
  }

  dispose(): void {
    this.subscription.dispose();
    this.listeners.clear();
  }

  /** Called with the session whose grants this window changed. */
  onDidChange(listener: (sessionID: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** The patterns "Allow for this session" would grant for the request, where it is offered. */
  offers(request: PermissionRequest): string[] | undefined {
    if (this.deps.held?.(request) === true) return undefined;
    return grantPatternsOf(request);
  }

  /**
   * Whether a grant of the request's own session and action covers every one of its resources
   * (SPEC-PERM-03 rule 1): never an edit held for review, never a request without resources, a
   * shell request only if it is the whole command of its tool call.
   */
  covers(request: PermissionRequest): boolean {
    if (this.deps.held?.(request) === true) return false;
    if (request.resources.length === 0) return false;
    const patterns = this.grants.get(request.sessionID)?.byAction.get(request.action);
    if (patterns === undefined || patterns.length === 0) return false;
    const shell = request.action === SHELL;
    const command = shell ? shellInputOf(this.deps.store, request)?.command : undefined;
    const kept = this.checked.get(request.id);
    if (kept?.version === this.version && kept.command === command) return kept.covered;
    // Shell patterns are checked again: only narrow ones count, whatever the workspace state holds.
    const covered = shell
      ? isWholeShellCommand(this.deps.store, request) &&
        coversAll(request.action, patterns.filter(isNarrowShellPattern), request.resources)
      : coversAll(request.action, patterns, request.resources);
    if (this.checked.size >= MAX_CHECKED) this.checked.clear();
    this.checked.set(request.id, { version: this.version, command, covered });
    return covered;
  }

  /** Whether the session has a grant of the action (the call loader, #145). */
  hasGrant(sessionID: string, action: string): boolean {
    return (this.grants.get(sessionID)?.byAction.get(action)?.length ?? 0) > 0;
  }

  /** How many actions and patterns a session has grants for: counts only, never a pattern. */
  count(sessionID: string): { actions: number; patterns: number } {
    const set = this.grants.get(sessionID);
    let patterns = 0;
    for (const list of set?.byAction.values() ?? []) patterns += list.length;
    return { actions: set?.byAction.size ?? 0, patterns };
  }

  /** How many sessions have grants. */
  get sessions(): number {
    return this.grants.size;
  }

  /** The sessions with grants, the one granted to most recently first (SPEC-PERM-09). */
  get sessionIDs(): string[] {
    return [...this.grants.keys()].reverse();
  }

  /** The grants of a session, by action in the order granted (SPEC-PERM-09): copies. */
  list(sessionID: string): SessionGrant[] {
    return this.grants.get(sessionID)?.grants ?? [];
  }

  /**
   * Revokes patterns of a session's grants (SPEC-PERM-09, #137): `removals` names an action and the
   * patterns of it to take back; an action left without patterns goes. Patterns the session does
   * not hold (revoked meanwhile, the session ended) are skipped. Says how many patterns went. The
   * next request they covered shows its card again: the kept checks are dropped. Logs name the
   * session and counts, never a pattern.
   */
  revoke(
    sessionID: string,
    removals: readonly { action: string; patterns: readonly string[] }[],
  ): number {
    const set = this.grants.get(sessionID);
    if (!set) return 0;
    const next = new GrantSet(sessionID);
    let revoked = 0;
    for (const [action, patterns] of set.byAction) {
      const gone = new Set(
        removals.filter((removal) => removal.action === action).flatMap((r) => r.patterns),
      );
      const kept = patterns.filter((pattern) => !gone.has(pattern));
      revoked += patterns.length - kept.length;
      if (kept.length > 0) next.add(action, kept);
    }
    if (revoked === 0) return 0;
    // The session keeps its place in the order of eviction: revoking is no new grant.
    if (next.byAction.size > 0) this.grants.set(sessionID, next);
    else this.grants.delete(sessionID);
    this.changed();
    this.deps.log.info(`Revoked ${String(revoked)} session grant patterns of session ${sessionID}`);
    for (const listener of [...this.listeners]) listener(sessionID);
    return revoked;
  }

  /** Whether the grant fits within the caps of the session, with what it has. */
  fits(sessionID: string, action: string, patterns: readonly string[]): boolean {
    const set = this.grants.get(sessionID)?.copy() ?? new GrantSet(sessionID);
    return set.add(action, patterns) !== 'full';
  }

  /**
   * Grants the patterns to the session's requests of `action` ("Allow for this session"): at once,
   * and kept in the workspace state. The caller has checked the request and the patterns the card
   * showed. Over the caps of all sessions, the sessions granted to longest ago lose theirs.
   */
  grant(sessionID: string, action: string, patterns: readonly string[]): GrantOutcome {
    const { log } = this.deps;
    if (
      !SESSION_ID.test(sessionID) ||
      !isGrantAction(action) ||
      NEVER_GRANTED.has(action) ||
      patterns.length === 0 ||
      !patterns.every(isGrantPattern) ||
      (action === SHELL && !patterns.every(isNarrowShellPattern))
    ) {
      return { ok: false, reason: 'refused' };
    }
    const set = this.grants.get(sessionID)?.copy() ?? new GrantSet(sessionID);
    const added = set.add(action, patterns);
    if (added === 'full') return { ok: false, reason: 'refused' };
    if (added === 'known') return { ok: true };
    // The latest grant goes last: its session is the last to be dropped.
    this.grants.delete(sessionID);
    this.grants.set(sessionID, set);
    const dropped = evict(this.grants, sessionID);
    if (dropped > 0) {
      log.info(`Dropped the session grants of ${String(dropped)} sessions (too many)`);
    }
    this.changed();
    log.debug(`Granted ${String(patterns.length)} patterns for session ${sessionID}`);
    for (const listener of [...this.listeners]) listener(sessionID);
    return { ok: true };
  }

  private storeChanged(change: StoreChange): void {
    const { store } = this.deps;
    if (!change.reset && !change.kinds.has('sessions')) return;
    // A resync: what is kept for a session missing from OpenCode's list is over. An event: a
    // session that is gone (deleted).
    const ids = change.reset ? [...this.grants.keys()] : [...change.sessionIDs];
    const gone: string[] = [];
    for (const id of ids) {
      if (this.grants.has(id) && !store.session(id)) {
        this.grants.delete(id);
        gone.push(id);
      }
    }
    if (gone.length === 0) return;
    this.deps.log.debug(`Dropped the session grants of ${String(gone.length)} sessions that ended`);
    this.changed();
    // An open list of the grants (SPEC-PERM-09) shows them no longer.
    for (const id of gone) for (const listener of [...this.listeners]) listener(id);
  }

  /** A new version for the kept checks, and the workspace state. */
  private changed(): void {
    this.version++;
    this.checked.clear();
    const all: Json[] = [...this.grants.values()].flatMap((set) =>
      set.grants.map((grant) => ({
        sessionID: grant.sessionID,
        action: grant.action,
        patterns: grant.patterns,
      })),
    );
    this.deps.persist?.save(all.length > 0 ? all : undefined);
  }
}
