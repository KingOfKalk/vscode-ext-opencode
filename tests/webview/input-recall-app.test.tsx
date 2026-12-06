// @vitest-environment jsdom
// FR-CHAT-24, SPEC-CHAT-18: the recall of earlier messages in the input box of the app: the keys
// in the text area, the draft, the announcement, and what the IME and the modifiers keep. The
// decisions are in input-recall.test.ts; the lines a wrapped text has are measured by the E2E test.
import { act, fireEvent, screen } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostMessage, InitMessage, ViewMessage } from '../../src/chat/protocol';
import { MAX_PROMPT_LENGTH, PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

const userMessage = (index: number, text = `message ${String(index)}`): ViewMessage => ({
  id: `msg_${String(index)}`,
  role: 'user',
  text,
});

/** n user messages, each answered, as a session has them. */
function history(count: number, text?: (index: number) => string): ViewMessage[] {
  return Array.from({ length: count }, (_, index) => [
    userMessage(index + 1, text?.(index + 1)),
    {
      id: `ans_${String(index + 1)}`,
      role: 'assistant' as const,
      parts: [
        { kind: 'text' as const, text: `answer ${String(index + 1)}`, state: 'done' as const },
      ],
    },
  ]).flat();
}

function init(messages: ViewMessage[]): InitMessage {
  return {
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings,
    theme: 'dark',
    session: {
      id: 'ses_a',
      title: 'Recall',
      status: 'idle',
      statusText: 'Idle',
      icon: 'circle-outline',
      presence: 'known',
    },
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages,
  };
}

describe('recall in the input box (SPEC-CHAT-18)', () => {
  let saved: unknown[];
  let stop: (() => void) | undefined;
  let root: HTMLElement;
  const api = {
    postMessage: () => undefined,
    getState: () => undefined,
    setState: (state: unknown) => saved.push(state),
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const open = async (messages: ViewMessage[]) => {
    stop = start(api, root);
    await host(init(messages));
    return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to OpenCode' });
  };
  /** Types `text` into the field, the caret at `caret` (the end). */
  const type = (field: HTMLTextAreaElement, text: string, caret = text.length) => {
    fireEvent.input(field, { target: { value: text } });
    field.setSelectionRange(caret, caret);
  };
  /** A key press; true if the key was left to the browser (not prevented). */
  const press = (field: HTMLTextAreaElement, name: string, init: KeyboardEventInit = {}) =>
    fireEvent.keyDown(field, { key: name, ...init });
  const said = () => document.querySelector('[data-oc-id="chat.announcement"]')?.textContent;

  beforeEach(() => {
    vi.useFakeTimers();
    saved = [];
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
    vi.useRealTimers();
  });

  it('with 0 earlier messages the arrow keys keep their default', async () => {
    const field = await open([]);
    type(field, 'draft', 2);
    expect(press(field, 'ArrowUp')).toBe(true);
    expect(press(field, 'ArrowDown')).toBe(true);
    expect(field.value).toBe('draft');
    expect(said()).toBeUndefined();
  });

  it('with answers only (no message with text) the arrow keys keep their default', async () => {
    const field = await open([
      { id: 'a1', role: 'assistant', parts: [{ kind: 'text', text: 'hello', state: 'done' }] },
      { id: 'u2', role: 'user', text: '' },
    ]);
    type(field, 'draft', 0);
    expect(press(field, 'ArrowUp')).toBe(true);
    expect(field.value).toBe('draft');
  });

  it('recalls the one message, announces it, and brings the draft back', async () => {
    const field = await open(history(1));
    type(field, 'my draft');
    expect(press(field, 'ArrowUp')).toBe(false);
    expect(field.value).toBe('message 1');
    expect(field.selectionStart).toBe(0);
    expect(said()).toBe('Message 1 of 1');
    // The oldest: ArrowUp moves the caret as usual.
    expect(press(field, 'ArrowUp')).toBe(true);
    expect(field.value).toBe('message 1');
    // One line: ArrowDown is on its last line, and brings the draft back.
    expect(press(field, 'ArrowDown')).toBe(false);
    expect(field.value).toBe('my draft');
    expect(said()).toBe('Draft');
  });

  it('walks 30 messages with the arrow keys and announces each, counted from the newest', async () => {
    const field = await open(history(30));
    type(field, 'typed');
    for (let step = 1; step <= 30; step++) {
      expect(press(field, 'ArrowUp')).toBe(false);
      expect(field.value).toBe(`message ${String(31 - step)}`);
      expect(said()).toBe(`Message ${String(step)} of 30`);
    }
    expect(press(field, 'ArrowUp')).toBe(true);
    expect(field.value).toBe('message 1');
    for (let step = 29; step >= 1; step--) {
      field.setSelectionRange(field.value.length, field.value.length);
      expect(press(field, 'ArrowDown')).toBe(false);
      expect(said()).toBe(`Message ${String(step)} of 30`);
    }
    field.setSelectionRange(field.value.length, field.value.length);
    expect(press(field, 'ArrowDown')).toBe(false);
    expect(field.value).toBe('typed');
    expect(said()).toBe('Draft');
  });

  it('recalls from 1000 messages', async () => {
    const field = await open(history(1000));
    expect(press(field, 'ArrowUp')).toBe(false);
    expect(field.value).toBe('message 1000');
    expect(said()).toBe('Message 1 of 1000');
  });

  it('recalls a message of 262,144 characters into the field and the draft', async () => {
    const long = 'é'.repeat(MAX_PROMPT_LENGTH);
    const field = await open(history(2, (index) => (index === 2 ? long : 'short')));
    expect(press(field, 'ArrowUp')).toBe(false);
    expect(field.value).toHaveLength(MAX_PROMPT_LENGTH);
    expect(said()).toBe('Message 1 of 2');
    // The recalled text is the draft: the view state keeps it, and it is not too long to send.
    expect((saved.at(-1) as { draft?: string }).draft).toBe(long);
    expect(screen.queryByText(/too long/)).toBeNull();
    // And back to the draft past the newest.
    field.setSelectionRange(long.length, long.length);
    press(field, 'ArrowDown');
    expect(field.value).toBe('');
  });

  it('keeps a multi-line draft: the caret moves in it, and ArrowUp on its first line recalls', async () => {
    const field = await open(history(2));
    type(field, 'one\ntwo\nthree', 9);
    expect(press(field, 'ArrowUp')).toBe(true);
    expect(field.value).toBe('one\ntwo\nthree');
    field.setSelectionRange(2, 2);
    expect(press(field, 'ArrowUp')).toBe(false);
    expect(field.value).toBe('message 2');
    press(field, 'ArrowDown');
    expect(field.value).toBe('one\ntwo\nthree');
  });

  it('goes through a multi-line message line by line before the next one', async () => {
    const field = await open(history(2, (index) => (index === 2 ? 'a\nb' : 'old')));
    expect(press(field, 'ArrowUp')).toBe(false);
    expect(field.value).toBe('a\nb');
    // The caret is at the start: first line, so the next ArrowUp goes on.
    expect(press(field, 'ArrowUp')).toBe(false);
    expect(field.value).toBe('old');
    // Down from the one-line 'old' goes back to the two-line message, the caret at its end.
    expect(press(field, 'ArrowDown')).toBe(false);
    expect(field.value).toBe('a\nb');
    expect(field.selectionStart).toBe(3);
    // On its first line (a line break after the caret) Down moves the caret as usual.
    field.setSelectionRange(0, 0);
    expect(press(field, 'ArrowDown')).toBe(true);
    expect(field.value).toBe('a\nb');
    // On its last line it brings the draft back.
    field.setSelectionRange(3, 3);
    expect(press(field, 'ArrowDown')).toBe(false);
    expect(field.value).toBe('');
  });

  it('makes an edited recalled message the draft', async () => {
    const field = await open(history(2));
    type(field, 'first');
    press(field, 'ArrowUp');
    type(field, 'message 2, edited');
    field.setSelectionRange(0, 0);
    press(field, 'ArrowUp');
    expect(field.value).toBe('message 2');
    press(field, 'ArrowDown');
    expect(field.value).toBe('message 2, edited');
  });

  it('keeps the recalled text in the draft that VS Code saves, so a reload keeps it', async () => {
    const field = await open(history(2));
    press(field, 'ArrowUp');
    await act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(saved.at(-1)).toMatchObject({ draft: 'message 2' });
  });

  it.each([
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
    ['ctrl', { ctrlKey: true }],
    ['meta', { metaKey: true }],
  ])('leaves the arrow keys with %s alone', async (_name, modifier) => {
    const field = await open(history(2));
    expect(press(field, 'ArrowUp', modifier)).toBe(true);
    expect(field.value).toBe('');
  });

  it('leaves the keys of an IME composition alone', async () => {
    const field = await open(history(2));
    expect(press(field, 'ArrowUp', { isComposing: true })).toBe(true);
    expect(press(field, 'ArrowUp', { keyCode: 229 })).toBe(true);
    expect(field.value).toBe('');
    expect(said()).toBeUndefined();
  });

  it('leaves a selection to the caret', async () => {
    const field = await open(history(2));
    type(field, 'abc');
    field.setSelectionRange(0, 2);
    expect(press(field, 'ArrowUp')).toBe(true);
    expect(field.value).toBe('abc');
  });

  it('recalls texts with surrogate pairs whole', async () => {
    const field = await open(history(1, () => '😀 and 𝔘'));
    type(field, 'a😀b', 2);
    expect(press(field, 'ArrowUp')).toBe(false);
    expect(field.value).toBe('😀 and 𝔘');
    expect(field.selectionStart).toBe(0);
    field.setSelectionRange(field.value.length, field.value.length);
    press(field, 'ArrowDown');
    expect(field.value).toBe('a😀b');
  });

  it('says it again when the same position comes again', async () => {
    const field = await open(history(2));
    press(field, 'ArrowUp');
    const first = document.querySelector('[data-oc-id="chat.announcement"]');
    field.setSelectionRange(field.value.length, field.value.length);
    press(field, 'ArrowDown');
    press(field, 'ArrowUp');
    const again = document.querySelector('[data-oc-id="chat.announcement"]');
    expect(again?.textContent).toBe('Message 1 of 2');
    expect(again).not.toBe(first);
  });

  it('says the position in German', async () => {
    const bundle = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
    ) as Record<string, string>;
    const de = chatStrings((text, ...args) =>
      (bundle[text] ?? text).replace(/\{(\d+)\}/g, (_, index: string) =>
        String(args[Number(index)]),
      ),
    );
    stop = start(api, root);
    await host({ ...init(history(3)), strings: de });
    const field = screen.getByRole<HTMLTextAreaElement>('textbox');
    press(field, 'ArrowUp');
    expect(said()).toBe('Nachricht 1 von 3');
    field.setSelectionRange(field.value.length, field.value.length);
    press(field, 'ArrowDown');
    expect(said()).toBe('Entwurf');
  });
});
