// SPEC-PERM-05: what a form card and the block of a `question` call show, read leniently from the
// `Form` fields of OpenCode 2.4.x and the `question` tool (NFR-COMP-02), bounded in size; and the
// host's check of an answer the untrusted webview sends. Field types only MCP elicitation produces
// (number, integer, boolean, multiselect, external, `hidden`, `when`) are tested here only: the
// contract tests cover the questions of the `question` tool.
import { describe, expect, it } from 'vitest';
import {
  answerProblem,
  FORM_TEXT_LENGTH,
  formText,
  isQuestion,
  viewFormField,
  viewFormFields,
  viewQuestions,
} from '../../src/chat/forms';
import {
  type FormValue,
  MAX_ANSWER_LENGTH,
  MAX_FORM_FIELDS,
  MAX_FORM_OPTIONS,
} from '../../src/chat/protocol';
import { type FormRequest, parseForm, type ToolPart } from '../../src/store/model';

const formOf = (fields: unknown[], extra: Record<string, unknown> = {}): FormRequest => {
  const form = parseForm({
    id: 'frm_1',
    sessionID: 'ses_a',
    title: 'Form',
    fields,
    ...extra,
  });
  if (!form) throw new Error('no form');
  return form;
};

describe('viewFormField', () => {
  it('reads every type of field with what it may have', () => {
    expect(
      viewFormField({
        key: 'q0',
        type: 'string',
        title: 'Pick',
        description: 'Which one?',
        required: true,
        options: [
          { value: 'A', label: 'A', description: 'first' },
          { value: 'B' },
          { label: 'no value' },
          'junk',
        ],
        custom: true,
        placeholder: 'Type',
        minLength: 1,
        maxLength: -1,
        default: 'B',
        when: [
          { key: 'other', op: 'eq', value: 'x' },
          { key: 'other', op: 'gt', value: 1 },
          { key: 'other', op: 'neq', value: Number.NaN },
        ],
        extra: 'ignored',
      }),
    ).toEqual({
      type: 'string',
      key: 'q0',
      title: 'Pick',
      description: 'Which one?',
      required: true,
      options: [
        { value: 'A', label: 'A', description: 'first' },
        { value: 'B', label: 'B' },
      ],
      custom: true,
      placeholder: 'Type',
      minLength: 1,
      default: 'B',
      when: [{ key: 'other', op: 'eq', value: 'x' }],
    });
    expect(
      viewFormField({ key: 'n', type: 'integer', minimum: 1, maximum: 'Infinity', default: 2 }),
    ).toEqual({ type: 'integer', key: 'n', minimum: 1, default: 2 });
    expect(viewFormField({ key: 'b', type: 'boolean', default: 'yes', hidden: true })).toEqual({
      type: 'boolean',
      key: 'b',
      hidden: true,
    });
    expect(
      viewFormField({
        key: 'm',
        type: 'multiselect',
        options: [{ value: 'x', label: 'X' }],
        minItems: 1,
        maxItems: 1,
        default: ['x', 3],
      }),
    ).toEqual({
      type: 'multiselect',
      key: 'm',
      options: [{ value: 'x', label: 'X' }],
      minItems: 1,
      maxItems: 1,
      default: ['x'],
    });
    expect(
      viewFormField({ key: 'e', type: 'external', title: 'Sign in', url: 'https://example.com/' }),
    ).toEqual({ type: 'external', key: 'e', title: 'Sign in', url: 'https://example.com/' });
    // Only an http(s) link.
    expect(viewFormField({ key: 'e', type: 'external', url: 'javascript:alert(1)' })).toEqual({
      type: 'external',
      key: 'e',
    });
  });

  it('leaves out a field without a key or of an unknown type', () => {
    for (const raw of [
      undefined,
      'q0',
      { type: 'string' },
      { key: '', type: 'string' },
      { key: 'k'.repeat(257), type: 'string' },
      { key: 'q0', type: 'date' },
      { key: 'q0' },
    ]) {
      expect(viewFormField(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });

  it('cuts texts, never a choice: a value longer than an answer may be is left out', () => {
    const long = 'x'.repeat(FORM_TEXT_LENGTH + 10);
    const field = viewFormField({
      key: 'q0',
      type: 'string',
      title: long,
      options: [{ value: long, label: long }, { value: 'y'.repeat(MAX_ANSWER_LENGTH + 1) }],
      default: 'y'.repeat(MAX_ANSWER_LENGTH + 1),
    });
    expect(field?.title).toHaveLength(FORM_TEXT_LENGTH);
    expect(field?.title?.endsWith('…')).toBe(true);
    expect(field?.type === 'string' && field.options).toEqual([
      { value: long, label: `${'x'.repeat(FORM_TEXT_LENGTH - 1)}…` },
    ]);
    expect(field?.type === 'string' && field.default).toBeUndefined();
  });

  it('options: 0, 1, n and more than the card takes', () => {
    const options = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ value: `v${String(index)}` }));
    const view = (count: number) =>
      viewFormField({ key: 'm', type: 'multiselect', options: options(count) });
    expect(view(0)).toEqual({ type: 'multiselect', key: 'm', options: [] });
    expect(view(1)).toMatchObject({ options: [{ value: 'v0', label: 'v0' }] });
    expect(view(200)).toMatchObject({ options: expect.any(Array) as unknown });
    const many = view(MAX_FORM_OPTIONS + 5);
    expect(many?.type === 'multiselect' && many.options?.length).toBe(MAX_FORM_OPTIONS);
    expect(many?.type === 'multiselect' && many.moreOptions).toBe(5);
  });
});

