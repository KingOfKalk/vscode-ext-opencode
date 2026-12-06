// `opencode.session.selectModel`, `selectAgent` and `cycleAgent` (SPEC-CFG-07, FR-CFG-01,
// FR-CFG-02; #165): switching the model and the agent of the session of a chat editor.
//
// - The model picker is a Quick Pick (owner decision 1a.1): native filter and keyboard, fine at 500
//   models. The usable models are grouped by provider (a separator each), with the context limit
//   and the price per million tokens where OpenCode gives them; the providers that are not set up
//   come last, and picking one opens the login. The variant is not an entry (decision 1a.3): a
//   switch sends none, and the label hides `default`.
// - The agent picker is the webview's list (decision 1a.1 is about the model); `selectAgent` without
//   an agent asks the chat editor to open it, with `{agent}` it switches.
// - `cycleAgent` switches to the next agent of the same list (decision 1a.2).
// OpenCode checks nothing a switch names (probe P8), so only what the lists offer is sent. Every
// text of OpenCode in a Quick Pick or a notification goes through `notifyText` (no link, no icon).
// A switch applies from the next model step, also while a turn runs. Logs name session IDs only.
import * as vscode from 'vscode';
import type { ApiClient } from '../api/client';
import { OpenCodeError } from '../api/errors';
import {
  nextAgent,
  type PickAgent,
  type PickerCatalog,
  type PickModel,
  type PickModels,
} from '../api/pickers';
import { COMMANDS } from '../ids';
import type { ModelRef } from '../store/model';
import { notifyText } from '../ui/safeText';
import type { ActionOutcome } from './actions';
import { MAX_AGENT_NAME_LENGTH } from './protocol';
import { sessionChoice, type ViewSource } from './view';

const t = vscode.l10n.t;

/** What the commands need of the chat editors (`ChatEditors` has all of it). */
export interface PickerChats {
  /** The session of the chat editor a command's argument names, else of the active one. */
  chatSession(sessionID: unknown): string | undefined;
  /** The chat editor of the session shows how a switch ended. */
  reportResult(sessionID: string, action: 'model' | 'agent', outcome: ActionOutcome): void;
  /** Asks the chat editor of the session to open its agent picker. */
  openAgentPicker(sessionID: string): void;
}

export interface PickerCommandsDeps {
  store: Pick<ViewSource, 'session' | 'messages'>;
  catalog: Pick<PickerCatalog, 'state' | 'refresh'>;
  /** The client while connected. */
  client(): Pick<ApiClient, 'switchModel' | 'switchAgent'> | undefined;
  chats: PickerChats;
  log: { debug(message: string): void; warn(message: string): void };
  /** The VS Code display language, for the numbers. */
  language(): string;
  /** Overrides the clock for the tests. */
  now?: () => number;
}

/** A Quick Pick item of the model picker. */
interface ModelItem extends vscode.QuickPickItem {
  model?: PickModel;
  /** A provider that is not set up: the item opens the login. */
  login?: true;
}

/**
 * A switch the host sent, until the store shows it (the event may come after the call returns,
 * #41): two quick `cycleAgent` presses go on from the first one's target, not from the same agent.
 */
const INTENT_MS = 3000;

/** The number as VS Code's language writes it; English if the tag is none. */
function numberFormat(language: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  try {
    return new Intl.NumberFormat(language, options);
  } catch {
    return new Intl.NumberFormat('en', options);
  }
}

/** "128K" for 128000, "1M" for 1048576 (in the user's language). */
export function formatContext(tokens: number, language: string): string {
  return numberFormat(language, { notation: 'compact', maximumFractionDigits: 1 }).format(tokens);
}

const PRICE_DECIMALS = 4;
/** The smallest price the display shows; a smaller one that is not 0 reads "< $0.0001". */
const SMALLEST_PRICE = 10 ** -PRICE_DECIMALS;

/** "$3", "$0.15", "$0.075": USD, as many decimals as the price has (at most 4); "< $0.0001" below. */
export function formatPrice(usd: number, language: string): string {
  const format = (value: number) =>
    numberFormat(language, {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 0,
      maximumFractionDigits: PRICE_DECIMALS,
    }).format(value);
  return usd > 0 && usd < SMALLEST_PRICE ? t('< {0}', format(SMALLEST_PRICE)) : format(usd);
}

/** The description of a model: "current", "200K context", "$3 in, $15 out per 1M tokens". */
export function modelDescription(model: PickModel, current: boolean, language: string): string {
  const parts: string[] = [];
  if (current) parts.push(t('current'));
  if (model.context !== undefined) {
    parts.push(t('{0} context', formatContext(model.context, language)));
  }
  if (model.price) {
    parts.push(
      model.price.input === 0 && model.price.output === 0
        ? t('free')
        : t(
            '{0} in, {1} out per 1M tokens',
            formatPrice(model.price.input, language),
            formatPrice(model.price.output, language),
          ),
    );
  }
  return parts.join(' · ');
}

/**
 * The items of the model Quick Pick: a separator and the models of each provider, then the
 * providers that are not set up (SPEC-CFG-07). Every text from OpenCode goes through `notifyText`.
 */
