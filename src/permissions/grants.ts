// "Allow for this session" (SPEC-PERM-02, SPEC-PERM-03 rule 1, FR-PERM-01.2; #86): a session grant
// `{sessionID, action, patterns}` answers the later requests of that session `once` by itself
// (`UnattendedResponder`), with the note "Allowed for this session".
//
// Where grants live: `Session.metadata["vscodeExt.grants"]`, a list of `{sessionID, action,
// patterns}`, so a reload keeps them (overview §3.3), and in this window's memory from the click
// on, so the requests that wait meanwhile are answered before OpenCode has the write (and still if
// the write fails, until the window reloads). A `PATCH` replaces the whole metadata object, so the
// write goes through the `MetadataWriter` of the approval modes: read, modify, write of the whole
// object, one write per session at a time, every other key kept (`vscodeExt.modes`, other
// clients' keys; SPEC-CHG-11).
//
// Metadata is untrusted input (another window, another client or a direct `PATCH` can write it):
// - an entry counts only for the session whose metadata holds it AND names it as `sessionID`:
//   OpenCode copies a parent's metadata into its children and into a fork (OS-1), and those
//   copies name the parent, so a child never has its parent's grants (FR-PERM-01.2);
// - an entry is `{sessionID, action, patterns}` and nothing else; an action is a plain name; a
//   pattern a non-empty string of at most `MAX_PATTERN_LENGTH` without control or format
//   characters; 1 to `MAX_GRANT_PATTERNS` patterns. Anything else is ignored, entry by entry;
// - at most `MAX_GRANTS` actions per session, `MAX_GRANT_PATTERNS` patterns per action and
//   `MAX_GRANT_CHARACTERS` in all: what comes after is ignored; only the first
//   `MAX_ENTRIES_READ` entries are read at all;
// - patterns are only ever given to the matcher (wildcard.ts), never run or turned into a regular
//   expression; logs name session and request IDs and counts, never an action's pattern or target.
// A write keeps the valid entries of the session and drops the rest of the key (copies of the
// parent's, malformed ones). The extension never clears grants: they end with their session.
// No VS Code API here: the unit tests drive it with a real store and a fake client.
import { field, isRecord, type Json } from '../api/json';
import type { PermissionRequest, SessionRecord } from '../store/model';
import type { StoreChange } from '../store/state';
import type { MetadataWriter } from './modes';
import { coversAll, hasUnsafeCharacter, hasWildcard, MAX_PATTERN_LENGTH } from './wildcard';

/** The metadata key of the session grants (SPEC-PERM-02). */
export const GRANTS_KEY = 'vscodeExt.grants';

/** At most this many actions (tools) per session have a grant. */
export const MAX_GRANTS = 50;

/**
 * At most this many patterns per action, and per card: a card lists 200 patterns in full
 * (`PENDING_LIST_LENGTH`), so "Allow for this session" is offered only where it shows them all.
 */
export const MAX_GRANT_PATTERNS = 200;

/** At most this many characters in all the patterns of a session (64 Ki). */
export const MAX_GRANT_CHARACTERS = 65_536;

/** Only the first this many entries of the key are read. */
export const MAX_ENTRIES_READ = 1000;

/** A grant of one session: the action and the patterns that answer its requests. */
export interface SessionGrant {
  sessionID: string;
  action: string;
  patterns: string[];
}

/** An action as OpenCode names them (`read`, `edit`, `shell`, ...). */
const ACTION = /^[A-Za-z0-9_.:-]{1,64}$/;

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

/** One entry of the key, if it is a valid grant of `sessionID`. */
function parseEntry(raw: unknown, sessionID: string): SessionGrant | undefined {
  if (!isRecord(raw)) return undefined;
  const keys = Object.keys(raw).sort();
  if (keys.length !== ENTRY_KEYS.length || keys.some((key, i) => key !== ENTRY_KEYS[i])) {
    return undefined;
  }
  const { action, patterns } = raw;
  if (raw.sessionID !== sessionID || !isGrantAction(action) || !Array.isArray(patterns)) {
    return undefined;
  }
  if (patterns.length === 0 || patterns.length > MAX_GRANT_PATTERNS) return undefined;
  if (!patterns.every(isGrantPattern)) return undefined;
  return { sessionID, action, patterns: [...new Set(patterns)] };
}

