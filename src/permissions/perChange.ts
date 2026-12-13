// Review mode "per change", the broker side (SPEC-PERM-06, SPEC-CHG-11; FR-CHG-21, FR-PERM-09,
// FR-CHG-17.2; #357): the session rules that make OpenCode ask for every edit, and the edit requests
// held for review. Behind the gate `PER_CHANGE` (modes.ts): with it off nothing counts as "per
// change" here, so nothing is written or rejected; a switch away still removes rules a window with
// the gate on wrote (the mode is leaving too), and requests of a session whose metadata names "per
// change" or carries the marker are still held (never answered by themselves: over-hold). The
// review cards that answer held requests are #358's; until then a held request stays pending.
//
// The rules (editRules.ts): a session in "per change" gets, after its own rules, `edit * ask` and a
// copy of every edit rule of its agent and of every deny of its own rules (N1: its list may hold an
// old or altered copy of ours), `allow` turned into `ask`. They are
// written in one `PATCH` with the marker `vscodeExt.perChange {agent, rules}`, read-modify-write
// through the shared metadata writer, and the writes of one session (enter, leave, sync) go one
// after the other here, each checking the mode in the record it reads (M2):
// - a switch to "per change" writes the rules of the session and of every descendant, parents first,
//   each with its mode in the same `PATCH` (reviewModes.ts, M1, #375): no record carries the marker
//   without the mode while a switch is on its way, so no window's pass takes it for a leftover,
//   however long the switch takes. A session or new child whose rules failed gets no mode (a new
//   child's are tried again, held meanwhile: N5). A sync writes no rules where the record does not
//   name the mode yet: the switch writes them with it;
// - a switch away writes the mode, then removes our rules (AC-3). Ours are cut out where they are,
//   also with another client's rule after them (B1). If another client changed ours once (`changed`),
//   altered copies may stay: a marker without rules stays behind with the flag, so the session stays
//   held and checked, and the user is told (F6, N1). So it does while a rule that may be a copy of
//   ours that asks (`edit … ask`) is left in the list (a second copy of ours, R1, R9). It goes once
//   none is left: no deny can turn into an ask any more (R3, R11). A removal that failed is
//   reported with Retry and tried again after a resync, and a new window removes what a removal
//   left (m3, N4), but only on a later pass, the grace on by a clock no change of the wall clock
//   moves: on first sight it may be the switch of a writer that puts the rules before the mode (R2);
// - our rules left without the marker and without the mode (another client, a lost update: R8):
//   a window that wrote them cuts them out (a later pass after a change of the session or a
//   resync); a window that did not (gate on) holds the session while its list holds `edit … ask`
//   and leaves a marker without rules there, so every window holds it;
// - a session that has the mode (set by another window or client, a child OpenCode copied it into,
//   a resync) gets its rules written here: on `session.created` (a child's own agent),
//   `session.agent.selected`, a change of its rules or metadata, `agent.updated` and
//   `config.updated` (every such session again, at most once a second), and a resync. Only what
//   differs is written; rules of another window at least as strict as ours are left (M6), and
//   after repeated overwrites by another window this one stops and says so. A failed write is
//   tried again with a growing delay up to every minute (M4, N5) and reported once ("Edits of …
//   are not held"), with Retry.
//
// The agent's rules come from its `GET /api/agent` entry, which holds the config's rules once the
// agent catalog has loaded (it loads on demand and then sends `agent.updated`; before that an entry
// can lack the config's rules: `probes-per-change` P3). The entry counts after an `agent.updated`
// since the last resync, or if it agrees with `GET /api/config`; else the extension waits briefly
// (`CATALOG_WAIT_MS`) and then uses the entry with every deny of the config documents added (M4:
// over-restricts, never under), until `agent.updated` makes it read again.
//
// Held requests (F16, SPEC-CHG-11): an `edit` request of a session whose edits are held (it has
// the mode, a switch of this window to it is on its way, it still carries our marker: B2, or with
// the gate on its list holds `edit … ask` without the marker: R8) is
// held from the moment it is seen, and stays held until it is no longer pending. Grants, unattended
// mode and the broker's automatic replies never answer a held request (grants.ts, unattended.ts,
// broker.ts).
//
// The race (F5): a child copies its parent's rules, made for the parent's agent, and can ask
// before its own are written (14–47 ms, P4); an agent switch or a config change leaves the same gap.
// So every held request is checked here against its step's agent (loaded if the store lacks its
// message; else the strictest of the session's, our rules' and the parent's agent: N6) and its
// session's own denies
// (`deniesEdit`, OpenCode's matcher, a deny under either case rule): where they deny the edit it is
// answered `reject` with "Edits are not allowed for this agent." (the rest of its step goes with
// it, as with any reject). Until its check has passed, a held request cannot be allowed
// (`allowable`, M3); a check that failed is tried again.
//
// Observed writes without review (a partial source, M5): an edit tool's success in a session whose
// edits are held, with no request of that call answered `once`, as far as the store keeps the
// session's messages (an open chat editor) and this window saw it live. In memory only. The record
// of every session of the tree, persisted, is `PerChangeReview` (review/perChangeReview.ts, #359);
// logs name IDs and counts, never a path or a rule.
//
// No VS Code API here: the unit tests drive it with a real store and fakes.
import { isRecord, type Json, records, str } from '../api/json';
import type { UpdateSessionBody } from '../api/client';
import {
  type Message,
  parseMessage,
  type PermissionRequest,
  type SessionRecord,
  type ToolPart,
} from '../store/model';
import type { StoreChange } from '../store/state';
import type { AutoOutcome } from './broker';
import {
  atLeastAsStrict,
  deniesEdit,
  EDIT_ACTION,
  editRulesFor,
  effectiveRules,
  endsWith,
  keepsResidue,
  markerFits,
  type Marker,
  markerOf,
  parseRules,
  type Rule,
  sameRules,
  strictOwn,
  withMarker,
  withoutLastBlock,
} from './editRules';
import {
  isPerChange,
  type MetadataWriter,
  namesPerChange,
  PER_CHANGE,
  type StoredReviewMode,
  withReview,
} from './modes';

/** The reject message of a held edit its agent's rules deny (the race, F5); the agent reads it. */
export const AGENT_DENIED = 'Edits are not allowed for this agent.';

/** `agent.updated` and `config.updated` check every session again at most this often (ms). */
export const RECHECK_INTERVAL_MS = 1000;

/** How long a rule write waits for the agent catalog to load (`agent.updated`), in ms. */
export const CATALOG_WAIT_MS = 2000;

/** The first delay of a retry (a rule write, a deny check), doubled each time, in ms. */
export const RETRY_BASE_MS = 1000;

/**
 * The longest delay between two retries, in ms. A failed rule write goes on at this pace for as long
 * as the session wants its rules (N5), and at once on a resync or Retry.
 */
export const RETRY_MAX_MS = 60_000;

/** A deny check that failed this often (or for good) says so to the user: only Reject goes (N8). */
export const MAX_CHECK_TRIES = 2;

/**
 * How long a leftover this window did not just try to remove itself stays before it is removed, in
 * ms (R2): first seen, then removed on a later pass if it is still unwanted with the same marker.
 * A switch of this build writes each session's rules and mode in one `PATCH` (#375), so it never
 * shows the marker without the mode; the grace is the margin for a writer that puts the rules
 * before the mode (an earlier build). Measured by a monotonic clock. Over-hold meanwhile.
 */
export const LEFTOVER_GRACE_MS = 60_000;

/** Overwrites of another window's rules of one session within a minute before this one stops. */
export const MAX_OVERWRITES = 2;

/** The agent OpenCode runs when neither the session nor the config names one. */
export const DEFAULT_AGENT = 'build';

