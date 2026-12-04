// SPEC-PERM-05: what a form card holds and sends, without the DOM: defaults, values, `when` (AC-2),
// the checks before Submit and the answer. Field types only MCP elicitation produces (number,
// integer, boolean, multiselect, external, `hidden`, `when`) are tested here and in form.test.tsx;
// the contract tests cover the questions of the `question` tool.
import { describe, expect, it } from 'vitest';
import type { ViewFormField } from '../../src/chat/protocol';
import { MAX_ANSWER_LENGTH } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import {
  activeFields,
  buildAnswer,
  type FieldState,
  initialState,
  draftStates,
  initialStates,
  OWN,
  parseNumber,
  problem,
  restoredDraft,
  savedField,
  singleChoice,
  valueOf,
  visibleFields,
} from '../../src/webview/formModel';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
).form;
const options = (...values: string[]) => values.map((value) => ({ value, label: value }));
const state = (extra: Partial<FieldState> = {}): FieldState => ({
  text: '',
  chosen: [],
  checked: false,
  ...extra,
});

describe('defaults and values', () => {
  it('starts every type of field from its default', () => {
    expect(initialState({ type: 'string', key: 'a', default: 'x' })).toEqual(state({ text: 'x' }));
    expect(
      initialState({ type: 'string', key: 'a', options: options('x', 'y'), default: 'y' }),
    ).toEqual(state({ choice: 'y' }));
    // A default that is no option: the own answer, where the field takes one; else nothing.
    expect(
      initialState({ type: 'string', key: 'a', options: options('x'), custom: true, default: 'z' }),
    ).toEqual(state({ choice: OWN, text: 'z' }));
    expect(initialState({ type: 'string', key: 'a', options: options('x'), default: 'z' })).toEqual(
      state(),
    );
    expect(initialState({ type: 'integer', key: 'a', default: 3 })).toEqual(state({ text: '3' }));
    expect(initialState({ type: 'boolean', key: 'a', default: true })).toEqual(
      state({ checked: true }),
    );
    expect(
      initialState({
        type: 'multiselect',
        key: 'a',
        options: options('x', 'y'),
        custom: true,
        default: ['y', 'own', 'x'],
      }),
    ).toEqual(state({ chosen: ['y', 'x'], text: 'own' }));
    expect(
      initialState({
        type: 'multiselect',
        key: 'a',
        options: options('x'),
        maxItems: 1,
        default: ['x'],
      }),
    ).toEqual(state({ chosen: ['x'], choice: 'x' }));
    expect(initialStates([])).toEqual(new Map());
  });

  it('reads the value a field sends, or none', () => {
    expect(valueOf({ type: 'string', key: 'a' }, state())).toBeUndefined();
    expect(valueOf({ type: 'string', key: 'a' }, state({ text: ' ' }))).toBeUndefined();
    expect(valueOf({ type: 'string', key: 'a' }, state({ text: ' a ' }))).toBe(' a ');
    const choice: ViewFormField = { type: 'string', key: 'a', options: options('x'), custom: true };
    expect(valueOf(choice, state({ choice: 'x', text: 'typed' }))).toBe('x');
    expect(valueOf(choice, state({ choice: OWN, text: 'typed' }))).toBe('typed');
    expect(valueOf(choice, state({ choice: OWN, text: '  ' }))).toBeUndefined();
    expect(valueOf({ type: 'number', key: 'a' }, state({ text: ' 1.5 ' }))).toBe(1.5);
    expect(valueOf({ type: 'number', key: 'a' }, state({ text: '1e400' }))).toBe('1e400');
    expect(valueOf({ type: 'number', key: 'a' }, state({ text: 'abc' }))).toBe('abc');
    expect(valueOf({ type: 'boolean', key: 'a' }, state())).toBe(false);
    const many: ViewFormField = { type: 'multiselect', key: 'a', options: options('x', 'y', 'z') };
    // In the order of the options, whatever order they were chosen in.
    expect(valueOf(many, state({ chosen: ['z', 'x'] }))).toEqual(['x', 'z']);
    expect(valueOf(many, state())).toBeUndefined();
    expect(valueOf({ ...many, custom: true }, state({ chosen: ['y'], text: 'w' }))).toEqual([
      'y',
      'w',
    ]);
    expect(valueOf({ type: 'external', key: 'a' }, state())).toBeUndefined();
  });

  it('a string with options and a multiselect of at most one are single choices', () => {
    expect(singleChoice({ type: 'string', key: 'a', options: options('x') })).toBe(true);
    expect(singleChoice({ type: 'string', key: 'a', options: [] })).toBe(false);
    expect(singleChoice({ type: 'multiselect', key: 'a', maxItems: 1 })).toBe(true);
    expect(singleChoice({ type: 'multiselect', key: 'a', maxItems: 2 })).toBe(false);
  });
});

