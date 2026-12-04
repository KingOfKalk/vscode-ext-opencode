// What a form card and the block of a `question` call show (SPEC-PERM-05), read leniently from the
// `Form` fields of OpenCode 2.4.x and from the `question` tool's input and result (NFR-COMP-02);
// and the host's check of an answer the untrusted webview sends (overview §3.4). Lists and texts
// are bounded, so a form of any size costs the same to post and to draw: at most `MAX_FORM_FIELDS`
// fields and `MAX_FORM_OPTIONS` choices each, texts cut at `FORM_TEXT_LENGTH`. A choice's value is
// what the answer sends, so it is never cut: a longer one than an answer may be is left out.
// No VS Code API here.
import { isRecord, type Json, num, str } from '../api/json';
import type { FormRequest, ToolPart } from '../store/model';
import { externalUrl } from './checks';
import {
  type FormValue,
  MAX_ANSWER_LENGTH,
  MAX_FORM_FIELDS,
  MAX_FORM_OPTIONS,
  type ViewFormField,
  type ViewFormOption,
  type ViewFormWhen,
  type ViewQuestion,
} from './protocol';

/** A title, description, label or placeholder is cut here; it wraps on the card. */
export const FORM_TEXT_LENGTH = 4000;

/** Longer field keys are no keys of a form (as the IDs of checks.ts). */
const MAX_KEY_LENGTH = 256;

const cut = (text: string, length = FORM_TEXT_LENGTH) =>
  text.length <= length ? text : `${text.slice(0, length - 1)}…`;

/** A text of the field, cut; undefined if it is none or empty. */
function text(value: unknown): string | undefined {
  const found = str(value);
  return found === undefined || found === '' ? undefined : cut(found);
}

/** A key of a field: a string of 1 to 256 characters. */
function keyOf(value: unknown): string | undefined {
  const key = str(value);
  return key !== undefined && key.length > 0 && key.length <= MAX_KEY_LENGTH ? key : undefined;
}

/** A count bound (`minLength`, `maxItems`, ...): a whole number from 0. */
function bound(value: unknown): number | undefined {
  const found = num(value);
  return found !== undefined && Number.isInteger(found) && found >= 0 ? found : undefined;
}

/** The choices of a field: those with a string value, the first `MAX_FORM_OPTIONS`. */
function optionsOf(value: unknown): { options: ViewFormOption[]; more: number } {
  const options: ViewFormOption[] = [];
  let more = 0;
  for (const raw of Array.isArray(value) ? (value as unknown[]) : []) {
    if (!isRecord(raw)) continue;
    const optionValue = str(raw.value);
    if (optionValue === undefined || optionValue.length > MAX_ANSWER_LENGTH) continue;
    if (options.length >= MAX_FORM_OPTIONS) {
      more++;
      continue;
    }
    const option: ViewFormOption = {
      value: optionValue,
      label: text(raw.label) ?? cut(optionValue),
    };
    const description = text(raw.description);
    if (description !== undefined) option.description = description;
    options.push(option);
  }
  return { options, more };
}

/** The conditions of a field (`when`): those of a known shape; undefined if none. */
function whenOf(value: unknown): ViewFormWhen[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const when: ViewFormWhen[] = [];
  for (const raw of value as unknown[]) {
    if (!isRecord(raw)) continue;
    const key = keyOf(raw.key);
    const op = raw.op === 'eq' || raw.op === 'neq' ? raw.op : undefined;
    const target = raw.value;
    if (
      key === undefined ||
      op === undefined ||
      !(
        typeof target === 'string' ||
        typeof target === 'boolean' ||
        (typeof target === 'number' && Number.isFinite(target))
      )
    ) {
      continue;
    }
    when.push({ key, op, value: target });
  }
  return when.length > 0 ? when : undefined;
}