/** At most this many writes without review are kept; the oldest go first. */
export const MAX_RECORDED = 2000;

/** At most this many paths of one call are kept (a `patch` call can hold 1,000 files). */
export const MAX_RECORDED_PATHS = 1000;

/** The tools that write files, all asking as action `edit` (P1). */
const EDIT_TOOLS: ReadonlySet<string> = new Set(['edit', 'write', 'patch']);

/** How many of the newest messages of a session are looked at for writes without review. */
const SCANNED_MESSAGES = 20;

const MINUTE_MS = 60_000;

/** Why the rules of a session are not as they should be. */
export type RulesFailure =
  /** They could not be written (offline, refused, the agent is unknown, too many rules). */
  | 'unset'
  /** Another client changed our rules: they were left after a switch away (F6). */
  | 'changed'
  /** They could not be removed after a switch away (offline, refused): edits still ask (m3). */
  | 'left'
  /** Another window keeps writing other rules for the session: this one stopped (M6). */
  | 'contested';

/** A rule write or removal that did not happen, and why. */
export class RulesError extends Error {
  constructor(
    readonly reason: RulesFailure,
    message: string,
    /** It cannot go as things are (the agent is not listed, the rules cannot be read; N8). */
    readonly stuck = false,
  ) {
    super(message);
    this.name = 'RulesError';
  }
}

/**
 * An edit tool's success observed in a "per change" session without a held request answered
 * `once`. A partial source (M5): only what this window saw live in sessions whose messages the
 * store keeps; `PerChangeReview` (#359) keeps the record of every session.
 */
export interface ObservedWriteWithoutReview {
  sessionID: string;
  /** The turn running when the write was seen, if the store knows it (not always the call's). */
  turnID?: string;
  messageID: string;
  callID: string;
  tool: string;
  /** The files it wrote, as the call names them (at most `MAX_RECORDED_PATHS`). */
  paths: string[];
}

/** What is read of OpenCode (`ApiClient` has both). */
export interface PerChangeClient {
  agents(directory: string): Promise<Json[]>;
  config(directory: string): Promise<Json[]>;
  /** One message of a session, for the agent of a step the store does not keep (N6). */
  message?(sessionID: string, messageID: string): Promise<Json | undefined>;
}

/** What is needed of the session store (`SessionStore` has all of it). */
export interface PerChangeStore {
  session(id: string): SessionRecord | undefined;
  sessions(): SessionRecord[];
  permissions(): readonly PermissionRequest[];
  permission(id: string): PermissionRequest | undefined;
  messages(sessionID: string): readonly Message[];
  runningTurn(sessionID: string): { id: string } | undefined;
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
}

export interface PerChangeDeps {
  store: PerChangeStore;
  client(): PerChangeClient | undefined;
  writer: Pick<MetadataWriter, 'write'>;
  /** Rejects a held request the agent's rules deny (`PermissionBroker.rejectByRule`). */
  broker: { rejectByRule(requestID: string, message: string): Promise<AutoOutcome> };
  /**
   * Whether the session's edits are held now (`ReviewModes.perChange`): it has the mode, or a
   * switch of this window to it or away from it is on its way (over-hold).
   */
  holds(sessionID: string): boolean;
  /**
   * The mode a switch of this window in progress wants for the session (`ReviewModes.wantedMode`),
   * if one does: the rules are written only while "per change" is wanted, else only while the
   * record names it (M2).
   */
  wanted?(sessionID: string): StoredReviewMode | undefined;
  /** The workspace folder: the location of a session that names none. */
  rootFolder(): string;
  log: { debug(message: string): void; info(message: string): void; warn(message: string): void };
  catalogWaitMs?: number;
  recheckMs?: number;
  /** The first delay of a retry (default `RETRY_BASE_MS`). */
  retryMs?: number;
  /** How long a leftover waits before it is removed (default `LEFTOVER_GRACE_MS`, R2). */
  leftoverMs?: number;
  /**
   * A monotonic time in ms for the grace of leftovers (default `performance.now`): a change of the
   * wall clock (`now`) never makes a leftover due early (#375).
   */
  clock?: () => number;
  /** The time in ms (default `Date.now`): writes seen after this object began are recorded. */
  now?: () => number;
}

/** The agents of a location with their rules, and the agent a session without one runs. */
interface Catalog {
  agents: Map<string, Rule[]>;
  defaultAgent: string;
  /**
   * The denies of a `default_agent` that is named but taken as `build` (hidden, N7): added to the
   * rules of a session without an agent, in case OpenCode runs it after all (over-restricts only).
   */
  defaultDenies: Rule[];
}

/** The rules this window last wrote for a session. */
interface Written {
  agent: string;
  rules: Rule[];
  /** Ours were not found once (another client changed them): kept when the marker is lost (R9). */
  changed: boolean;
}

/** What a rule write did: a `PATCH`, none needed, or none as `only` refused the record (#379). */
type WriteResult = 'wrote' | 'none' | 'refused';

/** The marker of a session as JSON, `null` without one: a leftover seen twice must match (R2). */
const markerKey = (metadata: unknown) => JSON.stringify(markerOf(metadata) ?? null);

/** What a rule write of a session would do. */
type Plan =
  | { kind: 'none' }
  /** Another window's rules, at least as strict as ours, are left (M6). */
  | { kind: 'accept'; agent: string }
  | {
      kind: 'write';
      agent: string;
      own: Rule[];
      ours: Rule[];
      changed: boolean;
      foreign: boolean;
    };