/**
 * Grants by action, within the caps: `add` takes a grant whole or not at all, and says whether it
 * changed anything.
 */
class GrantSet {
  readonly byAction = new Map<string, string[]>();
  private characters = 0;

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

  get grants(): SessionGrant[] {
    return [...this.byAction].map(([action, patterns]) => ({
      sessionID: this.sessionID,
      action,
      patterns: [...patterns],
    }));
  }
}

/** The grants of `sessionID` that its metadata holds, valid and within the caps, by action. */
function grantSetOf(metadata: unknown, sessionID: string): GrantSet {
  const set = new GrantSet(sessionID);
  const raw = field(metadata, GRANTS_KEY);
  if (!Array.isArray(raw)) return set;
  const entries: unknown[] = raw;
  for (const entry of entries.slice(0, MAX_ENTRIES_READ)) {
    const grant = parseEntry(entry, sessionID);
    // An entry over a cap is ignored whole.
    if (grant) set.add(grant.action, grant.patterns);
  }
  return set;
}

/** The grants of `sessionID` in its metadata (`Session.metadata`), one per action. */
export function grantsIn(metadata: unknown, sessionID: string): SessionGrant[] {
  return grantSetOf(metadata, sessionID).grants;
}

/**
 * The metadata with the grant added: every other key kept; the key holds the valid grants of the
 * session, one entry per action. Undefined if the grant adds nothing (no write), `full` if it
 * would go over a cap.
 */
export function withGrant(metadata: unknown, grant: SessionGrant): Json | undefined | 'full' {
  const base = isRecord(metadata) ? metadata : {};
  const set = grantSetOf(base, grant.sessionID);
  const added = set.add(grant.action, grant.patterns);
  if (added === 'full') return 'full';
  if (added === 'known') return undefined;
  return { ...base, [GRANTS_KEY]: set.grants };
}

/**
 * The patterns "Allow for this session" grants for a request: its `save` patterns, or its
 * `resources` if `save` is empty (SPEC-PERM-02). Undefined where it is not offered: no patterns,
 * a pattern no grant may hold, a resource used as a pattern that has a wildcard (it would cover
 * more than the request), more than `MAX_GRANT_PATTERNS`.
 */
