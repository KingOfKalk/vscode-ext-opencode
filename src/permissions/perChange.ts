// Review mode "per change", the broker side (SPEC-PERM-06, SPEC-CHG-11; FR-CHG-21, FR-PERM-09,
// FR-CHG-17.2; #357): the session rules that make OpenCode ask for every edit, and the edit requests
// held for review. Behind the gate `PER_CHANGE` (modes.ts): with it off nothing counts as "per
// change", so nothing here writes, holds or rejects anything. The review cards that answer held
// requests are #358's; until then a held request simply stays pending.
//
// The rules (editRules.ts): a session in "per change" gets, after its own rules, `edit * ask` and a
// copy of every edit rule of its agent and of its own rules, `allow` turned into `ask`. They are
// written in one `PATCH` with the marker `vscodeExt.perChange {agent, rules}`, read-modify-write
// through the metadata writer (one write per session at a time, the record read right before):
// - a switch to "per change" writes the rules of the session, then its mode, then each descendant
//   the same way, parents first (reviewModes.ts); a failed rule write leaves the mode as it was;
// - a switch away writes the mode, then restores the rules exactly (AC-3): the marker's rules go
//   while they are still the last rules of the list; else another client changed the list after
//   them, and they are left and the user is told (F6: edits keep asking, over-hold never under);
// - a session that has the mode (set by another window or client, a child OpenCode copied it into,
//   a resync) gets its rules written here: on `session.created` (a child's own agent),
//   `session.agent.selected`, a change of its rules or metadata, `agent.updated` and
//   `config.updated` (every such session again, at most once a second), and a resync. Only what
//   differs is written, so a second window writes nothing once the rules match. A session whose
//   rules this window cannot write is reported once ("Edits of … are not held"), with Retry.
//
// The agent's rules come from its `GET /api/agent` entry, which holds the config's rules once the
// agent catalog has loaded (it loads on demand and then sends `agent.updated`; before that an entry
// can lack the config's rules: `probes-per-change` P3). So the entry counts only after an
// `agent.updated` since the last resync, or if it agrees with `GET /api/config` (every agent a
// config document names is listed, every top-level rule of a document is in the entry); else the
// extension waits for `agent.updated` (`CATALOG_WAIT_MS`) and then gives up (not written).
//
// Held requests (F16, SPEC-CHG-11): an `edit` request of a session whose edits are held (it has
// the mode, or a switch of this window to it is on its way) is held from the moment it is seen, and
// stays held after a switch away, until it is no longer pending. Grants, unattended mode and the
// broker's automatic replies never answer a held request (grants.ts, unattended.ts, broker.ts).
//
// The race (F5): a child copies its parent's rules, made for the parent's agent, and can ask
// before its own are written (14–47 ms, P4); an agent switch or a config change leaves the same gap.
// So every held request is checked here against its session's agent and own rules
// (`deniesEdit`, OpenCode's matcher): where they deny the edit it is answered `reject` with
// "Edits are not allowed for this agent." An edit the rules allow stays held.
//
// "Written without review": an edit tool's success in a session whose edits are held, with no
// request of that call answered `once` (by anyone), is recorded (session, turn, call, paths) for
// the review states of #359; logs name IDs and counts, never a path or a rule.
//
// No VS Code API here: the unit tests drive it with a real store and fakes.
import { isRecord, type Json, records, str } from '../api/json';
import type { UpdateSessionBody } from '../api/client';
import type { Message, PermissionRequest, SessionRecord, ToolPart } from '../store/model';
import type { StoreChange } from '../store/state';
import type { AutoOutcome } from './broker';
import {
  deniesEdit,
  EDIT_ACTION,
  editRulesFor,
  effectiveRules,
  type MatchOptions,
  markerFits,
  type Marker,
  markerOf,
  parseRules,
  type Rule,
  sameRules,
  withMarker,
  withOurRules,
  withoutOurRules,
} from './editRules';
import { isPerChange, type MetadataWriter, PER_CHANGE } from './modes';