describe('`when` (AC-2)', () => {
  const kind: ViewFormField = { type: 'string', key: 'kind', options: options('app', 'lib') };
  const port: ViewFormField = {
    type: 'string',
    key: 'port',
    when: [{ key: 'kind', op: 'eq', value: 'app' }],
  };
  const tls: ViewFormField = {
    type: 'boolean',
    key: 'tls',
    when: [{ key: 'port', op: 'neq', value: '' }],
  };

  it('shows a field while its conditions hold; a chain folds', () => {
    const fields = [kind, port, tls];
    expect(visibleFields(fields, new Map())).toEqual(new Set(['kind']));
    const app = new Map([['kind', state({ choice: 'app' })]]);
    expect(visibleFields(fields, app)).toEqual(new Set(['kind', 'port', 'tls']));
    const lib = new Map([
      ['kind', state({ choice: 'lib' })],
      ['port', state({ text: '80' })],
    ]);
    expect(visibleFields(fields, lib)).toEqual(new Set(['kind']));
  });

  it('a list meets `eq` when it has the value; numbers and booleans compare as they are', () => {
    const fields: ViewFormField[] = [
      { type: 'multiselect', key: 'm', options: options('x', 'y') },
      { type: 'integer', key: 'n' },
      { type: 'boolean', key: 'b' },
      { type: 'string', key: 'if-y', when: [{ key: 'm', op: 'eq', value: 'y' }] },
      { type: 'string', key: 'if-2', when: [{ key: 'n', op: 'eq', value: 2 }] },
      { type: 'string', key: 'if-b', when: [{ key: 'b', op: 'eq', value: true }] },
      {
        type: 'string',
        key: 'all',
        when: [
          { key: 'n', op: 'eq', value: 2 },
          { key: 'b', op: 'neq', value: true },
        ],
      },
    ];
    const states = new Map([
      ['m', state({ chosen: ['x', 'y'] })],
      ['n', state({ text: '2' })],
      ['b', state({ checked: true })],
    ]);
    expect([...visibleFields(fields, states)]).toEqual(['m', 'n', 'b', 'if-y', 'if-2', 'if-b']);
  });

  it('a condition on a field there is not, on itself or in a loop never holds', () => {
    const fields: ViewFormField[] = [
      { type: 'string', key: 'a', when: [{ key: 'b', op: 'neq', value: 'x' }] },
      { type: 'string', key: 'b', when: [{ key: 'a', op: 'neq', value: 'x' }] },
      { type: 'string', key: 'c', when: [{ key: 'gone', op: 'neq', value: 'x' }] },
      { type: 'string', key: 'd', when: [{ key: 'd', op: 'neq', value: 'x' }] },
    ];
    expect(visibleFields(fields, new Map())).toEqual(new Set());
  });

  it('a chain of 100 fields is decided at once, and folds from its start', () => {
    const fields: ViewFormField[] = Array.from({ length: 100 }, (_, index) => ({
      type: 'boolean',
      key: `f${String(index)}`,
      default: true,
      ...(index > 0
        ? { when: [{ key: `f${String(index - 1)}`, op: 'eq' as const, value: true }] }
        : {}),
    }));
    expect(visibleFields(fields, initialStates(fields)).size).toBe(100);
    const states = initialStates(fields);
    states.set('f0', state({ checked: false }));
    expect(visibleFields(fields, states)).toEqual(new Set(['f0']));
  });

  it('a hidden field is on the form, never shown', () => {
    const fields: ViewFormField[] = [{ type: 'string', key: 'h', hidden: true, default: 'x' }];
    expect(visibleFields(fields, initialStates(fields))).toEqual(new Set());
    expect(activeFields(fields, initialStates(fields))).toEqual(new Set(['h']));
  });
});

describe('the checks before Submit', () => {
  const check = (field: ViewFormField, value: Parameters<typeof problem>[1]) =>
    problem(field as Parameters<typeof problem>[0], value, strings, 'en');

  it('names what is wrong, in words', () => {
    expect(check({ type: 'string', key: 'a', required: true }, undefined)).toBe(
      'Answer this field.',
    );
    expect(check({ type: 'string', key: 'a' }, undefined)).toBeUndefined();
    expect(check({ type: 'number', key: 'a' }, 'abc')).toBe('Enter a number.');
    expect(check({ type: 'integer', key: 'a' }, 1.5)).toBe('Enter a whole number.');
    expect(check({ type: 'number', key: 'a', minimum: 1000 }, 1)).toBe('At least 1,000.');
    expect(check({ type: 'number', key: 'a', maximum: 0.5 }, 1)).toBe('At most 0.5.');
    expect(check({ type: 'string', key: 'a', minLength: 2 }, '😀')).toBe('At least 2 characters.');
    expect(check({ type: 'string', key: 'a', maxLength: 1 }, '😀')).toBeUndefined();
    expect(check({ type: 'multiselect', key: 'a', minItems: 2 }, ['x'])).toBe('Choose at least 2.');
    expect(check({ type: 'multiselect', key: 'a', maxItems: 1 }, ['x', 'y'])).toBeUndefined();
    expect(check({ type: 'multiselect', key: 'a', maxItems: 2 }, ['x', 'y', 'z'])).toBe(
      'Choose at most 2.',
    );
    expect(check({ type: 'boolean', key: 'a', required: true }, false)).toBeUndefined();
  });

  it('formats numbers in the display language', () => {
    expect(problem({ type: 'number', key: 'a', minimum: 1000.5 }, 1, strings, 'de')).toBe(
      'At least 1.000,5.',
    );
    // A language the runtime does not know: plain digits.
    expect(problem({ type: 'number', key: 'a', minimum: 1000 }, 1, strings, 'x-!')).toBe(
      'At least 1000.',
    );
  });
});

