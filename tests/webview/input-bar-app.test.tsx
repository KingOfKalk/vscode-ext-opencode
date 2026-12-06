// @vitest-environment jsdom
// SPEC-CHAT-02 (#164): the input bar foundation in the app, with fake completion sources: the
// toolbar's slots, the completion popup as an ARIA 1.2 combobox of the text area, the key order
// (the popup's keys never reach VS Code, whose webview host forwards the keydowns that bubble up
// to the window), Tab never trapped, the recall standing back while the popup is open, and 0, 1,
// 10 and 500 entries. The pure parts are in input-completion.test.ts.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostMessage, InitMessage, ViewMessage } from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { type Accepted, fakeSources } from './fixtures/completion-sources';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

function init(messages: ViewMessage[] = [], approval = true): InitMessage {
  return {
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings,
    theme: 'dark',
    session: {
      id: 'ses_a',
      title: 'Input bar',
      status: 'idle',
      statusText: 'Idle',
      icon: 'circle-outline',
      presence: 'known',
      ...(approval ? { approval: 'asConfigured' as const } : {}),
    },
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages,
  };
}

describe('the input bar (SPEC-CHAT-02, #164)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: unknown[];
  let accepted: Accepted[];
  /** The keys that reached the window: what VS Code's webview host would forward. */
  let forwarded: string[];
  const onWindowKey = (event: KeyboardEvent) => forwarded.push(event.key);
  const api = {
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const field = () =>
    document.querySelector<HTMLTextAreaElement>('[data-oc-id="chat.input"]') as HTMLTextAreaElement;
  const open = async (messages: ViewMessage[] = [], withSources = true) => {
    stop = start(
      api,
      root,
      withSources ? { sources: () => fakeSources((each) => accepted.push(each)) } : {},
    );
    await host(init(messages));
    field().focus();
    return field();
  };
  /** Types `text` as the whole value, the caret at its end, as an input event does. */
  const type = (text: string) =>
    act(() => {
      fireEvent.input(field(), { target: { value: text } });
    });
  /** A key press in the text area; true if the key kept its default (not prevented). */
  const press = async (key: string, init: KeyboardEventInit = {}) => {
    let kept = false;
    await act(() => {
      kept = fireEvent.keyDown(field(), { key, ...init });
    });
    return kept;
  };
  const popup = () => document.querySelector('[data-oc-id="chat.completion"]');
  const options = () => [...document.querySelectorAll('[data-oc-id="chat.completion-option"]')];
  const status = () => document.querySelector('[data-oc-id="chat.completion-status"]');

  beforeEach(() => {
    posted = [];
    accepted = [];
    forwarded = [];
    root = document.createElement('div');
    document.body.append(root);
    window.addEventListener('keydown', onWindowKey);
  });

  afterEach(() => {
    window.removeEventListener('keydown', onWindowKey);
    stop?.();
    stop = undefined;
    root.remove();
  });

  describe('the toolbar', () => {
    it('shows the approval mode only: the slots of `[+] [/] Agent Model` render nothing', async () => {
      await open();
      const controls = root.querySelector('[data-oc-id="chat.input-controls"]');
      expect(
        [...(controls?.children ?? [])].map((each) => each.getAttribute('data-oc-id')),
      ).toEqual(['chat.approval']);
      // The status slot before Send is empty; the order: controls, key hint, status, Send.
      const toolbar = root.querySelector('[data-oc-id="chat.input-toolbar"]');
      expect([...(toolbar?.children ?? [])].map((each) => each.getAttribute('data-oc-id'))).toEqual(
        ['chat.input-controls', 'chat.key-hint', 'chat.input-status', 'chat.send'],
      );
      expect(root.querySelector('[data-oc-id="chat.input-status"]')?.childElementCount).toBe(0);
    });

    it('without an approval mode from the host, the controls slot is empty', async () => {
      stop = start(api, root);
      await host(init([], false));
      expect(root.querySelector('[data-oc-id="chat.input-controls"]')?.childElementCount).toBe(0);
    });
  });

  describe('the release: no source, no popup', () => {
    it('`/` and `@` stay text; the text area stays a text box; the keys are as before', async () => {
      await open([], false);
      await type('/');
      expect(popup()).toBeNull();
      await type('@src');
      expect(popup()).toBeNull();
      expect(screen.getByRole('textbox', { name: 'Message to OpenCode' })).toBe(field());
      expect(field().getAttribute('aria-expanded')).toBeNull();
      // Plain Enter: no newline, and on to VS Code (its keybinding sends).
      expect(await press('Enter')).toBe(false);
      expect(forwarded).toEqual(['Enter']);
      expect(await press('Escape')).toBe(true);
      expect(forwarded).toEqual(['Enter', 'Escape']);
    });
  });

  describe('the popup', () => {
    it('opens on `/`, is the combobox of its list, and closes when the token ends', async () => {
      await open();
      expect(field().getAttribute('role')).toBeNull();
      await type('/');
      const list = screen.getByRole('listbox', { name: 'Commands' });
      const combobox = screen.getByRole('combobox', { name: 'Message to OpenCode' });
      expect(combobox).toBe(field());
      expect(combobox.getAttribute('aria-expanded')).toBe('true');
      expect(combobox.getAttribute('aria-autocomplete')).toBe('list');
      expect(combobox.getAttribute('aria-controls')).toBe(list.id);
      const entries = within(list).getAllByRole('option');
      expect(entries).toHaveLength(5);
      expect(combobox.getAttribute('aria-activedescendant')).toBe(entries[0]?.id);
      expect(entries.map((entry) => entry.getAttribute('aria-selected'))).toEqual([
        'true',
        'false',
        'false',
        'false',
        'false',
      ]);
      expect(entries[0]?.getAttribute('data-oc-state')).toBe('active');
      // The focus stays in the text area.
      expect(document.activeElement).toBe(field());
      await type('/compact ');
      expect(popup()).toBeNull();
      expect(field().getAttribute('role')).toBeNull();
      expect(field().getAttribute('aria-activedescendant')).toBeNull();
    });

    it('0, 1, 10 and 500 entries: none says "No matches", 500 show 100 and "400 more"', async () => {
      await open();
      await type('/zzz');
      expect(options()).toHaveLength(0);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(status()?.textContent).toBe('No matches');
      expect(status()?.getAttribute('data-oc-state')).toBe('no-matches');
      expect(status()?.getAttribute('role')).toBe('status');
      expect(field().getAttribute('aria-expanded')).toBe('false');
      expect(field().getAttribute('aria-activedescendant')).toBeNull();
      await type('/1');
      expect(options()).toHaveLength(1);
      expect(status()).toBeNull();
      await type('/10');
      expect(options()).toHaveLength(10);
      await type('/500');
      expect(options()).toHaveLength(100);
      expect(status()?.textContent).toBe('400 more. Type on to narrow the list.');
      expect(status()?.getAttribute('data-oc-state')).toBe('more');
    });

    it('loading: "Loading suggestions...", nothing to accept', async () => {
      await open();
      await type('/loading');
      expect(status()?.textContent).toBe('Loading suggestions...');
      expect(status()?.getAttribute('data-oc-state')).toBe('searching');
      expect(field().getAttribute('role')).toBe('combobox');
      expect(field().getAttribute('aria-expanded')).toBe('false');
    });

    it('groups: each a `group` named by its heading', async () => {
      await open();
      await type('Look at @');
      const groups = screen.getAllByRole('group');
      expect(groups.map((group) => group.getAttribute('aria-labelledby'))).toHaveLength(2);
      expect(screen.getByRole('group', { name: 'Files and folders' })).toBeTruthy();
      const agents = screen.getByRole('group', { name: 'Subagents' });
      expect(within(agents).getAllByRole('option')).toHaveLength(2);
      // The active entry counts over the groups.
      await press('End');
      expect(field().getAttribute('aria-activedescendant')).toBe(
        within(agents).getAllByRole('option')[1]?.id,
      );
    });

    it('moves with Up, Down, Home, End, Page Up and Page Down; it stops at the ends', async () => {
      await open();
      await type('/500');
      const activeIndex = () =>
        options().findIndex((option) => option.getAttribute('data-oc-state') === 'active');
      for (const [key, index] of [
        ['ArrowDown', 1],
        ['ArrowDown', 2],
        ['ArrowUp', 1],
        ['PageDown', 11],
        ['PageUp', 1],
        ['PageUp', 0],
        ['ArrowUp', 0],
        ['End', 99],
        ['ArrowDown', 99],
        ['Home', 0],
      ] as const) {
        expect(await press(key), key).toBe(false);
        expect(activeIndex(), key).toBe(index);
        expect(field().getAttribute('aria-activedescendant')).toBe(options()[index]?.id);
      }
      // None of them reached VS Code, nor moved the caret.
      expect(forwarded).toEqual([]);
      expect(field().value).toBe('/500');
    });

    it('Enter accepts the active entry: no newline, no send, nothing reaches VS Code', async () => {
      await open();
      await type('/');
      await press('ArrowDown');
      expect(await press('Enter')).toBe(false);
      expect(field().value).toBe('/compact ');
      expect(field().selectionStart).toBe('/compact '.length);
      expect(forwarded).toEqual([]);
      expect(posted.filter((message) => (message as { type: string }).type === 'send')).toEqual([]);
      expect(accepted).toEqual([{ key: 'compact', query: '' }]);
      expect(popup()).toBeNull();
      // The draft is the text.
      expect(screen.getByRole('textbox')).toBe(field());
    });

    it('Tab accepts too; the next Tab moves the focus on (never trapped)', async () => {
      await open();
      await type('see @');
      expect(await press('Tab')).toBe(false);
      expect(field().value).toBe('see @src/a.ts ');
      expect(popup()).toBeNull();
      expect(await press('Tab')).toBe(true);
      // Shift+Tab with the popup open goes back as usual, and the popup closes with the focus.
      await type('see @');
      expect(await press('Tab', { shiftKey: true })).toBe(true);
      await act(() => {
        field().blur();
      });
      expect(popup()).toBeNull();
    });

    it('Tab and Enter with nothing to accept: Tab moves on, Enter goes to VS Code (send)', async () => {
      await open();
      await type('/zzz');
      expect(await press('Tab')).toBe(true);
      expect(await press('Enter')).toBe(false);
      expect(forwarded).toEqual(['Tab', 'Enter']);
    });

    it('Escape closes the popup only: no Stop through VS Code; the next Escape is Stop', async () => {
      await open();
      await type('/');
      expect(await press('Escape')).toBe(false);
      expect(popup()).toBeNull();
      expect(forwarded).toEqual([]);
      expect(field().value).toBe('/');
      expect(await press('Escape')).toBe(true);
      expect(forwarded).toEqual(['Escape']);
      // Typing on in the same token opens it again.
      await type('/c');
      expect(options()).toHaveLength(1);
    });

    it('a click on an entry accepts it; the press leaves the focus in the text area', async () => {
      await open();
      await type('/');
      const entry = screen.getByRole('option', { name: /\/models/ });
      expect(fireEvent.mouseDown(entry)).toBe(false);
      fireEvent.mouseEnter(entry);
      await act(() => {
        fireEvent.click(entry);
      });
      expect(field().value).toBe('/models ');
      expect(accepted).toEqual([{ key: 'models', query: '' }]);
    });

    it('an entry that leaves a token (a folder) opens the popup for it again', async () => {
      await open();
      await type('@sr');
      await press('Enter');
      expect(field().value).toBe('@src/');
      expect(popup()).not.toBeNull();
      expect(accepted).toEqual([{ key: 'src/', query: 'sr' }]);
    });

    it('closes when the focus leaves the text area, or the caret leaves the token', async () => {
      await open();
      await type('look @a');
      expect(popup()).not.toBeNull();
      await act(() => {
        field().setSelectionRange(2, 2);
        fireEvent.keyUp(field(), { key: 'ArrowLeft' });
      });
      expect(popup()).toBeNull();
      // Moving the caret back into the token does not open it: typing does.
      await act(() => {
        field().setSelectionRange(7, 7);
        fireEvent.click(field());
      });
      expect(popup()).toBeNull();
      await type('look @ab');
      expect(popup()).not.toBeNull();
      await act(() => {
        field().blur();
      });
      expect(popup()).toBeNull();
    });

    it('an IME composing: its keys stay with it, and the popup waits for the composed text', async () => {
      await open();
      await type('/');
      for (const key of ['Enter', 'Escape', 'ArrowDown', 'Tab']) {
        expect(await press(key, { isComposing: true }), key).toBe(true);
      }
      expect(forwarded).toEqual([]);
      expect(options()).toHaveLength(5);
      // An input event of the composition leaves the popup as it was.
      await act(() => {
        fireEvent.input(field(), { target: { value: '/zz' }, isComposing: true });
      });
      expect(options()).toHaveLength(5);
      await act(() => {
        fireEvent.compositionEnd(field());
      });
      expect(status()?.textContent).toBe('No matches');
    });

    it('the recall stands back while the popup is open, and works again once it is closed', async () => {
      await open([
        { id: 'u1', role: 'user', text: 'earlier message' },
        { id: 'a1', role: 'assistant', parts: [{ kind: 'text', text: 'ok', state: 'done' }] },
      ]);
      await type('/');
      await press('ArrowUp');
      expect(field().value).toBe('/');
      await press('Escape');
      field().setSelectionRange(0, 0);
      expect(await press('ArrowUp')).toBe(false);
      expect(field().value).toBe('earlier message');
      // A recalled text that is a token does not open the popup.
      expect(popup()).toBeNull();
    });

    it('a send that clears the draft closes the popup', async () => {
      await open();
      await type('/zzz');
      expect(popup()).not.toBeNull();
      await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
      await host({ type: 'result', protocol: PROTOCOL, action: 'send', ok: true, text: '/zzz' });
      expect(field().value).toBe('');
      expect(popup()).toBeNull();
    });
  });
});