/** The reject message of a held edit its agent's rules deny (the race, F5); the agent reads it. */
export const AGENT_DENIED = 'Edits are not allowed for this agent.';

/** `agent.updated` and `config.updated` check every session again at most this often (ms). */
export const RECHECK_INTERVAL_MS = 1000;

/** How long a rule write waits for the agent catalog to load (`agent.updated`), in ms. */
export const CATALOG_WAIT_MS = 10_000;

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

/** Why the rules of a session are not as they should be. */
export type RulesFailure =
  /** They could not be written (offline, refused, the catalog did not load, the agent is unknown). */
  | 'unset'
  /** Another client changed the rules after ours: they were left (F6). */
  | 'changed';

/** A rule write or removal that did not happen, and why. */
export class RulesError extends Error {
  constructor(
    readonly reason: RulesFailure,
    message: string,
  ) {
    super(message);
    this.name = 'RulesError';
  }
}

/** An edit tool's success in a "per change" session without a held request answered `once`. */
export interface WrittenWithoutReview {
  sessionID: string;
  /** The turn it ran in (the user message that started it), if the store knows it. */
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
  /** Whether the session's edits are held now (`ReviewModes.perChange`). */
  holds(sessionID: string): boolean;
  /** The workspace folder: the location of a session that names none. */
  rootFolder(): string;
  log: { debug(message: string): void; info(message: string): void; warn(message: string): void };
  /** OpenCode matches case-insensitively on Windows (`process.platform === "win32"`). */
  ignoreCase?: boolean;
  catalogWaitMs?: number;
  recheckMs?: number;
  /** The time in ms (default `Date.now`): writes seen after this object began are recorded. */
  now?: () => number;
}

/** The agents of a location with their rules, and the agent a session without one runs. */
interface Catalog {
  agents: Map<string, Rule[]>;
  defaultAgent: string;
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
 * every agent a document names (and does not disable) is listed, and every agent's rules hold every
 * top-level rule of every document. A document whose rules cannot be read never agrees.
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
      if (!listed.has(name)) return false;
    }
    const rules = info.permissions === undefined ? [] : parseRules(info.permissions);
    if (rules === undefined) return false;
    for (const keys of listed.values()) {
      if (!rules.every((rule) => keys.has(JSON.stringify(rule)))) return false;
    }
  }
  return true;
}