export function modelItems(
  picks: PickModels,
  current: ModelRef | undefined,
  language: string,
): ModelItem[] {
  const items: ModelItem[] = [];
  let provider: string | undefined;
  for (const model of picks.models) {
    if (model.providerID !== provider) {
      provider = model.providerID;
      items.push({
        label: notifyText(model.providerName),
        kind: vscode.QuickPickItemKind.Separator,
      });
    }
    const here = current?.providerID === model.providerID && current.id === model.id;
    const item: ModelItem = {
      label: notifyText(model.name),
      description: modelDescription(model, here, language),
      model,
    };
    // The ID is what a person may type to filter; shown only where it says more than the name.
    if (model.name !== model.id) item.detail = notifyText(model.id);
    items.push(item);
  }
  if (picks.notSetUp.length > 0) {
    items.push({ label: t('Not set up'), kind: vscode.QuickPickItemKind.Separator });
    for (const missing of picks.notSetUp) {
      items.push({
        label: notifyText(missing.name),
        description: t('Log in to use its models'),
        login: true,
      });
    }
  }
  return items;
}

/**
 * The title of the model Quick Pick when the lists were cut (`MAX_MODELS`, `MAX_PROVIDERS`): what
 * is left out, models and providers counted apart. A separator at the end is never drawn, and the
 * filter does not reach what is not in the items, so this says only what is missing.
 */
