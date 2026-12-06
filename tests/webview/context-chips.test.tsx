// @vitest-environment jsdom
// SPEC-CHAT-09 (#168): the context chips of the input box in the app: added by the host, shown with
// their kind, label and badges, removed through the host's command (the focus moves on), sent with
// the draft and gone after a send that worked; 0, 1, 20, 100 and 101 chips.
import { act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ContextItem, HostMessage, InitMessage } from '../../src/chat/protocol';
import { COMMANDS } from '../../src/ids';
import { MAX_CONTEXT_ITEMS, PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { RECALL_SAY_DELAY_MS, start } from '../../src/webview/app';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

const init = (extra: Partial<InitMessage> = {}): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_a',
  language: 'en',
  strings,
  theme: 'dark',
  session: {
    id: 'ses_a',
    title: 'Chips',
    status: 'idle',
    statusText: 'Idle',
    icon: 'circle-outline',
    presence: 'known',
  },
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
  ...extra,
});

const file = (index: number): ContextItem => ({
  kind: 'file',
  uri: `file:///work/f${String(index)}.ts`,
  label: `f${String(index)}.ts`,
});
const files = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => file(from + index));
const addContext = (items: unknown[], text?: string): HostMessage =>
  ({
    type: 'addContext',
    protocol: PROTOCOL,
    items,
    ...(text === undefined ? {} : { text }),
  }) as HostMessage;