export function grantPatternsOf(request: PermissionRequest): string[] | undefined {
  if (!isGrantAction(request.action)) return undefined;
  const fromSave = request.save.length > 0;
  const patterns = [...new Set(fromSave ? request.save : request.resources)];
  if (patterns.length === 0 || patterns.length > MAX_GRANT_PATTERNS) return undefined;
  if (!patterns.every(isGrantPattern)) return undefined;
  if (!fromSave && patterns.some(hasWildcard)) return undefined;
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
 * How storing a grant went. `refused`: not a grant (invalid, or over a cap): nothing stored;
 * `not-kept`: it holds in this window, but OpenCode does not have it (`error` says why).
 */
export type GrantOutcome =
  | { ok: true }
  | { ok: false; reason: 'refused' }
  | { ok: false; reason: 'not-kept'; error: string };

/** What the grants need of the session store (`SessionStore` has all of it). */
export interface GrantsStore {
  session(id: string): SessionRecord | undefined;
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

export interface GrantsDeps {
  store: GrantsStore;
  /** The writer of the approval modes: one write per session at a time across both. */
  writer: Pick<MetadataWriter, 'update'>;
  log: { debug(message: string): void; info(message: string): void; warn(message: string): void };
  /**
   * An edit request held for review in "per change" (SPEC-CHG-09, a later version): a grant never
   * answers it, and it offers no grant (SPEC-PERM-03 rule 1). None yet: nothing is held.
   */
  held?(request: PermissionRequest): boolean;
}

export class SessionGrants {
  /** The grants made in this window, by session: they hold at once and until the window ends. */
  private readonly local = new Map<string, GrantSet>();
  /** The grants read from a metadata object, by that object (a new object is a new read). */
  private readonly parsed = new WeakMap<object, Map<string, GrantSet>>();
  private readonly listeners = new Set<(sessionID: string) => void>();
  private readonly subscription: { dispose(): void };

  constructor(private readonly deps: GrantsDeps) {
    // A deleted session takes the grants of this window with it.
    this.subscription = deps.store.onDidChange((change) => {
      if (!change.reset && !change.kinds.has('sessions')) return;
      for (const id of [...this.local.keys()]) {
        if (!deps.store.session(id)) this.local.delete(id);
      }
    });
  }

  dispose(): void {
    this.subscription.dispose();
    this.listeners.clear();
  }

  /** Called with the session whose grants this window changed (not those OpenCode reports). */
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
   * (SPEC-PERM-03 rule 1): never an edit held for review, never a request without resources.
   */
  covers(request: PermissionRequest): boolean {
    if (this.deps.held?.(request) === true) return false;
    if (request.resources.length === 0) return false;
    const patterns = this.patterns(request.sessionID, request.action);
    return patterns.length > 0 && coversAll(request.action, patterns, request.resources);
  }

  /** How many actions and patterns a session has grants for: counts only, never a pattern. */
  count(sessionID: string): { actions: number; patterns: number } {
    const all = this.merged(sessionID);
    let patterns = 0;
    for (const list of all.byAction.values()) patterns += list.length;
    return { actions: all.byAction.size, patterns };
  }

  /** Whether the grant fits within the caps, with what the session has. */
  fits(sessionID: string, action: string, patterns: readonly string[]): boolean {
    return this.merged(sessionID).add(action, patterns) !== 'full';
  }

  /**
   * Grants the patterns to the session's requests of `action` ("Allow for this session"): in this
   * window at once, and written to the session's metadata. The caller has checked the request
   * and the patterns the card showed.
   */
  async grant(
    sessionID: string,
    action: string,
    patterns: readonly string[],
  ): Promise<GrantOutcome> {
    const { log } = this.deps;
    if (!isGrantAction(action) || patterns.length === 0 || !patterns.every(isGrantPattern)) {
      return { ok: false, reason: 'refused' };
    }
    if (!this.fits(sessionID, action, patterns)) return { ok: false, reason: 'refused' };
    let local = this.local.get(sessionID);
    if (!local) {
      local = new GrantSet(sessionID);
      this.local.set(sessionID, local);
    }
    if (local.add(action, patterns) === 'added') {
      for (const listener of [...this.listeners]) listener(sessionID);
    }
    const grant: SessionGrant = { sessionID, action, patterns: [...patterns] };
    let full = false;
    try {
      await this.deps.writer.update(sessionID, (metadata) => {
        const next = withGrant(metadata, grant);
        if (next === 'full') full = true;
        return next === 'full' ? undefined : next;
      });
    } catch (error) {
      log.warn(`A session grant of session ${sessionID} was not written; it holds in this window`);
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: 'not-kept', error: message };
    }
    if (full) {
      log.warn(
        `Session ${sessionID} has too many grants in OpenCode; this one holds in this window`,
      );
      return { ok: false, reason: 'not-kept', error: 'full' };
    }
    log.debug(
      `Stored a session grant of ${String(patterns.length)} patterns for session ${sessionID}`,
    );
    return { ok: true };
  }

  /** The patterns of a session's grants of `action`: its metadata's and this window's. */
  private patterns(sessionID: string, action: string): string[] {
    const fromMetadata = this.fromMetadata(sessionID)?.byAction.get(action) ?? [];
    const fromHere = this.local.get(sessionID)?.byAction.get(action) ?? [];
    if (fromHere.length === 0) return fromMetadata;
    if (fromMetadata.length === 0) return fromHere;
    return [...new Set([...fromMetadata, ...fromHere])];
  }

  /** A copy of the session's grants, its metadata's and this window's, within the caps. */
  private merged(sessionID: string): GrantSet {
    const all = new GrantSet(sessionID);
    for (const source of [this.fromMetadata(sessionID), this.local.get(sessionID)]) {
      for (const [action, patterns] of source?.byAction ?? []) all.add(action, patterns);
    }
    return all;
  }

  private fromMetadata(sessionID: string): GrantSet | undefined {
    const metadata: unknown = this.deps.store.session(sessionID)?.metadata;
    if (!isRecord(metadata) || !Array.isArray(metadata[GRANTS_KEY])) return undefined;
    let bySession = this.parsed.get(metadata);
    if (!bySession) {
      bySession = new Map();
      this.parsed.set(metadata, bySession);
    }
    let set = bySession.get(sessionID);
    if (!set) {
      set = grantSetOf(metadata, sessionID);
      bySession.set(sessionID, set);
    }
    return set;
  }
}
