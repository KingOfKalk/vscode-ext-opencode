// The entries of the model list in the page (SPEC-CFG-07, issue 204): the host's answer (`models`),
// checked like every message of the host, and what the filter leaves of it, in groups by provider.
// No DOM here: the unit tests call it with plain objects.
import {
  MAX_MODEL_ID_LENGTH,
  MAX_SHOWN_MODELS,
  type ModelKey,
  type ViewModel,
  type ViewProviderLogin,
} from '../chat/protocol';

/** The host sends at most this many models (`MAX_MODELS` of api/pickers.ts); more are dropped. */
export const MAX_ANSWER_MODELS = 20_000;
/** And at most this many providers that are not set up (`MAX_PROVIDERS`). */
export const MAX_ANSWER_PROVIDERS = 50;
/** A name or a detail longer than this is none of the host's (it cuts them to 200 characters). */
const MAX_TEXT = 1000;

/** The host's answer to the newest query, as the list uses it. */
export interface ModelsAnswer {
  seq: number;
  models: readonly ViewModel[];
  notSetUp: readonly ViewProviderLogin[];
  current?: ModelKey;
  moreModels: number;
  /** Providers that are not set up the host left out (0 when it sends none). */
  moreProviders: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isModelID = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_MODEL_ID_LENGTH;

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_TEXT;

function modelOf(value: unknown): ViewModel | undefined {
  if (!isRecord(value)) return undefined;
  const { providerID, id, name, provider, detail } = value;
  if (!isModelID(providerID) || !isModelID(id) || !isText(name) || !isText(provider)) {
    return undefined;
  }
  const model: ViewModel = { providerID, id, name, provider };
  if (isText(detail)) model.detail = detail;
  return model;
}

function providerOf(value: unknown): ViewProviderLogin | undefined {
  if (!isRecord(value)) return undefined;
  const { providerID, name } = value;
  return isModelID(providerID) && isText(name) ? { providerID, name } : undefined;
}

/**
 * The host's `models` message, its known fields checked and copied; undefined if it is none. A
 * model or provider that is none is dropped, and so is a second one of the same IDs.
 */
export function modelsAnswerOf(message: Record<string, unknown>): ModelsAnswer | undefined {
  const { seq, models, notSetUp, current, moreModels, moreProviders } = message;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return undefined;
  if (!Array.isArray(models) || !Array.isArray(notSetUp)) return undefined;
  const seen = new Set<string>();
  const unique = <T extends { providerID: string }>(entry: T | undefined, key: string) => {
    if (entry === undefined || seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const answer: ModelsAnswer = {
    seq,
    models: (models as unknown[])
      .slice(0, MAX_ANSWER_MODELS)
      .map(modelOf)
      .filter((model): model is ViewModel => unique(model, model ? modelKey(model) : '')),
    notSetUp: (notSetUp as unknown[])
      .slice(0, MAX_ANSWER_PROVIDERS)
      .map(providerOf)
      .filter((one): one is ViewProviderLogin =>
        unique(one, one ? `login\n${one.providerID}` : ''),
      ),
    moreModels:
      typeof moreModels === 'number' && Number.isSafeInteger(moreModels) && moreModels > 0
        ? moreModels
        : 0,
    moreProviders:
      typeof moreProviders === 'number' && Number.isSafeInteger(moreProviders) && moreProviders > 0
        ? moreProviders
        : 0,
  };
  if (isRecord(current) && isModelID(current.providerID) && isModelID(current.id)) {
    answer.current = { providerID: current.providerID, id: current.id };
  }
  return answer;
}

/**
 * The key of a model: its provider and its ID. The same model ID under two providers is two models
 * (issue 191); the provider's ID is no longer than `MAX_MODEL_ID_LENGTH`, so the length in front keeps
 * two keys apart whatever the IDs hold.
 */
export const modelKey = (model: ModelKey): string =>
  `${String(model.providerID.length)}:${model.providerID}/${model.id}`;

/** Whether `model` is `current`. */
export const isCurrent = (model: ModelKey, current: ModelKey | undefined): boolean =>
  current !== undefined && model.providerID === current.providerID && model.id === current.id;

/** An entry of the list: a model, or a provider to log in to. */
export type ModelEntry =
  | { kind: 'model'; model: ViewModel; index: number }
  | { kind: 'login'; provider: ViewProviderLogin; index: number };

/** A group of the list: the models of one provider, or the providers that are not set up. */
export interface ModelGroup {
  key: string;
  label: string;
  entries: ModelEntry[];
}

/** What the filter leaves: the groups, all entries in order, and how many models it hides. */
export interface FilteredModels {
  groups: ModelGroup[];
  /** The entries of all groups, in order: the keys move over these. */
  flat: ModelEntry[];
  /** Models that match but are not shown (`MAX_SHOWN_MODELS`). */
  more: number;
}

/**
 * The words of the filter, lower case; empty for none. Every word must be in the model's name, its
 * provider or its ID ("anthropic sonnet"), or in the name of a provider that is not set up.
 */
export function filterWords(filter: string): string[] {
  return filter
    .toLocaleLowerCase()
    .split(/\s+/u)
    .filter((word) => word !== '');
}

const matches = (words: readonly string[], ...texts: string[]): boolean => {
  if (words.length === 0) return true;
  const text = texts.join('\n').toLocaleLowerCase();
  return words.every((word) => text.includes(word));
};

/**
 * The entries the list shows for `filter`: the models in the host's order, in a group per provider
 * (in the order the providers come), at most `max` of them, then the providers that are not set up
 * ("Not set up", last). `index` is an entry's place in the host's answer, which names its option.
 */
export function filterModels(
  answer: Pick<ModelsAnswer, 'models' | 'notSetUp'>,
  filter: string,
  notSetUpLabel: string,
  max = MAX_SHOWN_MODELS,
): FilteredModels {
  const words = filterWords(filter);
  const groups: ModelGroup[] = [];
  const byProvider = new Map<string, ModelGroup>();
  let shown = 0;
  let more = 0;
  answer.models.forEach((model, index) => {
    if (!matches(words, model.name, model.provider, model.id)) return;
    if (shown >= max) {
      more++;
      return;
    }
    shown++;
    let group = byProvider.get(model.providerID);
    if (!group) {
      group = { key: `p:${model.providerID}`, label: model.provider, entries: [] };
      byProvider.set(model.providerID, group);
      groups.push(group);
    }
    group.entries.push({ kind: 'model', model, index });
  });
  const logins: ModelEntry[] = [];
  answer.notSetUp.forEach((provider, index) => {
    if (matches(words, provider.name, provider.providerID)) {
      logins.push({ kind: 'login', provider, index });
    }
  });
  if (logins.length > 0) groups.push({ key: 'login', label: notSetUpLabel, entries: logins });
  return { groups, flat: groups.flatMap((group) => group.entries), more };
}
