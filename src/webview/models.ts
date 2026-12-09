// The entries of the model list in the page (SPEC-CFG-07, issues 204, 218): the host's answer
// (`models`), checked like every message of the host, and its entries in groups by provider. The
// host filters (an answer has `matched`); the page filters the answer of an older host itself. No
// DOM here: the unit tests call it with plain objects.
import { filterWords, matchesWords } from '../chat/modelFilter';
import {
  MAX_MODEL_ID_LENGTH,
  MAX_SHOWN_MODELS,
  type ModelKey,
  modelKey,
  type ViewModel,
  type ViewProviderLogin,
} from '../chat/protocol';

/** A host that filters sends at most this many models (`MAX_SHOWN_MODELS`); more are dropped. */
export const MAX_ANSWER_MODELS = MAX_SHOWN_MODELS;
/**
 * An older host sends all models (`MAX_MODELS` of api/pickers.ts), unfiltered, and no `matched`;
 * the page filters them. More are dropped.
 */
export const MAX_LEGACY_ANSWER_MODELS = 20_000;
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
  /**
   * How many models match the query's filter (at least `models.length`). Absent: the host is an
   * older one that does not filter, and `models` are all of them.
   */
  matched?: number;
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
  const { seq, models, notSetUp, current, moreModels, moreProviders, matched } = message;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return undefined;
  if (!Array.isArray(models) || !Array.isArray(notSetUp)) return undefined;
  // A host that filters says how many match; its list is the first `MAX_ANSWER_MODELS`.
  const filtered = typeof matched === 'number' && Number.isSafeInteger(matched) && matched >= 0;
  const seen = new Set<string>();
  const unique = <T extends { providerID: string }>(entry: T | undefined, key: string) => {
    if (entry === undefined || seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const answer: ModelsAnswer = {
    seq,
    models: (models as unknown[])
      .slice(0, filtered ? MAX_ANSWER_MODELS : MAX_LEGACY_ANSWER_MODELS)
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
  // At least the models it sent, whatever the host says.
  if (filtered) answer.matched = Math.max(matched, answer.models.length);
  return answer;
}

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
 * The entries the list shows for `filter`: the models in the host's order, in a group per provider
 * (in the order the providers come), at most `max` of them, then the providers that are not set up
 * ("Not set up", last). `index` is an entry's place in the host's answer, which names its option.
 * A host that filters (`matched`) has done it: the page asks for no filter then (the words are in
 * `modelFilter.ts`, shared with the host); an older host's answer is filtered here.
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
    if (!matchesWords(words, model.name, model.provider, model.id)) return;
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
    if (matchesWords(words, provider.name, provider.providerID)) {
      logins.push({ kind: 'login', provider, index });
    }
  });
  if (logins.length > 0) groups.push({ key: 'login', label: notSetUpLabel, entries: logins });
  return { groups, flat: groups.flatMap((group) => group.entries), more };
}