/** The state of the deny check of a held request (M3). */
interface Check {
  state: 'checking' | 'passed' | 'failed';
  attempts: number;
  /** It cannot pass as things are (the agent is not listed, the rules cannot be read; N8). */
  stuck?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** The ID of a tool call of a session. */
const callKey = (sessionID: string, callID: string) => `${sessionID}\u0000${callID}`;

/** The type of an error for a log line: never its message (it may name a path). */
function typeOf(error: unknown): string {
  if (error instanceof RulesError) return error.reason;
  if (error instanceof Error && 'type' in error && typeof error.type === 'string')
    return error.type;
  return error instanceof Error ? error.name : 'Error';
}

/**
 * Whether an agent list agrees with the config documents, so it was read after the catalog loaded:
 * every agent a document names (and does not disable) is listed with every rule the document gives
 * it, and every agent's rules hold every top-level rule of every document. A document whose rules
 * cannot be read never agrees.
 */
export function catalogAgrees(agents: readonly Json[], config: readonly Json[]): boolean {
  const listed = new Map<string, Set<string>>();
  for (const agent of agents) {
    const id = str(agent.id);
    const rules = parseRules(agent.permissions);
    if (id === undefined || rules === undefined) continue;
    listed.set(id, new Set(rules.map((rule) => JSON.stringify(rule))));
  }
  for (const entry of config) {
    if (entry.type !== 'document' || !isRecord(entry.info)) continue;
    const { info } = entry;
    for (const [name, agent] of Object.entries(isRecord(info.agents) ? info.agents : {})) {
      if (isRecord(agent) && agent.disabled === true) continue;
      const keys = listed.get(name);
      if (keys === undefined) return false;
      // Its own rules too (N2): an entry read before the catalog loaded may lack them.
      const own =
        isRecord(agent) && agent.permissions !== undefined ? parseRules(agent.permissions) : [];
      if (own === undefined) return false;
      if (!own.every((rule) => keys.has(JSON.stringify(rule)))) return false;
    }
    const rules = info.permissions === undefined ? [] : parseRules(info.permissions);
    if (rules === undefined) return false;
    for (const keys of listed.values()) {
      if (!rules.every((rule) => keys.has(JSON.stringify(rule)))) return false;
    }
  }
  return true;
}

/**
 * The denies of the config documents for an agent: their top-level rules and those of
 * `agents.<agent>`, in order. Undefined if a document's rules cannot be read.
 */
function configDenies(config: readonly Json[], agent: string): Rule[] | undefined {
  const denies: Rule[] = [];
  for (const entry of config) {
    if (entry.type !== 'document' || !isRecord(entry.info)) continue;
    const { info } = entry;
    const named = isRecord(info.agents) ? info.agents[agent] : undefined;
    for (const raw of [info.permissions, isRecord(named) ? named.permissions : undefined]) {
      if (raw === undefined) continue;
      const rules = parseRules(raw);
      if (rules === undefined) return undefined;
      denies.push(...rules.filter((rule) => rule.effect === 'deny'));
    }
  }
  return denies;
}

/**
 * The catalog of an agent list and the config documents. `strict`: the list may lack the config's
 * rules (the catalog did not load), so every deny of the config is added after each agent's rules
 * (M4: over-restricts, never under).
 */
function catalogOf(agents: readonly Json[], config: readonly Json[], strict = false): Catalog {
  const byID = new Map<string, Rule[]>();
  for (const agent of agents) {
    const id = str(agent.id);
    const rules = parseRules(agent.permissions);
    if (id === undefined || rules === undefined) continue;
    if (!strict) {
      byID.set(id, rules);
      continue;
    }
    const denies = configDenies(config, id);
    if (denies === undefined) throw new RulesError('unset', 'The config rules are not readable');
    byID.set(id, [...rules, ...denies]);
  }
  let named: string | undefined;
  // Lowest priority first: the last document that names one wins.
  for (const entry of config) {
    if (entry.type !== 'document' || !isRecord(entry.info)) continue;
    const each = str(entry.info.default_agent);
    if (each !== undefined && each !== '') named = each;
  }
  // OpenCode runs `build` when the named agent is a subagent (2.4.1–2.4.3, per-change.test.ts
  // m5), hidden or not listed.
  const listed = agents.find((agent) => named !== undefined && str(agent.id) === named);
  const usable = listed !== undefined && listed.mode !== 'subagent' && listed.hidden !== true;
  // A hidden one is not probed (N7): its denies go with `build`'s rules.
  const hidden = listed !== undefined && listed.mode !== 'subagent' && listed.hidden === true;
  const hiddenRules = hidden && named !== undefined ? byID.get(named) : undefined;
  return {
    agents: byID,
    defaultAgent: usable && named !== undefined ? named : DEFAULT_AGENT,
    defaultDenies: (hiddenRules ?? []).filter((rule) => rule.effect === 'deny'),
  };
}

/**
 * The rules of the agent a session runs (`agent`, else the default agent, with the denies of a
 * hidden named default added, N7), or undefined if it is not listed.
 */
function rulesOf(catalog: Catalog, agent: string | undefined): Rule[] | undefined {
  if (agent !== undefined) return catalog.agents.get(agent);
  const rules = catalog.agents.get(catalog.defaultAgent);
  return rules === undefined ? undefined : [...rules, ...catalog.defaultDenies];
}

/** The files a successful edit tool call wrote: its result's `files`, else its input's path. */
function pathsOf(part: ToolPart): string[] {
  const files = records(isRecord(part.metadata) ? part.metadata.files : undefined)
    .map((file) => str(file.file))
    .filter((file): file is string => file !== undefined && file !== '');
  if (files.length > 0) return files.slice(0, MAX_RECORDED_PATHS);
  const input = isRecord(part.input) ? part.input : {};
  const path = str(input.path) ?? str(input.filePath);
  return path === undefined || path === '' ? [] : [path];
}

export class PerChangeRules {
  /** The edit requests held for review: they stay held until they are no longer pending. */
  private readonly heldIDs = new Set<string>();
  /** The deny checks of held requests against their agent's rules (the race, M3). */
  private readonly checks = new Map<string, Check>();
  /** The catalog of each location, as read since the last change of the agents or the config. */
  private catalogs = new Map<string, Promise<Catalog>>();
  /** The same catalogs once read, for `looksRight` (which reads nothing of its own). */
  private readonly resolved = new Map<string, Catalog>();
  /** An `agent.updated` came since the last resync: the catalog has loaded. */
  private agentsSeen = false;
  /** Counts the changes of the agents, the config and resyncs: a check of an older one goes again. */
  private generation = 0;
  private readonly agentWaiters = new Set<() => void>();
  /** The writes of each session, one after the other (enter, leave, sync; M2). */
  private readonly chains = new Map<string, Promise<void>>();
  /** The sessions whose rules a sync is writing, and those to sync again after that. */
  private readonly syncing = new Set<string>();
  private readonly again = new Set<string>();
  /**
   * The rules this window last wrote per session, the agent they were for, and whether ours were
   * changed by another client once (also when the marker got lost: m4, R9).
   */
  private readonly wrote = new Map<string, Written>();
  /**
   * The agent of the rules this window last wrote or left as another window's (M6 accept), per
   * session: an overwrite counts only for the same agent (N10, R6).
   */
  private readonly lastAgent = new Map<string, string>();
  /** The sessions whose rules could not be removed: tried again after a resync or on Retry. */
  private readonly leaveFailed = new Set<string>();
  /** Leftovers seen, by session: the marker they had (JSON) and since when (`clock`, R2). */
  private readonly leftovers = new Map<string, { marker: string; since: number }>();
  private leftoverTimer: ReturnType<typeof setTimeout> | undefined;
  /** Failed syncs: their count and the timer of the next try (M4). */
  private readonly attempts = new Map<string, number>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** When this window overwrote another window's rules, per session, and those it gave up on. */
  private readonly overwrites = new Map<string, number[]>();
  private readonly contested = new Set<string>();
  /** The sessions already reported, by why: not again until their rules are right. */
  private readonly told = new Map<string, RulesFailure>();
  private readonly failListeners = new Set<
    (sessionIDs: readonly string[], reason: RulesFailure) => void
  >();
  private pendingFailures = new Map<string, RulesFailure>();
  private failuresScheduled = false;
  /** Calls whose request was answered `once`, and the calls already looked at. */
  private readonly onceCalls = new Set<string>();
  private readonly seenCalls = new Set<string>();
  private readonly recorded: ObservedWriteWithoutReview[] = [];
  private readonly recordListeners = new Set<(write: ObservedWriteWithoutReview) => void>();
  private recheckTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly startedAt: number;
  private readonly subscription: { dispose(): void };
  private disposed = false;

  constructor(private readonly deps: PerChangeDeps) {
    this.startedAt = this.now();
    this.subscription = deps.store.onDidChange((change) => this.storeChanged(change));
    // The sessions the store has already (one filled before this was made), once the modes that
    // `holds` asks are made too.
    queueMicrotask(() => {
      if (this.disposed || !PER_CHANGE.enabled) return;
      for (const session of deps.store.sessions()) this.sync(session.id);
      this.leaveLeftovers();
      this.scanRequests();
    });
  }

  /**
   * Notes the sessions that may hold rules of ours they do not want (`leftover`), to remove them on
   * a later pass (R2): our marker (a removal that failed, also before a reload; N4), or no marker
   * (R8, `withMarker` false: only those). A marker left on purpose (`changed`) is reported once.
   */
  private leaveLeftovers(sessions = this.deps.store.sessions(), withMarker = true): void {
    const now = this.clock();
    for (const session of sessions) {
      if (!withMarker && markerOf(session.metadata) !== undefined) continue;
      if (!this.leftover(session)) continue;
      const marker = markerKey(session.metadata);
      if (this.leftovers.get(session.id)?.marker === marker) continue;
      this.leftovers.set(session.id, { marker, since: now });
    }
    this.passLater();
  }

