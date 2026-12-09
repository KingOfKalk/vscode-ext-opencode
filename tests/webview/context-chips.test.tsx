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
import { chipID } from '../../src/webview/input/chips';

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
    expect(error()).toBe('At most 100 context items go with one message; 1 was not added.');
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
      block: chipID(file(1)),
    });
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'removeContext',
      block: chipID(file(1)),
    });
    expect(labels()).toEqual(['f0.ts', 'f2.ts']);
    expect(document.activeElement).toBe(removeButtons()[1]);
    // The last one: the focus goes to the one before.
    removeButtons()[1]?.focus();
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'removeContext',
      block: chipID(file(2)),
    });
    expect(labels()).toEqual(['f0.ts']);
    expect(document.activeElement).toBe(removeButtons()[0]);
    // The only one: the text area.
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'removeContext',
      block: chipID(file(0)),
    });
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
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'removeContext',
      block: 'X'.repeat(1024),
    });
    await host({ type: 'run', protocol: PROTOCOL, action: 'removeContext', block: '' });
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

  describe('with the message queue (SPEC-CHAT-05, -07, #167)', () => {
    const sends = () => posted.filter((message) => message.type === 'send');
    const typeDraft = (text: string) =>
      act(() => {
        fireEvent.input(field(), { target: { value: text } });
      });

    it.each([0, 1, 20, MAX_CONTEXT_ITEMS])(
      'while the session works, %i chips go with the queued send and leave the row once it is queued',
      async (n) => {
        await host(init({ session: { ...init().session, busy: true } }));
        if (n > 0) await host(addContext(files(n)));
        await typeDraft('Look');
        await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
        expect(sends()).toEqual([
          {
            type: 'send',
            sessionID: 'ses_a',
            text: 'Look',
            ...(n > 0 ? { contextItems: files(n) } : {}),
          },
        ]);
        expect(chips()).toHaveLength(n);
        await host({
          type: 'result',
          protocol: PROTOCOL,
          action: 'send',
          ok: true,
          text: 'Look',
          ...(n > 0 ? { contextItems: files(n) } : {}),
          queued: true,
        });
        expect(chips()).toHaveLength(0);
        expect(field().value).toBe('');
        expect(await said()).toContain('Message queued.');
      },
    );

    it('held messages: the question comes first and the chips stay; "Send all" takes them along, and they go once queued', async () => {
      const queue = [{ id: 'msg_q1', text: 'one' }];
      await host(init({ session: { ...init().session, held: true, queue } }));
      await host(addContext(files(2)));
      await typeDraft('Look');
      await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
      // Asked first: nothing is posted, the chips stay.
      expect(sends()).toEqual([]);
      expect(chips()).toHaveLength(2);
      await host({ type: 'run', protocol: PROTOCOL, action: 'sendAll' });
      expect(sends()).toEqual([
        { type: 'send', sessionID: 'ses_a', text: 'Look', held: 'send', contextItems: files(2) },
      ]);
      // The host refused it (a held message came meanwhile): the chips stay.
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: false,
        error: 'Held.',
        text: 'Look',
        contextItems: files(2),
        held: 2,
      });
      expect(chips()).toHaveLength(2);
      expect(field().value).toBe('Look');
      await host({ type: 'run', protocol: PROTOCOL, action: 'sendAll' });
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: true,
        text: 'Look',
        contextItems: files(2),
        queued: true,
      });
      expect(chips()).toHaveLength(0);
      expect(field().value).toBe('');
    });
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
    expect(removes.map((message) => message.block)).toEqual([chipID(file(1)), chipID(file(1))]);
    // The host's run removes it; the focus goes to the next chip, which is the tab stop.
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'removeContext',
      block: chipID(file(1)),
    });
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
      block: chipID(file(MAX_CONTEXT_ITEMS - 1)),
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

  describe('verification review (#168)', () => {
    const numbered = (items: unknown[], seq: unknown): HostMessage =>
      ({ type: 'addContext', protocol: PROTOCOL, items, seq }) as HostMessage;
    /** The `contextSeq` of the last saved state the host heard of. */
    const echoed = () =>
      (
        posted.filter((message) => message.type === 'stateSaved').at(-1)?.state as {
          contextSeq?: unknown;
        }
      )?.contextSeq;

    it('echoes the number of the last add it applied in the saved state, kept and told to the host', async () => {
      // 0: no add yet, no number.
      expect(saved).not.toHaveProperty('contextSeq');
      await host(numbered(files(1), 7));
      expect(saved).toMatchObject({ contextItems: files(1), contextSeq: 7 });
      expect(echoed()).toBe(7);
      // n: the last one applied, also when the full row takes none of it.
      await host(numbered(files(MAX_CONTEXT_ITEMS + 30, 1), 1_765_000_000_123));
      expect(chips()).toHaveLength(MAX_CONTEXT_ITEMS);
      expect(echoed()).toBe(1_765_000_000_123);
      await host(numbered(files(5, 500), 1_765_000_000_124));
      expect(chips()).toHaveLength(MAX_CONTEXT_ITEMS);
      expect(echoed()).toBe(1_765_000_000_124);
    });

    it('an add without a number (an older host) or with a broken one keeps the number it had', async () => {
      await host(addContext(files(1)));
      expect(saved).not.toHaveProperty('contextSeq');
      expect(echoed()).toBeUndefined();
      await host(numbered(files(1, 1), 3));
      for (const broken of [-1, 1.5, '4', null, Number.MAX_SAFE_INTEGER + 1]) {
        await host(numbered(files(1, 10), broken));
      }
      expect(echoed()).toBe(3);
      expect(chips()).toHaveLength(3);
    });

    it('restores the number with the chips; another session starts without one', async () => {
      stop?.();
      root.remove();
      root = document.createElement('div');
      document.body.append(root);
      posted = [];
      stop = start(
        {
          ...api,
          getState: () => ({
            protocol: PROTOCOL,
            sessionID: 'ses_a',
            draft: '',
            contextItems: files(2),
            contextSeq: 42,
          }),
        },
        root,
      );
      await host(init());
      expect(chips()).toHaveLength(2);
      expect(echoed()).toBe(42);
      await host(init({ sessionID: 'ses_b' }));
      expect(chips()).toHaveLength(0);
      expect(echoed()).toBeUndefined();
    });

    it('is a toolbar named "Context" and described by its keys; a badge is explained without hovering', async () => {
      await host(
        addContext([
          { ...file(1), ignored: true },
          file(2),
          {
            kind: 'selection',
            uri: 'file:///work/a.ts',
            label: 'a.ts',
            start: 1,
            end: 2,
            unsaved: true,
          },
          { ...file(3), ignored: true, unsaved: true },
        ]),
      );
      const row = root.querySelector<HTMLElement>('[data-oc-id="chat.context-chips"]');
      expect(row?.getAttribute('role')).toBe('toolbar');
      expect(row?.getAttribute('aria-label')).toBe('Context');
      const keys = row?.getAttribute('aria-describedby') ?? '';
      expect(document.getElementById(keys)?.textContent).toBe(
        'Arrow keys move between the items; Delete removes one.',
      );
      const described = removeButtons().map((button) =>
        (button.getAttribute('aria-describedby') ?? '')
          .split(' ')
          .filter((id) => id !== '')
          .map((id) => document.getElementById(id)?.textContent),
      );
      expect(described).toEqual([
        ['Ignored by the ignore rules of the repository; sent because you added it.'],
        [],
        ['Has unsaved changes: the text of its editor is sent, not the file on disk.'],
        [
          'Ignored by the ignore rules of the repository; sent because you added it.',
          'Has unsaved changes: the text of its editor is sent, not the file on disk.',
        ],
      ]);
      // One explanation per badge for the whole row, not one per chip.
      expect(root.querySelectorAll('[data-oc-id="chat.context-chip-hint"]')).toHaveLength(2);
      // No list markup is left: the row is no list.
      expect(root.querySelector('ul, li')).toBeNull();
    });

    it('a sensitive badge by the name: in the chip, in the accessible name, its hint once, with ignored too (#196)', async () => {
      const env = { kind: 'file', uri: 'file:///work/.env', label: '.env' };
      await host(
        addContext([
          { ...env, sensitive: true },
          {
            ...env,
            uri: 'file:///work/.env.local',
            label: '.env.local',
            ignored: true,
            sensitive: true,
          },
          file(1),
        ]),
      );
      const badges = chips().map((chip) =>
        [...chip.querySelectorAll('[data-oc-id="chat.context-chip-badge"]')].map(
          (badge) => `${badge.getAttribute('data-oc-state') ?? ''}:${badge.textContent ?? ''}`,
        ),
      );
      expect(badges).toEqual([
        ['sensitive:sensitive'],
        ['ignored:ignored', 'sensitive:sensitive'],
        [],
      ]);
      expect(removeButtons().map((button) => button.getAttribute('aria-label'))).toEqual([
        'Remove .env, sensitive',
        'Remove .env.local, ignored, sensitive',
        'Remove f1.ts',
      ]);
      const hint = 'May hold secrets, by its name. Sent because you added it.';
      const described = removeButtons().map((button) =>
        (button.getAttribute('aria-describedby') ?? '')
          .split(' ')
          .filter((id) => id !== '')
          .map((id) => document.getElementById(id)?.textContent),
      );
      expect(described[0]).toEqual([hint]);
      expect(described[1]).toEqual([
        'Ignored by the ignore rules of the repository; sent because you added it.',
        hint,
      ]);
      expect(described[2]).toEqual([]);
      expect(chips()[0]?.querySelector('[data-oc-state="sensitive"]')?.getAttribute('title')).toBe(
        hint,
      );
      // Once for the row, however many chips have it.
      const hints = () =>
        root.querySelectorAll('[data-oc-id="chat.context-chip-hint"][data-oc-state="sensitive"]');
      expect(hints()).toHaveLength(1);
    });

    it('the sensitive hint: none without a sensitive chip (0), one for 1, one for 100', async () => {
      const hints = () =>
        root.querySelectorAll('[data-oc-id="chat.context-chip-hint"][data-oc-state="sensitive"]');
      await host(addContext(files(3)));
      expect(hints()).toHaveLength(0);
      await host(addContext([{ ...file(50), sensitive: true }]));
      expect(hints()).toHaveLength(1);
      await host(
        addContext(
          Array.from({ length: MAX_CONTEXT_ITEMS }, (_, index) => ({
            ...file(100 + index),
            sensitive: true,
          })),
        ),
      );
      expect(chips()).toHaveLength(MAX_CONTEXT_ITEMS);
      expect(
        root.querySelectorAll('[data-oc-state="sensitive"][data-oc-id="chat.context-chip-badge"]')
          .length,
      ).toBeGreaterThan(90);
      expect(hints()).toHaveLength(1);
    });

    it('says the sensitive badge in the announcement', async () => {
      await host(
        addContext([{ kind: 'file', uri: 'file:///work/.env', label: '.env', sensitive: true }]),
      );
      expect(await said()).toContain('Context added: .env, sensitive');
    });

    it('without a badge there is no explanation; an older host without the keys string: no description', async () => {
      stop?.();
      root.remove();
      root = document.createElement('div');
      document.body.append(root);
      stop = start(api, root);
      // As an older host sends them: JSON without the field.
      const older = JSON.parse(
        JSON.stringify({ ...strings, context: { ...strings.context, keys: undefined } }),
      ) as typeof strings;
      await host(init({ strings: older }));
      await host(addContext(files(1)));
      const row = root.querySelector('[data-oc-id="chat.context-chips"]');
      expect(row?.getAttribute('role')).toBe('toolbar');
      expect(row?.hasAttribute('aria-describedby')).toBe(false);
      expect(root.querySelectorAll('[data-oc-id="chat.context-chip-hint"]')).toHaveLength(0);
      expect(removeButtons()[0]?.hasAttribute('aria-describedby')).toBe(false);
    });

    it('removes the chip it names by its key, not by its place: the row changed during the round trip', async () => {
      await host(addContext(files(4)));
      await act(() => removeButtons()[2]?.click());
      const asked = posted.filter((message) => message.command === COMMANDS.chatRemoveContext);
      expect(asked.map((message) => message.block)).toEqual([chipID(file(2))]);
      // Before the host's run comes back, a send that worked takes chips 0 and 1 out.
      await act(() => {
        fireEvent.input(field(), { target: { value: 'Look' } });
      });
      await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
      await host({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: true,
        text: 'Look',
        contextItems: files(2),
      });
      expect(labels()).toEqual(['f2.ts', 'f3.ts']);
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: 'removeContext',
        block: chipID(file(2)),
      });
      expect(labels()).toEqual(['f3.ts']);
      // A chip that went meanwhile: nothing is removed.
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: 'removeContext',
        block: chipID(file(2)),
      });
      expect(labels()).toEqual(['f3.ts']);
    });

    it('chip keys: one per item, short, the same for the same item; 1000 items and a 4096-character URI', () => {
      const ids = new Set(files(1000).map(chipID));
      expect(ids.size).toBe(1000);
      const long: ContextItem = {
        kind: 'file',
        uri: `file:///${'x'.repeat(4088)}`,
        label: 'x',
      };
      for (const item of [file(1), long, { ...file(1), label: 'other', ignored: true as const }]) {
        expect(chipID(item)).toMatch(/^[0-9a-z]{1,11}$/);
      }
      expect(chipID({ ...file(1), label: 'other' })).toBe(chipID(file(1)));
      expect(
        chipID({ kind: 'selection', uri: 'file:///work/f1.ts', label: 'f1.ts', start: 1, end: 2 }),
      ).not.toBe(chipID(file(1)));
    });
  });
});