/** The catalog of an agent list and the config documents. */
function catalogOf(agents: readonly Json[], config: readonly Json[]): Catalog {
  const byID = new Map<string, Rule[]>();
  for (const agent of agents) {
    const id = str(agent.id);
    const rules = parseRules(agent.permissions);
    if (id !== undefined && rules !== undefined) byID.set(id, rules);
  }
  let defaultAgent = DEFAULT_AGENT;
  // Lowest priority first: the last document that names one wins.
  for (const entry of config) {
    if (entry.type !== 'document' || !isRecord(entry.info)) continue;
    const named = str(entry.info.default_agent);
    if (named !== undefined && named !== '') defaultAgent = named;
  }
  return { agents: byID, defaultAgent };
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
  /** The held requests checked against their agent's rules (the race). */
  private readonly checked = new Set<string>();
  /** The catalog of each location, as read since the last change of the agents or the config. */
  private catalogs = new Map<string, Promise<Catalog>>();
  /** The same catalogs once read, for `looksRight` (which reads nothing of its own). */
  private readonly resolved = new Map<string, Catalog>();
  /** An `agent.updated` came since the last resync: the catalog has loaded. */
  private agentsSeen = false;
  private readonly agentWaiters = new Set<() => void>();
  /** The sessions whose rules are being written, and those to write again after that. */
  private readonly syncing = new Set<string>();
  private readonly again = new Set<string>();
  /** The sessions whose rules this window wrote (their marker may not have come back yet). */
  private readonly wrote = new Set<string>();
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
  private readonly recorded: WrittenWithoutReview[] = [];
  private readonly recordListeners = new Set<(write: WrittenWithoutReview) => void>();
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
      this.scanRequests();
    });
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    if (this.recheckTimer !== undefined) clearTimeout(this.recheckTimer);
    for (const wake of [...this.agentWaiters]) wake();
    this.failListeners.clear();
    this.recordListeners.clear();
  }

  private get match(): MatchOptions {
    return { ignoreCase: this.deps.ignoreCase === true };
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * Whether a request is held for review (F16, SPEC-CHG-11): an `edit` request of a session whose
   * edits are held when it is first seen, and from then on until it is no longer pending.
   */
  held(request: PermissionRequest): boolean {
    if (!PER_CHANGE.enabled || request.action !== EDIT_ACTION) return false;
    if (this.heldIDs.has(request.id)) return true;
    if (!this.deps.holds(request.sessionID)) return false;
    this.heldIDs.add(request.id);
    return true;
  }

  /** The writes without review recorded for a session, oldest first (copies). */
  writtenWithoutReview(sessionID: string): WrittenWithoutReview[] {
    return this.recorded
      .filter((write) => write.sessionID === sessionID)
      .map((write) => ({ ...write, paths: [...write.paths] }));
  }

  /** Called with each write without review as it is recorded (#359). */
  onDidRecord(listener: (write: WrittenWithoutReview) => void): { dispose(): void } {
    this.recordListeners.add(listener);
    return { dispose: () => this.recordListeners.delete(listener) };
  }

  /**
   * Called with sessions whose rules are not as they should be: `unset` for a session that has the
   * mode but whose rules this window could not write, `changed` for rules left after a switch away
   * because another client changed the list. Once per session and reason until its rules are right.
   */
  onDidFail(listener: (sessionIDs: readonly string[], reason: RulesFailure) => void): {
    dispose(): void;
  } {
    this.failListeners.add(listener);
    return { dispose: () => this.failListeners.delete(listener) };
  }

  /**
   * Writes the rules of a session switched to "per change" (`ReviewModes.set`): for its agent, after
   * its own rules. Rejects (`RulesError`) when they could not be written; then the mode must not be.
   */
  async enter(sessionID: string): Promise<void> {
    if (!PER_CHANGE.enabled) throw new RulesError('unset', 'Review mode "per change" is off');
    await this.writeRules(sessionID);
    this.told.delete(sessionID);
  }

  /**
   * Restores the rules of a session switched away from "per change" (`ReviewModes.set`): the marker's
   * rules go while they are still the last ones (AC-3). Rules another client changed after them are
   * left, and the user is told (F6). A session without a marker of this extension is left alone.
   */
  async leave(sessionID: string): Promise<void> {
    const session = this.deps.store.session(sessionID);
    if (!this.wrote.has(sessionID) && markerOf(session?.metadata) === undefined) return;
    try {
      await this.deps.writer.write(sessionID, (record) => {
        const marker = markerOf(record.metadata);
        if (marker === undefined) return undefined;
        const current = record.permissions === undefined ? [] : parseRules(record.permissions);
        const own = current === undefined ? undefined : withoutOurRules(current, marker);
        // Not ours alone at the end any more, or once not (the earlier ones are in the list): left.
        if (own === undefined || marker.changed) {
          throw new RulesError('changed', 'The session rules were changed after ours');
        }
        return {
          permissions: own,
          metadata: withMarker(record.metadata, undefined) as NonNullable<
            UpdateSessionBody['metadata']
          >,
        };
      });
      this.wrote.delete(sessionID);
      this.told.delete(sessionID);
      this.deps.log.debug(`Removed the review rules of session ${sessionID}`);
    } catch (error) {
      this.deps.log.warn(
        `Removing the review rules of session ${sessionID} failed: ${typeOf(error)}`,
      );
      if (error instanceof RulesError && error.reason === 'changed') this.fail(sessionID, error);
      throw error;
    }
  }

  /** Retry of the warning: writes the rules of these sessions again where they have the mode. */
  retry(sessionIDs: readonly string[]): void {
    for (const id of sessionIDs) {
      this.told.delete(id);
      this.sync(id, true);
    }
  }

  /** The rules of a session for its agent, written unless they are there already. */
  private async writeRules(sessionID: string): Promise<void> {
    const session = this.deps.store.session(sessionID);
    if (!session) throw new RulesError('unset', 'The session is not known');
    const catalog = await this.catalog(session.directory ?? this.deps.rootFolder());
    let count = 0;
    let written = false;
    await this.deps.writer.write(sessionID, (record) => {
      const agent = str(record.agent) ?? catalog.defaultAgent;
      const agentRules = catalog.agents.get(agent);
      if (agentRules === undefined) {
        throw new RulesError('unset', 'The agent of the session is not listed');
      }
      const current = record.permissions === undefined ? [] : parseRules(record.permissions);
      if (current === undefined)
        throw new RulesError('unset', 'The session rules are not readable');
      const marker = markerOf(record.metadata);
      // Ours are taken out while they are the last rules; else (F6) the whole list is the
      // session's own, ours go after it again (edits keep asking), and the marker says so:
      // leaving then leaves the rules and warns.
      const tail = marker === undefined ? undefined : withoutOurRules(current, marker);
      const own = tail ?? current;
      const changed = marker !== undefined && (marker.changed === true || tail === undefined);
      const ours = editRulesFor(effectiveRules(agentRules, own), this.match);
      count = ours.length;
      if (
        marker !== undefined &&
        tail !== undefined &&
        marker.agent === agent &&
        sameRules(marker.rules, ours)
      ) {
        return undefined;
      }
      const next: Marker = changed ? { agent, rules: ours, changed: true } : { agent, rules: ours };
      if (!markerFits(next)) throw new RulesError('unset', 'Too many rules for the marker');
      written = true;
      return {
        permissions: withOurRules(own, ours),
        metadata: withMarker(record.metadata, next) as NonNullable<UpdateSessionBody['metadata']>,
      };
    });
    if (!written) return;
    this.wrote.add(sessionID);
    this.deps.log.debug(`Wrote ${String(count)} review rules of session ${sessionID}`);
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
    let { agents, config } = await read();
    if (!this.agentsSeen && !catalogAgrees(agents, config)) {
      // Asking for the agents started the load; it ends with `agent.updated`.
      await this.waitForAgents();
      ({ agents, config } = await read());
      if (!this.agentsSeen && !catalogAgrees(agents, config)) {
        throw new RulesError('unset', 'The agent catalog has not loaded');
      }
    }
    return catalogOf(agents, config);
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

  /**
   * Makes the rules of a session that has the mode right, unless the store shows them right
   * already; one write per session at a time, and one more after it if asked for meanwhile.
   */
  private sync(sessionID: string, force = false): void {
    if (this.disposed || !PER_CHANGE.enabled) return;
    const session = this.deps.store.session(sessionID);
    if (!session || !isPerChange(session.metadata)) return;
    if (this.syncing.has(sessionID)) {
      this.again.add(sessionID);
      return;
    }
    if (!force && this.looksRight(session)) return;
    this.syncing.add(sessionID);
    void this.writeRules(sessionID)
      .then(
        () => {
          this.told.delete(sessionID);
        },
        (error: unknown) => {
          // The mode went meanwhile, or the session: nothing to tell.
          const now = this.deps.store.session(sessionID);
          if (!now || !isPerChange(now.metadata)) return;
          this.deps.log.warn(
            `Writing the review rules of session ${sessionID} failed: ${typeOf(error)}`,
          );
          this.fail(sessionID, new RulesError('unset', 'The review rules could not be set'));
        },
      )
      .finally(() => {
        this.syncing.delete(sessionID);
        if (this.again.delete(sessionID)) this.sync(sessionID);
      });
  }

  /**
   * Whether the store shows the session's rules right: its marker names its agent, its rules end
   * with the marker's, and they are what its agent's rules (as last read) give.
   */
  private looksRight(session: SessionRecord): boolean {
    const marker = markerOf(session.metadata);
    const current = parseRules(session.permissions ?? []);
    if (marker === undefined || current === undefined) return false;
    const own = withoutOurRules(current, marker);
    if (own === undefined) return false;
    const resolved = this.resolved.get(session.directory ?? this.deps.rootFolder());
    if (resolved === undefined) return false;
    const agent = session.agent ?? resolved.defaultAgent;
    const agentRules = resolved.agents.get(agent);
    if (marker.agent !== agent || agentRules === undefined) return false;
    return sameRules(marker.rules, editRulesFor(effectiveRules(agentRules, own), this.match));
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
      for (const reason of ['unset', 'changed'] as const) {
        const ids = [...failures].filter(([, why]) => why === reason).map(([id]) => id);
        if (ids.length === 0) continue;
        for (const listener of [...this.failListeners]) listener(ids, reason);
      }
    });
  }

  /** Every session that has the mode, checked again (at most once per `RECHECK_INTERVAL_MS`). */
  private recheckSoon(): void {
    if (this.recheckTimer !== undefined || this.disposed) return;
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = undefined;
      for (const session of this.deps.store.sessions()) this.sync(session.id);
    }, this.deps.recheckMs ?? RECHECK_INTERVAL_MS);
  }

  /** Forgets the catalogs read (the agents or the config changed). */
  private forgetCatalogs(): void {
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
      this.checked.clear();
      for (const id of [...this.wrote]) if (!store.session(id)) this.wrote.delete(id);
      for (const session of store.sessions()) this.sync(session.id);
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
          this.told.delete(id);
          continue;
        }
        // A new child (its own agent), an agent switch, the mode or the rules changed elsewhere.
        this.sync(id);
      }
    }
    if (change.reset || change.kinds.has('permissions') || change.kinds.has('sessions')) {
      this.scanRequests();
    }
    if (change.kinds.has('messages')) {
      for (const id of change.sessionIDs) this.scanWrites(id);
    }
  }

  /**
   * Marks the pending edit requests of held sessions held, forgets those no longer pending, and
   * checks each new held request against its agent's rules (the race).
   */
  private scanRequests(): void {
    const pending = new Set<string>();
    for (const request of this.deps.store.permissions()) {
      pending.add(request.id);
      if (!this.held(request) || this.checked.has(request.id)) continue;
      this.checked.add(request.id);
      void this.checkAgainstAgent(request);
    }
    for (const id of [...this.heldIDs]) if (!pending.has(id)) this.heldIDs.delete(id);
    for (const id of [...this.checked]) if (!pending.has(id)) this.checked.delete(id);
  }

  /**
   * F5: rejects a held request that its session's agent and own rules deny (`deniesEdit`); one
   * they allow stays held. A failure to read the agent's rules leaves it held.
   */
  private async checkAgainstAgent(request: PermissionRequest): Promise<void> {
    const { store, log } = this.deps;
    try {
      const session = store.session(request.sessionID);
      if (!session) return;
      const directory = session.directory ?? this.deps.rootFolder();
      const catalog = await this.catalog(directory);
      const agentRules = catalog.agents.get(session.agent ?? catalog.defaultAgent);
      if (agentRules === undefined) return;
      const now = store.session(request.sessionID) ?? session;
      const current = parseRules(now.permissions ?? []) ?? [];
      const marker = markerOf(now.metadata);
      const own = (marker === undefined ? undefined : withoutOurRules(current, marker)) ?? current;
      if (!deniesEdit(effectiveRules(agentRules, own), request.resources, this.match)) return;
      if (!store.permission(request.id)) return;
      const outcome = await this.deps.broker.rejectByRule(request.id, AGENT_DENIED);
      log.info(
        `Rejected held edit request ${request.id} of session ${request.sessionID}: its agent's rules deny it (${outcome})`,
      );
    } catch (error) {
      log.debug(`Checking held edit request ${request.id} failed: ${typeOf(error)}`);
    }
  }

  /** Records the edit tools' successes of a held session without a `once` answer. */
  private scanWrites(sessionID: string): void {
    const { store } = this.deps;
    if (!this.deps.holds(sessionID)) return;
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
        const write: WrittenWithoutReview = {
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