  /**
   * Whether a session may hold rules of ours it does not want: it does not want them, and it
   * carries our marker, or this window wrote rules for it (or is writing them), or (R8, gate on)
   * its list holds a rule that may be a copy of ours that asks.
   */
  private leftover(session: SessionRecord): boolean {
    if (!PER_CHANGE.enabled || this.wantsRules(session.id, session.metadata)) return false;
    if (markerOf(session.metadata) !== undefined) return true;
    return this.wrote.has(session.id) || this.chains.has(session.id) || this.mayHoldOurs(session);
  }

  private passLater(): void {
    if (this.leftoverTimer !== undefined || this.leftovers.size === 0 || this.disposed) return;
    this.leftoverTimer = setTimeout(() => {
      this.leftoverTimer = undefined;
      this.passLeftovers();
    }, this.grace());
  }

  private grace(): number {
    return this.deps.leftoverMs ?? LEFTOVER_GRACE_MS;
  }

  /**
   * Removes the leftovers seen at least `LEFTOVER_GRACE_MS` ago that are still unwanted with the
   * same marker (R2); one whose marker changed meanwhile is seen anew.
   */
  private passLeftovers(): void {
    if (this.disposed) return;
    const now = this.clock();
    for (const [id, seen] of [...this.leftovers]) {
      const session = this.deps.store.session(id);
      if (session === undefined || !this.leftover(session)) {
        this.leftovers.delete(id);
        continue;
      }
      const marker = markerKey(session.metadata);
      if (marker !== seen.marker) {
        this.leftovers.set(id, { marker, since: now });
        continue;
      }
      if (now - seen.since < this.grace()) continue;
      this.leftovers.delete(id);
      void this.remove(id, marker).catch(() => undefined);
    }
    this.passLater();
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    if (this.recheckTimer !== undefined) clearTimeout(this.recheckTimer);
    if (this.leftoverTimer !== undefined) clearTimeout(this.leftoverTimer);
    this.leftovers.clear();
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const check of this.checks.values()) clearTimeout(check.timer);
    this.checks.clear();
    for (const wake of [...this.agentWaiters]) wake();
    this.failListeners.clear();
    this.recordListeners.clear();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The monotonic time of the grace of leftovers (#375). */
  private clock(): number {
    return this.deps.clock?.() ?? performance.now();
  }

  /**
   * Whether a request is held for review (F16, SPEC-CHG-11): an `edit` request of a session whose
   * edits are held when it is first seen, and from then on until it is no longer pending. Also with
   * the gate off for a session whose metadata names "per change" or carries the marker (m6).
   */
  held(request: PermissionRequest): boolean {
    if (request.action !== EDIT_ACTION) return false;
    if (this.heldIDs.has(request.id)) return true;
    if (!this.holdsSession(request.sessionID)) return false;
    // With the gate off nothing prunes the set: the answer is worked out each time.
    if (PER_CHANGE.enabled) this.heldIDs.add(request.id);
    return true;
  }

  /**
   * Whether a request may be allowed (`once`): it is not held, or its deny check against its
   * agent's rules has passed (M3). Until then only a reject answers a held request.
   */
  allowable(request: PermissionRequest): boolean {
    if (!PER_CHANGE.enabled || !this.held(request)) return true;
    return this.checks.get(request.id)?.state === 'passed';
  }

  /**
   * Whether the deny check of a held request keeps failing (`MAX_CHECK_TRIES`) or cannot pass as
   * things are (its agent is not listed, the rules cannot be read): only Reject goes (N8).
   */
  checkFailing(request: PermissionRequest): boolean {
    if (!PER_CHANGE.enabled || !this.held(request)) return false;
    const check = this.checks.get(request.id);
    return check?.state === 'failed' && (check.stuck === true || check.attempts >= MAX_CHECK_TRIES);
  }

  /** The observed writes without review of a session, oldest first (copies; a partial source). */
  observedWritesWithoutReview(sessionID: string): ObservedWriteWithoutReview[] {
    return this.recorded
      .filter((write) => write.sessionID === sessionID)
      .map((write) => ({ ...write, paths: [...write.paths] }));
  }

  /** Called with each observed write without review as it is recorded (a partial source). */
  onDidObserveWriteWithoutReview(listener: (write: ObservedWriteWithoutReview) => void): {
    dispose(): void;
  } {
    this.recordListeners.add(listener);
    return { dispose: () => this.recordListeners.delete(listener) };
  }

  /**
   * Called with sessions whose rules are not as they should be (see `RulesFailure`). Once per
   * session and reason until its rules are right.
   */
  onDidFail(listener: (sessionIDs: readonly string[], reason: RulesFailure) => void): {
    dispose(): void;
  } {
    this.failListeners.add(listener);
    return { dispose: () => this.failListeners.delete(listener) };
  }

  /**
   * Writes the rules of a session switched to "per change" (`ReviewModes.set`, `inherit`): for its
   * agent, after its own rules, with the mode in the same `PATCH` (#375), also where the rules are
   * right already (then with the list as read; every removal sends the metadata as read too, so of
   * a switch and a removal that cross, the one that lands last lands whole). Rejects (`RulesError`)
   * when they could not be written, and the mode is not either. Writes nothing once the switch no
   * longer wants "per change" (M2), nor where `only` refuses the metadata as read (a give-back
   * whose session got another mode meanwhile, #379: then the state of its syncs stays as it is,
   * M6, and so it does when such a write fails, #382). Resolves whether a `PATCH` went.
   */
  async enter(sessionID: string, only?: (metadata: unknown) => boolean): Promise<boolean> {
    if (!PER_CHANGE.enabled) throw new RulesError('unset', 'Review mode "per change" is off');
    const reset = () => {
      this.contested.delete(sessionID);
      this.attempts.delete(sessionID);
    };
    if (only === undefined) reset();
    // With `only`, the state of its syncs is reset only by a write that went through or found the
    // rules right: one refused or failed leaves it (#382, n2, n6).
    const result = await this.run(sessionID, () => this.writeRules(sessionID, 'enter', only));
    if (result === 'refused') return false;
    if (only !== undefined) reset();
    this.told.delete(sessionID);
    return result === 'wrote';
  }

  /**
   * Removes our rules of a session switched away from "per change" (`ReviewModes.set`), after the
   * mode: cut out where they are (AC-3, B1). Rules another client changed are left, and the user is
   * told (F6); a removal that failed is told too, and tried again (m3). Nothing is removed while
   * "per change" is wanted again (a quick switch back, M2). Always goes through the queue of the
   * session, after a write of it on its way.
   */
  leave(sessionID: string): Promise<void> {
    return this.remove(sessionID);
  }

  /**
   * `leave`; `expected`: the marker (`markerKey`) a leftover had when it was seen (R2): nothing is
   * written if the session's marker is another one by now (another window's switch on its way).
   */
  private async remove(sessionID: string, expected?: string): Promise<void> {
    const session = this.deps.store.session(sessionID);
    // Nothing of ours can be there (N3): no write on its way, none of this window, no marker, and
    // (gate on) no rule that may be a copy of ours that asks (R8).
    if (
      !this.chains.has(sessionID) &&
      !this.wrote.has(sessionID) &&
      markerOf(session?.metadata) === undefined &&
      !(PER_CHANGE.enabled && this.mayHoldOurs(session))
    ) {
      return;
    }
    let removed = false;
    let kept = false;
    let skipped = false;
    /** This window's block is not in the list any more: its memory of it goes. */
    let gone = false;
    try {
      await this.run(sessionID, () =>
        this.deps.writer.write(sessionID, (record) => {
          if (this.disposed || this.wantsRules(sessionID, record.metadata)) return undefined;
          // The record names "per change" again (another window switched it back after this
          // window's switch away wrote its mode): its rules stay (#375). Every removal below sends
          // the metadata as read with the list, so one that crosses a switch to "per change" undoes
          // it whole (no mode), never leaves the mode without the rules.
          if (isPerChange(record.metadata)) return undefined;
          if (expected !== undefined && markerKey(record.metadata) !== expected) {
            skipped = true;
            return undefined;
          }
          const current = record.permissions === undefined ? [] : parseRules(record.permissions);
          if (current === undefined) {
            throw new RulesError('changed', 'The session rules are not readable');
          }
          const marker = markerOf(record.metadata);
          const mine = this.wrote.get(sessionID);
          if (marker === undefined) {
            // Ours without the marker (another client wrote the metadata without it, m4; R8).
            const cut = mine === undefined ? undefined : withoutLastBlock(current, mine.rules);
            if (cut !== undefined && mine !== undefined) {
              removed = true;
              // A second copy of ours may stay (R1), or ours were changed once (R9): then a marker
              // without rules stays behind. Without the marker, any ask that matches `edit` in
              // either case may be a copy of ours that another client changed (R8; gate on).
              // The metadata as read goes with the cut (#375): a switch to "per change" that lands
              // between this read and this write loses its mode and marker with its rules.
              if (!keepsResidue(cut, mine.changed || PER_CHANGE.enabled)) {
                return {
                  permissions: cut,
                  // `{}` for none: a body without the key would keep a crossing switch's metadata.
                  metadata: withMarker(record.metadata, undefined) as NonNullable<
                    UpdateSessionBody['metadata']
                  >,
                };
              }
              kept = true;
              return {
                permissions: cut,
                metadata: withMarker(record.metadata, {
                  agent: mine.agent,
                  rules: [],
                  changed: true,
                }) as NonNullable<UpdateSessionBody['metadata']>,
              };
            }
            gone = mine !== undefined;
            // No block of this window in the list (R8): a copy of ours may be there all the same,
            // left with neither the marker nor the mode (written by another window, or ours changed
            // since). A marker without rules makes every window hold the session; it follows the
            // release rule of any residue. Any ask that matches `edit` in either case counts: ours
            // may have been changed by another client before the marker was lost. Over-holds a
            // session's own such asks. Gate on only.
            if (!PER_CHANGE.enabled || !keepsResidue(current, true)) return undefined;
            kept = true;
            return {
              metadata: withMarker(record.metadata, {
                agent: mine?.agent ?? str(record.agent) ?? DEFAULT_AGENT,
                rules: [],
                changed: true,
              }) as NonNullable<UpdateSessionBody['metadata']>,
            };
          }
          const { own, found } = this.ownOf(sessionID, current, marker);
          // Ours were changed by another client once (N1, also remembered by this window when the
          // marker was lost: R9), or a second copy of ours is left (a window without memory of a
          // lost marker wrote ours again, R1): such copies may turn a deny of the agent into an
          // ask. Ours are cut out where found, and a marker without rules stays behind with
          // `changed`, so the session stays held and checked, and is never copied from again. It
          // goes once the list holds no rule that may be a copy of ours that asks (R3, R11).
          const changed = !found || marker.changed === true || mine?.changed === true;
          if (!keepsResidue(found ? own : current, changed)) {
            removed = true;
            return {
              ...(found ? { permissions: own } : {}),
              metadata: withMarker(record.metadata, undefined) as NonNullable<
                UpdateSessionBody['metadata']
              >,
            };
          }
          kept = true;
          if (!found && marker.changed === true) return undefined;
          if (found) removed = true;
          const residue: Marker = {
            agent: marker.agent,
            rules: found ? [] : marker.rules,
            changed: true,
          };
          return {
            ...(found ? { permissions: own } : {}),
            metadata: withMarker(record.metadata, residue) as NonNullable<
              UpdateSessionBody['metadata']
            >,
          };
        }),
      );
      if (skipped) {
        // Seen anew, with the marker it has now: removed on a pass after that (R2).
        const now = this.deps.store.session(sessionID);
        if (now !== undefined) this.leaveLeftovers([now]);
        return;
      }
      this.leaveFailed.delete(sessionID);
      if (gone) {
        this.wrote.delete(sessionID);
        this.lastAgent.delete(sessionID);
      }
      if (removed) {
        this.wrote.delete(sessionID);
        this.lastAgent.delete(sessionID);
        this.told.delete(sessionID);
        this.deps.log.debug(`Removed the review rules of session ${sessionID}`);
      }
      if (kept) {
        // Once per session until it is told anew (a pass over a residue that stays repeats it).
        const line = `Review rules of session ${sessionID} were changed elsewhere: parts are left`;
        if (this.told.get(sessionID) === 'changed') this.deps.log.debug(line);
        else this.deps.log.warn(line);
        this.fail(sessionID, new RulesError('changed', 'Our rules were changed by another client'));
      }
    } catch (error) {
      this.deps.log.warn(
        `Removing the review rules of session ${sessionID} failed: ${typeOf(error)}`,
      );
      if (error instanceof RulesError && error.reason === 'changed') {
        this.leaveFailed.delete(sessionID);
        this.fail(sessionID, error);
      } else {
        this.leaveFailed.add(sessionID);
        this.fail(sessionID, new RulesError('left', 'The review rules could not be removed'));
      }
      throw error;
    }
  }

  /**
   * Retry of a warning: writes the rules of these sessions again where "per change" is wanted, and
   * removes them where it is not and a removal failed.
   */
  retry(sessionIDs: readonly string[]): void {
    for (const id of sessionIDs) {
      this.told.delete(id);
      this.contested.delete(id);
      this.overwrites.delete(id);
      this.attempts.delete(id);
      const session = this.deps.store.session(id);
      if (session && this.wantsRules(id, session.metadata)) this.sync(id, true);
      else if (this.leaveFailed.has(id)) void this.leave(id).catch(() => undefined);
    }
  }

  /** Runs a write of a session after the ones before it (enter, leave, sync; M2). */
  private run<T>(sessionID: string, task: () => Promise<T>): Promise<T> {
    const before = this.chains.get(sessionID) ?? Promise.resolve();
    const next = before.then(task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(sessionID, tail);
    void tail.then(() => {
      if (this.chains.get(sessionID) === tail) this.chains.delete(sessionID);
    });
    return next;
  }

  /**
   * Whether the rules of a session should be there: a switch of this window wants "per change", or
   * none is on its way and the record names it (with the gate on).
   */
  private wantsRules(sessionID: string, metadata: unknown): boolean {
    if (!PER_CHANGE.enabled) return false;
    const wanted = this.deps.wanted?.(sessionID);
    return wanted === undefined ? isPerChange(metadata) : wanted === 'perChange';
  }

  /**
   * Whether the session's edits are held: its mode or a switch (`holds`), our marker (B2, m6), or
   * with the gate on a rule in its list that may be a copy of ours that asks (R8).
   */
  private holdsSession(sessionID: string): boolean {
    const session = this.deps.store.session(sessionID);
    const metadata = session?.metadata;
    if (namesPerChange(metadata) || markerOf(metadata) !== undefined) return true;
    if (!PER_CHANGE.enabled) return false;
    return this.deps.holds(sessionID) || this.mayHoldOurs(session);
  }

  /**
   * Whether a session's list holds a rule that may be a copy of ours that asks (`keepsResidue`):
   * our rules may be left there without the marker and without the mode (another client, a lost
   * update: R8), also after another client changed them (any ask that matches `edit` in either
   * case). A list that cannot be read decides nothing.
   */
  private mayHoldOurs(session: SessionRecord | undefined): boolean {
    if (session === undefined) return false;
    const rules = parseRules(session.permissions ?? []);
    return rules !== undefined && keepsResidue(rules, true);
  }

  /**
   * The session's own rules: the list without our last block (the marker's, else the one this
   * window wrote), wherever it is (B1). `found` is false if a block of ours is known but not in the
   * list (another client changed it).
   */
  private ownOf(
    sessionID: string,
    current: readonly Rule[],
    marker: Marker | undefined,
  ): { own: Rule[]; found: boolean } {
    const mine = this.wrote.get(sessionID)?.rules;
    for (const block of [marker?.rules, mine]) {
      if (block === undefined) continue;
      const cut = withoutLastBlock(current, block);
      if (cut !== undefined) return { own: cut, found: true };
    }
    return { own: [...current], found: marker === undefined && mine === undefined };
  }

  /** What a rule write of a session with this record would do. */
  private plan(
    sessionID: string,
    record: { agent?: unknown; permissions?: unknown; metadata?: unknown },
    catalog: Catalog,
  ): Plan {
    const agent = str(record.agent) ?? catalog.defaultAgent;
    const agentRules = rulesOf(catalog, str(record.agent));
    if (agentRules === undefined) {
      throw new RulesError('unset', 'The agent of the session is not listed');
    }
    const current = record.permissions === undefined ? [] : parseRules(record.permissions);
    if (current === undefined) throw new RulesError('unset', 'The session rules are not readable');
    const marker = markerOf(record.metadata);
    const { own, found } = this.ownOf(sessionID, current, marker);
    // The session's own edit rules that do not deny are never copied (B1, N1): the list may hold an
    // old or altered copy of ours, whose `edit * ask` would turn a later agent's deny into an ask.
    // Over-restricts an own allow after an agent's deny, never under. `changed`: ours were not found
    // once; it stays while the marker does, and while this window remembers it (a lost marker, R9).
    const mine = this.wrote.get(sessionID);
    const changed = !found || marker?.changed === true || mine?.changed === true;
    const ours = editRulesFor(effectiveRules(agentRules, strictOwn(own)));
    const intact =
      marker !== undefined && found && endsWith(current, marker.rules) && marker.agent === agent;
    // A marker that lost `changed` while this window remembers it gets it back (R9).
    if (intact && sameRules(marker.rules, ours) && (marker.changed === true || !changed)) {
      return { kind: 'none' };
    }
    const foreign =
      marker !== undefined && found && (mine === undefined || !sameRules(mine.rules, marker.rules));
    if (intact && foreign && atLeastAsStrict(marker.rules, ours)) return { kind: 'accept', agent };
    return {
      kind: 'write',
      agent,
      own,
      ours,
      changed,
      // A fight only if this window's last write (or rules of another window it left) was for this
      // agent too: after an agent switch the other window's rules are a switch (N10); two windows
      // that resolve different agents for one session do count (R6).
      foreign: foreign && this.lastAgent.get(sessionID) === agent,
    };
  }

  /**
   * The rules of a session for its agent, written unless they are there already; `enter`: with the
   * mode "per change" in the same `PATCH` (#375).
   */
  private async writeRules(
    sessionID: string,
    why: 'enter' | 'sync',
    only?: (metadata: unknown) => boolean,
  ): Promise<WriteResult> {
    const session = this.deps.store.session(sessionID);
    if (!session) throw new RulesError('unset', 'The session is not known');
    const catalog = await this.catalog(session.directory ?? this.deps.rootFolder());
    let written = undefined as Written | undefined;
    let accepted = undefined as string | undefined;
    let moded = false;
    let refused = false;
    await this.deps.writer.write(sessionID, (record) => {
      // The mode went meanwhile (a switch back, a leave): nothing to write (M2).
      if (this.disposed || !this.wantsRules(sessionID, record.metadata)) return undefined;
      if (only !== undefined && !only(record.metadata)) {
        refused = true;
        return undefined;
      }
      const hasMode = isPerChange(record.metadata);
      // A switch of this window on its way, the record without the mode yet: the switch's own write
      // puts the rules there with the mode (#375); rules without it could be taken for a leftover.
      if (why === 'sync' && !hasMode) return undefined;
      const plan = this.plan(sessionID, record, catalog);
      if (plan.kind === 'accept') accepted = plan.agent;
      const addMode = why === 'enter' && !hasMode;
      if (plan.kind !== 'write') {
        if (!addMode) return undefined;
        // The rules are right already: the mode goes with the list as read (`plan` read it whole).
        moded = true;
        return {
          permissions: parseRules(record.permissions ?? []) ?? [],
          metadata: withReview(record.metadata, 'perChange') as NonNullable<
            UpdateSessionBody['metadata']
          >,
        };
      }
      // Another window wrote other rules after ours: overwrite them a few times, then stop (M6).
      if (why === 'sync' && plan.foreign) {
        const now = this.now();
        const recent = (this.overwrites.get(sessionID) ?? []).filter((at) => now - at < MINUTE_MS);
        if (recent.length >= MAX_OVERWRITES) {
          throw new RulesError('contested', 'Another window writes other review rules');
        }
        this.overwrites.set(sessionID, [...recent, now]);
      }
      const next: Marker = plan.changed
        ? { agent: plan.agent, rules: plan.ours, changed: true }
        : { agent: plan.agent, rules: plan.ours };
      if (!markerFits(next)) throw new RulesError('unset', 'Too many rules for the marker');
      written = { agent: plan.agent, rules: plan.ours, changed: plan.changed };
      moded = addMode;
      const metadata = withMarker(record.metadata, next);
      return {
        permissions: [...plan.own, ...plan.ours],
        metadata: (addMode ? withReview(metadata, 'perChange') : metadata) as NonNullable<
          UpdateSessionBody['metadata']
        >,
      };
    });
    if (moded) this.deps.log.debug(`Wrote the review mode perChange of session ${sessionID}`);
    // Rules of another window left as they are count as this window's last for the agent (R6).
    if (accepted !== undefined) this.lastAgent.set(sessionID, accepted);
    if (refused) return 'refused';
    if (written === undefined) return moded ? 'wrote' : 'none';
    this.wrote.set(sessionID, written);
    this.lastAgent.set(sessionID, written.agent);
    this.deps.log.debug(
      `Wrote ${String(written.rules.length)} review rules of session ${sessionID}`,
    );
    return 'wrote';
  }

  /** The catalog of a location: read once per change of the agents or the config. */
  private catalog(directory: string): Promise<Catalog> {
    const known = this.catalogs.get(directory);
    if (known) return known;
    const read = this.readCatalog(directory);
    this.catalogs.set(directory, read);
    read.then(
      (catalog) => {
        if (this.catalogs.get(directory) === read) this.resolved.set(directory, catalog);
      },
      () => {
        if (this.catalogs.get(directory) === read) this.catalogs.delete(directory);
      },
    );
    return read;
  }

  private async readCatalog(directory: string): Promise<Catalog> {
    const read = async () => {
      const client = this.deps.client();
      if (!client) throw new RulesError('unset', 'Not connected to OpenCode');
      const [agents, config] = await Promise.all([
        client.agents(directory),
        client.config(directory),
      ]);
      return { agents, config };
    };
    // Whether the catalog had loaded before the request went (N2): one that loads while it is on its
    // way may not be in its answer.
    let seen = this.agentsSeen;
    let { agents, config } = await read();
    if (seen || catalogAgrees(agents, config)) return catalogOf(agents, config);
    // Asking for the agents started the load; it ends with `agent.updated`.
    await this.waitForAgents();
    seen = this.agentsSeen;
    ({ agents, config } = await read());
    if (seen || catalogAgrees(agents, config)) return catalogOf(agents, config);
    // Still not loaded, or the entries differ from the config for a harmless reason: the config's
    // denies are added (M4); `agent.updated` reads the catalog again.
    this.deps.log.debug('The agent catalog has not loaded: the config denies are added');
    return catalogOf(agents, config, true);
  }

  /** Resolves on the next `agent.updated`, or after `CATALOG_WAIT_MS`. */
  private waitForAgents(): Promise<void> {
    if (this.agentsSeen || this.disposed) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.agentWaiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, this.deps.catalogWaitMs ?? CATALOG_WAIT_MS);
      this.agentWaiters.add(wake);
    });
  }