export function leftOut(picks: PickModels): string | undefined {
  const parts: string[] = [];
  if (picks.moreModels > 0) parts.push(t('{0} more models are not listed.', picks.moreModels));
  if (picks.moreProviders > 0) {
    parts.push(t('{0} more providers that are not set up are not listed.', picks.moreProviders));
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

export class ModelAgentCommands implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[];
  /** The agent the last switch of each session wants, and when. */
  private readonly intents = new Map<string, { agent: string; at: number }>();
  /** The last `cycleAgent` of each session that runs or waits: presses go one after the other. */
  private readonly cycles = new Map<string, Promise<void>>();
  private picking = false;

  constructor(private readonly deps: PickerCommandsDeps) {
    // Like the other session commands: a session ID and `{agent}` are taken from any caller (other
    // extensions run in the same extension host, inside its trust boundary), and only the agents
    // of the list and a session with an open chat editor are switched.
    this.disposables = [
      vscode.commands.registerCommand(COMMANDS.sessionSelectModel, (sessionID?: unknown) =>
        this.selectModel(sessionID),
      ),
      vscode.commands.registerCommand(
        COMMANDS.sessionSelectAgent,
        (sessionID?: unknown, args?: unknown) => this.selectAgent(sessionID, args),
      ),
      vscode.commands.registerCommand(COMMANDS.sessionCycleAgent, (sessionID?: unknown) =>
        this.cycleAgent(sessionID),
      ),
    ];
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    this.intents.clear();
    this.cycles.clear();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * The chat editor's session, or a hint that there is none. A subagent's session has no pickers:
   * its parent chose its model and agent (SPEC-CFG-07).
   */
  private session(sessionID: unknown, hint: string): string | undefined {
    const found = this.deps.chats.chatSession(sessionID);
    const record = found === undefined ? undefined : this.deps.store.session(found);
    if (found === undefined || record === undefined) {
      if (sessionID === undefined) {
        void vscode.window.showInformationMessage(hint);
      }
      return undefined;
    }
    if (record.parentID !== undefined) {
      void vscode.window.showInformationMessage(
        t('The model and the agent cannot be changed in the chat of a subagent.'),
      );
      return undefined;
    }
    return found;
  }

  private notConnected(sessionID: string, action: 'model' | 'agent'): void {
    this.deps.chats.reportResult(sessionID, action, {
      ok: false,
      error: t('Not connected to OpenCode.'),
    });
  }

  /** The text of a failed call, with OpenCode's message where it sent one. */
  private failure(error: unknown): string {
    return error instanceof OpenCodeError
      ? notifyText(error.message || error.type)
      : notifyText(error instanceof Error ? error.message : String(error));
  }

  /** The agent a session uses, counting a switch that the store does not show yet. */
  private currentAgent(sessionID: string): string | undefined {
    const stored = sessionChoice(this.deps.store, sessionID).agent;
    const intent = this.intents.get(sessionID);
    if (intent === undefined) return stored;
    if (this.now() - intent.at > INTENT_MS || stored === intent.agent) {
      this.intents.delete(sessionID);
      return stored;
    }
    return intent.agent;
  }

  // The model

  private async selectModel(arg: unknown): Promise<void> {
    const sessionID = this.session(
      arg,
      t('Open the chat editor of a session to select its model.'),
    );
    if (sessionID === undefined || this.picking) return;
    if (!this.deps.client()) {
      this.notConnected(sessionID, 'model');
      return;
    }
    this.picking = true;
    try {
      // The lists as they are now: a login or a new model since the last event counts.
      await this.deps.catalog.refresh();
      const picks = this.deps.catalog.state.models;
      if (picks.models.length === 0 && picks.notSetUp.length === 0) {
        const login = t('Log in');
        const answer = await vscode.window.showInformationMessage(
          t('OpenCode lists no model yet. Log in to a provider, or try again in a moment.'),
          login,
        );
        if (answer === login) await vscode.commands.executeCommand(COMMANDS.login);
        return;
      }
      const current = sessionChoice(this.deps.store, sessionID).model;
      const items = modelItems(picks, current, this.deps.language());
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: t('Select a model. It applies from the next model step.'),
        title: leftOut(picks),
        matchOnDescription: true,
        matchOnDetail: true,
      });
      if (!picked) return;
      if (picked.login) {
        await vscode.commands.executeCommand(COMMANDS.login);
        return;
      }
      if (picked.model) await this.switchModel(sessionID, picked.model);
    } finally {
      this.picking = false;
    }
  }

  private async switchModel(sessionID: string, model: PickModel): Promise<void> {
    const client = this.deps.client();
    if (!client) {
      this.notConnected(sessionID, 'model');
      return;
    }
    try {
      // No variant: the model's default (decision 1a.3).
      await client.switchModel(sessionID, { providerID: model.providerID, id: model.id });
      this.deps.log.debug(`Switched the model of session ${sessionID}`);
      this.deps.chats.reportResult(sessionID, 'model', { ok: true });
    } catch (error) {
      this.deps.log.warn(`Switching the model of session ${sessionID} failed`);
      this.deps.chats.reportResult(sessionID, 'model', {
        ok: false,
        error: t('The model was not switched: {0}', this.failure(error)),
      });
    }
  }

  // The agent

  private async selectAgent(sessionArg: unknown, args: unknown): Promise<void> {
    const sessionID = this.session(
      sessionArg,
      t('Open the chat editor of a session to select its agent.'),
    );
    if (sessionID === undefined) return;
    const given =
      typeof args === 'object' && args !== null ? (args as { agent?: unknown }).agent : undefined;
    if (given === undefined) {
      this.deps.chats.openAgentPicker(sessionID);
      return;
    }
    if (typeof given !== 'string' || given === '' || given.length > MAX_AGENT_NAME_LENGTH) {
      this.deps.log.debug('Ignored an agent that is no agent name');
      return;
    }
    await this.switchAgent(sessionID, given);
  }

  private async cycleAgent(arg: unknown): Promise<void> {
    const sessionID = this.session(
      arg,
      t('Open the chat editor of a session to switch its agent.'),
    );
    if (sessionID === undefined) return;
    // One press after the other: a press that starts before the switch of the one before has set
    // its intent would pick the same next agent (two quick presses of Ctrl+.).
    const run = (this.cycles.get(sessionID) ?? Promise.resolve()).then(() =>
      this.cycleOnce(sessionID),
    );
    const tail = run.catch(() => undefined);
    this.cycles.set(sessionID, tail);
    void tail.then(() => {
      if (this.cycles.get(sessionID) === tail) this.cycles.delete(sessionID);
    });
    return run;
  }

  private async cycleOnce(sessionID: string): Promise<void> {
    if (!this.deps.client()) {
      this.notConnected(sessionID, 'agent');
      return;
    }
    if (this.deps.catalog.state.agents.length === 0) await this.deps.catalog.refresh();
    const { agents } = this.deps.catalog.state;
    // Without an agent known, the session uses the first one OpenCode lists (its default).
    const next = nextAgent(agents, this.currentAgent(sessionID) ?? agents[0]?.name);
    if (next === undefined) {
      void vscode.window.showInformationMessage(t('There is no other agent to switch to.'));
      return;
    }
    await this.switchAgent(sessionID, next);
  }

  /** OpenCode takes any name (probe P8), so only an agent of the picker's list is sent. */
  private async switchAgent(sessionID: string, agent: string): Promise<void> {
    const client = this.deps.client();
    if (!client) {
      this.notConnected(sessionID, 'agent');
      return;
    }
    const known = (list: readonly PickAgent[]) => list.some((one) => one.name === agent);
    if (!known(this.deps.catalog.state.agents)) await this.deps.catalog.refresh();
    if (!known(this.deps.catalog.state.agents)) {
      this.deps.log.debug(`Did not switch session ${sessionID} to an agent the list does not have`);
      this.deps.chats.reportResult(sessionID, 'agent', {
        ok: false,
        error: t('"{0}" is not an agent that can be selected.', notifyText(agent)),
      });
      return;
    }
    try {
      await client.switchAgent(sessionID, agent);
      this.intents.set(sessionID, { agent, at: this.now() });
      this.deps.log.debug(`Switched the agent of session ${sessionID}`);
      this.deps.chats.reportResult(sessionID, 'agent', { ok: true });
    } catch (error) {
      this.deps.log.warn(`Switching the agent of session ${sessionID} failed`);
      this.deps.chats.reportResult(sessionID, 'agent', {
        ok: false,
        error: t('The agent was not switched: {0}', this.failure(error)),
      });
    }
  }
}