/** One field of a form as the card shows it; undefined for a field it cannot show (no key, no type). */
export function viewFormField(raw: unknown): ViewFormField | undefined {
  if (!isRecord(raw)) return undefined;
  const key = keyOf(raw.key);
  if (key === undefined) return undefined;
  const title = text(raw.title);
  const description = text(raw.description);
  if (raw.type === 'external') {
    const field: ViewFormField = { type: 'external', key };
    if (title !== undefined) field.title = title;
    if (description !== undefined) field.description = description;
    const url = typeof raw.url === 'string' ? externalUrl(raw.url) : undefined;
    if (url !== undefined) field.url = url;
    return field;
  }
  const base: {
    key: string;
    title?: string;
    description?: string;
    required?: true;
    hidden?: true;
    when?: ViewFormWhen[];
  } = { key };
  if (title !== undefined) base.title = title;
  if (description !== undefined) base.description = description;
  if (raw.required === true) base.required = true;
  if (raw.hidden === true) base.hidden = true;
  const when = whenOf(raw.when);
  if (when) base.when = when;
  switch (raw.type) {
    case 'string': {
      const field: ViewFormField = { ...base, type: 'string' };
      const { options, more } = optionsOf(raw.options);
      if (options.length > 0) field.options = options;
      if (more > 0) field.moreOptions = more;
      if (raw.custom === true) field.custom = true;
      const placeholder = text(raw.placeholder);
      if (placeholder !== undefined) field.placeholder = placeholder;
      const minLength = bound(raw.minLength);
      if (minLength !== undefined) field.minLength = minLength;
      const maxLength = bound(raw.maxLength);
      if (maxLength !== undefined) field.maxLength = maxLength;
      const fallback = str(raw.default);
      if (fallback !== undefined && fallback.length <= MAX_ANSWER_LENGTH) field.default = fallback;
      return field;
    }
    case 'number':
    case 'integer': {
      const field: ViewFormField = { ...base, type: raw.type };
      // "Infinity", "-Infinity" and "NaN" (strings in the schema) bound nothing.
      const minimum = num(raw.minimum);
      if (minimum !== undefined) field.minimum = minimum;
      const maximum = num(raw.maximum);
      if (maximum !== undefined) field.maximum = maximum;
      const fallback = num(raw.default);
      if (fallback !== undefined) field.default = fallback;
      return field;
    }
    case 'boolean': {
      const field: ViewFormField = { ...base, type: 'boolean' };
      if (typeof raw.default === 'boolean') field.default = raw.default;
      return field;
    }
    case 'multiselect': {
      const { options, more } = optionsOf(raw.options);
      const field: ViewFormField = { ...base, type: 'multiselect', options };
      if (more > 0) field.moreOptions = more;
      if (raw.custom === true) field.custom = true;
      const minItems = bound(raw.minItems);
      if (minItems !== undefined) field.minItems = minItems;
      const maxItems = bound(raw.maxItems);
      if (maxItems !== undefined) field.maxItems = maxItems;
      if (Array.isArray(raw.default)) {
        const values = (raw.default as unknown[]).filter(
          (value): value is string => typeof value === 'string',
        );
        if (values.length > 0 && values.length <= MAX_FORM_OPTIONS + 1) field.default = values;
      }
      return field;
    }
    default:
      return undefined;
  }
}

/** The fields of a form the card shows, each key once, the first `MAX_FORM_FIELDS`. */
export function viewFormFields(form: FormRequest): { fields: ViewFormField[]; more: number } {
  const fields: ViewFormField[] = [];
  const keys = new Set<string>();
  let more = 0;
  for (const raw of form.fields) {
    const field = viewFormField(raw);
    if (!field || keys.has(field.key)) continue;
    if (fields.length >= MAX_FORM_FIELDS) {
      more++;
      continue;
    }
    keys.add(field.key);
    fields.push(field);
  }
  return { fields, more };
}

/** The form is the questions of the `question` tool (SPEC-PERM-05). */
export const isQuestion = (form: FormRequest): boolean => form.metadata?.kind === 'question';

/**
 * What a form card is about, its name and announcement: of the questions of the `question` tool the
 * first question (or its header), of another form its title.
 */
export function formText(form: FormRequest, fields: readonly ViewFormField[]): string {
  const [first] = fields;
  if (isQuestion(form) && first) return first.description ?? first.title ?? form.title;
  return form.title;
}

/**
 * Why an answer to `form` cannot go, or undefined if it may: every key is a field of the form that
 * takes an answer (not `external`), and each value has the type of its field. The webview builds
 * only such answers; anything else came from somewhere else. Never names a value.
 */
export function answerProblem(
  form: FormRequest,
  answer: Record<string, FormValue>,
): string | undefined {
  const types = new Map<string, ViewFormField['type']>();
  for (const raw of form.fields) {
    if (!isRecord(raw)) continue;
    const key = keyOf(raw.key);
    if (key !== undefined && !types.has(key) && typeof raw.type === 'string') {
      types.set(key, raw.type as ViewFormField['type']);
    }
  }
  for (const [key, value] of Object.entries(answer)) {
    const type = types.get(key);
    if (type === undefined || type === 'external') return 'unknown-field';
    const fits =
      type === 'string'
        ? typeof value === 'string'
        : type === 'number' || type === 'integer'
          ? typeof value === 'number'
          : type === 'boolean'
            ? typeof value === 'boolean'
            : Array.isArray(value);
    if (!fits) return 'wrong-type';
  }
  return undefined;
}

/**
 * The questions of a `question` call for its block in the history (SPEC-PERM-05): header and
 * question from its input, the answers from the result's `metadata.answers` (one list per
 * question, empty when unanswered; 2.4.1–2.4.3) once it completed. Undefined while the input is
 * still streaming or has no questions.
 */
export function viewQuestions(
  part: ToolPart,
): { questions: ViewQuestion[]; more: number } | undefined {
  if (part.name !== 'question' || !isRecord(part.input)) return undefined;
  const raw = part.input.questions;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const answers =
    part.status === 'completed' && part.metadata && Array.isArray(part.metadata.answers)
      ? (part.metadata.answers as unknown[])
      : undefined;
  const questions: ViewQuestion[] = [];
  (raw as unknown[]).slice(0, MAX_FORM_FIELDS).forEach((item: unknown, index) => {
    const question: Json = isRecord(item) ? item : {};
    const view: ViewQuestion = { text: text(question.question) ?? '' };
    const title = text(question.header);
    if (title !== undefined) view.title = title;
    if (answers) {
      const given = answers[index];
      view.answers = (Array.isArray(given) ? (given as unknown[]) : [])
        .filter((value): value is string => typeof value === 'string')
        .slice(0, MAX_FORM_OPTIONS + 1)
        .map((value) => cut(value));
    }
    questions.push(view);
  });
  return { questions, more: Math.max(0, raw.length - MAX_FORM_FIELDS) };
}