  /** The delay of retry number `attempt` (0 first). */
  private delay(attempt: number): number {
    return Math.min((this.deps.retryMs ?? RETRY_BASE_MS) * 2 ** attempt, RETRY_MAX_MS);
  }

  /**
   * Makes the rules of a session that wants them right, unless the store shows them right already;
   * one sync per session at a time, and one more after it if asked for meanwhile.
   */
  private sync(sessionID: string, force = false): void {
    if (this.disposed || !PER_CHANGE.enabled) return;
    const session = this.deps.store.session(sessionID);
    if (!session || !this.wantsRules(sessionID, session.metadata)) return;
    // Not in the record yet: a switch of this window writes the rules with the mode (#375); its
    // metadata update syncs the session again.
    if (!isPerChange(session.metadata)) return;
    if (this.contested.has(sessionID) && !force) return;
    if (this.syncing.has(sessionID)) {
      this.again.add(sessionID);
      return;
    }
    if (!force && this.looksRight(session)) return;
    this.syncing.add(sessionID);
    void this.run(sessionID, () => this.writeRules(sessionID, 'sync'))
      .then(
        () => {
          this.told.delete(sessionID);
          this.attempts.delete(sessionID);
        },
        (error: unknown) => {
          // The mode went meanwhile, or the session: nothing to tell.
          const now = this.deps.store.session(sessionID);
          if (!now || !this.wantsRules(sessionID, now.metadata)) return;
          this.deps.log.warn(
            `Writing the review rules of session ${sessionID} failed: ${typeOf(error)}`,
          );
          if (error instanceof RulesError && error.reason === 'contested') {
            this.contested.add(sessionID);
            this.fail(sessionID, error);
            return;
          }
          this.fail(sessionID, new RulesError('unset', 'The review rules could not be set'));
          this.retryLater(sessionID);
        },
      )
      .finally(() => {
        this.syncing.delete(sessionID);
        if (this.again.delete(sessionID)) this.sync(sessionID);
      });
  }

