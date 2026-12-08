// What a form card holds and sends (SPEC-PERM-05), without the DOM: the state of each field as
// the user changes it, its defaults, which fields show (`when`, applied live), the checks of an
// answer before it goes (required, numbers, lengths, counts), and the answer OpenCode takes. The
// host checks the answer again (chat/checks.ts, permissions/forms.ts), and so does OpenCode.
import {
  type FormStrings,
  type FormValue,
  MAX_ANSWER_LENGTH,
  type ViewFormField,
  type ViewFormWhen,
} from '../chat/protocol';
import { counted } from './format';
import { format } from './state';

/** The choice "Own answer" of a single choice with `custom`: no option has this value. */
export const OWN = Symbol('own answer');

/**
 * What the user did with a field: the text typed (a text, a number, an own answer), the choice of a
 * single choice, the choices of a multiselect, the checkbox of a boolean.
 */
export interface FieldState {
  text: string;
  choice?: string | typeof OWN;
  chosen: readonly string[];
  checked: boolean;
}

/** A field that takes an answer: every type but `external`. */
export type AnswerField = Exclude<ViewFormField, { type: 'external' }>;

export const isAnswerField = (field: ViewFormField): field is AnswerField =>
  field.type !== 'external';

/** A multiselect of at most one choice is a single choice (SPEC-PERM-05). */
export const singleChoice = (field: ViewFormField): boolean =>
  (field.type === 'string' && (field.options?.length ?? 0) > 0) ||
  (field.type === 'multiselect' && field.maxItems === 1);

/** The state of a field before the user touches it: from its default. */
export function initialState(field: ViewFormField): FieldState {
  const state: FieldState = { text: '', chosen: [], checked: false };
  switch (field.type) {
    case 'string': {
      const value = field.default;
      if (value === undefined) return state;
      if (field.options?.some((option) => option.value === value)) state.choice = value;
      else if ((field.options?.length ?? 0) > 0 && field.custom) {
        state.choice = OWN;
        state.text = value;
      } else if ((field.options?.length ?? 0) === 0) state.text = value;
      return state;
    }
    case 'number':
    case 'integer':
      if (field.default !== undefined) state.text = String(field.default);
      return state;
    case 'boolean':
      state.checked = field.default ?? false;
      return state;
    case 'multiselect': {
      const values = field.default ?? [];
      const known = new Set((field.options ?? []).map((option) => option.value));
      state.chosen = values.filter((value) => known.has(value));
      // One own answer field: the first value that is no option fills it (with `custom`); others
      // are left out, since the card could neither show them nor let the user take them back.
      const own = values.find((value) => !known.has(value));
      if (own !== undefined && field.custom) state.text = own;
      if (field.maxItems === 1) state.choice = state.chosen[0];
      return state;
    }
    case 'external':
      return state;
  }
}

/** The states of all fields, by key. */
export function initialStates(fields: readonly ViewFormField[]): Map<string, FieldState> {
  return new Map(fields.map((field) => [field.key, initialState(field)]));
}

/** The decimal separator of `language` ("," in German); "." for an unknown language. */
function decimalSeparator(language: string): string {
  try {
    return (
      new Intl.NumberFormat(language).formatToParts(1.5).find((part) => part.type === 'decimal')
        ?.value ?? '.'
    );
  } catch {
    return '.';
  }
}

/**
 * A number as the user writes it: digits with one decimal separator ("." always, and the one of
 * the display language, "1,5" in German), a sign; nothing else (no "0x10", "1e3", "Infinity", no
 * grouping). Undefined for any other text.
 */
export function parseNumber(text: string, language: string): number | undefined {
  const separator = decimalSeparator(language);
  const match = /^([+-]?)(\d*)(?:([.,])(\d+))?$/.exec(text.trim());
  if (!match) return undefined;
  const [, sign = '', whole = '', mark, fraction] = match;
  if (mark !== undefined && mark !== '.' && mark !== separator) return undefined;
  if (whole === '' && fraction === undefined) return undefined;
  const number = Number(`${sign}${whole === '' ? '0' : whole}.${fraction ?? '0'}`);
  return Number.isFinite(number) ? number : undefined;
}

/**
 * The answer of one field as the user left it; undefined for none (an empty text, nothing chosen).
 * A number that is not one is its text: `problem` names it before anything is sent.
 */