describe('the answer', () => {
  it('has the fields on the form with an answer; a hidden field its default; never a field a condition hides', () => {
    const fields: ViewFormField[] = [
      { type: 'string', key: 'a' },
      { type: 'string', key: 'b', when: [{ key: 'a', op: 'eq', value: 'yes' }], required: true },
      { type: 'string', key: 'h', hidden: true, default: 'kept' },
      { type: 'external', key: 'e', url: 'https://example.com/' },
      { type: 'boolean', key: '__proto__' },
    ];
    const built = buildAnswer(fields, new Map([['a', state({ text: 'no' })]]), strings, 'en');
    expect(built.errors).toEqual(new Map());
    expect(built.tooLong).toBe(false);
    expect(Object.getPrototypeOf(built.answer)).toBe(Object.prototype);
    expect(Object.entries(built.answer)).toEqual([
      ['a', 'no'],
      ['h', 'kept'],
      ['__proto__', false],
    ]);
    const shown = buildAnswer(fields, new Map([['a', state({ text: 'yes' })]]), strings, 'en');
    expect(shown.errors).toEqual(new Map([['b', 'Answer this field.']]));
  });

  it('of no fields is empty; of answers longer than the host takes says so', () => {
    expect(buildAnswer([], new Map(), strings, 'en')).toEqual({
      answer: {},
      errors: new Map(),
      tooLong: false,
    });
    const fields: ViewFormField[] = [
      { type: 'string', key: 'a' },
      { type: 'multiselect', key: 'm', options: options('x'), custom: true },
    ];
    const states = new Map([
      ['a', state({ text: 'y'.repeat(MAX_ANSWER_LENGTH) })],
      ['m', state({ text: 'z' })],
    ]);
    expect(buildAnswer(fields, states, strings, 'en').tooLong).toBe(true);
    states.set('m', state());
    expect(buildAnswer(fields, states, strings, 'en').tooLong).toBe(false);
  });
});

describe('numbers as the user writes them', () => {
  it('"." always, the decimal separator of the display language, a sign; nothing else', () => {
    for (const [text, language, number] of [
      ['1.5', 'en', 1.5],
      [' -2 ', 'en', -2],
      ['+.5', 'en', 0.5],
      ['1,5', 'de', 1.5],
      ['1.5', 'de', 1.5],
      ['007', 'en', 7],
      ['1.5', 'xx-invalid-!!', 1.5],
    ] as const) {
      expect(parseNumber(text, language), `${text} ${language}`).toBe(number);
    }
    for (const [text, language] of [
      ['1,5', 'en'],
      ['0x10', 'en'],
      ['0b1', 'en'],
      ['0o7', 'en'],
      ['1e3', 'en'],
      ['Infinity', 'en'],
      ['1.000,5', 'de'],
      ['1 000', 'en'],
      ['1.', 'en'],
      ['', 'en'],
      ['-', 'en'],
      ['9'.repeat(400), 'en'],
    ] as const) {
      expect(parseNumber(text, language), `${text} ${language}`).toBeUndefined();
    }
  });

  it('a number field reads the text in the display language', () => {
    const field: ViewFormField = { type: 'number', key: 'n' };
    expect(valueOf(field, state({ text: '1,5' }), 'de')).toBe(1.5);
    expect(valueOf(field, state({ text: '1,5' }), 'en')).toBe('1,5');
  });
});

describe('the draft of a card', () => {
  it('keeps every state as JSON and gives it back; anything else is left out', () => {
    const fields: ViewFormField[] = [
      { type: 'string', key: 'a', options: [{ value: 'x', label: 'X' }], custom: true },
      { type: 'boolean', key: '__proto__' },
      { type: 'number', key: 'n', default: 3 },
    ];
    const own = state({ choice: OWN, text: 'mine' });
    const draft = JSON.parse(
      JSON.stringify({
        fields: Object.fromEntries<unknown>([
          ['a', savedField(own)],
          ['__proto__', savedField(state({ checked: true }))],
          ['junk', { text: 1 }],
        ]),
        reason: 'why',
      }),
    ) as unknown;
    const restored = restoredDraft(draft);
    expect(restored?.reason).toBe('why');
    expect(Object.keys(restored?.fields ?? {})).toEqual(['a', '__proto__']);
    const states = draftStates(fields, restored);
    expect(states.get('a')).toEqual(own);
    expect(states.get('__proto__')?.checked).toBe(true);
    // Not in the draft: from its default.
    expect(states.get('n')?.text).toBe('3');
    for (const junk of [undefined, 'x', { fields: [], reason: '' }, { fields: {}, reason: 1 }]) {
      expect(restoredDraft(junk)).toBeUndefined();
    }
  });
});