  /** Tries a failed sync again after a growing delay, then every `RETRY_MAX_MS` (M4, N5). */
  private retryLater(sessionID: string): void {
    const attempt = this.attempts.get(sessionID) ?? 0;
    if (this.retryTimers.has(sessionID) || this.disposed) return;
    this.attempts.set(sessionID, attempt + 1);
    this.retryTimers.set(
      sessionID,
      setTimeout(() => {
        this.retryTimers.delete(sessionID);
        this.sync(sessionID, true);
      }, this.delay(attempt)),
    );
  }

  /** Whether the store shows the session's rules right: a write would change nothing. */
  private looksRight(session: SessionRecord): boolean {
    const resolved = this.resolved.get(session.directory ?? this.deps.rootFolder());
    if (resolved === undefined || markerOf(session.metadata) === undefined) return false;
    try {
      return this.plan(session.id, session, resolved).kind !== 'write';
    } catch {
      return false;
    }
  }

  /** Reports a session once per reason, with the others of the same tick. */
  private fail(sessionID: string, error: RulesError): void {
    if (this.told.get(sessionID) === error.reason) return;
    this.told.set(sessionID, error.reason);
    this.pendingFailures.set(sessionID, error.reason);
    if (this.failuresScheduled) return;
    this.failuresScheduled = true;
    queueMicrotask(() => {
      this.failuresScheduled = false;
      const failures = this.pendingFailures;
      this.pendingFailures = new Map();
      for (const reason of ['unset', 'changed', 'left', 'contested'] as const) {
        const ids = [...failures].filter(([, why]) => why === reason).map(([id]) => id);
        if (ids.length === 0) continue;
        for (const listener of [...this.failListeners]) listener(ids, reason);
      }
    });
  }