export function valueOf(
  field: ViewFormField,
  state: FieldState,
  language = 'en',
): FormValue | undefined {
  switch (field.type) {
    case 'string': {
      // White space only is no answer; an answer goes as typed.
      if ((field.options?.length ?? 0) === 0)
        return state.text.trim() === '' ? undefined : state.text;
      if (state.choice === OWN || state.choice === undefined) {
        return state.text.trim() === '' ? undefined : state.text;
      }
      return state.choice;
    }
    case 'number':
    case 'integer': {
      const text = state.text.trim();
      if (text === '') return undefined;
      return parseNumber(text, language) ?? text;
    }
    case 'boolean':
      return state.checked;
    case 'multiselect': {
      const chosen =
        field.maxItems === 1
          ? state.choice === undefined || state.choice === OWN
            ? []
            : [state.choice]
          : (field.options ?? [])
              .map((option) => option.value)
              .filter((value) => state.chosen.includes(value));
      const own = state.text.trim() === '' ? [] : [state.text];
      // A single choice with an own answer takes one or the other.
      // An own answer that is a chosen option goes once.
      const values =
        field.maxItems === 1 && state.choice === OWN ? own : [...new Set([...chosen, ...own])];
      return values.length === 0 ? undefined : values;
    }
    case 'external':
      return undefined;
  }
}

/** Whether `actual` meets one condition; a list (multiselect) meets `eq` when it has the value. */
function holds(condition: ViewFormWhen, actual: FormValue | undefined): boolean {
  const equal = Array.isArray(actual)
    ? actual.some((value) => value === condition.value)
    : actual === condition.value;
  return condition.op === 'eq' ? equal : !equal;
}

/**
 * Which fields show (SPEC-PERM-05 AC-2): those without `hidden` whose conditions all hold. A
 * condition reads the answer of another field, and holds only while that field is on the form
 * itself: a field a condition hides answers nothing, and the fields that depend on it go too (a
 * chain folds). A hidden field (`hidden`) counts with its default. A condition on a field there is
 * not, on itself or in a loop never holds.
 */
export function visibleFields(
  fields: readonly ViewFormField[],
  states: ReadonlyMap<string, FieldState>,
  language = 'en',
): Set<string> {
  const on = activeFields(fields, states, language);
  return new Set(
    fields
      .filter((field) => on.has(field.key) && !(field.type !== 'external' && field.hidden === true))
      .map((field) => field.key),
  );
}

/** The fields on the form: those whose conditions all hold, `hidden` ones included. */
export function activeFields(
  fields: readonly ViewFormField[],
  states: ReadonlyMap<string, FieldState>,
  language = 'en',
): Set<string> {
  const byKey = new Map(fields.map((field) => [field.key, field]));
  const active = new Map<string, boolean>();
  const visiting = new Set<string>();
  /** Whether the field is on the form: shown, or hidden with a default that counts. */
  const on = (key: string): boolean => {
    const known = active.get(key);
    if (known !== undefined) return known;
    const field = byKey.get(key);
    if (!field || visiting.has(key)) return false;
    visiting.add(key);
    const when = field.type === 'external' ? undefined : field.when;
    const result = (when ?? []).every((condition) => {
      const other = byKey.get(condition.key);
      if (!other || !on(condition.key)) return false;
      return holds(
        condition,
        valueOf(other, states.get(condition.key) ?? initialState(other), language),
      );
    });
    visiting.delete(key);
    active.set(key, result);
    return result;
  };
  return new Set(fields.filter((field) => on(field.key)).map((field) => field.key));
}

/** Why the answer of a field cannot go, in words; undefined if it can. */
export function problem(
  field: AnswerField,
  value: FormValue | undefined,
  strings: FormStrings,
  language: string,
): string | undefined {
  const number = (n: number) => {
    try {
      return n.toLocaleString(language);
    } catch {
      return String(n);
    }
  };
  if (value === undefined) return field.required ? strings.requiredError : undefined;
  switch (field.type) {
    case 'number':
    case 'integer': {
      if (typeof value !== 'number') return strings.numberError;
      if (field.type === 'integer' && !Number.isInteger(value)) return strings.integerError;
      if (field.minimum !== undefined && value < field.minimum) {
        return format(strings.minimumError, number(field.minimum));
      }
      if (field.maximum !== undefined && value > field.maximum) {
        return format(strings.maximumError, number(field.maximum));
      }
      return undefined;
    }
    case 'string': {
      if (typeof value !== 'string') return undefined;
      // Characters as the user counts them: code points, not UTF-16 units.
      const length = [...value].length;
      if (field.minLength !== undefined && length < field.minLength) {
        return counted(strings.minLengthError, field.minLength, language, number(field.minLength));
      }
      if (field.maxLength !== undefined && length > field.maxLength) {
        return counted(strings.maxLengthError, field.maxLength, language, number(field.maxLength));
      }
      return undefined;
    }
    case 'multiselect': {
      const count = Array.isArray(value) ? value.length : 0;
      if (field.minItems !== undefined && count < field.minItems) {
        return format(strings.minItemsError, number(field.minItems));
      }
      // At most one is a single choice (a radio group): no count to check. At most 0 takes none.
      if (field.maxItems !== undefined && field.maxItems !== 1 && count > field.maxItems) {
        return format(strings.maxItemsError, number(field.maxItems));
      }
      return undefined;
    }
    case 'boolean':
      return undefined;
  }
}

