// @vitest-environment jsdom
// SPEC-PERM-05, SPEC-SUB-03, SPEC-PLAT-01..03: the form cards of the pending area in jsdom, driven
// by host messages as the controller sends them, queried by role as a screen reader sees it: every
// type of field, `when` applied live (AC-2), the checks before Submit, OpenCode's refusal at its
// field, Dismiss with and without a reason, the keyboard, the Command Palette, EN and DE, and the
// limits (0, 1, n and very many fields and options, very long texts).
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewFormField,
  ViewMessage,
  ViewPending,
} from '../../src/chat/protocol';
import {
  MAX_ANSWER_LENGTH,
  MAX_FEEDBACK_LENGTH,
  PROTOCOL,
  WEBVIEW_ACTIONS,
} from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { GRANT_SETTLE_MS } from '../../src/webview/permission';

const ROOT = join(import.meta.dirname, '..', '..');
const DE = JSON.parse(readFileSync(join(ROOT, 'l10n', 'bundle.l10n.de.json'), 'utf8')) as Record<
  string,
  string
>;

function strings(bundle?: Record<string, string>): ChatStrings {
  return chatStrings((key, ...args) =>
    (bundle?.[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
  );
}

/** A pending form with these fields. */
const form = (fields: ViewFormField[], extra: Partial<ViewPending> = {}): ViewPending => ({
  id: 'frm_1',
  kind: 'question',
  text: 'Settings',
  fields,
  ...extra,
});

/** The questions of the `question` tool: one choice of A, B, C with an own answer. */
const QUESTION = form(
  [
    {
      type: 'string',
      key: 'q0',
      title: 'Pick',
      description: 'Which one?',
      options: ['A', 'B', 'C'].map((value) => ({ value, label: value })),
      custom: true,
    },
  ],
  { id: 'que_1', text: 'Which one?', questions: true },
);

function init(pending: ViewPending[], extra: Partial<InitMessage> = {}): InitMessage {
  return {
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings: strings(),
    theme: 'dark',
    session: {
      id: 'ses_a',
      title: 'Deploy',
      status: 'working',
      statusText: 'Working',
      icon: 'sync~spin',
      presence: 'known',
      busy: true,
      pending,
    },
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages: [],
    ...extra,
  };
}

describe('form cards (SPEC-PERM-05)', () => {
  let posted: unknown[];
  /** What `setState` kept: VS Code gives it back to a webview shown again. */
  let kept: unknown;
  let stop: (() => void) | undefined;
  let root: HTMLElement;
  const api = {
    postMessage: (message: unknown) => posted.push(message),
    getState: () => kept,
    setState: (state: unknown) => {
      kept = state;
    },
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const show = async (pending: ViewPending[], extra: Partial<InitMessage> = {}) => {
    stop = start(api, root);
    await host(init(pending, extra));
    posted = [];
  };
  const card = (name = 'Question waiting: Settings') => screen.getByRole('group', { name });
  const commands = () =>
    posted.filter(
      (message): message is Record<string, unknown> =>
        typeof message === 'object' &&
        message !== null &&
        (message as { type?: unknown }).type === 'command',
    );
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

  /** Lets the 0.75 s pass in which a step that just opened sends nothing. */
  const settle = () => {
    void act(() => {
      vi.advanceTimersByTime(GRANT_SETTLE_MS);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    kept = undefined;
    posted = [];
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
    vi.useRealTimers();
  });

  describe('questions of the `question` tool', () => {
    it('AC-1: a radio group of A, B and C; choosing B submits it', async () => {
      await show([QUESTION]);
      const group = card('Question waiting: Which one?');
      expect(within(group).getByText('Questions')).toBeTruthy();
      const radios = within(group).getByRole('radiogroup', { name: 'Pick' });
      expect(radios.getAttribute('aria-describedby')).toMatch(/description/);
      expect(
        within(radios)
          .getAllByRole('radio')
          .map((radio) => radio.closest('label')?.textContent),
      ).toEqual(['A', 'B', 'C', 'Own answer']);
      fireEvent.click(within(radios).getByRole('radio', { name: 'B' }));
      submit();
      expect(commands()).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.submitForm.command,
          sessionID: 'ses_a',
          form: 'que_1',
          answer: { q0: 'B' },
        },
      ]);
    });

    it('typing an own answer chooses it, and Enter there submits it', async () => {
      await show([QUESTION]);
      const own = screen.getByRole('textbox', { name: 'Own answer' });
      fireEvent.click(screen.getByRole('radio', { name: 'A' }));
      fireEvent.input(own, { target: { value: 'D' } });
      expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Own answer' }).checked).toBe(
        true,
      );
      fireEvent.keyDown(own, { key: 'Enter' });
      expect(commands()).toEqual([expect.objectContaining({ answer: { q0: 'D' } })]);
    });

    it('leaves a question without an answer out: OpenCode tells the agent it is unanswered', async () => {
      await show([QUESTION]);
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: {} })]);
    });

    it('shows the questions of a call in the history with their answers, or "Unanswered"', async () => {
      const messages: ViewMessage[] = [
        {
          id: 'msg_1',
          role: 'assistant',
          parts: [
            {
              kind: 'tool',
              id: 'call_q',
              name: 'question',
              status: 'completed',
              icon: 'comment-discussion',
              input: '{}',
              questions: [
                { title: 'Pick', text: 'Which one?', answers: ['B'] },
                { text: 'And?', answers: ['A', 'zz'] },
                { text: 'Skipped?', answers: [] },
              ],
              moreQuestions: 2,
            },
          ],
        },
      ];
      await show([], { messages });
      const list = root.querySelector<HTMLElement>('[data-oc-id="chat.question-list"]');
      expect(
        list &&
          within(list)
            .getAllByRole('listitem')
            .map((item) => item.textContent),
      ).toEqual([
        'PickWhich one?Your answer: B',
        'And?Your answer: A, zz',
        'Skipped?Your answer: Unanswered',
        'and 2 more',
      ]);
    });

    it('announces a note on a question call as a question, not a permission request', async () => {
      const call = (note?: 'answered-elsewhere'): ViewMessage => ({
        id: 'msg_1',
        role: 'assistant',
        parts: [
          {
            kind: 'tool',
            id: 'call_q',
            name: 'question',
            status: 'waiting',
            icon: 'comment-discussion',
            input: '{}',
            questions: [{ text: 'Which one?' }],
            ...(note ? { permissionNote: note } : {}),
          },
        ],
      });
      await show([], { messages: [call()] });
      await host({ type: 'patch', protocol: PROTOCOL, messages: [call('answered-elsewhere')] });
      expect(root.querySelector('[data-oc-id="chat.announcer"]')?.textContent).toBe(
        'Question: Answered in another client',
      );
    });
  });

  describe('every type of field', () => {
    it('a text is multi-line: Enter is a new line, not Submit', async () => {
      await show([form([{ type: 'string', key: 'note', title: 'Note', placeholder: 'Say it' }])]);
      const text = screen.getByRole('textbox', { name: 'Note' });
      expect(text.tagName).toBe('TEXTAREA');
      expect(text.getAttribute('placeholder')).toBe('Say it');
      fireEvent.keyDown(text, { key: 'Enter' });
      expect(commands()).toEqual([]);
      fireEvent.input(text, { target: { value: 'one\ntwo' } });
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: { note: 'one\ntwo' } })]);
    });

    it('a number is checked on Submit: not a number, not whole, below the minimum', async () => {
      await show([
        form([
          { type: 'number', key: 'ratio', title: 'Ratio', maximum: 1 },
          { type: 'integer', key: 'count', title: 'Count', minimum: 2, default: 3 },
        ]),
      ]);
      const ratio = screen.getByRole('textbox', { name: 'Ratio' });
      const count = screen.getByRole('textbox', { name: 'Count' });
      expect((count as HTMLInputElement).value).toBe('3');
      fireEvent.input(ratio, { target: { value: 'abc' } });
      fireEvent.input(count, { target: { value: '2.5' } });
      submit();
      expect(commands()).toEqual([]);
      expect(ratio.getAttribute('aria-invalid')).toBe('true');
      expect(document.activeElement).toBe(ratio);
      const error = (id: string | null) => document.getElementById(id?.split(' ').at(-1) ?? '');
      expect(error(ratio.getAttribute('aria-describedby'))?.textContent).toBe('Enter a number.');
      expect(error(count.getAttribute('aria-describedby'))?.textContent).toBe(
        'Enter a whole number.',
      );
      // Typing in a field takes its error away.
      fireEvent.input(ratio, { target: { value: '2' } });
      expect(ratio.getAttribute('aria-invalid')).toBeNull();
      fireEvent.input(count, { target: { value: '1' } });
      submit();
      expect(error(ratio.getAttribute('aria-describedby'))?.textContent).toBe('At most 1.');
      expect(error(count.getAttribute('aria-describedby'))?.textContent).toBe('At least 2.');
      fireEvent.input(ratio, { target: { value: '0.5' } });
      fireEvent.input(count, { target: { value: '4' } });
      // Enter in a single-line field submits.
      fireEvent.keyDown(count, { key: 'Enter' });
      expect(commands()).toEqual([expect.objectContaining({ answer: { ratio: 0.5, count: 4 } })]);
    });

    it('a boolean is a checkbox; its default goes', async () => {
      await show([
        form([
          { type: 'boolean', key: 'sure', title: 'Sure', default: true },
          { type: 'boolean', key: 'twice', title: 'Twice' },
        ]),
      ]);
      expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Sure' }).checked).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: 'Twice' }));
      submit();
      expect(commands()).toEqual([
        expect.objectContaining({ answer: { sure: true, twice: true } }),
      ]);
    });

    it('a multiselect is checkboxes with their counts checked; of at most one, a radio group', async () => {
      const options = ['x', 'y', 'z'].map((value) => ({ value, label: value.toUpperCase() }));
      await show([
        form([
          { type: 'multiselect', key: 'many', title: 'Many', options, minItems: 2, maxItems: 2 },
          { type: 'multiselect', key: 'one', title: 'One', options, maxItems: 1, default: ['y'] },
        ]),
      ]);
      const many = screen.getByRole('group', { name: 'Many' });
      expect(within(many).getAllByRole('checkbox')).toHaveLength(3);
      expect(
        within(screen.getByRole('radiogroup', { name: 'One' }))
          .getAllByRole<HTMLInputElement>('radio')
          .map((radio) => radio.checked),
      ).toEqual([false, true, false]);
      // Counts apply to an answer: one choice is too few, nothing is no answer (not required).
      fireEvent.click(within(many).getByRole('checkbox', { name: 'X' }));
      submit();
      expect(commands()).toEqual([]);
      expect(screen.getByText('Choose at least 2.')).toBeTruthy();
      for (const name of ['Y', 'Z']) fireEvent.click(within(many).getByRole('checkbox', { name }));
      submit();
      expect(screen.getByText('Choose at most 2.')).toBeTruthy();
      fireEvent.click(within(many).getByRole('checkbox', { name: 'X' }));
      submit();
      expect(commands()).toEqual([
        expect.objectContaining({ answer: { many: ['y', 'z'], one: ['y'] } }),
      ]);
    });

    it('an external field is its description and its link, and answers nothing', async () => {
      await show([
        form([
          {
            type: 'external',
            key: 'web',
            title: 'Sign in',
            description: 'In the browser',
            url: 'https://example.com/a',
          },
        ]),
      ]);
      expect(screen.getByText('Answered outside the chat editor.')).toBeTruthy();
      expect(screen.getByRole('link', { name: 'https://example.com/a' }).getAttribute('href')).toBe(
        'https://example.com/a',
      );
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: {} })]);
    });

    it('a required field says so, is `aria-required`, and must be answered', async () => {
      await show([
        form([
          { type: 'string', key: 'name', title: 'Name', description: 'Yours', required: true },
        ]),
      ]);
      const name = screen.getByRole('textbox', { name: 'Name (required)' });
      expect(name.getAttribute('aria-required')).toBe('true');
      submit();
      expect(commands()).toEqual([]);
      expect(name.getAttribute('aria-invalid')).toBe('true');
      const described = (name.getAttribute('aria-describedby') ?? '').split(' ');
      expect(described.map((id) => document.getElementById(id)?.textContent)).toEqual([
        'Yours',
        'Answer this field.',
      ]);
      expect(
        root.querySelector('[data-oc-id="chat.form-field"]')?.getAttribute('data-oc-state'),
      ).toBe('invalid');
    });

    it('a field with `minLength` and `maxLength` counts characters as the user does', async () => {
      await show([
        form([{ type: 'string', key: 'code', title: 'Code', minLength: 2, maxLength: 3 }]),
      ]);
      const code = screen.getByRole('textbox', { name: 'Code' });
      fireEvent.input(code, { target: { value: '😀' } });
      submit();
      expect(screen.getByText('At least 2 characters.')).toBeTruthy();
      fireEvent.input(code, { target: { value: '😀😀😀😀' } });
      submit();
      expect(screen.getByText('At most 3 characters.')).toBeTruthy();
      fireEvent.input(code, { target: { value: '😀😀😀' } });
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: { code: '😀😀😀' } })]);
    });
  });

  describe('`when` (AC-2)', () => {
    const fields: ViewFormField[] = [
      {
        type: 'string',
        key: 'kind',
        title: 'Kind',
        options: [
          { value: 'app', label: 'App' },
          { value: 'lib', label: 'Library' },
        ],
      },
      {
        type: 'string',
        key: 'port',
        title: 'Port',
        when: [{ key: 'kind', op: 'eq', value: 'app' }],
      },
      { type: 'boolean', key: 'tls', title: 'TLS', when: [{ key: 'port', op: 'neq', value: '' }] },
      { type: 'string', key: 'secret', hidden: true, default: 'kept' },
    ];

    it('shows a field as soon as its condition holds, and hides it again; a chain folds', async () => {
      await show([form(fields)]);
      expect(screen.queryByRole('textbox', { name: 'Port' })).toBeNull();
      fireEvent.click(screen.getByRole('radio', { name: 'App' }));
      const port = screen.getByRole('textbox', { name: 'Port' });
      // `tls` needs a port that is not empty: an empty text is no answer, so it shows already.
      expect(screen.getByRole('checkbox', { name: 'TLS' })).toBeTruthy();
      fireEvent.input(port, { target: { value: '80' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'TLS' }));
      fireEvent.click(screen.getByRole('radio', { name: 'Library' }));
      expect(screen.queryByRole('textbox', { name: 'Port' })).toBeNull();
      expect(screen.queryByRole('checkbox', { name: 'TLS' })).toBeNull();
      // A hidden field never shows; its default goes. Hidden fields answer nothing.
      submit();
      expect(commands()).toEqual([
        expect.objectContaining({ answer: { kind: 'lib', secret: 'kept' } }),
      ]);
      // Back: what was typed is still there.
      fireEvent.click(screen.getByRole('radio', { name: 'App' }));
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Port' }).value).toBe('80');
    });

    // SPEC-PERM-05 AC-2
    it.each([0, 1, 3, 60])(
      'a boolean that shows %i text fields when checked: they appear only while it is checked',
      async (count) => {
        const names = Array.from({ length: count }, (_, i) => `Detail ${String(i)}`);
        await show([
          form([
            { type: 'boolean', key: 'more', title: 'More' },
            ...names.map((title, i): ViewFormField => ({
              type: 'string',
              key: `d${String(i)}`,
              title,
              when: [{ key: 'more', op: 'eq', value: true }],
            })),
          ]),
        ]);
        const more = screen.getByRole<HTMLInputElement>('checkbox', { name: 'More' });
        const detail = (name: string) => screen.queryByRole('textbox', { name });
        // Unchecked: no field.
        expect(more.checked).toBe(false);
        for (const name of names) expect(detail(name)).toBeNull();
        // Checking shows them all, unchecking hides them all again; twice over.
        for (let round = 0; round < 2; round++) {
          fireEvent.click(more);
          expect(more.checked).toBe(true);
          for (const name of names) expect(detail(name)).not.toBeNull();
          fireEvent.click(more);
          expect(more.checked).toBe(false);
          for (const name of names) expect(detail(name)).toBeNull();
        }
        // What a hidden field held answers nothing.
        if (count > 0) {
          fireEvent.click(more);
          fireEvent.input(screen.getByRole('textbox', { name: 'Detail 0' }), {
            target: { value: 'typed' },
          });
          fireEvent.click(more);
          submit();
          expect(commands()).toEqual([expect.objectContaining({ answer: { more: false } })]);
        }
      },
    );

    it('a condition in a loop or on a field there is not never holds', async () => {
      await show([
        form([
          { type: 'string', key: 'a', title: 'A', when: [{ key: 'b', op: 'neq', value: 'x' }] },
          { type: 'string', key: 'b', title: 'B', when: [{ key: 'a', op: 'neq', value: 'x' }] },
          { type: 'string', key: 'c', title: 'C', when: [{ key: 'gone', op: 'eq', value: 'x' }] },
          { type: 'string', key: 'd', title: 'D', when: [{ key: 'd', op: 'neq', value: 'x' }] },
          { type: 'string', key: 'e', title: 'E' },
        ]),
      ]);
      expect(
        within(card())
          .getAllByRole('textbox')
          .map((box) => box.getAttribute('aria-label') ?? box.id),
      ).toHaveLength(1);
      expect(screen.getByRole('textbox', { name: 'E' })).toBeTruthy();
      // The reason field is in the dismiss step only (#135).
      expect(screen.queryByRole('textbox', { name: 'Reason for the agent (optional)' })).toBeNull();
    });
  });

  describe('Dismiss (#135: a step of its own in the card)', () => {
    const REASON = 'Reason for the agent (optional)';
    const fields = () => root.querySelector<HTMLFieldSetElement>('[data-oc-id="chat.form-fields"]');
    const step = () => screen.queryByRole('group', { name: 'Dismiss these questions' });
    const openStep = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss...' }));
      settle();
    };

    it('the row: Submit first, the only primary button; "Dismiss..." last; no reason field next to Submit', async () => {
      await show([QUESTION]);
      const actions = root.querySelector('[data-oc-id="chat.form-actions"]');
      const buttons = within(actions as HTMLElement).getAllByRole('button');
      expect(buttons.map((button) => button.textContent)).toEqual(['Submit', 'Dismiss...']);
      expect(buttons.map((button) => button.className)).toEqual([
        'oc-button',
        'oc-button oc-secondary-button oc-card-last',
      ]);
      expect(screen.queryByRole('textbox', { name: REASON })).toBeNull();
      expect(step()).toBeNull();
    });

    it('opens in place of the buttons: the fields greyed and not editable, the focus in the reason, the hint describes both', async () => {
      await show([QUESTION]);
      fireEvent.click(screen.getByRole('radio', { name: 'B' }));
      openStep();
      await act(() => undefined);
      const group = step();
      expect(group).toBeTruthy();
      expect(card('Question waiting: Which one?').getAttribute('data-oc-state')).toBe('dismissing');
      expect(root.querySelector('[data-oc-id="chat.form-actions"]')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull();
      // The questions stay, but cannot be changed.
      expect(fields()?.disabled).toBe(true);
      expect(screen.getByRole<HTMLInputElement>('radio', { name: 'B' }).checked).toBe(true);
      const reason = within(group as HTMLElement).getByRole('textbox', { name: REASON });
      expect(document.activeElement).toBe(reason);
      const hint = document.getElementById(reason.getAttribute('aria-describedby') ?? '');
      expect(hint?.textContent).toBe('Without a reason the turn stops.');
      const send = within(group as HTMLElement).getByRole('button', { name: 'Dismiss and stop' });
      expect(send.getAttribute('aria-describedby')).toBe(hint?.id);
      expect(send.className).toBe('oc-button');
      fireEvent.input(reason, { target: { value: 'Not now' } });
      expect(hint?.textContent).toBe('The agent gets your reason and goes on.');
      // Enter in the reason is a new line: it never dismisses.
      fireEvent.keyDown(reason, { key: 'Enter' });
      expect(commands()).toEqual([]);
      fireEvent.click(within(group as HTMLElement).getByRole('button', { name: 'Dismiss' }));
      expect(commands()).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.dismissForm.command,
          sessionID: 'ses_a',
          form: 'que_1',
          reason: 'Not now',
        },
      ]);
    });

    it('without a reason "Dismiss and stop" sends none; white space only is no reason', async () => {
      await show([QUESTION]);
      openStep();
      fireEvent.input(screen.getByRole('textbox', { name: REASON }), { target: { value: '  ' } });
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss and stop' }));
      expect(commands()).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.dismissForm.command,
          sessionID: 'ses_a',
          form: 'que_1',
        },
      ]);
    });

    it('Cancel and Escape close it: the answers editable and kept, the reason kept, the focus back on "Dismiss..."', async () => {
      await show([QUESTION]);
      fireEvent.click(screen.getByRole('radio', { name: 'C' }));
      for (const close of ['cancel', 'escape'] as const) {
        openStep();
        await act(() => undefined);
        const reason = screen.getByRole<HTMLTextAreaElement>('textbox', { name: REASON });
        if (close === 'cancel') {
          fireEvent.input(reason, { target: { value: 'later' } });
          screen.getByRole('button', { name: 'Cancel' }).focus();
          fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        } else {
          expect(reason.value).toBe('later');
          fireEvent.keyDown(reason, { key: 'Escape' });
        }
        await act(() => undefined);
        expect(step()).toBeNull();
        expect(fields()?.disabled).toBe(false);
        expect(screen.getByRole<HTMLInputElement>('radio', { name: 'C' }).checked).toBe(true);
        expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss...' }));
        expect(card('Question waiting: Which one?').hasAttribute('data-oc-state')).toBe(false);
      }
      expect(commands()).toEqual([]);
      // Submit goes with the kept answers.
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: { q0: 'C' } })]);
    });

    it('Escape elsewhere in the card never dismisses, nor does it open the step', async () => {
      await show([QUESTION]);
      for (const element of [
        card('Question waiting: Which one?'),
        ...screen.getAllByRole('textbox'),
        ...screen.getAllByRole('button'),
      ]) {
        fireEvent.keyDown(element, { key: 'Escape' });
      }
      expect(commands()).toEqual([]);
      expect(step()).toBeNull();
      expect(screen.getByRole('group', { name: 'Question waiting: Which one?' })).toBeTruthy();
    });

    it('just opened, it sends nothing for 0.75 s: a second click of "Dismiss..." cannot dismiss', async () => {
      await show([QUESTION]);
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss...' }));
      const send = screen.getByRole('button', { name: 'Dismiss and stop' });
      expect(send.getAttribute('data-oc-state')).toBe('settling');
      expect(send.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(send);
      fireEvent.keyDown(screen.getByRole('textbox', { name: REASON }), { key: 'Escape' });
      expect(step()).toBeNull();
      // Opened again, it waits again.
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss...' }));
      void act(() => {
        vi.advanceTimersByTime(GRANT_SETTLE_MS - 1);
      });
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss and stop' }));
      expect(commands()).toEqual([]);
      settle();
      const ready = screen.getByRole('button', { name: 'Dismiss and stop' });
      expect(ready.getAttribute('data-oc-state')).toBeNull();
      expect(ready.getAttribute('aria-disabled')).toBeNull();
      fireEvent.click(ready);
      expect(commands()).toEqual([expect.objectContaining({ form: 'que_1' })]);
    });

    it('Escape anywhere in the card cancels it, also in the greyed fields', async () => {
      await show([QUESTION]);
      openStep();
      fireEvent.keyDown(screen.getByRole('radio', { name: 'B' }), { key: 'Escape' });
      expect(step()).toBeNull();
      openStep();
      fireEvent.keyDown(card('Question waiting: Which one?'), { key: 'Escape' });
      expect(step()).toBeNull();
      expect(commands()).toEqual([]);
    });

    it('a link of an external field is no link while the step is open, and is one again after', async () => {
      await show([
        form([{ type: 'external', key: 'web', title: 'Sign in', url: 'https://example.com/a' }]),
      ]);
      const link = () => root.querySelector('[data-oc-id="chat.form-link"]');
      openStep();
      expect(link()?.textContent).toBe('https://example.com/a');
      expect(link()?.hasAttribute('href')).toBe(false);
      expect(screen.queryByRole('link')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.getByRole('link', { name: 'https://example.com/a' }).getAttribute('href')).toBe(
        'https://example.com/a',
      );
    });

    it('a form of an MCP server: "Dismiss this form"', async () => {
      await show([form([{ type: 'string', key: 'x', title: 'X' }])]);
      openStep();
      expect(screen.getByRole('group', { name: 'Dismiss this form' })).toBeTruthy();
    });

    it("a subagent's card names it, and its hints say the subagent's turn (SPEC-SUB-03)", async () => {
      await show([{ ...QUESTION, subagent: 'explore' }]);
      const group = card('Question waiting: Which one?, from subagent explore');
      expect(within(group).getByText('from subagent explore')).toBeTruthy();
      openStep();
      expect(
        within(group).getByText('Without a reason the turn of the subagent stops.'),
      ).toBeTruthy();
      fireEvent.input(screen.getByRole('textbox', { name: REASON }), { target: { value: 'x' } });
      expect(within(group).getByText('The subagent gets your reason and goes on.')).toBeTruthy();
    });

    it('sending: "Sending...", the step stays with its buttons inert and the reason read-only', async () => {
      await show([QUESTION]);
      openStep();
      fireEvent.input(screen.getByRole('textbox', { name: REASON }), { target: { value: 'x' } });
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init([]).session, pending: [{ ...QUESTION, sending: true }] },
      });
      const group = card('Question waiting: Which one?');
      expect(group.getAttribute('data-oc-state')).toBe('sending');
      expect(within(group).getByText('Sending...')).toBeTruthy();
      expect(screen.getByRole('textbox', { name: REASON }).hasAttribute('readonly')).toBe(true);
      posted = [];
      for (const button of [screen.getByRole('button', { name: 'Dismiss' })]) {
        expect(button.getAttribute('aria-disabled')).toBe('true');
        fireEvent.click(button);
      }
      expect(commands()).toEqual([]);
    });

    it('a card that goes while its step is open (answered elsewhere): the focus moves on, nothing throws', async () => {
      const other = form([{ type: 'string', key: 'x', title: 'X' }], {
        id: 'frm_9',
        text: 'Other',
      });
      await show([QUESTION, other]);
      fireEvent.click(
        within(root.querySelector<HTMLElement>('[data-request="que_1"]') ?? root).getByRole(
          'button',
          { name: 'Dismiss...' },
        ),
      );
      await act(() => undefined);
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: REASON }));
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init([]).session, pending: [other] },
      });
      expect(document.activeElement).toBe(root.querySelector('[data-request="frm_9"]'));
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init([]).session, pending: [] },
      });
      await act(() => undefined);
      expect(document.activeElement).toBe(
        screen.getByRole('textbox', { name: /^(Ask OpenCode|Queue a message)/ }),
      );
    });

    it('very long: a reason of 10,000 characters goes whole; the field takes no more', async () => {
      await show([QUESTION]);
      openStep();
      const reason = screen.getByRole<HTMLTextAreaElement>('textbox', { name: REASON });
      expect(reason.maxLength).toBe(MAX_FEEDBACK_LENGTH);
      const long = `${'word '.repeat(1999)}last.`;
      expect(long).toHaveLength(MAX_FEEDBACK_LENGTH);
      fireEvent.input(reason, { target: { value: long } });
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(commands()).toEqual([expect.objectContaining({ reason: long })]);
    });
  });

  describe('the host and OpenCode', () => {
    it("shows OpenCode's refusal of a field at the field, and gives it the focus", async () => {
      await show([form([{ type: 'string', key: 'name', title: 'Name' }])]);
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'form',
        ok: false,
        form: 'frm_1',
        field: 'name',
        error: 'OpenCode did not accept this answer: Expected string for form field: name',
      });
      const name = screen.getByRole('textbox', { name: 'Name' });
      expect(name.getAttribute('aria-invalid')).toBe('true');
      expect(document.activeElement).toBe(name);
      expect(screen.getByText(/Expected string for form field: name/)).toBeTruthy();
      expect(root.querySelector('[data-oc-id="chat.action-error"]')).toBeNull();
    });

    it('shows a refusal without a field, or of a field the card has not, as the action error', async () => {
      await show([form([{ type: 'string', key: 'name', title: 'Name' }])]);
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'form',
        ok: false,
        form: 'frm_1',
        error: 'Not connected to OpenCode.',
      });
      expect(root.querySelector('[data-oc-id="chat.action-error"]')?.textContent).toBe(
        'Not connected to OpenCode.',
      );
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'form',
        ok: false,
        form: 'frm_1',
        field: 'other',
        error: 'OpenCode did not accept this answer.',
      });
      expect(root.querySelector('[data-oc-id="chat.action-error"]')?.textContent).toBe(
        'OpenCode did not accept this answer.',
      );
    });

    it('waits while its answer is on its way, and while not connected (inert, not disabled)', async () => {
      await show([{ ...QUESTION, sending: true }]);
      const group = card('Question waiting: Which one?');
      expect(group.getAttribute('aria-busy')).toBe('true');
      expect(within(group).getByText('Sending...')).toBeTruthy();
      for (const button of within(group).getAllByRole('button')) {
        expect(button.getAttribute('aria-disabled')).toBe('true');
        fireEvent.click(button);
      }
      expect(commands()).toEqual([]);
      stop?.();
      await show([QUESTION], {
        connection: { state: 'disconnected', text: 'x', retry: true },
      });
      for (const button of within(card('Question waiting: Which one?')).getAllByRole('button')) {
        expect(button.getAttribute('aria-disabled')).toBe('true');
        fireEvent.click(button);
      }
      expect(commands()).toEqual([]);
    });

    it('a form that went with the focus in it hands it to the next card, else the input box', async () => {
      await show([QUESTION, form([{ type: 'string', key: 'x', title: 'X' }])]);
      screen.getByRole('radio', { name: 'A' }).focus();
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: {
          ...init([]).session,
          pending: [form([{ type: 'string', key: 'x', title: 'X' }])],
        },
      });
      expect(document.activeElement).toBe(card());
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init([]).session, pending: [] },
      });
      await act(() => undefined);
      expect(document.activeElement).toBe(
        screen.getByRole('textbox', { name: /^(Ask OpenCode|Queue a message)/ }),
      );
    });
  });

  describe('the Command Palette (SPEC-PLAT-02)', () => {
    const run = (action: 'submitForm' | 'dismissForm' | 'allowOnce' | 'deny') =>
      host({ type: 'run', protocol: PROTOCOL, action });

    it('Submit and Dismiss answer the focused card as its buttons do; without one, it gets the focus', async () => {
      await show([QUESTION]);
      await run('submitForm');
      expect(commands()).toEqual([]);
      expect(document.activeElement).toBe(card('Question waiting: Which one?'));
      fireEvent.click(screen.getByRole('radio', { name: 'C' }));
      // The next run comes later than a held keybinding's repeat would (issue 135).
      settle();
      await run('submitForm');
      expect(commands()).toEqual([expect.objectContaining({ form: 'que_1', answer: { q0: 'C' } })]);
      posted = [];
      // Dismiss never skips its step (#135): the first run opens it, the reason takes the focus.
      await run('dismissForm');
      await act(() => undefined);
      expect(commands()).toEqual([]);
      expect(document.activeElement).toBe(
        screen.getByRole('textbox', { name: 'Reason for the agent (optional)' }),
      );
      // A held keybinding runs it again at once: it never sends from the step it just opened.
      await run('dismissForm');
      expect(commands()).toEqual([]);
      expect(screen.getByRole('group', { name: 'Dismiss these questions' })).toBeTruthy();
      settle();
      // Submit is not in the step: the action error says so, nothing goes.
      await run('submitForm');
      expect(commands()).toEqual([]);
      expect(root.querySelector('[data-oc-id="chat.action-error"]')?.textContent).toBe(
        'Finish or cancel the open step of this card first.',
      );
      // A second run in the step, once the key was let go, sends as its button does: "Dismiss and
      // stop" without a reason.
      settle();
      await run('dismissForm');
      expect(commands()).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.dismissForm.command,
          sessionID: 'ses_a',
          form: 'que_1',
        },
      ]);
    });

    it('a permission answer on a form card, or Submit on a permission card, says so', async () => {
      await show([
        { id: 'per_1', kind: 'permission', text: 'read .env', action: 'read' },
        QUESTION,
      ]);
      card('Question waiting: Which one?').focus();
      await run('allowOnce');
      await run('deny');
      expect(commands()).toEqual([]);
      expect(root.querySelector('[data-oc-id="chat.action-error"]')?.textContent).toBe(
        'This command does not answer the focused card.',
      );
      screen.getByRole('group', { name: 'Permission needed: read .env' }).focus();
      await run('submitForm');
      expect(commands()).toEqual([]);
    });
  });

  describe('German (SPEC-PLAT-01)', () => {
    it('shows the card in German', async () => {
      await show(
        [{ ...QUESTION, fields: [{ ...QUESTION.fields![0]!, required: true } as ViewFormField] }],
        {
          language: 'de',
          strings: strings(DE),
        },
      );
      const group = card('Offene Frage: Which one?');
      expect(within(group).getByText('Fragen')).toBeTruthy();
      expect(within(group).getByRole('radio', { name: 'Eigene Antwort' })).toBeTruthy();
      fireEvent.click(within(group).getByRole('button', { name: 'Senden' }));
      expect(within(group).getByText('Beantworten Sie dieses Feld.')).toBeTruthy();
      expect(within(group).getByText('(erforderlich)', { exact: false })).toBeTruthy();
      fireEvent.click(within(group).getByRole('button', { name: 'Verwerfen...' }));
      const step = within(group).getByRole('group', { name: 'Diese Fragen verwerfen' });
      expect(
        within(step).getByRole('textbox', { name: 'Begründung für den Agenten (optional)' }),
      ).toBeTruthy();
      expect(within(step).getByText('Ohne Begründung endet die Antwort.')).toBeTruthy();
      expect(within(step).getByRole('button', { name: 'Verwerfen und stoppen' })).toBeTruthy();
      expect(within(step).getByRole('button', { name: 'Abbrechen' })).toBeTruthy();
    });
  });

  describe('0, 1, n and very many', () => {
    const text = (index: number): ViewFormField => ({
      type: 'string',
      key: `f${String(index)}`,
      title: `Field ${String(index)}`,
    });

    it('a form of no fields: Submit sends an empty answer, Dismiss works', async () => {
      await show([form([])]);
      expect(root.querySelectorAll('[data-oc-id="chat.form-field"]')).toHaveLength(0);
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: {} })]);
    });

    it('30 fields, and "and N more" after the fields the host cut', async () => {
      await show([
        form(
          Array.from({ length: 30 }, (_, index) => text(index)),
          { moreFields: 70 },
        ),
      ]);
      expect(root.querySelectorAll('[data-oc-id="chat.form-field"]')).toHaveLength(30);
      expect(screen.getByText('and 70 more')).toBeTruthy();
      fireEvent.input(screen.getByRole('textbox', { name: 'Field 29' }), {
        target: { value: 'z' },
      });
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: { f29: 'z' } })]);
    });

    it('60 fields: the Dismiss step greys all of them at once, and Cancel gives them back (#135)', async () => {
      await show([form(Array.from({ length: 60 }, (_, index) => text(index)))]);
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss...' }));
      const fields = root.querySelector<HTMLFieldSetElement>('[data-oc-id="chat.form-fields"]');
      expect(fields?.disabled).toBe(true);
      expect(screen.getAllByRole('textbox').filter((box) => box.closest('fieldset'))).toHaveLength(
        60,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(fields?.disabled).toBe(false);
      fireEvent.input(screen.getByRole('textbox', { name: 'Field 59' }), {
        target: { value: 'z' },
      });
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: { f59: 'z' } })]);
    });

    it('a choice of no options is a text; of one; of 200, and "and N more"', async () => {
      const options = (count: number) =>
        Array.from({ length: count }, (_, index) => ({
          value: `v${String(index)}`,
          label: `O${String(index)}`,
        }));
      await show([
        form([
          { type: 'string', key: 'none', title: 'None', options: [] },
          { type: 'string', key: 'one', title: 'One', options: options(1) },
          {
            type: 'multiselect',
            key: 'many',
            title: 'Many',
            options: options(200),
            moreOptions: 800,
          },
        ]),
      ]);
      expect(screen.getByRole('textbox', { name: 'None' }).tagName).toBe('TEXTAREA');
      expect(
        within(screen.getByRole('radiogroup', { name: 'One' })).getAllByRole('radio'),
      ).toHaveLength(1);
      const many = screen.getByRole('group', { name: 'Many' });
      expect(within(many).getAllByRole('checkbox')).toHaveLength(200);
      expect(within(many).getByText('and 800 more')).toBeTruthy();
      fireEvent.click(within(many).getByRole('checkbox', { name: 'O199' }));
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: { many: ['v199'] } })]);
    });

    it('texts: empty, one character, 100,000 characters, a long word without spaces', async () => {
      const word = 'x'.repeat(5000);
      await show([
        form([
          { type: 'string', key: 'empty', title: '' },
          { type: 'string', key: 'one', title: 'a' },
          { type: 'string', key: 'long', title: word, description: word },
        ]),
      ]);
      // An empty title names the field by its key.
      expect(screen.getByRole('textbox', { name: 'empty' })).toBeTruthy();
      fireEvent.input(screen.getByRole('textbox', { name: 'a' }), { target: { value: 'b' } });
      const answer = 'y'.repeat(100_000);
      fireEvent.input(screen.getByRole('textbox', { name: word }), { target: { value: answer } });
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: { one: 'b', long: answer } })]);
    });

    it('answers longer than the host takes are not sent: the action error says so', async () => {
      await show([form([text(0), text(1)])]);
      const half = 'y'.repeat(MAX_ANSWER_LENGTH / 2 + 1);
      fireEvent.input(screen.getByRole('textbox', { name: 'Field 0' }), {
        target: { value: half },
      });
      fireEvent.input(screen.getByRole('textbox', { name: 'Field 1' }), {
        target: { value: half },
      });
      submit();
      expect(commands()).toEqual([]);
      expect(root.querySelector('[data-oc-id="chat.action-error"]')?.textContent).toBe(
        'The answers are too long: 262,144 characters at most.',
      );
    });

    it('30 forms with permission cards: each its own card, the count of all', async () => {
      await show([
        ...Array.from({ length: 30 }, (_, index) =>
          form([text(0)], { id: `frm_${String(index)}`, text: `Form ${String(index)}` }),
        ),
        ...Array.from({ length: 30 }, (_, index): ViewPending => ({
          id: `per_${String(index)}`,
          kind: 'permission',
          text: `read ${String(index)}`,
          action: 'read',
        })),
      ]);
      expect(root.querySelectorAll('[data-oc-id="chat.form-card"]')).toHaveLength(30);
      expect(root.querySelectorAll('[data-oc-id="chat.permission-card"]')).toHaveLength(30);
      expect(screen.getByText('60 requests are waiting')).toBeTruthy();
      // A step in each of them: every card its own, the others keep their row.
      for (const button of screen.getAllByRole('button', { name: /^(Deny|Dismiss)\.\.\.$/ })) {
        fireEvent.click(button);
      }
      expect(root.querySelectorAll('[data-step]')).toHaveLength(60);
      expect(root.querySelectorAll('[data-oc-id="chat.form-dismiss-step"]')).toHaveLength(30);
      expect(root.querySelectorAll('[data-oc-id="chat.permission-deny-step"]')).toHaveLength(30);
      fireEvent.click(
        within(card('Question waiting: Form 29')).getByRole('button', { name: 'Cancel' }),
      );
      expect(root.querySelectorAll('[data-step]')).toHaveLength(59);
      expect(commands()).toEqual([]);
    });
  });

  describe('review fixes', () => {
    it('a hidden chat editor shows a typed own answer and reason again; a form that went takes them with it', async () => {
      await show([QUESTION]);
      fireEvent.input(screen.getByRole('textbox', { name: 'Own answer' }), {
        target: { value: 'my branch' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss...' }));
      fireEvent.input(screen.getByRole('textbox', { name: 'Reason for the agent (optional)' }), {
        target: { value: 'not now' },
      });
      // Hidden: VS Code drops the webview and keeps what `setState` got.
      stop?.();
      root.replaceChildren();
      await show([QUESTION]);
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Own answer' }).value).toBe(
        'my branch',
      );
      expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Own answer' }).checked).toBe(
        true,
      );
      // The step opens closed again; the reason typed in it is there (#135).
      expect(screen.queryByRole('group', { name: 'Dismiss these questions' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss...' }));
      expect(
        screen.getByRole<HTMLTextAreaElement>('textbox', {
          name: 'Reason for the agent (optional)',
        }).value,
      ).toBe('not now');
      // The host never hears of it (SPEC-PLAT-04).
      expect(JSON.stringify(posted)).not.toContain('my branch');
      // The form went: its draft goes, also from what `setState` keeps.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init([]).session, pending: [] },
      });
      expect(JSON.stringify(kept)).not.toContain('my branch');
      expect(JSON.stringify(kept)).not.toContain('not now');
      stop?.();
      root.replaceChildren();
      await show([QUESTION]);
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Own answer' }).value).toBe('');
    });

    it('a hidden chat editor shows the feedback typed in a deny step again; a card that went takes it with it (#135)', async () => {
      const permission: ViewPending = {
        id: 'per_1',
        kind: 'permission',
        text: 'read .env',
        action: 'read',
      };
      await show([permission]);
      fireEvent.click(screen.getByRole('button', { name: 'Deny...' }));
      fireEvent.input(screen.getByRole('textbox', { name: 'Feedback for the agent (optional)' }), {
        target: { value: 'not the secrets' },
      });
      stop?.();
      root.replaceChildren();
      await show([permission]);
      // The step opens closed again; the feedback typed in it is there.
      expect(root.querySelector('[data-step]')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Deny...' }));
      expect(
        screen.getByRole<HTMLTextAreaElement>('textbox', {
          name: 'Feedback for the agent (optional)',
        }).value,
      ).toBe('not the secrets');
      expect(JSON.stringify(posted)).not.toContain('not the secrets');
      // Very long: kept whole, up to what the host takes.
      const long = 'x'.repeat(MAX_FEEDBACK_LENGTH);
      fireEvent.input(screen.getByRole('textbox', { name: 'Feedback for the agent (optional)' }), {
        target: { value: long },
      });
      stop?.();
      root.replaceChildren();
      await show([permission]);
      fireEvent.click(screen.getByRole('button', { name: 'Deny...' }));
      expect(
        screen.getByRole<HTMLTextAreaElement>('textbox', {
          name: 'Feedback for the agent (optional)',
        }).value,
      ).toBe(long);
      // The card went: its feedback goes, also from what `setState` keeps.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init([]).session, pending: [] },
      });
      expect(JSON.stringify(kept)).not.toContain('x'.repeat(100));
      stop?.();
      root.replaceChildren();
      await show([permission]);
      fireEvent.click(screen.getByRole('button', { name: 'Deny...' }));
      expect(
        screen.getByRole<HTMLTextAreaElement>('textbox', {
          name: 'Feedback for the agent (optional)',
        }).value,
      ).toBe('');
    });

    it('a draft stays while not connected, even if the list of what waits is empty then', async () => {
      await show([QUESTION]);
      fireEvent.input(screen.getByRole('textbox', { name: 'Own answer' }), {
        target: { value: 'kept' },
      });
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        connection: { state: 'disconnected', text: 'x', retry: true },
        session: { ...init([]).session, pending: [] },
      });
      expect(JSON.stringify(kept)).toContain('kept');
    });

    it("OpenCode's refusal of a field the card does not show is the action error", async () => {
      await show([
        form([
          { type: 'string', key: 'secret', title: 'Secret', hidden: true, default: 'x' },
          { type: 'boolean', key: 'more', title: 'More' },
          {
            type: 'string',
            key: 'extra',
            title: 'Extra',
            when: [{ key: 'more', op: 'eq', value: true }],
          },
        ]),
      ]);
      for (const field of ['secret', 'extra']) {
        await host({
          type: 'result',
          protocol: PROTOCOL,
          action: 'form',
          ok: false,
          form: 'frm_1',
          field,
          error: `Refused ${field}`,
        });
        expect(root.querySelector('[data-oc-id="chat.action-error"]')?.textContent).toBe(
          `Refused ${field}`,
        );
      }
      expect(root.querySelector('[aria-invalid="true"]')).toBeNull();
    });

    it('numbers: "." always, "," in German; no hex, binary, octal or exponent', async () => {
      const port: ViewFormField = { type: 'number', key: 'n', title: 'N' };
      await show([form([port])]);
      const box = () => screen.getByRole('textbox', { name: 'N' });
      for (const text of ['0x10', '0b1', '0o7', '1e3', '1,5', '1.', 'Infinity']) {
        fireEvent.input(box(), { target: { value: text } });
        submit();
        expect(commands(), text).toEqual([]);
        expect(screen.getByText('Enter a number.')).toBeTruthy();
      }
      fireEvent.input(box(), { target: { value: ' -1.5 ' } });
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: { n: -1.5 } })]);
      stop?.();
      root.replaceChildren();
      kept = undefined;
      await show([form([port])], { language: 'de', strings: strings(DE) });
      fireEvent.input(box(), { target: { value: '1,5' } });
      fireEvent.click(screen.getByRole('button', { name: 'Senden' }));
      fireEvent.input(box(), { target: { value: '2.5' } });
      fireEvent.click(screen.getByRole('button', { name: 'Senden' }));
      expect(commands().map((command) => command.answer)).toEqual([{ n: 1.5 }, { n: 2.5 }]);
    });

    it('white space only is no answer; an own answer that is a chosen option goes once', async () => {
      const options = ['x', 'y'].map((value) => ({ value, label: value.toUpperCase() }));
      await show([
        form([
          { type: 'string', key: 'name', title: 'Name', required: true },
          { type: 'multiselect', key: 'm', title: 'M', options, custom: true },
        ]),
      ]);
      fireEvent.input(screen.getByRole('textbox', { name: 'Name (required)' }), {
        target: { value: '   ' },
      });
      submit();
      expect(commands()).toEqual([]);
      expect(screen.getByText('Answer this field.')).toBeTruthy();
      fireEvent.input(screen.getByRole('textbox', { name: 'Name (required)' }), {
        target: { value: ' a ' },
      });
      fireEvent.click(screen.getByRole('checkbox', { name: 'X' }));
      fireEvent.input(screen.getByRole('textbox', { name: 'Own answer' }), {
        target: { value: 'x' },
      });
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: { name: ' a ', m: ['x'] } })]);
    });

    it('at most 0 choices takes none', async () => {
      const options = [{ value: 'x', label: 'X' }];
      await show([form([{ type: 'multiselect', key: 'm', title: 'M', options, maxItems: 0 }])]);
      fireEvent.click(screen.getByRole('checkbox', { name: 'X' }));
      submit();
      expect(commands()).toEqual([]);
      expect(screen.getByText('Choose at most 0.')).toBeTruthy();
      fireEvent.click(screen.getByRole('checkbox', { name: 'X' }));
      submit();
      expect(commands()).toEqual([expect.objectContaining({ answer: {} })]);
    });

    it('checkboxes of a multiselect and the own answer are described by the description and the error', async () => {
      const options = [{ value: 'x', label: 'X' }];
      await show([
        form([
          {
            type: 'multiselect',
            key: 'm',
            title: 'M',
            description: 'Pick some',
            options,
            custom: true,
            minItems: 2,
          },
        ]),
      ]);
      fireEvent.click(screen.getByRole('checkbox', { name: 'X' }));
      submit();
      for (const control of [
        screen.getByRole('checkbox', { name: 'X' }),
        screen.getByRole('textbox', { name: 'Own answer' }),
      ]) {
        const described = (control.getAttribute('aria-describedby') ?? '').split(' ');
        expect(described.map((id) => document.getElementById(id)?.textContent)).toEqual([
          'Pick some',
          'Choose at least 2.',
        ]);
      }
    });

    it('while the answer is on its way, text and number fields are read-only; the reason is in the dismiss step', async () => {
      await show([
        form(
          [
            { type: 'string', key: 't', title: 'T' },
            { type: 'number', key: 'n', title: 'N' },
          ],
          { sending: true },
        ),
      ]);
      for (const name of ['T', 'N']) {
        expect(screen.getByRole('textbox', { name }).hasAttribute('readonly'), name).toBe(true);
      }
    });
  });
});