  /** Every session that wants its rules, checked again (at most once per `RECHECK_INTERVAL_MS`). */
  private recheckSoon(): void {
    if (this.recheckTimer !== undefined || this.disposed) return;
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = undefined;
      for (const session of this.deps.store.sessions()) this.sync(session.id);
    }, this.deps.recheckMs ?? RECHECK_INTERVAL_MS);
  }

  /** Forgets the catalogs read (the agents or the config changed). */
  private forgetCatalogs(): void {
    this.generation++;
    this.catalogs = new Map();
    this.resolved.clear();
  }

  private storeChanged(change: StoreChange): void {
    if (this.disposed || !PER_CHANGE.enabled) return;
    const { store } = this.deps;
    // `once` answers first: a call's success comes after its request's reply (P2).
    for (const settled of change.settled) {
      const { source, sessionID } = settled.request;
      if (settled.how === 'once' && source)
        this.remember(this.onceCalls, callKey(sessionID, source.toolID));
    }
    if (change.reset) {
      // A resync, also after a new instance: the catalog may not have loaded.
      this.agentsSeen = false;
      this.forgetCatalogs();
      for (const timer of this.retryTimers.values()) clearTimeout(timer);
      this.retryTimers.clear();
      this.attempts.clear();
      this.contested.clear();
      this.overwrites.clear();
      for (const id of [...this.wrote.keys()]) if (!store.session(id)) this.wrote.delete(id);
      for (const id of [...this.lastAgent.keys()])
        if (!store.session(id)) this.lastAgent.delete(id);
      for (const session of store.sessions()) this.sync(session.id);
      // Removals that failed (offline) go again (m3), and our rules left in a session that is not in
      // "per change" any more, also from before a reload (N4) or without the marker (R8), on a later
      // pass (R2): `leave` re-checks the mode and the marker.
      for (const id of [...this.leaveFailed]) if (!store.session(id)) this.leaveFailed.delete(id);
      this.leaveLeftovers();
    }
    if (change.kinds.has('agents')) {
      this.agentsSeen = true;
      this.forgetCatalogs();
      for (const wake of [...this.agentWaiters]) wake();
      this.recheckSoon();
    }
    if (change.kinds.has('config')) {
      this.forgetCatalogs();
      this.recheckSoon();
    }
    if (!change.reset && change.kinds.has('sessions')) {
      for (const id of change.sessionIDs) {
        if (!store.session(id)) {
          this.wrote.delete(id);
          this.lastAgent.delete(id);
          this.leftovers.delete(id);
          this.told.delete(id);
          this.leaveFailed.delete(id);
          this.attempts.delete(id);
          this.overwrites.delete(id);
          this.contested.delete(id);
          const timer = this.retryTimers.get(id);
          if (timer !== undefined) clearTimeout(timer);
          this.retryTimers.delete(id);
          continue;
        }
        // A new child (its own agent), an agent switch, the mode or the rules changed elsewhere.
        this.sync(id);
      }
      // Our rules left with neither the marker nor the mode (another client, a lost update: R8).
      const changed = [...change.sessionIDs]
        .map((id) => store.session(id))
        .filter((session): session is SessionRecord => session !== undefined);
      this.leaveLeftovers(changed, false);
    }
    // Deny checks go again once the agents, the config or the connection changed: a failed one may
    // pass now, a passed one may deny now.
    const retryChecks = change.reset || change.kinds.has('agents') || change.kinds.has('config');
    if (retryChecks || change.kinds.has('permissions') || change.kinds.has('sessions')) {
      this.scanRequests(retryChecks);
    }
    if (change.kinds.has('messages')) {
      for (const id of change.sessionIDs) this.scanWrites(id);
    }
  }

  /**
   * Marks the pending edit requests of held sessions held, forgets those no longer pending, and
   * checks each new held request against its agent's rules (the race); `retry` (the agents, the
   * config or the connection changed): every one checked before again, passed or failed.
   */
  private scanRequests(retry = false): void {
    const pending = new Set<string>();
    for (const request of this.deps.store.permissions()) {
      pending.add(request.id);
      if (!this.held(request)) continue;
      const check = this.checks.get(request.id);
      if (check === undefined) this.startCheck(request.id, 0);
      else if (retry && check.state !== 'checking') {
        clearTimeout(check.timer);
        this.startCheck(request.id, check.attempts);
      }
    }
    for (const id of [...this.heldIDs]) if (!pending.has(id)) this.heldIDs.delete(id);
    for (const [id, check] of [...this.checks]) {
      if (pending.has(id)) continue;
      clearTimeout(check.timer);
      this.checks.delete(id);
    }
  }

  /** Runs the deny check of a held request; a failure keeps it held and tries again later (M3). */
  private startCheck(requestID: string, attempts: number): void {
    const check: Check = { state: 'checking', attempts };
    this.checks.set(requestID, check);
    // The agents or the config changed while it ran: its catalog may be old, so it goes again (N2).
    const generation = this.generation;
    void this.checkAgainstAgent(requestID).then(
      () => {
        if (this.checks.get(requestID) !== check || this.disposed) return;
        if (generation !== this.generation) this.startCheck(requestID, attempts);
        else check.state = 'passed';
      },
      (error: unknown) => {
        if (this.checks.get(requestID) !== check || this.disposed) return;
        if (generation !== this.generation) {
          this.startCheck(requestID, attempts);
          return;
        }
        check.state = 'failed';
        check.attempts = attempts + 1;
        check.stuck = error instanceof RulesError && error.stuck;
        this.deps.log.warn(`Checking held edit request ${requestID} failed: ${typeOf(error)}`);
        check.timer = setTimeout(() => {
          if (this.deps.store.permission(requestID) && this.checks.get(requestID) === check) {
            this.startCheck(requestID, check.attempts);
          }
        }, this.delay(attempts));
      },
    );
  }

  /**
   * The agents a request may have been asked under, the first one the one that must be listed: that
   * of its step if the store has its message. Else the session's, and also the agent our rules were
   * last made for and the parent's (N6: a switch during a step keeps the old agent, P5; a new child
   * runs under its parent's copied rules): a deny under any of them counts (over-restricts).
   */
  private async agentsOf(
    request: PermissionRequest,
    session: SessionRecord,
  ): Promise<(string | undefined)[]> {
    const { store } = this.deps;
    const messageID = request.source?.messageID;
    const kept =
      messageID === undefined
        ? undefined
        : store
            .messages(request.sessionID)
            .find((entry) => entry.kind === 'assistant' && entry.id === messageID);
    let stepAgent = kept?.kind === 'assistant' ? kept.agent : undefined;
    // Not kept (no open chat editor): its message is loaded once; a failure falls back.
    if (stepAgent === undefined && messageID !== undefined) {
      const raw = await this.deps
        .client()
        ?.message?.(request.sessionID, messageID)
        .catch(() => undefined);
      const loaded = raw === undefined ? undefined : parseMessage(raw);
      stepAgent = loaded?.kind === 'assistant' ? loaded.agent : undefined;
    }
    if (stepAgent !== undefined) return [stepAgent];
    const parent = session.parentID === undefined ? undefined : store.session(session.parentID);
    const others = [markerOf(session.metadata)?.agent, parent?.agent].filter(
      (agent): agent is string => agent !== undefined && agent !== session.agent,
    );
    return [session.agent, ...new Set(others)];
  }

  /**
   * F5: rejects a held request that its agent's and its session's own rules deny (`deniesEdit`);
   * one they allow stays held and its check has passed. Fails (the check is tried again) when the
   * agent's rules cannot be read or the reject did not go: the request stays held and cannot be
   * allowed meanwhile (M3).
   */
  private async checkAgainstAgent(requestID: string): Promise<void> {
    const { store, log } = this.deps;
    const request = store.permission(requestID);
    if (!request) return;
    const session = store.session(request.sessionID);
    if (!session) return;
    const catalog = await this.catalog(session.directory ?? this.deps.rootFolder());
    if (this.disposed) return;
    const now = store.session(request.sessionID) ?? session;
    const [first, ...others] = await this.agentsOf(request, now);
    if (this.disposed) return;
    const firstRules = rulesOf(catalog, first);
    if (firstRules === undefined) throw new RulesError('unset', 'The agent is not listed', true);
    const current = parseRules(now.permissions ?? []);
    if (current === undefined) {
      throw new RulesError('unset', 'The session rules are not readable', true);
    }
    const { own } = this.ownOf(request.sessionID, current, markerOf(now.metadata));
    // As the rules are made: the session's own edit rules that do not deny are left out (N1).
    const strict = strictOwn(own);
    const lists = [
      firstRules,
      ...others.map((agent) => (agent === undefined ? [] : (catalog.agents.get(agent) ?? []))),
    ];
    if (
      !lists.some((agentRules) => deniesEdit(effectiveRules(agentRules, strict), request.resources))
    ) {
      return;
    }
    if (!store.permission(request.id) || this.disposed) return;
    const outcome = await this.deps.broker.rejectByRule(request.id, AGENT_DENIED);
    if (outcome === 'failed' || outcome === 'offline') {
      throw new RulesError('unset', 'The reject did not go');
    }
    if (outcome === 'approved') {
      log.info(
        `Rejected held edit request ${request.id} of session ${request.sessionID}: its agent's rules deny it`,
      );
    }
  }

  /** Records the edit tools' successes of a held session without a `once` answer (partial, M5). */
  private scanWrites(sessionID: string): void {
    const { store } = this.deps;
    if (!this.holdsSession(sessionID)) return;
    const messages = store.messages(sessionID);
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - SCANNED_MESSAGES); i--) {
      const message = messages[i];
      if (message?.kind !== 'assistant') continue;
      for (const part of message.parts) {
        if (part.kind !== 'tool' || !EDIT_TOOLS.has(part.name) || part.status !== 'completed') {
          continue;
        }
        const key = callKey(sessionID, part.id);
        if (this.seenCalls.has(key)) continue;
        this.remember(this.seenCalls, key);
        // A call of the history, before this window was there: not seen live.
        if ((part.time.completed ?? 0) < this.startedAt) continue;
        if (this.onceCalls.has(key)) continue;
        const write: ObservedWriteWithoutReview = {
          sessionID,
          messageID: message.id,
          callID: part.id,
          tool: part.name,
          paths: pathsOf(part),
        };
        const turnID = store.runningTurn(sessionID)?.id;
        if (turnID !== undefined) write.turnID = turnID;
        this.recorded.push(write);
        if (this.recorded.length > MAX_RECORDED) this.recorded.shift();
        this.deps.log.info(
          `Edit call ${part.id} of session ${sessionID} wrote ${String(write.paths.length)} files without review`,
        );
        for (const listener of [...this.recordListeners]) listener(write);
      }
    }
  }

  /** Adds to a bounded set of call keys: past `MAX_RECORDED` × 2 the oldest go. */
  private remember(set: Set<string>, key: string): void {
    set.add(key);
    if (set.size <= 2 * MAX_RECORDED) return;
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}
