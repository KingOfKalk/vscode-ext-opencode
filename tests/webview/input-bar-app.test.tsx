// @vitest-environment jsdom
// SPEC-CHAT-02 (#164): the input bar foundation in the app, with fake completion sources: the
// toolbar's slots, the completion popup as an ARIA 1.2 combobox of the text area, the key order
// (the popup's keys never reach VS Code, whose webview host forwards the keydowns that bubble up
// to the window), Tab never trapped, the recall standing back while the popup is open, and 0, 1,
// 10 and 500 entries. The pure parts are in input-completion.test.ts.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostMessage, InitMessage, ViewMessage } from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { RECALL_SAY_DELAY_MS, start } from '../../src/webview/app';
import type { CompletionGroup, CompletionSource } from '../../src/webview/input/completion';
import { type Accepted, fakeSources } from './fixtures/completion-sources';

/** 50 groups of 2: all 100 show. */
const MAX_SHOWN = 100;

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
    it('shows the `+` (#168) and the approval mode: the slots of `[/] Agent Model` render nothing', async () => {
      await open();
      const controls = root.querySelector('[data-oc-id="chat.input-controls"]');
      expect(
        [...(controls?.children ?? [])].map((each) => each.getAttribute('data-oc-id')),
      ).toEqual(['chat.context-add', 'chat.approval']);
      // The status slot before Send is empty; the order: controls, key hint, status, Send.
      const toolbar = root.querySelector('[data-oc-id="chat.input-toolbar"]');
      expect([...(toolbar?.children ?? [])].map((each) => each.getAttribute('data-oc-id'))).toEqual(
        ['chat.input-controls', 'chat.key-hint', 'chat.input-status', 'chat.send'],
      );
      expect(root.querySelector('[data-oc-id="chat.input-status"]')?.childElementCount).toBe(0);
    });

    it('without an approval mode from the host, the controls slot holds the `+` only', async () => {
      stop = start(api, root);
      await host(init([], false));
      const controls = root.querySelector('[data-oc-id="chat.input-controls"]');
      expect(
        [...(controls?.children ?? [])].map((each) => each.getAttribute('data-oc-id')),
      ).toEqual(['chat.context-add']);
    });
  });

  describe('the release: no source, no popup', () => {
    it('`/` and `@` stay text; the text area stays a text box; the keys are as before', async () => {
      // An older host: no strings for the @-mentions (#169), so `@` opens nothing either.
      stop = start(api, root);
      await host({ ...init(), strings: { ...strings, mentions: undefined } });
      field().focus();
      await type('/');
      expect(popup()).toBeNull();
      await type('@src');
      expect(popup()).toBeNull();
      expect(screen.getByRole('textbox', { name: 'Ask OpenCode' })).toBe(field());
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
      const combobox = screen.getByRole('combobox', { name: 'Ask OpenCode' });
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

    // SPEC-CHAT-02 AC-4
    it('0, 1, 10 and 500 entries: none says "No matches", 500 show 100 and "400 more"', async () => {
      await open();
      await type('/zzz');
      expect(options()).toHaveLength(0);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(status()?.textContent).toBe('No matches');
      expect(status()?.getAttribute('data-oc-state')).toBe('no-matches');
      // No live region of its own: the polite announcer says it (below).
      expect(status()?.getAttribute('role')).toBeNull();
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

    // SPEC-CHAT-02 AC-2
    it('Enter accepts the active entry: no newline, no send, nothing reaches VS Code', async () => {
      await open();
      await type('/');
      await press('ArrowDown');
      expect(await press('Enter')).toBe(false);
      expect(field().value).toBe('/compact ');
      expect(field().selectionStart).toBe('/compact '.length);
      expect(forwarded).toEqual([]);
      expect(posted.filter((message) => (message as { type: string }).type === 'send')).toEqual([]);
      expect(accepted).toEqual([{ key: 'compact', query: '', inserted: { start: 0, end: 9 } }]);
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

    // SPEC-CHAT-02 AC-3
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
      await act(() => {
        fireEvent.mouseMove(entry, { movementX: 1, movementY: 0 });
      });
      expect(entry.getAttribute('data-oc-state')).toBe('active');
      await act(() => {
        fireEvent.click(entry);
      });
      expect(field().value).toBe('/models ');
      expect(accepted).toEqual([{ key: 'models', query: '', inserted: { start: 0, end: 8 } }]);
    });

    it('an entry that leaves a token (a folder) opens the popup for it again', async () => {
      await open();
      await type('@sr');
      await press('Enter');
      expect(field().value).toBe('@src/');
      expect(popup()).not.toBeNull();
      expect(accepted).toEqual([{ key: 'src/', query: 'sr', inserted: { start: 0, end: 5 } }]);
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

    // SPEC-CHAT-02 AC-5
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

  describe('after the review of #180', () => {
    /** The latest polite announcement once the keys rest. */
    const said = async () => {
      await act(() => {
        vi.advanceTimersByTime(RECALL_SAY_DELAY_MS);
      });
      return [...document.querySelectorAll('[data-oc-id="chat.announcement"]')].map(
        (each) => each.textContent,
      );
    };
    afterEach(() => {
      vi.useRealTimers();
    });

    it('an entry that changes nothing closes the popup for good: the next Tab moves on', async () => {
      await open();
      await type('@sr');
      await press('Enter');
      // `@src/` offers the folder it names: accepting it changes nothing.
      expect(field().value).toBe('@src/');
      expect(options()).toHaveLength(1);
      expect(await press('Tab')).toBe(false);
      expect(field().value).toBe('@src/');
      expect(popup()).toBeNull();
      expect(await press('Tab')).toBe(true);
      expect(popup()).toBeNull();
    });

    it('a slot writes through the input handle: the text area has the focus first (undo)', async () => {
      let focusedWhileWritten: Element | null = null;
      const original = Object.getOwnPropertyDescriptor(document, 'execCommand');
      const execCommand = vi.fn(() => {
        focusedWhileWritten = document.activeElement;
        return false;
      });
      Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
      try {
        stop = start(api, root, {
          sources: () => fakeSources(),
          slots: ({ input }) => ({
            toolbar: {
              commands: (
                <button type="button" onClick={() => input.replace(0, 0, '/')}>
                  Commands
                </button>
              ),
            },
          }),
        });
        await host(init());
        const button = screen.getByRole('button', { name: 'Commands' });
        button.focus();
        await act(() => {
          fireEvent.click(button);
        });
        expect(execCommand).toHaveBeenCalledWith('insertText', false, '/');
        expect(focusedWhileWritten).toBe(field());
        expect(document.activeElement).toBe(field());
        expect(field().value).toBe('/');
        expect(options()).toHaveLength(5);
      } finally {
        if (original) Object.defineProperty(document, 'execCommand', original);
        else delete (document as unknown as Record<string, unknown>).execCommand;
      }
    });

    it('aria-activedescendant names another entry when typing narrows the list', async () => {
      await open();
      await type('/');
      const before = field().getAttribute('aria-activedescendant');
      expect(before).toBe(screen.getAllByRole('option')[0]?.id);
      await type('/c');
      const after = field().getAttribute('aria-activedescendant');
      expect(after).not.toBe(before);
      expect(after).toBe(screen.getByRole('option').id);
      // Every option has an id of its own, made from its key.
      await type('/');
      const ids = screen.getAllByRole('option').map((option) => option.id);
      expect(new Set(ids).size).toBe(5);
    });

    it('says "5 suggestions", "1 suggestion", "No matches" and "Loading" politely, once each', async () => {
      await open();
      vi.useFakeTimers();
      await type('/');
      expect(await said()).toEqual(['5 suggestions']);
      // Typing fast says only where it stopped.
      await type('/c');
      await type('/co');
      expect(await said()).toEqual(['1 suggestion']);
      await type('/zzz');
      expect(await said()).toEqual(['No matches']);
      await type('/loading');
      expect(await said()).toEqual(['Loading suggestions...']);
      // 500 entries: "100 suggestions", and not again while the list stays cut at 100.
      await type('/500');
      expect(await said()).toEqual(['100 suggestions']);
      const announced = document.querySelector('[data-oc-id="chat.announcement"]');
      await type('/501');
      expect(await said()).toEqual(['100 suggestions']);
      // The same paragraph: nothing new was said.
      expect(document.querySelector('[data-oc-id="chat.announcement"]')).toBe(announced);
      // Closed and opened again: said again.
      await press('Escape');
      await type('/50');
      expect(await said()).toEqual(['50 suggestions']);
    });

    it('a source that declines the query opens no popup: `/usr/lib` stays text', async () => {
      await open();
      await type('/usr/lib');
      expect(popup()).toBeNull();
      expect(field().getAttribute('role')).toBeNull();
      expect(await press('Enter')).toBe(false);
      expect(forwarded).toEqual(['Enter']);
    });

    it('pending: the last entries stay while newer ones load; none yet says "Loading"', async () => {
      await open();
      await type('see @pending');
      expect(options()).toHaveLength(3);
      expect(status()).toBeNull();
      // Enter waits for the newer entries (issue 169); Tab accepts the shown one.
      expect(await press('Enter')).toBe(false);
      expect(field().value).toBe('see @pending');
      expect(forwarded).toEqual([]);
      expect(await press('Tab')).toBe(false);
      expect(field().value).toBe('see @src/a.ts ');
      await type('see @pending0');
      expect(options()).toHaveLength(0);
      expect(status()?.textContent).toBe('Loading suggestions...');
      expect(status()?.getAttribute('data-oc-state')).toBe('searching');
    });

    it('the source is asked once per query, not per render, and hears when its popup closes', async () => {
      const asked: string[] = [];
      const closed: string[] = [];
      stop = start(api, root, {
        sources: () =>
          fakeSources(undefined, {
            asked: (trigger, query) => asked.push(`${trigger}${query}`),
            closed: (trigger) => closed.push(trigger),
          }),
      });
      await host(init());
      field().focus();
      await type('/');
      await press('ArrowDown');
      await press('ArrowDown');
      await press('ArrowUp');
      await type('/c');
      expect(asked).toEqual(['/', '/c']);
      expect(closed).toEqual([]);
      await press('Escape');
      expect(closed).toEqual(['/']);
      await type('@a');
      await act(() => {
        field().blur();
      });
      expect(closed).toEqual(['/', '@']);
    });

    it('with no entry, Home and End stay in the text', async () => {
      await open();
      await type('/zzz');
      expect(await press('Home')).toBe(true);
      expect(await press('End')).toBe(true);
      expect(forwarded).toEqual(['Home', 'End']);
    });

    it('a label of 4,096 characters and 50 groups with spaces in their keys', async () => {
      const groups: CompletionGroup[] = Array.from({ length: 50 }, (_, index) => ({
        key: `group ${String(index)}`,
        label: `Group ${String(index)}`,
        entries: [
          {
            key: `entry ${String(index)}`,
            label: index === 0 ? 'x'.repeat(4096) : `entry ${String(index)}`,
            insert: `@e${String(index)} `,
          },
          // The same key as the group's: neither breaks the other.
          { key: `group ${String(index)}`, label: `g${String(index)}`, insert: '@g ' },
        ],
      }));
      const source: CompletionSource = {
        trigger: '@',
        label: 'Many',
        results: () => ({ status: 'ready', groups }),
      };
      stop = start(api, root, { sources: () => [source] });
      await host(init());
      field().focus();
      await type('@');
      const shown = screen.getAllByRole('group');
      expect(shown).toHaveLength(50);
      // Each group is named by its heading, whose id survives the space in its key.
      expect(screen.getByRole('group', { name: 'Group 7' })).toBe(shown[7]);
      expect(screen.getAllByRole('option')).toHaveLength(MAX_SHOWN);
      expect(screen.getAllByRole('option')[0]?.textContent).toContain('x'.repeat(4096));
      const ids = screen.getAllByRole('option').map((option) => option.id);
      expect(new Set(ids).size).toBe(MAX_SHOWN);
    });
  });
});