describe('viewFormFields and formText', () => {
  it('fields: 0, 1, n, each key once, and more than the card takes', () => {
    expect(viewFormFields(formOf([]))).toEqual({ fields: [], more: 0 });
    const text = (key: string) => ({ key, type: 'string' });
    expect(
      viewFormFields(formOf([text('a'), text('a'), text('b')])).fields.map((f) => f.key),
    ).toEqual(['a', 'b']);
    const many = viewFormFields(
      formOf(Array.from({ length: MAX_FORM_FIELDS + 3 }, (_, index) => text(`k${String(index)}`))),
    );
    expect(many.fields).toHaveLength(MAX_FORM_FIELDS);
    expect(many.more).toBe(3);
  });

  it('names questions by their first question, another form by its title', () => {
    const fields = [{ key: 'q0', type: 'string', title: 'Pick', description: 'Which one?' }];
    const question = formOf(fields, { metadata: { kind: 'question' } });
    expect(isQuestion(question)).toBe(true);
    expect(formText(question, viewFormFields(question).fields)).toBe('Which one?');
    const other = formOf(fields, { metadata: { kind: 'mcp' } });
    expect(isQuestion(other)).toBe(false);
    expect(formText(other, viewFormFields(other).fields)).toBe('Form');
    expect(formText(formOf([], { metadata: { kind: 'question' } }), [])).toBe('Form');
  });
});

describe('answerProblem', () => {
  const form = formOf([
    { key: 's', type: 'string' },
    { key: 'n', type: 'number' },
    { key: 'i', type: 'integer' },
    { key: 'b', type: 'boolean' },
    { key: 'm', type: 'multiselect' },
    { key: 'e', type: 'external' },
  ]);

  it("takes values of their fields' types, for fields that take an answer", () => {
    expect(answerProblem(form, {})).toBeUndefined();
    expect(answerProblem(form, { s: 'x', n: 1.5, i: 2, b: false, m: ['x'] })).toBeUndefined();
    expect(answerProblem(form, { other: 'x' })).toBe('unknown-field');
    expect(answerProblem(form, { e: 'x' })).toBe('unknown-field');
    const wrong: Record<string, FormValue>[] = [
      { s: 1 },
      { n: '1' },
      { i: true },
      { b: 'true' },
      { m: 'x' },
    ];
    for (const answer of wrong) {
      expect(answerProblem(form, answer), JSON.stringify(answer)).toBe('wrong-type');
    }
  });
});

describe('viewQuestions', () => {
  const part = (extra: Partial<ToolPart>): ToolPart => ({
    kind: 'tool',
    id: 'call_q',
    name: 'question',
    status: 'completed',
    state: 'done',
    input: {
      questions: [
        { question: 'Pick?', header: 'Pick', options: [{ label: 'A' }] },
        { question: 'And?' },
        { question: 'Skipped?' },
      ],
    },
    time: {},
    metadata: { answers: [['B'], ['A', 'zz'], []] },
    ...extra,
  });

  it('shows the questions, and once the call completed the answers, one list per question', () => {
    expect(viewQuestions(part({}))).toEqual({
      questions: [
        { title: 'Pick', text: 'Pick?', answers: ['B'] },
        { text: 'And?', answers: ['A', 'zz'] },
        { text: 'Skipped?', answers: [] },
      ],
      more: 0,
    });
    expect(viewQuestions(part({ status: 'running' }))?.questions[0]).toEqual({
      title: 'Pick',
      text: 'Pick?',
    });
  });

  it('nothing for another tool, an input still streaming or no questions; 0, 1, n and more', () => {
    expect(viewQuestions(part({ name: 'read' }))).toBeUndefined();
    expect(viewQuestions(part({ input: '{"questions": [' }))).toBeUndefined();
    expect(viewQuestions(part({ input: { questions: [] } }))).toBeUndefined();
    expect(
      viewQuestions(part({ input: { questions: [{ question: 'One?' }] } }))?.questions,
    ).toHaveLength(1);
    const many = viewQuestions(
      part({
        input: {
          questions: Array.from({ length: MAX_FORM_FIELDS + 2 }, (_, index) => ({
            question: `Q${String(index)}`,
          })),
        },
      }),
    );
    expect(many?.questions).toHaveLength(MAX_FORM_FIELDS);
    expect(many?.more).toBe(2);
  });
});
