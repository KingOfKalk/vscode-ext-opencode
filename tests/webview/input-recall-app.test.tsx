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
import { RECALL_SAY_DELAY_MS, start } from '../../src/webview/app';
import { restoredState } from '../../src/webview/state';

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
  let restored: unknown;
  const api = {
    postMessage: () => undefined,
    getState: () => restored,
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
  /** The announcements are said once the keys rest: lets the delay pass, returns the latest text. */
  const settle = () =>
    act(() => {
      vi.advanceTimersByTime(RECALL_SAY_DELAY_MS);
    });
  const latest = () => [...document.querySelectorAll('[data-oc-id="chat.announcement"]')].at(-1);
  const said = async () => {
    await settle();
    return latest()?.textContent;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    saved = [];
    restored = undefined;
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
    expect(await said()).toBeUndefined();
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
    expect(await said()).toBe('Message 1 of 1');
    // The oldest: ArrowUp moves the caret as usual.
    expect(press(field, 'ArrowUp')).toBe(true);
    expect(field.value).toBe('message 1');
    // One line: ArrowDown is on its last line, and brings the draft back.
    expect(press(field, 'ArrowDown')).toBe(false);
    expect(field.value).toBe('my draft');
    expect(await said()).toBe('Draft');
  });

  it('walks 30 messages with the arrow keys and announces each, counted from the newest', async () => {
    const field = await open(history(30));
    type(field, 'typed');
    for (let step = 1; step <= 30; step++) {
      expect(press(field, 'ArrowUp')).toBe(false);
      expect(field.value).toBe(`message ${String(31 - step)}`);
      expect(await said()).toBe(`Message ${String(step)} of 30`);
    }
    expect(press(field, 'ArrowUp')).toBe(true);
    expect(field.value).toBe('message 1');
    for (let step = 29; step >= 1; step--) {
      field.setSelectionRange(field.value.length, field.value.length);
      expect(press(field, 'ArrowDown')).toBe(false);
      expect(await said()).toBe(`Message ${String(step)} of 30`);
    }
    field.setSelectionRange(field.value.length, field.value.length);
    expect(press(field, 'ArrowDown')).toBe(false);
    expect(field.value).toBe('typed');
    expect(await said()).toBe('Draft');
  });

  it('recalls from 1000 messages', async () => {
    const field = await open(history(1000));
    expect(press(field, 'ArrowUp')).toBe(false);
    expect(field.value).toBe('message 1000');
    expect(await said()).toBe('Message 1 of 1000');
  });

  it('recalls a message of 262,144 characters into the field and the draft', async () => {
    const long = 'é'.repeat(MAX_PROMPT_LENGTH);
    const field = await open(history(2, (index) => (index === 2 ? long : 'short')));
    expect(press(field, 'ArrowUp')).toBe(false);
    expect(field.value).toHaveLength(MAX_PROMPT_LENGTH);
    expect(await said()).toBe('Message 1 of 2');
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
    expect(await said()).toBeUndefined();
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
    await settle();
    const first = latest();
    field.setSelectionRange(field.value.length, field.value.length);
    press(field, 'ArrowDown');
    press(field, 'ArrowUp');
    await settle();
    const again = latest();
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
    expect(await said()).toBe('Nachricht 1 von 3');
    field.setSelectionRange(field.value.length, field.value.length);
    press(field, 'ArrowDown');
    expect(await said()).toBe('Entwurf');
  });

  describe('the draft a recalled message replaced', () => {
    const result = (text: string): HostMessage => ({
      type: 'result',
      protocol: PROTOCOL,
      action: 'send',
      ok: true,
      text,
    });
    const addDraft = (text: string): HostMessage => ({
      type: 'addDraft',
      protocol: PROTOCOL,
      text,
    });

    it('survives a hide and a reload: the view state keeps it, ArrowDown brings it back', async () => {
      const field = await open(history(3));
      type(field, 'my draft');
      press(field, 'ArrowUp');
      press(field, 'ArrowUp');
      expect(field.value).toBe('message 2');
      expect(saved.at(-1)).toMatchObject({
        draft: 'message 2',
        recall: { position: 1, draft: 'my draft', shown: 'message 2' },
      });
      // The webview is gone and comes back with what VS Code kept.
      restored = JSON.parse(JSON.stringify(saved.at(-1)));
      stop?.();
      root.replaceChildren();
      const again = await open(history(3));
      expect(again.value).toBe('message 2');
      again.setSelectionRange(again.value.length, again.value.length);
      // Down from position 1 goes to message 3 (newer), then past it to the draft.
      expect(press(again, 'ArrowDown')).toBe(false);
      expect(again.value).toBe('message 3');
      again.setSelectionRange(again.value.length, again.value.length);
      press(again, 'ArrowDown');
      expect(again.value).toBe('my draft');
    });

    it('is not kept in the state the host hears of, and not when nothing is recalled', async () => {
      const field = await open(history(2));
      type(field, 'plain');
      expect(saved.at(-1)).not.toHaveProperty('recall');
      press(field, 'ArrowUp');
      expect(saved.at(-1)).toHaveProperty('recall');
      field.setSelectionRange(field.value.length, field.value.length);
      press(field, 'ArrowDown');
      expect(saved.at(-1)).not.toHaveProperty('recall');
    });

    it('is read back only when it is valid', () => {
      const state = (recall: unknown) =>
        restoredState({ protocol: PROTOCOL, sessionID: 's', draft: 'x', recall });
      expect(state({ position: 2, draft: 'd', shown: 's' }).recall).toEqual({
        position: 2,
        draft: 'd',
        shown: 's',
      });
      for (const bad of [
        undefined,
        null,
        'x',
        [],
        {},
        { position: -1, draft: 'd', shown: 's' },
        { position: 1.5, draft: 'd', shown: 's' },
        { position: Number.POSITIVE_INFINITY, draft: 'd', shown: 's' },
        { position: '1', draft: 'd', shown: 's' },
        { position: 1, draft: 2, shown: 's' },
        { position: 1, draft: 'd' },
      ]) {
        expect(state(bad).recall).toBeUndefined();
      }
      // Another protocol keeps only the draft.
      expect(
        restoredState({ protocol: 0, draft: 'x', recall: { position: 0, draft: 'd', shown: 's' } }),
      ).toEqual({ draft: 'x' });
    });

    it('stays when a message arrives while an unedited recalled message shows', async () => {
      const field = await open(history(2));
      type(field, 'my draft');
      press(field, 'ArrowUp');
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        messages: [userMessage(3, 'message 3')],
        order: ['msg_1', 'ans_1', 'msg_2', 'ans_2', 'msg_3'],
      });
      expect(field.value).toBe('message 2');
      press(field, 'ArrowUp');
      expect(field.value).toBe('message 1');
      field.setSelectionRange(field.value.length, field.value.length);
      press(field, 'ArrowDown');
      press(field, 'ArrowDown');
      expect(field.value).toBe('message 3');
      field.setSelectionRange(field.value.length, field.value.length);
      press(field, 'ArrowDown');
      expect(field.value).toBe('my draft');
    });

    it('comes back when the recalled message is sent unchanged', async () => {
      const field = await open(history(2));
      type(field, 'my draft');
      press(field, 'ArrowUp');
      await host(result('message 2'));
      expect(field.value).toBe('my draft');
      expect(saved.at(-1)).toMatchObject({ draft: 'my draft' });
      expect(saved.at(-1)).not.toHaveProperty('recall');
    });

    it('does not come back when the recalled message was edited before it was sent', async () => {
      const field = await open(history(2));
      type(field, 'my draft');
      press(field, 'ArrowUp');
      type(field, 'message 2, edited');
      await host(result('message 2, edited'));
      expect(field.value).toBe('');
    });

    it('receives text that is added while an unedited recalled message shows after the draft', async () => {
      const field = await open(history(2));
      type(field, 'my draft');
      press(field, 'ArrowUp');
      await host(addDraft('added'));
      expect(field.value).toBe('my draft\n\nadded');
      // The recall has ended: ArrowDown keeps its default, ArrowUp starts again from the new draft.
      field.setSelectionRange(field.value.length, field.value.length);
      expect(press(field, 'ArrowDown')).toBe(true);
      field.setSelectionRange(0, 0);
      press(field, 'ArrowUp');
      expect(field.value).toBe('message 2');
      field.setSelectionRange(field.value.length, field.value.length);
      press(field, 'ArrowDown');
      expect(field.value).toBe('my draft\n\nadded');
    });

    it('receives text that is added to an edited recalled message as to any draft', async () => {
      const field = await open(history(2));
      press(field, 'ArrowUp');
      type(field, 'message 2, edited');
      await host(addDraft('added'));
      expect(field.value).toBe('message 2, edited\n\nadded');
    });

    it('is first on an empty field: restoring "" empties it', async () => {
      const field = await open(history(2));
      press(field, 'ArrowUp');
      field.setSelectionRange(field.value.length, field.value.length);
      press(field, 'ArrowDown');
      expect(field.value).toBe('');
    });
  });

  describe('writing into the field', () => {
    afterEach(() => {
      Reflect.deleteProperty(document, 'execCommand');
    });

    it('goes through the browser, so that its undo history keeps the draft', async () => {
      const field = await open(history(2));
      const commands: unknown[][] = [];
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: (...args: unknown[]) => {
          commands.push(args);
          field.value = args[0] === 'insertText' ? String(args[2]) : '';
          return true;
        },
      });
      type(field, 'my draft');
      press(field, 'ArrowUp');
      expect(commands).toEqual([['insertText', false, 'message 2']]);
      expect(field.value).toBe('message 2');
      field.setSelectionRange(field.value.length, field.value.length);
      press(field, 'ArrowDown');
      expect(commands.at(-1)).toEqual(['insertText', false, 'my draft']);
      // An empty draft is a deletion of the selected text.
      type(field, '');
      press(field, 'ArrowUp');
      field.setSelectionRange(field.value.length, field.value.length);
      press(field, 'ArrowDown');
      expect(commands.at(-1)).toEqual(['delete']);
      expect(field.value).toBe('');
    });

    it('sets the value when the browser refuses or gives another text', async () => {
      const field = await open(history(2));
      Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
      press(field, 'ArrowUp');
      expect(field.value).toBe('message 2');
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: () => {
          field.value = 'wrong';
          return true;
        },
      });
      field.setSelectionRange(field.value.length, field.value.length);
      press(field, 'ArrowDown');
      expect(field.value).toBe('');
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: () => {
          throw new Error('not supported');
        },
      });
      press(field, 'ArrowUp');
      expect(field.value).toBe('message 2');
    });
  });

  describe('the announcement', () => {
    it('is said once the keys rest: a key held down says only where it stopped', async () => {
      const field = await open(history(30));
      for (let held = 0; held < 20; held++) press(field, 'ArrowUp');
      expect(latest()).toBeUndefined();
      await act(() => {
        vi.advanceTimersByTime(RECALL_SAY_DELAY_MS - 1);
      });
      expect(latest()).toBeUndefined();
      expect(await said()).toBe('Message 20 of 30');
      expect(document.querySelectorAll('[data-oc-id="chat.announcement"]')).toHaveLength(1);
    });

    it('does not replace an announcement of an answer that is not read yet', async () => {
      stop = start(api, root);
      await host(init(history(2)));
      const working = init(history(2));
      await host({
        ...working,
        session: { ...working.session, status: 'working', statusText: 'Working', busy: true },
      });
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...working.session, status: 'idle', statusText: 'Idle' },
      });
      const announcements = () => [
        ...document.querySelectorAll('[data-oc-id="chat.announcement"]'),
      ];
      expect(announcements().map((element) => element.textContent)).toEqual(['Answer finished']);
      const field = screen.getByRole<HTMLTextAreaElement>('textbox', {
        name: 'Message to OpenCode',
      });
      press(field, 'ArrowUp');
      await settle();
      expect(announcements().map((element) => element.textContent)).toEqual([
        'Answer finished',
        'Message 1 of 2',
      ]);
    });
  });
});
