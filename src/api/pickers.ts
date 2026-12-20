// What the model and agent pickers offer (SPEC-CFG-07, FR-CFG-01, FR-CFG-02): the usable models
// and the agents a person can switch to, read from `GET /api/model`, `/api/provider`,
// `/api/integration` and `/api/agent`, and kept up to date from the catalog events.
//
// What OpenCode 2.4.1–2.4.3 does (`probes-instance` "SPEC-CFG-07 (P8): ..."): the two switch calls
// check nothing (204 for a model that is not set up, one that does not exist, an agent that is
// hidden, subagent-only or unknown), and the turn after fails. So the lists are filtered here:
// - models: not `enabled: false` and of a provider that is set up (`modelUsable`, SPEC-CFG-09);
//   models of a provider that is not set up are not offered, their providers are listed apart so
//   the picker can say so;
// - agents: `mode` `primary` or `all`, and not `hidden` (the internal agents `compaction`, `title`
//   and `summary` are primary and hidden).
// The catalog loads lazily on the instance: the lists are empty until it has, and `agent.updated`,
// `model.updated`, `provider.updated`, `integration.updated` (and the credential events) announce
// it, so the lists are read again on those events and, when empty, a few times after the start.
// No VS Code API here: the unit tests drive it with fakes and fake timers.
import type { StoreChange } from '../store/store';
import { modelOf, type ModelRef } from '../store/model';
import { hasHidden } from '../ui/safeText';
import { CatalogReader } from './catalogReader';
import type { ApiClient, Catalog } from './client';
import type { ConnectionStatus } from './connection';
import { OpenCodeError } from './errors';
import { isRecord, type Json, num, records, str } from './json';
import { abortableSleep, modelUsable, RETRY_DELAYS_MS } from './providers';

/** An agent or model ID longer than this is none OpenCode made (the switch commands refuse it). */
export const MAX_NAME_LENGTH = 256;
/** The agent picker offers at most this many agents; more are no list a person picks from. */
export const MAX_AGENTS = 200;
/** The model picker offers at most this many models (the Quick Pick filters natively and handles 10k+). */
export const MAX_MODELS = 20_000;
/** The not-set-up providers the model picker names at most. */
export const MAX_PROVIDERS = 50;
/** A description, a name or a label from OpenCode is cut after this many characters. */
export const TEXT_LENGTH = 200;
export const DESCRIPTION_LENGTH = 300;

/** An agent of the agent picker. */
export interface PickAgent {
  name: string;
  description?: string;
  /**
   * The model the agent has in the config (`Agent.Info.model`, SPEC-CFG-07 AC-1, #468): the one its
   * first request carries. None for an agent without one (it uses the default model).
   */
  model?: ModelRef;
}

/** A model of the model picker: a usable one. */
export interface PickModel {
  providerID: string;
  id: string;
  name: string;
  providerName: string;
  /** `limit.context`, in tokens. */
  context?: number;
  /** USD per million tokens: the first price without a context tier, else the first. */
  price?: { input: number; output: number };
}

/** A provider whose models exist but cannot be used until the user logs in. */
export interface PickProvider {
  providerID: string;
  name: string;
}

export interface PickModels {
  /** Usable models, by provider name, then model name. */
  models: PickModel[];
  /** Providers with models that are not set up, by name. */
  notSetUp: PickProvider[];
  /** Usable models left out of `models` because of `MAX_MODELS`. */
  moreModels: number;
  /** Providers left out of `notSetUp` because of `MAX_PROVIDERS`. */
  moreProviders: number;
}