describe('context chips (SPEC-CHAT-09, #168)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: Record<string, unknown>[];
  let saved: unknown;
  const api = {
    postMessage: (message: unknown) => posted.push(message as Record<string, unknown>),
    getState: () => undefined,
    setState: (state: unknown) => {
      saved = state;
    },
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const chips = () => [...root.querySelectorAll<HTMLElement>('[data-oc-id="chat.context-chip"]')];
  const labels = () =>
    chips().map(
      (chip) => chip.querySelector('[data-oc-id="chat.context-chip-label"]')?.textContent ?? '',
    );
  const removeButtons = () => [
    ...root.querySelectorAll<HTMLButtonElement>('[data-oc-id="chat.context-chip-remove"]'),
  ];
  const field = () =>
    root.querySelector<HTMLTextAreaElement>('[data-oc-id="chat.input"]') as HTMLTextAreaElement;
  /** What the input box said once its announcement settled. */
  const said = async () => {
    await act(() => new Promise((resolve) => setTimeout(resolve, RECALL_SAY_DELAY_MS + 10)));
    return [...root.querySelectorAll('[data-oc-id="chat.announcement"]')]
      .map((each) => each.textContent)
      .join(' ');
  };
  const error = () => root.querySelector('[data-oc-id="chat.action-error"]')?.textContent ?? '';

  beforeEach(async () => {
    posted = [];
    saved = undefined;
    root = document.createElement('div');
    document.body.append(root);
    stop = start(api, root);
    await host(init());
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
  });

  it('0: no chips row; the + runs opencode.chat.addContext', async () => {
    expect(root.querySelector('[data-oc-id="chat.context-chips"]')).toBeNull();
    const add = root.querySelector<HTMLButtonElement>('[data-oc-id="chat.context-add"]');
    expect(add?.getAttribute('aria-label')).toBe('Add Context...');
    await act(() => add?.click());
    expect(posted).toContainEqual({
      type: 'command',
      command: COMMANDS.chatAddContext,
      sessionID: 'ses_a',
    });
  });

  it('1: a chip of each kind, with its label, its badges and a named remove button', async () => {
    await host(
      addContext([
        { ...file(1), ignored: true },
        { kind: 'folder', uri: 'file:///work/src', label: 'src/' },
        {
          kind: 'selection',
          uri: 'file:///work/a.ts',
          label: 'a.ts',
          start: 3,
          end: 10,
          unsaved: true,
        },
        { kind: 'selection', uri: 'file:///work/a.ts', label: 'a.ts', start: 7, end: 7 },
        { kind: 'agent', name: 'explore', label: 'explore' },
      ]),
    );
    expect(
      chips().map(
        (chip) =>
          /codicon-([\w-]+)/.exec(
            chip.querySelector('[data-oc-id="chat.context-chip-icon"]')?.getAttribute('class') ??
              '',
          )?.[1],
      ),
    ).toEqual(['file', 'folder', 'list-selection', 'list-selection', 'hubot']);
    expect(labels()).toEqual(['f1.ts', 'src/', 'a.ts:3-10', 'a.ts:7', '@explore']);
    expect(
      [...root.querySelectorAll('[data-oc-id="chat.context-chip-badge"]')].map((badge) => [
        badge.getAttribute('data-oc-state'),
        badge.textContent,
      ]),
    ).toEqual([
      ['ignored', 'ignored'],
      ['unsaved', 'unsaved'],
    ]);
    expect(removeButtons().map((button) => button.getAttribute('aria-label'))).toEqual([
      'Remove f1.ts, ignored',
      'Remove src/',
      'Remove a.ts, lines 3 to 10, unsaved',
      'Remove a.ts, line 7',
      'Remove subagent explore',
    ]);
    expect(
      root.querySelector('[data-oc-id="chat.context-chips"]')?.getAttribute('aria-label'),
    ).toBe('Context');
    expect(await said()).toContain('5 context items added');
  });

  it('announces up to three by name, more by count; the text of Fix goes into the draft', async () => {
    await host(addContext(files(2), 'Fix: x'));
    expect(field().value).toBe('Fix: x');
    expect(await said()).toContain('Context added: f0.ts; f1.ts');
    await host(addContext(files(20, 2)));
    expect(chips()).toHaveLength(22);
    expect(await said()).toContain('20 context items added');
  });

  it('holds each item once, drops what is no item, and keeps at most 100: one more is refused', async () => {
    await host(
      addContext([file(1), file(1), { kind: 'file', uri: 'https://x/a.ts', label: 'a' }, 5]),
    );
    expect(labels()).toEqual(['f1.ts']);
    await host(addContext(files(MAX_CONTEXT_ITEMS, 1000)));
    expect(chips()).toHaveLength(MAX_CONTEXT_ITEMS);
    expect(error()).toBe('At most 100 context items go with one message; 1 were not added.');
    // Not a list: nothing.
    await host({ type: 'addContext', protocol: PROTOCOL, items: 'x' } as unknown as HostMessage);
    expect(chips()).toHaveLength(MAX_CONTEXT_ITEMS);
  });

  it('a remove button runs opencode.chat.removeContext; the host’s run removes the chip, the focus moves on', async () => {
    await host(addContext(files(3)));
    removeButtons()[1]?.focus();
    await act(() => removeButtons()[1]?.click());
    expect(posted).toContainEqual({
      type: 'command',
      command: COMMANDS.chatRemoveContext,
      sessionID: 'ses_a',
      block: '1',
    });
    await host({ type: 'run', protocol: PROTOCOL, action: 'removeContext', block: '1' });
    expect(labels()).toEqual(['f0.ts', 'f2.ts']);
    expect(document.activeElement).toBe(removeButtons()[1]);
    // The last one: the focus goes to the one before.
    await host({ type: 'run', protocol: PROTOCOL, action: 'removeContext', block: '1' });
    expect(labels()).toEqual(['f0.ts']);
    expect(document.activeElement).toBe(removeButtons()[0]);
    // The only one: the text area.
    await host({ type: 'run', protocol: PROTOCOL, action: 'removeContext', block: '0' });
    expect(chips()).toEqual([]);
    expect(document.activeElement).toBe(field());
  });

  it('from the Command Palette: the focused chip, else the last; a bad index removes nothing', async () => {
    await host(addContext(files(3)));
    await host({ type: 'run', protocol: PROTOCOL, action: 'removeContext' });
    expect(labels()).toEqual(['f0.ts', 'f1.ts']);
    removeButtons()[0]?.focus();
    await host({ type: 'run', protocol: PROTOCOL, action: 'removeContext' });
    expect(labels()).toEqual(['f1.ts']);
    await host({ type: 'run', protocol: PROTOCOL, action: 'removeContext', block: '9999' });
    await host({ type: 'run', protocol: PROTOCOL, action: 'removeContext', block: '-1' });
    expect(labels()).toEqual(['f1.ts']);
  });

  it('sends the chips with the draft; they go after a send that worked, stay after one that failed', async () => {
    await host(addContext(files(2)));
    await act(() => {
      fireEvent.input(field(), { target: { value: 'Look' } });
    });
    await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
    expect(posted.filter((message) => message.type === 'send')).toEqual([
      { type: 'send', sessionID: 'ses_a', text: 'Look', contextItems: files(2) },
    ]);
    await host({ type: 'result', protocol: PROTOCOL, action: 'send', ok: false, error: 'No.' });
    expect(chips()).toHaveLength(2);
    await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
    // A chip added while the send was on its way stays.
    await host(addContext([file(9)]));
    await host({
      type: 'result',
      protocol: PROTOCOL,
      action: 'send',
      ok: true,
      text: 'Look',
      contextItems: files(2),
    });
    expect(labels()).toEqual(['f9.ts']);
    expect(field().value).toBe('');
  });

  it('keeps the chips in the saved state', async () => {
    await host(addContext(files(2)));
    expect(saved).toMatchObject({ contextItems: files(2) });
  });

  it('says the badges in the announcement: "Context added: .env, ignored; a.ts, lines 3 to 10, unsaved"', async () => {
    await host(
      addContext([
        { kind: 'file', uri: 'file:///work/.env', label: '.env', ignored: true },
        {
          kind: 'selection',
          uri: 'file:///work/a.ts',
          label: 'a.ts',
          start: 3,
          end: 10,
          unsaved: true,
        },
      ]),
    );
    expect(await said()).toContain('Context added: .env, ignored; a.ts, lines 3 to 10, unsaved');
  });

  it('is one tab stop: the arrow keys, Home and End move between the chips, Delete and Backspace remove one', async () => {
    // 1 chip: its remove button is the tab stop.
    await host(addContext(files(1)));
    expect(removeButtons().map((button) => button.tabIndex)).toEqual([0]);
    // n chips: still one tab stop, the first.
    await host(addContext(files(4, 1)));
    expect(removeButtons().map((button) => button.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    removeButtons()[0]?.focus();
    const key = (name: string) =>
      act(() => {
        fireEvent.keyDown(document.activeElement as HTMLElement, { key: name });
      });
    await key('ArrowRight');
    expect(document.activeElement).toBe(removeButtons()[1]);
    // The tab stop follows the focus.
    expect(removeButtons().map((button) => button.tabIndex)).toEqual([-1, 0, -1, -1, -1]);
    await key('ArrowDown');
    await key('ArrowLeft');
    expect(document.activeElement).toBe(removeButtons()[1]);
    await key('End');
    expect(document.activeElement).toBe(removeButtons()[4]);
    // Past the last: it stays.
    await key('ArrowRight');
    expect(document.activeElement).toBe(removeButtons()[4]);
    await key('Home');
    await key('ArrowUp');
    expect(document.activeElement).toBe(removeButtons()[0]);
    // Delete and Backspace run the remove command of the focused chip.
    await key('ArrowRight');
    await key('Delete');
    await key('Backspace');
    const removes = posted.filter((message) => message.command === COMMANDS.chatRemoveContext);
    expect(removes.map((message) => message.block)).toEqual(['1', '1']);
    // The host's run removes it; the focus goes to the next chip, which is the tab stop.
    await host({ type: 'run', protocol: PROTOCOL, action: 'removeContext', block: '1' });
    expect(labels()).toEqual(['f0.ts', 'f2.ts', 'f3.ts', 'f4.ts']);
    expect(document.activeElement).toBe(removeButtons()[1]);
    expect(removeButtons().filter((button) => button.tabIndex === 0)).toEqual([removeButtons()[1]]);
    // Other keys and modified keys do nothing.
    await key('a');
    await act(() => {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Delete', ctrlKey: true });
    });
    expect(posted.filter((message) => message.command === COMMANDS.chatRemoveContext)).toHaveLength(
      2,
    );
  });

  it('100 chips: one tab stop; the last removed moves the tab stop to the one before', async () => {
    await host(addContext(files(MAX_CONTEXT_ITEMS)));
    expect(removeButtons().filter((button) => button.tabIndex === 0)).toHaveLength(1);
    removeButtons()[MAX_CONTEXT_ITEMS - 1]?.focus();
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'removeContext',
      block: String(MAX_CONTEXT_ITEMS - 1),
    });
    expect(chips()).toHaveLength(MAX_CONTEXT_ITEMS - 1);
    expect(document.activeElement).toBe(removeButtons()[MAX_CONTEXT_ITEMS - 2]);
    expect(removeButtons()[MAX_CONTEXT_ITEMS - 2]?.tabIndex).toBe(0);
  });

  it('a very long label is cut by the row, the whole label as the tooltip', async () => {
    const long = `src/${'deep/'.repeat(119)}x.ts`;
    await host(addContext([{ kind: 'file', uri: 'file:///work/x.ts', label: long }]));
    expect(chips()[0]?.getAttribute('title')).toBe(long);
    expect(labels()).toEqual([long]);
  });
});