/** What Submit sends, or why it cannot: the errors by field key, and one for the whole form. */
export interface Built {
  answer: Record<string, FormValue>;
  errors: Map<string, string>;
  tooLong: boolean;
}

/**
 * The answer of the form: the fields on it with an answer (shown ones as the user left them, hidden
 * ones with their default); a field a condition hides answers nothing. Questions accept missing
 * answers (OpenCode tells the model "Unanswered").
 */
export function buildAnswer(
  fields: readonly ViewFormField[],
  states: ReadonlyMap<string, FieldState>,
  strings: FormStrings,
  language: string,
): Built {
  const on = activeFields(fields, states, language);
  const answer: Record<string, FormValue> = {};
  const errors = new Map<string, string>();
  let length = 0;
  for (const field of fields) {
    if (!isAnswerField(field) || !on.has(field.key)) continue;
    const state = states.get(field.key) ?? initialState(field);
    const hidden = field.hidden === true;
    const value = valueOf(field, state, language);
    if (!hidden) {
      const error = problem(field, value, strings, language);
      if (error !== undefined) {
        errors.set(field.key, error);
        continue;
      }
    }
    if (value === undefined) continue;
    if (typeof value === 'string') length += value.length;
    else if (Array.isArray(value)) for (const item of value) length += item.length;
    // `defineProperty`: a key `__proto__` is a key like any other.
    Object.defineProperty(answer, field.key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { answer, errors, tooLong: length > MAX_ANSWER_LENGTH };
}

/** A field state as `setState` keeps it: JSON, so the own answer is a flag, not {@link OWN}. */
export interface SavedField {
  text: string;
  choice?: string;
  own?: true;
  chosen: string[];
  checked: boolean;
}

/**
 * What the user did on a form card that has not gone yet: the fields and the reason. It is kept
 * with the draft of the input box (`setState`), so a hidden chat editor shows it again; it never
 * reaches the host (SPEC-PLAT-04).
 */
export interface FormDraft {
  fields: Record<string, SavedField>;
  reason: string;
}

export function savedField(state: FieldState): SavedField {
  const saved: SavedField = { text: state.text, chosen: [...state.chosen], checked: state.checked };
  if (state.choice === OWN) saved.own = true;
  else if (state.choice !== undefined) saved.choice = state.choice;
  return saved;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A field state kept by {@link savedField}; undefined for anything else. */
export function restoredField(value: unknown): FieldState | undefined {
  if (!isRecord(value)) return undefined;
  const { text, choice, own, chosen, checked } = value;
  if (typeof text !== 'string' || typeof checked !== 'boolean' || !Array.isArray(chosen)) {
    return undefined;
  }
  if (!chosen.every((item): item is string => typeof item === 'string')) return undefined;
  const state: FieldState = { text, chosen, checked };
  if (own === true) state.choice = OWN;
  else if (typeof choice === 'string') state.choice = choice;
  return state;
}

/** A form draft kept by `setState`; undefined for anything else. */
export function restoredDraft(value: unknown): FormDraft | undefined {
  if (!isRecord(value) || typeof value.reason !== 'string' || !isRecord(value.fields)) {
    return undefined;
  }
  const fields: Record<string, SavedField> = {};
  for (const [key, raw] of Object.entries(value.fields)) {
    const state = restoredField(raw);
    if (state) {
      Object.defineProperty(fields, key, {
        value: savedField(state),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return { fields, reason: value.reason };
}

/** The states of the fields: those kept in `draft` where it has them, else from their defaults. */
export function draftStates(
  fields: readonly ViewFormField[],
  draft: FormDraft | undefined,
): Map<string, FieldState> {
  return new Map(
    fields.map((field) => {
      const kept =
        draft && Object.hasOwn(draft.fields, field.key) ? draft.fields[field.key] : undefined;
      return [field.key, (kept && restoredField(kept)) ?? initialState(field)];
    }),
  );
}