/** `text` cut to `max` characters (code points), the last of them "…". */
export function cut(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`;
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** The agents of `GET /api/agent` that the agent picker offers, in the order OpenCode lists them. */
export function agentsOf(listed: readonly Json[]): { agents: PickAgent[]; more: number } {
  return agentsOfMode(listed, 'primary');
}

/**
 * The subagents of `GET /api/agent` that the @-mentions offer (SPEC-CHAT-09, FR-SUB-06, #169): mode
 * `subagent` or `all`, not hidden, without a hidden character in the name (ui/safeText.ts), in the
 * order OpenCode lists them.
 */
export function subagentsOf(listed: readonly Json[]): { agents: PickAgent[]; more: number } {
  return agentsOfMode(listed, 'subagent');
}

function agentsOfMode(
  listed: readonly Json[],
  mode: 'primary' | 'subagent',
): { agents: PickAgent[]; more: number } {
  const agents: PickAgent[] = [];
  const seen = new Set<string>();
  let more = 0;
  for (const entry of listed) {
    const name = str(entry.id);
    if (name === undefined || name === '' || name.length > MAX_NAME_LENGTH) continue;
    // A subagent's name goes into the message as `@name` (#169): one with a hidden character
    // (bidi, zero-width, a Unicode tag) could show as another or carry text nobody sees.
    if (mode === 'subagent' && hasHidden(name)) continue;
    if (entry.mode !== mode && entry.mode !== 'all') continue;
    if (entry.hidden === true || seen.has(name)) continue;
    seen.add(name);
    if (agents.length >= MAX_AGENTS) {
      more++;
      continue;
    }
    const agent: PickAgent = { name };
    const description = str(entry.description)?.trim();
    if (description) agent.description = cut(description, DESCRIPTION_LENGTH);
    // A model without an ID is none (the header would name nothing).
    const model = modelOf(entry.model);
    if (model?.id) agent.model = model;
    agents.push(agent);
  }
  return { agents, more };
}

/** The first price without a context tier, else the first one, as USD per million tokens. */
function priceOf(cost: unknown): PickModel['price'] {
  const tiers = records(cost);
  const flat = tiers.find((tier) => tier.tier === undefined) ?? tiers[0];
  const input = num(flat?.input);
  const output = num(flat?.output);
  return input === undefined || output === undefined ? undefined : { input, output };
}

/** The models the picker offers, and the providers that are not set up (SPEC-CFG-07, SPEC-CFG-09). */
export function modelsOf(catalog: Catalog): PickModels {
  const usable = modelUsable(catalog);
  const providerNames = new Map(
    catalog.providers.map((provider) => [str(provider.id), str(provider.name)]),
  );
  // An empty or blank name is none: the ID stands for it (the list drops a model without a
  // provider name, issue 204).
  const nameOf = (providerID: string) =>
    cut(providerNames.get(providerID)?.trim() || providerID, TEXT_LENGTH);
  const models: PickModel[] = [];
  const missing = new Map<string, PickProvider>();
  for (const entry of catalog.models) {
    const providerID = str(entry.providerID);
    const id = str(entry.id) ?? str(entry.modelID);
    if (providerID === undefined || providerID === '' || providerID.length > MAX_NAME_LENGTH)
      continue;
    if (id === undefined || id === '' || id.length > MAX_NAME_LENGTH) continue;
    if (entry.enabled === false) continue;
    if (!usable(entry)) {
      if (!missing.has(providerID)) {
        missing.set(providerID, { providerID, name: nameOf(providerID) });
      }
      continue;
    }
    const model: PickModel = {
      providerID,
      id,
      name: cut(str(entry.name)?.trim() || id, TEXT_LENGTH),
      providerName: nameOf(providerID),
    };
    const limit = isRecord(entry.limit) ? num(entry.limit.context) : undefined;
    if (limit !== undefined && limit > 0) model.context = limit;
    const price = priceOf(entry.cost);
    if (price) model.price = price;
    models.push(model);
  }
  models.sort(
    (a, b) =>
      collator.compare(a.providerName, b.providerName) ||
      collator.compare(a.name, b.name) ||
      collator.compare(a.id, b.id),
  );
  const notSetUp = [...missing.values()].sort((a, b) => collator.compare(a.name, b.name));
  return {
    models: models.slice(0, MAX_MODELS),
    notSetUp: notSetUp.slice(0, MAX_PROVIDERS),
    moreModels: Math.max(0, models.length - MAX_MODELS),
    moreProviders: Math.max(0, notSetUp.length - MAX_PROVIDERS),
  };
}

/**
 * How a session's model reads in the header and the toolbar: the catalog's name of the model, else
 * its ID, and the variant in brackets unless it is `default` (what a switch without a variant
 * leaves, P8). Undefined for no model.
 */
export function modelLabel(
  ref: ModelRef | undefined,
  models: readonly PickModel[],
): string | undefined {
  if (!ref || ref.id === '') return undefined;
  const known = models.find((model) => model.providerID === ref.providerID && model.id === ref.id);
  const name = known?.name ?? cut(ref.id, TEXT_LENGTH);
  return ref.variant && ref.variant !== 'default'
    ? `${name} (${cut(ref.variant, TEXT_LENGTH)})`
    : name;
}

/**
 * The provider of a session's model as the header and the tooltip name it: the catalog's name of
 * the provider of the model, cut to `TEXT_LENGTH`. Undefined for no model, or one the catalog does
 * not list (its provider is then not known by name).
 */
export function providerLabel(
  ref: ModelRef | undefined,
  models: readonly PickModel[],
): string | undefined {
  if (!ref || ref.id === '') return undefined;
  const known = models.find((model) => model.providerID === ref.providerID && model.id === ref.id);
  const name = known?.providerName.trim();
  return name ? cut(name, TEXT_LENGTH) : undefined;
}

/**
 * The agent after `current` in the list, wrapping round (SPEC-CFG-07 decision 1a.2: Build and
 * Plan); the first one when `current` is not in it. Undefined when there is no other one.
 */
export function nextAgent(
  agents: readonly PickAgent[],
  current: string | undefined,
): string | undefined {
  if (agents.length === 0) return undefined;
  const at = agents.findIndex((agent) => agent.name === current);
  const next = agents[(at + 1) % agents.length]?.name;
  return next !== undefined && next !== current ? next : undefined;
}

/** What `PickerCatalog` shows of the catalog: one object, so a change is one comparison. */
export interface PickerState {
  agents: readonly PickAgent[];
  /** Agents left out because of `MAX_AGENTS`. */
  moreAgents: number;
  /**
   * The subagents the @-mentions offer (`subagentsOf`, at most `MAX_AGENTS`; #169). Never set: none
   * read yet.
   */
  subagents?: readonly PickAgent[];
  models: PickModels;
  /** At least one read ended, the lists are what OpenCode answered (they may be empty). */
  loaded: boolean;
}

export interface PickerCatalogOptions {
  connection: {
    readonly status: ConnectionStatus;
    readonly client: ApiClient | undefined;
    onDidChangeState(listener: (status: ConnectionStatus) => void): { dispose(): void };
  };
  store: { onDidChange(listener: (change: StoreChange) => void): { dispose(): void } };
  /** The session root folder: the location whose catalog is read (SPEC-INST-12). */
  directory(): string;
  log: { debug(message: string): void; warn(message: string): void };
  /**
   * The reader of the catalog that the provider check shares (#189): both read at the same
   * moments, so they make one set of requests. Without one the pickers read on their own.
   */
  reader?: CatalogReader;
  /** Overrides for the tests. */
  retryDelaysMs?: readonly number[];
  debounceMs?: number;
}

/** Catalog events come in bursts: they start one read after this. */
export const PICKER_DEBOUNCE_MS = 300;

const EMPTY: PickerState = {
  agents: [],
  moreAgents: 0,
  models: { models: [], notSetUp: [], moreModels: 0, moreProviders: 0 },
  loaded: false,
};

/** How one read of the lists ended. */
type Outcome =
  /** Both lists are there. */
  | 'full'
  /** Read, but a list is empty: the catalog may still be loading. */
  | 'partial'
  /** It failed (kept what was there) or there is no client. */
  | 'failed'
  /** A newer run (a connection change, a catalog event) or `dispose` made it obsolete. */
  | 'stale';

interface Reading {
  run: number;
  done: Promise<Outcome>;
}

/** The read after the one in flight; `started` once the first one is over. */
interface Following extends Reading {
  started: boolean;
}

/**
 * The catalog of the pickers. It reads on connect and, once per burst, on every catalog event; an
 * empty answer (the catalog has not loaded yet) is read again after 1, 2 and 4 s. A failed read
 * keeps what was there. `refresh` reads now, for a picker that opens: it never cancels those
 * re-reads, and callers that overlap share one read that starts after the last of them asked.
 */
export class PickerCatalog {
  private current: PickerState = EMPTY;
  private json = JSON.stringify(EMPTY);
  private run = 0;
  private abort = new AbortController();
  private debounce: ReturnType<typeof setTimeout> | undefined;
  /** The read in flight, and the one that follows it for the callers that came after it began. */
  private reading: Reading | undefined;
  private following: Following | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly subscriptions: { dispose(): void }[];
  private disposed = false;
  private readonly reader: CatalogReader;
  /** The reader the pickers made themselves, to dispose with them. */
  private readonly ownReader: CatalogReader | undefined;

  constructor(private readonly options: PickerCatalogOptions) {
    this.ownReader = options.reader ? undefined : new CatalogReader(options);
    this.reader = options.reader ?? (this.ownReader as CatalogReader);
    this.subscriptions = [
      options.connection.onDidChangeState((status) => this.follow(status)),
      options.store.onDidChange((change) => {
        if (change.kinds.has('catalog') && options.connection.status.state === 'connected') {
          this.schedule();
        }
      }),
    ];
    this.follow(options.connection.status);
  }

  get state(): PickerState {
    return this.current;
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * Reads the lists now (one try); resolves when a read that began after this call is done, also
   * when it failed. A read in flight is not cancelled: the re-reads of an empty catalog go on, and
   * callers that overlap share one read, so each of them sees data at least as new as its call.
   */
  async refresh(): Promise<void> {
    for (;;) {
      if (this.disposed || this.options.connection.status.state !== 'connected') return;
      const run = this.run;
      let outcome = await this.readAfterNow(run, this.abort.signal);
      // Calls that came while it was in flight asked for a newer read: wait for the last of them,
      // so that no caller returns before the newest data is in.
      for (let seen = this.following; outcome !== 'stale' && seen?.run === run;) {
        outcome = await seen.done;
        seen = this.following === seen ? undefined : this.following;
      }
      // `stale`: a catalog event or a connection change cut the read; the new run is read next.
      if (outcome !== 'stale') return;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.ownReader?.dispose();
    this.listeners.clear();
  }

  private follow(status: ConnectionStatus): void {
    if (this.disposed) return;
    this.cancel();
    if (status.state === 'connected') {
      void this.read(this.run, this.abort.signal);
    } else {
      // Not connected: what was read stays until the next connection reads it again.
      this.set({ ...this.current, loaded: false });
    }
  }

  private cancel(): void {
    this.run++;
    clearTimeout(this.debounce);
    this.debounce = undefined;
    this.abort.abort();
    this.abort = new AbortController();
  }

  private schedule(): void {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      this.cancel();
      void this.read(this.run, this.abort.signal);
    }, this.options.debounceMs ?? PICKER_DEBOUNCE_MS);
  }

  /** The reads of one run: the first now, then after each delay while a list is empty. */
  private async read(run: number, signal: AbortSignal): Promise<void> {
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      const outcome = await this.readJoining(run, signal);
      if (outcome !== 'partial') return;
      const delay = delays[attempt];
      if (delay === undefined) return;
      await abortableSleep(delay, signal);
      if (run !== this.run) return;
      // A `refresh` filled both lists while this one slept.
      const { loaded, agents, models } = this.current;
      if (loaded && agents.length > 0 && models.models.length > 0) return;
    }
  }

  /** The read in flight of this run, else a new one: for a read that wants data, not a fresh one. */
  private readJoining(run: number, signal: AbortSignal): Promise<Outcome> {
    return this.reading?.run === run ? this.reading.done : this.start(run, signal);
  }

  /**
   * A read that begins after this call: a new one when none is in flight, else the one after the
   * read in flight (it may have asked OpenCode before the caller's change). All callers that come
   * while it is in flight share that one follow-up read.
   */
  private readAfterNow(run: number, signal: AbortSignal): Promise<Outcome> {
    const reading = this.reading;
    if (reading?.run !== run) return this.start(run, signal, true);
    const waiting = this.following;
    if (waiting?.run === run && !waiting.started) return waiting.done;
    const following: Following = {
      run,
      started: false,
      done: reading.done
        .then((): Outcome | Promise<Outcome> => {
          following.started = true;
          // A cancelled or disposed run starts nothing: its callers go round again.
          return run === this.run ? this.start(run, signal, true) : 'stale';
        })
        .finally(() => {
          if (this.following === following) this.following = undefined;
        }),
    };
    this.following = following;
    return following.done;
  }

  /** `fresh`: a caller asked for newer data, so a catalog read in flight (the check's) is not joined. */
  private start(run: number, signal: AbortSignal, fresh = false): Promise<Outcome> {
    const reading: Reading = {
      run,
      done: this.fetch(run, signal, fresh).finally(() => {
        if (this.reading === reading) this.reading = undefined;
      }),
    };
    this.reading = reading;
    return reading.done;
  }

  /** One read of both lists. Never rejects. */
  private async fetch(run: number, signal: AbortSignal, fresh: boolean): Promise<Outcome> {
    const client = this.options.connection.client;
    if (!client) return 'failed';
    try {
      const directory = this.options.directory();
      const [catalog, listed] = await Promise.all([
        this.reader.read(client, directory, signal, { fresh }),
        client.agents(directory, signal),
      ]);
      if (run !== this.run) return 'stale';
      const { agents, more } = agentsOf(listed);
      const models = modelsOf(catalog);
      const subagents = subagentsOf(listed).agents;
      this.set({ agents, moreAgents: more, subagents, models, loaded: true });
      return agents.length > 0 && models.models.length > 0 ? 'full' : 'partial';
    } catch (error) {
      if (run !== this.run) return 'stale';
      this.options.log.warn(
        `Reading the model and agent lists failed: ${error instanceof OpenCodeError ? `${error.type} (${String(error.status)})` : String(error)}`,
      );
      return 'failed';
    }
  }

  private set(state: PickerState): void {
    const json = JSON.stringify(state);
    if (json === this.json) return;
    this.json = json;
    this.current = state;
    for (const listener of [...this.listeners]) listener();
  }
}
